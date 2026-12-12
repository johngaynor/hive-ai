// hive validate <tree>: checks a tree and says what is wrong with it.

import { readTree } from "../loader/read.ts";
import type { TreeError } from "../loader/read.ts";
import { validateTree } from "../loader/validate.ts";

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Prints each error, or that the tree is valid, and returns the exit code: 0 valid, 1 not. */
export function runValidate(treePath: string, output: Output): number {
  const tree = readTree(treePath);
  const errors = validateTree(tree);
  if (errors.length > 0) {
    for (const error of errors) output.err(formatError(error));
    output.err(`${treePath}: ${errors.length} ${errors.length === 1 ? "error" : "errors"}`);
    return 1;
  }
  output.out(`${treePath}: valid`);
  for (const folder of tree.unchecked) {
    output.out(`${treePath}: ${folder} is not checked yet; hive checks factory.yaml, workers/, automations/, webhooks/, scorers/ and benchmarks/ so far`);
  }
  return 0;
}

export function formatError(error: TreeError): string {
  return error.field === undefined
    ? `${error.file}: ${error.message}`
    : `${error.file}: ${error.field}: ${error.message}`;
}
