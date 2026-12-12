// hive answer <run> <gate> <answer> [<words>...]: records a human's answer to
// the gate a run waits at, with what they said, then carries the run on from
// its log, in the foreground, as hive resume does: to the stage of the edge
// the answer takes, or, when it passes the gate, to the next gate the stage's
// hand-off opened, or once each is answered, to the stage the hand-off named,
// and on to its end or its next gate. An answer whose edge goes to end ends
// the run there, as failed, with the gate, the answer and the words as why,
// and starts no session. It refuses, and
// records nothing, an answer the gate does not list, a run that does not
// exist, has ended or does not wait at that gate, a gate already answered,
// and any answer run from inside a run's session, which HIVE_RUN marks: only
// a human answers a gate. Of two hive answer at once, one claims the run's
// pickup before it records its answer, and the other is refused. At a
// delivery stage's gate it refuses merged and closed, which hive watch
// records from what a human did on GitHub, through the same claim, record
// and carry-on (takeAnswer).

import { rmSync } from "node:fs";
import path from "node:path";
import { checkAnswer, recordAnswer } from "../gates.ts";
import type { AnsweredBy } from "../gates.ts";
import { foldRun, readEvents, runDir } from "../store/log.ts";
import { carryOn, claimPickup, nextPickup } from "./resume.ts";
import type { Output } from "./validate.ts";

/** Records the answer and carries the run on, and gives hive's exit code, as hive run does; 1 when it is refused. */
export async function runAnswer(
  id: string,
  gate: string,
  answer: string,
  words: string,
  home: string,
  env: NodeJS.ProcessEnv,
  output: Output,
): Promise<number> {
  const refuse = (reasons: string[]) => {
    for (const reason of reasons) output.err(`hive: ${reason}`);
    output.err(`hive: nothing was recorded`);
    return 1;
  };
  if (env.HIVE_RUN !== undefined && env.HIVE_RUN !== "") {
    return refuse(["hive answer takes a human's answer, and HIVE_RUN says it was run from inside a run's session"]);
  }
  const taken = await takeAnswer(home, id, gate, answer, words, undefined, env, output);
  return taken.ok ? taken.code : refuse(taken.reasons);
}

export type Taken = { ok: true; code: number } | { ok: false; reasons: string[] };

/**
 * Checks the answer, claims the run's pickup, records the answer, checked
 * again now that the run is claimed, and carries the run on from its log.
 * Gives the exit code of the carry-on, as hive run's, or why the answer was
 * refused, with nothing recorded.
 */
export async function takeAnswer(
  home: string,
  id: string,
  gate: string,
  answer: string,
  words: string,
  by: AnsweredBy,
  env: NodeJS.ProcessEnv,
  output: Output,
): Promise<Taken> {
  const checked = checkAnswer(home, id, gate, answer, by);
  if (!checked.ok) return checked;

  const dir = runDir(home, id);
  const n = nextPickup(checked.events);
  const claimed = claimPickup(dir, id, n);
  if (claimed !== null) return { ok: false, reasons: [claimed] };
  // Checked again now that the run is claimed, since another hive may have answered it since it was read.
  const recorded = recordAnswer(home, id, gate, answer, words, by);
  if (!recorded.ok) {
    rmSync(path.join(dir, `pickup.${n}`), { force: true });
    return recorded;
  }
  output.err(`hive: run ${id}: the gate ${gate} is answered ${answer}${by === "watch" ? " by hive watch" : ""}`);
  // The answer was just logged, after the start.
  return { ok: true, code: await carryOn(foldRun(id, readEvents(home, id))!, home, env, output) };
}
