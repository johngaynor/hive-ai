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
 * Claude Code's own settings for how it signs in, which provider it uses and
 * where its folder is. They say nothing of the session that starts hive, so
 * they stay.
 */
const KEPT_CLAUDE_VARIABLES = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
]);

/**
 * The environment without the variables whose names start with CLAUDE, but
 * for Claude Code's sign-in, provider and folder settings, as ocnus's
 * without_claude_session keeps CLAUDE_CONFIG_DIR. A Claude Code session marks
 * the commands it runs with many such variables, as CLAUDECODE and
 * CLAUDE_CODE_CHILD_SESSION, and more come with new versions, so a session
 * started from inside one would take itself for that session's child. Every
 * CLAUDE variable goes but those kept, so that a marker added later goes too.
 */
export function sessionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => KEPT_CLAUDE_VARIABLES.has(name) || !name.startsWith("CLAUDE")),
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
