// The blueprint interpreter: a state machine over a blueprint's stages. It
// works from the resolved model alone. Before anything is made, it checks that
// it can run the blueprint: stages the foreman runs, with no nested scope,
// entered from one stage, each with at most one gate, which lists its answers
// and has no when. Then it enters each stage in turn: it
// logs the entry, runs the stage in the foreman's session, and reads the
// stage's hand-off from the log, which hive handoff has checked against the
// stage's `to` edges and `outputs`. Only then does it log the next stage, from
// the hand-off's `next`, or end the run: a session never moves a run on its own
// say. The next stage may be one the run has entered before, or the same one,
// as when a review sends a change back to its build: the run enters it again,
// unless it has entered it as many times as the stage's maxEntries, its cap,
// when the run ends failed instead. As SPEC §5.3 runs a stage whose worker is
// its scope's inline in that worker's session, the foreman's stages are one
// Claude Code session, started in the first stage and resumed, with its
// context, in each after it. A run that hive resume picks up goes on from its
// log alone: from the move its last hand-off says, or in the foreman's session
// resumed in the stage it was in.
//
// A stage with a gate pauses the run once it hands off `done`: rather than
// entering the next stage, it gives an ending that waits at the gate, which
// hive run logs, with nothing of the run left running. Once hive answer has
// logged a human's answer, it picks the run up from its log as hive resume
// does, and the run makes the move the hand-off said. A run picked up after a
// gated stage's hand-off whose gate has no answer yet is put at the gate.

import { randomUUID } from "node:crypto";
import { stageGate } from "./gates.ts";
import { listed } from "./handoff.ts";
import { startSession } from "./harness/claude-code.ts";
import type { SessionExit, SessionSpec } from "./harness/claude-code.ts";
import { stagePart } from "./harness/instructions.ts";
import type { BlueprintEdge, BlueprintScope, BlueprintStage } from "./model.ts";
import { watchSession } from "./run.ts";
import type { Ending } from "./run.ts";
import type { Output } from "./commands/validate.ts";
import { appendEvent, foldRun, readEvents } from "./store/log.ts";
import type { HandoffEvent, RunState } from "./store/log.ts";

/** Where the next stage of a hand-off of `done` is `end`, the run ends. */
const END = "end";

/**
 * The stage a blueprint's run enters first, or why hive can't run the
 * blueprint yet. Every reason it finds is given.
 */
export function checkBlueprint(blueprint: BlueprintScope, foreman: string): { ok: true; first: string } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const starts = [...new Set(blueprint.start.map((edge) => edge.stage))];
  if (starts.length > 1) {
    reasons.push(
      `its blueprint's start has edges to more than one stage, ${listed(starts)}, and hive can't judge a when on start, with no session to judge it`,
    );
  } else if (starts.length === 0 || starts[0] === END) {
    reasons.push(`its blueprint's start goes to no stage, so there is no stage to run`);
  }

  for (const stage of Object.values(blueprint.stages)) {
    if (stage.scope !== null) reasons.push(`the stage ${stage.name} is a nested scope, which hive does not run yet`);
    if (stage.worker !== foreman) {
      reasons.push(
        `the stage ${stage.name} is run by ${stage.worker}, not the foreman ${foreman}, and hive does not run a stage as a child run yet`,
      );
    }
    reasons.push(...gateReasons(stage));
    reasons.push(...answerEdgeReasons(`the stage ${stage.name}`, stage.to));
  }
  reasons.push(...answerEdgeReasons("start", blueprint.start));

  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, first: starts[0]! };
}

/**
 * Why hive can't run a stage's gates yet: a gate with no answers, or a when,
 * or more than one gate. hive resume and hive answer check the model a run's
 * start logged, and one an earlier hive logged has no `answers` on its gates,
 * so a field that is not there reads as `null`, as it does in the edges below.
 */
function gateReasons(stage: BlueprintStage): string[] {
  const reasons: string[] = [];
  const gates = Object.keys(stage.gates);
  if (gates.length > 1) {
    reasons.push(`the stage ${stage.name} has more than one gate, ${listed(gates)}, which hive does not run yet`);
  }
  for (const [name, gate] of Object.entries(stage.gates)) {
    if ((gate.answers ?? null) === null) {
      reasons.push(
        `the gate ${name} of the stage ${stage.name} lists no answers under x-hive: answers, and hive passes a gate only on an answer it lists`,
      );
    }
    if ((gate.when ?? null) !== null) reasons.push(`the gate ${name} of the stage ${stage.name} has a when, which hive does not run yet`);
  }
  return reasons;
}

/** Why hive can't run edges that are taken on an answer to a gate, which hive does not run yet. */
function answerEdgeReasons(from: string, edges: readonly BlueprintEdge[]): string[] {
  return edges
    .filter((edge) => (edge.answer ?? null) !== null)
    .map((edge) => `the edge from ${from} to ${edge.stage} names the answer ${edge.answer} under x-hive, and hive does not take an edge on an answer yet`);
}

export interface StagesRun {
  run: { id: string; dir: string };
  blueprint: BlueprintScope;
  /** The stage the run enters first, as checkBlueprint gives it. */
  first: string;
  ask: string;
  /** The foreman's name. */
  foreman: string;
  /** What every launch of the foreman's session shares. */
  spec: Omit<SessionSpec, "message" | "stages" | "session">;
  env: NodeJS.ProcessEnv;
  output: Output;
  /**
   * For a run hive resume picks up, its state folded from its log, which says
   * where it goes on from. Absent for a new run, which enters `first`.
   */
  from?: RunState;
}

/** What a session that was stopped or killed partway through a stage is told when hive resume picks the run up. */
export const PICKED_UP =
  "This run was stopped partway through the stage below, and hive resume has picked it up here: carry on with the stage from where you were.";

/** The exit of a session that never started, for a run picked up after its last hand-off. */
const NO_SESSION: SessionExit = { code: null, signal: null, error: null, passed: null };

/**
 * Runs the blueprint's stages in the foreman's one session, from the first
 * stage, or for a run picked up, from where its log says it is, until a
 * hand-off ends the run, and gives how the last stage's session ended: on a
 * hand-off of `done` with `end` next, on one of `failed`, or with none, or,
 * when the hand-off's next stage has reached its cap, with why the run ends
 * there, or, when hive was sent an interrupt, a terminate or a hangup that it
 * passed on to the session, with that signal as `stopped`, unless the
 * hand-off ended the run, or, when a gated stage hands off done, with the gate
 * the run waits at as `gate`. Neither the run's end, nor its stop, nor its
 * gate is logged here.
 */
export async function runStages(r: StagesRun): Promise<Ending> {
  const at = () => new Date().toISOString();
  const from = r.from;
  // The foreman's one session: started with its id in the first stage it runs, and resumed by it after.
  const session = from?.session ?? randomUUID();
  let started = from !== undefined && from.session !== null;
  let name: string;
  // Whether the session goes on in the stage it was in, rather than entering a stage.
  let pickedUp = false;
  if (from === undefined || from.stage === null) {
    name = r.first;
  } else if (from.handoff !== null) {
    // The stage handed off before the run stopped: make the move it says, as the loop below does,
    // once its gate, if it has one, is answered.
    const gated = from.answer === null ? atGate(r.blueprint.stages[from.stage], from.handoff) : undefined;
    if (gated !== undefined) return { handoff: from.handoff, exit: NO_SESSION, gate: gated };
    if (!moves(from.handoff.status, from.handoff.next)) return { handoff: from.handoff, exit: NO_SESSION };
    name = from.handoff.next!;
    const capped = capReached(r, name);
    if (capped !== null) return { handoff: from.handoff, exit: NO_SESSION, failure: capped, fromSession: false };
  } else {
    name = from.stage;
    pickedUp = true;
  }
  for (;;) {
    const stage = r.blueprint.stages[name];
    if (stage === undefined) throw new Error(`the blueprint has no stage ${name}`);
    if (!pickedUp) appendEvent(r.run.dir, { kind: "stage", at: at(), stage: name });
    r.output.err(`hive: run ${r.run.id}: the foreman ${r.foreman} is at work on the stage ${name} in ${r.spec.cwd}`);
    const part = stagePart(r.run.id, stage);
    // A session that has not started yet is given the ask, and one picked up partway through a stage is told so.
    const message = !started ? `${part}\n\nThe ask:\n\n${r.ask}` : pickedUp ? `${PICKED_UP}\n\n${part}` : part;
    const running = startSession(
      { ...r.spec, message, stages: true, session: { id: session, resume: started } },
      r.env,
    );
    appendEvent(r.run.dir, {
      kind: "session",
      at: at(),
      worker: r.foreman,
      session,
      mode: started ? "resumed" : "started",
      pid: running.pid,
    });
    started = true;
    pickedUp = false;
    const ending = await watchSession(
      running,
      () => foldRun(r.run.id, readEvents(r.spec.home, r.run.id))?.handoff ?? null,
      // A session that goes on to another stage is let end its turn, so that its transcript is whole for the resume.
      (handoff) => moves(handoff.status, handoff.next),
    );
    const { handoff, exit } = ending;
    // A signal hive passed on stopped the session: the run stops with it, unless its hand-off ended the run.
    if (exit.passed !== null && (handoff === null || moves(handoff.status, handoff.next))) {
      return { ...ending, stopped: { signal: exit.passed, stage: name } };
    }
    // A gated stage that hands off done waits at its gate, with its session ended, for a human's answer.
    const gated = handoff === null ? undefined : atGate(stage, handoff);
    if (gated !== undefined) return { ...ending, gate: gated };
    if (handoff === null || !moves(handoff.status, handoff.next)) return ending;
    name = handoff.next!;
    const capped = capReached(r, name);
    if (capped !== null) return { ...ending, failure: capped, fromSession: false };
  }
}

/**
 * Why the run may not enter the stage `name` again, as it has entered it as
 * many times as its cap, so that a loop ends, or `null` when it may.
 */
function capReached(r: StagesRun, name: string): string | null {
  const cap = r.blueprint.stages[name]?.maxEntries;
  const entered = foldRun(r.run.id, readEvents(r.spec.home, r.run.id))?.entries[name] ?? 0;
  if (cap === undefined || entered < cap) return null;
  return `the stage ${name} has been entered ${entered} ${entered === 1 ? "time" : "times"}, its cap, so the run did not enter it again`;
}

/** The gate a stage's hand-off stops the run at, or `undefined` when it goes on: a hand-off of `done` opens the stage's gate. */
function atGate(stage: BlueprintStage | undefined, handoff: HandoffEvent): Ending["gate"] {
  if (stage === undefined || handoff.status !== "done") return undefined;
  const opened = stageGate(stage);
  if (opened === null) return undefined;
  return { stage: stage.name, gate: opened.name, prompt: opened.gate.prompt, answers: [...(opened.gate.answers ?? [])] };
}

/** Whether a hand-off moves the run to another stage, rather than ending it. */
function moves(status: string, next: string | null | undefined): boolean {
  return status === "done" && next !== undefined && next !== null && next !== END;
}
