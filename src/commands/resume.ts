// hive resume <run>: picks up a blueprint's run that was killed, or stopped
// by an interrupt, at the stage its log says it is in, and carries it on to
// its end. It works from the run's log alone: the model, the repositories and
// the ask its start logged, and the stage, the hand-off and the foreman's
// session the fold gives, so a tree changed since the run started does not
// change it. It refuses, and changes nothing, a run that does not exist, has
// ended, has no blueprint, or is still running.

import { checkBlueprint, runStages } from "../blueprint.ts";
import { describeEnd, failRun, finishRun, foremanSpec, makeWorktrees } from "../run.ts";
import type { Ending } from "../run.ts";
import { UnknownRunError, appendEvent, foldRun, readEvents, runDir } from "../store/log.ts";
import type { RunEvent, RunState } from "../store/log.ts";
import { thisHive } from "./run.ts";
import type { Output } from "./validate.ts";

/**
 * Whether a process with the pid runs: one that a signal 0 reaches, or that
 * it may not signal (EPERM). A pid another process has taken since reads as
 * running too.
 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Why hive resume can't pick the run up, or `null` when it can. */
export function refusal(state: RunState): string | null {
  const { id } = state;
  if (state.end !== null) {
    return `run ${id} has ended, as ${state.end.outcome}: ${describeEnd(state.end.reason, state.end.exitCode, state.end.signal)}`;
  }
  if (state.start.factory.blueprint === null) {
    return `run ${id} has no blueprint, and hive resume picks up only a blueprint's run`;
  }
  const reused = "A pid another process has taken since reads as running too, which hive can't tell apart";
  if (state.pid !== null && isAlive(state.pid)) {
    return `run ${id} is still running: the hive carrying it on, pid ${state.pid}, runs. ${reused}`;
  }
  if (state.sessionPid !== null && isAlive(state.sessionPid)) {
    return `run ${id} is still running: its foreman's session, pid ${state.sessionPid}, runs. ${reused}`;
  }
  return null;
}

/** Picks the run up and carries it on, and gives hive's exit code: 0 for done, else 1. */
export async function runResume(id: string, home: string, env: NodeJS.ProcessEnv, output: Output): Promise<number> {
  let events: RunEvent[];
  try {
    events = readEvents(home, id);
  } catch (error) {
    if (!(error instanceof UnknownRunError)) throw error;
    output.err(`hive: ${error.message}`);
    return 1;
  }
  const state = foldRun(id, events);
  if (state === null) {
    output.err(`hive: run ${id} has no start in its log, so there is nothing to pick up`);
    return 1;
  }
  const refused = refusal(state);
  const factory = state.start.factory;
  // The model was checked when the run started: a run whose blueprint hive can't run would not have started.
  const checked = refused === null ? checkBlueprint(factory.blueprint!, factory.foreman) : null;
  if (checked === null || !checked.ok) {
    const reasons = checked === null ? [refused!] : checked.reasons.map((reason) => `run ${id}: ${reason}`);
    for (const reason of reasons) output.err(`hive: ${reason}`);
    output.err(`hive: run ${id} was not picked up`);
    return 1;
  }

  const run = { id, dir: runDir(home, id) };
  appendEvent(run.dir, { kind: "resumed", at: new Date().toISOString(), pid: process.pid });
  output.err(
    state.stage === null
      ? `hive: run ${id}: picked up before its first stage`
      : `hive: run ${id}: picked up at the stage ${state.stage}`,
  );
  let ending: Ending;
  try {
    // A run killed before its first stage may not have made each worktree yet.
    const made = makeWorktrees(run, state.start.repositories);
    if (made !== null) return failRun(run, output, made);
    ending = await runStages({
      run,
      blueprint: factory.blueprint!,
      first: checked.first,
      ask: state.start.ask,
      foreman: factory.foreman,
      spec: foremanSpec(factory, run, home, thisHive()),
      env,
      output,
      from: state,
    });
  } catch (error) {
    return failRun(run, output, `hive could not run the session: ${(error as Error).message}`);
  }
  return finishRun(run, ending, output);
}
