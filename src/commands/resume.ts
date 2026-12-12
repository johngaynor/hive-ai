// hive resume <run>: picks up a blueprint's run that was killed, or stopped
// by an interrupt, at the stage its log says it is in, and carries it on to
// its end. It works from the run's log alone: the model, the repositories and
// the ask its start logged, and the stage, the hand-off and the foreman's
// session the fold gives, so a tree changed since the run started does not
// change it. It refuses, and changes nothing, a run that does not exist, has
// ended, has no blueprint, waits at a gate for a human's answer, waits for the
// checks of a delivery stage's pull requests, or is still running. A run a
// trigger started with no blueprint, which logs only its start until the hive
// resume the trigger detached picks it up, it picks up, and runs its session
// as hive run would. A run whose
// gate was answered, but which did not go on, as when hive answer or hive
// watch was killed, it carries on from the answer, at a delivery stage too;
// and one killed after a gated stage handed off, before its gate was logged,
// it puts at the gate.
// hive answer carries a run on by the same pickup, once it has claimed it and
// logged the answer.
// Two hive resume started at once could each find the run not running, so a
// pickup is claimed before it is logged: each claims pickup.<n> in the run's
// folder, where <n> is one more than the pickups its log holds, with an
// exclusive create. Two that read the same log claim the same file, and only
// one gets it; one that reads the log after a claim finds the claimant's pid
// running, or, once it is logged, its pickup.

import { checkBlueprint, runStages } from "../blueprint.ts";
import { describeEnd, failRun, finishRun, foremanSession, makeWorktrees, workerSpec } from "../run.ts";
import type { Ending } from "../run.ts";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";
import { UnknownRunError, appendEvent, foldRun, readEvents, runDir } from "../store/log.ts";
import type { RunEvent, RunState } from "../store/log.ts";
import { listed } from "../handoff.ts";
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

/**
 * Why hive resume can't pick the run up, or `null` when it can. `worker` is
 * the worker of its last session, the foreman or a child run's, as its log
 * names it, or `null` when it logs none. `events` are the run's, as logged.
 */
export function refusal(state: RunState, worker: string | null, events: readonly RunEvent[]): string | null {
  const { id } = state;
  if (state.end !== null) {
    return `run ${id} has ended, as ${state.end.outcome}: ${describeEnd(state.end.reason, state.end.exitCode, state.end.signal)}`;
  }
  if (state.start.factory.blueprint === null) {
    // A run a trigger started has only its start until the hive resume it detached picks it up, and runs its session.
    if (state.start.trigger === undefined) return `run ${id} has no blueprint, and hive resume picks up only a blueprint's run`;
    if (events.some((event) => event.kind !== "start")) {
      return `run ${id} has no blueprint, and was picked up already: hive resume picks up a run a trigger started, with no blueprint, only before its session`;
    }
  }
  if (state.waiting !== null) {
    const { stage, gate } = state.waiting;
    return `run ${id} waits at the gate ${gate} of the stage ${stage} for a human's answer: answer it with hive answer ${id} ${gate} <answer>`;
  }
  // A delivery stage's answer that did not go on is picked up, as at any other gate.
  if (state.checking !== null && state.answer === null) {
    const { stage, pulls } = state.checking;
    return `run ${id} waits at the stage ${stage} for the checks of its pull requests, ${listed(pulls.map((pull) => pull.url))}, and there is nothing to pick up`;
  }
  const reused = "A pid another process has taken since reads as running too, which hive can't tell apart";
  if (state.pid !== null && isAlive(state.pid)) {
    return `run ${id} is still running: the hive carrying it on, pid ${state.pid}, runs. ${reused}`;
  }
  if (state.sessionPid !== null && isAlive(state.sessionPid)) {
    const whose =
      worker === null || worker === state.start.factory.foreman ? "its foreman's session" : `the session of its worker ${worker}`;
    return `run ${id} is still running: ${whose}, pid ${state.sessionPid}, runs. ${reused}`;
  }
  return null;
}

/**
 * Claims the run's pickup `n` for this process, with an exclusive create of
 * pickup.<n> in its folder, which holds the claimant's pid. Gives `null` when
 * it is claimed, or why it can't be.
 */
export function claimPickup(dir: string, id: string, n: number): string | null {
  const file = path.join(dir, `pickup.${n}`);
  let fd: number;
  try {
    fd = openSync(file, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const pid = Number.parseInt(readFileSync(file, "utf8"), 10);
    if (Number.isInteger(pid) && !isAlive(pid)) {
      return `run ${id} was claimed by hive resume, pid ${pid}, which ended before it logged its pickup: remove ${file} to pick it up`;
    }
    return `run ${id} is being picked up by another hive resume${Number.isInteger(pid) ? `, pid ${pid}` : ""}`;
  }
  try {
    writeSync(fd, `${process.pid}\n`);
  } finally {
    closeSync(fd);
  }
  return null;
}

/** The number of the run's next pickup: one more than the pickups its log holds. */
export function nextPickup(events: readonly RunEvent[]): number {
  return events.filter((event) => event.kind === "resumed").length + 1;
}

/** Picks the run up and carries it on, and gives hive's exit code: 0 for done, WAITING_EXIT at a gate, else 1. */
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
  const last = events.findLast((event) => event.kind === "session");
  const refused = refusal(state, last?.kind === "session" ? last.worker : null, events);
  const factory = state.start.factory;
  // The model was checked when the run started: a run whose blueprint hive can't run would not have started.
  const checked =
    refused !== null
      ? null
      : factory.blueprint === null
        ? ({ ok: true } as const)
        : checkBlueprint(factory.blueprint, factory.foreman, factory.workers);
  if (checked === null || !checked.ok) {
    const reasons = checked === null ? [refused!] : checked.reasons.map((reason) => `run ${id}: ${reason}`);
    for (const reason of reasons) output.err(`hive: ${reason}`);
    output.err(`hive: run ${id} was not picked up`);
    return 1;
  }

  const run = { id, dir: runDir(home, id) };
  const claimed = claimPickup(run.dir, id, nextPickup(events));
  if (claimed !== null) {
    output.err(`hive: ${claimed}`);
    output.err(`hive: run ${id} was not picked up`);
    return 1;
  }
  return carryOn(state, home, env, output);
}

/**
 * Carries on a run whose pickup this process has claimed, from its state:
 * logs the pickup, then runs its stages from where the state says, and logs
 * how it ends. Gives hive's exit code, as finishRun does.
 */
export async function carryOn(state: RunState, home: string, env: NodeJS.ProcessEnv, output: Output): Promise<number> {
  const { id } = state;
  const factory = state.start.factory;
  if (factory.blueprint === null) return carryOnSession(state, home, env, output);
  // The model was checked when the run started: a run whose blueprint hive can't run would not have started.
  const checked = checkBlueprint(factory.blueprint!, factory.foreman, factory.workers);
  if (!checked.ok) {
    for (const reason of checked.reasons) output.err(`hive: run ${id}: ${reason}`);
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
      spec: (worker) => workerSpec(factory, worker, run, home, thisHive()),
      env,
      output,
      from: state,
    });
  } catch (error) {
    return failRun(run, output, `hive could not run the session: ${(error as Error).message}`);
  }
  return finishRun(run, ending, output);
}

/**
 * Carries on a run with no blueprint, which a trigger started, whose pickup
 * this process has claimed: logs the pickup, makes its worktrees, runs the
 * foreman's session on the ask, as hive run would, and logs how it ends.
 */
async function carryOnSession(state: RunState, home: string, env: NodeJS.ProcessEnv, output: Output): Promise<number> {
  const { id } = state;
  const run = { id, dir: runDir(home, id) };
  appendEvent(run.dir, { kind: "resumed", at: new Date().toISOString(), pid: process.pid });
  output.err(`hive: run ${id}: picked up before its session`);
  let ending: Ending;
  try {
    const made = makeWorktrees(run, state.start.repositories);
    if (made !== null) return failRun(run, output, made);
    ending = await foremanSession(run, state.start.factory, state.start.ask, { home, env, output, hive: thisHive() });
  } catch (error) {
    return failRun(run, output, `hive could not run the session: ${(error as Error).message}`);
  }
  return finishRun(run, ending, output);
}
