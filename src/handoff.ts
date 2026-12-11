// A session's hand-off: the block of `key: value` lines it gives hive handoff
// to say how its work ended. Code checks the block against the run's state
// before anything is recorded, and logs a refusal, with why, in place of a
// block that fails. A hand-off ends nothing by itself: hive run sees it in the
// log, stops the session and logs the run's end.

import { UnknownRunError, appendEvent, foldRun, readEvents, runDir } from "./store/log.ts";
import type { HandoffEvent, HandoffStatus } from "./store/log.ts";

/** The lines a block has, each once. */
export const HANDOFF_LINES = ["status", "summary"] as const;

const STATUSES: readonly HandoffStatus[] = ["done", "failed"];

export type ParsedBlock = { ok: true; status: HandoffStatus; summary: string } | { ok: false; reasons: string[] };

/**
 * Parses a block: one `key: value` line for each value, the keys those in
 * HANDOFF_LINES, each once, with `status` done or failed and a `summary` that
 * is not empty. Blank lines are passed over. Every reason it can find is
 * given, not only the first.
 */
export function parseBlock(text: string): ParsedBlock {
  const reasons: string[] = [];
  const values = new Map<string, string>();
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === "") return;
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (match === null) {
      reasons.push(`line ${i + 1}: not a key: value line`);
      return;
    }
    const key = match[1]!;
    if (!(HANDOFF_LINES as readonly string[]).includes(key)) {
      reasons.push(`line ${i + 1}: ${key} is not a line a hand-off has, which are ${HANDOFF_LINES.join(" and ")}`);
      return;
    }
    if (values.has(key)) {
      reasons.push(`line ${i + 1}: ${key} is given twice`);
      return;
    }
    values.set(key, match[2]!.trim());
  });
  const status = values.get("status");
  if (status === undefined || status === "") reasons.push("no status: give status: done or status: failed");
  else if (!(STATUSES as readonly string[]).includes(status)) {
    reasons.push(`status is ${status}, and must be done or failed`);
  }
  const summary = values.get("summary");
  if (summary === undefined || summary === "") reasons.push("no summary: say in it what the session did");
  if (reasons.length > 0) return { ok: false, reasons };
  return { ok: true, status: status as HandoffStatus, summary: summary! };
}

export type HandoffResult =
  | { ok: true; event: HandoffEvent }
  /** `logged` is false when there is no run to log the refusal in. */
  | { ok: false; reasons: string[]; logged: boolean };

/**
 * Checks the block against the run's state, and appends the hand-off to the
 * run's log when it passes, or a refusal with every reason when it does not.
 * A run that does not exist gets nothing, having no log.
 */
export function recordHandoff(home: string, id: string, block: string, now: Date = new Date()): HandoffResult {
  let state;
  try {
    state = foldRun(id, readEvents(home, id));
  } catch (error) {
    if (!(error instanceof UnknownRunError)) throw error;
    return { ok: false, reasons: [error.message], logged: false };
  }
  if (state === null) return { ok: false, reasons: [`run ${id} has not started`], logged: false };

  const parsed = parseBlock(block);
  const reasons = parsed.ok ? [] : [...parsed.reasons];
  if (state.end !== null) reasons.unshift(`run ${id} has ended, as ${state.end.outcome}`);
  else if (state.handoff !== null) reasons.unshift(`run ${id} has handed off already, as ${state.handoff.status}`);

  const at = now.toISOString();
  const dir = runDir(home, id);
  if (!parsed.ok || reasons.length > 0) {
    appendEvent(dir, { kind: "refused", at, reasons, block });
    return { ok: false, reasons, logged: true };
  }
  const event: HandoffEvent = { kind: "handoff", at, status: parsed.status, summary: parsed.summary };
  appendEvent(dir, event);
  return { ok: true, event };
}
