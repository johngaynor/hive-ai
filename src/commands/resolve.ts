// hive resolve <tree>: prints the factory model hive works from.

import { readTree } from "../loader/read.ts";
import { resolve } from "../loader/resolve.ts";
import { formatError } from "./validate.ts";
import type { Output } from "./validate.ts";

/**
 * Prints the tree's resolved model as JSON on stdout, and returns 0, or prints
 * each error as `hive validate` does, on stderr, and returns 1.
 */
export function runResolve(treePath: string, output: Output): number {
  const tree = readTree(treePath);
  const result = resolve(tree);
  if (!result.ok) {
    for (const error of result.errors) output.err(formatError(error));
    output.err(`${treePath}: ${result.errors.length} ${result.errors.length === 1 ? "error" : "errors"}`);
    return 1;
  }
  output.out(JSON.stringify(result.factory, null, 2));
  return 0;
}
