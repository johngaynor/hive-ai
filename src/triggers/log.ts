// The intake log: what hive watch's trigger pass did with the automations of
// this machine's trees, at HIVE_HOME/triggers/log.jsonl, one event as JSON on
// each line, never rewritten. When each schedule last fired, or was first
// seen, is a fold over it, as a run's state is over the run's log.
//
// A fire is claimed before its run starts, by an exclusive create of a file in
// HIVE_HOME/triggers/claims/, named by a hash of what names the fire, so that
// of two passes that find the same fire due at once, only one starts its run.

import { createHash } from "node:crypto";
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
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

export type IntakeEvent = SeenIntake | FiredIntake | SkippedIntake;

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

/** Adds an event to the end of the intake log. */
export function appendIntake(home: string, event: IntakeEvent): void {
  mkdirSync(triggersDir(home), { recursive: true });
  appendFileSync(intakeFile(home), `${JSON.stringify(event)}\n`);
}

/**
 * Claims what `key` names for this process, with an exclusive create of a
 * file named by its hash in triggers/claims/, which holds the key and the
 * claimant's pid. Gives whether this process has it: `false` when another
 * claimed it first.
 */
export function claim(home: string, key: string): boolean {
  const dir = path.join(triggersDir(home), "claims");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, createHash("sha256").update(key).digest("hex"));
  let fd: number;
  try {
    fd = openSync(file, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(fd, `${key}\n${process.pid}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** Whether an event is of the schedule `id`. */
export function ofSchedule(event: IntakeEvent, id: ScheduleId): event is SeenIntake | FiredIntake {
  return event.kind !== "skipped" && event.tree === id.tree && event.automation === id.automation && event.schedule === id.schedule;
}
