// A session's hand-off: the block of `key: value` lines it gives hive handoff
// to say how its work ended. Code checks the block against the run's state
// before anything is recorded, and logs a refusal, with why, in place of a
// block that fails. In a stage of a blueprint, it checks the block against
// what the stage declares, too: the stage it names, the next stage it picks,
// its outputs, and which of its gates with a `when` it says hold. A delivery
// stage, which hive runs itself, takes no hand-off. Each entry into a stage takes one hand-off, checked against
// the stage the run is in then. A hand-off moves or ends nothing by itself:
// hive run sees it in the log, and logs the next stage it enters or the run's
// end.

import type { BlueprintEdge, BlueprintStage, EdgeAnswer } from "./model.ts";
import { UnknownRunError, appendEvent, foldRun, readEvents, runDir } from "./store/log.ts";
import type { HandoffEvent, HandoffStatus } from "./store/log.ts";

/** The lines a block has, each once. */
export const HANDOFF_LINES = ["status", "summary"] as const;

/** The lines a block has in a stage of a blueprint, as well as HANDOFF_LINES. */
export const STAGE_LINES = ["stage", "next", "outputs", "gates"] as const;

/** What a `gates` line gives when none of the stage's gates with a `when` holds. */
export const NO_GATES = "none";

const STATUSES: readonly HandoffStatus[] = ["done", "failed"];

export type ParsedBlock =
  | { ok: true; status: HandoffStatus; summary: string; values: ReadonlyMap<string, string> }
  | { ok: false; reasons: string[] };

/** `a`, `a and b`, or `a, b and c`. */
export function listed(items: readonly string[], last = "and"): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} ${last} ${items.at(-1)}`;
}

/**
 * Parses a block: one `key: value` line for each value, the keys those in
 * `lines`, each once, with `status` done or failed and a `summary` that is not
 * empty. Blank lines are passed over. Every reason it can find is given, not
 * only the first. `values` holds each line's value, trimmed.
 */
export function parseBlock(text: string, lines: readonly string[] = HANDOFF_LINES): ParsedBlock {
  const reasons: string[] = [];
  const values = new Map<string, string>();
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === "") return;
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (match === null) {
      reasons.push(`line ${i + 1}: not a key: value line`);
      return;
    }
    const key = match[1]!;
    if (!lines.includes(key)) {
      reasons.push(`line ${i + 1}: ${key} is not a line a hand-off has, which are ${listed(lines)}`);
      return;
    }
    if (values.has(key)) {
      reasons.push(`line ${i + 1}: ${key} is given twice`);
      return;
    }
    values.set(key, match[2]!.trim());
  });
  const status = values.get("status");
  if (status === undefined || status === "") reasons.push("no status: give status: done or status: failed");
  else if (!(STATUSES as readonly string[]).includes(status)) {
    reasons.push(`status is ${status}, and must be done or failed`);
  }
  const summary = values.get("summary");
  if (summary === undefined || summary === "") reasons.push("no summary: say in it what the session did");
  if (reasons.length > 0) return { ok: false, reasons };
  return { ok: true, status: status as HandoffStatus, summary: summary!, values };
}

/**
 * Each place a block's lines can send a stage's run: the targets of its `to`
 * edges that no answer to a gate takes, each once, in order. A model a hive
 * before gates logged in a run's start has no `answer` on its edges.
 */
export function stageTargets(stage: BlueprintStage): string[] {
  return [...new Set(stage.to.filter((edge) => (edge.answer ?? null) === null).map((edge) => edge.stage))];
}

/**
 * The stage's edges that only a human's answer to its gate takes: those an
 * answer names, to a stage no other edge goes to, which a block's `next` may
 * not name.
 */
export function answerOnlyEdges(stage: BlueprintStage): (BlueprintEdge & { answer: EdgeAnswer })[] {
  const targets = stageTargets(stage);
  return stage.to.filter(
    (edge): edge is BlueprintEdge & { answer: EdgeAnswer } => (edge.answer ?? null) !== null && !targets.includes(edge.stage),
  );
}

/** Whether a stage declares outputs a hand-off must give. */
export function declaresOutputs(stage: BlueprintStage): boolean {
  return stage.outputs !== null && stage.outputs.trim() !== "";
}

/**
 * The names of a stage's gates that open only when their `when` holds, in the
 * order the tree declares them. A model a run's start logged may lack a
 * field, which reads as `null`.
 */
export function whenGates(stage: BlueprintStage): string[] {
  return Object.entries(stage.gates)
    .filter(([, gate]) => (gate.when ?? null) !== null)
    .map(([name]) => name);
}

/** The gates a `gates` line names, each once: none for `none`, else each name between its commas, trimmed. */
export function namedGates(line: string): string[] {
  if (line.trim() === NO_GATES) return [];
  return [...new Set(line.split(",").map((name) => name.trim()).filter((name) => name !== ""))];
}

/**
 * Checks a parsed block's stage lines against the stage the run is at: that
 * `stage` names it, that `next` is one of its `to` targets, which a block of
 * `done` must give, and not one that only a human's answer to its gate leads
 * to, so that no session routes around the answer, that `outputs` is not
 * empty when the stage declares outputs, and that `gates` names only gates of
 * the stage with a `when`, or says `none`, which a block of `done` must give
 * when the stage has such a gate. What the outputs say, and whether a `when`
 * holds, are not checked, since OFS gives them as free text: the session
 * judges them.
 */
export function checkStage(stage: BlueprintStage, status: HandoffStatus, values: ReadonlyMap<string, string>): string[] {
  const reasons: string[] = [];
  const named = values.get("stage") ?? "";
  if (named === "") reasons.push(`no stage: give stage: ${stage.name}, the stage the run is at`);
  else if (named !== stage.name) reasons.push(`stage is ${named}, and the run is at the stage ${stage.name}`);

  const targets = stageTargets(stage);
  const next = values.get("next") ?? "";
  if (next === "") {
    if (status === "done") reasons.push(`no next: with status: done, give next: ${listed(targets, "or")}`);
  } else if (!targets.includes(next)) {
    const answered = answerOnlyEdges(stage).find((edge) => edge.stage === next);
    reasons.push(
      answered === undefined
        ? `next is ${next}, which the stage ${stage.name} has no edge to: give one of ${listed(targets, "or")}`
        : `next is ${next}, which only the human's answer to the gate ${answered.answer.gate} takes: give one of ${listed(targets, "or")}`,
    );
  }

  if (declaresOutputs(stage) && (values.get("outputs") ?? "") === "") {
    reasons.push(`no outputs: the stage ${stage.name} declares them, as: ${stage.outputs!.trim()}`);
  }

  const conditional = whenGates(stage);
  const gates = values.get("gates") ?? "";
  if (gates === "") {
    if (status === "done" && conditional.length > 0) {
      reasons.push(
        `no gates: the stage ${stage.name} has gates that open only when their when holds, ${listed(conditional)}: give gates: with those whose when holds, comma-separated, or ${NO_GATES}`,
      );
    }
  } else {
    for (const name of namedGates(gates)) {
      if (conditional.includes(name)) continue;
      reasons.push(
        conditional.length === 0
          ? `gates names ${name}, and the stage ${stage.name} has no gate with a when: leave gates out, or give gates: ${NO_GATES}`
          : `gates names ${name}, which is not a gate of the stage ${stage.name} with a when: give ${listed(conditional, "or")}, comma-separated, or ${NO_GATES}`,
      );
    }
  }
  return reasons;
}

export type HandoffResult =
  | { ok: true; event: HandoffEvent }
  /** `logged` is false when there is no run to log the refusal in. */
  | { ok: false; reasons: string[]; logged: boolean };

/**
 * Checks the block against the run's state, in a blueprint against the stage
 * the run is in now and the hand-off of its current entry into it, and appends
 * the hand-off to the run's log when it passes, or a refusal with every reason when it does not.
 * A run that does not exist gets nothing, having no log.
 */
export function recordHandoff(home: string, id: string, block: string, now: Date = new Date()): HandoffResult {
  let state;
  try {
    state = foldRun(id, readEvents(home, id));
  } catch (error) {
    if (!(error instanceof UnknownRunError)) throw error;
    return { ok: false, reasons: [error.message], logged: false };
  }
  if (state === null) return { ok: false, reasons: [`run ${id} has not started`], logged: false };

  // A run of a blueprint is in one of its stages, which the block is checked against.
  const blueprint = state.start.factory.blueprint ?? null;
  const stage = blueprint !== null && state.stage !== null ? blueprint.stages[state.stage] ?? null : null;
  const parsed = parseBlock(block, blueprint === null ? HANDOFF_LINES : [...HANDOFF_LINES, ...STAGE_LINES]);
  const reasons = parsed.ok ? [] : [...parsed.reasons];
  if (parsed.ok && stage !== null) reasons.push(...checkStage(stage, parsed.status, parsed.values));
  if (state.end !== null) reasons.unshift(`run ${id} has ended, as ${state.end.outcome}`);
  else if (state.handoff !== null) {
    reasons.unshift(
      state.stage === null
        ? `run ${id} has handed off already, as ${state.handoff.status}`
        : `run ${id} has handed off the stage ${state.stage} already, as ${state.handoff.status}`,
    );
  }
  // A delivery stage is run by hive itself, with no session to hand it off.
  else if (stage !== null && (stage.deliver ?? null) !== null) {
    reasons.unshift(`run ${id} is at the stage ${stage.name}, which hive runs itself, with no session, so it takes no hand-off`);
  }
  else if (blueprint !== null && stage === null) {
    reasons.unshift(
      state.stage === null
        ? `run ${id} has not entered a stage of its blueprint yet`
        : `run ${id} is at the stage ${state.stage}, which its blueprint does not have`,
    );
  }

  const at = now.toISOString();
  const dir = runDir(home, id);
  if (!parsed.ok || reasons.length > 0) {
    appendEvent(dir, { kind: "refused", at, reasons, block });
    return { ok: false, reasons, logged: true };
  }
  const event: HandoffEvent = { kind: "handoff", at, status: parsed.status, summary: parsed.summary };
  if (stage !== null) {
    event.stage = stage.name;
    event.next = parsed.values.get("next") || null;
    event.outputs = parsed.values.get("outputs") ?? "";
    const gates = parsed.values.get("gates") ?? "";
    if (gates !== "") event.gates = namedGates(gates);
  }
  appendEvent(dir, event);
  return { ok: true, event };
}
