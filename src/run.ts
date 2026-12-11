// A run of the foreman on an ask: the first interpreter. It works from the
// resolved model alone, never the tree's files, and checks everything it can
// before it makes anything, so that a run it refuses leaves nothing behind.
// It runs a blueprint of one leaf stage that the foreman runs, inline in the
// foreman's session, as SPEC §5.3 runs a stage whose worker is its scope's,
// and refuses any other blueprint.
// Then it logs the run's start, and the stage it enters, makes the worktrees,
// and runs the session, watching the log for its hand-off. It stops the session on the hand-off, and
// logs the run's end from it: only hive run logs an end, so that a session
// never moves a run on its own say. A session that exits without a hand-off
// ends the run as failed.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { checkClone, cloneOf, headCommit, readRepos, repoKey } from "./home.ts";
import { startSession } from "./harness/claude-code.ts";
import type { Session, SessionExit } from "./harness/claude-code.ts";
import { formatError } from "./commands/validate.ts";
import { listed } from "./handoff.ts";
import type { Output } from "./commands/validate.ts";
import { readTree } from "./loader/read.ts";
import { DEFAULT_HARNESS, resolve } from "./loader/resolve.ts";
import type { BlueprintScope, BlueprintStage, Repository, ResolvedFactory } from "./model.ts";
import { addWorktree } from "./runner/worktree.ts";
import { appendEvent, foldRun, makeRun, readEvents } from "./store/log.ts";
import type { HandoffEvent, RunRepository } from "./store/log.ts";

export interface RunOptions {
  home: string;
  env: NodeJS.ProcessEnv;
  output: Output;
  /** The command that runs this hive, which the session's `hive` runs: node, its options and the CLI's file. */
  hive: string[];
}

/** How often the log is read for a hand-off while the session runs. */
export const POLL_MS = 200;

/** The repositories a run prepares, as SPEC §5.1 says: every one not deferred, and each the foreman requires. */
export function preparedRepositories(factory: ResolvedFactory): Repository[] {
  const required = factory.workers[factory.foreman]!.requiredRepos;
  return factory.repositories.filter(
    (repo) =>
      !repo.deferred ||
      required.some(
        (entry) => entry.owner === repo.owner && entry.name === repo.name && entry.codeForge === repo.codeForge,
      ),
  );
}

/**
 * The stage a blueprint's run enters and runs, or why hive can't run the
 * blueprint yet: it runs one leaf stage, run by the foreman, with no gates and
 * no edge back to itself. Every reason it finds is given.
 */
export function oneStage(blueprint: BlueprintScope, foreman: string): { ok: true; stage: BlueprintStage } | { ok: false; reasons: string[] } {
  const stages = Object.values(blueprint.stages);
  if (stages.length !== 1) {
    const names = listed(stages.map((stage) => stage.name));
    return { ok: false, reasons: [`its blueprint has ${stages.length} stages, ${names}, and hive runs a blueprint of one stage so far`] };
  }
  const stage = stages[0]!;
  const reasons: string[] = [];
  if (stage.scope !== null) reasons.push(`the stage ${stage.name} is a nested scope, which hive does not run yet`);
  if (stage.worker !== foreman) {
    reasons.push(
      `the stage ${stage.name} is run by ${stage.worker}, not the foreman ${foreman}, and hive does not run a stage as a child run yet`,
    );
  }
  const gates = Object.keys(stage.gates);
  if (gates.length > 0) reasons.push(`the stage ${stage.name} has gates, ${listed(gates)}, which hive does not run yet`);
  if (stage.to.some((edge) => edge.stage === stage.name)) {
    reasons.push(`the stage ${stage.name} has an edge back to itself, and hive does not run a move between stages yet`);
  }
  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, stage };
}

/** A stage's message to its session: the stage's prompt, then the ask. */
export function stageMessage(stage: BlueprintStage, ask: string): string {
  return `${stage.prompt!.replace(/\s+$/, "")}\n\nThe ask:\n\n${ask}`;
}

/** Runs the tree's foreman on the ask, and gives hive run's exit code. */
export async function runForeman(treePath: string, ask: string, options: RunOptions): Promise<number> {
  const { home, env, output, hive } = options;
  const result = resolve(readTree(treePath));
  if (!result.ok) {
    for (const error of result.errors) output.err(formatError(error));
    output.err(`hive: ${treePath} is not a valid tree, so nothing was started`);
    return 1;
  }
  const factory = result.factory;
  const foreman = factory.workers[factory.foreman]!;

  const problems: string[] = [];
  let stage: BlueprintStage | null = null;
  if (factory.blueprint !== null) {
    const checked = oneStage(factory.blueprint, factory.foreman);
    if (checked.ok) stage = checked.stage;
    else problems.push(...checked.reasons.map((reason) => `${treePath}: ${reason}`));
  }
  if (foreman.harness.type !== DEFAULT_HARNESS) {
    problems.push(
      `the foreman ${foreman.name} runs on the ${foreman.harness.type} harness, and hive runs only ${DEFAULT_HARNESS} so far`,
    );
  }
  const repositories: RunRepository[] = [];
  const seen = new Set<string>();
  const repos = readRepos(home);
  for (const repo of preparedRepositories(factory)) {
    const key = repoKey(repo);
    if (seen.has(key)) {
      problems.push(`${key} is declared on more than one forge, and hive keeps one clone for each owner/name`);
      continue;
    }
    seen.add(key);
    // Its worktree goes at work/<owner>/<name>, so a part such as .. would put it elsewhere.
    if (!key.split("/").every((part) => part !== "" && part !== "." && part !== "..")) {
      problems.push(`${key} can't name a folder inside the run's folder`);
      continue;
    }
    const clone = cloneOf(repos, repo);
    if (clone === undefined) {
      problems.push(`no clone is set for ${key}: set one with hive repo set ${key} <path>`);
      continue;
    }
    const check = checkClone(clone);
    if (!check.ok) {
      problems.push(`the clone set for ${key}: ${check.message}`);
      continue;
    }
    const commit = headCommit(check.path);
    if (commit === null) {
      problems.push(`the clone set for ${key}, ${check.path}, has no commit`);
      continue;
    }
    repositories.push({ owner: repo.owner, name: repo.name, clone: check.path, commit });
  }
  if (problems.length > 0) {
    for (const problem of problems) output.err(`hive: ${problem}`);
    output.err(`hive: nothing was started`);
    return 1;
  }

  const run = makeRun(home);
  const at = () => new Date().toISOString();
  appendEvent(run.dir, { kind: "start", at: at(), tree: path.resolve(treePath), ask, factory, repositories });
  // With one stage, start's every edge goes to it.
  if (stage !== null) appendEvent(run.dir, { kind: "stage", at: at(), stage: stage.name });
  const fail = (reason: string, exitCode: number | null = null, signal: string | null = null) => {
    appendEvent(run.dir, { kind: "end", at: at(), outcome: "failed", reason, exitCode, signal });
    output.err(`hive: run ${run.id} failed: ${describeEnd(reason, exitCode, signal)}`);
    return 1;
  };

  // Once the start is logged, the run ends with an end, whatever goes wrong.
  let ending: Ending;
  const workDir = path.join(run.dir, "work");
  try {
    mkdirSync(workDir);
    for (const repo of repositories) {
      const dest = path.join(workDir, repo.owner, repo.name);
      mkdirSync(path.dirname(dest), { recursive: true });
      const added = addWorktree(repo.clone, repo.commit, dest);
      if (!added.ok) return fail(added.message);
    }
    output.err(
      stage === null
        ? `hive: run ${run.id}: the foreman ${foreman.name} is at work in ${workDir}`
        : `hive: run ${run.id}: the foreman ${foreman.name} is at work on the stage ${stage.name} in ${workDir}`,
    );
    const session = startSession(
      {
        ask: stage === null ? ask : stageMessage(stage, ask),
        prompt: foreman.prompt,
        stage,
        model: foreman.harness.model,
        commands: foreman.commands,
        cwd: workDir,
        run: run.id,
        home,
        bin: path.join(run.dir, "bin"),
        hive,
      },
      env,
    );
    ending = await watchSession(session, () => foldRun(run.id, readEvents(home, run.id))?.handoff ?? null);
  } catch (error) {
    return fail(`hive could not run the session: ${(error as Error).message}`);
  }
  const { handoff, exit } = ending;
  if (handoff === null) {
    if (exit.error !== null) return fail(`the session could not start: ${exit.error}`);
    return fail("the session exited without a hand-off", exit.code, exit.signal);
  }
  appendEvent(run.dir, {
    kind: "end",
    at: at(),
    outcome: handoff.status,
    reason: `the session handed off ${handoff.status}`,
    exitCode: null,
    signal: null,
  });
  output.err(`hive: run ${run.id} ${handoff.status}: ${handoff.summary}`);
  return handoff.status === "done" ? 0 : 1;
}

/** How a session ended: on the hand-off it gave, or `null` when it gave none, and how it exited. */
export interface Ending {
  handoff: HandoffEvent | null;
  exit: SessionExit;
}

/**
 * Reads the run's hand-off every POLL_MS while the session runs, and stops the
 * session on the first, then waits for it to exit. A session that exits by
 * itself is checked once more, since it may have handed off just before it
 * exited, as a session does when its last act is the hand-off.
 */
export function watchSession(session: Session, readHandoff: () => HandoffEvent | null): Promise<Ending> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (handoff: HandoffEvent | null, exit: SessionExit) => {
      settled = true;
      clearInterval(timer);
      resolve({ handoff, exit });
    };
    const fault = (error: unknown) => {
      settled = true;
      clearInterval(timer);
      session.stop();
      session.exited.then(() => reject(error), () => reject(error));
    };
    const timer = setInterval(() => {
      if (settled) return;
      let handoff;
      try {
        handoff = readHandoff();
      } catch (error) {
        fault(error);
        return;
      }
      if (handoff === null) return;
      settled = true;
      clearInterval(timer);
      session.stop();
      session.exited.then((exit) => finish(handoff, exit));
    }, POLL_MS);
    session.exited.then((exit) => {
      if (settled) return;
      try {
        finish(readHandoff(), exit);
      } catch (error) {
        settled = true;
        clearInterval(timer);
        reject(error);
      }
    });
  });
}

/** An end's reason, with how the session ended. */
export function describeEnd(reason: string, exitCode: number | null, signal: string | null): string {
  if (exitCode !== null) return `${reason} (exit code ${exitCode})`;
  if (signal !== null) return `${reason} (ended by ${signal})`;
  return reason;
}
