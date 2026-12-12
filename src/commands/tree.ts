// hive tree set <name> <path> and hive tree remove <name>: list, or take off
// the list, a tree whose automations hive watch runs on this machine, in
// HIVE_HOME/trees.json, outside any tree. Each change of the list is logged
// in the intake log, as `listed`, so that the trigger pass sees each schedule
// of a tree listed again anew, rather than as one it last ran long ago.

import { realpathSync } from "node:fs";
import path from "node:path";
import { readTree } from "../loader/read.ts";
import { resolve } from "../loader/resolve.ts";
import { TREE_NAME, readTrees, removeTree, setTree } from "../trees.ts";
import { appendIntake } from "../triggers/log.ts";
import { formatError } from "./validate.ts";
import type { Output } from "./validate.ts";

/** Lists the tree and returns 0, or says why it can't and returns 1, listing nothing. */
export function runTreeSet(name: string, folder: string, home: string, output: Output): number {
  if (!TREE_NAME.test(name)) {
    output.err(`hive: ${name} is not a tree's name: use letters, digits, ., _ and -, starting with a letter or a digit`);
    return 1;
  }
  const result = resolve(readTree(folder));
  if (!result.ok) {
    for (const error of result.errors) output.err(formatError(error));
    output.err(`hive: ${folder} is not a valid tree, so it was not listed`);
    return 1;
  }
  const real = realpathSync(path.resolve(folder));
  let before: string | undefined;
  try {
    const trees = readTrees(home);
    before = Object.hasOwn(trees, name) ? trees[name] : undefined;
    setTree(home, name, real);
  } catch (error) {
    output.err(`hive: ${(error as Error).message}`);
    output.err(`hive: ${name} was not listed`);
    return 1;
  }
  // Listed again in the same folder, the tree's schedules go on as they were, and nothing is logged.
  if (before !== real && !logListed(home, name, real, before, output)) return 1;
  output.out(`${name}: ${real}`);
  return 0;
}

/** Takes the tree off the list and returns 0, or says why it can't and returns 1. */
export function runTreeRemove(name: string, home: string, output: Output): number {
  let before: string;
  try {
    const trees = readTrees(home);
    if (!Object.hasOwn(trees, name)) {
      output.err(`hive: no tree is listed as ${name}, so nothing was removed`);
      return 1;
    }
    before = trees[name]!;
    removeTree(home, name);
  } catch (error) {
    output.err(`hive: ${(error as Error).message}`);
    output.err(`hive: ${name} was not removed`);
    return 1;
  }
  if (!logListed(home, name, null, before, output)) return 1;
  output.out(`${name}: removed`);
  return 0;
}

/**
 * Logs, once the list has changed, that the tree `name` is listed in
 * `folder`, or, with `null`, taken off the list. When the log can't be
 * written, it puts the list back as it was, with the tree in `before`, or not
 * listed when that is undefined, says so, and gives `false`.
 */
function logListed(home: string, name: string, folder: string | null, before: string | undefined, output: Output): boolean {
  try {
    appendIntake(home, { kind: "listed", at: new Date().toISOString(), tree: name, folder });
    return true;
  } catch (error) {
    output.err(`hive: ${(error as Error).message}`);
  }
  const what = folder === null ? "removed" : "listed";
  try {
    if (before === undefined) removeTree(home, name);
    else setTree(home, name, before);
  } catch (error) {
    output.err(`hive: ${(error as Error).message}`);
    output.err(`hive: ${name} was ${what}, but the intake log could not record it, and the list could not be put back as it was`);
    return false;
  }
  output.err(`hive: ${name} was not ${what}, since the intake log could not record it`);
  return false;
}
