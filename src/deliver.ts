// A delivery stage: a leaf stage marked `x-hive: { deliver: pull-request }`,
// which hive runs itself, with no session. Sessions run in acceptEdits, which
// refuses git commit, and a session never moves a run on its own say, so code
// puts the run's work up. In each repository the run prepared, it commits the
// change in the worktree, on the run's branch, pushes the branch to the
// clone's origin, never forced, and opens a pull request into the default
// branch the run's branch was cut from, on the forge the repository's
// codeForge names. A repository with no change gets no pull request, and a run
// with no change anywhere ends failed. It logs the pull requests, which the
// run then waits on, for their checks. Every step is safe to take again, so a
// run picked up at the stage before its pull requests were logged delivers
// again: a worktree committed already has no change, a branch pushed already
// pushes nothing, and a branch with a pull request open has it brought up to
// date rather than a second one opened.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { forgeFor } from "./forge/forge.ts";
import type { BlueprintStage } from "./model.ts";
import { ahead, changed, commit, push } from "./runner/worktree.ts";
import { appendEvent, readEvents } from "./store/log.ts";
import type { HandoffEvent, Pull, RunEvent, StartEvent } from "./store/log.ts";

/** How long a pull request's title, and its commit's, may be. */
export const TITLE_LENGTH = 72;

export interface DeliverRun {
  run: { id: string; dir: string };
  /** The delivery stage the run is in. */
  stage: BlueprintStage;
  home: string;
  env: NodeJS.ProcessEnv;
}

export type Delivered = { ok: true; pulls: Pull[] } | { ok: false; reason: string };

/**
 * Puts the run's work up, as the top of this file says, logs a `pulls` event
 * with each pull request, and gives them, or why the run ends failed: there
 * was nothing to put up, or a step of git or the forge failed, with the
 * command and what it printed.
 */
export function deliverStage(d: DeliverRun): Delivered {
  const events = readEvents(d.home, d.run.id);
  const start = events.find((event): event is StartEvent => event.kind === "start");
  if (start === undefined) return { ok: false, reason: `run ${d.run.id} has no start in its log` };
  const entry = events.filter((event) => event.kind === "stage" && event.stage === d.stage.name).length;
  const title = titleOf(start.ask, d.run.id);
  const message = `${title}\n\nhive run ${d.run.id}, stage ${d.stage.name}, entry ${entry}.\n`;
  const body = describe(d.run.id, start.ask, events);

  const pulls: Pull[] = [];
  for (const repo of start.repositories) {
    const key = `${repo.owner}/${repo.name}`;
    const worktree = path.join(d.run.dir, "work", repo.owner, repo.name);
    // A start an earlier hive logged has no branch, and one that started at its clone's HEAD has no default branch to go into.
    if (repo.branch === undefined || repo.base === undefined || repo.base === null) {
      return { ok: false, reason: `${key}'s worktree is on no branch cut from its origin's default branch, so hive can't put it up` };
    }
    const forge = forgeFor(start.factory.repositories.find((r) => r.owner === repo.owner && r.name === repo.name)?.codeForge ?? null, d.env);
    if (forge === null) return { ok: false, reason: `${key} is on no forge hive puts work up on` };

    const status = changed(worktree);
    if (!status.ok) return { ok: false, reason: status.message };
    if (status.changed) {
      const made = commit(worktree, message);
      if (!made.ok) return { ok: false, reason: made.message };
    }
    const counted = ahead(worktree, repo.commit);
    if (!counted.ok) return { ok: false, reason: counted.message };
    if (counted.ahead === 0) continue;
    const pushed = push(worktree, repo.branch);
    if (!pushed.ok) return { ok: false, reason: pushed.message };

    const bodyFile = path.join(d.run.dir, "pulls", repo.owner, `${repo.name}.md`);
    mkdirSync(path.dirname(bodyFile), { recursive: true });
    writeFileSync(bodyFile, body);
    const opened = forge.open({ owner: repo.owner, name: repo.name, base: repo.base, head: repo.branch, title, bodyFile, cwd: worktree });
    if (!opened.ok) return { ok: false, reason: opened.message };
    pulls.push({ owner: repo.owner, name: repo.name, url: opened.url, number: opened.number, head: repo.branch });
  }
  if (pulls.length === 0) {
    return { ok: false, reason: "there is nothing to put up: no repository's worktree has changed since the run started" };
  }
  appendEvent(d.run.dir, { kind: "pulls", at: new Date().toISOString(), stage: d.stage.name, pulls });
  return { ok: true, pulls };
}

/** The ask's first line that is not blank, cut to TITLE_LENGTH, or the run's when it has none. */
export function titleOf(ask: string, id: string): string {
  const line = ask.split("\n").map((text) => text.trim()).find((text) => text !== "") ?? `hive run ${id}`;
  return line.length <= TITLE_LENGTH ? line : line.slice(0, TITLE_LENGTH).trimEnd();
}

/**
 * A pull request's description: the run, the ask, quoted, and each stage's
 * hand-off, in the order they were logged, with its stage, its summary and
 * its outputs.
 */
export function describe(id: string, ask: string, events: readonly RunEvent[]): string {
  const handoffs = events.filter((event): event is HandoffEvent => event.kind === "handoff" && event.stage !== undefined);
  const lines = [
    `hive run \`${id}\` puts its work up here.`,
    "",
    "## The ask",
    "",
    ...ask.split("\n").map((line) => (line === "" ? ">" : `> ${line}`)),
    "",
    "## What each stage handed off",
  ];
  if (handoffs.length === 0) lines.push("", "No stage handed off.");
  for (const handoff of handoffs) {
    lines.push("", `### ${handoff.stage}: ${handoff.status}${handoff.next ? `, next ${handoff.next}` : ""}`, "", handoff.summary);
    if (handoff.outputs) lines.push("", `**Outputs:** ${handoff.outputs}`);
  }
  return `${lines.join("\n")}\n`;
}
