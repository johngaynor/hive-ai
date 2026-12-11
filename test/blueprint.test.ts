import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, gitClone, runCli, startCli, tempDir, tempHome, waitFor, writeTree } from "./helpers.ts";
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

// hive passes an interrupt, a terminate or a hangup on to the session. Once a stage has handed off to another, the run stops
// there, and hive resume goes on to the stage the hand-off names, without resuming the stage that handed off.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`hive run sent ${signal} after a stage hands off to another stops the run, and hive resume enters the next stage`, async (t) => {
    const s = setup(t, [[A_DONE], [B_DONE]], { files: twoStages() });
    // The session waits once it has handed off, so that the signal comes while hive waits for it to end its turn.
    s.env.FAKE_CLAUDE_AFTER_HANDOFF = "wait";
    const started = startCli(["run", s.tree, ASK], { env: s.env });
    const handoff = path.join(s.record, "handoff");
    await waitFor(() => existsSync(handoff) && /recorded the hand-off/.test(readFileSync(handoff, "utf8")), "a's hand-off");
    started.child.kill(signal);
    const run = await started.done;
    const id = onlyRun(s);
    assert.equal(run.code, 1, run.stderr);
    assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), "1");
    const logged = events(s, id);
    assert.deepEqual(
      logged.map((event) => event.kind),
      ["start", "stage", "session", "handoff", "stopped"],
    );
    assert.deepEqual([logged[4]!.signal, logged[4]!.stage], [signal, "a"]);
    assert.match(run.stderr, new RegExp(`run ${id} stopped on ${signal} at the stage a: pick it up with hive resume ${id}$`, "m"));

    const resumed = runCli(["resume", id], { env: s.env });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), "2");
    assert.ok(argvOf(s, 2).at(-1)!.startsWith("# The stage b\n"), argvOf(s, 2).at(-1));
    assert.deepEqual(
      events(s, id).slice(5).map((event) => (event.kind === "stage" ? `stage ${event.stage}` : event.kind)),
      ["resumed", "stage b", "session", "handoff", "end"],
    );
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
  /** Whether the stage has a gate, which the good block stops the run at, rather than ending it. */
  gated?: boolean;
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
  // Only the human's answer to b's gate takes b's edge back to a, so a session can't route around it.
  {
    name: "a next that only an answer's edge leads to",
    block: B_DONE.replace("next: end", "next: a"),
    files: twoStages(
      "b",
      "\n        - stage: a\n          when: the human asks for changes\n          x-hive: { answer: { review: changes } }\n" +
        "        - stage: end\n          when: otherwise\n" +
        "      gates:\n        review:\n          prompt: Ship it?\n          outputs: approve or changes\n" +
        "          x-hive:\n            answers: [approve, changes]\n",
    ),
    earlier: [[A_DONE]],
    at: "b",
    good: B_DONE,
    refused: /next is a, which only the human's answer to the gate review takes: give one of end/,
    gated: true,
  },
];

for (const row of stageHandoffs) {
  const what = row.refused === undefined ? "records" : "refuses";
  test(`hive handoff ${what} ${row.name}, and the run ${row.gated ? "goes on" : "ends"} only on an accepted hand-off`, (t) => {
    const blocks = row.refused === undefined ? [row.block] : [row.block, row.good ?? GOOD];
    const s = setup(t, [...(row.earlier ?? []), blocks], { edit: row.edit, files: row.files });
    const run = hiveRun(s);
    const id = onlyRun(s);
    const said = readFileSync(path.join(s.record, "handoff"), "utf8");
    assert.equal(run.code, row.gated ? 3 : 0, run.stderr + said);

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
      ["refused", "handoff", row.gated ? "gate" : "end"],
    );
    const refused = logged.length - 3;
    const reasons = logged[refused]!.reasons as string[];
    assert.ok(reasons.some((reason) => row.refused!.test(reason)), reasons.join("; "));
    // The refusal leaves the run in the stage, with no hand-off, until the good block.
    const state = foldRun(id, readEvents(s.home, id).slice(0, refused + 1))!;
    const at = row.at ?? "change";
    assert.deepEqual({ stage: state.stage, handoff: state.handoff, status: state.status }, { stage: at, handoff: null, status: "running" });
    assert.equal(logged[refused + 1]!.stage, at);
    if (!row.gated) assert.equal(logged.at(-1)!.outcome, "done");
  });
}

/** A tree of three stages, as start → a → b → c → end, whose b the reviewer runs, with its own prompt, model and inputs. */
function childStage(): TreeFiles {
  return {
    "factory.yaml": `schemaVersion: "0.1"
name: Child-run factory
repositories:
  - owner: johngaynor
    name: hive-ai
  - owner: johngaynor
    name: ocnus
    deferred: true
workerDefaults:
  harness:
    type: claude-code
    model: ""
blueprint:
  worker: foreman
  start:
    to: a
  stages:
    a:
      worker: foreman
      prompt: Plan the change.
      outputs: The plan.
      to: b
    b:
      worker: reviewer
      prompt: Review the change.
      inputs: The plan a handed off.
      outputs: What the review found.
      to: c
    c:
      worker: foreman
      prompt: Make the change.
      to: end
`,
    "workers/foreman/worker.md": readFileSync(path.join(EXAMPLE, "workers/foreman/worker.md"), "utf8"),
    "workers/reviewer/worker.md":
      "---\nharness:\n  type: claude-code\n  model: claude-review-model\nrequiredRepos:\n  - owner: johngaynor\n    name: ocnus\n---\nYou review changes with fresh eyes.\n",
  };
}

const B_REVIEWED = "stage: b\nstatus: done\nnext: c\noutputs: The plan holds.\nsummary: Reviewed the plan.";
const C_DONE = "stage: c\nstatus: done\nnext: end\noutputs:\nsummary: Made the change.";

test("hive run runs a stage another worker runs as a child run, in a fresh session of that worker, whose hand-off moves the run on", (t) => {
  const s = setup(t, [[A_DONE], [B_REVIEWED], [C_DONE]], { files: childStage() });
  // The reviewer requires the deferred johngaynor/ocnus, which the run prepares beside the foreman's.
  const ocnus = gitClone(t);
  const set = runCli(["repo", "set", "johngaynor/ocnus", ocnus.path], { env: s.env });
  assert.equal(set.code, 0, set.stderr);
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 0, run.stderr + readFileSync(path.join(s.record, "handoff"), "utf8"));
  assert.match(run.stderr, new RegExp(`run ${id} done: Made the change\\.`));
  assert.match(run.stderr, /the worker reviewer is at work on the stage b, as a child run, in /);
  assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), "3");
  assert.ok(existsSync(path.join(s.home, "runs", id, "work", "johngaynor", "ocnus", "README.md")));

  const [first, second, third] = [argvOf(s, 1), argvOf(s, 2), argvOf(s, 3)];
  const foremanId = first.find((arg) => arg.startsWith("--session-id="))!.slice("--session-id=".length);
  // The child: the reviewer's prompt, with the general rules for handing off, its model, and a session of its own.
  const childId = second.find((arg) => arg.startsWith("--session-id="))?.slice("--session-id=".length);
  assert.match(childId ?? "", UUID, second.join(" "));
  assert.notEqual(childId, foremanId);
  assert.equal(second.some((arg) => arg.startsWith("--resume")), false);
  assert.ok(second[0]!.startsWith("--append-system-prompt=You review changes with fresh eyes.\n"), second[0]);
  assert.ok(second[0]!.includes(`hive handoff ${id} <<'EOF'`), second[0]);
  assert.match(second[0]!, /This session runs stages of this factory's blueprint/);
  assert.ok(second.includes("--model=claude-review-model"), second.join(" "));
  assert.ok(second.includes("--allowedTools=Bash(hive handoff:*)"), second.join(" "));
  assert.equal(readFileSync(path.join(s.record, "cwd.2"), "utf8"), readFileSync(path.join(s.record, "cwd.1"), "utf8"));
  const env2 = readFileSync(path.join(s.record, "env.2"), "utf8").split("\n");
  assert.ok(env2.includes(`HIVE_RUN=${id}`));

  // Its message: b's part, b's inputs, the ask, and what a handed off.
  const m2 = second.at(-1)!;
  assert.ok(m2.startsWith("# The stage b\n"), m2);
  assert.ok(m2.includes("Review the change.") && /^next: c$/m.test(m2), m2);
  assert.ok(m2.includes("The plan a handed off."), m2);
  assert.ok(m2.includes(`The ask:\n\n${ASK}`), m2);
  assert.ok(m2.includes("Change footer.html.") && m2.includes("Planned the change."), m2);
  assert.ok(m2.indexOf("Review the change.") < m2.indexOf("The plan a handed off."), m2);
  assert.ok(m2.indexOf("The plan a handed off.") < m2.indexOf("The ask:"), m2);
  assert.ok(m2.indexOf("The ask:") < m2.indexOf("Planned the change."), m2);

  const logged = events(s, id);
  assert.deepEqual(
    logged.map((event) => (event.kind === "stage" ? `stage ${event.stage}` : event.kind === "session" ? `session ${event.worker} ${event.mode}` : event.kind)),
    ["start", "stage a", "session foreman started", "handoff", "stage b", "session reviewer started", "handoff", "stage c", "session foreman resumed", "handoff", "end"],
  );
  assert.deepEqual([logged[5]!.session, logged[6]!.stage, logged[6]!.next], [childId, "b", "c"]);
  assert.equal(foldRun(id, readEvents(s.home, id))!.session, foremanId);

  // Back to the foreman: its session is resumed, and told first what b handed off.
  assert.ok(third.includes(`--resume=${foremanId}`), third.join(" "));
  assert.equal(third[0], first[0]);
  const m3 = third.at(-1)!;
  assert.ok(m3.startsWith("# Handed off since this session last ran\n"), m3);
  assert.ok(m3.includes("The plan holds.") && m3.includes("Reviewed the plan."), m3);
  assert.ok(!m3.includes("Planned the change.") && !m3.includes("The ask:"), m3);
  assert.ok(m3.indexOf("Reviewed the plan.") < m3.indexOf("# The stage c\n"), m3);

  // hive log shows the child's session with its worker, then its hand-off.
  const log = runCli(["log", id], { env: s.env });
  assert.equal(log.code, 0, log.stderr);
  const lines = log.stdout.trimEnd().split("\n");
  assert.match(lines[5]!, new RegExp(`^\\S+Z {2}session {2}reviewer started ${childId}$`));
  assert.match(lines[6]!, /^\S+Z {2}handoff {2}done at b, next c: Reviewed the plan\. Outputs: The plan holds\.$/);
  assert.match(lines[8]!, new RegExp(`^\\S+Z {2}session {2}foreman resumed ${foremanId}$`));
});

/** The files of the example tree `name`, by their paths in it. */
function exampleFiles(name: string): TreeFiles {
  const root = path.join(REPO, "examples", name);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(
    files.map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(root, file), readFileSync(file, "utf8")];
    }),
  );
}

const SDLC = {
  define: "stage: define\nstatus: done\nnext: plan\noutputs: Why: a footer. Done when: the page has a footer.\nsummary: Wrote the Specification.",
  plan: "stage: plan\nstatus: done\nnext: build\noutputs: Approach: add footer.html. Tests: a page test.\nsummary: Wrote the Plan.",
  build: "stage: build\nstatus: done\nnext: review\noutputs: Added footer.html and its test, and npm test passed.\nsummary: Built the footer.",
  sendBack: "stage: review\nstatus: done\nnext: build\noutputs: Not met: the page test does not check the footer's text.\nsummary: Sent the footer back to build.",
  rebuild: "stage: build\nstatus: done\nnext: review\noutputs: The page test checks the footer's text, and npm test passed.\nsummary: Fixed the page test.",
  pass: "stage: review\nstatus: done\nnext: end\noutputs: Every Done when item is met, and no defect found.\nsummary: The footer passed review.",
};

test("hive run runs examples/sdlc to end through a send-back from review, run by the reviewer as a child run, to build", (t) => {
  const s = setup(t, [[SDLC.define], [SDLC.plan], [SDLC.build], [SDLC.sendBack], [SDLC.rebuild], [SDLC.pass]], {
    files: exampleFiles("sdlc"),
  });
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 0, run.stderr + readFileSync(path.join(s.record, "handoff"), "utf8"));
  assert.match(run.stderr, new RegExp(`run ${id} done: The footer passed review\\.`));
  assert.equal(readFileSync(path.join(s.record, "count"), "utf8").trim(), "6");
  assert.equal(events(s, id).at(-1)!.outcome, "done");

  // hive log shows build and review each entered twice, and each entry of review in a fresh session of the reviewer.
  const log = runCli(["log", id], { env: s.env });
  assert.equal(log.code, 0, log.stderr);
  const entries = log.stdout
    .trimEnd()
    .split("\n")
    .map((line) => /^\S+Z {2}(stage|session) {2,}(\S+)(?: (\S+) (\S+))?$/.exec(line))
    .filter((match) => match !== null)
    .map((match) => (match[1] === "stage" ? `stage ${match[2]}` : `session ${match[2]} ${match[3]}`));
  assert.deepEqual(entries, [
    "stage define",
    "session foreman started",
    "stage plan",
    "session foreman resumed",
    "stage build",
    "session foreman resumed",
    "stage review",
    "session reviewer started",
    "stage build",
    "session foreman resumed",
    "stage review",
    "session reviewer started",
  ]);
  const reviews = [argvOf(s, 4), argvOf(s, 6)].map((argv) => argv.find((arg) => arg.startsWith("--session-id="))!);
  assert.notEqual(reviews[0], reviews[1]);
  assert.notEqual(reviews[0], argvOf(s, 1).find((arg) => arg.startsWith("--session-id=")));
  assert.match(log.stdout, /handoff {2}done at review, next build: Sent the footer back to build\./);
});
