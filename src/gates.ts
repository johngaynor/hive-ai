// Gates: a human's say between a stage and the next. A stage's hand-off of
// `done` opens its gates with no `when`, and those with a `when` that its
// `gates` line says hold, as SPEC §5.3's ordered pause points: hive asks them
// one at a time, in the order the tree declares them. For each, it logs the
// gate, with nothing of the run left running, and the run waits there until a
// human answers it with one of the answers the gate lists under x-hive, which
// hive answer records. An answer that an edge of the stage names under x-hive
// takes that edge, as when a plan answered changes goes back to plan, and ends
// the asking. An edge to `end` that an answer takes ends the run there, as
// failed, with no session started and no other gate asked: the human has
// turned the stage's work down outright, and OFS gives `end` no outcome, so
// the run's end says why, with the gate, the answer and what the human said.
// Every other answer passes its gate, to the next open gate, and once each is
// passed, to the stage the hand-off named. Code alone makes that move, from
// the answer: a hand-off's next never names a stage only an answer leads to.
// An answer is checked against the run's state, folded from its log, before
// anything is recorded, as a hand-off is: a session never answers a gate.
//
// A benchmark's trial answers a gate its suite gives an answer for itself, in
// its own run (blueprint.ts), logged by `suite`, with no one asked; it never
// comes here.
//
// A delivery stage's gate is answered merged or closed only by hive watch,
// from what a human did on GitHub: hive answer refuses both. merged's edge to
// end ends the run done, rather than failed, since the work was taken; closed's
// ends it failed, as any other answer's edge to end does.

// Read only when a function is called, as blueprint.ts reads this file's: neither file uses the other's as it loads.
import { DELIVERY_ANSWERS, isDelivery } from "./blueprint.ts";
import { listed, whenGates } from "./handoff.ts";
import type { BlueprintGate, BlueprintStage } from "./model.ts";
import { UnknownRunError, appendEvent, foldRun, readEvents, runDir } from "./store/log.ts";
import type { AnswerEvent, HandoffEvent, RunEvent, RunState } from "./store/log.ts";

/** A gate of a stage, by its name. */
export interface NamedGate {
  name: string;
  gate: BlueprintGate;
}

/**
 * The gates a stage's hand-off opens, in the order the tree declares them:
 * none for a hand-off that is not `done`, else each gate with no `when`, and
 * each with a `when` that the hand-off's `gates` line names.
 */
export function openGates(stage: BlueprintStage, handoff: HandoffEvent): NamedGate[] {
  if (handoff.status !== "done") return [];
  const conditional = whenGates(stage);
  const holds = handoff.gates ?? [];
  return Object.entries(stage.gates)
    .filter(([name]) => !conditional.includes(name) || holds.includes(name))
    .map(([name, gate]) => ({ name, gate }));
}

/**
 * The gate the run waits at next after a stage's hand-off: the first of the
 * gates it opens that `answered`, the gates answered since the run entered
 * the stage, does not name, or `null` when each is answered and the run goes
 * on.
 */
export function nextGate(stage: BlueprintStage, handoff: HandoffEvent, answered: readonly string[]): NamedGate | null {
  return openGates(stage, handoff).find((open) => !answered.includes(open.name)) ?? null;
}

/**
 * The stage an answer to a gate of `stage` takes the run to: that of the
 * first of its edges, in order, that the answer takes, as SPEC §5.3 takes the
 * first edge of a conditional list that holds, or `null` when no edge takes
 * it, so that it passes the gate.
 */
export function takenEdge(stage: BlueprintStage, answer: Pick<AnswerEvent, "gate" | "answer">): string | null {
  // A model a run's start logged may lack a field, which reads as `null`, as in checkBlueprint.
  const taken = stage.to.find((edge) => edge.answer?.gate === answer.gate && edge.answer.answer === answer.answer);
  return taken === undefined ? null : taken.stage;
}

/**
 * Why the run ends on an answer whose edge goes to `end`, which its end logs:
 * the gate, its stage, the answer, and what the human said with it, in the
 * words answerPart gives a stage the run enters on an answer; or, for a
 * benchmark's trial on its suite's answer, by `suite`, that the trial ends
 * there, judged on its work so far.
 */
export function answerEndReason(answer: AnswerEvent): string {
  if (answer.by === "suite") {
    return `the trial ends at the gate ${answer.gate} of the stage ${answer.stage}, where its benchmark suite answered ${answer.answer}, whose edge goes to end, and is judged on its work so far`;
  }
  const said = answer.words === "" ? "They said nothing more." : `They said: ${answer.words}`;
  return `the human answered the gate ${answer.gate} of the stage ${answer.stage}: ${answer.answer}, which takes the run to end. ${said}`;
}

/**
 * The answers that took the run into the stage it is in now, in the order
 * they were given, or none when it entered it on a hand-off alone: those
 * logged after the entry before it, with no entry between. Each passed its
 * gate, but the last, which passed its gate or took an edge.
 */
export function answersInto(events: readonly RunEvent[]): AnswerEvent[] {
  const entered = events.findLastIndex((event) => event.kind === "stage");
  const answers: AnswerEvent[] = [];
  for (let i = entered - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind === "stage") break;
    if (event.kind === "answer") answers.unshift(event);
  }
  return answers;
}

/** The gate the run waits at, from its model, or `null` when it waits at none. */
export function waitingGate(state: RunState): (NamedGate & { stage: string }) | null {
  if (state.waiting === null) return null;
  const gate = state.start.factory.blueprint?.stages[state.waiting.stage]?.gates[state.waiting.gate];
  return gate === undefined ? null : { stage: state.waiting.stage, name: state.waiting.gate, gate };
}

/** What a run that waits at no gate is doing, for a refusal. */
function doing(state: RunState): string {
  if (state.status === "stopped") {
    const where = state.stage === null ? "before its first stage" : `at the stage ${state.stage}`;
    return `it stopped ${where}, for hive resume to pick up`;
  }
  if (state.checking !== null) {
    return `it waits at the stage ${state.checking.stage} for the checks of its pull requests, ${listed(state.checking.pulls.map((pull) => pull.url))}`;
  }
  if (state.stage === null) return "it has not entered a stage of a blueprint";
  if (state.answer !== null) return `its answer to the gate ${state.answer.gate} is logged, and it goes on from the stage ${state.stage}`;
  return `it is at work on the stage ${state.stage}`;
}

/** Who records an answer: a human, through hive answer, or hive watch, from what the forge showed. */
export type AnsweredBy = "watch" | undefined;

/**
 * Why the answer `answer` to the gate `gate` of the run may not be recorded,
 * every reason found, or none when it may: the run must wait at that gate,
 * and the gate must list the answer. At a delivery stage's gate, merged and
 * closed are recorded only by hive watch.
 */
export function answerRefusals(
  state: RunState,
  events: readonly RunEvent[],
  gate: string,
  answer: string,
  by: AnsweredBy = undefined,
): string[] {
  const { id } = state;
  if (state.end !== null) return [`run ${id} has ended, as ${state.end.outcome}`];
  const waiting = waitingGate(state);
  if (waiting === null) {
    const earlier = events.findLast((event): event is AnswerEvent => event.kind === "answer" && event.gate === gate);
    if (earlier !== undefined) {
      return [`the gate ${gate} of the stage ${earlier.stage} has been answered already, as ${earlier.answer}`];
    }
    return [`run ${id} waits at no gate: ${doing(state)}`];
  }
  if (waiting.name !== gate) return [`run ${id} waits at the gate ${waiting.name} of the stage ${waiting.stage}, not ${gate}`];
  const answers = waiting.gate.answers ?? [];
  if (!answers.includes(answer)) return [`the gate ${gate} takes ${listed(answers, "or")}, not ${answer}`];
  const stage = state.start.factory.blueprint?.stages[waiting.stage];
  if (by !== "watch" && stage !== undefined && isDelivery(stage) && DELIVERY_ANSWERS.includes(answer)) {
    return [
      `the gate ${gate} of the delivery stage ${waiting.stage} is answered ${answer} only from GitHub: merge or close the pull requests on GitHub, where hive watch sees it`,
    ];
  }
  return [];
}

export type AnswerCheck =
  | { ok: true; state: RunState; events: RunEvent[] }
  | { ok: false; reasons: string[] };

/** Reads the run's log, and checks the answer against its state, recording nothing. */
export function checkAnswer(home: string, id: string, gate: string, answer: string, by: AnsweredBy = undefined): AnswerCheck {
  let events: RunEvent[];
  try {
    events = readEvents(home, id);
  } catch (error) {
    if (!(error instanceof UnknownRunError)) throw error;
    return { ok: false, reasons: [error.message] };
  }
  const state = foldRun(id, events);
  if (state === null) return { ok: false, reasons: [`run ${id} has not started`] };
  const reasons = answerRefusals(state, events, gate, answer, by);
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, state, events };
}

export type AnswerResult = { ok: true; event: AnswerEvent } | { ok: false; reasons: string[] };

/**
 * Checks the answer against the run's state as its log is now, and appends it
 * to the log when it passes. A refusal is not logged: it is no event of the
 * run's, and the run waits as it did.
 */
export function recordAnswer(
  home: string,
  id: string,
  gate: string,
  answer: string,
  words: string,
  by: AnsweredBy = undefined,
  now: Date = new Date(),
): AnswerResult {
  const checked = checkAnswer(home, id, gate, answer, by);
  if (!checked.ok) return checked;
  const event: AnswerEvent = {
    kind: "answer",
    at: now.toISOString(),
    stage: checked.state.waiting!.stage,
    gate,
    answer,
    words,
    ...(by === undefined ? {} : { by }),
  };
  appendEvent(runDir(home, id), event);
  return { ok: true, event };
}
