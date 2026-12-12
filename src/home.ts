// Hive's home on this machine: HIVE_HOME, or ~/.hive. It holds what belongs to
// this machine and to no tree: repos.json, which maps each repository's
// owner/name to the local clone its worktrees are made from, and runs/, with a
// folder for each run.

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** The home folder, as an absolute path. It may not exist yet. */
export function hiveHome(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.HIVE_HOME;
  return path.resolve(set === undefined || set === "" ? path.join(homedir(), ".hive") : set);
}

/** A repository's owner and name, as factory.yaml declares it. */
export interface RepoName {
  owner: string;
  name: string;
}

/** `owner/name` split at its last `/`, since an owner may hold one; `null` when either part is empty. */
export function parseRepoName(text: string): RepoName | null {
  const at = text.lastIndexOf("/");
  if (at <= 0 || at === text.length - 1) return null;
  return { owner: text.slice(0, at), name: text.slice(at + 1) };
}

export function repoKey(repo: RepoName): string {
  return `${repo.owner}/${repo.name}`;
}

/**
 * A repository's `owner/name` with its case folded, by which two names of one
 * repository match: GitHub's owners and names are not case-sensitive, and
 * nor is a Mac's disk, where each one's worktree is made.
 */
export function foldedRepoKey(repo: RepoName): string {
  return repoKey(repo).toLowerCase();
}

/** Each repository's clone, by its `owner/name`; `{}` when none is set. */
export function readRepos(home: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path.join(home, "repos.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let repos: unknown;
  try {
    repos = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path.join(home, "repos.json")} is not JSON hive can read: ${(error as Error).message}`);
  }
  if (typeof repos !== "object" || repos === null || Array.isArray(repos)) {
    throw new Error(`${path.join(home, "repos.json")} does not hold an object`);
  }
  return repos as Record<string, string>;
}

/** Records the clone of a repository, in place of any clone set for it before. */
export function setRepo(home: string, repo: RepoName, clone: string): void {
  const repos = readRepos(home);
  const entries = Object.entries(repos).filter(([key]) => key !== repoKey(repo));
  entries.push([repoKey(repo), clone]);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  mkdirSync(home, { recursive: true });
  // Written whole to a temp file, then renamed, so that a reader never sees half of it.
  const file = path.join(home, "repos.json");
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
  renameSync(temp, file);
}

export type CloneCheck = { ok: true; path: string } | { ok: false; message: string };

/**
 * Checks that a folder is the top of a git clone's working tree, and gives it
 * with symlinks resolved. A folder inside a clone is not one.
 */
export function checkClone(folder: string): CloneCheck {
  const absolute = path.resolve(folder);
  try {
    if (!statSync(absolute).isDirectory()) return { ok: false, message: `${absolute} is not a folder` };
  } catch {
    return { ok: false, message: `${absolute}: no such folder` };
  }
  const real = realpathSync(absolute);
  const top = spawnSync("git", ["-C", real, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (top.status !== 0 || realpathSync(top.stdout.trim()) !== real) {
    return { ok: false, message: `${absolute} is not a git clone` };
  }
  return { ok: true, path: real };
}

/** The commit a clone's HEAD is at, or `null` when it has none. */
export function headCommit(clone: string): string | null {
  const head = spawnSync("git", ["-C", clone, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
    encoding: "utf8",
  });
  return head.status === 0 ? head.stdout.trim() : null;
}

/** The clone set for a repository, or `undefined` when none is. */
export function cloneOf(repos: Record<string, string>, repo: RepoName): string | undefined {
  const key = repoKey(repo);
  return Object.hasOwn(repos, key) ? repos[key] : undefined;
}
