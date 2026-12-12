// A delivery stage: a leaf stage marked `x-hive: { deliver: pull-request }`,
// which hive runs itself, with no session. Sessions run in acceptEdits, which
// refuses git commit, and a session never moves a run on its own say, so code
// puts the run's work up. In each repository the run prepared, it commits the
// change in the worktree, on the run's branch, takes in by a merge any
// commits the branch has on the clone's origin that it lacks, as the merge
// GitHub's Update branch makes there when hive watch asks for it, pushes the
// branch to the clone's origin, never forced, and opens a pull request into the default
// branch the run's branch was cut from, on the forge the repository's
// codeForge names. The commit concludes a merge of the default branch that a
// send-back on a conflict left under way, but only once no file git left in
// conflict when hive merged the default branch in, in any repository it
// names, holds a conflict marker, which is checked before anything is
// committed: else the run ends failed, naming them, with nothing committed or
// pushed. A repository with no change gets no pull request, and a run
// with no change anywhere ends failed. It logs the pull requests, which the
// run then waits on, for their checks. A step that fails once a pull request
// is open ends the run failed too, but logs the pull requests opened so far,
// and names them in why, since they stay open on the forge. Every step is safe to take again, so a
// run picked up at the stage before its pull requests were logged delivers
// again: a worktree committed already has no change, a branch pushed already
// pushes nothing, and a branch with a pull request open has it brought up to
// date rather than a second one opened.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { forgeFor } from "./forge/forge.ts";
import { listed } from "./handoff.ts";
import type { BlueprintStage } from "./model.ts";
import { ahead, changed, commit, push, takeRemote, unsettled } from "./runner/worktree.ts";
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
 * command and what it printed, and each pull request opened before it, which
 * it logs.
 */
export function deliverStage(d: DeliverRun): Delivered {
  const events = readEvents(d.home, d.run.id);
  const start = events.find((event): event is StartEvent => event.kind === "start");
  if (start === undefined) return { ok: false, reason: `run ${d.run.id} has no start in its log` };
  const entry = events.filter((event) => event.kind === "stage" && event.stage === d.stage.name).length;
  const title = titleOf(start.ask, d.run.id);
  const message = `${title}\n\nhive run ${d.run.id}, stage ${d.stage.name}, entry ${entry}.\n`;
  const body = describe(d.run.id, start.ask, events);

  // A merge of the default branch that a send-back on a conflict left for the session to settle is committed only once
  // no conflict marker is left in any repository, checked before anything is committed: hive does not take the
  // session's word that it settled it.
  const unsettledIn = conflictUnsettled(d.run.dir, events);
  if (unsettledIn !== null) return { ok: false, reason: unsettledIn };

  const pulls: Pull[] = [];
  const log = () => appendEvent(d.run.dir, { kind: "pulls", at: new Date().toISOString(), stage: d.stage.name, pulls });
  // A step that fails once a pull request is open leaves it open on the forge: it is logged, and the reason names it.
  const fail = (reason: string): Delivered => {
    if (pulls.length === 0) return { ok: false, reason };
    log();
    const open = pulls.map((pull) => pull.url);
    const which = open.length === 1 ? "The pull request it opened before is" : "The pull requests it opened before are";
    return { ok: false, reason: `${reason.replace(/\.?$/, ".")} ${which} still open: ${open.join(", ")}` };
  };
  for (const repo of start.repositories) {
    const key = `${repo.owner}/${repo.name}`;
    const worktree = path.join(d.run.dir, "work", repo.owner, repo.name);
    // A start an earlier hive logged has no branch, and one that started at its clone's HEAD has no default branch to go into.
    if (repo.branch === undefined || repo.base === undefined || repo.base === null) {
      return fail(`${key}'s worktree is on no branch cut from its origin's default branch, so hive can't put it up`);
    }
    const forge = forgeFor(start.factory.repositories.find((r) => r.owner === repo.owner && r.name === repo.name)?.codeForge ?? null, d.env);
    if (forge === null) return fail(`${key} is on no forge hive puts work up on`);

    const status = changed(worktree);
    if (!status.ok) return fail(status.message);
    if (status.changed) {
      const made = commit(worktree, message);
      if (!made.ok) return fail(made.message);
    }
    const counted = ahead(worktree, repo.commit);
    if (!counted.ok) return fail(counted.message);
    if (counted.ahead === 0) continue;
    const taken = takeRemote(worktree, repo.branch);
    if (!taken.ok) return fail(taken.message);
    const pushed = push(worktree, repo.branch);
    if (!pushed.ok) return fail(pushed.message);

    const bodyFile = path.join(d.run.dir, "pulls", repo.owner, `${repo.name}.md`);
    mkdirSync(path.dirname(bodyFile), { recursive: true });
    writeFileSync(bodyFile, body);
    const opened = forge.open({ owner: repo.owner, name: repo.name, base: repo.base, head: repo.branch, title, bodyFile, cwd: worktree });
    if (!opened.ok) return fail(opened.message);
    pulls.push({ owner: repo.owner, name: repo.name, url: opened.url, number: opened.number, head: repo.branch });
  }
  if (pulls.length === 0) {
    return { ok: false, reason: "there is nothing to put up: no repository's worktree has changed since the run started" };
  }
  log();
  return { ok: true, pulls };
}

/**
 * Why the delivery may not commit, or `null`: when the run comes back from a
 * send-back on a conflict, with no delivery since, each file of a repository
 * it named that holds a conflict marker, among the files git left in conflict
 * when hive merged its default branch in.
 */
function conflictUnsettled(dir: string, events: readonly RunEvent[]): string | null {
  const sent = events.findLastIndex((event) => event.kind === "sendback");
  const sendBack = events[sent];
  if (sendBack?.kind !== "sendback" || sendBack.reason !== "conflict") return null;
  if (events.slice(sent + 1).some((event) => event.kind === "pulls")) return null;
  const reasons: string[] = [];
  for (const pull of sendBack.pulls) {
    const key = `${pull.owner}/${pull.name}`;
    const found = unsettled(path.join(dir, "work", pull.owner, pull.name), sendBack.at);
    if (!found.ok) return found.message;
    if (found.files.length > 0) reasons.push(`${key}'s merge of its default branch still has conflict markers in ${listed(found.files)}`);
  }
  return reasons.length === 0 ? null : `${reasons.join("; ")}, which the stage before was to settle, so hive committed nothing`;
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
