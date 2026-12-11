// The blueprint interpreter: a state machine over a blueprint's stages. It
// works from the resolved model alone. Before anything is made, it checks that
// it can run the blueprint: stages the foreman runs, with no gates and no
// nested scope, entered from one stage. Then it enters each stage in turn: it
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
// context, in each after it.

import { randomUUID } from "node:crypto";
import { listed } from "./handoff.ts";
import { startSession } from "./harness/claude-code.ts";
import type { SessionSpec } from "./harness/claude-code.ts";
import { stagePart } from "./harness/instructions.ts";
import type { BlueprintScope } from "./model.ts";
import { watchSession } from "./run.ts";
import type { Ending } from "./run.ts";
import type { Output } from "./commands/validate.ts";
import { appendEvent, foldRun, readEvents } from "./store/log.ts";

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
    const gates = Object.keys(stage.gates);
    if (gates.length > 0) reasons.push(`the stage ${stage.name} has gates, ${listed(gates)}, which hive does not run yet`);
  }

  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, first: starts[0]! };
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
}

/**
 * Runs the blueprint's stages in the foreman's one session, from the first
 * stage until a hand-off ends the run, and gives how the last stage's session
 * ended: on a hand-off of `done` with `end` next, on one of `failed`, or with
 * none, or, when hive was sent an interrupt or a terminate after a hand-off
 * that moves the run, or that hand-off's next stage has reached its cap, with
 * why the run stops there. The run's end is not logged here.
 */
export async function runStages(r: StagesRun): Promise<Ending> {
  const at = () => new Date().toISOString();
  const session = randomUUID();
  let name = r.first;
  for (let entry = 0; ; entry++) {
    const stage = r.blueprint.stages[name];
    if (stage === undefined) throw new Error(`the blueprint has no stage ${name}`);
    appendEvent(r.run.dir, { kind: "stage", at: at(), stage: name });
    const resume = entry > 0;
    appendEvent(r.run.dir, { kind: "session", at: at(), worker: r.foreman, session, mode: resume ? "resumed" : "started" });
    r.output.err(`hive: run ${r.run.id}: the foreman ${r.foreman} is at work on the stage ${name} in ${r.spec.cwd}`);
    const part = stagePart(r.run.id, stage);
    const ending = await watchSession(
      startSession(
        {
          ...r.spec,
          message: resume ? part : `${part}\n\nThe ask:\n\n${r.ask}`,
          stages: true,
          session: { id: session, resume },
        },
        r.env,
      ),
      () => foldRun(r.run.id, readEvents(r.spec.home, r.run.id))?.handoff ?? null,
      // A session that goes on to another stage is let end its turn, so that its transcript is whole for the resume.
      (handoff) => moves(handoff.status, handoff.next),
    );
    const { handoff } = ending;
    if (handoff === null || !moves(handoff.status, handoff.next)) return ending;
    // An interrupt or a terminate hive passed on stopped the session: the run stops with it, and goes on to no other stage.
    if (ending.exit.passed !== null) {
      return {
        ...ending,
        failure: `hive run was sent ${ending.exit.passed} after the stage ${name} handed off, so the run did not go on to the stage ${handoff.next}`,
      };
    }
    name = handoff.next!;
    // The run enters no stage more times than its cap, so that a loop ends.
    const cap = r.blueprint.stages[name]?.maxEntries;
    const entered = foldRun(r.run.id, readEvents(r.spec.home, r.run.id))?.entries[name] ?? 0;
    if (cap !== undefined && entered >= cap) {
      return {
        ...ending,
        failure: `the stage ${name} has been entered ${entered} ${entered === 1 ? "time" : "times"}, its cap, so the run did not enter it again`,
        fromSession: false,
      };
    }
  }
}

/** Whether a hand-off moves the run to another stage, rather than ending it. */
function moves(status: string, next: string | null | undefined): boolean {
  return status === "done" && next !== undefined && next !== null && next !== END;
}
