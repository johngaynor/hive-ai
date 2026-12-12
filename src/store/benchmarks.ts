// The kept result of each benchmark: one append-only log for each, at
// <home>/benchmarks/<id>/log.jsonl, one event as JSON on each line, written
// and folded as a run's log is. Nothing in it is ever rewritten: what a
// benchmark found is a fold over its events, so that two results can later be
// compared on the same tasks.

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { RUN_ID, newRunId } from "./log.ts";

/** A benchmark's start, which names the suite, the tree and the commit it was at, and every trial it will run. */
export interface BenchmarkStartEvent {
  kind: "start";
  /** UTC, as an ISO 8601 time. */
  at: string;
  /** The suite, by its folder's name in benchmarks/, and its name, which is its identity in OFS. */
  suite: { slug: string; name: string };
  /** The tree's folder, as an absolute path. */
  tree: string;
  /** The commit of the git clone the tree is in, or `null` when it is in none, or one with no commit. */
  commit: string | null;
  /** Whether git saw a change in the tree's folder since that commit, or `null` with no commit. */
  changed: boolean | null;
  /** The suite's tasks, by their slugs, in its order. */
  tasks: string[];
  /** Its configurations' names, in its order; `[]` when it has none, and each task is run once. */
  configurations: string[];
}

/** Which trial an event is of: a task, under a configuration, or `null` for a suite with none. */
interface TrialOf {
  task: string;
  configuration: string | null;
}

/** A trial's run made, and its start logged, before anything of it runs. */
export interface BenchmarkTrialEvent extends TrialOf {
  kind: "trial";
  at: string;
  /** The trial's run in the home's runs/. */
  run: string;
}

/** A trial that was not run, as when its task pins a commit its repository's clone can't have, with why. */
export interface BenchmarkNotRunEvent extends TrialOf {
  kind: "notrun";
  at: string;
  reason: string;
}

/** The correctness scorer's verdict on a trial's run, against its task's success criteria. */
export interface BenchmarkVerdictEvent extends TrialOf {
  kind: "verdict";
  at: string;
  run: string;
  verdict: "pass" | "fail";
  /** Why, as the judge said. */
  reason: string;
}

/** A trial whose run was not judged, as when the judge gave no label, with why. */
export interface BenchmarkUnjudgedEvent extends TrialOf {
  kind: "unjudged";
  at: string;
  run: string;
  reason: string;
}

/** The benchmark's end, once every trial is done, or once it was stopped by a signal, with the trials after it not run. */
export interface BenchmarkEndEvent {
  kind: "end";
  at: string;
  /** The signal that stopped it, or `null` when every trial was done. */
  stopped: string | null;
}

export type BenchmarkEvent =
  | BenchmarkStartEvent
  | BenchmarkTrialEvent
  | BenchmarkNotRunEvent
  | BenchmarkVerdictEvent
  | BenchmarkUnjudgedEvent
  | BenchmarkEndEvent;

/** One trial as the result keeps it. */
export interface TrialResult extends TrialOf {
  /** Its run, or `null` when it was not run, or has not started yet. */
  run: string | null;
  /** `pending` before it has run, `running` once its run is made, and then how it ended. */
  outcome: "pending" | "running" | "notrun" | "unjudged" | "pass" | "fail";
  /** Why it was not run or judged, or the verdict's reason; `""` before it has ended. */
  reason: string;
}

/** A benchmark's result, folded from its events. */
export interface BenchmarkState {
  id: string;
  start: BenchmarkStartEvent;
  /** One for each task under each configuration, in the order they run: each task's in its configurations' order. */
  trials: TrialResult[];
  end: BenchmarkEndEvent | null;
}

export function benchmarksDir(home: string): string {
  return path.join(home, "benchmarks");
}

function logFile(dir: string): string {
  return path.join(dir, "log.jsonl");
}

/** Makes a new benchmark's folder, with an id made as a run's is, and gives its id and its folder. */
export function makeBenchmark(home: string, now: Date = new Date()): { id: string; dir: string } {
  mkdirSync(benchmarksDir(home), { recursive: true });
  for (;;) {
    const id = newRunId(now);
    const dir = path.join(benchmarksDir(home), id);
    try {
      mkdirSync(dir);
      return { id, dir };
    } catch (error) {
      // Another benchmark took the same id in the same second: take another.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Adds an event to the end of a benchmark's log. */
export function appendBenchmarkEvent(dir: string, event: BenchmarkEvent): void {
  appendFileSync(logFile(dir), `${JSON.stringify(event)}\n`);
}

/** A benchmark's events, from its folder, in the order they were logged. */
export function readBenchmarkEvents(dir: string): BenchmarkEvent[] {
  const file = logFile(dir);
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line, i) => {
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        event = undefined;
      }
      if (!isEvent(event)) throw new Error(`${file}:${i + 1}: not an event hive can read`);
      return event;
    });
}

const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a line's JSON is an event of a kind hive logs, with the fields its fold and hive compare read. */
function isEvent(value: unknown): value is BenchmarkEvent {
  if (!isRecord(value) || !isString(value.at)) return false;
  const trial = () => isString(value.task) && (value.configuration === null || isString(value.configuration));
  switch (value.kind) {
    case "start":
      return (
        isRecord(value.suite) && isString(value.suite.slug) && isString(value.suite.name) && isString(value.tree) &&
        (value.commit === null || isString(value.commit)) && (value.changed === null || typeof value.changed === "boolean") &&
        isStrings(value.tasks) && isStrings(value.configurations)
      );
    case "trial":
      return trial() && isString(value.run);
    case "notrun":
      return trial() && isString(value.reason);
    case "verdict":
      return trial() && isString(value.run) && (value.verdict === "pass" || value.verdict === "fail") && isString(value.reason);
    case "unjudged":
      return trial() && isString(value.run) && isString(value.reason);
    case "end":
      return value.stopped === null || isString(value.stopped);
    default:
      return false;
  }
}

export class UnknownResultError extends Error {}

/**
 * The kept result `id` in the home's benchmarks/, folded from its events, or
 * an UnknownResultError when there is none, its log can't be read, or it
 * has no start.
 */
export function readResult(home: string, id: string): BenchmarkState {
  const unknown = () => new UnknownResultError(`no benchmark result ${id} in ${benchmarksDir(home)}`);
  // An id is checked before it is made a path, so `../x` names no result.
  if (!RUN_ID.test(id)) throw unknown();
  let events: BenchmarkEvent[];
  try {
    events = readBenchmarkEvents(path.join(benchmarksDir(home), id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw unknown();
    // A line that is no event, or a log that is there but can't be opened, as when the result's folder is a file.
    throw new UnknownResultError(`benchmark result ${id} can't be read: ${(error as Error).message}`);
  }
  const state = foldBenchmark(id, events);
  if (state === null) throw new UnknownResultError(`benchmark ${id} in ${benchmarksDir(home)} logged no start, so it has no result`);
  return state;
}

/** The trials a start names: each task under each of its configurations, or once with none. */
function trialsOf(start: BenchmarkStartEvent): TrialOf[] {
  const configurations = start.configurations.length === 0 ? [null] : start.configurations;
  return start.tasks.flatMap((task) => configurations.map((configuration) => ({ task, configuration })));
}

/** The result the events give, or `null` for a log with no start. */
export function foldBenchmark(id: string, events: BenchmarkEvent[]): BenchmarkState | null {
  const start = events.find((event): event is BenchmarkStartEvent => event.kind === "start");
  if (start === undefined) return null;
  const trials: TrialResult[] = trialsOf(start).map((of) => ({ ...of, run: null, outcome: "pending", reason: "" }));
  const find = (of: TrialOf) => trials.find((trial) => trial.task === of.task && trial.configuration === of.configuration);
  for (const event of events) {
    if (event.kind === "start" || event.kind === "end") continue;
    const trial = find(event);
    if (trial === undefined) continue;
    switch (event.kind) {
      case "trial":
        Object.assign(trial, { run: event.run, outcome: "running", reason: "" });
        break;
      case "notrun":
        Object.assign(trial, { outcome: "notrun", reason: event.reason });
        break;
      case "verdict":
        Object.assign(trial, { run: event.run, outcome: event.verdict, reason: event.reason });
        break;
      case "unjudged":
        Object.assign(trial, { run: event.run, outcome: "unjudged", reason: event.reason });
        break;
    }
  }
  const end = events.findLast((event): event is BenchmarkEndEvent => event.kind === "end") ?? null;
  return { id, start, trials, end };
}
