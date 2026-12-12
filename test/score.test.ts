// hive score: judges what each of a tree's scorers targets in a run that has
// ended, each as a headless session of the fake claude, from material written
// to a temp folder, and prints each score, or why there is none, leaving the
// run's log as it was.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, git, gitClone, runCli, tempDir, tempHome, writeTree } from "./helpers.ts";
import type { Run, TreeFiles } from "./helpers.ts";
import { readTree } from "../src/loader/read.ts";
import { resolve } from "../src/loader/resolve.ts";
import { appendEvent, makeRun, runDir } from "../src/store/log.ts";
import type { RunEvent, RunRepository } from "../src/store/log.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");
const ASK = "Add a footer";

/** A blueprint of plan, build, review, which a reviewer runs as a child run and which may send the change back to build, and polish. */
const FACTORY = `schemaVersion: "0.1"
name: Scored factory
repositories:
  - owner: johngaynor
    name: hive-ai
workerDefaults:
  harness:
    type: claude-code
    model: ""
blueprint:
  worker: foreman
  start:
    to: plan
  stages:
    plan:
      worker: foreman
      prompt: Plan the change.
      to: build
    build:
      worker: foreman
      prompt: Make the change.
      to: review
    review:
      worker: reviewer
      prompt: Review the change.
      to:
        - stage: build
          when: The change falls short.
        - stage: polish
          when: The change needs polish.
        - stage: end
          when: The change passes.
    polish:
      worker: foreman
      prompt: Polish the change.
      to: end
`;

const WORKERS: TreeFiles = {
  "factory.yaml": FACTORY,
  "workers/foreman/worker.md": "---\nworkerRole: foreman\n---\nYou are the foreman.\n",
  "workers/reviewer/worker.md": "---\nworkerRole: review\n---\nYou review a change.\n",
};

/** A scorer's file, of the target `target` as its frontmatter writes it, with the labels good (1) and poor (0), passing at 0.5. */
function scorer(name: string, target: string): string {
  return `---
name: ${name}
${target}
labels:
  - value: good
    score: 1
    description: Done well.
  - value: poor
    score: 0
    description: Done badly.
passingScore: 0.5
---
Judge how well ${name} went.
`;
}

const FOREMAN = "11111111-1111-4111-8111-111111111111";
const REVIEW_1 = "22222222-2222-4222-8222-222222222222";
const REVIEW_2 = "33333333-3333-4333-8333-333333333333";

/** The time `s` seconds after the run started. */
const T = (s: number) => new Date(Date.UTC(2026, 11, 11, 10, 0, s)).toISOString();

/**
 * An ended run of FACTORY: plan, build, review, which sends it back, build
 * again and review again, which passes it. The foreman's one session runs
 * plan and both builds, started and then resumed, and each review is a child
 * run, a session of its own.
 */
const EVENTS: RunEvent[] = [
  { kind: "stage", at: T(1), stage: "plan" },
  { kind: "session", at: T(2), worker: "foreman", session: FOREMAN, mode: "started", pid: null },
  { kind: "handoff", at: T(4), status: "done", stage: "plan", next: "build", outputs: "Add footer.html.", summary: "Planned the footer." },
  { kind: "stage", at: T(5), stage: "build" },
  { kind: "session", at: T(6), worker: "foreman", session: FOREMAN, mode: "resumed", pid: null },
  { kind: "handoff", at: T(8), status: "done", stage: "build", next: "review", outputs: "Added footer.html.", summary: "Built the footer." },
  { kind: "stage", at: T(10), stage: "review" },
  { kind: "session", at: T(11), worker: "reviewer", session: REVIEW_1, mode: "started", pid: null },
  { kind: "handoff", at: T(13), status: "done", stage: "review", next: "build", outputs: "The test misses the text.", summary: "Sent it back." },
  { kind: "stage", at: T(14), stage: "build" },
  { kind: "session", at: T(15), worker: "foreman", session: FOREMAN, mode: "resumed", pid: null },
  { kind: "handoff", at: T(17), status: "done", stage: "build", next: "review", outputs: "Fixed the test.", summary: "Fixed the test." },
  { kind: "stage", at: T(18), stage: "review" },
  { kind: "session", at: T(19), worker: "reviewer", session: REVIEW_2, mode: "started", pid: null },
  { kind: "handoff", at: T(21), status: "done", stage: "review", next: "end", outputs: "Every item met.", summary: "Passed it." },
  { kind: "end", at: T(22), outcome: "done", reason: "the session handed off done", exitCode: null, signal: null },
];

/** A transcript line of Claude Code's: a user's or the assistant's turn, at a time. */
function line(type: "user" | "assistant", at: string, content: unknown): string {
  return JSON.stringify({ type, timestamp: at, message: { role: type, content } });
}

/** What each session said, at the times EVENTS has it at work, with what the foreman says as build's first entry ends after its hand-off. */
const TRANSCRIPTS: Record<string, string[]> = {
  [FOREMAN]: [
    line("user", T(3), "Plan words."),
    line("assistant", T(7), [
      { type: "text", text: "First build words." },
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } },
    ]),
    line("user", T(7), [{ type: "tool_result", tool_use_id: "t1", content: `${"x".repeat(4100)}END OF OUTPUT` }]),
    line("assistant", T(9), "First build turn ends."),
    line("assistant", T(16), "Second build words."),
  ],
  [REVIEW_1]: [line("user", T(12), "First review words.")],
  [REVIEW_2]: [line("user", T(20), "Second review words.")],
};

interface Setup {
  home: string;
  tree: string;
  record: string;
  /** CLAUDE_CONFIG_DIR, whose projects/ holds the sessions' transcripts. */
  claude: string;
  id: string;
  /** The run's worktree of hive-ai, with a change and a new file. */
  worktree: string;
  /** The global git config hive runs with, which would turn a porcelain diff into something that is not a patch. */
  gitConfig: string;
}

/**
 * A tree of FACTORY with the scorers `scorers`, by their slugs, a home with an
 * ended run of it as `events` logs it, a worktree of hive-ai in the run's work/
 * with a change, and each session's transcript in TRANSCRIPTS. With
 * `blueprint` false, the run's start logs a model with no blueprint, as a run
 * of a tree with none does.
 */
function setup(t: TestContext, scorers: Record<string, string>, events: RunEvent[] = EVENTS, blueprint = true): Setup {
  const files: TreeFiles = { ...WORKERS };
  for (const [slug, text] of Object.entries(scorers)) files[`scorers/${slug}/scorer.md`] = text;
  const tree = writeTree(t, files);
  const home = tempHome(t);
  const record = tempDir(t);
  const claude = tempDir(t);
  const resolved = resolve(readTree(tree));
  assert.ok(resolved.ok, JSON.stringify(resolved));
  const run = makeRun(home);
  const clone = gitClone(t);
  const worktree = path.join(run.dir, "work", "johngaynor", "hive-ai");
  const branch = `hive/${run.id}`;
  git(clone.path, "-c", "core.hooksPath=/dev/null", "worktree", "add", "--quiet", "-b", branch, worktree, clone.head);
  writeFileSync(path.join(worktree, "README.md"), "A repository, with a footer.\n");
  writeFileSync(path.join(worktree, "footer.html"), "<footer>Made by hive</footer>\n");
  const repository: RunRepository = {
    owner: "johngaynor",
    name: "hive-ai",
    clone: clone.path,
    commit: clone.head,
    branch,
    base: null,
    from: "head",
  };
  const factory = blueprint ? resolved.factory : { ...resolved.factory, blueprint: null };
  appendEvent(run.dir, { kind: "start", at: T(0), tree, ask: ASK, factory, repositories: [repository] });
  for (const event of events) appendEvent(run.dir, event);
  const projects = path.join(claude, "projects", "-some-folder");
  mkdirSync(projects, { recursive: true });
  for (const [session, lines] of Object.entries(TRANSCRIPTS)) {
    writeFileSync(path.join(projects, `${session}.jsonl`), `${lines.join("\n")}\n`);
  }
  // hive runs with this as its whole git config, not the machine's: an external diff tool, no a/ and b/ prefixes, and color.
  const gitConfig = path.join(tempDir(t), "gitconfig");
  writeFileSync(gitConfig, "[diff]\n\texternal = echo EXTERNAL\n\tnoprefix = true\n\tmnemonicPrefix = true\n[color]\n\tui = always\n");
  return { home, tree, record, claude, id: run.id, worktree, gitConfig };
}

/** A judge's reply that gives `label`, with a reason. */
const reply = (label: string, reason = `It was ${label}.`) => `I read the files.\n\nlabel: ${label}\nreason: ${reason}\n`;

/**
 * Runs hive score on the setup's tree and run, with the fake claude giving
 * `replies` in turn, and keeping each call's folder, with the setup's git
 * config and no system one, and `extra` set on top.
 */
function score(s: Setup, replies: string[], args: string[] = [s.tree, s.id], extra: Record<string, string> = {}): Run {
  const env: Record<string, string> = {
    HIVE_HOME: s.home,
    HIVE_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: s.record,
    FAKE_CLAUDE_KEEP_CWD: "1",
    CLAUDE_CONFIG_DIR: s.claude,
    GIT_CONFIG_GLOBAL: s.gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    ...extra,
  };
  replies.forEach((text, i) => (env[`FAKE_CLAUDE_${i + 1}_REPLY`] = text));
  return runCli(["score", ...args], { env });
}

/** How many times the fake claude was called. */
function calls(s: Setup): number {
  const file = path.join(s.record, "count");
  return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
}

/** The files the judge of call `n` was given in its folder, by their paths in it. */
function material(s: Setup, n: number): Record<string, string> {
  const root = path.join(s.record, `cwd-files.${n}`);
  const entries = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(
    entries.map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(root, file), readFileSync(file, "utf8")];
    }),
  );
}

/** Call `n`'s arguments, as the fake recorded them. */
function argv(s: Setup, n: number): string[] {
  return readFileSync(path.join(s.record, `argv.${n}`), "utf8").split("\0").slice(0, -1);
}

const session = (worker: string, id: string) => `session-${worker}-${id}.md`;

test("hive score judges each session of a worker, each entry of a stage, or the whole run with its child runs and its change, once each, and leaves the run's log and worktree as they were", async (t) => {
  const rows: {
    name: string;
    target: string;
    /** For each call in turn, the files its folder holds, and what its sessions' material must and must not hold. */
    judged: { files: string[]; holds: string[]; lacks: string[] }[];
    /** What each score's line names as what it judged. */
    targets: string[];
  }[] = [
    {
      name: "workers",
      target: "workers: [reviewer]",
      judged: [
        { files: ["run.md", session("reviewer", REVIEW_1)], holds: ["First review words."], lacks: ["Second review words."] },
        { files: ["run.md", session("reviewer", REVIEW_2)], holds: ["Second review words."], lacks: ["First review words."] },
      ],
      targets: [`the session ${REVIEW_1} of the worker reviewer`, `the session ${REVIEW_2} of the worker reviewer`],
    },
    {
      name: "stages",
      target: "stages: [build]",
      judged: [
        {
          files: ["run.md", session("foreman", FOREMAN)],
          holds: ["First build words.", "npm test", "First build turn ends.", "cut"],
          lacks: ["Plan words.", "Second build words.", "END OF OUTPUT"],
        },
        {
          files: ["run.md", session("foreman", FOREMAN)],
          holds: ["Second build words."],
          lacks: ["Plan words.", "First build words.", "First build turn ends."],
        },
      ],
      targets: ["the stage build, entry 1", "the stage build, entry 2"],
    },
    {
      name: "scopeMode: task",
      target: "scopeMode: task",
      judged: [
        {
          files: [
            "patches/johngaynor/hive-ai.patch",
            "run.md",
            session("foreman", FOREMAN),
            session("reviewer", REVIEW_1),
            session("reviewer", REVIEW_2),
          ],
          holds: ["Plan words.", "First build words.", "Second build words.", "First review words.", "Second review words."],
          lacks: [],
        },
      ],
      targets: ["the whole run"],
    },
  ];
  for (const row of rows) {
    await t.test(row.name, (t) => {
      const s = setup(t, { judged: scorer("Judged", row.target) });
      const log = path.join(runDir(s.home, s.id), "log.jsonl");
      const before = readFileSync(log);
      const folder = readdirSync(runDir(s.home, s.id)).sort();
      const status = git(s.worktree, "status", "--porcelain");

      const run = score(s, row.judged.map(() => reply("good")));

      assert.equal(run.code, 0, run.stderr);
      assert.equal(calls(s), row.judged.length);
      row.judged.forEach((judged, i) => {
        const files = material(s, i + 1);
        assert.deepEqual(Object.keys(files).sort(), judged.files);
        const sessions = Object.entries(files)
          .filter(([name]) => name.startsWith("session-"))
          .map(([, text]) => text)
          .join("\n");
        for (const text of judged.holds) assert.ok(sessions.includes(text), `call ${i + 1} holds ${text}`);
        for (const text of judged.lacks) assert.ok(!sessions.includes(text), `call ${i + 1} lacks ${text}`);
        // Every judge reads the run's story: the ask, and each stage's hand-off.
        assert.match(files["run.md"]!, new RegExp(ASK));
        assert.match(files["run.md"]!, /Sent it back\./);
        const args = argv(s, i + 1);
        // The judge may only read its folder: no tool but these, confined to it, no settings file, no MCP server, no record kept.
        for (const arg of ["--tools=Read,Grep,Glob", "--restricted", "--strict-mcp-config", "--no-session-persistence"]) {
          assert.ok(args.includes(arg), `call ${i + 1} is given ${arg}`);
        }
        assert.match(args.find((arg) => arg.startsWith("--append-system-prompt="))!, /Judge how well Judged went\./);
      });
      if (row.name === "scopeMode: task") {
        const patch = material(s, 1)["patches/johngaynor/hive-ai.patch"]!;
        // A plain patch, whatever the git config says.
        assert.match(patch, /^--- a\/README\.md\n\+\+\+ b\/README\.md$/m);
        assert.match(patch, /^\+A repository, with a footer\.$/m);
        assert.match(patch, /^\+\+\+ b\/footer\.html\n@@ .* @@\n\+<footer>Made by hive<\/footer>$/m);
        assert.ok(!patch.includes("EXTERNAL") && !patch.includes("\u001b["), patch);
      }
      row.targets.forEach((target) => assert.match(run.stdout, new RegExp(`Judged, on ${target}, of run ${s.id}: good`)));
      // Scoring changes nothing of the run: its log, its folder, and its worktree's index.
      assert.deepEqual(readFileSync(log), before);
      assert.deepEqual(readdirSync(runDir(s.home, s.id)).sort(), folder);
      assert.equal(git(s.worktree, "status", "--porcelain"), status);
      assert.equal(git(s.worktree, "diff", "--cached", "--name-only"), "");
    });
  }
});

test("hive score shows each score's label, the label's score, whether it reaches passingScore, the reason, and the run and what it judged", (t) => {
  const s = setup(t, {
    "a-plan": scorer("Plan check", "stages: [plan]"),
    "b-foreman": scorer("Foreman check", "workers: [foreman]"),
  });

  const run = score(s, [reply("good", "The plan names each file."), reply("poor", "The tests were never run.")]);

  assert.equal(run.code, 0, run.stderr);
  assert.equal(calls(s), 2);
  const lines = run.stdout.trimEnd().split("\n");
  assert.deepEqual(lines, [
    `Plan check, on the stage plan, entry 1, of run ${s.id}: good, scoring 1, which passes at 0.5. The plan names each file.`,
    `Foreman check, on the session ${FOREMAN} of the worker foreman, of run ${s.id}: poor, scoring 0, which fails, below 0.5. The tests were never run.`,
  ]);
});

test("hive score refuses a run that has not ended, one hive does not know, and a tree it can't score with, says why, and judges nothing", async (t) => {
  const SCORERS = { judged: scorer("Judged", "scopeMode: task") };
  const STARTED = EVENTS.slice(0, 2);
  const HANDED = EVENTS.slice(0, 3);
  const rows: { name: string; events?: RunEvent[]; scorers?: Record<string, string>; run?: string; tree?: TreeFiles; why: RegExp }[] = [
    { name: "a running run", events: STARTED, why: /has not ended: it is still running, or was killed, for hive resume to pick up/ },
    {
      name: "a stopped run",
      events: [...STARTED, { kind: "stopped", at: T(3), signal: "SIGINT", stage: "plan" }],
      why: /has not ended: it stopped at the stage plan, for hive resume to pick up/,
    },
    {
      name: "a run that waits at a gate",
      events: [...HANDED, { kind: "gate", at: T(5), stage: "plan", gate: "approval", prompt: "Approve?", answers: ["approve"] }],
      why: /has not ended: it waits at the gate approval of the stage plan/,
    },
    {
      name: "a run that waits for its checks",
      events: [...HANDED, { kind: "pulls", at: T(5), stage: "plan", pulls: [] }],
      why: /has not ended: it waits for the checks of its pull requests/,
    },
    { name: "an unknown run", run: "20261211T000000Z-0000", why: /no run 20261211T000000Z-0000 in / },
    { name: "a tree with no scorers", scorers: {}, why: /declares no scorers in scorers\// },
    { name: "a tree that is not valid", tree: { "factory.yaml": "name: broken\n" }, why: /is not a valid tree/ },
  ];
  for (const row of rows) {
    await t.test(row.name, (t) => {
      const s = setup(t, row.scorers ?? SCORERS, row.events);
      const tree = row.tree === undefined ? s.tree : writeTree(t, row.tree);

      const run = score(s, [reply("good")], [tree, row.run ?? s.id]);

      assert.equal(run.code, 1, run.stdout);
      assert.match(run.stderr, row.why);
      assert.equal(run.stdout, "");
      assert.equal(calls(s), 0);
    });
  }
});

test("hive score gives no score, with why, for a scorer with nothing to judge, a reply whose label is not one of its own, a session whose transcript is gone, and a judge that gives no answer in time, and the other scores stand", async (t) => {
  const rows: {
    name: string;
    scorers: Record<string, string>;
    replies: string[];
    events?: RunEvent[];
    /** Whether the run's start logs a blueprint; it does unless this is false. */
    blueprint?: boolean;
    env?: Record<string, string>;
    gone?: string;
    why: string;
    scored: string;
    /** What the first judge is told, beside what each is told. */
    told?: string;
  }[] = [
    {
      name: "a stage the run never entered",
      scorers: { "a-polish": scorer("Polish check", "stages: [polish]"), "b-plan": scorer("Plan check", "stages: [plan]") },
      replies: [reply("good")],
      why: "Polish check, on the stage polish, of run ID: no score, since the run never entered the stage polish.",
      scored: "Plan check, on the stage plan, entry 1, of run ID: good",
    },
    {
      name: "a label that is not one of the scorer's",
      scorers: { "a-plan": scorer("Plan check", "stages: [plan]"), "b-foreman": scorer("Foreman check", "workers: [foreman]") },
      replies: [reply("great"), reply("good")],
      why: "Plan check, on the stage plan, entry 1, of run ID: no score, since the judge's label great is not one of the scorer's: good or poor.",
      scored: `Foreman check, on the session ${FOREMAN} of the worker foreman, of run ID: good`,
    },
    {
      name: "a transcript that is gone",
      scorers: { reviews: scorer("Review check", "workers: [reviewer]") },
      replies: [reply("good")],
      gone: REVIEW_1,
      why: `Review check, on the session ${REVIEW_1} of the worker reviewer, of run ID: no score, since the transcript of the session ${REVIEW_1} can no longer be found in CLAUDE/projects.`,
      scored: `Review check, on the session ${REVIEW_2} of the worker reviewer, of run ID: good`,
    },
    {
      name: "a judge that gives no answer in time",
      scorers: { "a-plan": scorer("Plan check", "stages: [plan]"), "b-foreman": scorer("Foreman check", "workers: [foreman]") },
      // The first judge waits, as one stuck on the API does, until hive kills it.
      replies: ["", reply("good")],
      env: { FAKE_CLAUDE_1_WAIT: "1", HIVE_JUDGE_TIMEOUT: "1" },
      why: "Plan check, on the stage plan, entry 1, of run ID: no score, since the judge gave no answer within 1 second, so hive stopped it.",
      scored: `Foreman check, on the session ${FOREMAN} of the worker foreman, of run ID: good`,
    },
    {
      name: "a run with no blueprint, which logs no session",
      scorers: { "a-foreman": scorer("Foreman check", "workers: [foreman]"), "b-run": scorer("Run check", "scopeMode: task") },
      replies: [reply("good")],
      events: [
        { kind: "handoff", at: T(5), status: "done", summary: "Added the footer." },
        { kind: "end", at: T(6), outcome: "done", reason: "the session handed off done", exitCode: null, signal: null },
      ],
      blueprint: false,
      why: "Foreman check, on the worker foreman, of run ID: no score, since the run logs no session, as a run with no blueprint does not, so no session of the worker foreman can be found.",
      scored: "Run check, on the whole run, of run ID: good",
      told: "The run logs no session, as a run with no blueprint does not, so no transcript is here",
    },
    {
      name: "a run of a blueprint that failed before its first stage",
      scorers: { "a-foreman": scorer("Foreman check", "workers: [foreman]"), "b-run": scorer("Run check", "scopeMode: task") },
      replies: [reply("good")],
      events: [{ kind: "end", at: T(1), outcome: "failed", reason: "git worktree add failed", exitCode: null, signal: null }],
      why: "Foreman check, on the worker foreman, of run ID: no score, since no session of the worker foreman is logged in the run.",
      scored: "Run check, on the whole run, of run ID: good",
      told: "The run started no session, so no transcript is here",
    },
  ];
  for (const row of rows) {
    await t.test(row.name, (t) => {
      const s = setup(t, row.scorers, row.events, row.blueprint);
      if (row.gone !== undefined) rmSync(path.join(s.claude, "projects", "-some-folder", `${row.gone}.jsonl`));

      const run = score(s, row.replies, undefined, row.env);

      assert.equal(run.code, 1, run.stderr);
      assert.equal(calls(s), row.replies.length);
      const named = (text: string) => text.replace("ID", s.id).replace("CLAUDE", s.claude);
      assert.ok(run.stdout.includes(named(row.why)), run.stdout);
      assert.ok(run.stdout.includes(named(row.scored)), run.stdout);
      if (row.told !== undefined) assert.ok(argv(s, 1).at(-1)!.includes(row.told), argv(s, 1).at(-1));
    });
  }
});

test("hive score takes HIVE_JUDGE_TIMEOUT as a positive number of seconds, a fraction of a millisecond included, and refuses any other value as a usage error", async (t) => {
  const rows: { value: string; code: number }[] = [
    { value: "5.0005", code: 0 },
    { value: "0", code: 2 },
    { value: "-5", code: 2 },
    { value: "soon", code: 2 },
    { value: "1e13", code: 2 },
  ];
  for (const row of rows) {
    await t.test(row.value, (t) => {
      const s = setup(t, { "a-plan": scorer("Plan check", "stages: [plan]") });

      const run = score(s, [reply("good")], undefined, { HIVE_JUDGE_TIMEOUT: row.value });

      assert.equal(run.code, row.code, run.stdout + run.stderr);
      if (row.code === 2) {
        assert.match(run.stderr, new RegExp(`HIVE_JUDGE_TIMEOUT is "${row.value}", and is a positive number of seconds, at most 31536000`));
        assert.equal(calls(s), 0);
      } else {
        // A fraction of a millisecond, rounded up to a whole one, and a judge that answers well inside it.
        assert.equal(calls(s), 1);
        assert.match(run.stdout, /Plan check, on the stage plan, entry 1, of run .*: good/);
      }
    });
  }
});
