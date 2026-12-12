// A judgment: one headless Claude Code session that reads a target's material
// in a folder and gives one of a scorer's labels, with its reason. It may only
// read: its tools are Read, Grep and Glob, and Claude Code keeps no record of
// it. Code, not the session, checks that the label is one of the scorer's.

import { spawnSync } from "node:child_process";
import { claudeCommand, sessionEnv } from "./claude-code.ts";

export interface Judgment {
  /** The folder of the target's material, which the session starts in. */
  cwd: string;
  /** What the session is told beside Claude Code's own system prompt: the rubric, the labels and how to answer. */
  prompt: string;
  /** What it is asked: which target to judge, and what its folder holds. */
  message: string;
  /** `""` leaves the model to Claude Code. */
  model: string;
}

/** A judge's answer, as its reply gave it, or why it gave none. */
export type Verdict = { ok: true; label: string; reason: string } | { ok: false; why: string };

/** The tools a judge may use: to read its folder, and nothing else. */
export const JUDGE_TOOLS = "Read,Grep,Glob";

/** The session's arguments. Each value is joined to its option with `=`, and the message comes last, after `--`. */
export function judgeArgs(judgment: Pick<Judgment, "prompt" | "message" | "model">): string[] {
  return [
    `--append-system-prompt=${judgment.prompt}`,
    ...(judgment.model === "" ? [] : [`--model=${judgment.model}`]),
    `--tools=${JUDGE_TOOLS}`,
    "--no-session-persistence",
    "-p",
    "--",
    judgment.message,
  ];
}

/** The most of a judge's output kept, which no reply comes near. */
const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * Runs the judgment and waits for it, then reads its label and reason from
 * the end of its reply. HIVE_CLAUDE names the command, as for a run's
 * sessions, and the session gets none of the variables that mark a Claude
 * Code session's own commands.
 */
export function judge(judgment: Judgment, env: NodeJS.ProcessEnv): Verdict {
  const result = spawnSync(claudeCommand(env), judgeArgs(judgment), {
    cwd: judgment.cwd,
    env: sessionEnv(env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_OUTPUT,
  });
  if (result.error !== undefined) return { ok: false, why: `the judge could not start: ${result.error.message}` };
  if (result.status !== 0) {
    const how = result.status === null ? `was ended by ${result.signal}` : `exited with code ${result.status}`;
    const said = lastLine(result.stderr);
    return { ok: false, why: `the judge ${how}${said === "" ? "" : `: ${said}`}` };
  }
  return readVerdict(result.stdout);
}

/**
 * The label and reason a reply ends with, from its last `label:` line and the
 * `reason:` line after it, which may run on to the end. A label in backticks,
 * quotes or bold is taken without them.
 */
export function readVerdict(reply: string): Verdict {
  const lines = reply.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findLastIndex((line) => /^\s*label\s*:/i.test(line));
  if (at === -1) return { ok: false, why: "the judge's reply gave no label: line" };
  const label = lines[at]!.replace(/^\s*label\s*:/i, "").trim().replace(/^[`"'*]+|[`"'*]+$/g, "").trim();
  if (label === "") return { ok: false, why: "the judge's label: line is empty" };
  const after = lines.slice(at + 1);
  const from = after.findIndex((line) => /^\s*reason\s*:/i.test(line));
  const reason =
    from === -1
      ? ""
      : [after[from]!.replace(/^\s*reason\s*:/i, ""), ...after.slice(from + 1)].join("\n").trim().replace(/\s*\n\s*/g, " ");
  return { ok: true, label, reason };
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1)?.trim() ?? "";
}
