// A Claude Code session's transcript, as Claude Code keeps it: one JSON line
// for each event of the session, in <config>/projects/<folder>/<session>.jsonl,
// where <config> is CLAUDE_CONFIG_DIR, or ~/.claude, and <folder> is named for
// the folder the session worked in. Hive keeps no copy of its own, so a
// session whose file Claude Code has removed has no transcript. The layout and
// the lines are Claude Code's, and undocumented: what is read here is the
// least a judge needs, and anything else is skipped.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Where Claude Code keeps its own files: CLAUDE_CONFIG_DIR, or ~/.claude. */
export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  const set = env.CLAUDE_CONFIG_DIR;
  return set === undefined || set === "" ? path.join(homedir(), ".claude") : set;
}

/** The folder of Claude Code's transcripts, one folder for each folder a session worked in. */
export function projectsDir(configDir: string): string {
  return path.join(configDir, "projects");
}

/** A session id as hive names it, a UUID, and nothing that could name another path. */
const SESSION_ID = /^[0-9A-Za-z-]+$/;

/** The transcript file of the session `session`, or `null` when Claude Code has none of it. */
export function findTranscript(session: string, configDir: string): string | null {
  if (!SESSION_ID.test(session)) return null;
  const projects = projectsDir(configDir);
  let folders: string[];
  try {
    folders = readdirSync(projects, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  for (const folder of folders) {
    const file = path.join(projects, folder, `${session}.jsonl`);
    if (existsSync(file)) return file;
  }
  return null;
}

/** A span of time, as ISO 8601 times: from `from`, and before `to`, or to the end when `to` is `null`. */
export interface TimeWindow {
  from: string;
  to: string | null;
}

/** How much of a tool's result is kept; the rest is cut, with a note saying so. */
export const TOOL_RESULT_LIMIT = 4000;

interface Turn {
  type: "user" | "assistant";
  at: number;
  /** Its time as the transcript gives it. */
  timestamp: string;
  text: string;
}

/**
 * The transcript in `file` as Markdown: its user and assistant turns, with
 * their text, their tool calls and their tool results, in time order, and only
 * those within `window` when one is given. A line that is not one of those, or
 * can't be read, is skipped.
 */
export function renderTranscript(file: string, window: TimeWindow | null = null): string {
  const from = window === null ? -Infinity : Date.parse(window.from);
  const to = window === null || window.to === null ? Infinity : Date.parse(window.to);
  const turns: Turn[] = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (raw.trim() === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(raw);
    } catch {
      continue;
    }
    const turn = turnOf(entry);
    if (turn === null || turn.at < from || turn.at >= to) continue;
    turns.push(turn);
  }
  // A stable sort keeps the file's order among turns of the same time.
  turns.sort((a, b) => a.at - b.at);
  if (turns.length === 0) return "(Nothing the session said falls in this part of it.)\n";
  return turns.map((turn) => `## ${turn.type}, at ${turn.timestamp}\n\n${turn.text}\n`).join("\n");
}

function turnOf(entry: unknown): Turn | null {
  if (typeof entry !== "object" || entry === null) return null;
  const { type, timestamp, message } = entry as { type?: unknown; timestamp?: unknown; message?: unknown };
  if (type !== "user" && type !== "assistant") return null;
  if (typeof timestamp !== "string" || Number.isNaN(Date.parse(timestamp))) return null;
  if (typeof message !== "object" || message === null) return null;
  const text = contentText((message as { content?: unknown }).content);
  if (text === "") return null;
  return { type, at: Date.parse(timestamp), timestamp, text };
}

/** A message's content as text: a string as it is, or each block of an array in turn. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map(blockText)
    .filter((text) => text !== "")
    .join("\n\n");
}

function blockText(block: unknown): string {
  if (typeof block !== "object" || block === null) return "";
  const b = block as { type?: unknown; text?: unknown; name?: unknown; input?: unknown; content?: unknown; is_error?: unknown };
  switch (b.type) {
    case "text":
      return typeof b.text === "string" ? b.text.trim() : "";
    case "tool_use":
      return `**Tool call: ${String(b.name)}**\n\n\`\`\`json\n${JSON.stringify(b.input ?? {}, null, 2)}\n\`\`\``;
    case "tool_result": {
      const label = b.is_error === true ? "Tool result (an error)" : "Tool result";
      return `**${label}**\n\n\`\`\`\n${cut(resultText(b.content))}\n\`\`\``;
    }
    default:
      // Thinking, images and anything newer are left out.
      return "";
  }
}

/** A tool result's content as text: a string, or the text of each of its blocks. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const b = block as { type?: unknown; text?: unknown };
      return b !== null && typeof b === "object" && b.type === "text" && typeof b.text === "string" ? b.text : "";
    })
    .filter((text) => text !== "")
    .join("\n");
}

function cut(text: string): string {
  if (text.length <= TOOL_RESULT_LIMIT) return text;
  return `${text.slice(0, TOOL_RESULT_LIMIT)}\n[… cut: ${text.length - TOOL_RESULT_LIMIT} more characters of this result are left out]`;
}
