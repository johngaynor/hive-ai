// What of an automation hive takes so far: a trigger of provider schedule and
// event cron_fired, on an automation of the foreman. Everything else, as a
// trigger of another provider, or an automation of a stage or of another
// worker, it names, with why, and starts nothing for.

import type { ResolvedAutomation, Trigger } from "../model.ts";

/** The triggers of an automation hive takes, and why it leaves out the rest, or all of it. */
export interface Support {
  /** Its triggers hive starts runs for: its schedules, on an automation of the foreman. */
  taken: Trigger[];
  /** Why hive leaves some of it out, or all of it when `taken` is empty, or `null` when it takes all of it. */
  reason: string | null;
}

/** Whether hive takes a trigger: provider schedule, event cron_fired, with its schedule. */
export function takesTrigger(trigger: Trigger): boolean {
  return trigger.provider === "schedule" && trigger.event === "cron_fired" && trigger.schedule !== null;
}

/** What of the automation hive takes, in a tree whose foreman is `foreman`. */
export function supportOf(automation: ResolvedAutomation, foreman: string): Support {
  const { target } = automation;
  if ("stage" in target) {
    return { taken: [], reason: `it targets the stage ${target.stage}, and hive starts only runs of the foreman so far` };
  }
  if (target.worker !== foreman) {
    return { taken: [], reason: `it targets the worker ${target.worker}, and hive starts only runs of the foreman, ${foreman}, so far` };
  }
  const taken = automation.triggers.filter(takesTrigger);
  const left = automation.triggers
    .map((trigger, i) => ({ trigger, i }))
    .filter(({ trigger }) => !takesTrigger(trigger))
    .map(({ trigger, i }) => `triggers[${i}], ${trigger.provider} ${trigger.event}`);
  if (left.length === 0) return { taken, reason: null };
  const which = left.length === 1 ? `its trigger ${left[0]}, is not one` : `its triggers ${left.join(" and ")}, are not ones`;
  return { taken, reason: `${which} hive takes yet: it takes schedule cron_fired alone so far` };
}

/**
 * A schedule as hive's output and a run's ask name it: by its name and its
 * cron, or by its cron alone when it has no name. A blank name, or one with
 * spaces at its ends, is quoted, so that it can be seen.
 */
export function scheduleLabel(name: string | null, cron: string): string {
  if (name === null) return `the schedule ${cron}`;
  const shown = name !== "" && name.trim() === name ? name : JSON.stringify(name);
  return `the schedule ${shown}, ${cron}`;
}
