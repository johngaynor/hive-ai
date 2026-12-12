// A run of the foreman on an ask. It works from the resolved model alone,
// never the tree's files, and checks everything it can before it makes
// anything, so that a run it refuses leaves nothing behind. A tree with no
// blueprint runs the foreman on the ask. A tree with one is run by the
// blueprint interpreter (blueprint.ts), which checks first that it can run it.
// Then it logs the run's start, makes the worktrees, each on the run's own
// branch cut from its origin's default branch, and runs the session, or
// the blueprint's stages, watching the log for each hand-off. It logs the
// run's end from the last hand-off: only hive run, or hive resume, logs an
// end, so that a session never moves a run on its own say. A session that
// exits without a hand-off ends the run as failed. In a blueprint, an
// interrupt, a terminate or a hangup, passed on to the session, stops the run
// without an end, for hive resume to pick up. A gated stage's hand-off of done
// leaves the run waiting at the gate, without an end: hive run logs the gate,
// says how to answer it, and exits WAITING_EXIT, for hive answer to carry on.
// A delivery stage, which hive runs itself, leaves it waiting for the checks
// of the pull requests it opened, and exits WAITING_EXIT too, for hive watch
// to ask to merge once they pass, and to end the run on a merge. A run whose
// blueprint has one starts only when each repository it prepares is on
// GitHub, with an origin that names it there, and gh is signed in.
//
// A benchmark's trial (benchmark.ts) is run the same way, from a model derived
// for it, with no delivery stage, from the commits its task pins: each
// worktree is made detached, so that it makes no branch, and a trial that
// comes to a gate ends there, as done, rather than waiting for an answer.
//
// A run an automation's schedule starts (triggers/pass.ts) is checked and
// started the same way, by startRun, with the automation's settings in place
// of the foreman's, and carried on by a hive resume of its own, detached,
// rather than by carryRun in the process that started it.

import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { checkClone, cloneOf, foldedRepoKey, headCommit, readRepos, repoKey } from "./home.ts";
import { checkBlueprint, isDelivery, runStages } from "./blueprint.ts";
import { forgeFor } from "./forge/forge.ts";
import { STOP_GRACE_MS, startSession } from "./harness/claude-code.ts";
import type { Session, SessionExit } from "./harness/claude-code.ts";
import { formatError } from "./commands/validate.ts";
import { listed } from "./handoff.ts";
import type { Output } from "./commands/validate.ts";
import { readTree } from "./loader/read.ts";
import { DEFAULT_HARNESS, resolve } from "./loader/resolve.ts";
import type { RepoPin, Repository, ResolvedAutomation, ResolvedFactory, ResolvedWorker } from "./model.ts";
import { addWorktree, originUrl, pinnedCommit, startPoint } from "./runner/worktree.ts";
import { appendEvent, foldRun, makeRun, readEvents } from "./store/log.ts";
import type { HandoffEvent, Pull, RunRepository, StartTrigger } from "./store/log.ts";

export interface RunOptions {
  home: string;
  env: NodeJS.ProcessEnv;
  output: Output;
  /** The command that runs this hive, which the session's `hive` runs: node, its options and the CLI's file. */
  hive: string[];
}

/** hive's exit code for a run that waits at a gate, which neither done (0), failed (1) nor a usage error (2) uses. */
export const WAITING_EXIT = 3;

/** How often the log is read for a hand-off while the session runs. */
export const POLL_MS = 200;

/**
 * The repositories a run prepares, as SPEC §5.1 says: every one not deferred,
 * and each that the foreman, or a worker that runs a stage of the blueprint,
 * requires.
 */
export function preparedRepositories(factory: ResolvedFactory): Repository[] {
  const workers = new Set([factory.foreman, ...Object.values(factory.blueprint?.stages ?? {}).map((stage) => stage.worker)]);
  const required = [...workers].flatMap((worker) => factory.workers[worker]?.requiredRepos ?? []);
  return factory.repositories.filter(
    (repo) =>
      !repo.deferred ||
      required.some(
        (entry) => entry.owner === repo.owner && entry.name === repo.name && entry.codeForge === repo.codeForge,
      ),
  );
}

/** Runs the tree's foreman on the ask, and gives hive run's exit code. */
export async function runForeman(treePath: string, ask: string, options: RunOptions): Promise<number> {
  const { output } = options;
  const result = resolve(readTree(treePath));
  if (!result.ok) {
    for (const error of result.errors) output.err(formatError(error));
    output.err(`hive: ${treePath} is not a valid tree, so nothing was started`);
    return 1;
  }
  const ran = await runModel(result.factory, treePath, ask, options);
  if (!ran.started) {
    for (const problem of ran.problems) output.err(`hive: ${problem}`);
    output.err(`hive: nothing was started`);
    return 1;
  }
  return ran.code;
}

/**
 * A benchmark's trial, which a run of a model derived for it is: the commits
 * its task pins, each repository's worktree made detached at its pin, and
 * every other one detached where a run's would start, so that a trial makes
 * no branch. A pinned repository the model does not prepare is prepared too.
 * A trial that comes to a gate ends there, as done, judged on its work so far.
 */
export interface Trial {
  pins: RepoPin[];
  /** Called once the trial's run is made, and its start logged, before anything of it runs. */
  started?: (run: RunFolder) => void;
  /**
   * The stop signal the benchmark has been sent, if any. Once it has one, no
   * further repository is checked, no git command or gh is started, and the
   * trial is refused before anything is made.
   */
  stopping?: () => NodeJS.Signals | null;
}

/**
 * The stop signal the trial's benchmark has been sent, if any, once the event
 * loop has turned, so that a signal that came while synchronous git ran, and
 * whose handler has not run yet, is seen. `null` for a run that is no trial.
 */
async function stoppedBy(trial: Trial | undefined): Promise<NodeJS.Signals | null> {
  if (trial?.stopping === undefined) return null;
  await new Promise((resolve) => setImmediate(resolve));
  return trial.stopping();
}

/** How a run of a model went: refused, with every problem found, and nothing made, or run, with hive's exit code. */
export type ModelRun = { started: false; problems: string[] } | { started: true; run: RunFolder; code: number };

/**
 * Runs the model's foreman on the ask, as hive run does, or for a trial, as a
 * benchmark's trial runs, from the commits its task pins: starts the run, then
 * carries it on in this process. Everything that could refuse it is checked
 * before anything is made.
 */
export async function runModel(
  factory: ResolvedFactory,
  treePath: string,
  ask: string,
  options: RunOptions,
  trial?: Trial,
): Promise<ModelRun> {
  const started = await startRun(factory, treePath, ask, options, { trial });
  if (!started.started) return started;
  return { started: true, run: started.run, code: await carryRun(started, options, trial) };
}

/** What a trial or a trigger brings to a run's start. */
export interface StartHow {
  trial?: Trial;
  /**
   * For a run an automation's trigger starts: the trigger, which the start
   * logs, and the automation's settings, which the start's model holds in
   * place of the foreman's own, so that whatever carries the run on runs the
   * foreman with them. The start logs no pid, since a hive resume, which logs
   * its own, carries the run on.
   */
  trigger?: { start: StartTrigger; settings: ResolvedAutomation["settings"] };
}

/** A run that has started: made, with its start logged, and what carrying it on needs. */
export interface StartedRun {
  started: true;
  run: RunFolder;
  /** The model its start logged. */
  factory: ResolvedFactory;
  ask: string;
  repositories: RunRepository[];
  /** The blueprint's first stage, or `null` for a run with no blueprint. */
  first: string | null;
}

/**
 * Checks everything that could refuse a run of the model's foreman on the ask,
 * and gives every problem found, with nothing made, or makes the run and logs
 * its start, and gives it, for carryRun, or a hive resume, to carry on.
 */
export async function startRun(
  model: ResolvedFactory,
  treePath: string,
  ask: string,
  options: RunOptions,
  how: StartHow = {},
): Promise<{ started: false; problems: string[] } | StartedRun> {
  const { home, env, output } = options;
  const { trial, trigger } = how;
  const factory = trigger === undefined ? model : withSettings(model, trigger.settings);
  const foreman = factory.workers[factory.foreman]!;

  const problems: string[] = [];
  let first: string | null = null;
  if (factory.blueprint !== null) {
    const checked = checkBlueprint(factory.blueprint, factory.foreman, factory.workers);
    if (checked.ok) first = checked.first;
    else problems.push(...checked.reasons.map((reason) => `${treePath}: ${reason}`));
  }
  if (foreman.harness.type !== DEFAULT_HARNESS) {
    problems.push(
      `the foreman ${foreman.name} runs on the ${foreman.harness.type} harness, and hive runs only ${DEFAULT_HARNESS} so far`,
    );
  }
  // A trial's pins, by the owner/name of their repositories, case folded, since hive keeps one clone for each.
  const pins = new Map<string, RepoPin>();
  for (const pin of trial?.pins ?? []) {
    const key = foldedRepoKey(pin);
    const pinned = pins.get(key);
    if (pinned !== undefined && pinned.commit.toLowerCase() !== pin.commit.toLowerCase()) {
      problems.push(`the task pins ${repoKey(pin)} at more than one commit, ${pinned.commit} and ${pin.commit}`);
    }
    pins.set(key, pinned ?? pin);
  }
  // A run that delivers puts each repository's work up on GitHub.
  const delivery = Object.values(factory.blueprint?.stages ?? {}).find(isDelivery)?.name ?? null;
  const delivered: string[] = [];
  // Each one's branch is named once the run has its id.
  const found: (Omit<RunRepository, "branch"> & { warning: string | null })[] = [];
  // Each owner/name prepared so far, as it is spelled, by its folded key.
  const seen = new Map<string, string>();
  const repos = readRepos(home);
  let stopped: NodeJS.Signals | null = null;
  for (const repo of trialRepositories(factory, [...pins.values()])) {
    // None of the repositories after a stop signal is checked, so that none of their git is started.
    stopped = await stoppedBy(trial);
    if (stopped !== null) break;
    const key = repoKey(repo);
    const before = seen.get(foldedRepoKey(repo));
    if (before === key) {
      problems.push(`${key} is declared on more than one forge, and hive keeps one clone for each owner/name`);
      continue;
    }
    if (before !== undefined) {
      problems.push(
        `${before} and ${key} are both declared, and name one repository, since owners and names are not case-sensitive, and hive keeps one clone for each owner/name`,
      );
      continue;
    }
    seen.set(foldedRepoKey(repo), key);
    // Its worktree goes at work/<owner>/<name>, so a part such as .. would put it elsewhere.
    if (!key.split("/").every((part) => part !== "" && part !== "." && part !== "..")) {
      problems.push(`${key} can't name a folder inside the run's folder`);
      continue;
    }
    const pin = pins.get(foldedRepoKey(repo));
    const pinned = pin === undefined ? "" : `, whose commit ${pin.commit} the task pins`;
    const clone = cloneOf(repos, repo);
    if (clone === undefined) {
      problems.push(`no clone is set for ${key}${pinned}: set one with hive repo set ${key} <path>`);
      continue;
    }
    const check = checkClone(clone);
    if (!check.ok) {
      problems.push(`the clone set for ${key}${pinned}: ${check.message}`);
      continue;
    }
    if (pin !== undefined) {
      const had = await pinnedCommit(check.path, pin.commit, env, undefined, trial?.stopping);
      if (!had.ok) {
        problems.push(`the commit ${pin.commit} of ${key}, which the task pins, can't be had from its clone ${check.path}: ${had.reason}`);
        continue;
      }
      found.push({ owner: repo.owner, name: repo.name, clone: check.path, commit: had.commit, base: null, from: "pin", warning: null });
      continue;
    }
    const commit = headCommit(check.path);
    if (commit === null) {
      problems.push(`the clone set for ${key}, ${check.path}, has no commit`);
      continue;
    }
    if (delivery !== null) {
      const refused = deliveryProblem(repo, key, check.path, delivery);
      if (refused !== null) {
        problems.push(refused);
        continue;
      }
    }
    // The branch starts from origin's default branch, so that a clone on another branch keeps its commits out of the run.
    const start = startPoint(check.path);
    if (delivery !== null) {
      // A run that delivers pushes to origin, and opens its pull request into origin's default branch.
      if (!start.ok) {
        problems.push(
          `the clone set for ${key}, ${check.path}, can't reach its origin, where the delivery stage ${delivery} pushes the run's branch: ${start.reason}`,
        );
        continue;
      }
      delivered.push(key);
    }
    found.push(
      start.ok
        ? { owner: repo.owner, name: repo.name, clone: check.path, commit: start.commit, base: start.base, from: "origin", warning: null }
        : { owner: repo.owner, name: repo.name, clone: check.path, commit, base: null, from: "head", warning: start.reason },
    );
  }
  stopped ??= await stoppedBy(trial);
  // gh must be signed in before anything is made, rather than once the run's work is done.
  if (delivered.length > 0 && stopped === null) {
    const auth = forgeFor("github", env)!.auth();
    if (!auth.ok) {
      problems.push(`the delivery stage ${delivery} puts ${listed(delivered)} up on GitHub with gh, which is not signed in: ${auth.message}`);
    }
  }
  stopped ??= await stoppedBy(trial);
  if (stopped !== null) problems.push(`hive was sent ${stopped}, so it checked nothing after it, and made no run`);
  if (problems.length > 0) return { started: false, problems };

  const run = makeRun(home);
  const branch = runBranch(run.id);
  const repositories: RunRepository[] = found.map(({ warning, ...repo }) => {
    if (warning !== null) {
      const starts = trial === undefined ? `starts its branch ${branch}` : "starts the trial's worktree, detached,";
      output.err(`hive: warning: ${repo.owner}/${repo.name} ${starts} at its clone's HEAD, since ${warning}`);
    }
    // A trial's worktrees are detached, so that it makes no branch.
    return trial === undefined ? { ...repo, branch } : repo;
  });
  appendEvent(run.dir, {
    kind: "start",
    at: at(),
    tree: path.resolve(treePath),
    ask,
    factory,
    repositories,
    ...(trigger === undefined ? { pid: process.pid } : { trigger: trigger.start }),
  });
  trial?.started?.(run);
  return { started: true, run, factory, ask, repositories, first };
}

/**
 * Carries a run startRun started on in this process: makes its worktrees,
 * runs the blueprint's stages, or the foreman's session, and logs how it
 * ends. Gives hive's exit code, as finishRun does, and for a trial that comes
 * to a gate, ends it there, as done.
 */
export async function carryRun(started: StartedRun, options: RunOptions, trial?: Trial): Promise<number> {
  const { home, env, output, hive } = options;
  const { run, factory, ask, repositories, first } = started;

  // Once the start is logged, the run ends with an end, or in a blueprint stops, whatever goes wrong.
  let ending: Ending;
  try {
    const made = makeWorktrees(run, repositories);
    if (made !== null) return failRun(run, output, made);
    if (factory.blueprint !== null && first !== null) {
      ending = await runStages({
        run,
        blueprint: factory.blueprint,
        first,
        ask,
        foreman: factory.foreman,
        spec: (worker) => workerSpec(factory, worker, run, home, hive),
        env,
        output,
      });
    } else {
      ending = await foremanSession(run, factory, ask, options);
    }
  } catch (error) {
    return failRun(run, output, `hive could not run the session: ${(error as Error).message}`);
  }
  if (trial !== undefined && ending.gate !== undefined) return endAtGate(run, ending.gate, output);
  return finishRun(run, ending, output);
}

/**
 * Runs the foreman's session of a run with no blueprint on the ask, in the
 * run's work/, and gives how it ended, once its hand-off is logged or it
 * exits. The run's worktrees are made already.
 */
export async function foremanSession(run: RunFolder, factory: ResolvedFactory, ask: string, options: RunOptions): Promise<Ending> {
  const { home, env, output, hive } = options;
  const spec = workerSpec(factory, factory.foreman, run, home, hive);
  output.err(`hive: run ${run.id}: the foreman ${factory.foreman} is at work in ${spec.cwd}`);
  const session = startSession({ ...spec, message: ask, stages: false, session: null }, env);
  return watchSession(session, () => foldRun(run.id, readEvents(home, run.id))?.handoff ?? null);
}

/**
 * The model with the foreman's settings put in place by an automation's:
 * its harness, runner, network policy, secrets, MCP servers, commands and
 * required repositories, which the loader resolved from the foreman's own.
 */
export function withSettings(factory: ResolvedFactory, settings: ResolvedAutomation["settings"]): ResolvedFactory {
  const workers = Object.entries(factory.workers).map(([name, worker]): [string, ResolvedWorker] =>
    name === factory.foreman ? [name, { ...worker, ...structuredClone(settings) }] : [name, worker],
  );
  // From entries, so that a worker named __proto__ is a worker, not the record's prototype.
  return { ...factory, workers: Object.fromEntries(workers) };
}

/**
 * The repositories a trial prepares: those a run of the model would, and each
 * pinned one besides, as the model declares it, or as the pin names it when
 * the model does not declare it. A pin names a repository whatever the case
 * of its owner and name.
 */
function trialRepositories(factory: ResolvedFactory, pins: RepoPin[]): Repository[] {
  const prepared = preparedRepositories(factory);
  const more = pins
    .filter((pin) => !prepared.some((repo) => foldedRepoKey(repo) === foldedRepoKey(pin)))
    .map(
      (pin): Repository =>
        factory.repositories.find((repo) => foldedRepoKey(repo) === foldedRepoKey(pin)) ?? {
          owner: pin.owner,
          name: pin.name,
          codeForge: pin.codeForge,
          deferred: false,
        },
    );
  return [...prepared, ...more];
}

/**
 * Ends a trial's run at the gate its stage opened: logs the gate, then the
 * run's end, as done, with a reason that names the gate, so that no one is
 * asked to answer it, and says so. Gives hive's exit code for done, 0.
 */
function endAtGate(run: RunFolder, gate: NonNullable<Ending["gate"]>, output: Output): number {
  appendEvent(run.dir, { kind: "gate", at: at(), stage: gate.stage, gate: gate.gate, prompt: gate.prompt, answers: gate.answers });
  const reason = `the trial ends at the gate ${gate.gate} of the stage ${gate.stage}, as a benchmark's trial does, and is judged on its work so far`;
  appendEvent(run.dir, { kind: "end", at: at(), outcome: "done", reason, exitCode: null, signal: null });
  output.err(`hive: run ${run.id} done: ${reason}`);
  return 0;
}

const at = () => new Date().toISOString();

/** A GitHub URL of a repository, over https or ssh, and the owner/name it names. */
const GITHUB_URL = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)(.+?)(?:\.git)?\/?$/i;

/** The owner/name a GitHub URL names, or `null` for a URL that is not GitHub's. */
export function githubRepo(url: string): string | null {
  return GITHUB_URL.exec(url)?.[1] ?? null;
}

/**
 * Why the delivery stage `stage` can't put a repository up, or `null` when it
 * can: it must be on GitHub, and its clone's origin must name it there, as
 * `github.com/<owner>/<name>`, where its branch is pushed and its pull request
 * opened.
 */
function deliveryProblem(repo: Repository, key: string, clone: string, stage: string): string | null {
  if (repo.codeForge !== "github") {
    const on = repo.codeForge === null ? "names no codeForge" : `is on ${repo.codeForge}`;
    return `${key} ${on}, and the delivery stage ${stage} puts a run's work up only on github so far`;
  }
  const url = originUrl(clone);
  if (url === null) return `the clone set for ${key}, ${clone}, has no origin, where the delivery stage ${stage} pushes the run's branch`;
  const named = githubRepo(url);
  if (named === null || named.toLowerCase() !== key.toLowerCase()) {
    return `the clone set for ${key}, ${clone}, has the origin ${url}, which does not name github.com/${key}, where the delivery stage ${stage} opens its pull request`;
  }
  return null;
}

/** The branch a run's worktrees are made on, in each repository it prepares. */
export function runBranch(id: string): string {
  return `hive/${id}`;
}

/** A run, by its id and its folder. */
export interface RunFolder {
  id: string;
  dir: string;
}

/**
 * What every launch of a worker's session in the run shares, the foreman's or
 * a child run's: its prompt and model are the worker's, and its folder is the
 * run's work/.
 */
export function workerSpec(factory: ResolvedFactory, name: string, run: RunFolder, home: string, hive: string[]) {
  const worker = factory.workers[name];
  if (worker === undefined) throw new Error(`the factory has no worker ${name}`);
  return {
    prompt: worker.prompt,
    model: worker.harness.model,
    commands: worker.commands,
    cwd: path.join(run.dir, "work"),
    run: run.id,
    home,
    bin: path.join(run.dir, "bin"),
    hive,
  };
}

/**
 * Makes a worktree of each repository at work/<owner>/<name> in the run's
 * folder, on the run's branch, which starts at the commit the run found, or
 * detached at it for a repository logged with no branch: each of a
 * benchmark's trial, and each of a start an earlier hive logged. Leaves one
 * that is there already as it is. Gives why one could not be made, or `null`.
 */
export function makeWorktrees(run: RunFolder, repositories: RunRepository[]): string | null {
  const workDir = path.join(run.dir, "work");
  mkdirSync(workDir, { recursive: true });
  for (const repo of repositories) {
    const dest = path.join(workDir, repo.owner, repo.name);
    if (existsSync(dest)) continue;
    mkdirSync(path.dirname(dest), { recursive: true });
    const added = addWorktree(repo.clone, repo.commit, dest, repo.branch ?? null);
    if (!added.ok) return added.message;
  }
  return null;
}

/** Logs the run's end as failed, says so, and gives hive's exit code, 1. */
export function failRun(
  run: RunFolder,
  output: Output,
  reason: string,
  exitCode: number | null = null,
  signal: string | null = null,
): number {
  appendEvent(run.dir, { kind: "end", at: at(), outcome: "failed", reason, exitCode, signal });
  output.err(`hive: run ${run.id} failed: ${describeEnd(reason, exitCode, signal)}`);
  return 1;
}

/**
 * Logs how the run ends from how its last session ended, as done or failed
 * as its hand-off says, or failed when it gave none or the run may not go on,
 * as at a stage's cap, or, when the session was
 * stopped by a signal hive passed on in a blueprint, that the run stops,
 * without an end, or, when a gated stage handed off done, that the run waits
 * at its gate, without an end, or, when a delivery stage put the run's work
 * up, that it waits for the checks of its pull requests, which the stage
 * logged, without an end, or, when its pull requests were merged, as done.
 * Says so, and gives hive's exit code: 0 for done,
 * WAITING_EXIT for a run that waits, else 1.
 */
export function finishRun(run: RunFolder, ending: Ending, output: Output): number {
  const { handoff, exit } = ending;
  if (ending.stopped !== undefined) {
    const { signal, stage } = ending.stopped;
    appendEvent(run.dir, { kind: "stopped", at: at(), signal, stage });
    output.err(`hive: run ${run.id} stopped on ${signal} at the stage ${stage}: pick it up with hive resume ${run.id}`);
    return 1;
  }
  if (ending.checks !== undefined) {
    const { stage, pulls } = ending.checks;
    for (const pull of pulls) output.err(`hive: run ${run.id} put ${pull.owner}/${pull.name} up as ${pull.url}`);
    output.err(
      `hive: run ${run.id} waits at the stage ${stage} for the checks of its pull requests: ${listed(pulls.map((pull) => pull.url))}`,
    );
    output.err(`hive: hive watch asks to merge them once their checks pass, and moves the run on when they are merged or closed`);
    return WAITING_EXIT;
  }
  if (ending.done !== undefined) {
    appendEvent(run.dir, { kind: "end", at: at(), outcome: "done", reason: ending.done, exitCode: null, signal: null });
    output.err(`hive: run ${run.id} done: ${ending.done}`);
    return 0;
  }
  if (ending.gate !== undefined) {
    const { stage, gate, prompt, answers } = ending.gate;
    appendEvent(run.dir, { kind: "gate", at: at(), stage, gate, prompt, answers });
    output.err(`hive: run ${run.id} waits at the gate ${gate} of the stage ${stage}: ${prompt}`);
    output.err(
      `hive: answer it with hive answer ${run.id} ${gate} <answer> [<words>], where <answer> is ${listed(answers, "or")}`,
    );
    return WAITING_EXIT;
  }
  if (ending.failure !== undefined) {
    return ending.fromSession === false
      ? failRun(run, output, ending.failure)
      : failRun(run, output, ending.failure, exit.code, exit.signal);
  }
  if (handoff === null) {
    if (exit.error !== null) return failRun(run, output, `the session could not start: ${exit.error}`);
    return failRun(run, output, "the session exited without a hand-off", exit.code, exit.signal);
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
  /** Why the run ends failed whatever the hand-off says, as when the stage its next names has reached its cap. */
  failure?: string;
  /**
   * Whether the failure comes of how the session ended, so that the run's end
   * gives the session's exit. `false` for one hive finds between stages, as a
   * stage's cap; `true` when it is not given.
   */
  fromSession?: boolean;
  /**
   * When a signal hive passed on stopped the session in a blueprint, and no
   * hand-off ended the run, the signal and the stage the run stops in.
   */
  stopped?: { signal: string; stage: string };
  /**
   * When a gated stage handed off done, the gate the run waits at, with what
   * it asks and the answers it takes.
   */
  gate?: { stage: string; gate: string; prompt: string; answers: string[] };
  /**
   * When a delivery stage put the run's work up, the stage and its pull
   * requests, whose checks the run waits for.
   */
  checks?: { stage: string; pulls: Pull[] };
  /** Why the run ends done with no hand-off, as when a delivery stage's pull requests were merged. */
  done?: string;
}

/**
 * Reads the run's hand-off every POLL_MS while the session runs, and stops the
 * session on the first, then waits for it to exit. On a hand-off that `letEnd`
 * holds to, the session is let end its turn and exit by itself, and is stopped
 * only if it has not STOP_GRACE_MS later. A session that exits by itself is
 * checked once more, since it may have handed off just before it exited, as a
 * session does when its last act is the hand-off.
 */
export function watchSession(
  session: Session,
  readHandoff: () => HandoffEvent | null,
  letEnd: (handoff: HandoffEvent) => boolean = () => false,
): Promise<Ending> {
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
      if (letEnd(handoff)) {
        const grace = setTimeout(() => session.stop(), STOP_GRACE_MS);
        session.exited.then((exit) => {
          clearTimeout(grace);
          finish(handoff, exit);
        });
        return;
      }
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
