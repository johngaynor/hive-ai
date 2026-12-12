// The trigger pass: what hive watch runs after its watch pass, to start a run
// of the foreman for each schedule that came due in the trees this machine
// lists with hive tree set. A schedule fires only at a pass: hive watch runs
// one pass with --once, and then one a minute only while a run waits on
// GitHub, so a fire is picked up at the first pass after its fire time. For
// each listed tree that resolves, and each of its enabled automations:
//
// 1. An automation hive does not take yet, or the triggers of one it does not
//    take yet (support.ts), it names, with why, and logs as skipped, once for
//    each change of why. Its schedules, on an automation of the foreman, still
//    start runs.
// 2. A schedule seen for the first time it logs as seen, and fires nothing,
//    so that listing a tree does not fire every @daily of it at once. So is a
//    schedule seen anew: one whose tree was listed again, one the pass ran no
//    more for a while, as when its automation was disabled, which it logs as
//    gone, and one whose cron changed.
// 3. Otherwise it finds the latest fire time since the schedule's last fire,
//    or since it was seen, up to now. It claims that fire, and when it has the
//    claim, starts the run, with the automation's body as the ask and the
//    automation's settings, and hands it to a hive resume of its own,
//    detached, which makes its worktrees and runs its session. It logs the
//    fire, with the run, and how many fire times it stands for: fire times
//    that came due with no pass between them, as while no hive watch ran,
//    start one run, late, for all of them.
//
// A fire is claimed before its run starts, so that of two passes that find it
// due at once, only one starts a run, and logged once the run has started, or
// with why it could not start, so that a pass after it finds the fire done. A
// claim whose claimant, a hive that ended or this one, did not log its fire,
// as when the log could not be written, is settled from the runs, by the one
// pass that claims its settling: a run started for the fire is logged as its
// fire, and with none, the claim is named, for a human to remove. A tree that does not resolve it names with its
// errors, and logs its schedules gone, and what goes wrong with one
// automation, as a file call that fails, it names, and goes on with the
// others.

import { rmSync } from "node:fs";
import { isAlive } from "../commands/resume.ts";
import { parseCron, firesIn } from "../cron.ts";
import { detachResume } from "../detach.ts";
import { readTree } from "../loader/read.ts";
import { resolve } from "../loader/resolve.ts";
import type { InlineSchedule, ResolvedAutomation, ResolvedFactory, Trigger } from "../model.ts";
import { startRun } from "../run.ts";
import { listRuns, readEvents } from "../store/log.ts";
import type { RunEvent, StartTrigger } from "../store/log.ts";
import { readTrees } from "../trees.ts";
import { formatError } from "../commands/validate.ts";
import type { Output } from "../commands/validate.ts";
import { appendIntake, claim, ofSchedule, readIntake, scheduleHistory } from "./log.ts";
import type { Claimed, IntakeEvent, ScheduleId } from "./log.ts";
import { scheduleLabel, supportOf } from "./support.ts";

/**
 * How long after its fire time a fire may be picked up before its run's ask
 * says when it was: a pass a minute picks a fire up within a minute.
 */
export const LATE_MS = 2 * 60 * 1000;

const MINUTE = 60_000;

export interface TriggerPassResult {
  /** Each run the pass started, by its id, with the tree and the automation that started it. */
  started: { tree: string; automation: string; run: string }[];
  /** Whether every listed tree resolved, every fire that came due started its run, and nothing failed. */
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
      // None of its schedules ran, so each is seen anew once the tree is valid again, rather than fired late for the time it was not.
      try {
        logGone(home, tree, intake, new Set(), now);
      } catch (error) {
        output.err(`hive: ${tree}: ${(error as Error).message}`);
      }
      continue;
    }
    const factory = resolved.factory;
    // Each schedule the pass runs in the tree, by its automation and its name, so that one it ran before and runs no more is logged gone.
    const running = new Set<string>();
    for (const automation of Object.values(factory.automations).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!automation.enabled) continue;
      try {
        const support = supportOf(automation, factory.foreman);
        for (const trigger of support.taken) running.add(JSON.stringify([automation.name, trigger.schedule!.name]));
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
      } catch (error) {
        output.err(`hive: ${tree}: automations/${automation.name}: ${(error as Error).message}`);
        result.ok = false;
      }
    }
    try {
      logGone(home, tree, intake, running, now);
    } catch (error) {
      output.err(`hive: ${tree}: ${(error as Error).message}`);
      result.ok = false;
    }
  }
  return result;
}

/** Logs as gone each schedule of the tree whose last event since the tree was listed is a sighting or a fire, which the pass runs no more. */
function logGone(home: string, tree: string, intake: readonly IntakeEvent[], running: ReadonlySet<string>, now: Date): void {
  const listed = intake.findLastIndex((event) => event.kind === "listed" && event.tree === tree);
  const last = new Map<string, IntakeEvent>();
  for (const event of intake.slice(listed + 1)) {
    if ((event.kind === "seen" || event.kind === "fired" || event.kind === "gone") && event.tree === tree) {
      last.set(JSON.stringify([event.automation, event.schedule]), event);
    }
  }
  for (const [key, event] of last) {
    if (event.kind === "gone" || running.has(key)) continue;
    const [automation, schedule] = JSON.parse(key) as [string, string | null];
    appendIntake(home, { kind: "gone", at: now.toISOString(), tree, automation, schedule });
  }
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
 * `false` when the fire came due and its run could not be started, or its
 * claim is left for a human. A file call that fails, it throws, for the pass
 * to name.
 */
async function fire(
  tree: string,
  folder: string,
  factory: ResolvedFactory,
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
  const history = scheduleHistory(intake, id, schedule.cron);
  const last = history.findLast((event) => event.kind === "fired");
  const anchor = last?.kind === "fired" ? last.due : history[0]?.at;
  if (anchor === undefined) {
    const at = new Date(Math.floor(now.getTime() / MINUTE) * MINUTE).toISOString();
    appendIntake(home, { kind: "seen", at, ...id, cron: schedule.cron });
    // A schedule the log has events of, which no longer count, is seen anew.
    const first = intake.some((event) => ofSchedule(event, id)) ? "seen anew" : "seen for the first time";
    output.err(`${named}: ${first}, so it fires from its next fire time on`);
    return null;
  }
  const fires = firesIn(parsed.schedule, new Date(anchor), now);
  if (fires.last === null) return null;
  const due = fires.last.toISOString();
  const key = JSON.stringify([tree, automation.name, schedule.name, due]);
  const claimed = claim(home, key);
  if (!claimed.ok) return settleClaim(home, key, id, schedule.cron, due, claimed, named, output);
  firing.add(key);
  try {
    return await fireClaimed(tree, folder, factory, automation, trigger, { id, due, anchor, count: fires.count, named }, context);
  } finally {
    firing.delete(key);
  }
}

/** The fires this process is firing now, by their claim's key, so that a pass that runs at once in this process leaves each to the pass that claimed it. */
const firing = new Set<string>();

/**
 * Settles a fire whose claim another holds: gives `null` when another pass
 * fires it now, or has logged it since this pass read the log, or once it has
 * logged a fire whose run was started, as the run's start shows, but whose
 * fire was not logged then. A claim is settled by one pass only, which claims
 * its settling first. Gives `false`, naming the claim for a human to remove,
 * when its claimant, this process or one that ended, started no run for it
 * and did not log it, when it holds no pid hive can read, or when a pass that
 * ended was settling it.
 */
function settleClaim(
  home: string,
  key: string,
  id: ScheduleId,
  cron: string,
  due: string,
  claimed: Extract<Claimed, { ok: false }>,
  named: string,
  output: Output,
): string | false | null {
  if (firing.has(key)) return null;
  if (claimed.pid === null) {
    output.err(`${named}: its fire time ${due} was claimed in ${claimed.file}, which holds no pid hive can read: remove it to fire it`);
    return false;
  }
  if (claimed.pid !== process.pid && isAlive(claimed.pid)) return null;
  const loggedNow = () => readIntake(home).some((event) => event.kind === "fired" && ofSchedule(event, id) && event.due === due);
  // Of two passes that find the claimant ended, only one settles its claim, so that its fire is logged once.
  const settling = claim(home, JSON.stringify(["settle", key]));
  if (!settling.ok) {
    if (loggedNow()) return null;
    if (settling.pid !== null && settling.pid !== process.pid && isAlive(settling.pid)) return null;
    output.err(
      `${named}: its fire time ${due} was being settled by hive, pid ${settling.pid ?? "unknown"}, which ended before it logged the fire: remove ${settling.file} and ${claimed.file} to fire it`,
    );
    return false;
  }
  // The log is read again: the claimant may have logged the fire since this pass read it.
  if (loggedNow()) return null;
  const started = startedFor(home, id, due);
  if (started !== null) {
    appendIntake(home, { kind: "fired", at: new Date().toISOString(), ...id, cron, due, fires: started.fires, run: started.run });
    output.err(`${named}: run ${started.run} was started for its fire time ${due}, and its fire, which was not logged then, is logged now`);
    return null;
  }
  // Settled as left for a human: the settling's own claim goes, so that removing the fire's claim fires it.
  rmSync(settling.file, { force: true });
  output.err(
    `${named}: its fire time ${due} was claimed by hive, pid ${claimed.pid}, which started no run for it and did not log the fire: remove ${claimed.file} to fire it`,
  );
  return false;
}

/** The run started for the schedule's fire time `due`, and how many fire times it stands for, as its start logs them, or `null` when none was. */
function startedFor(home: string, id: ScheduleId, due: string): { run: string; fires: number } | null {
  for (const run of listRuns(home)) {
    let start: RunEvent | undefined;
    try {
      start = readEvents(home, run)[0];
    } catch {
      // A run whose log can't be read is passed over.
      continue;
    }
    const trigger = start?.kind === "start" ? start.trigger : undefined;
    if (trigger?.tree === id.tree && trigger.automation === id.automation && trigger.schedule === id.schedule && trigger.due === due) {
      return { run, fires: trigger.fires };
    }
  }
  return null;
}

/** What fire() found of a fire it has claimed. */
interface ClaimedFire {
  id: ScheduleId;
  due: string;
  anchor: string;
  count: number;
  named: string;
}

/** Starts the run of a fire this process has claimed, hands it to its hive resume, and logs the fire, as fire() gives. */
async function fireClaimed(
  tree: string,
  folder: string,
  factory: ResolvedFactory,
  automation: ResolvedAutomation,
  trigger: Trigger,
  claimedFire: ClaimedFire,
  context: PassContext,
): Promise<string | false> {
  const { home, env, output, now, hive } = context;
  const { id, due, anchor, count, named } = claimedFire;
  const schedule = trigger.schedule as InlineSchedule;
  const start: StartTrigger = {
    tree,
    automation: automation.name,
    provider: trigger.provider,
    event: trigger.event,
    target: structuredClone(automation.target),
    schedule: schedule.name,
    cron: schedule.cron,
    due,
    fires: count,
  };
  const ask = askOf(automation, start, anchor, now);
  let started: Awaited<ReturnType<typeof startRun>>;
  try {
    started = await startRun(factory, folder, ask, { home, env, output, hive }, { trigger: { start, settings: automation.settings } });
  } catch (error) {
    // A file call that fails, as on a repos.json hive can't read, refuses the run as a problem found does.
    started = { started: false, problems: [(error as Error).message] };
  }
  const logged = { kind: "fired", at: now.toISOString(), ...id, cron: schedule.cron, due, fires: count } as const;
  if (!started.started) {
    appendIntake(home, { ...logged, run: null, refused: started.problems });
    for (const problem of started.problems) output.err(`hive: ${problem}`);
    output.err(`${named}: came due at ${due}, and no run was started`);
    return false;
  }
  const { run } = started;
  // The run is handed on first, so that a log that can't be written leaves no run with nothing carrying it on.
  const detached = detachResume(hive, home, env, run, 1);
  const late = count > 1 ? `, late, for ${count} fire times` : "";
  output.err(`${named}: started run ${run.id} for its fire time ${due}${late}`);
  if (!detached.ok) output.err(`hive: run ${run.id}: ${detached.message}, so nothing carries it on: pick it up with hive resume ${run.id}`);
  appendIntake(home, { ...logged, run: run.id });
  return detached.ok ? run.id : false;
}

/**
 * The ask of a run a schedule started: the automation's body, then a line
 * that names the automation and the schedule, and says when the fire is late,
 * and for how many fire times.
 */
export function askOf(automation: ResolvedAutomation, start: StartTrigger, anchor: string, now: Date): string {
  let line = `Started by the automation ${automation.name}, on ${scheduleLabel(start.schedule, start.cron)}, for its fire time ${start.due}.`;
  if (start.fires > 1) {
    line += ` The fire is late: it stands for the ${start.fires} fire times that came due since ${anchor}, with no pass of hive watch between them, and was picked up at ${now.toISOString()}.`;
  } else if (now.getTime() - new Date(start.due).getTime() > LATE_MS) {
    line += ` The fire is late: it came due at ${start.due}, and was picked up at ${now.toISOString()}.`;
  }
  const body = automation.prompt.trim();
  return body === "" ? line : `${body}\n\n${line}`;
}
