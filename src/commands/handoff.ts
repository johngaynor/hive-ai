// hive handoff <run>: records how a run's session says its work ended, from
// the block of `key: value` lines on its stdin.

import { recordHandoff } from "../handoff.ts";
import type { Output } from "./validate.ts";

/** Records the hand-off and returns 0, or says why it can't and returns 1. */
export function runHandoff(id: string, block: string, home: string, output: Output): number {
  const result = recordHandoff(home, id, block);
  if (result.ok) {
    output.out(`hive: recorded the hand-off of run ${id}: ${result.event.status}: ${result.event.summary}`);
    return 0;
  }
  for (const reason of result.reasons) output.err(`hive: ${reason}`);
  output.err(
    result.logged
      ? `hive: the hand-off was not recorded; its refusal is in the run's log`
      : `hive: the hand-off was not recorded`,
  );
  return 1;
}
