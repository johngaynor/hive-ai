// The watch: hive's own pass over the runs that wait on the forge, which hive
// watch runs once, or every minute until none waits. OFS's automations start a
// new run rather than carrying a waiting one on, so this is hive's. A run
// waits on the forge from its delivery stage's pull requests until its end
// (the fold's `checking`). A pass reads every run's log, as hive waiting does,
// then asks the forge about all their pull requests in one call, as ocnus's
// watch does, and for each run:
//
// 1. It logs what it saw, a `seen` event, only when that differs from the last
//    one of the current entry.
// 2. A pull request closed without merging is the answer closed to the
//    stage's gate, and every pull request merged is the answer merged, each
//    recorded by the watch, with what GitHub showed as its words, through the
//    same claim, record and carry-on as hive answer: merged ends the run done,
//    and closed takes its edge, which ends the run as an answer's edge to end
//    does, or takes it to a stage, whose session runs in the pass, and from
//    which it may come back to wait on GitHub again. When the gate has not
//    opened yet, it is logged first.
// 3. Otherwise, a pull request in conflict with its default branch, or one
//    whose checks failed once none still runs, sends the run back, the
//    conflict first: it claims the run's pickup, as hive answer does, checks
//    that nothing but what a watch saw was logged since it read the log, then
//    logs a `sendback` event, with each failed check's name, link and the end
//    of its log, and starts hive resume on the run detached, in a process of
//    its own, with its output in runs/<run>/resume.<n>.log, handing it the
//    claim, and goes on to the other runs. hive resume enters the stage of the delivery stage's edge that names the reason
//    under `x-hive.forge`, under that stage's cap, as blueprint.ts says. A
//    run is sent back once for a reason at a pull request's head: at the same
//    head, it waits.
// 4. Otherwise, with the gate not open, it opens the gate once the checks on
//    each pull request's newest commit have passed, or no check has shown on
//    it for NO_CHECKS_MS, as on a repository that runs none: the fold then
//    reads waiting, so hive waiting lists it and hive answer takes its other
//    answers.
// 5. A pull request still open that the forge says is only behind its
//    default branch, with no conflict, it has the forge bring up to date, by
//    a merge on the forge's side, while its head is still the commit the pass
//    saw, and once for that head, whether the forge takes it or refuses: an
//    `updated` event logs it. No session starts for it. When the run next
//    delivers, deliver.ts takes the forge's merge into the run's branch before
//    it pushes.
//
// A run whose current entry has an answer or a send-back that did not go on,
// as when hive answer or the watch was killed, is left for hive resume,
// which the pass names. A run that a send-back's hive resume carries on
// still waits on the forge, as it comes back to its delivery stage. Nothing
// here merges a pull request: the watch only reads the forge.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, rmSync } from "node:fs";
import path from "node:path";
import { isDelivery } from "./blueprint.ts";
import { forgeFor } from "./forge/forge.ts";
import type { Forge, PullAnswer, PullRef, PullSeen } from "./forge/forge.ts";
import { listed } from "./handoff.ts";
import type { ForgeEvent } from "./model.ts";
import { takeAnswer } from "./commands/answer.ts";
import { PICKUP_TOKEN, claimPickup, isAlive, nextPickup, passPickup } from "./commands/resume.ts";
import { thisHive } from "./commands/run.ts";
import { WAITING_EXIT } from "./run.ts";
import type { Output } from "./commands/validate.ts";
import { UnknownRunError, appendEvent, foldRun, listRuns, readEvents, runDir } from "./store/log.ts";
import type { GateEvent, Pull, RunEvent, RunState, SeenEvent, SendBackEvent, SentBackPull, UpdatedEvent } from "./store/log.ts";

/** How long no check may show on a pull request's newest commit before the watch takes it that the repository runs none. */
export const NO_CHECKS_MS = 3 * 60 * 1000;

/** What a pass did with a run. */
export interface WatchMove {
  run: string;
  /** The gate opened, the answer merged or closed recorded, a pull request's update asked, the run sent back, or the run left for hive resume. */
  kind: "gate" | "merged" | "closed" | "updated" | "sendback" | "resume";
}

export interface WatchPassResult {
  moves: WatchMove[];
  /** Whether a run still waits on the forge once the pass is done. */
  waiting: boolean;
  /** Whether every run's log was read and the forge asked about every pull request. */
  ok: boolean;
  /** When the forge is not signed in, what its tool says, and the pass changed nothing. */
  signedOut?: string;
}

/** A run that waits on the forge, with what the pass needs of it. */
interface Watched {
  id: string;
  state: RunState;
  events: RunEvent[];
  stage: string;
  pulls: Pull[];
  forge: Forge;
}

/**
 * Runs one pass over every run in the home, as the top of this file says, and
 * gives what it did. It says each move, and each run it could not read or
 * ask about, on `output`.
 */
export async function watchPass(home: string, env: NodeJS.ProcessEnv, output: Output, now: () => Date = () => new Date()): Promise<WatchPassResult> {
  const moves: WatchMove[] = [];
  let ok = true;
  // Whether a run that a send-back's hive resume carries on will come back to wait on the forge.
  let sentBack = false;
  const watched: Watched[] = [];
  for (const id of listRuns(home)) {
    let events: RunEvent[];
    try {
      events = readEvents(home, id);
    } catch (error) {
      // A run's folder is made before its start is logged: one with no log yet waits on nothing.
      if (error instanceof UnknownRunError) continue;
      output.err(`hive: run ${id} was skipped, since its log can't be read: ${(error as Error).message}`);
      ok = false;
      continue;
    }
    const state = foldRun(id, events);
    if (state === null || state.end !== null) continue;
    if (state.checking === null) {
      if (carriedOnFromSendBack(events, state)) sentBack = true;
      continue;
    }
    if (state.answer !== null) {
      // Carried on by a hive that runs now, the run goes on by itself.
      const pickedUp = events.findLastIndex((event) => event.kind === "resumed") > events.lastIndexOf(state.answer);
      if (pickedUp && state.pid !== null && isAlive(state.pid)) continue;
      output.err(
        `hive: run ${id}: its answer ${state.answer.answer} to the gate ${state.answer.gate} is logged, and it did not go on: pick it up with hive resume ${id}`,
      );
      moves.push({ run: id, kind: "resume" });
      continue;
    }
    if (state.sendBack !== null) {
      // The send-back's hive resume carries the run on by itself.
      const pickedUp = events.findLastIndex((event) => event.kind === "resumed") > events.lastIndexOf(state.sendBack);
      if (pickedUp && state.pid !== null && isAlive(state.pid)) {
        sentBack = true;
        continue;
      }
      output.err(`hive: run ${id}: it was sent back on ${state.sendBack.reason}, and did not go on: pick it up with hive resume ${id}`);
      moves.push({ run: id, kind: "resume" });
      continue;
    }
    const forge = forgeOf(state, env);
    if (forge === null) {
      output.err(`hive: run ${id}: its pull requests are on no forge hive watches`);
      ok = false;
      continue;
    }
    watched.push({ id, state, events, stage: state.checking.stage, pulls: state.checking.pulls, forge });
  }
  if (watched.length === 0) return { moves, waiting: sentBack, ok };

  // Signed out, the pass changes nothing.
  const forge = watched[0]!.forge;
  const auth = forge.auth();
  if (!auth.ok) return { moves, waiting: true, ok: false, signedOut: auth.message };

  const refs: PullRef[] = watched.flatMap((run) => run.pulls.map((pull) => ({ owner: pull.owner, name: pull.name, number: pull.number })));
  const asked = forge.pulls(refs);
  if (!asked.ok) {
    output.err(`hive: GitHub could not be asked about the pull requests: ${asked.message}`);
    return { moves, waiting: true, ok: false };
  }

  let waiting = sentBack;
  let from = 0;
  for (const run of watched) {
    const answers = asked.answers.slice(from, from + run.pulls.length);
    from += run.pulls.length;
    const failed = answers.flatMap((answer, i) => (answer.ok ? [] : [`${run.pulls[i]!.url}: ${answer.message}`]));
    if (failed.length > 0) {
      for (const why of failed) output.err(`hive: run ${run.id}: GitHub gave no answer for ${why}`);
      ok = false;
      waiting = true;
      continue;
    }
    const seen = answers.map((answer) => (answer as Extract<PullAnswer, { ok: true }>).seen);
    const move = await watchRun(home, run, seen, env, output, now());
    for (const kind of move.kinds) moves.push({ run: run.id, kind });
    if (move.waits) waiting = true;
  }
  return { moves, waiting, ok };
}

/** The forge a run's pull requests are on: that of the repositories its start prepared, which a delivery stage puts up on one. */
function forgeOf(state: RunState, env: NodeJS.ProcessEnv): Forge | null {
  const first = state.checking!.pulls[0];
  const repo = state.start.factory.repositories.find((r) => r.owner === first?.owner && r.name === first?.name);
  return forgeFor(repo?.codeForge ?? null, env);
}

/** Logs what the watch saw of one run, and moves it as the top of this file says. */
async function watchRun(
  home: string,
  run: Watched,
  seen: PullSeen[],
  env: NodeJS.ProcessEnv,
  output: Output,
  now: Date,
): Promise<{ kinds: WatchMove["kind"][]; waits: boolean }> {
  const dir = runDir(home, run.id);
  const entry = run.events.slice(run.events.findLastIndex((event) => event.kind === "stage") + 1);
  const seens = entry.filter((event): event is SeenEvent => event.kind === "seen");
  // The run's log as this pass has it, with the seen event it logs.
  const logged = [...run.events];
  if (JSON.stringify(seens.at(-1)?.pulls) !== JSON.stringify(seen)) {
    const event: SeenEvent = { kind: "seen", at: now.toISOString(), stage: run.stage, pulls: seen };
    appendEvent(dir, event);
    seens.push(event);
    logged.push(event);
  }

  const stage = run.state.start.factory.blueprint?.stages[run.stage];
  const named = stage === undefined || !isDelivery(stage) ? undefined : Object.entries(stage.gates)[0];
  if (named === undefined) {
    output.err(`hive: run ${run.id}: the stage ${run.stage} has no gate the watch can open`);
    return { kinds: [], waits: true };
  }
  const [name, gate] = named;
  const open = run.state.waiting !== null;
  const openGate = () => {
    const event: GateEvent = { kind: "gate", at: now.toISOString(), stage: run.stage, gate: name, prompt: gate.prompt, answers: [...(gate.answers ?? [])] };
    appendEvent(dir, event);
  };

  const closed = seen.filter((pull) => pull.state === "closed");
  const merged = seen.every((pull) => pull.state === "merged");
  if (closed.length > 0 || merged) {
    const answer = closed.length > 0 ? "closed" : "merged";
    const words =
      answer === "closed"
        ? `GitHub shows ${closed.length === 1 ? "a pull request" : "pull requests"} closed without merging: ${listed(closed.map((pull) => pull.url))}`
        : `GitHub shows ${seen.length === 1 ? "the pull request" : "every pull request"} merged: ${listed(seen.map((pull) => pull.url))}`;
    if (!open) openGate();
    output.err(`hive: run ${run.id}: hive watch saw its pull requests ${answer} on GitHub`);
    const taken = await takeAnswer(home, run.id, name, answer, words, "watch", env, output);
    if (!taken.ok) {
      // Another hive has the run: it goes on there.
      for (const reason of taken.reasons) output.err(`hive: run ${run.id}: ${reason}`);
      return { kinds: [], waits: true };
    }
    // The answer's edge may take the run to a stage rather than to end, as closed may, from which it can come back
    // to wait on GitHub again: the carry-on's exit says whether it waits.
    return { kinds: [answer], waits: taken.code === WAITING_EXIT };
  }

  const sent = sendBackOf(run, seen);
  if (sent !== null) {
    // The run's pickup is claimed before the send-back is logged, as hive answer claims it before it records an answer,
    // so that two watches, or a watch and hive answer, never both act on what they read.
    // Anything logged since the pass read the log, as an answer, leaves the send-back to the next pass, which reads it.
    // What another watch saw changes nothing.
    const moved = () => readEvents(home, run.id).slice(logged.length).some((event) => event.kind !== "seen");
    const standDown = () => {
      output.err(`hive: run ${run.id}: its log changed while hive watch read it, so the next pass looks at it again`);
      return { kinds: [], waits: true };
    };
    // Read again before the claim, as fetching the logs may have taken a while, so that the pickup claimed is the next.
    if (moved()) return standDown();
    const n = nextPickup(logged);
    const token = randomBytes(16).toString("hex");
    const claimed = claimPickup(dir, run.id, n, token);
    if (claimed !== null) {
      output.err(`hive: run ${run.id}: ${claimed}`);
      return { kinds: [], waits: true };
    }
    const release = () => rmSync(path.join(dir, `pickup.${n}`), { force: true });
    // Checked again now that the run is claimed.
    if (moved()) {
      release();
      return standDown();
    }
    const event: SendBackEvent = { kind: "sendback", at: now.toISOString(), stage: run.stage, reason: sent.reason, pulls: sent.pulls };
    appendEvent(dir, event);
    const what =
      sent.reason === "conflict"
        ? `${listed(sent.pulls.map((pull) => pull.url))} in conflict with its default branch`
        : `a check fail on ${listed(sent.pulls.map((pull) => pull.url))}`;
    output.err(`hive: run ${run.id}: hive watch saw ${what}, so it sends the run back`);
    const started = resumeDetached(home, run.id, n, token, env);
    if (!started.ok) {
      release();
      output.err(`hive: run ${run.id}: hive resume could not be started: ${started.message}: pick it up with hive resume ${run.id}`);
      return { kinds: ["resume"], waits: true };
    }
    passPickup(dir, n, token, started.pid);
    output.err(`hive: run ${run.id}: hive resume carries it on, pid ${started.pid}, with its output in ${started.log}`);
    return { kinds: ["sendback"], waits: true };
  }

  const kinds: WatchMove["kind"][] = [];
  if (!open && seen.every((pull) => pull.checks === "passed" || noChecksFor(seens, pull, now))) {
    openGate();
    output.err(`hive: run ${run.id}: the checks of its pull requests passed, so it waits at the gate ${name} of the stage ${run.stage} to be merged`);
    kinds.push("gate");
  }
  if (updateBehind(dir, run, seen, output, now)) kinds.push("updated");
  return { kinds, waits: true };
}

/**
 * Has the forge bring each open pull request that is only behind its default
 * branch up to date, at the head the pass saw, unless the run's log has asked
 * already for that head, and logs an `updated` event for each it asked about.
 * Gives whether it asked about any.
 */
function updateBehind(dir: string, run: Watched, seen: PullSeen[], output: Output, now: Date): boolean {
  const asked = run.events.filter((event): event is UpdatedEvent => event.kind === "updated");
  let any = false;
  seen.forEach((pull, i) => {
    if (pull.state !== "open" || !pull.behind || pull.head === "") return;
    if (asked.some((event) => event.url === pull.url && event.head === pull.head)) return;
    const ref = run.pulls[i]!;
    const updated = run.forge.updateBranch({ owner: ref.owner, name: ref.name, number: ref.number }, pull.head);
    const event: UpdatedEvent = { kind: "updated", at: now.toISOString(), stage: run.stage, url: pull.url, head: pull.head };
    const short = pull.head.slice(0, 7);
    if (updated.ok) {
      output.err(`hive: run ${run.id}: ${pull.url} is behind its default branch, so hive watch asked GitHub to bring it up to date at its head ${short}`);
    } else {
      event.refused = updated.message;
      output.err(`hive: run ${run.id}: GitHub did not bring ${pull.url} up to date at its head ${short}: ${updated.message}; hive watch asks again once its head moves`);
    }
    appendEvent(dir, event);
    any = true;
  });
  return any;
}

/**
 * Whether no check has shown on the pull request's head for NO_CHECKS_MS: from
 * the first `seen` event of the entry since which it has been at that head
 * with no check.
 */
function noChecksFor(seens: SeenEvent[], pull: PullSeen, now: Date): boolean {
  if (pull.checks !== "none") return false;
  let since: string | null = null;
  for (const event of seens) {
    const then = event.pulls.find((p) => p.url === pull.url);
    if (then !== undefined && then.head === pull.head && then.checks === "none") since ??= event.at;
    else since = null;
  }
  return since !== null && now.getTime() - Date.parse(since) >= NO_CHECKS_MS;
}

/**
 * What the watch sends the run back on, from what it sees, or `null`: the
 * pull requests open in conflict with their default branch, else those whose
 * checks failed, once none still runs, with each failed check's log, leaving
 * out each one the run was sent back for already, for the same reason, at
 * the same head.
 */
function sendBackOf(run: Watched, seen: PullSeen[]): { reason: ForgeEvent; pulls: SentBackPull[] } | null {
  const before = run.events.filter((event): event is SendBackEvent => event.kind === "sendback");
  const fresh = (reason: ForgeEvent, pull: PullSeen) =>
    !before.some((event) => event.reason === reason && event.pulls.some((sent) => sent.url === pull.url && sent.head === pull.head));
  const pick = (reason: ForgeEvent, holds: (pull: PullSeen) => boolean) =>
    seen.flatMap((pull, i) => (pull.state === "open" && holds(pull) && fresh(reason, pull) ? [{ pull, ref: run.pulls[i]! }] : []));
  const conflicts = pick("conflict", (pull) => pull.conflict === true);
  if (conflicts.length > 0) {
    return { reason: "conflict", pulls: conflicts.map(({ pull, ref }) => ({ owner: ref.owner, name: ref.name, url: pull.url, head: pull.head, failed: [] })) };
  }
  const failed = pick("check-failed", (pull) => pull.checks === "failed");
  if (failed.length === 0) return null;
  return {
    reason: "check-failed",
    pulls: failed.map(({ pull, ref }) => ({
      owner: ref.owner,
      name: ref.name,
      url: pull.url,
      head: pull.head,
      failed: run.forge.failedLogs({ owner: ref.owner, name: ref.name, number: ref.number }, pull.failed ?? []),
    })),
  };
}

/**
 * Starts `hive resume <run>` in a process of its own, which outlives the
 * watch, with its output in runs/<run>/resume.<n>.log, and hands it the
 * run's pickup <n>, which the watch claimed with the token. Gives its pid and
 * that file, or why it could not start.
 */
function resumeDetached(
  home: string,
  id: string,
  n: number,
  token: string,
  env: NodeJS.ProcessEnv,
): { ok: true; pid: number; log: string } | { ok: false; message: string } {
  const log = path.join(runDir(home, id), `resume.${n}.log`);
  const [command, ...args] = thisHive();
  let fd: number;
  try {
    fd = openSync(log, "a");
  } catch (error) {
    return { ok: false, message: `${log} could not be opened: ${(error as Error).message}` };
  }
  try {
    const child = spawn(command!, [...args, "resume", id], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...env, HIVE_HOME: home, [PICKUP_TOKEN]: token },
    });
    // A spawn that fails says so on its own: the run is left for hive resume, which the next pass names.
    child.on("error", () => {});
    child.unref();
    if (child.pid === undefined) return { ok: false, message: `${command} did not start` };
    return { ok: true, pid: child.pid, log };
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether a run that is in none of its delivery stage's entries is carried on
 * by the hive resume a send-back started, which still runs: it comes back to
 * wait on the forge.
 */
function carriedOnFromSendBack(events: RunEvent[], state: RunState): boolean {
  const sent = events.findLastIndex((event) => event.kind === "sendback");
  if (sent === -1) return false;
  const resumed = events.findLastIndex((event) => event.kind === "resumed");
  return resumed > sent && state.pid !== null && isAlive(state.pid);
}
