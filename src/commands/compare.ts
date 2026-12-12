// hive compare <result> <result>: puts two kept results of the same benchmark
// suite side by side, as kept in HIVE_HOME/benchmarks/<id>/, task by task,
// with each one's pass rate. It changes nothing.

import { describeTrial } from "../benchmark.ts";
import { UnknownResultError, readResult } from "../store/benchmarks.ts";
import type { BenchmarkState, TrialResult } from "../store/benchmarks.ts";
import type { Output } from "./validate.ts";

const LABELS = ["first", "second"] as const;

/**
 * Prints the two results side by side and returns 0, or says why it can't and
 * returns 1: an id the home keeps no result for, or results of different
 * suites, as their starts name them.
 */
export function runCompare(ids: [string, string], home: string, output: Output): number {
  const states: BenchmarkState[] = [];
  for (const id of ids) {
    try {
      states.push(readResult(home, id));
    } catch (error) {
      if (!(error instanceof UnknownResultError)) throw error;
      output.err(`hive: ${error.message}`);
    }
  }
  if (states.length !== 2) return 1;
  const [a, b] = states as [BenchmarkState, BenchmarkState];
  if (a.start.suite.name !== b.start.suite.name) {
    output.err(
      `hive: ${a.id} is a result of the suite ${a.start.suite.name}, and ${b.id} of the suite ${b.start.suite.name}, so they can't be compared`,
    );
    return 1;
  }
  for (const line of formatComparison(a, b)) output.out(line);
  return 0;
}

/** The comparison's lines: a header naming each result, a row for each trial, and each result's pass rate. */
export function formatComparison(a: BenchmarkState, b: BenchmarkState): string[] {
  const results = [a, b];
  const header = table(results.map((state, i) => [LABELS[i]!, state.id, describeResult(state)]));
  const key = (trial: TrialResult) => JSON.stringify([trial.task, trial.configuration]);
  const of = (state: BenchmarkState) => new Map(state.trials.map((trial) => [key(trial), trial]));
  const found = results.map(of);
  // In the first result's order, then each trial only the second has, in its order.
  const keys = [...new Set([...a.trials, ...b.trials].map(key))];
  const rows = keys.map((k) => {
    const trial = (found[0]!.get(k) ?? found[1]!.get(k))!;
    return [describeTrial(trial.task, trial.configuration), ...found.map((trials) => verdict(trials.get(k)))];
  });
  const rates = table(results.map((state, i) => {
    const passed = state.trials.filter((trial) => trial.outcome === "pass").length;
    return [LABELS[i]!, `${passed}/${state.trials.length} passed`];
  }));
  return [
    `Two results of the suite ${a.start.suite.name}, side by side:`,
    ...header,
    "",
    ...table([["trial", ...LABELS], ...rows]),
    "",
    ...rates,
  ];
}

/** The tree a result ran, at which commit and whether it had changed since, and how the result ended, when not with every trial done. */
function describeResult(state: BenchmarkState): string {
  const { commit, changed } = state.start;
  const tree = commit === null ? "of the tree in no git commit" : `of the tree at ${commit}, ${changed ? "with changes since" : "unchanged since"}`;
  if (state.end === null) return `${tree}, which has no end`;
  if (state.end.stopped !== null) return `${tree}, stopped on ${state.end.stopped} with the trials after it not run`;
  return tree;
}

/**
 * How a trial ended in a result, or `-` when the result has no such trial. A
 * trial still pending was never run, as when a signal stopped the benchmark
 * before it, and one still running never ended, as when the benchmark was
 * killed during it.
 */
function verdict(trial: TrialResult | undefined): string {
  if (trial === undefined) return "-";
  switch (trial.outcome) {
    case "pass":
    case "fail":
      return trial.outcome;
    case "notrun":
    case "pending":
      return "not run";
    case "unjudged":
      return "not judged";
    case "running":
      return "not ended";
  }
}

/** Rows as lines, each indented by two, with each column but the last padded to its widest cell, and two spaces between. */
function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => `  ${row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]! + 2))).join("")}`);
}
