// hive watch [--once]: runs the watch's pass (watch.ts) over every run that
// waits on GitHub, then the trigger pass (triggers/pass.ts) over the
// automations of the trees this machine lists: once with --once, or every
// HIVE_WATCH_INTERVAL seconds, 60 unless it is set, until a pass finds no run
// that waits on GitHub. A schedule waits on no run, so it fires at the next
// pass after its fire time: with no run waiting, that is the next hive watch. It refuses, and changes nothing, when it is run from
// inside a run's session, which HIVE_RUN marks, as hive answer does: what it
// records is what a human did on GitHub. With gh signed out, it says so and
// changes no run that waits on GitHub, though the trigger pass, which needs no
// GitHub, still runs.

import { triggerPass } from "../triggers/pass.ts";
import { watchPass } from "../watch.ts";
import { thisHive } from "./run.ts";
import type { Output } from "./validate.ts";

/** How often hive watch runs a pass, in seconds, unless HIVE_WATCH_INTERVAL is set. */
export const WATCH_INTERVAL_S = 60;

/** The seconds between passes, from HIVE_WATCH_INTERVAL, or why its value is not a positive number of seconds. */
export function watchInterval(env: NodeJS.ProcessEnv): { ok: true; seconds: number } | { ok: false; message: string } {
  const set = env.HIVE_WATCH_INTERVAL;
  if (set === undefined || set === "") return { ok: true, seconds: WATCH_INTERVAL_S };
  const seconds = Number(set);
  if (set.trim() === "" || !Number.isFinite(seconds) || seconds <= 0) {
    return { ok: false, message: `HIVE_WATCH_INTERVAL is ${JSON.stringify(set)}, and is a positive number of seconds` };
  }
  return { ok: true, seconds };
}

/**
 * Runs the passes, and gives hive's exit code: 0, or 1 when it is refused, gh
 * is not signed in, a pass could not ask GitHub or read a run's log, a listed
 * tree did not resolve, a run that came due could not be started, or could
 * not be handed to its hive resume, a fire's claim is left for a human to
 * remove, or a file call for an automation failed, as on an intake log that
 * can't be written, even once its run has started.
 */
export async function runWatch(once: boolean, seconds: number, home: string, env: NodeJS.ProcessEnv, output: Output): Promise<number> {
  if (env.HIVE_RUN !== undefined && env.HIVE_RUN !== "") {
    output.err("hive: hive watch records what a human did on GitHub, and HIVE_RUN says it was run from inside a run's session");
    output.err("hive: nothing was changed");
    return 1;
  }
  let failed = false;
  for (;;) {
    const pass = await watchPass(home, env, output);
    try {
      const triggered = await triggerPass(home, env, output, new Date(), thisHive());
      if (!triggered.ok) failed = true;
    } catch (error) {
      // The pass names what fails with each automation, so this is only a guard: the watch of GitHub goes on.
      output.err(`hive: the trigger pass failed: ${(error as Error).message}`);
      failed = true;
    }
    if (pass.signedOut !== undefined) {
      output.err(`hive: gh is not signed in: ${pass.signedOut}`);
      output.err("hive: sign in with gh auth login, then run hive watch again; no run that waits on GitHub was changed");
      return 1;
    }
    if (!pass.ok) failed = true;
    if (!pass.waiting) {
      output.err("hive: no run waits on GitHub");
      return failed ? 1 : 0;
    }
    if (once) return failed ? 1 : 0;
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}
