// The run store: one append-only log for each run, at
// <home>/runs/<run>/log.jsonl, one event as JSON on each line. Nothing in it
// is ever rewritten: a run's state is a fold over its events, so a run can be
// moved, or replayed, by its folder alone.

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { FailedLog, PullSeen } from "../forge/forge.ts";
import type { ForgeEvent, ResolvedFactory } from "../model.ts";

/** A repository the run prepares, as the run found it when it started. */
export interface RunRepository {
  owner: string;
  name: string;
  /** The clone its worktree is made from. */
  clone: string;
  /**
   * The commit the worktree is made at: the tip of origin's default branch,
   * fetched as the run started, or else the clone's HEAD, or for a benchmark's
   * trial, the commit its task pins.
   */
  commit: string;
  /**
   * The branch the worktree is made on, `hive/<run>`, which starts at
   * `commit`. Absent in a start an earlier hive logged, and in a benchmark's
   * trial, whose worktrees are detached.
   */
  branch?: string;
  /** The name of origin's default branch the commit came from, or `null` when it came from the clone's HEAD. */
  base?: string | null;
  /** Whether the commit came from the clone's `origin`, its `HEAD`, or the `pin` of a benchmark's task. */
  from?: "origin" | "head" | "pin";
}

export interface StartEvent {
  kind: "start";
  /** UTC, as an ISO 8601 time. */
  at: string;
  /** The tree's folder, as an absolute path. */
  tree: string;
  ask: string;
  /** The model the run works from, as the loader resolved it when the run started. */
  factory: ResolvedFactory;
  repositories: RunRepository[];
  /**
   * The pid of the hive run that started the run, which hive resume checks is
   * no longer running. Absent in a log written before hive logged it.
   */
  pid?: number;
}

/** The run entering a stage of its blueprint, which only hive run logs. */
export interface StageEvent {
  kind: "stage";
  at: string;
  /** The stage's name. */
  stage: string;
}

/**
 * A worker's session starting, which only hive run logs: started anew, or
 * resumed, with the context it had, to run the next stage.
 */
export interface SessionEvent {
  kind: "session";
  at: string;
  /** The worker whose session it is. */
  worker: string;
  /** The session's id, which a resume names. */
  session: string;
  mode: "started" | "resumed";
  /** The session's pid, which hive resume checks is no longer running, or `null` when it did not start. */
  pid?: number | null;
}

/**
 * The run stopping without an end, which only hive run and hive resume log:
 * on an interrupt, a terminate or a hangup in a blueprint, passed on to the
 * session, so that hive resume can pick the run up where it stopped.
 */
export interface StoppedEvent {
  kind: "stopped";
  at: string;
  /** The signal hive was sent. */
  signal: string;
  /** The stage the run stopped in. */
  stage: string | null;
}

/** hive resume picking a run up, from its log, where it stopped or was killed. */
export interface ResumedEvent {
  kind: "resumed";
  at: string;
  /** The pid of the hive resume that carries the run on. */
  pid: number;
}

/** How a session says its work ended. */
export type HandoffStatus = "done" | "failed";

/** The session's hand-off, which hive handoff accepted. */
export interface HandoffEvent {
  kind: "handoff";
  at: string;
  status: HandoffStatus;
  summary: string;
  /** In a stage, the stage it hands off: the run's current stage. Absent outside a blueprint. */
  stage?: string;
  /** In a stage, the next stage it picks from the stage's `to` edges, or `null` when it picks none. */
  next?: string | null;
  /** In a stage, what the stage returns, as its outputs text, or `""`. */
  outputs?: string;
  /**
   * In a stage, the gates with a `when` that it says hold, from its `gates`
   * line, `[]` for `none`. Absent when it gives no `gates` line.
   */
  gates?: string[];
}

/** A hand-off hive handoff refused, with why. It is no outcome of the run's. */
export interface RefusedEvent {
  kind: "refused";
  at: string;
  reasons: string[];
  /** The block as it was given. */
  block: string;
}

/**
 * The run stopping at a gate once its stage has handed off, which only hive
 * run, hive resume and hive answer log, with nothing of the run left running.
 * It waits there until a human answers.
 */
export interface GateEvent {
  kind: "gate";
  at: string;
  /** The stage whose hand-off opened the gate. */
  stage: string;
  /** The gate's name. */
  gate: string;
  /** What the gate asks. */
  prompt: string;
  /** The answers it takes. */
  answers: string[];
}

/**
 * A human's answer to the gate the run waits at, which hive answer checked and
 * recorded, or, for what a human did on the forge, as merging a delivery
 * stage's pull requests, hive watch.
 */
export interface AnswerEvent {
  kind: "answer";
  at: string;
  stage: string;
  gate: string;
  /** One of the gate's answers. */
  answer: string;
  /** What the human said with it, or `""`; for one hive watch recorded, what the forge showed. */
  words: string;
  /** `watch` when hive watch recorded it, from what the forge showed. Absent for one hive answer recorded. */
  by?: "watch";
}

/** A pull request a delivery stage opened, or found open and brought up to date, for one repository. */
export interface Pull {
  owner: string;
  name: string;
  url: string;
  number: number;
  /** The branch it is opened from: the run's, `hive/<run>`. */
  head: string;
}

/**
 * A delivery stage's pull requests, which only hive run and hive resume log,
 * once hive has put the run's work up, with no session. The run then waits
 * for their checks, with nothing of it left running.
 */
export interface PullsEvent {
  kind: "pulls";
  at: string;
  /** The delivery stage. */
  stage: string;
  /** One for each repository that changed, in the order the run's start gives them. */
  pulls: Pull[];
}

/**
 * What hive watch saw of a delivery stage's pull requests on the forge, which
 * it logs only when it differs from what it saw last in the current entry.
 */
export interface SeenEvent {
  kind: "seen";
  at: string;
  /** The delivery stage. */
  stage: string;
  /** One for each of the stage's pull requests, in the order its `pulls` event gives them. */
  pulls: PullSeen[];
}

/** A pull request a send-back names: one in conflict, or one whose checks failed. */
export interface SentBackPull {
  owner: string;
  name: string;
  url: string;
  /** The commit at its head, for which the run is sent back once for the reason. */
  head: string;
  /** For check-failed, each check that failed, with the end of its log; `[]` for a conflict. */
  failed: FailedLog[];
}

/**
 * hive watch sending a run back from its delivery stage, on a failed check
 * or a conflict, to the stage the edge that names it under `x-hive.forge`
 * goes to, which hive resume then enters. Logged in the delivery stage's
 * entry.
 */
export interface SendBackEvent {
  kind: "sendback";
  at: string;
  /** The delivery stage. */
  stage: string;
  reason: ForgeEvent;
  /** The pull requests in conflict, or whose checks failed, in the order the stage's `pulls` event gives them. */
  pulls: SentBackPull[];
}

/**
 * That hive watch asked the forge to bring a delivery stage's pull request,
 * only behind its default branch, up to date at its head, which it asks once
 * for each head, whether the forge took it or refused.
 */
export interface UpdatedEvent {
  kind: "updated";
  at: string;
  /** The delivery stage. */
  stage: string;
  url: string;
  /** The head it was asked at, as the forge showed it. */
  head: string;
  /** Why the forge refused, as its tool said, or absent when it took it. */
  refused?: string;
}

/**
 * The run's end, which only hive run logs, or what carries a run on, as hive
 * resume, hive answer and hive watch: an agent never moves a run on its own
 * say. A hand-off of `done` ends it as done, as does a delivery stage's
 * pull requests merged, and anything else as failed.
 */
export interface EndEvent {
  kind: "end";
  at: string;
  outcome: HandoffStatus;
  reason: string;
  /** The session's exit code, or `null` when it did not exit by itself, or hive stopped it on a hand-off. */
  exitCode: number | null;
  /** The signal that ended the session, or `null`. */
  signal: string | null;
}

export type RunEvent =
  | StartEvent
  | StageEvent
  | SessionEvent
  | HandoffEvent
  | RefusedEvent
  | StoppedEvent
  | ResumedEvent
  | GateEvent
  | AnswerEvent
  | PullsEvent
  | SeenEvent
  | UpdatedEvent
  | SendBackEvent
  | EndEvent;

/** A run's state, folded from its events. */
export interface RunState {
  id: string;
  /**
   * `running` from its start until its end, but `stopped` from a stop until
   * hive resume picks it up, `waiting` from a gate until it is answered, and
   * `checking` from a delivery stage's pull requests, while it waits for
   * their checks.
   */
  status: "running" | "stopped" | "waiting" | "checking" | HandoffStatus;
  start: StartEvent;
  /** The stage of its blueprint the run is in: the last one it entered, or `null` for none. */
  stage: string | null;
  /** How many times the run has entered each stage of its blueprint, by the stage's name: a stage it has not entered has none. */
  entries: Record<string, number>;
  /**
   * The hand-off of the current entry: the first accepted since the run last
   * entered a stage, or, in a run with no blueprint, the first accepted. `null`
   * when there is none yet.
   */
  handoff: HandoffEvent | null;
  /** The id of the foreman's session, the last one logged, or `null` for none. */
  session: string | null;
  /** The pid of the hive that carries the run on: the last hive resume's, or else hive run's. `null` when none is logged. */
  pid: number | null;
  /** The pid of the last session started, or `null` when none is logged. */
  sessionPid: number | null;
  /**
   * Whether the hive that last carried the run on, and its last session,
   * have left it waiting on the forge since: the current entry's pull
   * requests are logged after the last pickup and the last session's start.
   * A pid of theirs that still runs, as a `hive watch` that carried the run
   * on in its own process and goes on watching, carries the run on no more.
   */
  released: boolean;
  /** The stop the run is in, when it stopped and hive resume has not picked it up since, or `null`. */
  stopped: StoppedEvent | null;
  /** The gate the run waits at, which the current entry's hand-off opened and no one has answered, or `null`. */
  waiting: { stage: string; gate: string } | null;
  /** The pull requests of the current entry, a delivery stage's, whose checks the run waits for, or `null`. */
  checking: { stage: string; pulls: Pull[] } | null;
  /** The answers to the gates of the current entry, in the order they were given. */
  answers: AnswerEvent[];
  /** The last answer to a gate of the current entry, or `null` when there is none yet. */
  answer: AnswerEvent | null;
  /**
   * hive watch's send-back in the current entry, a delivery stage's, which
   * hive resume takes, or `null`. Once the run enters the stage it is sent
   * back to, it is no longer the current entry's.
   */
  sendBack: SendBackEvent | null;
  end: EndEvent | null;
}

/** The form of a run's id, which a benchmark's id takes too. */
export const RUN_ID = /^\d{8}T\d{6}Z-[0-9a-f]{4}$/;

/** A run id: the UTC time to the second, then 4 hex characters, as in `20261211T055237Z-a1b2`. */
export function newRunId(now: Date = new Date()): string {
  const time = now.toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
  return `${time}-${randomBytes(2).toString("hex")}`;
}

export function runsDir(home: string): string {
  return path.join(home, "runs");
}

export function runDir(home: string, id: string): string {
  return path.join(runsDir(home), id);
}

/** The id of every run in the home's runs folder, in order, or none when the folder does not exist. */
export function listRuns(home: string): string[] {
  let names: string[];
  try {
    names = readdirSync(runsDir(home));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.filter((name) => RUN_ID.test(name)).sort();
}

function logFile(dir: string): string {
  return path.join(dir, "log.jsonl");
}

/** Makes a new run's folder, and gives its id and its folder. */
export function makeRun(home: string, now: Date = new Date()): { id: string; dir: string } {
  mkdirSync(runsDir(home), { recursive: true });
  for (;;) {
    const id = newRunId(now);
    const dir = runDir(home, id);
    try {
      mkdirSync(dir);
      return { id, dir };
    } catch (error) {
      // Another run took the same id in the same second: take another.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Adds an event to the end of a run's log. */
export function appendEvent(dir: string, event: RunEvent): void {
  appendFileSync(logFile(dir), `${JSON.stringify(event)}\n`);
}

export class UnknownRunError extends Error {}

/** A run's events, in the order they were logged. */
export function readEvents(home: string, id: string): RunEvent[] {
  // An id is checked before it is made a path, so `../x` names no run.
  if (!RUN_ID.test(id)) throw new UnknownRunError(`no run ${id} in ${runsDir(home)}`);
  const file = logFile(runDir(home, id));
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new UnknownRunError(`no run ${id} in ${runsDir(home)}`);
    }
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line, i) => {
      try {
        return JSON.parse(line) as RunEvent;
      } catch {
        throw new Error(`${file}:${i + 1}: not an event hive can read`);
      }
    });
}

/** The state the events give, or `null` for a log with no start. */
export function foldRun(id: string, events: RunEvent[]): RunState | null {
  const start = events.find((event): event is StartEvent => event.kind === "start");
  if (start === undefined) return null;
  const entered = events.findLastIndex((event) => event.kind === "stage");
  const stage = entered === -1 ? null : (events[entered] as StageEvent).stage;
  const handoff = events.slice(entered + 1).find((event): event is HandoffEvent => event.kind === "handoff") ?? null;
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.kind === "stage") counts.set(event.stage, (counts.get(event.stage) ?? 0) + 1);
  }
  // From entries, so that a stage named __proto__ is counted as an entry, not set as the record's prototype.
  const entries = Object.fromEntries(counts);
  const session =
    events.findLast((event): event is SessionEvent => event.kind === "session" && event.worker === start.factory.foreman)
      ?.session ?? null;
  const lastSession = events.findLast((event): event is SessionEvent => event.kind === "session");
  const resumed = events.findLastIndex((event) => event.kind === "resumed");
  const pid = resumed === -1 ? (start.pid ?? null) : (events[resumed] as ResumedEvent).pid;
  const stopped =
    events.slice(resumed + 1).findLast((event): event is StoppedEvent => event.kind === "stopped") ?? null;
  const end = events.findLast((event): event is EndEvent => event.kind === "end") ?? null;
  // The gates and answers of the current entry: its hand-off opens its gates, which are asked one at a
  // time, so the run waits at the gate asked last until an answer to it follows.
  const entry = events.slice(entered + 1);
  const answers = entry.filter((event): event is AnswerEvent => event.kind === "answer");
  const asked = entry.findLastIndex((event) => event.kind === "gate");
  const gate = asked === -1 ? null : (entry[asked] as GateEvent);
  const sendBack = entry.findLast((event): event is SendBackEvent => event.kind === "sendback") ?? null;
  // A send-back after a delivery stage's gate opened, as on a conflict once its checks passed, takes the run on from it.
  const answered =
    gate !== null && entry.slice(asked + 1).some((event) => (event.kind === "answer" && event.gate === gate.gate) || event.kind === "sendback");
  const waiting = gate !== null && !answered && end === null ? { stage: gate.stage, gate: gate.gate } : null;
  const answer = answers.at(-1) ?? null;
  // A delivery stage's pull requests, once logged in the current entry, are what the run waits on until it ends.
  const pulls = entry.findLast((event): event is PullsEvent => event.kind === "pulls");
  const checking = pulls !== undefined && end === null ? { stage: pulls.stage, pulls: pulls.pulls } : null;
  const released =
    pulls !== undefined && events.lastIndexOf(pulls) > Math.max(resumed, events.lastIndexOf(lastSession as RunEvent));
  const status =
    end !== null ? end.outcome : stopped !== null ? "stopped" : waiting !== null ? "waiting" : checking !== null ? "checking" : "running";
  return {
    id,
    status,
    start,
    stage,
    entries,
    handoff,
    session,
    pid,
    sessionPid: lastSession?.pid ?? null,
    released,
    stopped,
    waiting,
    checking,
    answers,
    answer,
    sendBack,
    end,
  };
}
