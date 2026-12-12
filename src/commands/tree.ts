// hive tree set <name> <path> and hive tree remove <name>: list, or take off
// the list, a tree whose automations hive watch runs on this machine, in
// HIVE_HOME/trees.json, outside any tree.

import { realpathSync } from "node:fs";
import path from "node:path";
import { readTree } from "../loader/read.ts";
import { resolve } from "../loader/resolve.ts";
import { TREE_NAME, removeTree, setTree } from "../trees.ts";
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
  setTree(home, name, real);
  output.out(`${name}: ${real}`);
  return 0;
}

/** Takes the tree off the list and returns 0, or says it is not listed and returns 1. */
export function runTreeRemove(name: string, home: string, output: Output): number {
  if (!removeTree(home, name)) {
    output.err(`hive: no tree is listed as ${name}, so nothing was removed`);
    return 1;
  }
  output.out(`${name}: removed`);
  return 0;
}
