// Gates: a human's say between a stage and the next. A stage with a gate
// pauses its run once it hands off `done`: hive logs the gate, with nothing of
// the run left running, and the run waits there until a human answers it with
// one of the answers the gate lists under x-hive, which hive answer records.
// An answer that an edge of the stage names under x-hive takes that edge, as
// when a plan answered changes goes back to plan, and every other answer
// passes the gate, to the stage the hand-off named. Code alone makes that
// move, from the answer: a hand-off's next never names a stage only an
// answer leads to. An answer is checked against the run's state, folded from
// its log, before anything is recorded, as a hand-off is: a session never
// answers a gate.

import { listed } from "./handoff.ts";
import type { BlueprintGate, BlueprintStage } from "./model.ts";
import { UnknownRunError, appendEvent, foldRun, readEvents, runDir } from "./store/log.ts";
import type { AnswerEvent, RunEvent, RunState } from "./store/log.ts";

/** A gate of a stage, by its name. */
export interface NamedGate {
  name: string;
  gate: BlueprintGate;
}

/**
 * The gate a stage's hand-off of `done` opens, or `null` when it has none:
 * its one gate with no when, which is all hive runs so far, as checkBlueprint
 * makes sure.
 */
export function stageGate(stage: BlueprintStage): NamedGate | null {
  // A model a run's start logged may lack a field, which reads as `null`, as in checkBlueprint.
  const found = Object.entries(stage.gates).find(([, gate]) => (gate.when ?? null) === null);
  return found === undefined ? null : { name: found[0], gate: found[1] };
}

/**
 * Where the run goes once the gate of `stage` is answered: the stage of the
 * first of its edges, in order, that the answer takes, as SPEC §5.3 takes the
 * first edge of a conditional list that holds, or, when no edge takes it, so
 * that it passes the gate, `next`, the stage the hand-off named.
 */
export function afterAnswer(stage: BlueprintStage, answer: Pick<AnswerEvent, "gate" | "answer">, next: string): string {
  // A model a run's start logged may lack a field, which reads as `null`, as in checkBlueprint.
  const taken = stage.to.find((edge) => edge.answer?.gate === answer.gate && edge.answer.answer === answer.answer);
  return taken === undefined ? next : taken.stage;
}

/**
 * The answer that took the run into the stage it is in now, or `null` when
 * it entered it on a hand-off alone: an answer logged after the entry before
 * it, with no entry between.
 */
export function answerInto(events: readonly RunEvent[]): AnswerEvent | null {
  const entered = events.findLastIndex((event) => event.kind === "stage");
  for (let i = entered - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind === "answer") return event;
    if (event.kind === "stage") return null;
  }
  return null;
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
