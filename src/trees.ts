// The trees this machine runs automations of: HIVE_HOME/trees.json, which maps
// each tree's name to its folder, as repos.json maps each repository to its
// clone. hive tree set and hive tree remove write it, and hive watch's
// trigger pass reads it.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A tree's name: letters, digits, `.`, `_` and `-`, starting with a letter or a digit. */
export const TREE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function treesFile(home: string): string {
  return path.join(home, "trees.json");
}

/** Each listed tree's folder, by its name; `{}` when none is listed. Throws, saying why, when the file can't be read. */
export function readTrees(home: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(treesFile(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  let trees: unknown;
  try {
    trees = JSON.parse(text);
  } catch (error) {
    throw new Error(`${treesFile(home)} is not JSON hive can read: ${(error as Error).message}`);
  }
  if (typeof trees !== "object" || trees === null || Array.isArray(trees)) {
    throw new Error(`${treesFile(home)} does not hold an object`);
  }
  return trees as Record<string, string>;
}

/** Lists a tree's folder under its name, in place of any folder listed under it before. */
export function setTree(home: string, name: string, folder: string): void {
  const entries = Object.entries(readTrees(home)).filter(([key]) => key !== name);
  entries.push([name, folder]);
  writeTrees(home, entries);
}

/** Takes a tree off the list, and gives whether it was on it. */
export function removeTree(home: string, name: string): boolean {
  const trees = readTrees(home);
  if (!Object.hasOwn(trees, name)) return false;
  writeTrees(home, Object.entries(trees).filter(([key]) => key !== name));
  return true;
}

function writeTrees(home: string, entries: [string, string][]): void {
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  mkdirSync(home, { recursive: true });
  // Written whole to a temp file, then renamed, so that a reader never sees half of it.
  const file = treesFile(home);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
  renameSync(temp, file);
}
