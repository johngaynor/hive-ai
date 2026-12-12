// The local runner: a run's sessions work in git worktrees on this machine,
// made from the clones `hive repo set` records, each on the run's branch, or
// detached for a benchmark's trial, which makes no branch, and for a run an
// earlier hive started, which logged none. A delivery stage commits each
// worktree's change on the run's branch, and pushes the branch to the clone's
// origin, never forced. A run sent back on a conflict has its default branch
// merged in, never rebased, for its session to settle.

import { spawn, spawnSync } from "node:child_process";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type WorktreeResult = { ok: true } | { ok: false; message: string };

/**
 * How long one git command may take before hive stops it, so that a remote
 * that stops answering never holds a run, or a watch pass, for good: long
 * enough to fetch a large repository.
 */
export const GIT_TIMEOUT_MS = 10 * 60 * 1000;

/** Why git could not be run, with how long it was given when hive stopped it for taking too long. */
function couldNotRun(error: Error): string {
  return (error as NodeJS.ErrnoException).code === "ETIMEDOUT"
    ? `git took longer than ${GIT_TIMEOUT_MS / 1000} seconds, so hive stopped it`
    : `could not run git: ${error.message}`;
}

/**
 * Adds a worktree of the clone at `dest`, on a new branch `branch` that starts
 * at `commit`, or detached at `commit` when `branch` is `null`, as for a
 * benchmark's trial, or a run whose start an earlier hive logged.
 */
export function addWorktree(clone: string, commit: string, dest: string, branch: string | null): WorktreeResult {
  const on = branch === null ? ["--detach"] : ["-b", branch];
  // A partial clone fetches the files it checks out from its remote, so nothing may ask then either.
  const add = spawnSync("git", ["-C", clone, "worktree", "add", ...on, "--quiet", "--", dest, commit], {
    encoding: "utf8",
    env: noninteractive(clone, process.env),
    timeout: GIT_TIMEOUT_MS,
  });
  if (add.error !== undefined) return { ok: false, message: couldNotRun(add.error) };
  if (add.status !== 0) {
    return { ok: false, message: `git worktree add failed in ${clone}: ${add.stderr.trim()}` };
  }
  return { ok: true };
}

/**
 * Where a run's branch starts in a clone: at the default branch of its
 * `origin`, as it is there now, which it fetches, or why it can't.
 */
export type StartPoint = { ok: true; base: string; commit: string } | { ok: false; reason: string };

/**
 * Finds the default branch of the clone's `origin` with `git ls-remote
 * --symref`, fetches it into `refs/remotes/origin/<branch>`, and gives that
 * branch and its commit. Only the clone's remote-tracking ref changes. git is
 * never left to ask anything, as noninteractive() says, so an `origin` that
 * needs a password fails.
 */
export function startPoint(clone: string): StartPoint {
  const env = noninteractive(clone, process.env);
  const git = (...args: string[]) => spawnSync("git", ["-C", clone, ...args], { encoding: "utf8", env, timeout: GIT_TIMEOUT_MS });
  const failed = (what: string, result: ReturnType<typeof git>) =>
    result.error !== undefined
      ? `${what}: ${couldNotRun(result.error)}`
      : `${what} failed: ${oneLine(result.stderr) || `exit code ${result.status}`}`;

  if (git("remote", "get-url", "origin").status !== 0) return { ok: false, reason: "it has no origin" };
  const remote = git("ls-remote", "--symref", "origin", "HEAD");
  if (remote.error !== undefined || remote.status !== 0) {
    return { ok: false, reason: failed("git ls-remote origin", remote) };
  }
  const base = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(remote.stdout)?.[1];
  if (base === undefined) return { ok: false, reason: "origin names no default branch" };
  const fetch = git("fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`);
  if (fetch.error !== undefined || fetch.status !== 0) {
    return { ok: false, reason: failed(`git fetch origin ${base}`, fetch) };
  }
  const commit = git("rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}^{commit}`);
  if (commit.status !== 0) return { ok: false, reason: `origin/${base} names no commit after the fetch` };
  return { ok: true, base, commit: commit.stdout.trim() };
}

/** A commit a benchmark's task pins, as its clone has it, or why the clone can't have it. */
export type Pinned = { ok: true; commit: string } | { ok: false; reason: string };

/** How long each git command that looks for or fetches a pinned commit has, after which it is stopped. */
export const PIN_FETCH_TIMEOUT_MS = 5 * 60 * 1000;

/** How a git command that was given a time limit ended. */
export interface Bounded {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Why it could not be run, or `null`. */
  error: string | null;
  /** Whether it was stopped at its limit. */
  timedOut: boolean;
  /** The interrupt, terminate or hangup hive was sent while it ran, and passed on to it, or `null`. */
  passed: NodeJS.Signals | null;
}

/** The signals passed on to a git command that runs in a group of its own, which the terminal's no longer reach. */
const PASSED: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Runs git with `args` in a process group of its own, with nothing on its
 * stdin, and once `ms` have passed kills the whole group: git, and each
 * process it started to reach a remote, such as ssh or git-remote-https,
 * which would otherwise be left waiting on the network after git was killed.
 * Since the terminal's signals no longer reach the group, an interrupt, a
 * terminate or a hangup hive is sent while git runs is passed on to the
 * whole group, as a session's are passed on to it.
 */
export function boundedGit(args: string[], env: NodeJS.ProcessEnv, ms: number): Promise<Bounded> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let passed: NodeJS.Signals | null = null;
    let settled = false;
    const child = spawn("git", args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        // The group's id is git's pid, since it leads a group of its own.
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        // The group has ended already.
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup("SIGKILL");
    }, ms);
    const handlers = PASSED.map(
      (signal) =>
        [
          signal,
          () => {
            passed ??= signal;
            signalGroup(signal);
          },
        ] as const,
    );
    for (const [signal, handler] of handlers) process.on(signal, handler);
    const done = (result: Omit<Bounded, "stdout" | "stderr" | "timedOut" | "passed">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const [signal, handler] of handlers) process.off(signal, handler);
      resolve({ ...result, stdout, stderr, timedOut, passed });
    };
    child.on("error", (error) => done({ status: null, error: error.message }));
    child.on("close", (status) => done({ status, error: null }));
  });
}

/**
 * The commit `sha` in the clone: looked for there first, with `git cat-file
 * -e`, and otherwise fetched from its `origin` by its SHA, with no tags and
 * nothing that can ask, as noninteractive() says. Each git command is stopped
 * after `ms`, with every process it started, as boundedGit() says. `stopping`
 * gives the stop signal hive has been sent, if any, and none of the git
 * commands is started once it has one, so that a signal that came while
 * another of them ran, or between them, stops all that follows. Only the
 * clone's objects change: the fetch updates no branch and no remote-tracking
 * ref.
 */
export async function pinnedCommit(
  clone: string,
  sha: string,
  env: NodeJS.ProcessEnv = process.env,
  ms: number = PIN_FETCH_TIMEOUT_MS,
  stopping: () => NodeJS.Signals | null = () => null,
): Promise<Pinned> {
  const quiet = noninteractive(clone, env);
  const git = (...args: string[]) => boundedGit(["-C", clone, ...args], quiet, ms);
  /** Why the git command `what` is not started, once hive has been sent a stop signal, or `null`. */
  const before = (what: string) => {
    const signal = stopping();
    return signal === null ? null : `hive was sent ${signal}, so it did not start ${what}`;
  };
  const limit = `${ms / 1000} ${ms === 1000 ? "second" : "seconds"}`;
  // Read as a commit's SHA alone, so that nothing in it is taken as an option or a revision of another kind.
  if (!/^[0-9a-f]{40}$/i.test(sha)) return { ok: false, reason: `${sha} is not a commit's full SHA` };
  const commit = sha.toLowerCase();
  const stopped = (what: string, result: Bounded) =>
    result.passed !== null ? `${what} was stopped by ${result.passed}, which hive passed on to it` : null;
  const look = async (): Promise<boolean | string> => {
    const not = before("git cat-file");
    if (not !== null) return not;
    const found = await git("cat-file", "-e", `${commit}^{commit}`);
    if (found.timedOut) return `git cat-file did not end within ${limit}, so hive stopped it`;
    return stopped("git cat-file", found) ?? found.status === 0;
  };
  const had = await look();
  if (typeof had === "string") return { ok: false, reason: had };
  if (had) return { ok: true, commit };
  const notRemote = before("git remote");
  if (notRemote !== null) return { ok: false, reason: notRemote };
  const remote = await git("remote", "get-url", "origin");
  if (remote.timedOut) return { ok: false, reason: `git remote did not end within ${limit}, so hive stopped it` };
  const remoteStopped = stopped("git remote", remote);
  if (remoteStopped !== null) return { ok: false, reason: remoteStopped };
  if (remote.status !== 0) return { ok: false, reason: "the clone does not have it, and has no origin to fetch it from" };
  const notFetch = before("git fetch from its origin");
  if (notFetch !== null) return { ok: false, reason: `the clone does not have it, and ${notFetch}` };
  const fetch = await git("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", commit);
  if (fetch.timedOut) {
    return { ok: false, reason: `the clone does not have it, and git fetch from its origin did not end within ${limit}, so hive stopped it` };
  }
  if (fetch.error !== null) return { ok: false, reason: `the clone does not have it, and git could not run: ${fetch.error}` };
  const fetchStopped = stopped("git fetch from its origin", fetch);
  if (fetchStopped !== null) return { ok: false, reason: `the clone does not have it, and ${fetchStopped}` };
  if (fetch.status !== 0) {
    return { ok: false, reason: `neither the clone nor its origin has it: git fetch origin failed: ${oneLine(fetch.stderr) || `exit code ${fetch.status}`}` };
  }
  const fetched = await look();
  if (typeof fetched === "string") return { ok: false, reason: fetched };
  if (!fetched) return { ok: false, reason: "the clone's origin gave no such commit" };
  return { ok: true, commit };
}

/**
 * The environment for a git command that reaches the clone's remote with no
 * one to answer it, so that nothing it runs can ask anything:
 *
 * - git asks for no username or password on the terminal;
 * - an empty GIT_ASKPASS ends git's search for an askpass, so that neither
 *   core.askPass nor SSH_ASKPASS opens a dialog;
 * - Git Credential Manager, where it is the credential helper, opens no window;
 * - ssh runs in batch mode, so that it asks for no passphrase, password or new
 *   host key. The ssh command git would run is kept, from GIT_SSH_COMMAND or
 *   else the clone's core.sshCommand, in git's order, with `-o BatchMode=yes`
 *   added. A GIT_SSH program, which git runs only when neither is set, is left
 *   as it is, since it may not be ssh, nor take ssh's options.
 */
export function noninteractive(clone: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const quiet: NodeJS.ProcessEnv = { ...env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GCM_INTERACTIVE: "never" };
  const configured = spawnSync("git", ["-C", clone, "config", "--get", "core.sshCommand"], { encoding: "utf8" });
  const ssh = env.GIT_SSH_COMMAND || (configured.status === 0 ? configured.stdout.trim() : "") || (env.GIT_SSH ? null : "ssh");
  if (ssh !== null) quiet.GIT_SSH_COMMAND = `${ssh} -o BatchMode=yes`;
  return quiet;
}

/** The first line of git's message, which says what went wrong, as a warning gives it. */
function oneLine(text: string): string {
  return text.trim().split("\n")[0]!.trim();
}

/** The URL of the clone's `origin`, as `git config --get remote.origin.url` gives it, or `null` when it has none. */
export function originUrl(clone: string): string | null {
  const got = spawnSync("git", ["-C", clone, "config", "--get", "remote.origin.url"], { encoding: "utf8" });
  return got.status === 0 && got.stdout.trim() !== "" ? got.stdout.trim() : null;
}

/** A git step a delivery stage takes in a worktree: its output, or why it failed, with the command and what git printed. */
export type GitStep<T> = ({ ok: true } & T) | { ok: false; message: string };

/** Runs git in the worktree, with nothing that can ask, and gives its output or why it failed. */
function gitIn(worktree: string, args: string[]): GitStep<{ stdout: string }> {
  const result = spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", env: noninteractive(worktree, process.env), timeout: GIT_TIMEOUT_MS });
  const shown = `git ${args.join(" ")}`;
  if (result.error !== undefined) return { ok: false, message: `${shown} in ${worktree}: ${couldNotRun(result.error)}` };
  if (result.status !== 0) {
    const said = result.stderr.trim() || result.stdout.trim() || `exit code ${result.status}`;
    return { ok: false, message: `${shown} failed in ${worktree}: ${said}` };
  }
  return { ok: true, stdout: result.stdout };
}

/** Whether the worktree has a change git would commit: a file changed, added or removed, and not ignored. */
export function changed(worktree: string): GitStep<{ changed: boolean }> {
  const status = gitIn(worktree, ["status", "--porcelain", "--untracked-files=all"]);
  return status.ok ? { ok: true, changed: status.stdout.trim() !== "" } : status;
}

/** Commits every change in the worktree, `git add -A`, on the branch it is on, with the message given. */
export function commit(worktree: string, message: string): GitStep<object> {
  const added = gitIn(worktree, ["add", "-A"]);
  if (!added.ok) return added;
  const made = gitIn(worktree, ["commit", "--quiet", "-m", message]);
  return made.ok ? { ok: true } : made;
}

/** How many commits the worktree's HEAD has that `base`, the commit its branch started at, does not. */
export function ahead(worktree: string, base: string): GitStep<{ ahead: number }> {
  const counted = gitIn(worktree, ["rev-list", "--count", `${base}..HEAD`]);
  return counted.ok ? { ok: true, ahead: Number(counted.stdout.trim()) } : counted;
}

/**
 * Takes into the worktree's branch, by a merge with `--no-edit`, never by a
 * rebase, any commits the same branch on `origin` has that it lacks, such as
 * the merge the forge's Update branch made there, so that a push after it
 * needs no force. A branch `origin` does not have yet has nothing to take. A
 * merge that conflicts is undone, and the worktree left as it was.
 */
export function takeRemote(worktree: string, branch: string): GitStep<object> {
  const listed = gitIn(worktree, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  if (!listed.ok) return listed;
  if (listed.stdout.trim() === "") return { ok: true };
  const remote = `refs/remotes/origin/${branch}`;
  const fetched = gitIn(worktree, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${branch}:${remote}`]);
  if (!fetched.ok) return fetched;
  const merged = gitIn(worktree, ["merge", "--quiet", "--no-edit", remote]);
  if (merged.ok) return { ok: true };
  gitIn(worktree, ["merge", "--abort"]);
  return merged;
}

/** Pushes the branch to the same branch on the worktree's `origin`, never forced, with nothing that can ask. */
export function push(worktree: string, branch: string): GitStep<object> {
  const pushed = gitIn(worktree, ["push", "--quiet", "origin", `refs/heads/${branch}:refs/heads/${branch}`]);
  return pushed.ok ? { ok: true } : pushed;
}

/**
 * Merges the default branch `base` of the worktree's `origin` into its
 * branch, for a run sent back on a conflict: fetches it into
 * `refs/remotes/origin/<base>`, then runs `git merge --no-commit --no-ff`,
 * so that the merge is left under way, for the session to settle its
 * conflicts by editing files, and for the delivery stage's next commit to
 * conclude it. Never rebases. A merge already under way, as for a run
 * picked up once it had merged, is left as it is. Keeps the files in
 * conflict for the send-back `sendBack`, the time it was logged at, with
 * those its earlier merges kept, and gives them, from the worktree's root,
 * `[]` when it merged clean, or why it failed.
 */
export function mergeBase(worktree: string, base: string, sendBack: string): GitStep<{ files: string[] }> {
  // The files a merge for this send-back left in conflict before, as a merge the session concluded by its own commit,
  // markers and all, before hive was stopped and picked the stage up, are kept: the merge again adds to them.
  const recorded = conflictRecord(worktree, sendBack);
  if (!recorded.ok) return recorded;
  if (!merging(worktree)) {
    const fetched = gitIn(worktree, ["fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`]);
    if (!fetched.ok) return fetched;
    const result = spawnSync("git", ["-C", worktree, "merge", "--no-commit", "--no-ff", "--quiet", `refs/remotes/origin/${base}`], {
      encoding: "utf8",
      env: noninteractive(worktree, process.env),
      timeout: GIT_TIMEOUT_MS,
    });
    if (result.error !== undefined) return { ok: false, message: `git merge in ${worktree}: ${couldNotRun(result.error)}` };
    // git merge exits 1 when it stops on conflicts, and leaves the merge under way.
    const listed = unmerged(worktree);
    if (!listed.ok) return listed;
    if (result.status !== 0 && listed.files.length === 0) {
      const said = result.stderr.trim() || result.stdout.trim() || `exit code ${result.status}`;
      return { ok: false, message: `git merge origin/${base} failed in ${worktree}: ${said}` };
    }
  }
  // A merge under way, whether this one or one a hive stopped before it kept its record left, is read from git's
  // index, which no session has touched yet when hive merges or picks the stage up.
  const listed = unmerged(worktree);
  if (!listed.ok) return listed;
  const files = [...new Set([...(recorded.files ?? []), ...listed.files])];
  const kept = recordConflicts(worktree, sendBack, files);
  return kept.ok ? { ok: true, files } : kept;
}

/**
 * Where the worktree keeps the files git left in conflict when hive merged
 * its default branch in: a file in the worktree's own git folder, which no
 * commit takes and which outlives the merge, whatever the session does with
 * git's index or commits.
 */
function conflictFile(worktree: string): GitStep<{ file: string }> {
  const found = gitIn(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "hive-conflicts"]);
  return found.ok ? { ok: true, file: found.stdout.trim() } : found;
}

/**
 * Keeps the files that hive's merges for the send-back `sendBack`, as the
 * time it was logged at, left in conflict: its name on the first line, then
 * the files, NUL-separated, in place of any kept before. Written aside and
 * renamed into place, so that it is never read half written.
 */
function recordConflicts(worktree: string, sendBack: string, files: string[]): GitStep<{}> {
  const where = conflictFile(worktree);
  if (!where.ok) return where;
  const aside = `${where.file}.${process.pid}`;
  try {
    writeFileSync(aside, `${sendBack}\n${files.map((file) => `${file}\0`).join("")}`);
    renameSync(aside, where.file);
  } catch (error) {
    rmSync(aside, { force: true });
    return { ok: false, message: `${where.file} could not be written: ${(error as Error).message}` };
  }
  return { ok: true };
}

/**
 * The files hive's merges for the send-back `sendBack` left in conflict, or
 * `null` when the worktree kept none for it: none at all, as when hive was
 * stopped before it kept them, or one for an earlier send-back, which is
 * none of this one's. Gives why the record could not be read.
 */
function conflictRecord(worktree: string, sendBack: string): GitStep<{ files: string[] | null }> {
  const where = conflictFile(worktree);
  if (!where.ok) return where;
  let text: string;
  try {
    text = readFileSync(where.file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, files: null };
    return { ok: false, message: `${where.file} could not be read: ${(error as Error).message}` };
  }
  const newline = text.indexOf("\n");
  if (newline === -1 || text.slice(0, newline) !== sendBack) return { ok: true, files: null };
  return { ok: true, files: paths(text.slice(newline + 1)) };
}

/** Whether a merge is under way in the worktree: its MERGE_HEAD names a commit. */
function merging(worktree: string): boolean {
  return gitIn(worktree, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]).ok;
}

/** The paths git printed with -z, NUL-separated, as they are, with no quoting of non-ASCII names. */
function paths(stdout: string): string[] {
  return stdout.split("\0").filter((name) => name !== "");
}

/** The files in conflict in the worktree's merge, from its root, as git's index has them. */
function unmerged(worktree: string): GitStep<{ files: string[] }> {
  const listed = gitIn(worktree, ["diff", "-z", "--name-only", "--diff-filter=U"]);
  return listed.ok ? { ok: true, files: paths(listed.stdout) } : listed;
}

/** A line git writes to open or close a conflict: seven < or > at its start, then a space or its end. */
const CONFLICT_MARKER = /^(<{7}|>{7})( |$)/m;

/**
 * The files of the worktree that still hold a conflict marker, from its root,
 * among those git left in conflict when hive merged its default branch in
 * for the send-back `sendBack`, as it kept them, or as git's index lists them
 * while a merge it kept nothing for is under way: so that a delivery stage never commits a conflict
 * the session left unsettled, whatever it did with git's index or commits,
 * and never refuses a file the default branch brought in that holds a line
 * like a marker of its own. Gives why a file could not be read.
 */
export function unsettled(worktree: string, sendBack: string): GitStep<{ files: string[] }> {
  const recorded = conflictRecord(worktree, sendBack);
  if (!recorded.ok) return recorded;
  let conflicted = recorded.files;
  if (conflicted === null) {
    if (!merging(worktree)) return { ok: true, files: [] };
    const listed = unmerged(worktree);
    if (!listed.ok) return listed;
    conflicted = listed.files;
  }
  const files: string[] = [];
  for (const file of conflicted) {
    let text: string;
    try {
      text = readFileSync(path.join(worktree, file), "utf8");
    } catch (error) {
      // A file removed since holds no marker, nor does a submodule, which git lists as a folder.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EISDIR") continue;
      return { ok: false, message: `${path.join(worktree, file)} could not be read for conflict markers: ${(error as Error).message}` };
    }
    if (CONFLICT_MARKER.test(text)) files.push(file);
  }
  return { ok: true, files };
}
