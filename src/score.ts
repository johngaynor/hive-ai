// Scoring a run that has ended, after the fact, with a tree's scorers (SPEC
// §5.7). It reads the run's log and changes nothing of the run: each target a
// scorer names in the run, a worker's session, a stage's entry or the whole
// run, gets its material written to a temp folder of its own, which a judge,
// a headless Claude Code session that may only read, judges by the scorer's
// rubric, and the folder is removed afterwards. Code checks the label the
// judge gives against the scorer's labels, and the score is the label's.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatEvent } from "./commands/log.ts";
import { listed } from "./handoff.ts";
import { judge } from "./harness/judge.ts";
import type { Verdict } from "./harness/judge.ts";
import { claudeConfigDir, findTranscript, projectsDir, renderTranscript } from "./harness/transcript.ts";
import type { TimeWindow } from "./harness/transcript.ts";
import type { ResolvedScorer, ScorerLabel } from "./model.ts";
import { noninteractive } from "./runner/worktree.ts";
import type { RunEvent, RunRepository, SessionEvent, StartEvent } from "./store/log.ts";

/** A worker's session, as the run's log names it. */
export interface SessionRef {
  worker: string;
  session: string;
}

/** What one judgment judges. */
export type Target =
  /** Each session of a worker a scorer's `workers` names. */
  | { kind: "session"; worker: string; session: string }
  /** Each entry of a stage a scorer's `stages` names: the sessions at work in it, each only within the entry's time. */
  | { kind: "entry"; stage: string; entry: number; sessions: SessionRef[]; window: TimeWindow }
  /** The whole run, child runs included, for `scopeMode: task`. */
  | { kind: "run"; sessions: SessionRef[] };

/** A target to judge, or what a scorer names that has nothing in the run to judge, with why. */
export type Targeted = { ok: true; target: Target } | { ok: false; about: string; why: string };

/**
 * Whether the run has no blueprint, as the model its start logged says. A run
 * of a blueprint logs each session it starts, with its id; a run with no
 * blueprint starts its foreman's session with no id of hive's, and logs none,
 * so its transcript can't be found.
 */
function withoutBlueprint(events: RunEvent[]): boolean {
  return events.find((event): event is StartEvent => event.kind === "start")?.factory.blueprint === null;
}

/** Each distinct session in the events, in the order it was first logged. */
function sessionsOf(events: RunEvent[]): SessionRef[] {
  const seen = new Set<string>();
  const sessions: SessionRef[] = [];
  for (const event of events) {
    if (event.kind !== "session" || seen.has(event.session)) continue;
    seen.add(event.session);
    sessions.push({ worker: event.worker, session: event.session });
  }
  return sessions;
}

/**
 * A scorer's targets in a run, from its log, in the order the scorer names
 * them and then the order the run logged them.
 *
 * - A worker's targets are each of its sessions: the foreman has one, resumed
 *   from stage to stage, and a child run's worker has one for each entry.
 * - A stage's targets are each of its entries. An entry runs from the stage's
 *   `stage` event to the next one, or the end of the log, so that it holds
 *   what its session said after its hand-off too, as it ended its turn. Its
 *   sessions are those logged in it; each is judged only within that time.
 * - `scopeMode: task` is the whole run, every session in it. A run with no
 *   blueprint logs no session, and one that failed before its first stage
 *   started none, so either is judged from run.md and its changes.
 */
export function targets(scorer: ResolvedScorer, events: RunEvent[]): Targeted[] {
  const target = scorer.target;
  if ("workers" in target) {
    return target.workers.flatMap((worker): Targeted[] => {
      const sessions = sessionsOf(events.filter((event): event is SessionEvent => event.kind === "session" && event.worker === worker));
      if (sessions.length === 0) {
        const why = withoutBlueprint(events)
          ? `the run logs no session, as a run with no blueprint does not, so no session of the worker ${worker} can be found`
          : `no session of the worker ${worker} is logged in the run`;
        return [{ ok: false, about: `the worker ${worker}`, why }];
      }
      return sessions.map((ref) => ({ ok: true, target: { kind: "session", ...ref } }));
    });
  }
  if ("stages" in target) {
    const entered = events.flatMap((event, i) => (event.kind === "stage" ? [i] : []));
    return target.stages.flatMap((stage): Targeted[] => {
      const entries = entered.filter((i) => (events[i] as { stage: string }).stage === stage);
      if (entries.length === 0) return [{ ok: false, about: `the stage ${stage}`, why: `the run never entered the stage ${stage}` }];
      return entries.map((i, n): Targeted => {
        const next = entered.find((j) => j > i);
        const span = events.slice(i + 1, next);
        const sessions = sessionsOf(span);
        const about = `the stage ${stage}, entry ${n + 1}`;
        if (sessions.length === 0) return { ok: false, about, why: `no session is logged in ${about}, as at a stage hive runs itself` };
        const window = { from: events[i]!.at, to: next === undefined ? null : events[next]!.at };
        return { ok: true, target: { kind: "entry", stage, entry: n + 1, sessions, window } };
      });
    });
  }
  return [{ ok: true, target: { kind: "run", sessions: sessionsOf(events) } }];
}

/** What a target is, as a score's line names it. */
export function describeTarget(target: Target): string {
  switch (target.kind) {
    case "session":
      return `the session ${target.session} of the worker ${target.worker}`;
    case "entry":
      return `the stage ${target.stage}, entry ${target.entry}`;
    case "run":
      return "the whole run";
  }
}

/** Where a run is: its id, its folder and its log. */
export interface RunSource {
  id: string;
  /** The run's folder, whose work/ holds its worktrees. */
  dir: string;
  events: RunEvent[];
}

/** A target's material, each file with what it holds, or why it can't be written. */
export type Material = { ok: true; files: { file: string; about: string }[] } | { ok: false; why: string };

/** The run, event by event, as hive log prints it, with its ask in full. */
function runText(run: RunSource): string {
  const start = run.events.find((event): event is StartEvent => event.kind === "start");
  return [
    `# Run ${run.id}`,
    "",
    "The ask:",
    "",
    ...(start?.ask ?? "").split("\n").map((line) => `> ${line}`),
    "",
    "What the run did, event by event, as hive log prints it: each stage it entered, each session, each hand-off with",
    "its outputs, the gates, the answers and its end.",
    "",
    "```",
    ...run.events.map(formatEvent),
    "```",
    "",
  ].join("\n");
}

function sessionFile(ref: SessionRef): string {
  return `session-${ref.worker}-${ref.session}.md`;
}

/** Writes the transcript of each session into `folder`, within `window` when one is given, or says which one is gone. */
function writeSessions(sessions: SessionRef[], window: TimeWindow | null, folder: string, configDir: string): Material {
  const files: { file: string; about: string }[] = [];
  for (const ref of sessions) {
    const found = findTranscript(ref.session, configDir);
    if (found === null) {
      return { ok: false, why: `the transcript of the session ${ref.session} can no longer be found in ${projectsDir(configDir)}` };
    }
    const part = window === null ? "" : `, only from ${window.from}${window.to === null ? " to its end" : ` until ${window.to}`}`;
    const head = `# The session ${ref.session} of the worker ${ref.worker}${part}\n\n`;
    writeFileSync(path.join(folder, sessionFile(ref)), head + renderTranscript(found, window));
    files.push({ file: sessionFile(ref), about: `the transcript of the session ${ref.session} of the worker ${ref.worker}${part}` });
  }
  return { ok: true, files };
}

/** How long each git command that takes a worktree's change has, which a local one never comes near. */
export const GIT_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * The change a run made in a worktree, from the commit its start logged,
 * with its new files that git does not ignore. It is taken through an index
 * of its own, GIT_INDEX_FILE in a temp folder, so that the worktree's own
 * index is left as it is. git is kept from asking anything, as the runner
 * keeps it, and is stopped after GIT_TIMEOUT_MS, should a partial clone reach
 * its remote for a file it lacks. The diff is a plain patch whatever the
 * machine's git config says: no external diff tool, textconv filter or
 * color, and the a/ and b/ prefixes.
 */
export function worktreePatch(worktree: string, commit: string): string {
  const scratch = mkdtempSync(path.join(tmpdir(), "hive-index-"));
  try {
    const env = { ...noninteractive(worktree, process.env), GIT_INDEX_FILE: path.join(scratch, "index") };
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", worktree, ...args], {
        env,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
    git("read-tree", commit);
    git("add", "-A");
    return git(
      "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
      "--src-prefix=a/", "--dst-prefix=b/", commit, "--",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Writes the patch of each of the run's worktrees into `folder`'s patches/, as patches/<owner>/<name>.patch. */
function writePatches(run: RunSource, folder: string): { file: string; about: string }[] {
  const start = run.events.find((event): event is StartEvent => event.kind === "start");
  return (start?.repositories ?? []).map((repo: RunRepository) => {
    const file = path.join("patches", repo.owner, `${repo.name}.patch`);
    const worktree = path.join(run.dir, "work", repo.owner, repo.name);
    let text: string;
    if (!existsSync(worktree)) {
      text = `(The run's worktree of ${repo.owner}/${repo.name}, ${worktree}, is gone, so its change can't be shown.)\n`;
    } else {
      try {
        text = worktreePatch(worktree, repo.commit);
        if (text === "") text = `(The run changed nothing in ${repo.owner}/${repo.name}.)\n`;
      } catch (error) {
        text = `(The change in ${repo.owner}/${repo.name} could not be taken: ${(error as Error).message.trim()})\n`;
      }
    }
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), text);
    return { file, about: `the change the run made in ${repo.owner}/${repo.name}, from the commit ${repo.commit} it started at` };
  });
}

const RUN_FILE = { file: "run.md", about: "what the run did, event by event, with its ask" };

/**
 * Writes the whole run's material into `folder`: run.md, every session's
 * transcript, child runs' included, and the change each worktree holds.
 */
export function runMaterial(run: RunSource, folder: string, configDir: string): Material {
  writeFileSync(path.join(folder, RUN_FILE.file), runText(run));
  const sessions = writeSessions(sessionsOf(run.events), null, folder, configDir);
  if (!sessions.ok) return sessions;
  return { ok: true, files: [RUN_FILE, ...sessions.files, ...writePatches(run, folder)] };
}

/** Writes a target's material into `folder`: run.md, and its sessions' transcripts, or for the whole run, runMaterial's. */
export function material(target: Target, run: RunSource, folder: string, configDir: string): Material {
  if (target.kind === "run") return runMaterial(run, folder, configDir);
  writeFileSync(path.join(folder, RUN_FILE.file), runText(run));
  const sessions =
    target.kind === "session"
      ? writeSessions([target], null, folder, configDir)
      : writeSessions(target.sessions, target.window, folder, configDir);
  if (!sessions.ok) return sessions;
  return { ok: true, files: [RUN_FILE, ...sessions.files] };
}

/** What the judge is told beside Claude Code's own system prompt: the rubric, the labels, and how to answer. */
export function judgePrompt(scorer: ResolvedScorer): string {
  const labels = scorer.labels.map(
    (label) => `- \`${label.value}\` (${label.score})${label.description === null ? "" : `: ${label.description}`}`,
  );
  return [
    "You are a scorer of a hive run. A run of a software factory has ended, and you judge one part of it, after the fact, by",
    "the rubric below, from the files in the folder you start in. Read them with Read, Grep and Glob, and change nothing.",
    "",
    `# The rubric of ${scorer.name}`,
    "",
    scorer.rubric.trim(),
    "",
    "# The labels",
    "",
    `Give exactly one of these labels. Each has its score, from 0 to 1, and a score of ${scorer.passingScore} or more passes.`,
    "",
    ...labels,
    "",
    "# How to answer",
    "",
    "End your reply with these two lines, and write nothing after them:",
    "",
    `label: <${listed(scorer.labels.map((label) => label.value), "or")}, written as it is above>`,
    "reason: <why, in one to three sentences, naming what in the files shows it>",
  ].join("\n");
}

/** What the judge is asked: which target, of which run, and what each file in its folder holds. */
function judgeMessage(scorer: ResolvedScorer, target: Target, run: RunSource, files: { file: string; about: string }[]): string {
  const why = withoutBlueprint(run.events) ? "logs no session, as a run with no blueprint does not" : "started no session";
  const unlogged =
    target.kind === "run" && target.sessions.length === 0
      ? ["", `The run ${why}, so no transcript is here: judge it from what run.md and the patches show.`]
      : [];
  return [
    `Judge ${describeTarget(target)} of the run ${run.id}, by the rubric of ${scorer.name}. The folder you are in holds:`,
    "",
    ...files.map((file) => `- ${file.file}: ${file.about}.`),
    ...unlogged,
  ].join("\n");
}

/** A scorer's score of one target, or why it gives none. */
export interface ScoreLine {
  scorer: ResolvedScorer;
  /** What it judged, or would have judged. */
  about: string;
  result: { ok: true; label: ScorerLabel; passes: boolean; reason: string } | { ok: false; why: string };
}

export interface ScoreRunOptions {
  run: RunSource;
  scorers: ResolvedScorer[];
  env: NodeJS.ProcessEnv;
  /** How long each judge has to answer, in seconds. */
  judgeSeconds: number;
  /** Called with each line as soon as it is known, in order. */
  each?: (line: ScoreLine) => void;
}

/**
 * Scores each target of each scorer in the run, once, in the order of the
 * scorers and then of their targets. A target with nothing to judge, whose
 * transcript is gone, whose material can't be written, or whose judge fails,
 * gives no label or one that is not the scorer's, gets a line that says why,
 * and the others are still scored.
 */
export function scoreRun(options: ScoreRunOptions): ScoreLine[] {
  const { run, env } = options;
  const configDir = claudeConfigDir(env);
  const lines: ScoreLine[] = [];
  const add = (line: ScoreLine) => {
    lines.push(line);
    options.each?.(line);
  };
  for (const scorer of options.scorers) {
    for (const targeted of targets(scorer, run.events)) {
      if (!targeted.ok) {
        add({ scorer, about: targeted.about, result: { ok: false, why: targeted.why } });
        continue;
      }
      const target = targeted.target;
      const about = describeTarget(target);
      add({ scorer, about, result: checked(scorer, judgeTarget(scorer, target, run, configDir, env, options.judgeSeconds)) });
    }
  }
  return lines;
}

/**
 * Writes the target's material to a temp folder of its own, judges it there,
 * and removes the folder. A file call that fails, as on a transcript that
 * can't be read, gives no verdict, with why, rather than ending the scoring.
 */
function judgeTarget(
  scorer: ResolvedScorer,
  target: Target,
  run: RunSource,
  configDir: string,
  env: NodeJS.ProcessEnv,
  seconds: number,
): Verdict {
  let folder: string | null = null;
  try {
    folder = mkdtempSync(path.join(tmpdir(), "hive-score-"));
    const written = material(target, run, folder, configDir);
    if (!written.ok) return { ok: false, why: written.why };
    const message = judgeMessage(scorer, target, run, written.files);
    return judge({ cwd: folder, prompt: judgePrompt(scorer), message, model: scorer.model }, env, seconds);
  } catch (error) {
    return { ok: false, why: `hive could not write its material to judge: ${(error as Error).message}` };
  } finally {
    if (folder !== null) rmSync(folder, { recursive: true, force: true });
  }
}

/** The verdict as a score: its label, when it is one of the scorer's, with whether its score passes. */
function checked(scorer: ResolvedScorer, verdict: Verdict): ScoreLine["result"] {
  if (!verdict.ok) return verdict;
  const label = scorer.labels.find((label) => label.value === verdict.label);
  if (label === undefined) {
    const values = scorer.labels.map((label) => label.value);
    return { ok: false, why: `the judge's label ${verdict.label} is not one of the scorer's: ${listed(values, "or")}` };
  }
  return { ok: true, label, passes: label.score >= scorer.passingScore, reason: verdict.reason };
}
