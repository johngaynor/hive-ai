// Running a benchmark suite (SPEC §5.8): each of its tasks once under each of
// its configurations, or once when it has none, as a trial. A trial is an
// ordinary run in the home's runs/, so that hive log shows it and hive score
// can score it, of a model derived for it from the resolved model, with
// nothing in the tree changed: the configuration's model or harness for each
// worker it names, and only what the suite benchmarks, a worker alone, one
// stage, or the whole blueprint with each edge into a delivery stage sent to
// end, so that no trial pushes or opens a pull request. It starts from the
// commits its task pins (run.ts). At a gate the suite gives an answer for
// under its `x-hive.answers`, the trial takes that answer, as hive answer
// takes a human's, and goes on, and at any other gate it ends there.
// Then the suite's correctness scorer, a judge as hive score's are, judges
// its run against its task's success criteria, pass or fail. Trials run one
// at a time, and each step is logged to the benchmark's result
// (store/benchmarks.ts).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDelivery } from "./blueprint.ts";
import { takeAnswer } from "./commands/answer.ts";
import { judge } from "./harness/judge.ts";
import type { Verdict } from "./harness/judge.ts";
import { claudeConfigDir } from "./harness/transcript.ts";
import { overrideHarness } from "./loader/resolve.ts";
import type { TreeVersion } from "./loader/read.ts";
import type {
  BenchmarkTask,
  BlueprintEdge,
  BlueprintScope,
  BlueprintStage,
  ResolvedFactory,
  ResolvedScorer,
  ResolvedSuite,
  SuiteConfiguration,
} from "./model.ts";
import { endTrialAtGate, runModel, suiteAnswer } from "./run.ts";
import type { RunFolder, RunOptions } from "./run.ts";
import { judgePrompt, runMaterial } from "./score.ts";
import { appendBenchmarkEvent, makeBenchmark } from "./store/benchmarks.ts";
import type { BenchmarkEvent } from "./store/benchmarks.ts";
import { foldRun, readEvents, runDir } from "./store/log.ts";
import type { StartEvent } from "./store/log.ts";

const END = "end";

/** An edge with no `when`, answer or forge event, to the stage `stage`. */
function plainEdge(stage: string): BlueprintEdge {
  return { stage, when: null, answer: null, forge: null };
}

/**
 * The model a trial of the suite runs under the configuration, or `null` for
 * a suite with none, derived from the resolved model as a copy, or why the
 * suite's target can't be run as a trial:
 *
 * - each worker the configuration names takes its model or harness, as
 *   workerDefaults' would be overridden;
 * - a `worker` target is that worker run alone on the task's prompt, with no
 *   blueprint, as the run's lead;
 * - a `stage` target is a blueprint of that stage alone, entered from start,
 *   with no gates, that goes to end; a delivery stage can't be one, since a
 *   trial puts nothing up;
 * - `scopeMode: task` is the whole blueprint, with each edge into a delivery
 *   stage sent to end, and the delivery stage dropped.
 */
export function trialModel(
  factory: ResolvedFactory,
  suite: ResolvedSuite,
  configuration: SuiteConfiguration | null,
): { ok: true; factory: ResolvedFactory } | { ok: false; reason: string } {
  // Copied in the model's own order of entries, so that the record's order is the same.
  const workers = Object.fromEntries(Object.entries(factory.workers).map(([name, worker]) => [name, { ...worker }]));
  for (const override of configuration?.workers ?? []) {
    // Validation has found each worker a configuration names.
    const worker = workers[override.worker]!;
    worker.harness = overrideHarness(worker.harness, override.model !== null ? { model: override.model } : { harness: override.harness! });
  }
  const target = suite.target;
  if ("worker" in target) return { ok: true, factory: { ...factory, workers, foreman: target.worker, blueprint: null } };
  const blueprint = factory.blueprint;
  if ("stage" in target) {
    const stage = blueprint === null ? undefined : Object.hasOwn(blueprint.stages, target.stage) ? blueprint.stages[target.stage] : undefined;
    // Validation has found the stage in the blueprint, though perhaps in a nested scope.
    if (blueprint === null || stage === undefined) {
      return { ok: false, reason: `the stage ${target.stage} is in a nested scope, which hive does not run yet` };
    }
    if (isDelivery(stage)) {
      return { ok: false, reason: `the stage ${target.stage} is a delivery stage, which puts a run's work up, and a trial puts nothing up` };
    }
    const alone: BlueprintStage = { ...stage, gates: {}, to: [plainEdge(END)] };
    return {
      ok: true,
      factory: { ...factory, workers, blueprint: { worker: blueprint.worker, start: [plainEdge(stage.name)], stages: Object.fromEntries([[stage.name, alone]]) } },
    };
  }
  if (blueprint === null) return { ok: true, factory: { ...factory, workers } };
  const delivery = new Set(Object.values(blueprint.stages).filter(isDelivery).map((stage) => stage.name));
  const redirect = (edges: BlueprintEdge[]) => edges.map((edge) => (delivery.has(edge.stage) ? { ...edge, stage: END } : edge));
  const scope: BlueprintScope = {
    worker: blueprint.worker,
    start: redirect(blueprint.start),
    stages: Object.fromEntries(
      Object.values(blueprint.stages)
        .filter((stage) => !delivery.has(stage.name))
        .map((stage) => [stage.name, { ...stage, to: redirect(stage.to) }]),
    ),
  };
  return { ok: true, factory: { ...factory, workers, blueprint: scope } };
}

/** The labels of the correctness scorer: pass, which scores 1, and fail, 0, with 1 to pass. */
export const PASS = "pass";
export const FAIL = "fail";

/**
 * The suite's built-in correctness scorer of a task: does the trial's work
 * meet the task's success criteria? Its model is the suite's
 * `correctnessScorer.model`, else scorerDefaults', else Claude Code's own.
 */
export function correctnessScorer(factory: ResolvedFactory, suite: ResolvedSuite, task: BenchmarkTask): ResolvedScorer {
  const rubric = [
    `You are judging a trial of the benchmark suite ${suite.name}: a run of the factory on one task, from the commits it`,
    "pins, which has ended. Judge whether its work meets the task's success criteria, from what run.md says the run did,",
    "the transcripts of its sessions, and above all the patches of the change it made in each repository.",
    "",
    "A trial ends at the first gate it comes to that its suite gives no answer for, and never puts its work up, so judge the",
    "work it did by then, as it is.",
    "",
    `## The task: ${task.title}`,
    "",
    "What the run was asked:",
    "",
    ...task.prompt.trim().split("\n").map((line) => `> ${line}`),
    "",
    "## Its success criteria",
    "",
    task.successCriteria.trim(),
    "",
    `Give \`${PASS}\` when the work meets every one of them, and \`${FAIL}\` when it falls short of any.`,
  ].join("\n");
  return {
    slug: "correctness",
    name: `the correctness scorer of ${suite.name}`,
    description: null,
    target: { scopeMode: "task" },
    labels: [
      { value: PASS, score: 1, description: "The work meets every success criterion." },
      { value: FAIL, score: 0, description: "The work falls short of one or more success criteria." },
    ],
    passingScore: 1,
    samplingRate: 100,
    model: suite.correctnessScorer.model ?? factory.scorerDefaults?.model ?? "",
    runner: suite.correctnessScorer.runner,
    secrets: [],
    mcpServers: {},
    rubric,
  };
}

/** A trial's verdict: pass or fail with the judge's reason, or why it has none. */
export type TrialVerdict = { ok: true; verdict: typeof PASS | typeof FAIL; reason: string } | { ok: false; why: string };

/**
 * Judges a trial's run that has ended with the correctness scorer: writes the
 * whole run's material to a temp folder, as hive score does for
 * `scopeMode: task`, judges it there, and removes the folder.
 */
export function judgeTrial(
  scorer: ResolvedScorer,
  run: { id: string; dir: string; events: ReturnType<typeof readEvents> },
  env: NodeJS.ProcessEnv,
  seconds: number,
): TrialVerdict {
  let folder: string | null = null;
  let verdict: Verdict;
  try {
    folder = mkdtempSync(path.join(tmpdir(), "hive-benchmark-"));
    const written = runMaterial(run, folder, claudeConfigDir(env));
    if (!written.ok) return { ok: false, why: written.why };
    const start = run.events.find((event): event is StartEvent => event.kind === "start");
    const sessions = run.events.some((event) => event.kind === "session");
    const unlogged = sessions
      ? []
      : ["", `The run logs no session${start?.factory.blueprint === null ? ", as a run with no blueprint does not" : ""}, so no transcript is here: judge it from what run.md and the patches show.`];
    const message = [
      `Judge the whole run ${run.id}, a trial of the benchmark, by the rubric of ${scorer.name}. The folder you are in holds:`,
      "",
      ...written.files.map((file) => `- ${file.file}: ${file.about}.`),
      ...unlogged,
    ].join("\n");
    verdict = judge({ cwd: folder, prompt: judgePrompt(scorer), message, model: scorer.model }, env, seconds);
  } catch (error) {
    return { ok: false, why: `hive could not write its material to judge: ${(error as Error).message}` };
  } finally {
    if (folder !== null) rmSync(folder, { recursive: true, force: true });
  }
  if (!verdict.ok) return verdict;
  if (verdict.label !== PASS && verdict.label !== FAIL) {
    return { ok: false, why: `the judge's label ${verdict.label} is not ${PASS} or ${FAIL}` };
  }
  return { ok: true, verdict: verdict.label, reason: verdict.reason };
}

/** A trial, as the benchmark's lines name it: its task, under its configuration when the suite has any. */
export function describeTrial(task: string, configuration: string | null): string {
  return configuration === null ? `the task ${task}` : `the task ${task} under ${configuration}`;
}

export interface SuiteRun {
  /** The model of the tree, as the loader resolved it. */
  factory: ResolvedFactory;
  /** The tree's folder, as it was given. */
  tree: string;
  /** The tree's commit, and whether it has changed since, as the loader read them. */
  version: TreeVersion;
  suite: ResolvedSuite;
  /** What each trial's run shares: the home, the environment, the output and the command that runs this hive. */
  options: RunOptions;
  /** How long the judge of each trial has to answer, in seconds. */
  judgeSeconds: number;
  /** Called with each event as soon as it is logged. */
  each?: (event: BenchmarkEvent) => void;
}

/**
 * Answers each gate a trial's run waits at that the suite gives an answer
 * for, through takeAnswer, as hive answer takes a human's, with words that
 * name the suite, which carries the run on to its end or its next gate, until
 * it ends, stops, or waits at a gate the suite gives no answer for, where it
 * ends the run, as a trial that comes to such a gate ends. Once the benchmark
 * has been sent a stop signal, it answers no gate, and ends a run that waits
 * at one there. An answer refused is said, and the run ended at its gate.
 */
async function answerGates(run: RunFolder, suite: ResolvedSuite, options: RunOptions, stopping: () => NodeJS.Signals | null): Promise<void> {
  const { home, env, output } = options;
  for (;;) {
    const state = foldRun(run.id, readEvents(home, run.id));
    if (state === null || state.end !== null || state.waiting === null) return;
    const waiting = state.waiting;
    const answer = stopping() === null ? suiteAnswer(suite.answers, waiting.stage, waiting.gate) : undefined;
    if (answer === undefined) {
      endTrialAtGate(run, waiting, output);
      return;
    }
    const words = `given by the benchmark suite ${suite.slug}`;
    const taken = await takeAnswer(home, run.id, waiting.gate, answer, words, undefined, env, output);
    if (!taken.ok) {
      for (const reason of taken.reasons) output.err(`hive: run ${run.id}: the suite's answer ${answer} was refused: ${reason}`);
      endTrialAtGate(run, waiting, output);
      return;
    }
  }
}

/** The signals that stop a benchmark once the trial or judge at work has ended. */
const STOPPING: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Runs each task of the suite under each of its configurations, or once with
 * none, in the suite's order of tasks and then of configurations, one at a
 * time, and logs each step to a new benchmark's result: its start, each
 * trial's run as it starts, each trial not run, with why, each verdict, each
 * trial not judged, with why, and its end. An interrupt, a terminate or a
 * hangup is passed on to the session at work, as hive run does, and stops the
 * benchmark once its trial has ended, with the trials after it not run. Gives
 * the benchmark's id and folder.
 */
export async function runSuite(r: SuiteRun): Promise<{ id: string; dir: string }> {
  const at = () => new Date().toISOString();
  const { factory, suite, options } = r;
  const { home, env } = options;
  const benchmark = makeBenchmark(home);
  const log = (event: BenchmarkEvent) => {
    appendBenchmarkEvent(benchmark.dir, event);
    r.each?.(event);
  };
  log({
    kind: "start",
    at: at(),
    suite: { slug: suite.slug, name: suite.name },
    tree: path.resolve(r.tree),
    commit: r.version.commit,
    changed: r.version.changed,
    tasks: suite.tasks.map((task) => task.slug),
    configurations: suite.configurations.map((configuration) => configuration.name),
  });

  let stopped: NodeJS.Signals | null = null;
  const handlers = STOPPING.map((signal) => [signal, () => (stopped ??= signal)] as const);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    const configurations: (SuiteConfiguration | null)[] = suite.configurations.length === 0 ? [null] : suite.configurations;
    for (const task of suite.tasks) {
      for (const configuration of configurations) {
        if (stopped !== null) break;
        const of = { task: task.slug, configuration: configuration?.name ?? null };
        const model = trialModel(factory, suite, configuration);
        if (!model.ok) {
          log({ kind: "notrun", at: at(), ...of, reason: model.reason });
          continue;
        }
        options.output.err(`hive: benchmark ${benchmark.id}: ${describeTrial(of.task, of.configuration)} starts`);
        const ran = await runModel(model.factory, r.tree, task.prompt, options, {
          pins: task.startingRepoRefs,
          answers: suite.answers,
          started: (run) => log({ kind: "trial", at: at(), ...of, run: run.id }),
          stopping: () => stopped,
        });
        if (!ran.started) {
          log({ kind: "notrun", at: at(), ...of, reason: ran.problems.join("; ") });
          continue;
        }
        await answerGates(ran.run, suite, options, () => stopped);
        const id = ran.run.id;
        const events = readEvents(home, id);
        const state = foldRun(id, events);
        if (state?.end == null) {
          const why = state?.status === "stopped" ? "its run stopped before it ended" : "its run did not end";
          log({ kind: "unjudged", at: at(), ...of, run: id, reason: why });
          continue;
        }
        const judged = judgeTrial(correctnessScorer(factory, suite, task), { id, dir: runDir(home, id), events }, env, r.judgeSeconds);
        log(
          judged.ok
            ? { kind: "verdict", at: at(), ...of, run: id, verdict: judged.verdict, reason: judged.reason }
            : { kind: "unjudged", at: at(), ...of, run: id, reason: judged.why },
        );
      }
    }
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler);
  }
  log({ kind: "end", at: at(), stopped });
  return benchmark;
}
