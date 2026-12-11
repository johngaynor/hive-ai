// hive run <tree> <ask>: runs the tree's foreman on the ask.

import { runForeman } from "../run.ts";
import type { Output } from "./validate.ts";

export function runRun(treePath: string, ask: string, home: string, env: NodeJS.ProcessEnv, output: Output): Promise<number> {
  return runForeman(treePath, ask, { home, env, output });
}
