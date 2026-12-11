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
 * The session's arguments. Each value from the tree is joined to its option
 * with `=`, and the ask comes last, after `--`, so that no text a tree or an
 * ask holds is read as an option, as an ask such as `--help` would be.
 * acceptEdits lets the session edit files without asking, but not run any
 * command: bypassPermissions would let a session nobody watches run anything
 * on this machine.
 */
export function claudeArgs(spec: Omit<SessionSpec, "cwd">): string[] {
  return [
    `--append-system-prompt=${spec.prompt}`,
    ...(spec.model === "" ? [] : [`--model=${spec.model}`]),
    "--permission-mode",
    "acceptEdits",
    "-p",
    "--",
    spec.ask,
  ];
}

/**
 * The variables a Claude Code session sets on the commands it runs, which mark
 * them as its own, each by its whole name. None is matched by a prefix, since
 * a prefix such as CLAUDE_CODE_SESSION_ also matches what a session's commands
 * need, such as the CLAUDE_CODE_SESSION_ACCESS_TOKEN that git's credential
 * helper uses in Claude Code on the web.
 */
const SESSION_MARKERS = new Set([
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_AGENT",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS",
]);

export function isSessionMarker(name: string): boolean {
  return SESSION_MARKERS.has(name);
}

/**
 * The environment without the variables that mark a Claude Code session's
 * commands, so that a session hive starts from inside one is a session of its
 * own, not taken for that session's child. Every other variable stays,
 * Claude Code's own settings among them, such as how it signs in
 * (CLAUDE_CODE_OAUTH_TOKEN), its provider (CLAUDE_CODE_USE_BEDROCK) and its
 * folder (CLAUDE_CONFIG_DIR): a run that lost them would fail wherever it was
 * started, while a marker matters only to a run started from inside a session.
 */
export function sessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isSessionMarker(name)));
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
