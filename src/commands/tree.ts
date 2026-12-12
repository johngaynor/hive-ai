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
  try {
    // Listed again in the same folder, the tree's schedules go on as they were.
    if (readTrees(home)[name] !== real) appendIntake(home, { kind: "listed", at: new Date().toISOString(), tree: name, folder: real });
    setTree(home, name, real);
  } catch (error) {
    output.err(`hive: ${(error as Error).message}`);
    output.err(`hive: ${name} was not listed`);
    return 1;
  }
  output.out(`${name}: ${real}`);
  return 0;
}

/** Takes the tree off the list and returns 0, or says why it can't and returns 1. */
export function runTreeRemove(name: string, home: string, output: Output): number {
  try {
    if (!Object.hasOwn(readTrees(home), name)) {
      output.err(`hive: no tree is listed as ${name}, so nothing was removed`);
      return 1;
    }
    appendIntake(home, { kind: "listed", at: new Date().toISOString(), tree: name, folder: null });
    removeTree(home, name);
  } catch (error) {
    output.err(`hive: ${(error as Error).message}`);
    output.err(`hive: ${name} was not removed`);
    return 1;
  }
  output.out(`${name}: removed`);
  return 0;
}
