// Gates: a human's say between a stage and the next. A stage's hand-off of
// `done` opens its gates with no `when`, and those with a `when` that its
// `gates` line says hold, as SPEC §5.3's ordered pause points: hive asks them
// one at a time, in the order the tree declares them. For each, it logs the
// gate, with nothing of the run left running, and the run waits there until a
// human answers it with one of the answers the gate lists under x-hive, which
// hive answer records. Every answer it lists passes the gate, to the next open
// gate, and once each is passed, to the stage the hand-off named. An
// answer is checked against the run's state, folded from its log, before
// anything is recorded, as a hand-off is: a session never answers a gate.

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
  if (state.stage === null) return "it has not entered a stage of a blueprint";
  if (state.answer !== null) return `its answer to the gate ${state.answer.gate} is logged, and it goes on from the stage ${state.stage}`;
  return `it is at work on the stage ${state.stage}`;
}

/**
 * Why the answer `answer` to the gate `gate` of the run may not be recorded,
 * every reason found, or none when it may: the run must wait at that gate,
 * and the gate must list the answer.
 */
export function answerRefusals(state: RunState, events: readonly RunEvent[], gate: string, answer: string): string[] {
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
  return [];
}

export type AnswerCheck =
  | { ok: true; state: RunState; events: RunEvent[] }
  | { ok: false; reasons: string[] };

/** Reads the run's log, and checks the answer against its state, recording nothing. */
export function checkAnswer(home: string, id: string, gate: string, answer: string): AnswerCheck {
  let events: RunEvent[];
  try {
    events = readEvents(home, id);
  } catch (error) {
    if (!(error instanceof UnknownRunError)) throw error;
    return { ok: false, reasons: [error.message] };
  }
  const state = foldRun(id, events);
  if (state === null) return { ok: false, reasons: [`run ${id} has not started`] };
  const reasons = answerRefusals(state, events, gate, answer);
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, state, events };
}

export type AnswerResult = { ok: true; event: AnswerEvent } | { ok: false; reasons: string[] };

/**
 * Checks the answer against the run's state as its log is now, and appends it
 * to the log when it passes. A refusal is not logged: it is no event of the
 * run's, and the run waits as it did.
 */
export function recordAnswer(home: string, id: string, gate: string, answer: string, words: string, now: Date = new Date()): AnswerResult {
  const checked = checkAnswer(home, id, gate, answer);
  if (!checked.ok) return checked;
  const event: AnswerEvent = { kind: "answer", at: now.toISOString(), stage: checked.state.waiting!.stage, gate, answer, words };
  appendEvent(runDir(home, id), event);
  return { ok: true, event };
}
