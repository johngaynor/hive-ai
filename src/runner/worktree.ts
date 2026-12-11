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
function noninteractive(clone: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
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
