// The Claude Code harness: runs a worker as a headless `claude -p` session,
// with no one typing in it, and waits for it to exit.

import { spawn } from "node:child_process";

export interface SessionSpec {
  ask: string;
  /** The worker's prompt, added to Claude Code's own system prompt. */
  prompt: string;
  /** `""` leaves the model to Claude Code. */
  model: string;
  /** The folder the session works in. */
  cwd: string;
}

export interface SessionExit {
  /** `null` when it ended by a signal, or could not start. */
  code: number | null;
  signal: string | null;
  /** Why it could not start, or `null` when it did. */
  error: string | null;
}

/**
 * The session's arguments. acceptEdits lets it edit files without asking, but
 * not run any command: bypassPermissions would let a session nobody watches
 * run anything on this machine.
 */
export function claudeArgs(spec: Omit<SessionSpec, "cwd">): string[] {
  return [
    "-p",
    spec.ask,
    "--append-system-prompt",
    spec.prompt,
    ...(spec.model === "" ? [] : ["--model", spec.model]),
    "--permission-mode",
    "acceptEdits",
  ];
}

/**
 * The environment without the calling session's variables whose names start
 * with CLAUDE, so that a session started from inside Claude Code is a session
 * of its own. CLAUDE_CONFIG_DIR stays, since it says where Claude Code's folder
 * is, as ocnus's without_claude_session keeps it.
 */
export function sessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => name === "CLAUDE_CONFIG_DIR" || !name.startsWith("CLAUDE")),
  );
}

/** The command to run: HIVE_CLAUDE, or `claude`. */
export function claudeCommand(env: NodeJS.ProcessEnv): string {
  const set = env.HIVE_CLAUDE;
  return set === undefined || set === "" ? "claude" : set;
}

/**
 * Runs the session with hive's own stdin, stdout and stderr, and resolves when
 * it exits. While it runs, an interrupt or a terminate is passed on to it
 * rather than ending hive, so that hive is still there to log the run's end.
 */
export function runSession(spec: SessionSpec, env: NodeJS.ProcessEnv): Promise<SessionExit> {
  return new Promise((resolve) => {
    const child = spawn(claudeCommand(env), claudeArgs(spec), {
      cwd: spec.cwd,
      env: sessionEnv(env),
      stdio: "inherit",
    });
    const pass = (signal: NodeJS.Signals) => () => child.kill(signal);
    const onInt = pass("SIGINT");
    const onTerm = pass("SIGTERM");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    const done = (exit: SessionExit) => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      resolve(exit);
    };
    child.on("error", (error) => done({ code: null, signal: null, error: error.message }));
    child.on("exit", (code, signal) => done({ code, signal, error: null }));
  });
}
