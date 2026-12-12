// Starts hive resume on a run in a process of its own, detached from the hive
// that starts it, which goes on without waiting for it, and may exit before
// it does. Its output goes to runs/<run>/resume.<n>.log, where <n> is the
// pickup it makes, so that what it said can be read once no one watches it.

import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import path from "node:path";
import type { RunFolder } from "./run.ts";

/**
 * Starts `hive resume <run>` detached, with `hive` as the command that runs
 * hive, HIVE_HOME set to `home`, and its stdout and stderr in the run's
 * resume.<pickup>.log. Gives the log's path and the process's pid, or why it
 * could not be started, as when the log can't be opened.
 */
export function detachResume(
  hive: string[],
  home: string,
  env: NodeJS.ProcessEnv,
  run: RunFolder,
  pickup: number,
): { ok: true; log: string; pid: number } | { ok: false; message: string } {
  const log = path.join(run.dir, `resume.${pickup}.log`);
  let fd: number;
  try {
    fd = openSync(log, "a");
  } catch (error) {
    return { ok: false, message: `hive resume could not be started, since its log ${log} can't be opened: ${(error as Error).message}` };
  }
  try {
    const child = spawn(hive[0]!, [...hive.slice(1), "resume", run.id], {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: { ...env, HIVE_HOME: home },
    });
    // A command that can't be run is said on the child's error event, after spawn returns, with no pid.
    if (child.pid === undefined) return { ok: false, message: `hive resume could not be started: ${hive[0]} could not be run` };
    child.on("error", () => {});
    child.unref();
    return { ok: true, log, pid: child.pid };
  } catch (error) {
    return { ok: false, message: `hive resume could not be started: ${(error as Error).message}` };
  } finally {
    closeSync(fd);
  }
}
