// The trigger pass: what hive watch runs after its watch pass, to start a run
// of the foreman for each schedule that came due in the trees this machine
// lists with hive tree set. For each listed tree that resolves, and each of
// its enabled automations:
//
// 1. An automation hive does not take yet, or the triggers of one it does not
//    take yet (support.ts), it names, with why, and logs as skipped, once for
//    each change of why. Its schedules, on an automation of the foreman, still
//    start runs.
// 2. A schedule seen for the first time it logs as seen, and fires nothing,
//    so that listing a tree does not fire every @daily of it at once.
// 3. Otherwise it finds the latest fire time since the schedule's last fire,
//    or since it was seen, up to now. It claims that fire, and when it has the
//    claim, starts the run, with the automation's body as the ask and the
//    automation's settings, and hands it to a hive resume of its own,
//    detached, which makes its worktrees and runs its session. It logs the
//    fire, with the run, and how many fire times it stands for: a fire missed
//    while no hive watch ran starts one run, late, for all of them.
//
// A fire is claimed before its run starts, so that of two passes that find it
// due at once, only one starts a run, and logged once the run has started, so
// that a pass after it finds the fire done. A tree that does not resolve it
// names with its errors, and goes on with the other trees.

import { parseCron, firesIn } from "../cron.ts";
import { detachResume } from "../detach.ts";
import { readTree } from "../loader/read.ts";
import { resolve } from "../loader/resolve.ts";
import type { InlineSchedule, ResolvedAutomation, Trigger } from "../model.ts";
import { startRun } from "../run.ts";
import type { StartTrigger } from "../store/log.ts";
import { readTrees } from "../trees.ts";
import { formatError } from "../commands/validate.ts";
import type { Output } from "../commands/validate.ts";
import { appendIntake, claim, ofSchedule, readIntake } from "./log.ts";
import type { IntakeEvent, ScheduleId } from "./log.ts";
import { scheduleLabel, supportOf } from "./support.ts";

/** How late a fire may come, after its fire time, before its run's ask says it is late: a pass runs every minute. */
export const LATE_MS = 2 * 60 * 1000;

const MINUTE = 60_000;

export interface TriggerPassResult {
  /** Each run the pass started, by its id, with the tree and the automation that started it. */
  started: { tree: string; automation: string; run: string }[];
  /** Whether every listed tree resolved, and every fire that came due started its run. */
  ok: boolean;
}

/**
 * Runs one pass over the automations of every tree listed in the home, as the
 * top of this file says, at `now`, and gives what it did. `hive` is the
 * command that runs hive, which each run's detached hive resume is started
 * with. It says each run it starts, and what it can't do, on `output`.
 */
export async function triggerPass(
  home: string,
  env: NodeJS.ProcessEnv,
  output: Output,
  now: Date,
  hive: string[],
): Promise<TriggerPassResult> {
  const result: TriggerPassResult = { started: [], ok: true };
  let trees: Record<string, string>;
  let intake: IntakeEvent[];
  try {
    trees = readTrees(home);
    intake = readIntake(home);
  } catch (error) {
    output.err(`hive: no automation was run, since ${(error as Error).message}`);
    return { started: [], ok: false };
  }
  for (const [tree, folder] of Object.entries(trees).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const resolved = resolve(readTree(folder));
    if (!resolved.ok) {
      for (const error of resolved.errors) output.err(`hive: ${tree}: ${formatError(error)}`);
      output.err(`hive: the tree ${tree}, ${folder}, is not a valid tree, so none of its automations ran`);
      result.ok = false;
      continue;
    }
    const factory = resolved.factory;
    for (const automation of Object.values(factory.automations).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!automation.enabled) continue;
      const support = supportOf(automation, factory.foreman);
      const skipped = intake.findLast((event) => event.kind === "skipped" && event.tree === tree && event.automation === automation.name);
      const before = skipped?.kind === "skipped" ? skipped.reason : null;
      if (support.reason !== before) {
        appendIntake(home, { kind: "skipped", at: now.toISOString(), tree, automation: automation.name, reason: support.reason });
        if (support.reason !== null) {
          const goes = support.taken.length === 0 ? "so it starts nothing" : "while its schedules still start runs";
          output.err(`hive: ${tree}: automations/${automation.name}: ${support.reason}, ${goes}`);
        }
      }
      for (const trigger of support.taken) {
        const fired = await fire(tree, folder, factory, automation, trigger, intake, { home, env, output, now, hive });
        if (fired === false) result.ok = false;
        else if (fired !== null) result.started.push({ tree, automation: automation.name, run: fired });
      }
    }
  }
  return result;
}

interface PassContext {
  home: string;
  env: NodeJS.ProcessEnv;
  output: Output;
  now: Date;
  hive: string[];
}

/**
 * Fires one schedule of an automation, when a fire of it has come due since
 * its last, and gives the run it started, `null` when it started none, as for
 * a schedule seen for the first time or a fire another pass claimed, or
 * `false` when the fire came due and its run could not be started.
 */
async function fire(
  tree: string,
  folder: string,
  factory: Parameters<typeof startRun>[0],
  automation: ResolvedAutomation,
  trigger: Trigger,
  intake: IntakeEvent[],
  context: PassContext,
): Promise<string | false | null> {
  const { home, env, output, now, hive } = context;
  const schedule = trigger.schedule as InlineSchedule;
  const id: ScheduleId = { tree, automation: automation.name, schedule: schedule.name };
  const label = scheduleLabel(schedule.name, schedule.cron);
  const named = `hive: ${tree}: automations/${automation.name}: ${label}`;
  const parsed = parseCron(schedule.cron);
  if (!parsed.ok) {
    // The loader refuses a cron hive can't read, so this is only a guard.
    output.err(`${named}: ${parsed.message}`);
    return false;
  }
  const events = intake.filter((event) => ofSchedule(event, id));
  const last = events.findLast((event) => event.kind === "fired");
  const seen = events.find((event) => event.kind === "seen");
  const anchor = last?.kind === "fired" ? last.due : seen?.at;
  if (anchor === undefined) {
    const at = new Date(Math.floor(now.getTime() / MINUTE) * MINUTE).toISOString();
    appendIntake(home, { kind: "seen", at, ...id, cron: schedule.cron });
    output.err(`${named}: seen for the first time, so it fires from its next fire time on`);
    return null;
  }
  const fires = firesIn(parsed.schedule, new Date(anchor), now);
  if (fires.last === null) return null;
  const due = fires.last.toISOString();
  if (!claim(home, JSON.stringify([tree, automation.name, schedule.name, due]))) return null;

  const start: StartTrigger = {
    automation: automation.name,
    provider: trigger.provider,
    event: trigger.event,
    target: structuredClone(automation.target),
    schedule: schedule.name,
    cron: schedule.cron,
    due,
    fires: fires.count,
  };
  const ask = askOf(automation, start, anchor, now);
  const started = await startRun(factory, folder, ask, { home, env, output, hive }, { trigger: { start, settings: automation.settings } });
  const logged = { kind: "fired", at: now.toISOString(), ...id, cron: schedule.cron, due, fires: fires.count } as const;
  if (!started.started) {
    appendIntake(home, { ...logged, run: null, refused: started.problems });
    for (const problem of started.problems) output.err(`hive: ${problem}`);
    output.err(`${named}: came due at ${due}, and no run was started`);
    return false;
  }
  const { run } = started;
  appendIntake(home, { ...logged, run: run.id });
  const late = fires.count > 1 ? `, late, for ${fires.count} fire times` : "";
  output.err(`${named}: started run ${run.id} for its fire time ${due}${late}`);
  const detached = detachResume(hive, home, env, run, 1);
  if (!detached.ok) {
    output.err(`hive: run ${run.id}: ${detached.message}, so nothing carries it on: pick it up with hive resume ${run.id}`);
    return false;
  }
  return run.id;
}

/**
 * The ask of a run a schedule started: the automation's body, then a line
 * that names the automation and the schedule, and says when the fire is late,
 * and for how many fire times.
 */
export function askOf(automation: ResolvedAutomation, start: StartTrigger, anchor: string, now: Date): string {
  let line = `Started by the automation ${automation.name}, on ${scheduleLabel(start.schedule, start.cron)}, for its fire time ${start.due}.`;
  if (start.fires > 1) {
    line += ` The fire is late: it stands for the ${start.fires} fire times that came due since ${anchor}, while no hive watch ran.`;
  } else if (now.getTime() - new Date(start.due).getTime() > LATE_MS) {
    line += ` The fire is late: it came due at ${start.due}, while no hive watch ran.`;
  }
  const body = automation.prompt.trim();
  return body === "" ? line : `${body}\n\n${line}`;
}
