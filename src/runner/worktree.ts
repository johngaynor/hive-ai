// The local runner: a run's sessions work in git worktrees on this machine,
// made from the clones `hive repo set` records, each on the run's branch. A
// delivery stage commits each worktree's change there, and pushes the branch
// to the clone's origin, never forced.

import { spawnSync } from "node:child_process";

export type WorktreeResult = { ok: true } | { ok: false; message: string };

/**
 * Adds a worktree of the clone at `dest`, on a new branch `branch` that starts
 * at `commit`, or detached at `commit` when `branch` is `null`, as for a run
 * whose start an earlier hive logged.
 */
export function addWorktree(clone: string, commit: string, dest: string, branch: string | null): WorktreeResult {
  const on = branch === null ? ["--detach"] : ["-b", branch];
  // A partial clone fetches the files it checks out from its remote, so nothing may ask then either.
  const add = spawnSync("git", ["-C", clone, "worktree", "add", ...on, "--quiet", "--", dest, commit], {
    encoding: "utf8",
    env: noninteractive(clone, process.env),
  });
  if (add.error !== undefined) return { ok: false, message: `could not run git: ${add.error.message}` };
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
  const git = (...args: string[]) => spawnSync("git", ["-C", clone, ...args], { encoding: "utf8", env });
  const failed = (what: string, result: ReturnType<typeof git>) =>
    result.error !== undefined
      ? `could not run git: ${result.error.message}`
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

/** How long the fetch of a pinned commit has, after which it is stopped. */
export const PIN_FETCH_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The commit `sha` in the clone: looked for there first, with `git cat-file
 * -e`, and otherwise fetched from its `origin` by its SHA, with no tags and
 * nothing that can ask, as noninteractive() says, stopped after
 * PIN_FETCH_TIMEOUT_MS. Only the clone's objects change: the fetch updates no
 * branch and no remote-tracking ref.
 */
export function pinnedCommit(clone: string, sha: string): Pinned {
  const env = noninteractive(clone, process.env);
  const git = (...args: string[]) =>
    spawnSync("git", ["-C", clone, ...args], { encoding: "utf8", env, timeout: PIN_FETCH_TIMEOUT_MS, killSignal: "SIGKILL" });
  // Read as a commit's SHA alone, so that nothing in it is taken as an option or a revision of another kind.
  if (!/^[0-9a-f]{40}$/i.test(sha)) return { ok: false, reason: `${sha} is not a commit's full SHA` };
  const has = () => git("cat-file", "-e", `${sha}^{commit}`).status === 0;
  if (has()) return { ok: true, commit: sha.toLowerCase() };
  if (git("remote", "get-url", "origin").status !== 0) return { ok: false, reason: "the clone does not have it, and has no origin to fetch it from" };
  const fetch = git("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", sha.toLowerCase());
  if (fetch.error !== undefined) {
    const timedOut = (fetch.error as NodeJS.ErrnoException).code === "ETIMEDOUT";
    return {
      ok: false,
      reason: timedOut
        ? `the clone does not have it, and git fetch from its origin did not end within ${PIN_FETCH_TIMEOUT_MS / 1000} seconds`
        : `the clone does not have it, and git could not run: ${fetch.error.message}`,
    };
  }
  if (fetch.status !== 0) {
    return { ok: false, reason: `neither the clone nor its origin has it: git fetch origin failed: ${oneLine(fetch.stderr) || `exit code ${fetch.status}`}` };
  }
  if (!has()) return { ok: false, reason: "the clone's origin gave no such commit" };
  return { ok: true, commit: sha.toLowerCase() };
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
  const result = spawnSync("git", ["-C", worktree, ...args], { encoding: "utf8", env: noninteractive(worktree, process.env) });
  const shown = `git ${args.join(" ")}`;
  if (result.error !== undefined) return { ok: false, message: `could not run ${shown} in ${worktree}: ${result.error.message}` };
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
