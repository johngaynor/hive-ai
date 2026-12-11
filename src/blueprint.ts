// The blueprint interpreter: a state machine over a blueprint's stages. It
// works from the resolved model alone. Before anything is made, it checks that
// it can run the blueprint: leaf stages, with no loop and no gates, entered
// from one stage, each run by a worker on the claude-code harness. Then it
// enters each stage in turn: it logs the entry, runs the stage in a session of
// its worker, and reads the stage's hand-off from the log, which hive handoff
// has checked against the stage's `to` edges and `outputs`. Only then does it
// log the next stage, from the hand-off's `next`, or end the run: a session
// never moves a run on its own say. As SPEC §5.3 runs a stage whose worker is
// its scope's inline in that worker's session, the foreman's stages are one
// Claude Code session, started in the first stage it runs and resumed, with
// its context, in each after it. A stage another worker runs is a child run:
// a fresh session of that worker, given the stage's inputs, the ask and what
// the run's stages have handed off, whose hand-off moves the run on as any
// stage's does. The foreman's session, when the run comes back to it, is told
// first what the children handed off since it last ran. A run that hive
// resume picks up goes on from its log alone: from the move its last hand-off
// says, in the foreman's session resumed in the stage it was in, or in a
// fresh session of the worker whose stage it was in.

import { randomUUID } from "node:crypto";
import { listed } from "./handoff.ts";
import { startSession } from "./harness/claude-code.ts";
import type { SessionExit, SessionId, SessionSpec } from "./harness/claude-code.ts";
import { askPart, catchUpPart, childMessage, stagePart } from "./harness/instructions.ts";
import { DEFAULT_HARNESS } from "./loader/resolve.ts";
import type { BlueprintScope, ResolvedWorker } from "./model.ts";
import { watchSession } from "./run.ts";
import type { Ending } from "./run.ts";
import type { Output } from "./commands/validate.ts";
import { appendEvent, foldRun, readEvents } from "./store/log.ts";
import type { HandoffEvent, RunEvent, RunState } from "./store/log.ts";

/** Where the next stage of a hand-off of `done` is `end`, the run ends. */
const END = "end";

/**
 * The stage a blueprint's run enters first, or why hive can't run the
 * blueprint yet. Every reason it finds is given. The foreman's own harness is
 * checked by hive run, which runs it with or without a blueprint.
 */
export function checkBlueprint(
  blueprint: BlueprintScope,
  foreman: string,
  workers: Record<string, ResolvedWorker>,
): { ok: true; first: string } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const starts = [...new Set(blueprint.start.map((edge) => edge.stage))];
  if (starts.length > 1) {
    reasons.push(
      `its blueprint's start has edges to more than one stage, ${listed(starts)}, and hive can't judge a when on start, with no session to judge it`,
    );
  } else if (starts.length === 0 || starts[0] === END) {
    reasons.push(`its blueprint's start goes to no stage, so there is no stage to run`);
  }

  const stages = Object.values(blueprint.stages);
  const order = new Map(stages.map((stage, i) => [stage.name, i]));
  for (const stage of stages) {
    if (stage.scope !== null) reasons.push(`the stage ${stage.name} is a nested scope, which hive does not run yet`);
    const harness = workers[stage.worker]?.harness.type;
    if (stage.worker !== foreman && harness !== DEFAULT_HARNESS) {
      reasons.push(
        `the stage ${stage.name} is run by ${stage.worker}, which runs on the ${harness} harness, and hive runs only ${DEFAULT_HARNESS} so far`,
      );
    }
    const gates = Object.keys(stage.gates);
    if (gates.length > 0) reasons.push(`the stage ${stage.name} has gates, ${listed(gates)}, which hive does not run yet`);
  }

  // A loop is an edge to a stage that leads back to the edge's own stage. Each
  // loop has an edge to the same stage or to an earlier one in workflow order,
  // which is the one named.
  for (const stage of stages) {
    for (const target of new Set(stage.to.map((edge) => edge.stage))) {
      if (target === stage.name) {
        reasons.push(`the stage ${stage.name} has an edge back to itself, and hive does not run a loop yet`);
      } else if ((order.get(target) ?? Infinity) < order.get(stage.name)! && reaches(blueprint, target, stage.name)) {
        reasons.push(
          `the stage ${stage.name} has an edge back to ${target}, which leads to ${stage.name} again, and hive does not run a loop yet`,
        );
      }
    }
  }
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, first: starts[0]! };
}

/** Whether the stage `from` leads to the stage `to`, through the scope's edges. */
function reaches(blueprint: BlueprintScope, from: string, to: string): boolean {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (name === to) return true;
    if (seen.has(name)) continue;
    seen.add(name);
    queue.push(...(blueprint.stages[name]?.to.map((edge) => edge.stage) ?? []));
  }
  return false;
}

export interface StagesRun {
  run: { id: string; dir: string };
  blueprint: BlueprintScope;
  /** The stage the run enters first, as checkBlueprint gives it. */
  first: string;
  ask: string;
  /** The foreman's name. */
  foreman: string;
  /** What every launch of a worker's session shares, by the worker's name: its prompt and model, and the run's folder. */
  spec: (worker: string) => Omit<SessionSpec, "message" | "stages" | "session">;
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
 * Runs the blueprint's stages, the foreman's in its one session and each
 * other worker's in a fresh session of that worker, from the first stage, or
 * for a run picked up, from where its log says it is, until a hand-off ends
 * the run, and gives how the last stage's session ended: on a hand-off of
 * `done` with `end` next, on one of `failed`, or with none, or, when hive was
 * sent an interrupt, a terminate or a hangup that it passed on to the
 * session, with that signal as `stopped`, unless the hand-off ended the run.
 * Neither the run's end nor its stop is logged here.
 */
export async function runStages(r: StagesRun): Promise<Ending> {
  const at = () => new Date().toISOString();
  const from = r.from;
  const home = r.spec(r.foreman).home;
  const events = () => readEvents(home, r.run.id);
  // The foreman's one session: started with its id in the first stage it runs, and resumed by it after.
  const session = from?.session ?? randomUUID();
  let started = from !== undefined && from.session !== null;
  let name: string;
  // Whether the session goes on in the stage it was in, rather than entering a stage.
  let pickedUp = false;
  if (from === undefined || from.stage === null) {
    name = r.first;
  } else if (from.handoff !== null) {
    // The stage handed off before the run stopped: make the move it says, as the loop below does.
    if (!moves(from.handoff.status, from.handoff.next)) return { handoff: from.handoff, exit: NO_SESSION };
    name = from.handoff.next!;
  } else {
    name = from.stage;
    pickedUp = true;
  }
  for (;;) {
    const stage = r.blueprint.stages[name];
    if (stage === undefined) throw new Error(`the blueprint has no stage ${name}`);
    if (!pickedUp) appendEvent(r.run.dir, { kind: "stage", at: at(), stage: name });
    const child = stage.worker !== r.foreman;
    const spec = r.spec(stage.worker);
    let message: string;
    let id: SessionId;
    if (child) {
      // A child run is a fresh session, whether the run enters its stage or is picked up in it: one cut off
      // partway has nothing worth carrying on for another worker's fresh context.
      r.output.err(`hive: run ${r.run.id}: the worker ${stage.worker} is at work on the stage ${name}, as a child run, in ${spec.cwd}`);
      message = childMessage(r.run.id, stage, r.ask, handoffs(events()));
      id = { id: randomUUID(), resume: false };
    } else {
      r.output.err(`hive: run ${r.run.id}: the foreman ${r.foreman} is at work on the stage ${name} in ${spec.cwd}`);
      // What the children handed off since the foreman's session last ran, which it is told first.
      const caughtUp = childHandoffs(r, events());
      const parts = [
        // A session picked up partway through a stage is told so.
        ...(pickedUp && started ? [PICKED_UP] : []),
        ...(caughtUp.length > 0 ? [catchUpPart(caughtUp)] : []),
        stagePart(r.run.id, stage),
        // A session that has not started yet is given the ask.
        ...(started ? [] : [askPart(r.ask)]),
      ];
      message = parts.join("\n\n");
      id = { id: session, resume: started };
    }
    const running = startSession({ ...spec, message, stages: true, session: id }, r.env);
    appendEvent(r.run.dir, {
      kind: "session",
      at: at(),
      worker: stage.worker,
      session: id.id,
      mode: id.resume ? "resumed" : "started",
      pid: running.pid,
    });
    if (!child) started = true;
    pickedUp = false;
    const ending = await watchSession(
      running,
      () => foldRun(r.run.id, events())?.handoff ?? null,
      // The foreman's session, when it goes on to another stage, is let end its turn, so that its transcript is
      // whole for the resume. A child's is resumed by nothing, so it is stopped on its hand-off.
      (handoff) => !child && moves(handoff.status, handoff.next),
    );
    const { handoff, exit } = ending;
    // A signal hive passed on stopped the session: the run stops with it, unless its hand-off ended the run.
    if (exit.passed !== null && (handoff === null || moves(handoff.status, handoff.next))) {
      return { ...ending, stopped: { signal: exit.passed, stage: name } };
    }
    if (handoff === null || !moves(handoff.status, handoff.next)) return ending;
    name = handoff.next!;
  }
}

/** The accepted hand-offs of the run's stages, in the order they were logged. */
function handoffs(events: RunEvent[]): HandoffEvent[] {
  return events.filter((event): event is HandoffEvent => event.kind === "handoff" && event.stage !== undefined);
}

/**
 * The hand-offs of stages other workers ran, logged since the foreman's
 * session last started or was resumed, or since the run's start when it has
 * not run yet.
 */
function childHandoffs(r: StagesRun, events: RunEvent[]): HandoffEvent[] {
  const last = events.findLastIndex((event) => event.kind === "session" && event.worker === r.foreman);
  return handoffs(events.slice(last + 1)).filter((handoff) => r.blueprint.stages[handoff.stage!]?.worker !== r.foreman);
}

/** Whether a hand-off moves the run to another stage, rather than ending it. */
function moves(status: string, next: string | null | undefined): boolean {
  return status === "done" && next !== undefined && next !== null && next !== END;
}
