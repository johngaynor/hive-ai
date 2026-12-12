// The intake log: what hive watch's trigger pass did with the automations of
// this machine's trees, and when hive tree set and hive tree remove changed
// the list of them, at HIVE_HOME/triggers/log.jsonl, one event as JSON on each
// line, never rewritten. When each schedule last fired, or was first seen, is
// a fold over it, as a run's state is over the run's log.
//
// A fire is claimed before its run starts, by an exclusive create of a file in
// HIVE_HOME/triggers/claims/, named by a hash of what names the fire, so that
// of two passes that find the same fire due at once, only one starts its run.

import { createHash } from "node:crypto";
import { appendFileSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A schedule, by its tree's name on this machine, its automation's name and its own name, `null` for the one with none. */
export interface ScheduleId {
  tree: string;
  automation: string;
  schedule: string | null;
}

/** A schedule seen for the first time, which fires from its next fire time on, and for @every, is counted from here. */
export interface SeenIntake extends ScheduleId {
  kind: "seen";
  /** UTC, as an ISO 8601 time, to the minute. */
  at: string;
  cron: string;
}

/** A schedule's fire, claimed, and the run it started, or why none was. */
export interface FiredIntake extends ScheduleId {
  kind: "fired";
  at: string;
  cron: string;
  /** The fire time it fired for: the latest that came due. */
  due: string;
  /** How many fire times it stands for: more than 1 for a late fire. */
  fires: number;
  /** The run it started, or `null` when the run's start was refused. */
  run: string | null;
  /** Why the run's start was refused, when it was. */
  refused?: string[];
}

/** That an automation, or some of its triggers, is not one hive takes yet, with why, or `null` once it takes all of it again. */
export interface SkippedIntake {
  kind: "skipped";
  at: string;
  tree: string;
  automation: string;
  reason: string | null;
}

/**
 * A schedule the pass ran before that it runs no more: its automation was
 * disabled, removed, or aimed elsewhere, its trigger was removed or changed,
 * or its tree does not resolve, which logs each schedule of the tree the pass
 * ran before. Should it run again, it is seen anew.
 */
export interface GoneIntake extends ScheduleId {
  kind: "gone";
  at: string;
}

/**
 * hive tree set listing a tree under a name, in a folder it was not listed
 * in, or hive tree remove taking it off, with `folder` null. What was logged
 * of the tree's schedules before it counts no more: each is seen anew.
 */
export interface ListedIntake {
  kind: "listed";
  at: string;
  tree: string;
  folder: string | null;
}

export type IntakeEvent = SeenIntake | FiredIntake | SkippedIntake | GoneIntake | ListedIntake;

export function triggersDir(home: string): string {
  return path.join(home, "triggers");
}

function intakeFile(home: string): string {
  return path.join(triggersDir(home), "log.jsonl");
}

/** The intake log's events, in the order they were logged, or none when it has none yet. */
export function readIntake(home: string): IntakeEvent[] {
  let text: string;
  try {
    text = readFileSync(intakeFile(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const lines = text.split("\n");
  // A line being written by a pass that runs at once may not be whole yet.
  if (!text.endsWith("\n")) lines.pop();
  return lines
    .filter((line) => line !== "")
    .map((line, i) => {
      try {
        return JSON.parse(line) as IntakeEvent;
      } catch {
        throw new Error(`${intakeFile(home)}:${i + 1}: not an event hive can read`);
      }
    });
}

/** Adds an event to the end of the intake log, making its folder if it must. */
export function appendIntake(home: string, event: IntakeEvent): void {
  mkdirSync(triggersDir(home), { recursive: true });
  appendFileSync(intakeFile(home), `${JSON.stringify(event)}\n`);
}

/** That a claim is this process's, or that another claimed it first, with its file, and the pid it holds, or `null` when it holds none hive can read. */
export type Claimed = { ok: true; file: string } | { ok: false; file: string; pid: number | null };

/**
 * Claims what `key` names for this process, with a file named by its hash in
 * triggers/claims/, which holds the key and the claimant's pid. The file is
 * written whole under a name of this process's own, then linked to its own
 * name, which fails when it is there, so that a claim is made by one process
 * only, and is never seen without its pid. Throws when the claim's file can't
 * be made for another reason than that it is there.
 */
export function claim(home: string, key: string): Claimed {
  const dir = path.join(triggersDir(home), "claims");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, createHash("sha256").update(key).digest("hex"));
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${key}\n${process.pid}\n`);
    linkSync(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    let pid: number | null = null;
    try {
      const held = Number.parseInt(readFileSync(file, "utf8").split("\n")[1] ?? "", 10);
      if (Number.isInteger(held)) pid = held;
    } catch {
      pid = null;
    }
    return { ok: false, file, pid };
  } finally {
    rmSync(temp, { force: true });
  }
  return { ok: true, file };
}

/** Whether an event is of the schedule `id`. */
export function ofSchedule(event: IntakeEvent, id: ScheduleId): event is SeenIntake | FiredIntake | GoneIntake {
  return (
    (event.kind === "seen" || event.kind === "fired" || event.kind === "gone") &&
    event.tree === id.tree &&
    event.automation === id.automation &&
    event.schedule === id.schedule
  );
}

/**
 * The events of the schedule `id` that still count: those since its tree was
 * last listed or taken off the list, and since the schedule last went, or
 * last took another cron than `cron`. None when it is to be seen anew.
 */
export function scheduleHistory(intake: readonly IntakeEvent[], id: ScheduleId, cron: string): (SeenIntake | FiredIntake)[] {
  const listed = intake.findLastIndex((event) => event.kind === "listed" && event.tree === id.tree);
  const events = intake.slice(listed + 1).filter((event) => ofSchedule(event, id));
  const counted: (SeenIntake | FiredIntake)[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind === "gone" || event.cron !== cron) break;
    counted.unshift(event);
  }
  return counted;
}
