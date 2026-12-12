// hive resume <run>: picks up a blueprint's run that was killed, or stopped
// by an interrupt, at the stage its log says it is in, and carries it on to
// its end. It works from the run's log alone: the model, the repositories and
// the ask its start logged, and the stage, the hand-off and the foreman's
// session the fold gives, so a tree changed since the run started does not
// change it. It refuses, and changes nothing, a run that does not exist, has
// ended, has no blueprint, waits at a gate for a human's answer, waits for the
// checks of a delivery stage's pull requests, or is still running. A run whose
// gate was answered, but which did not go on, as when hive answer or hive
// watch was killed, it carries on from the answer, at a delivery stage too;
// and one killed after a gated stage handed off, before its gate was logged,
// it puts at the gate. A run that waits for its checks, but which hive watch
// has sent back on a failed check or a conflict, it carries on to the stage
// the send-back's edge goes to: hive watch starts it so, in a process of its
// own.
// hive answer carries a run on by the same pickup, once it has claimed it and
// logged the answer.
// Two hive resume started at once could each find the run not running, so a
// pickup is claimed before it is logged: each claims pickup.<n> in the run's
// folder, where <n> is one more than the pickups its log holds, with an
// exclusive create. Two that read the same log claim the same file, and only
// one gets it; one that reads the log after a claim finds the claimant's pid
// running, or, once it is logged, its pickup. hive watch claims a run's
// pickup before it logs a send-back, and hands the claim to the hive resume
// it starts, by a token it writes in the claim file and passes in
// HIVE_PICKUP_TOKEN, which that hive resume takes in place of a claim of its
// own, and keeps from the sessions it starts, or gives up when it picks
// nothing up. A handed claim whose process ended before it took it is taken
// over, since nothing was picked up on it. A run that waits on the forge
// once its last carrier left it there is not running, though that carrier's
// pid runs, as a hive watch that carried the run on in its own process does.

import { checkBlueprint, runStages } from "../blueprint.ts";
import { describeEnd, failRun, finishRun, makeWorktrees, workerSpec } from "../run.ts";
import type { Ending } from "../run.ts";
import { closeSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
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
 * names it, or `null` when it logs none.
 */
export function refusal(state: RunState, worker: string | null): string | null {
  const { id } = state;
  if (state.end !== null) {
    return `run ${id} has ended, as ${state.end.outcome}: ${describeEnd(state.end.reason, state.end.exitCode, state.end.signal)}`;
  }
  if (state.start.factory.blueprint === null) {
    return `run ${id} has no blueprint, and hive resume picks up only a blueprint's run`;
  }
  if (state.waiting !== null) {
    const { stage, gate } = state.waiting;
    return `run ${id} waits at the gate ${gate} of the stage ${stage} for a human's answer: answer it with hive answer ${id} ${gate} <answer>`;
  }
  // A delivery stage's answer that did not go on is picked up, as at any other gate, and so is hive watch's send-back.
  if (state.checking !== null && state.answer === null && (state.sendBack ?? null) === null) {
    const { stage, pulls } = state.checking;
    return `run ${id} waits at the stage ${stage} for the checks of its pull requests, ${listed(pulls.map((pull) => pull.url))}, and there is nothing to pick up`;
  }
  const reused = "A pid another process has taken since reads as running too, which hive can't tell apart";
  // A hive, or a session, that has left the run waiting on the forge since carries it on no more, though it runs.
  if (state.released ?? false) return null;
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

/** The environment variable that hands a claimed pickup to the hive resume hive watch starts: the token in the claim file. */
export const PICKUP_TOKEN = "HIVE_PICKUP_TOKEN";

/**
 * Claims the run's pickup `n` for this process, with an exclusive create of
 * pickup.<n> in its folder, which holds the claimant's pid, and, to hand the
 * claim to another process, a token on the next line. Gives `null` when it is
 * claimed, or why it can't be.
 */
export function claimPickup(dir: string, id: string, n: number, token?: string): string | null {
  const file = path.join(dir, `pickup.${n}`);
  try {
    return claim(file, id, token);
  } catch (error) {
    // A run folder hive can't write, or a full disk: said, not thrown, so that a hive watch goes on to the other runs.
    return `run ${id} could not be claimed in ${file}: ${(error as Error).message}`;
  }
}

/** claimPickup's claim of `file`, which throws when a file call fails. */
function claim(file: string, id: string, token: string | undefined): string | null {
  const mine = token === undefined ? `${process.pid}\n` : `${process.pid}\n${token}\n`;
  // A claim that changes while hive reads it, removed by a hive resume that gave it up or replaced by one that took it
  // over, is read again.
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try {
      fd = openSync(file, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const text = readClaim(file);
      if (text === null) continue;
      const [first, handed] = text.split("\n");
      const pid = Number.parseInt(first!, 10);
      // A claim handed on whose pid ended picked up nothing: the pid is hive watch's until it passes the claim on, and
      // then its hive resume's, which takes the claim, under its lock, before it logs its pickup, and writes it without
      // the token. So it is taken over, under the same lock, and only while it is still the claim read: a hive resume
      // that took it first leaves another claim, and one that comes to it after finds its token gone.
      if (Number.isInteger(pid) && !isAlive(pid) && handed !== undefined && handed !== "") {
        const taken = takeOver(file, text, mine);
        if (taken === "moved") continue;
        return taken === "taken" ? null : `run ${id}: ${taken}`;
      }
      if (Number.isInteger(pid) && !isAlive(pid)) {
        return `run ${id} was claimed by hive resume, pid ${pid}, which ended before it logged its pickup: remove ${file} to pick it up`;
      }
      return `run ${id} is being picked up by another hive resume${Number.isInteger(pid) ? `, pid ${pid}` : ""}`;
    }
    try {
      writeSync(fd, mine);
    } catch (error) {
      // A claim with no pid in it would hold the run for good.
      closeSync(fd);
      rmSync(file, { force: true });
      throw error;
    }
    closeSync(fd);
    return null;
  }
  return `run ${id} is being picked up by another hive resume: its claim ${file} changed each time hive read it`;
}

/** A claim file's text, or `null` when it is gone. */
function readClaim(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Runs `act` holding the claim file's lock, `<file>.lock`, made exclusively,
 * so that no two processes replace or remove one claim at once. Gives
 * `act`'s result, or why the lock is held.
 */
function withClaimLock<T>(file: string, act: () => T): { held: true; result: T } | { held: false; why: string } {
  const lock = `${file}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const pid = Number.parseInt(readClaim(lock) ?? "", 10);
    if (Number.isInteger(pid) && !isAlive(pid)) {
      return { held: false, why: `the lock on its claim was left by pid ${pid}, which ended: remove ${lock} to pick it up` };
    }
    return { held: false, why: `another hive is taking over its claim${Number.isInteger(pid) ? `, pid ${pid}` : ""}` };
  }
  // The lock is removed however `act` ends, and even when its pid could not be written.
  try {
    try {
      writeSync(fd, `${process.pid}\n`);
    } finally {
      closeSync(fd);
    }
    return { held: true, result: act() };
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Replaces a claim whose process ended with `mine`, under the claim's lock,
 * and only while the claim is still the `stale` text read: `taken`, or
 * `moved` when another process changed it first, or why it can't be taken.
 * The new claim is written aside and renamed into place, so that it is never
 * read half written.
 */
function takeOver(file: string, stale: string, mine: string): "taken" | "moved" | string {
  const locked = withClaimLock(file, () => {
    if (readClaim(file) !== stale) return "moved" as const;
    replaceClaim(file, mine);
    return "taken" as const;
  });
  return locked.held ? locked.result : locked.why;
}

/** Puts `text` in the claim file in one step, written aside and renamed into place, leaving nothing aside if it fails. */
function replaceClaim(file: string, text: string): void {
  const aside = `${file}.${process.pid}`;
  try {
    writeFileSync(aside, text);
    renameSync(aside, file);
  } finally {
    rmSync(aside, { force: true });
  }
}

/**
 * Puts the pid of the hive resume a claim was handed to in its file, beside
 * the token, while the file is still as this process wrote it, so that the
 * claim names a process that runs while that hive resume takes it, and is
 * taken over once it has ended without taking it.
 */
export function passPickup(dir: string, n: number, token: string, pid: number): void {
  const file = path.join(dir, `pickup.${n}`);
  try {
    if (readFileSync(file, "utf8") === `${process.pid}\n${token}\n`) writeFileSync(file, `${pid}\n${token}\n`);
  } catch {
    // Taken already, or given up: there is nothing to pass on.
  }
}

/**
 * Removes each claim of the run's that holds the token, as a hive resume does
 * that was handed it and picks nothing up, under the claim's lock, so that it
 * never removes a claim another process has just taken over.
 */
function giveUpPickup(dir: string, token: string): void {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => /^pickup\.\d+$/.test(name));
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      withClaimLock(file, () => {
        if (readClaim(file)?.split("\n")[1] === token) rmSync(file, { force: true });
      });
    } catch {
      // Gone already, or locked by another: there is nothing of this hive's left to give up.
    }
  }
}

/**
 * Takes the run's pickup `n`, claimed by another process and handed to this
 * one by its token: when pickup.<n> holds the token, it is rewritten with
 * this process's pid, so that a later claimant finds it running. Gives
 * whether it was taken, or why it could not be read or written.
 */
export function takePickup(dir: string, n: number, token: string): boolean | string {
  const file = path.join(dir, `pickup.${n}`);
  try {
    // Under the claim's lock, as a takeover is, so that the two never both hold it.
    const locked = withClaimLock(file, () => {
      if (readClaim(file)?.split("\n")[1] !== token) return false;
      replaceClaim(file, `${process.pid}\n`);
      return true;
    });
    // A lock held, as by a process that ended holding it, is said, not taken as no claim: else this hive would find the
    // claim handed to it, with its own pid, and say another holds it.
    return locked.held ? locked.result : `the claim handed on in ${file} could not be taken: ${locked.why}`;
  } catch (error) {
    return `the claim handed on in ${file} could not be taken: ${(error as Error).message}`;
  }
}

/** The number of the run's next pickup: one more than the pickups its log holds. */
export function nextPickup(events: readonly RunEvent[]): number {
  return events.filter((event) => event.kind === "resumed").length + 1;
}

/** Picks the run up and carries it on, and gives hive's exit code: 0 for done, WAITING_EXIT at a gate, else 1. */
export async function runResume(id: string, home: string, env: NodeJS.ProcessEnv, output: Output): Promise<number> {
  // The token of a pickup hive watch claimed and handed on is for this hive alone, not for the sessions it starts.
  const { [PICKUP_TOKEN]: given, ...rest } = env;
  const token = given === undefined || given === "" ? null : given;
  if (token === null) return pickUp(id, home, rest, null, output);
  // A claim handed on that this hive does not take, as when it refuses the run or fails before it, is given up, so
  // that hive resume, or the next pass of hive watch, can claim the run.
  let took = false;
  try {
    return await pickUp(id, home, rest, token, output, () => (took = true));
  } finally {
    if (!took && /^\d{8}T\d{6}Z-[0-9a-f]{4}$/.test(id)) giveUpPickup(runDir(home, id), token);
  }
}

/**
 * Picks the run up as runResume says, taking the claim handed on with
 * `token` when it is given, and calling `taken` once it holds the claim.
 */
async function pickUp(
  id: string,
  home: string,
  env: NodeJS.ProcessEnv,
  token: string | null,
  output: Output,
  taken: () => void = () => {},
): Promise<number> {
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
  const refused = refusal(state, last?.kind === "session" ? last.worker : null);
  const factory = state.start.factory;
  // The model was checked when the run started: a run whose blueprint hive can't run would not have started.
  const checked = refused === null ? checkBlueprint(factory.blueprint!, factory.foreman, factory.workers) : null;
  if (checked === null || !checked.ok) {
    const reasons = checked === null ? [refused!] : checked.reasons.map((reason) => `run ${id}: ${reason}`);
    for (const reason of reasons) output.err(`hive: ${reason}`);
    output.err(`hive: run ${id} was not picked up`);
    return 1;
  }

  const run = { id, dir: runDir(home, id) };
  const n = nextPickup(events);
  const handed = token === null ? false : takePickup(run.dir, n, token);
  const claimed = handed === true ? null : typeof handed === "string" ? `run ${id}: ${handed}` : claimPickup(run.dir, id, n);
  if (claimed !== null) {
    output.err(`hive: ${claimed}`);
    output.err(`hive: run ${id} was not picked up`);
    return 1;
  }
  taken();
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
