// hive benchmark: runs each task of a suite under each configuration as a
// trial, a run of its own from the commits the task pins, with the fake claude
// as each session and each judge, and keeps each verdict in the result's log.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, deliveryEnv, git, gitClone, githubClone, runCli, startCli, tempDir, tempHome, waitFor, writeTree } from "./helpers.ts";
import { pinnedCommit } from "../src/runner/worktree.ts";
import type { GithubClone, Run, TreeFiles } from "./helpers.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");

/** A delivery stage, as hive runs one, which a trial never reaches. */
const DELIVER = `    deliver:
      worker: foreman
      prompt: Put the change up.
      x-hive:
        deliver: pull-request
      gates:
        merge:
          prompt: Merge the pull requests?
          outputs: merged or closed
          x-hive:
            answers: [merged, closed]
      to:
        - stage: build
          when: A check failed, or it conflicts.
          x-hive: { forge: [check-failed, conflict] }
        - stage: end
          when: Merged.
          x-hive: { answer: { merge: merged } }
        - stage: end
          when: Closed.
          x-hive: { answer: { merge: closed } }
`;

/** A factory of hive-ai, with a blueprint of plan, build and deliver, and scorerDefaults' model. */
const FACTORY = `schemaVersion: "0.1"
name: Benchmarked factory
codeForges: [github]
repositories:
  - owner: johngaynor
    name: hive-ai
workerDefaults:
  model: base-model
scorerDefaults:
  model: defaults-judge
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
      to: deliver
${DELIVER}`;

/**
 * A factory shaped as ocnus's flow: plan, whose gate opens when its hand-off
 * names it, build, review, which a reviewer runs as a child run and which
 * goes to a delivery stage, and deliver.
 */
const SDLC_FACTORY = `schemaVersion: "0.1"
name: SDLC-shaped factory
codeForges: [github]
repositories:
  - owner: johngaynor
    name: hive-ai
workerDefaults:
  model: base-model
blueprint:
  worker: foreman
  start:
    to: plan
  stages:
    plan:
      worker: foreman
      prompt: Plan the change.
      gates:
        approval:
          when: The plan is risky.
          prompt: Approve the plan?
          outputs: approve or changes
          x-hive:
            answers: [approve, changes]
      to:
        - stage: plan
          when: The human asks for changes.
          x-hive: { answer: { approval: changes } }
        - stage: build
          when: The plan is approved.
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
        - stage: deliver
          when: The change passes.
${DELIVER}`;

const WORKERS: TreeFiles = {
  "workers/foreman/worker.md": "---\nworkerRole: foreman\n---\nYou are the foreman.\n",
  "workers/reviewer/worker.md": "---\ndescription: Reviews a change.\n---\nYou review changes.\n",
};

const PROMPT = "Add a footer to README.md.";
const CRITERIA = "README.md ends with a footer that names hive.";

/** A task that pins each of `pins`, as `<owner>/<name>@<commit>` on github. */
function task(pins: string[], prompt = PROMPT): string {
  const refs = pins.map((pin) => `  - github:${pin}\n`).join("");
  return `title: A footer\nprompt: ${prompt}\nsuccessCriteria: ${CRITERIA}\n${pins.length === 0 ? "" : `startingRepoRefs:\n${refs}`}`;
}

/** A suite named Footer, with the target line given, more lines from a row, and the tasks given. */
function suite(target: string, more: string, tasks: string[]): string {
  return `name: Footer\n${target}\n${more}tasks: [${tasks.join(", ")}]\n`;
}

/** Two configurations, each with its own model for the foreman. */
const CONFIGURATIONS = `configurations:
  - name: small
    workers:
      - worker: foreman
        model: small-model
  - name: large
    workers:
      - worker: foreman
        model: large-model
`;

interface Setup {
  home: string;
  tree: string;
  /** The folder the fake claude records into. */
  record: string;
  /** The folder the fake gh records into. */
  gh: string;
  clone: GithubClone;
  /** The first commit of hive-ai, which the tasks pin, once origin's main has moved on from it. */
  first: string;
  env: Record<string, string | undefined>;
}

/**
 * A home with a clone of hive-ai set, whose origin's main has a second commit
 * past the first, the tree of `files`, and the fake claude and gh, with each
 * session's transcript kept in CLAUDE_CONFIG_DIR.
 */
function setup(t: TestContext, files: TreeFiles): Setup {
  const home = tempHome(t);
  const record = tempDir(t);
  const gh = tempDir(t);
  const claude = tempDir(t);
  const clone = githubClone(t, "hive-ai");
  const first = clone.head;
  writeFileSync(path.join(clone.path, "second.md"), "A second commit.\n");
  git(clone.path, "add", "second.md");
  git(clone.path, "-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "second commit");
  git(clone.path, "push", "-q", "origin", "main");
  // None of the CLAUDE variables of the shell the tests run in, so that only the test's own reach the fake.
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("CLAUDE"));
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(inherited.map((name) => [name, undefined])),
    ...deliveryEnv(gh),
    HIVE_HOME: home,
    HIVE_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: record,
    FAKE_CLAUDE_AFTER_HANDOFF: "exit",
    FAKE_CLAUDE_KEEP_CWD: "1",
    CLAUDE_CONFIG_DIR: claude,
    FAKE_CLAUDE_TRANSCRIPTS: path.join(claude, "projects", "-fake"),
  };
  const set = runCli(["repo", "set", "johngaynor/hive-ai", clone.path], { env });
  assert.equal(set.code, 0, set.stderr);
  const tree = writeTree(t, { ...WORKERS, ...files });
  return { home, tree, record, gh, clone, first, env };
}

/** Writes the task `slug` of the suite footer, once the setup knows the commits it pins. */
function writeTask(s: Setup, slug: string, text: string): void {
  mkdirSync(path.join(s.tree, "benchmarks", "footer", "tasks"), { recursive: true });
  writeFileSync(path.join(s.tree, "benchmarks", "footer", "tasks", `${slug}.yaml`), text);
}

/** A judge's reply that gives `label`, with a reason. */
const reply = (label: string) => `I read the files.\n\nlabel: ${label}\nreason: The README was ${label === "pass" ? "" : "not "}given its footer.\n`;

/**
 * Runs hive benchmark on the setup's tree and the suite `name`, with the fake
 * claude taking, in turn, for each trial, its sessions' hand-offs, each
 * changing README.md, then the judge's reply.
 */
function benchmark(s: Setup, trials: { blocks: string[]; judge: string }[], name = "footer"): Run {
  const env: Record<string, string | undefined> = { ...s.env };
  let call = 0;
  for (const trial of trials) {
    for (const block of trial.blocks) {
      call += 1;
      env[`FAKE_CLAUDE_${call}_BLOCK`] = block;
      env[`FAKE_CLAUDE_${call}_WRITE`] = "johngaynor/hive-ai/README.md";
    }
    call += 1;
    env[`FAKE_CLAUDE_${call}_REPLY`] = trial.judge;
  }
  return runCli(["benchmark", s.tree, name], { env });
}

/** Call `n`'s arguments, as the fake claude recorded them. */
function argv(s: Setup, n: number): string[] {
  return readFileSync(path.join(s.record, `argv.${n}`), "utf8").split("\0").slice(0, -1);
}

/** How many times the fake claude was called. */
function calls(s: Setup): number {
  const file = path.join(s.record, "count");
  return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
}

/** The runs in the home, in order. */
function runs(s: Setup): string[] {
  const dir = path.join(s.home, "runs");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** A log's events, as the JSON it holds. */
function events(file: string): Record<string, unknown>[] {
  return readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
}

/** The home's one benchmark's events. */
function result(s: Setup): Record<string, unknown>[] {
  const dir = path.join(s.home, "benchmarks");
  const ids = readdirSync(dir);
  assert.equal(ids.length, 1);
  return events(path.join(dir, ids[0]!, "log.jsonl"));
}

/**
 * The runs of the home's one benchmark's trials, in the order they ran, as its
 * log names them, after checking that they are every run in the home: the
 * ids of runs started in the same second sort by their random part.
 */
function trialRuns(s: Setup): string[] {
  const ids = result(s).filter((event) => event.kind === "trial").map((event) => event.run as string);
  assert.deepEqual([...ids].sort(), runs(s));
  return ids;
}

/** A run's events. */
function runEvents(s: Setup, id: string): Record<string, unknown>[] {
  return events(path.join(s.home, "runs", id, "log.jsonl"));
}

/** Every ref of a git repository, with the commit each is at. */
function refs(dir: string): string {
  return git(dir, "for-each-ref", "--format=%(refname) %(objectname)");
}

/** The model a run's start logged. */
function startModel(s: Setup, id: string): { foreman: string; blueprint: { stages: Record<string, unknown> } | null } {
  return runEvents(s, id)[0]!.factory as { foreman: string; blueprint: { stages: Record<string, unknown> } | null };
}

const BUILT_END = "stage: build\nstatus: done\nnext: end\nsummary: Built the footer.";

const targets: {
  name: string;
  target: string;
  /** The hand-offs of one trial's sessions. */
  blocks: string[];
  /** The foreman's session's call within a trial, from 1. */
  session: number;
  /** The run's lead, and its blueprint's stages, or `null` for none. */
  foreman: string;
  stages: string[] | null;
}[] = [
  {
    name: "a worker, run alone on the task's prompt",
    target: "worker: foreman",
    blocks: ["status: done\nsummary: Added the footer."],
    session: 1,
    foreman: "foreman",
    stages: null,
  },
  { name: "a stage, alone", target: "stage: build", blocks: [BUILT_END], session: 1, foreman: "foreman", stages: ["build"] },
  {
    name: "the whole blueprint, with its edge into the delivery stage going to end",
    target: "scopeMode: task",
    blocks: ["stage: plan\nstatus: done\nnext: build\nsummary: Planned the footer.", BUILT_END],
    session: 1,
    foreman: "foreman",
    stages: ["plan", "build"],
  },
];

for (const row of targets) {
  test(`hive benchmark runs each task under each configuration as a run of its own, from its pinned commit: ${row.name}`, (t) => {
    const s = setup(t, {
      "factory.yaml": FACTORY,
      "benchmarks/footer/suite.yaml": suite(row.target, `correctnessScorer:\n  model: judge-model\n${CONFIGURATIONS}`, ["footer"]),
    });
    writeTask(s, "footer", task([`johngaynor/hive-ai@${s.first}`]));
    const originBefore = refs(s.clone.origin);
    const cloneBranches = git(s.clone.path, "branch", "--list");

    const run = benchmark(s, [
      { blocks: row.blocks, judge: reply("pass") },
      { blocks: row.blocks, judge: reply("fail") },
    ]);
    assert.equal(run.code, 0, run.stderr);

    const ids = trialRuns(s);
    assert.equal(ids.length, 2, "one run for each task under each configuration");
    const per = row.blocks.length + 1;
    for (const [i, id] of ids.entries()) {
      const worktree = path.join(s.home, "runs", id, "work", "johngaynor", "hive-ai");
      assert.equal(git(worktree, "rev-parse", "HEAD"), s.first, "the worktree is at the pin, not origin's main");
      assert.notEqual(spawnSync("git", ["-C", worktree, "symbolic-ref", "-q", "HEAD"]).status, 0, "the worktree is detached");
      const start = runEvents(s, id)[0]!;
      assert.equal(start.ask, PROMPT);
      assert.deepEqual(start.repositories, [
        { owner: "johngaynor", name: "hive-ai", clone: realpathSync(s.clone.path), commit: s.first, base: null, from: "pin" },
      ]);
      const log = runCli(["log", id], { env: s.env });
      assert.match(log.stdout.split("\n")[0]!, new RegExp(`in johngaynor/hive-ai detached at its pinned commit ${s.first.slice(0, 7)}$`));
      const model = startModel(s, id);
      assert.equal(model.foreman, row.foreman);
      assert.deepEqual(model.blueprint === null ? null : Object.keys(model.blueprint.stages), row.stages);
      const session = argv(s, i * per + row.session);
      assert.ok(session.includes(`--model=${i === 0 ? "small" : "large"}-model`), session.join(" "));
      assert.ok(argv(s, (i + 1) * per).includes("--model=judge-model"));
    }
    assert.equal(calls(s), 2 * per);
    assert.equal(refs(s.clone.origin), originBefore, "nothing was pushed");
    assert.equal(git(s.clone.path, "branch", "--list"), cloneBranches, "no branch was made");
    assert.equal(existsSync(path.join(s.gh, "count")), false, "gh was never called");

    const logged = result(s);
    assert.deepEqual(
      logged.filter((event) => event.kind === "verdict").map((event) => [event.configuration, event.run, event.verdict]),
      [["small", ids[0], "pass"], ["large", ids[1], "fail"]],
    );
    assert.deepEqual(run.stdout.split("\n").slice(0, 2), [
      `the task footer under small: pass, in run ${ids[0]}. The README was given its footer.`,
      `the task footer under large: fail, in run ${ids[1]}. The README was not given its footer.`,
    ]);
    assert.match(run.stdout, /: 1 of 2 trials passed \(50%\)\.\n$/);
  });
}

/** A gate, check, on review, which a row of endings gives the factory. */
const REVIEW_GATE = `      gates:
        check:
          prompt: Is the review right?
          outputs: agree or disagree
          x-hive:
            answers: [agree, disagree]
`;

/**
 * A gate, ship, on review, whose answer approve takes an edge into the
 * delivery stage, which a trial sends to end, as a row of endings gives the
 * factory.
 */
const SHIP_GATE = `      gates:
        ship:
          prompt: Ship it?
          outputs: approve or hold
          x-hive:
            answers: [approve, hold]
      to:
        - stage: deliver
          when: It is approved to ship.
          x-hive: { answer: { ship: approve } }
`;

/** What the run's log holds of the answer the suite footer gives plan's approval. */
const APPROVED = { stage: "plan", gate: "approval", answer: "approve", words: "given by the benchmark suite footer", by: "suite" };

/** Plan's hand-off that opens its gate, approval. */
const PLANNED_RISKY = "stage: plan\nstatus: done\nnext: build\ngates: approval\nsummary: Planned a risky change.";

/** The reason of the end of a trial that ends at plan's approval. */
const ENDS_AT_APPROVAL = "the trial ends at the gate approval of the stage plan, as a benchmark's trial does, and is judged on its work so far";

const endings: {
  name: string;
  /** The factory, when it is not SDLC_FACTORY. */
  factory?: string;
  /** The suite's lines between its target and its tasks. */
  more?: string;
  blocks: string[];
  /** The run's end's reason. */
  end: string;
  /** The stages the run entered. */
  entered: string[];
  /** What the run's log holds of each answer, but its time. */
  answers?: Record<string, unknown>[];
  /** A session the trial ran, by its call, and what its message tells it of the suite's answers. */
  told?: { call: number; says: string };
  /** The call whose session interrupts hive before it hands off, as a human's Ctrl-C would, which stops the benchmark. */
  interrupt?: number;
}[] = [
  {
    name: "a trial that comes to plan's gate ends there, as done",
    blocks: [PLANNED_RISKY],
    end: ENDS_AT_APPROVAL,
    entered: ["plan"],
  },
  {
    name: "a trial whose suite answers plan's approval approve goes on through build and review, and ends before the delivery stage",
    more: "x-hive: { answers: { plan: { approval: approve } } }\n",
    blocks: [PLANNED_RISKY, "stage: build\nstatus: done\nnext: review\nsummary: Built it.", "stage: review\nstatus: done\nnext: end\nsummary: It passes."],
    end: "the session handed off done",
    entered: ["plan", "build", "review"],
    answers: [APPROVED],
    told: {
      call: 2,
      says: "The gate approval of the stage plan was answered approve, given by the benchmark suite footer, which took the run to this stage.",
    },
  },
  {
    name: "a trial whose suite answers review's gate with an answer whose edge goes into the delivery stage ends there, as done",
    factory: SDLC_FACTORY.replace("      prompt: Review the change.\n      to:\n", `      prompt: Review the change.\n${SHIP_GATE}`),
    more: "x-hive: { answers: { plan: { approval: approve }, review: { ship: approve } } }\n",
    blocks: [PLANNED_RISKY, "stage: build\nstatus: done\nnext: review\nsummary: Built it.", "stage: review\nstatus: done\nnext: end\nsummary: It passes."],
    end: "the trial ends at the gate ship of the stage review, where its benchmark suite answered approve, whose edge goes to end, and is judged on its work so far",
    entered: ["plan", "build", "review"],
    answers: [APPROVED, { ...APPROVED, stage: "review", gate: "ship" }],
  },
  {
    name: "a trial interrupted in review's session takes no answer of its suite's, and ends at review's gate",
    factory: SDLC_FACTORY.replace(
      "      prompt: Review the change.\n      to:\n",
      `      prompt: Review the change.\n${SHIP_GATE}        - stage: build\n          when: It is held.\n          x-hive: { answer: { ship: hold } }\n`,
    ),
    more: "x-hive: { answers: { review: { ship: hold } } }\n",
    blocks: ["stage: plan\nstatus: done\nnext: build\ngates: none\nsummary: Planned it.", "stage: build\nstatus: done\nnext: review\nsummary: Built it.", "stage: review\nstatus: done\nnext: end\nsummary: It passes."],
    interrupt: 3,
    end: "the trial ends at the gate ship of the stage review, as a benchmark's trial does, and is judged on its work so far",
    entered: ["plan", "build", "review"],
  },
  {
    name: "a trial whose suite answers only review's gate still ends at plan's gate",
    factory: SDLC_FACTORY.replace("      prompt: Review the change.\n", `      prompt: Review the change.\n${REVIEW_GATE}`),
    more: "x-hive: { answers: { review: { check: agree } } }\n",
    blocks: [PLANNED_RISKY],
    end: ENDS_AT_APPROVAL,
    entered: ["plan"],
  },
  {
    name: "a trial whose review goes to the delivery stage ends after review, with no pull request",
    blocks: [
      "stage: plan\nstatus: done\nnext: build\ngates: none\nsummary: Planned the change.",
      "stage: build\nstatus: done\nnext: review\nsummary: Built it.",
      "stage: review\nstatus: done\nnext: end\nsummary: It passes.",
    ],
    end: "the session handed off done",
    entered: ["plan", "build", "review"],
  },
];

for (const row of endings) {
  test(`hive benchmark: ${row.name}, and is judged on its work so far`, (t) => {
    const s = setup(t, {
      "factory.yaml": row.factory ?? SDLC_FACTORY,
      "benchmarks/footer/suite.yaml": suite("scopeMode: task", row.more ?? "", ["footer"]),
    });
    writeTask(s, "footer", task([`johngaynor/hive-ai@${s.first}`]));
    const originBefore = refs(s.clone.origin);
    if (row.interrupt !== undefined) s.env[`FAKE_CLAUDE_${row.interrupt}_INTERRUPT`] = "1";

    const run = benchmark(s, [{ blocks: row.blocks, judge: reply("fail") }]);
    assert.equal(run.code, 0, run.stderr);
    // The judge's is the one call after the trial's sessions, so no session started after an interrupt.
    assert.equal(calls(s), row.blocks.length + 1);
    assert.deepEqual(result(s).at(-1)!.stopped, row.interrupt === undefined ? null : "SIGINT");

    const [id] = trialRuns(s);
    const logged = runEvents(s, id!);
    assert.deepEqual(
      logged.filter((event) => event.kind === "stage").map((event) => event.stage),
      row.entered,
    );
    assert.deepEqual(
      logged.filter((event) => event.kind === "answer").map(({ at: _, ...answer }) => answer),
      (row.answers ?? []).map((answer) => ({ kind: "answer", ...answer })),
    );
    // The trial took the suite's answers in its own run, so no one was asked to answer a gate, nor told a human did.
    assert.doesNotMatch(run.stderr, /hive answer|waits at the gate/);
    if (row.told !== undefined) {
      const message = argv(s, row.told.call).join("\n");
      assert.ok(message.includes(row.told.says), message);
      assert.doesNotMatch(message, /The human/);
    }
    const end = logged.at(-1)!;
    assert.equal(end.kind, "end");
    assert.equal(end.outcome, "done");
    assert.equal(end.reason, row.end);
    assert.equal(logged.some((event) => event.kind === "pulls"), false);
    assert.equal(existsSync(path.join(s.gh, "count")), false, "gh was never called");
    assert.equal(refs(s.clone.origin), originBefore, "nothing was pushed");
    // Ended, it waits for no one.
    const waiting = runCli(["waiting"], { env: s.env });
    assert.equal(waiting.code, 0, waiting.stderr);
    assert.doesNotMatch(waiting.stdout, new RegExp(id!));
    assert.deepEqual(
      result(s).filter((event) => event.kind === "verdict").map((event) => [event.task, event.run, event.verdict]),
      [["footer", id, "fail"]],
    );
  });
}

const verdicts: {
  name: string;
  /** The suite's lines between its target and its tasks. */
  more: string;
  judge: string;
  model: string;
  code: number;
  /** What the result logs of the trial, but its time and run. */
  logged: Record<string, unknown>;
  line: (id: string) => string;
}[] = [
  {
    name: "a verdict, on the suite's correctnessScorer model",
    more: "correctnessScorer:\n  model: judge-model\n",
    judge: reply("pass"),
    model: "judge-model",
    code: 0,
    logged: { kind: "verdict", task: "footer", configuration: null, verdict: "pass", reason: "The README was given its footer." },
    line: (id) => `the task footer: pass, in run ${id}. The README was given its footer.`,
  },
  {
    name: "a judge's reply with no label is not judged",
    more: "correctnessScorer:\n  model: judge-model\n",
    judge: "It looks fine to me.",
    model: "judge-model",
    code: 1,
    logged: { kind: "unjudged", task: "footer", configuration: null, reason: "the judge's reply gave no label: line" },
    line: (id) => `the task footer: not judged, in run ${id}, since the judge's reply gave no label: line.`,
  },
  {
    name: "with no correctnessScorer model, scorerDefaults' is taken",
    more: "",
    judge: reply("fail"),
    model: "defaults-judge",
    code: 0,
    logged: { kind: "verdict", task: "footer", configuration: null, verdict: "fail", reason: "The README was not given its footer." },
    line: (id) => `the task footer: fail, in run ${id}. The README was not given its footer.`,
  },
];

for (const row of verdicts) {
  test(`hive benchmark judges each trial against its task's success criteria, and keeps the result: ${row.name}`, (t) => {
    const s = setup(t, { "factory.yaml": FACTORY, "benchmarks/footer/suite.yaml": suite("worker: foreman", row.more, ["footer"]) });
    writeTask(s, "footer", task([`johngaynor/hive-ai@${s.first}`]));

    const run = benchmark(s, [{ blocks: ["status: done\nsummary: Added the footer."], judge: row.judge }]);
    assert.equal(run.code, row.code, run.stderr);

    const [id] = trialRuns(s);
    const judge = argv(s, 2);
    const prompt = judge.find((arg) => arg.startsWith("--append-system-prompt="))!;
    assert.ok(prompt.includes(CRITERIA), prompt);
    assert.ok(prompt.includes(PROMPT), prompt);
    assert.ok(judge.includes(`--model=${row.model}`), judge.join(" "));
    // The judge is given the change the trial made, from its pin.
    const patch = readFileSync(path.join(s.record, "cwd-files.2", "patches", "johngaynor", "hive-ai.patch"), "utf8");
    assert.match(patch, /^\+Written by call 1\.$/m);

    const logged = result(s);
    const { at: _start, ...start } = logged[0]!;
    assert.deepEqual(start, {
      kind: "start",
      suite: { slug: "footer", name: "Footer" },
      tree: s.tree,
      // The tree is in no git clone.
      commit: null,
      changed: null,
      tasks: ["footer"],
      configurations: [],
    });
    const { at: _trial, ...trial } = logged[1]!;
    assert.deepEqual(trial, { kind: "trial", task: "footer", configuration: null, run: id });
    const { at: _judged, ...judged } = logged[2]!;
    assert.deepEqual(judged, { ...row.logged, run: id });
    const { at: _end, ...end } = logged[3]!;
    assert.deepEqual(end, { kind: "end", stopped: null });
    assert.equal(logged.length, 4);
    assert.equal(run.stdout.split("\n")[0], row.line(id!));
  });
}

/** A SHA no repository here has. */
const MISSING = "0123456789abcdef0123456789abcdef01234567";

/** Makes the tree a git clone of its own, with what `before` writes first, and commits all that git does not ignore. */
function commitTree(s: Setup, before: () => void = () => {}): string {
  git(s.tree, "init", "-q");
  before();
  git(s.tree, "add", ".");
  git(s.tree, "-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "the tree");
  return git(s.tree, "rev-parse", "HEAD");
}

const versions: {
  name: string;
  /** Puts the tree in a clone, and changes it as the row says, giving the commit it names, or `null`. */
  place: (s: Setup) => string | null;
  changed: boolean | null;
}[] = [
  { name: "a tree its clone holds, unchanged", place: (s) => commitTree(s), changed: false },
  {
    name: "a file of the tree edited since its commit",
    place: (s) => {
      const commit = commitTree(s);
      writeFileSync(path.join(s.tree, "factory.yaml"), `${FACTORY}# Edited.\n`);
      return commit;
    },
    changed: true,
  },
  {
    name: "a file of the tree that the clone ignores",
    place: (s) => commitTree(s, () => writeFileSync(path.join(s.tree, ".gitignore"), "workers/reviewer/\n")),
    changed: true,
  },
  {
    name: "an automation of the tree that the clone ignores",
    place: (s) => {
      mkdirSync(path.join(s.tree, "automations", "nightly"), { recursive: true });
      writeFileSync(
        path.join(s.tree, "automations", "nightly", "automation.md"),
        "---\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      cron: \"@daily\"\n---\nCheck the build.\n",
      );
      return commitTree(s, () => writeFileSync(path.join(s.tree, ".gitignore"), "automations/\n"));
    },
    changed: true,
  },
  {
    name: "a webhook source of the tree that the clone ignores",
    place: (s) => {
      mkdirSync(path.join(s.tree, "webhooks"));
      writeFileSync(path.join(s.tree, "webhooks", "sentry.yaml"), "secretName: SENTRY_TOKEN\n");
      return commitTree(s, () => writeFileSync(path.join(s.tree, ".gitignore"), "webhooks/sentry.yaml\n"));
    },
    changed: true,
  },
  {
    name: "a file of the tree named like a pattern, beside an ignored file the pattern would match",
    place: (s) => {
      writeFileSync(path.join(s.tree, "factory.yaml"), FACTORY.replace("      prompt: Make the change.\n", "      prompt:\n        file: prompts/[ab].md\n"));
      mkdirSync(path.join(s.tree, "prompts"));
      writeFileSync(path.join(s.tree, "prompts", "[ab].md"), "Make the change.\n");
      writeFileSync(path.join(s.tree, "prompts", "a.md"), "Not the tree's.\n");
      return commitTree(s, () => writeFileSync(path.join(s.tree, ".gitignore"), "prompts/a.md\n"));
    },
    changed: false,
  },
  {
    name: "a tree whose clone ignores it, and holds none of it",
    place: (s) => {
      commitTree(s, () => writeFileSync(path.join(s.tree, ".gitignore"), "*\n!.gitignore\n"));
      return null;
    },
    changed: null,
  },
];

for (const row of versions) {
  test(`hive benchmark keeps the commit the tree is at, and whether it changed since: ${row.name}`, (t) => {
    const s = setup(t, { "factory.yaml": FACTORY, "benchmarks/footer/suite.yaml": suite("worker: foreman", "", ["footer"]) });
    writeTask(s, "footer", task([`johngaynor/hive-ai@${s.first}`]));
    const commit = row.place(s);

    const run = benchmark(s, [{ blocks: ["status: done\nsummary: Added the footer."], judge: reply("pass") }]);
    assert.equal(run.code, 0, run.stderr);
    const start = result(s)[0]!;
    assert.deepEqual([start.commit, start.changed], [commit, row.changed]);
  });
}

/**
 * A fake ssh in a new folder, which writes its pid to the folder's pid, and
 * adds a line to the folder's starts each time it starts, then waits on a
 * network that never answers.
 */
function hangingSsh(t: TestContext): { ssh: string; pidFile: string; starts: string } {
  const folder = tempDir(t);
  const ssh = path.join(folder, "ssh");
  const pidFile = path.join(folder, "pid");
  const starts = path.join(folder, "starts");
  writeFileSync(
    ssh,
    `#!/bin/sh\necho $$ >> "${starts}"\necho $$ > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nexec sleep 300\n`,
    { mode: 0o755 },
  );
  return { ssh, pidFile, starts };
}

/** Whether a process of the pid runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The pid the hanging ssh wrote, once it has started. */
async function sshPid(pidFile: string): Promise<number> {
  await waitFor(() => existsSync(pidFile), "the fake ssh to start");
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(pid > 0, `the fake ssh wrote no pid: ${readFileSync(pidFile, "utf8")}`);
  return pid;
}

test("the fetch of a pinned commit is stopped at its limit, with the ssh it started", async (t) => {
  const clone = gitClone(t);
  const { ssh, pidFile } = hangingSsh(t);
  git(clone.path, "remote", "add", "origin", "ssh://git@example.invalid/acme/shop.git");

  // A limit far longer than the fake ssh takes to start, which the test waits for before the limit can pass.
  const pinning = pinnedCommit(clone.path, MISSING, { ...process.env, GIT_SSH_COMMAND: ssh }, 5000);
  const pid = await sshPid(pidFile);
  assert.deepEqual(await pinning, {
    ok: false,
    reason: "the clone does not have it, and git fetch from its origin did not end within 5 seconds, so hive stopped it",
  });
  await waitFor(() => !alive(pid), "the ssh to be gone");
});

test("hive benchmark passes an interrupt on to a pinned fetch, checks no repository after it, and stops, with the trials after it not run", { timeout: 60_000 }, async (t) => {
  // After hive-ai, a repository the task pins and one it does not, whose clones' origins never answer.
  const factory = FACTORY.replace(
    "repositories:\n  - owner: johngaynor\n    name: hive-ai\n",
    "repositories:\n  - owner: johngaynor\n    name: hive-ai\n  - owner: johngaynor\n    name: elsewhere\n  - owner: johngaynor\n    name: another\n",
  );
  const s = setup(t, { "factory.yaml": factory, "benchmarks/footer/suite.yaml": suite("worker: foreman", "", ["other", "footer"]) });
  for (const name of ["elsewhere", "another"]) {
    const clone = gitClone(t);
    git(clone.path, "remote", "add", "origin", `ssh://git@example.invalid/johngaynor/${name}.git`);
    const set = runCli(["repo", "set", `johngaynor/${name}`, clone.path], { env: s.env });
    assert.equal(set.code, 0, set.stderr);
  }
  writeTask(s, "other", task([`johngaynor/elsewhere@${MISSING}`]));
  writeTask(s, "footer", task([`johngaynor/hive-ai@${s.first}`]));
  const { ssh, pidFile, starts } = hangingSsh(t);

  const started = startCli(["benchmark", s.tree, "footer"], { env: { ...s.env, GIT_SSH_COMMAND: ssh } });
  const pid = await sshPid(pidFile);
  started.child.kill("SIGINT");
  const run = await started.done;

  assert.equal(run.code, 1, run.stderr);
  await waitFor(() => !alive(pid), "the ssh to be gone");
  assert.equal(readFileSync(starts, "utf8").trim().split("\n").length, 1, "no ssh started after the interrupt");
  const logged = result(s);
  const notRun = logged.filter((event) => event.kind === "notrun");
  assert.deepEqual(notRun.map((event) => event.task), ["other"]);
  assert.deepEqual((notRun[0]!.reason as string).split("; ").map((part) => part.replace(/^.*?: /, "")), [
    "the clone does not have it, and git fetch from its origin was stopped by SIGINT, which hive passed on to it",
    "hive was sent SIGINT, so it checked nothing after it, and made no run",
  ]);
  assert.equal(logged.some((event) => event.kind === "trial"), false, "the trial after it is not run");
  assert.deepEqual(logged.at(-1)!.stopped, "SIGINT");
  assert.deepEqual(runs(s), []);
  assert.match(run.stdout, /: 0 of 2 trials passed \(0%\), stopped on SIGINT with the trials after it not run\.\n$/);
});

test("a pinned commit is not looked for once hive has been sent a stop signal, so no git starts", async (t) => {
  const clone = gitClone(t);
  const { ssh, starts } = hangingSsh(t);
  git(clone.path, "remote", "add", "origin", "ssh://git@example.invalid/acme/shop.git");
  const pinned = await pinnedCommit(clone.path, MISSING, { ...process.env, GIT_SSH_COMMAND: ssh }, 5000, () => "SIGTERM");
  assert.deepEqual(pinned, { ok: false, reason: "hive was sent SIGTERM, so it did not start git cat-file" });
  assert.equal(existsSync(starts), false, "no ssh started");
});

const pins: {
  name: string;
  /**
   * The pin of the task `other`, from the setup, and how the reason its trial
   * is not run starts, in hive's own words before any of git's, or `null` when
   * it runs.
   */
  pin: (s: Setup, t: TestContext) => string;
  notRun: ((s: Setup) => string) | null;
}[] = [
  {
    name: "a commit neither the clone nor its origin has is not run",
    pin: () => `johngaynor/hive-ai@${MISSING}`,
    notRun: (s) =>
      `the commit ${MISSING} of johngaynor/hive-ai, which the task pins, can't be had from its clone ${realpathSync(s.clone.path)}: neither the clone nor its origin has it: git fetch origin failed: `,
  },
  {
    name: "a pinned repository with no clone set is not run",
    pin: () => `johngaynor/elsewhere@${MISSING}`,
    notRun: () =>
      `no clone is set for johngaynor/elsewhere, whose commit ${MISSING} the task pins: set one with hive repo set johngaynor/elsewhere <path>`,
  },
  {
    name: "a commit only the clone's origin has is fetched, and run",
    pin: (s, t) => {
      // Pushed to origin from another clone, so that this one has not fetched it.
      const other = tempDir(t);
      git(other, "clone", "-q", s.clone.origin, ".");
      writeFileSync(path.join(other, "third.md"), "A third commit.\n");
      git(other, "add", "third.md");
      git(other, "-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "third commit");
      git(other, "push", "-q", "origin", "main");
      return `johngaynor/hive-ai@${git(other, "rev-parse", "HEAD")}`;
    },
    notRun: null,
  },
  {
    name: "a pin that spells its repository in another case is the repository the factory declares",
    pin: (s) => `JohnGaynor/Hive-AI@${s.first}`,
    notRun: null,
  },
];

for (const row of pins) {
  test(`hive benchmark runs a task from a pin its clone can have, and reports one it can't as not run: ${row.name}`, (t) => {
    const s = setup(t, { "factory.yaml": FACTORY, "benchmarks/footer/suite.yaml": suite("worker: foreman", "", ["other", "footer"]) });
    const pin = row.pin(s, t);
    writeTask(s, "other", task([pin]));
    writeTask(s, "footer", task([`johngaynor/hive-ai@${s.first}`]));
    const handoff = { blocks: ["status: done\nsummary: Added the footer."], judge: reply("pass") };

    const run = benchmark(s, row.notRun === null ? [handoff, handoff] : [handoff]);
    assert.equal(run.code, row.notRun === null ? 0 : 1, run.stderr);
    const ids = trialRuns(s);
    const logged = result(s);
    if (row.notRun === null) {
      assert.equal(ids.length, 2);
      // One worktree of the one repository, as the factory spells it.
      assert.deepEqual(
        (runEvents(s, ids[0]!)[0]!.repositories as { owner: string; name: string; commit: string }[]).map((repo) => [repo.owner, repo.name, repo.commit]),
        [["johngaynor", "hive-ai", pin.split("@")[1]]],
      );
      const worktree = path.join(s.home, "runs", ids[0]!, "work", "johngaynor", "hive-ai");
      assert.equal(git(worktree, "rev-parse", "HEAD"), pin.split("@")[1]);
      assert.deepEqual(logged.filter((event) => event.kind === "verdict").map((event) => event.task), ["other", "footer"]);
      return;
    }
    assert.equal(ids.length, 1, "the other task still runs");
    const notRun = logged.filter((event) => event.kind === "notrun");
    assert.deepEqual(notRun.map((event) => event.task), ["other"]);
    const reason = notRun[0]!.reason as string;
    assert.ok(reason.startsWith(row.notRun(s)), reason);
    assert.deepEqual(logged.filter((event) => event.kind === "verdict").map((event) => [event.task, event.run]), [["footer", ids[0]]]);
    assert.equal(run.stdout.split("\n")[0], `the task other: not run, since ${reason}.`);
    assert.match(run.stdout, /: 1 of 2 trials passed \(50%\)\.\n$/);
  });
}

const refusals: { name: string; args: (tree: string) => string[]; env?: Record<string, string>; code: number; says: RegExp }[] = [
  {
    name: "a suite the tree does not declare, naming those it does",
    args: (tree) => ["benchmark", tree, "header"],
    code: 1,
    says: /has no benchmark suite header in benchmarks\/: its suites are footer\n/,
  },
  {
    name: "a HIVE_JUDGE_TIMEOUT that is not a positive number of seconds",
    args: (tree) => ["benchmark", tree, "footer"],
    env: { HIVE_JUDGE_TIMEOUT: "soon" },
    code: 2,
    says: /HIVE_JUDGE_TIMEOUT is "soon", and is a positive number of seconds/,
  },
];

for (const row of refusals) {
  test(`hive benchmark refuses, and runs nothing: ${row.name}`, (t) => {
    const s = setup(t, { "factory.yaml": FACTORY, "benchmarks/footer/suite.yaml": suite("worker: foreman", "", ["footer"]) });
    writeTask(s, "footer", task([`johngaynor/hive-ai@${s.first}`]));
    const run = runCli(row.args(s.tree), { env: { ...s.env, ...row.env } });
    assert.equal(run.code, row.code);
    assert.match(run.stderr, row.says);
    assert.equal(calls(s), 0);
    assert.deepEqual(runs(s), []);
    assert.equal(existsSync(path.join(s.home, "benchmarks")), false);
  });
}

/** The id of the result a run of hive benchmark kept, from its last line. */
function keptId(run: Run): string {
  const id = /^Benchmark (\S+) of /m.exec(run.stdout)?.[1];
  assert.ok(id !== undefined, run.stdout);
  return id;
}

test("hive compare puts two results of a suite side by side, task by task, with each one's pass rate", (t) => {
  const s = setup(t, {
    "factory.yaml": FACTORY,
    "benchmarks/footer/suite.yaml": suite("worker: foreman", CONFIGURATIONS, ["footer"]),
  });
  writeTask(s, "footer", task([`johngaynor/hive-ai@${s.first}`]));
  const done = "status: done\nsummary: Added the footer.";

  // The tree at its first commit: the task passes under both configurations.
  const before = commitTree(s);
  const first = benchmark(s, [{ blocks: [done], judge: reply("pass") }, { blocks: [done], judge: reply("pass") }]);
  assert.equal(first.code, 0, first.stderr);

  // The tree at a second commit, with the large configuration dropped, then edited past it: the task fails.
  writeFileSync(path.join(s.tree, "benchmarks", "footer", "suite.yaml"), suite("worker: foreman", CONFIGURATIONS.split("  - name: large")[0]!, ["footer"]));
  git(s.tree, "-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-q", "-am", "only the small configuration");
  const after = git(s.tree, "rev-parse", "HEAD");
  writeFileSync(path.join(s.tree, "factory.yaml"), `${FACTORY}# Edited.\n`);
  const again = { ...s, env: { ...s.env, FAKE_CLAUDE_RECORD: tempDir(t) } };
  const second = benchmark(again, [{ blocks: [done], judge: reply("fail") }]);
  assert.equal(second.code, 0, second.stderr);

  const a = keptId(first);
  const b = keptId(second);
  const run = runCli(["compare", a, b], { env: s.env });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.equal(
    run.stdout,
    [
      "Two results of the suite Footer, side by side:",
      `  first   ${a}  of the tree at ${before}, unchanged since`,
      `  second  ${b}  of the tree at ${after}, with changes since`,
      "",
      "  trial                        first  second",
      "  the task footer under small  pass   fail",
      "  the task footer under large  pass   -",
      "",
      "  first   2/2 passed",
      "  second  0/1 passed",
      "",
    ].join("\n"),
  );
});

/** Writes a result's log by hand into the home's benchmarks/, as hive benchmark would keep it. */
function writeResult(home: string, id: string, events: Record<string, unknown>[]): void {
  const dir = path.join(home, "benchmarks", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "log.jsonl"), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
}

const AT = "2026-12-12T10:00:00.000Z";

/** A result's start, of the suite named `name`, with the tasks given and no configurations, in no git clone. */
function startOf(name: string, tasks: string[]): Record<string, unknown> {
  return { kind: "start", at: AT, suite: { slug: "footer", name }, tree: "/tree", commit: null, changed: null, tasks, configurations: [] };
}

test("hive compare names how each trial ended, or that it never did, and counts only a pass as passed", (t) => {
  const home = tempHome(t);
  const a = "20261212T100000Z-aaaa";
  const b = "20261212T110000Z-bbbb";
  const tasks = ["passed", "failed", "skipped", "unjudged", "stopped"];
  writeResult(home, a, [
    startOf("Footer", tasks),
    { kind: "trial", at: AT, task: "passed", configuration: null, run: "r1" },
    { kind: "verdict", at: AT, task: "passed", configuration: null, run: "r1", verdict: "pass", reason: "" },
    { kind: "trial", at: AT, task: "failed", configuration: null, run: "r2" },
    { kind: "verdict", at: AT, task: "failed", configuration: null, run: "r2", verdict: "fail", reason: "" },
    { kind: "notrun", at: AT, task: "skipped", configuration: null, reason: "no clone" },
    { kind: "trial", at: AT, task: "unjudged", configuration: null, run: "r3" },
    { kind: "unjudged", at: AT, task: "unjudged", configuration: null, run: "r3", reason: "no label" },
    // Stopped by a signal before its last trial, which never ran.
    { kind: "end", at: AT, stopped: "SIGINT" },
  ]);
  // Ended with no end, during its first trial.
  writeResult(home, b, [startOf("Footer", tasks), { kind: "trial", at: AT, task: "passed", configuration: null, run: "r4" }]);

  const run = runCli(["compare", a, b], { env: { HIVE_HOME: home } });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(
    run.stdout,
    [
      "Two results of the suite Footer, side by side:",
      `  first   ${a}  of the tree in no git commit, stopped on SIGINT with the trials after it not run`,
      `  second  ${b}  of the tree in no git commit, which has no end`,
      "",
      "  trial              first       second",
      "  the task passed    pass        not ended",
      "  the task failed    fail        not run",
      "  the task skipped   not run     not run",
      "  the task unjudged  not judged  not run",
      "  the task stopped   not run     not run",
      "",
      "  first   1/5 passed",
      "  second  0/5 passed",
      "",
    ].join("\n"),
  );
});

const compareRefusals: { name: string; args: string[]; code: number; says: RegExp }[] = [
  {
    name: "two results of different suites",
    args: ["compare", "20261212T100000Z-aaaa", "20261212T110000Z-cccc"],
    code: 1,
    says: /^hive: 20261212T100000Z-aaaa is a result of the suite Footer, and 20261212T110000Z-cccc of the suite Header, so they can't be compared\n$/,
  },
  {
    name: "an id the home keeps no result for",
    args: ["compare", "20261212T100000Z-aaaa", "20261212T120000Z-dddd"],
    code: 1,
    says: /^hive: no benchmark result 20261212T120000Z-dddd in .*\/benchmarks\n$/,
  },
  {
    name: "an id that is no result's id, though a result's log is where it leads, which is never made a path",
    args: ["compare", "../20261212T100000Z-aaaa", "20261212T100000Z-aaaa"],
    code: 1,
    says: /^hive: no benchmark result \.\.\/20261212T100000Z-aaaa in .*\/benchmarks\n$/,
  },
  {
    name: "a result whose log has no start",
    args: ["compare", "20261212T100000Z-aaaa", "20261212T130000Z-eeee"],
    code: 1,
    says: /^hive: benchmark 20261212T130000Z-eeee in .*\/benchmarks logged no start, so it has no result\n$/,
  },
  {
    name: "a result whose log ends in a line cut short",
    args: ["compare", "20261212T100000Z-aaaa", "20261212T140000Z-ffff"],
    code: 1,
    says: /^hive: benchmark result 20261212T140000Z-ffff can't be read: .*\/20261212T140000Z-ffff\/log\.jsonl:2: not an event hive can read\n$/,
  },
  {
    name: "a result whose log has a line that is JSON but no event",
    args: ["compare", "20261212T100000Z-aaaa", "20261212T150000Z-0000"],
    code: 1,
    says: /^hive: benchmark result 20261212T150000Z-0000 can't be read: .*\/log\.jsonl:1: not an event hive can read\n$/,
  },
  {
    name: "a result whose start names no suite",
    args: ["compare", "20261212T100000Z-aaaa", "20261212T160000Z-1111"],
    code: 1,
    says: /^hive: benchmark result 20261212T160000Z-1111 can't be read: .*\/log\.jsonl:1: not an event hive can read\n$/,
  },
  {
    name: "a result whose folder is a file",
    args: ["compare", "20261212T100000Z-aaaa", "20261212T170000Z-2222"],
    code: 1,
    says: /^hive: benchmark result 20261212T170000Z-2222 can't be read: ENOTDIR: .*\n$/,
  },
  {
    name: "one result, a usage error",
    args: ["compare", "20261212T100000Z-aaaa"],
    code: 2,
    says: /^hive: compare takes two results\n\nUsage: hive compare <result> <result>\n/,
  },
];

for (const row of compareRefusals) {
  test(`hive compare refuses, saying why: ${row.name}`, (t) => {
    const home = tempHome(t);
    writeResult(home, "20261212T100000Z-aaaa", [startOf("Footer", ["footer"])]);
    writeResult(home, "20261212T110000Z-cccc", [startOf("Header", ["footer"])]);
    writeResult(home, "20261212T130000Z-eeee", [{ kind: "end", at: AT, stopped: null }]);
    // Where ../20261212T100000Z-aaaa would lead, a result of the same suite, which only the id's check keeps out.
    mkdirSync(path.join(home, "20261212T100000Z-aaaa"), { recursive: true });
    writeFileSync(path.join(home, "20261212T100000Z-aaaa", "log.jsonl"), `${JSON.stringify(startOf("Footer", ["footer"]))}\n`);
    writeResult(home, "20261212T140000Z-ffff", [startOf("Footer", ["footer"])]);
    writeFileSync(path.join(home, "benchmarks", "20261212T140000Z-ffff", "log.jsonl"), '{"kind":"trial","at"', { flag: "a" });
    mkdirSync(path.join(home, "benchmarks", "20261212T150000Z-0000"));
    writeFileSync(path.join(home, "benchmarks", "20261212T150000Z-0000", "log.jsonl"), "null\n");
    const { suite: _suite, ...noSuite } = startOf("Footer", ["footer"]);
    writeResult(home, "20261212T160000Z-1111", [noSuite]);
    writeFileSync(path.join(home, "benchmarks", "20261212T170000Z-2222"), "not a folder\n");
    const run = runCli(row.args, { env: { HIVE_HOME: home } });
    assert.equal(run.code, row.code);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, row.says);
  });
}
