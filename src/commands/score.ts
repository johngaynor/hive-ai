// hive score <tree> <run>: judges a run that has ended with the tree's
// scorers, and prints each score with what it rests on, never changing the run.

import { readTree } from "../loader/read.ts";
import { resolve } from "../loader/resolve.ts";
import { scoreRun } from "../score.ts";
import type { ScoreLine } from "../score.ts";
import { foldRun, readEvents, runDir } from "../store/log.ts";
import type { RunEvent, RunState } from "../store/log.ts";
import { formatError } from "./validate.ts";
import type { Output } from "./validate.ts";

/**
 * Scores the run `id` in the home with the scorers of the tree at `treePath`,
 * as the tree is now, each judge given `judgeSeconds` to answer, and prints a
 * line for each target: its score, or why it has none. Gives 0 when every target is scored, and 1 when a target has no
 * score, or the tree or the run is refused, which judges nothing.
 */
export function runScore(
  treePath: string,
  id: string,
  judgeSeconds: number,
  home: string,
  env: NodeJS.ProcessEnv,
  output: Output,
): number {
  const result = resolve(readTree(treePath));
  if (!result.ok) {
    for (const error of result.errors) output.err(formatError(error));
    output.err(`hive: ${treePath} is not a valid tree, so no run was scored`);
    return 1;
  }
  // In the order of their folders, as the loader read them, not that of the record's keys, which puts an integer-like slug first.
  const scorers = Object.values(result.factory.scorers).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  if (scorers.length === 0) {
    output.err(`hive: ${treePath} declares no scorers in scorers/, so there is nothing to score run ${id} with`);
    return 1;
  }
  let events: RunEvent[];
  try {
    events = readEvents(home, id);
  } catch (error) {
    // An unknown run, or a log that can't be read, as one with a line that is not an event.
    output.err(`hive: ${(error as Error).message}`);
    return 1;
  }
  const state = foldRun(id, events);
  if (state === null) {
    output.err(`hive: run ${id} has no start in its log, so it can't be scored`);
    return 1;
  }
  if (state.end === null) {
    output.err(`hive: run ${id} has not ended: ${notEnded(state)}, so it can't be scored yet`);
    return 1;
  }
  const lines = scoreRun({
    run: { id, dir: runDir(home, id), events },
    scorers,
    env,
    judgeSeconds,
    each: (line) => output.out(formatLine(line, id)),
  });
  return lines.every((line) => line.result.ok) ? 0 : 1;
}

/** Where a run that has not ended is, as foldRun tells it. */
function notEnded(state: RunState): string {
  switch (state.status) {
    case "stopped": {
      const at = state.stopped?.stage == null ? "" : ` at the stage ${state.stopped.stage}`;
      return `it stopped${at}, for hive resume to pick up`;
    }
    case "waiting":
      return `it waits at the gate ${state.waiting!.gate} of the stage ${state.waiting!.stage}, for hive answer`;
    case "checking":
      return "it waits for the checks of its pull requests, which hive watch follows";
    default:
      return "it is still running, or was killed, for hive resume to pick up";
  }
}

/**
 * `<scorer>, on <target>, of run <run>: <label>, scoring <score>, which passes
 * at <passingScore>. <reason>`, or `which fails, below <passingScore>`, or
 * `no score, since <why>.`
 */
export function formatLine(line: ScoreLine, id: string): string {
  const head = `${line.scorer.name}, on ${line.about}, of run ${id}:`;
  if (!line.result.ok) return `${head} no score, since ${line.result.why.replace(/\.+$/, "")}.`;
  const { label, passes, reason } = line.result;
  const verdict = passes ? `which passes at ${line.scorer.passingScore}` : `which fails, below ${line.scorer.passingScore}`;
  return `${head} ${label.value}, scoring ${label.score}, ${verdict}.${reason === "" ? "" : ` ${reason}`}`;
}
