import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, gitClone, runCli, tempDir, tempHome, writeTree } from "./helpers.ts";
import type { Run, TreeFiles } from "./helpers.ts";
import { foldRun, readEvents } from "../src/store/log.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");
const EXAMPLE = path.join(REPO, "examples", "one-stage");
const FILES = ["factory.yaml", "workers/foreman/worker.md", "stages/change.md"];

const STAGE_PROMPT = readFileSync(path.join(EXAMPLE, "stages", "change.md"), "utf8");
const OUTPUTS = "What was changed, file by file, and how it was checked.";
const ASK = "Add a footer";

const GOOD = "stage: change\nstatus: done\nnext: end\noutputs: Added footer.html, and opened it.\nsummary: Added the footer.";

/** Each cap a tree sets as x-hive.maxEntries: on its blueprint, or on the stage a or b. */
type Caps = { blueprint?: number; a?: number; b?: number };

/** An `x-hive` setting a cap, indented for where it goes, or nothing. */
function capOf(cap: number | undefined, indent: string): string {
  return cap === undefined ? "" : `${indent}x-hive:\n${indent}  maxEntries: ${cap}\n`;
}

/**
 * A tree of two stages, a and b, that the foreman runs, as start → a → b →
 * end, with a's edges set by `aTo`, b's by `bTo`, and the caps `caps` sets.
 */
function twoStages(aTo = "b", bTo = "end", caps: Caps = {}): TreeFiles {
  return {
    "factory.yaml": `schemaVersion: "0.1"
name: Two-stage factory
repositories:
  - owner: johngaynor
    name: hive-ai
workerDefaults:
  harness:
    type: claude-code
    model: ""
blueprint:
${capOf(caps.blueprint, "  ")}  worker: foreman
  start:
    to: a
  stages:
    a:
${capOf(caps.a, "      ")}      worker: foreman
      prompt: Plan the change.
      outputs: The plan.
      to: ${aTo}
    b:
${capOf(caps.b, "      ")}      worker: foreman
      prompt: Make the change.
      to: ${bTo}
`,
    "workers/foreman/worker.md": readFileSync(path.join(EXAMPLE, "workers/foreman/worker.md"), "utf8"),
  };
}

const A_DONE = "stage: a\nstatus: done\nnext: b\noutputs: Change footer.html.\nsummary: Planned the change.";
const B_DONE = "stage: b\nstatus: done\nnext: end\noutputs:\nsummary: Made the change.";

interface Setup {
  home: string;
  tree: string;
  /** The folder the fake claude records into. */
  record: string;
  env: Record<string, string | undefined>;
}

/**
 * A home with a clone set for the example's repository, the fake claude, and
 * the one-stage example, or a copy of it with its factory.yaml changed by
 * `edit`, or the tree `files`. `calls` holds the blocks of each call of the
 * fake, which gives a call's blocks in turn, until hive records one. With more
 * than one call, the fake exits after each hand-off, as a session that ends
 * its turn does.
 */
function setup(t: TestContext, calls: string[][], tree: { edit?: (factory: string) => string; files?: TreeFiles } = {}): Setup {
  const home = tempHome(t);
  const record = tempDir(t);
  // None of the CLAUDE variables of the shell the tests run in, so that only the test's own reach the fake.
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("CLAUDE"));
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(inherited.map((name) => [name, undefined])),
    HIVE_HOME: home,
    HIVE_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: record,
  };
  calls.forEach((blocks, call) => {
    blocks.forEach((block, i) => {
      env[i === 0 ? `FAKE_CLAUDE_${call + 1}_BLOCK` : `FAKE_CLAUDE_${call + 1}_BLOCK_${i + 1}`] = block;
    });
  });
  if (calls.length > 1) env.FAKE_CLAUDE_AFTER_HANDOFF = "exit";
  const set = runCli(["repo", "set", "johngaynor/hive-ai", gitClone(t).path], { env });
  assert.equal(set.code, 0, set.stderr);
  let dir = EXAMPLE;
  if (tree.files !== undefined) dir = writeTree(t, tree.files);
  else if (tree.edit !== undefined) {
    const files = Object.fromEntries(FILES.map((file) => [file, readFileSync(path.join(EXAMPLE, file), "utf8")]));
    const factory = tree.edit(files["factory.yaml"]!);
    assert.notEqual(factory, files["factory.yaml"], "the edit changes the example's factory.yaml");
    dir = writeTree(t, { ...files, "factory.yaml": factory });
  }
  return { home, tree: dir, record, env };
}

/** The arguments of the fake's call `call`, or of its last call. */
function argvOf(s: Setup, call?: number): string[] {
  return readFileSync(path.join(s.record, call === undefined ? "argv" : `argv.${call}`), "utf8").split("\0").slice(0, -1);
}

function hiveRun(s: Setup): Run {
  return runCli(["run", s.tree, ASK], { env: s.env });
}

/** The one run in the home's runs folder. */
function onlyRun(s: Setup): string {
  const runs = readdirSync(path.join(s.home, "runs"));
  assert.equal(runs.length, 1);
  return runs[0]!;
}

function events(s: Setup, id: string): Record<string, unknown>[] {
  return readFileSync(path.join(s.home, "runs", id, "log.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("hive run runs the one-stage blueprint's stage on the ask in the foreman's session, and ends it on its hand-off", (t) => {
  const s = setup(t, [[GOOD]]);
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 0, run.stderr + readFileSync(path.join(s.record, "handoff"), "utf8"));
  assert.match(run.stderr, new RegExp(`run ${id} done: Added the footer\\.`));

  const argv = argvOf(s);
  // The session's message is the stage's part, with its prompt and how to hand it off, then the ask.
  const message = argv.at(-1)!;
  assert.equal(argv.at(-2), "--");
  assert.ok(message.includes(STAGE_PROMPT.trimEnd()), message);
  assert.ok(message.endsWith(`\n\nThe ask:\n\n${ASK}`), message);
  assert.match(message, /^The run is at the stage change of this factory's blueprint\.$/m);
  assert.ok(message.includes(`hive handoff ${id} <<'EOF'`), message);
  assert.match(message, /^stage: change$/m);
  assert.match(message, /^next: end$/m);
  assert.match(message, /^ {2}- end$/m);
  assert.ok(message.includes(OUTPUTS), message);
  // The example leaves the model to Claude Code.
  assert.equal(argv.some((arg) => arg.startsWith("--model")), false, argv.join(" "));
  // The example lets its session install and run hive-ai's tests, beside hive handoff, in acceptEdits.
  assert.ok(argv.includes("--allowedTools=Bash(hive handoff:*),Bash(npm ci:*),Bash(npm test:*)"), argv.join(" "));
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "acceptEdits");
  // The system prompt holds the foreman's prompt and the general rules, and no stage's part.
  const instructions = argv[0]!;
  assert.ok(instructions.startsWith("--append-system-prompt=You are the foreman of this factory."), instructions);
  assert.ok(instructions.includes(`hive handoff ${id} <<'EOF'`), instructions);
  assert.match(instructions, /This session runs stages of this factory's blueprint/);
  assert.doesNotMatch(instructions, /^stage: /m);
  // It names the commands the example lists, for every stage the session runs.
  assert.match(instructions, /^Beside hive handoff, you may run these commands/m);
  assert.match(instructions, /^- npm ci\n- npm test$/m);

  const logged = events(s, id);
  assert.deepEqual(
    logged.map((event) => event.kind),
    ["start", "stage", "session", "handoff", "end"],
  );
  assert.equal(logged[1]!.stage, "change");
  assert.deepEqual(
    { stage: logged[3]!.stage, status: logged[3]!.status, next: logged[3]!.next, outputs: logged[3]!.outputs },
    { stage: "change", status: "done", next: "end", outputs: "Added footer.html, and opened it." },
  );
  assert.equal(logged[4]!.outcome, "done");

  const log = runCli(["log", id], { env: s.env });
  assert.equal(log.code, 0, log.stderr);
  const lines = log.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 5);
  assert.match(lines[0]!, /^\S+Z {2}start {4}foreman foreman on "Add a footer", in johngaynor\/hive-ai@[0-9a-f]{7}$/);
  assert.match(lines[1]!, /^\S+Z {2}stage {4}change$/);
  assert.match(lines[2]!, /^\S+Z {2}session {2}foreman started [0-9a-f-]{36}$/);
  assert.match(lines[3]!, /^\S+Z {2}handoff {2}done at change, next end: Added the footer\. Outputs: Added footer\.html, and opened it\.$/);
  assert.match(lines[4]!, /^\S+Z {2}end {6}done: the session handed off done$/);
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("hive run enters each stage only after the stage before it has handed off, in one foreman session it resumes", (t) => {
  const s = setup(t, [[A_DONE], [B_DONE]], { files: twoStages() });
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 0, run.stderr + readFileSync(path.join(s.record, "handoff"), "utf8"));
  assert.match(run.stderr, new RegExp(`run ${id} done: Made the change\\.`));
  assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), "2");

  const logged = events(s, id);
  assert.deepEqual(
    logged.map((event) => (event.kind === "stage" ? `stage ${event.stage}` : event.kind === "session" ? `session ${event.mode}` : event.kind)),
    ["start", "stage a", "session started", "handoff", "stage b", "session resumed", "handoff", "end"],
  );
  assert.deepEqual([logged[3]!.stage, logged[3]!.next, logged[6]!.stage, logged[6]!.next], ["a", "b", "b", "end"]);
  assert.equal(logged[7]!.outcome, "done");

  // b's session started only once a's hand-off was in the log, and the run had entered b.
  const before = readFileSync(path.join(s.record, "log-before.2"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(
    before.map((event) => event.kind),
    ["start", "stage", "session", "handoff", "stage", "session"],
  );
  assert.deepEqual([before[3].stage, before[3].next, before[4].stage], ["a", "b", "b"]);

  // One session: started with its id in a, and resumed by that id in b, with the same system prompt, in the same folder.
  const first = argvOf(s, 1);
  const second = argvOf(s, 2);
  const id1 = first.find((arg) => arg.startsWith("--session-id="))?.slice("--session-id=".length);
  assert.match(id1 ?? "", UUID, first.join(" "));
  assert.ok(second.includes(`--resume=${id1}`), second.join(" "));
  assert.equal(second.some((arg) => arg.startsWith("--session-id")), false);
  assert.equal(first.some((arg) => arg.startsWith("--resume")), false);
  assert.equal(second[0], first[0]);
  assert.deepEqual(
    second.filter((arg) => !arg.startsWith("--resume=")).slice(0, -1),
    first.filter((arg) => !arg.startsWith("--session-id=")).slice(0, -1),
  );
  assert.equal(readFileSync(path.join(s.record, "cwd.2"), "utf8"), readFileSync(path.join(s.record, "cwd.1"), "utf8"));
  assert.deepEqual(
    logged.filter((event) => event.kind === "session").map((event) => [event.worker, event.session]),
    [["foreman", id1], ["foreman", id1]],
  );
  assert.equal(foldRun(id, readEvents(s.home, id))!.session, id1);

  // Each stage's message is its own part: the ask comes in the first alone.
  const [m1, m2] = [first.at(-1)!, second.at(-1)!];
  assert.match(m1, /^# The stage a$/m);
  assert.ok(m1.includes("Plan the change.") && m1.endsWith(`\n\nThe ask:\n\n${ASK}`), m1);
  assert.match(m2, /^# The stage b$/m);
  assert.ok(m2.includes("Make the change."), m2);
  assert.match(m2, /^stage: b$/m);
  assert.match(m2, /^next: end$/m);
  assert.ok(!m2.includes("Plan the change.") && !m2.includes("The ask:"), m2);

  const log = runCli(["log", id], { env: s.env });
  assert.equal(log.code, 0, log.stderr);
  const lines = log.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 8);
  assert.match(lines[1]!, /^\S+Z {2}stage {4}a$/);
  assert.match(lines[2]!, new RegExp(`^\\S+Z {2}session {2}foreman started ${id1}$`));
  assert.match(lines[3]!, /^\S+Z {2}handoff {2}done at a, next b: Planned the change\. Outputs: Change footer\.html\.$/);
  assert.match(lines[4]!, /^\S+Z {2}stage {4}b$/);
  assert.match(lines[5]!, new RegExp(`^\\S+Z {2}session {2}foreman resumed ${id1}$`));
  assert.match(lines[6]!, /^\S+Z {2}handoff {2}done at b, next end: Made the change\.$/);
  assert.match(lines[7]!, /^\S+Z {2}end {6}done: the session handed off done$/);
});

test("hive run goes where a hand-off's next says, and ends the run on next: end without entering the stages after it", (t) => {
  const s = setup(t, [[A_DONE.replace("next: b", "next: end")]], {
    files: twoStages("\n        - stage: b\n          when: the change needs making\n        - stage: end\n          when: there is nothing to change"),
  });
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 0, run.stderr + readFileSync(path.join(s.record, "handoff"), "utf8"));
  assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), "1");
  const message = argvOf(s, 1).at(-1)!;
  assert.match(message, /^next: <the stage the run goes to next>$/m);
  assert.match(message, /^ {2}- b: when the change needs making$/m);
  assert.match(message, /^ {2}- end: when there is nothing to change$/m);
  assert.deepEqual(
    events(s, id).map((event) => (event.kind === "stage" ? `stage ${event.stage}` : event.kind)),
    ["start", "stage a", "session", "handoff", "end"],
  );
});

/** a's edges back to itself, or on to b. */
const A_TO_ITSELF = "\n        - stage: a\n          when: the plan needs more\n        - stage: b\n          when: the plan is done";
/** b's edges back to a, or on to end. */
const B_TO_A = "\n        - stage: a\n          when: the change fails\n        - stage: end\n          when: the change passes";
/** a's hand-off back to itself, and b's back to a. */
const A_AGAIN = A_DONE.replace("next: b", "next: a");
const B_BACK = B_DONE.replace("next: end", "next: a");

/** A run's stage entries and sessions, in order, from its log. */
function entriesOf(logged: Record<string, unknown>[]): string[] {
  return logged
    .filter((event) => event.kind === "stage" || event.kind === "session")
    .map((event) => (event.kind === "stage" ? `stage ${event.stage}` : `session ${event.mode}`));
}

const loops: { name: string; tree: TreeFiles; calls: string[][]; stages: string[] }[] = [
  {
    name: "a hand-off back to an earlier stage",
    tree: twoStages("b", B_TO_A),
    calls: [[A_DONE], [B_BACK], [A_DONE], [B_DONE]],
    stages: ["a", "b", "a", "b"],
  },
  {
    name: "a hand-off back to the same stage",
    tree: twoStages(A_TO_ITSELF),
    calls: [[A_AGAIN], [A_DONE], [B_DONE]],
    stages: ["a", "a", "b"],
  },
];

for (const row of loops) {
  test(`hive run enters a stage again on ${row.name}, in the foreman's one session it resumes`, (t) => {
    const s = setup(t, row.calls, { files: row.tree });
    const run = hiveRun(s);
    const id = onlyRun(s);
    assert.equal(run.code, 0, run.stderr + readFileSync(path.join(s.record, "handoff"), "utf8"));
    assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), String(row.calls.length));
    const logged = events(s, id);
    assert.deepEqual(
      entriesOf(logged),
      row.stages.flatMap((stage, i) => [`stage ${stage}`, i === 0 ? "session started" : "session resumed"]),
    );
    assert.equal(logged.at(-1)!.outcome, "done");
    // Each entry after the first resumes the session the first started.
    const started = argvOf(s, 1).find((arg) => arg.startsWith("--session-id="))!.slice("--session-id=".length);
    for (let call = 2; call <= row.calls.length; call++) {
      assert.ok(argvOf(s, call).includes(`--resume=${started}`), argvOf(s, call).join(" "));
    }
    assert.deepEqual(
      [...new Set(logged.filter((event) => event.kind === "session").map((event) => event.session))],
      [started],
    );
  });
}

const caps: { name: string; tree: TreeFiles; calls: string[][]; stages: string[]; reason: string }[] = [
  {
    name: "the default of 5",
    tree: twoStages(A_TO_ITSELF),
    calls: [[A_AGAIN], [A_AGAIN], [A_AGAIN], [A_AGAIN], [A_AGAIN]],
    stages: ["a", "a", "a", "a", "a"],
    reason: "the stage a has been entered 5 times, its cap, so the run did not enter it again",
  },
  {
    name: "the blueprint's own maxEntries, for every stage",
    tree: twoStages("b", B_TO_A, { blueprint: 2 }),
    calls: [[A_DONE], [B_BACK], [A_DONE], [B_BACK]],
    stages: ["a", "b", "a", "b"],
    reason: "the stage a has been entered 2 times, its cap, so the run did not enter it again",
  },
  {
    name: "a stage's own maxEntries, over the blueprint's",
    tree: twoStages(A_TO_ITSELF, "end", { blueprint: 1, a: 3 }),
    calls: [[A_AGAIN], [A_AGAIN], [A_AGAIN]],
    stages: ["a", "a", "a"],
    reason: "the stage a has been entered 3 times, its cap, so the run did not enter it again",
  },
];

for (const row of caps) {
  test(`hive run ends a run failed when it would enter a stage past its cap, with ${row.name}`, (t) => {
    const s = setup(t, row.calls, { files: row.tree });
    const run = hiveRun(s);
    const id = onlyRun(s);
    assert.equal(run.code, 1, run.stderr);
    // No session is resumed for the entry past the cap.
    assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), String(row.calls.length));
    const logged = events(s, id);
    assert.deepEqual(
      entriesOf(logged).filter((entry) => entry.startsWith("stage ")),
      row.stages.map((stage) => `stage ${stage}`),
    );
    const end = logged.at(-1)!;
    assert.deepEqual([end.kind, end.outcome, end.reason, end.exitCode, end.signal], ["end", "failed", row.reason, null, null]);
    assert.ok(run.stderr.includes(`hive: run ${id} failed: ${row.reason}\n`), run.stderr);
    const log = runCli(["log", id], { env: s.env });
    assert.equal(log.code, 0, log.stderr);
    assert.match(log.stdout.trimEnd().split("\n").at(-1)!, new RegExp(`^\\S+Z {2}end {6}failed: ${row.reason}$`));
  });
}

/** Runs hive run on the setup's tree, sends it `signal` once the fake's first hand-off is recorded, and gives its exit code. */
function hiveRunSignalled(s: Setup, signal: NodeJS.Signals): Promise<{ code: number | null; stderr: string }> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...process.env, ...s.env })) {
    if (value !== undefined) env[name] = value;
  }
  const child = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", path.join(REPO, "src", "cli.ts"), "run", s.tree, ASK],
    { cwd: REPO, env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const handoff = path.join(s.record, "handoff");
  const timer = setInterval(() => {
    if (existsSync(handoff) && /recorded the hand-off/.test(readFileSync(handoff, "utf8"))) {
      clearInterval(timer);
      child.kill(signal);
    }
  }, 20);
  return new Promise((resolve) => {
    child.on("close", (code) => {
      clearInterval(timer);
      resolve({ code, stderr });
    });
  });
}

// hive passes an interrupt or a terminate on to the session. Once a stage has handed off, the session it stops is not resumed.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`hive run sent ${signal} after a stage hands off to another ends the run failed, and enters no other stage`, async (t) => {
    const s = setup(t, [[A_DONE], [B_DONE]], { files: twoStages() });
    // The session waits once it has handed off, so that the signal comes while hive waits for it to end its turn.
    s.env.FAKE_CLAUDE_AFTER_HANDOFF = "wait";
    const run = await hiveRunSignalled(s, signal);
    const id = onlyRun(s);
    assert.equal(run.code, 1, run.stderr);
    assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), "1");
    const logged = events(s, id);
    assert.deepEqual(
      logged.map((event) => event.kind),
      ["start", "stage", "session", "handoff", "end"],
    );
    assert.equal(logged[4]!.outcome, "failed");
    assert.match(logged[4]!.reason as string, new RegExp(`^hive run was sent ${signal} after the stage a handed off, so the run did not go on to the stage b$`));
    assert.match(run.stderr, new RegExp(`run ${id} failed: hive run was sent ${signal}`));
  });
}

const NO_OUTPUTS = (factory: string) => factory.replace(`      outputs: ${OUTPUTS}\n`, "");

const stageHandoffs: {
  name: string;
  block: string;
  edit?: (factory: string) => string;
  /** The tree, when it is not the one-stage example. */
  files?: TreeFiles;
  /** The blocks of the fake's calls before the one that gives `block`. */
  earlier?: string[][];
  /** The stage the run is at when it gives `block`. */
  at?: string;
  good?: string;
  /** The reason the block is refused for, or `undefined` when it is recorded. */
  refused?: RegExp;
}[] = [
  {
    name: "a hand-off that names another stage",
    block: GOOD.replace("stage: change", "stage: build"),
    refused: /stage is build, and the run is at the stage change/,
  },
  {
    name: "a next stage that is not among the stage's to edges",
    block: GOOD.replace("next: end", "next: review"),
    refused: /next is review, which the stage change has no edge to: give one of end/,
  },
  {
    name: "empty outputs when the stage declares outputs",
    block: GOOD.replace(/^outputs: .*$/m, "outputs:"),
    refused: /no outputs: the stage change declares them, as: What was changed/,
  },
  { name: "empty outputs when the stage declares none", block: GOOD.replace(/^outputs: .*$/m, "outputs:"), edit: NO_OUTPUTS },
  // The run has moved on to b, so a hand-off is checked against b, not the stage before it.
  {
    name: "at the second stage, a hand-off that names the stage before it",
    block: B_DONE.replace("stage: b", "stage: a"),
    files: twoStages(),
    earlier: [[A_DONE]],
    at: "b",
    good: B_DONE,
    refused: /stage is a, and the run is at the stage b/,
  },
  {
    name: "at the second stage, a next that only the stage before it has",
    block: B_DONE.replace("next: end", "next: b"),
    files: twoStages(),
    earlier: [[A_DONE]],
    at: "b",
    good: B_DONE,
    refused: /next is b, which the stage b has no edge to: give one of end/,
  },
];

for (const row of stageHandoffs) {
  const what = row.refused === undefined ? "records" : "refuses";
  test(`hive handoff ${what} ${row.name}, and the run ends only on an accepted hand-off`, (t) => {
    const blocks = row.refused === undefined ? [row.block] : [row.block, row.good ?? GOOD];
    const s = setup(t, [...(row.earlier ?? []), blocks], { edit: row.edit, files: row.files });
    const run = hiveRun(s);
    const id = onlyRun(s);
    const said = readFileSync(path.join(s.record, "handoff"), "utf8");
    assert.equal(run.code, 0, run.stderr + said);

    const logged = events(s, id);
    if (row.refused === undefined) {
      assert.deepEqual(
        logged.map((event) => event.kind),
        ["start", "stage", "session", "handoff", "end"],
      );
      assert.equal(logged[3]!.outputs, "");
      return;
    }
    assert.match(said, row.refused);
    assert.match(said, /the hand-off was not recorded/);
    assert.deepEqual(
      logged.slice(-3).map((event) => event.kind),
      ["refused", "handoff", "end"],
    );
    const refused = logged.length - 3;
    const reasons = logged[refused]!.reasons as string[];
    assert.ok(reasons.some((reason) => row.refused!.test(reason)), reasons.join("; "));
    // The refusal leaves the run in the stage, with no hand-off, until the good block.
    const state = foldRun(id, readEvents(s.home, id).slice(0, refused + 1))!;
    const at = row.at ?? "change";
    assert.deepEqual({ stage: state.stage, handoff: state.handoff, status: state.status }, { stage: at, handoff: null, status: "running" });
    assert.equal(logged[refused + 1]!.stage, at);
    assert.equal(logged.at(-1)!.outcome, "done");
  });
}
