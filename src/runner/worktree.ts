// The local runner: a run's sessions work in git worktrees on this machine,
// made from the clones `hive repo set` records.

import { spawnSync } from "node:child_process";

export type WorktreeResult = { ok: true } | { ok: false; message: string };

/** Adds a detached worktree of the clone at `dest`, checked out at `commit`. */
export function addWorktree(clone: string, commit: string, dest: string): WorktreeResult {
  const add = spawnSync("git", ["-C", clone, "worktree", "add", "--detach", "--quiet", "--", dest, commit], {
    encoding: "utf8",
  });
  if (add.error !== undefined) return { ok: false, message: `could not run git: ${add.error.message}` };
  if (add.status !== 0) {
    return { ok: false, message: `git worktree add failed in ${clone}: ${add.stderr.trim()}` };
  }
  return { ok: true };
}
