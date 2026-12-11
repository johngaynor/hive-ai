// The local runner: a run's sessions work in git worktrees on this machine,
// made from the clones `hive repo set` records, each on the run's branch.

import { spawnSync } from "node:child_process";

export type WorktreeResult = { ok: true } | { ok: false; message: string };

/**
 * Adds a worktree of the clone at `dest`, on a new branch `branch` that starts
 * at `commit`, or detached at `commit` when `branch` is `null`, as for a run
 * whose start an earlier hive logged.
 */
export function addWorktree(clone: string, commit: string, dest: string, branch: string | null): WorktreeResult {
  const on = branch === null ? ["--detach"] : ["-b", branch];
  const add = spawnSync("git", ["-C", clone, "worktree", "add", ...on, "--quiet", "--", dest, commit], {
    encoding: "utf8",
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
 * never left to ask for a password, so an `origin` that needs one fails.
 */
export function startPoint(clone: string): StartPoint {
  const git = (...args: string[]) =>
    spawnSync("git", ["-C", clone, ...args], { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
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

/** The first line of git's message, which says what went wrong, as a warning gives it. */
function oneLine(text: string): string {
  return text.trim().split("\n")[0]!.trim();
}
