// hive repo set <owner/name> <path>: records the local clone a repository's
// worktrees are made from, in hive's home on this machine, outside any tree.

import { checkClone, parseRepoName, repoKey, setRepo } from "../home.ts";
import type { Output } from "./validate.ts";

/** Records the clone and returns 0, or says why it can't and returns 1, recording nothing. */
export function runRepoSet(repo: string, clonePath: string, home: string, output: Output): number {
  const name = parseRepoName(repo);
  if (name === null) {
    output.err(`hive: ${repo} is not an owner/name, as acme/shop is`);
    return 1;
  }
  const check = checkClone(clonePath);
  if (!check.ok) {
    output.err(`hive: ${check.message}`);
    return 1;
  }
  setRepo(home, name, check.path);
  output.out(`${repoKey(name)}: ${check.path}`);
  return 0;
}
