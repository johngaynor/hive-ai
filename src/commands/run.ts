// hive run <tree> <ask>: runs the tree's foreman on the ask.

import path from "node:path";
import { runForeman } from "../run.ts";
import type { Output } from "./validate.ts";

/** The command that runs this hive: this node, with its options, on this CLI's file. */
export function thisHive(): string[] {
  return [process.execPath, ...process.execArgv, path.resolve(process.argv[1]!)];
}

export function runRun(treePath: string, ask: string, home: string, env: NodeJS.ProcessEnv, output: Output): Promise<number> {
  return runForeman(treePath, ask, { home, env, output, hive: thisHive() });
}
