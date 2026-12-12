// The Claude Code harness: runs a worker as a headless `claude -p` session,
// with no one typing in it, tells it how to hand off, and stops it.

import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HANDOFF_TOOL, commandRule, withHandoffInstructions } from "./instructions.ts";

/** A session hive names, so that it can be resumed with its context. */
export interface SessionId {
  id: string;
  /** Whether to resume the session of that id, rather than start it. */
  resume: boolean;
}

export interface SessionSpec {
  /** The session's message: the ask, or in a stage, the stage's part, and in the first stage, the ask after it. */
  message: string;
  /** The worker's prompt, added to Claude Code's own system prompt, with how to hand off after it. */
  prompt: string;
  /** Whether the session runs stages of a blueprint, whose messages say how to hand each off. */
  stages: boolean;
  /** The session's id, or `null` to leave it to Claude Code. */
  session: SessionId | null;
  /** `""` leaves the model to Claude Code. */
  model: string;
  /** The commands the session may run beside `hive handoff`, each alone or with arguments: the worker's resolved list. */
  commands: readonly string[];
  /** The folder the session works in. */
  cwd: string;
  /** The run's id, which the session hands off to. */
  run: string;
  /** Hive's home, as an absolute path. */
  home: string;
  /** The folder the `hive` shim is written to, put first on the session's PATH. */
  bin: string;
  /** The command that runs this hive, as the shim runs it: node, its options and the CLI's file. */
  hive: string[];
}

export interface SessionExit {
  /** `null` when it ended by a signal, or could not start. */
  code: number | null;
  signal: string | null;
  /** Why it could not start, or `null` when it did. */
  error: string | null;
  /**
   * The first interrupt, terminate or hangup hive was sent, and passed on to
   * the session, while the session ran, or `null` when it was sent none. A run
   * of a blueprint that has been sent one stops, for hive resume to pick up.
   */
  passed: string | null;
}

/**
 * hive answer, which no session may run, whatever commands its tree allows:
 * only a human answers a gate.
 */
export const ANSWER_TOOL = "Bash(hive answer:*)";

/**
 * hive watch, which no session may run either: it records a delivery stage's
 * answers from what a human did on GitHub.
 */
export const WATCH_TOOL = "Bash(hive watch:*)";

/**
 * The session's arguments. Each value from the tree is joined to its option
 * with `=`, and the ask comes last, after `--`, so that no text a tree or an
 * ask holds is read as an option, as an ask such as `--help` would be.
 *
 * The session runs in acceptEdits, whatever the tree says, since nothing in
 * the model can change the mode. acceptEdits lets it edit files without
 * asking, and run with no rule Claude Code's read-only commands, such as ls,
 * cat, cd and read-only git, and its file commands, such as mkdir, mv and rm,
 * inside its folder. Beyond those it may run hive handoff and the worker's
 * commands, each alone or with arguments, as the rules in one comma-joined
 * --allowedTools value say; any other command is refused, since no one is
 * there to answer a prompt. bypassPermissions stays out: it would let a
 * session nobody watches run anything on this machine.
 *
 * hive answer and hive watch are denied with --disallowedTools, in one
 * comma-joined value, which Claude Code holds to over any rule that allows
 * them, as an x-hive.commands entry of hive would.
 *
 * A session hive names is started with --session-id, and resumed with
 * --resume, which carries on its conversation with the context it had. Every
 * other argument is the same on a resume: Claude Code keeps the system prompt
 * the session started with, and the same text again keeps it after a
 * compaction.
 */
export function claudeArgs(
  spec: Pick<SessionSpec, "message" | "prompt" | "stages" | "session" | "model" | "run" | "commands">,
): string[] {
  const session = spec.session === null ? [] : [`${spec.session.resume ? "--resume" : "--session-id"}=${spec.session.id}`];
  const allowed = [HANDOFF_TOOL, ...spec.commands.map(commandRule)];
  return [
    `--append-system-prompt=${withHandoffInstructions(spec.prompt, spec.run, spec.stages, spec.commands)}`,
    ...(spec.model === "" ? [] : [`--model=${spec.model}`]),
    "--permission-mode",
    "acceptEdits",
    `--allowedTools=${allowed.join(",")}`,
    `--disallowedTools=${ANSWER_TOOL},${WATCH_TOOL}`,
    ...session,
    "-p",
    "--",
    spec.message,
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

/**
 * The session's environment: `env` without a session's markers, with the run
 * and hive's home set, and the shim's folder first on PATH. HIVE_HOME is set
 * as an absolute path, since the session works in another folder, where a
 * relative one would name another home.
 */
export function sessionEnvFor(spec: Pick<SessionSpec, "run" | "home" | "bin">, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const vars = sessionEnv(env);
  const pathVar = vars.PATH;
  return {
    ...vars,
    HIVE_RUN: spec.run,
    HIVE_HOME: spec.home,
    PATH: pathVar === undefined || pathVar === "" ? spec.bin : `${spec.bin}${path.delimiter}${pathVar}`,
  };
}

/** A word the shell reads as it is, whatever it holds. */
function shellQuote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/** Writes `<bin>/hive`, which runs this same hive, whichever hive is on PATH. */
export function writeShim(bin: string, hive: string[]): void {
  mkdirSync(bin, { recursive: true });
  const file = path.join(bin, "hive");
  writeFileSync(file, `#!/bin/sh\nexec ${hive.map(shellQuote).join(" ")} "$@"\n`);
  chmodSync(file, 0o755);
}

/** The command to run: HIVE_CLAUDE, or `claude`. */
export function claudeCommand(env: NodeJS.ProcessEnv): string {
  const set = env.HIVE_CLAUDE;
  return set === undefined || set === "" ? "claude" : set;
}

/** How long a session has to exit on SIGTERM before it is sent SIGKILL. */
export const STOP_GRACE_MS = 5000;

export interface Session {
  /** The session's pid, or `null` when it could not start. */
  pid: number | null;
  /** Resolves when the session has exited, or could not start. */
  exited: Promise<SessionExit>;
  /** Stops the session: SIGTERM, then SIGKILL if it has not exited STOP_GRACE_MS later. */
  stop(): void;
}

/** The signals that are passed on to a running session rather than ending hive. */
const PASSED: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Starts the session with hive's own stdin, stdout and stderr. While it runs,
 * an interrupt, a terminate or a hangup is passed on to it rather than ending
 * hive, so that hive is still there to log how the run ends or stops, and its
 * exit says so.
 */
export function startSession(spec: SessionSpec, env: NodeJS.ProcessEnv): Session {
  writeShim(spec.bin, spec.hive);
  const child = spawn(claudeCommand(env), claudeArgs(spec), {
    cwd: spec.cwd,
    env: sessionEnvFor(spec, env),
    stdio: "inherit",
  });
  let ended = false;
  let killTimer: NodeJS.Timeout | undefined;
  let passed: NodeJS.Signals | null = null;
  const exited = new Promise<SessionExit>((resolve) => {
    const pass = (signal: NodeJS.Signals) => () => {
      passed ??= signal;
      child.kill(signal);
    };
    const handlers = PASSED.map((signal) => [signal, pass(signal)] as const);
    for (const [signal, handler] of handlers) process.on(signal, handler);
    const done = (exit: SessionExit) => {
      if (ended) return;
      ended = true;
      clearTimeout(killTimer);
      for (const [signal, handler] of handlers) process.off(signal, handler);
      resolve(exit);
    };
    child.on("error", (error) => done({ code: null, signal: null, error: error.message, passed }));
    child.on("exit", (code, signal) => done({ code, signal, error: null, passed }));
  });
  const stop = () => {
    if (ended || killTimer !== undefined) return;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      if (!ended) child.kill("SIGKILL");
    }, STOP_GRACE_MS);
  };
  return { pid: child.pid ?? null, exited, stop };
}
