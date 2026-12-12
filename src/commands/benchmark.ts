// hive benchmark <tree> <suite>: runs a benchmark suite the tree declares,
// each task under each configuration as a trial of its own, judges each, and
// keeps the result in HIVE_HOME/benchmarks/<id>/.

import { describeTrial, runSuite } from "../benchmark.ts";
import { readTree, treeFiles, treeVersion } from "../loader/read.ts";
import { resolve } from "../loader/resolve.ts";
import { benchmarksDir, foldBenchmark, readBenchmarkEvents } from "../store/benchmarks.ts";
import type { BenchmarkEvent } from "../store/benchmarks.ts";
import { listed } from "../handoff.ts";
import { thisHive } from "./run.ts";
import { formatError } from "./validate.ts";
import type { Output } from "./validate.ts";
import type { BlueprintStage } from "../model.ts";

/**
 * Runs the suite whose folder in the tree's benchmarks/ is `slug`, each judge
 * given `judgeSeconds` to answer, and prints a line for each trial: its
 * verdict, or why it was not run or not judged, with its run, then the
 * result's id and its pass rate. Gives 0 when every trial ran and was judged,
 * and 1 when one was not, or the tree or the suite is refused, which runs
 * nothing.
 */
export async function runBenchmark(
  treePath: string,
  slug: string,
  judgeSeconds: number,
  home: string,
  env: NodeJS.ProcessEnv,
  output: Output,
): Promise<number> {
  const tree = readTree(treePath);
  const result = resolve(tree);
  if (!result.ok) {
    for (const error of result.errors) output.err(formatError(error));
    output.err(`hive: ${treePath} is not a valid tree, so no benchmark was run`);
    return 1;
  }
  const factory = result.factory;
  if (!Object.hasOwn(factory.benchmarks, slug)) {
    // In the order of their folders, as the loader read them, not that of the record's keys, which puts an integer-like slug first.
    const suites = Object.keys(factory.benchmarks).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const has = suites.length === 0 ? "it declares no suites in benchmarks/" : `its suites are ${listed(suites)}`;
    output.err(`hive: ${treePath} has no benchmark suite ${slug} in benchmarks/: ${has}`);
    return 1;
  }
  const suite = factory.benchmarks[slug]!;
  let benchmark: { id: string; dir: string };
  try {
    benchmark = await runSuite({
      factory,
      tree: treePath,
      version: treeVersion(treePath, treeFiles(tree, promptFiles(Object.values(factory.blueprint?.stages ?? {})))),
      suite,
      options: { home, env, output, hive: thisHive() },
      judgeSeconds,
      each: (event) => {
        const line = formatEvent(event);
        if (line !== null) output.out(line);
      },
    });
  } catch (error) {
    output.err(`hive: the benchmark could not go on: ${(error as Error).message}`);
    return 1;
  }
  const state = foldBenchmark(benchmark.id, readBenchmarkEvents(benchmark.dir))!;
  const passed = state.trials.filter((trial) => trial.outcome === "pass").length;
  const total = state.trials.length;
  const rate = total === 0 ? "" : ` (${Math.round((passed / total) * 100)}%)`;
  const stopped = state.end?.stopped == null ? "" : `, stopped on ${state.end.stopped} with the trials after it not run`;
  output.out(
    `Benchmark ${benchmark.id} of ${suite.name}, kept in ${benchmarksDir(home)}/${benchmark.id}: ${passed} of ${total} ${total === 1 ? "trial" : "trials"} passed${rate}${stopped}.`,
  );
  return state.trials.every((trial) => trial.outcome === "pass" || trial.outcome === "fail") ? 0 : 1;
}

/** The prompt file each stage reads its prompt from, in nested scopes too, from the tree's root. */
function promptFiles(stages: BlueprintStage[]): string[] {
  return stages.flatMap((stage) => [
    ...(stage.promptFile === null ? [] : [stage.promptFile]),
    ...promptFiles(Object.values(stage.scope?.stages ?? {})),
  ]);
}

/**
 * A trial's line, once it is known: `<trial>: pass, in run <run>. <reason>`,
 * or `fail`, or `not judged, in run <run>, since <why>.`, or `not run, since
 * <why>.` An event that ends no trial has none.
 */
export function formatEvent(event: BenchmarkEvent): string | null {
  const reason = (text: string) => text.replace(/\.+$/, "");
  switch (event.kind) {
    case "verdict": {
      const head = `${describeTrial(event.task, event.configuration)}: ${event.verdict}, in run ${event.run}.`;
      return event.reason === "" ? head : `${head} ${event.reason}`;
    }
    case "unjudged":
      return `${describeTrial(event.task, event.configuration)}: not judged, in run ${event.run}, since ${reason(event.reason)}.`;
    case "notrun":
      return `${describeTrial(event.task, event.configuration)}: not run, since ${reason(event.reason)}.`;
    default:
      return null;
  }
}
