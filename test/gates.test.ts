import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, SDLC, deliveryEnv, exampleFiles, gitClone, githubClone, loggedEvents, runCli, tempDir, tempHome, writeTree } from "./helpers.ts";
import type { Run, TreeFiles } from "./helpers.ts";
import { isAlive } from "../src/commands/resume.ts";
import { readTree } from "../src/loader/read.ts";
import { resolve } from "../src/loader/resolve.ts";
import { appendEvent, foldRun, makeRun, readEvents } from "../src/store/log.ts";
import type { RunEvent } from "../src/store/log.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");
const ASK = "Add a footer";
const A_DONE = "stage: a\nstatus: done\nnext: b\noutputs: Change footer.html.\nsummary: Planned the change.";
const B_DONE = "stage: b\nstatus: done\nnext: end\noutputs:\nsummary: Made the change.";
const WORKER = readFileSync(path.join(REPO, "examples", "one-stage", "workers", "foreman", "worker.md"), "utf8");
const PLANNER = "---\ndescription: Plans the change.\n---\nYou plan changes.\n";

/** The gate on a, and the one on b, each with the answers it lists. */
const GATES = {
  a: "      gates:\n        plan-review:\n          prompt: Approve the plan?\n          outputs: approve or reject\n          x-hive:\n            answers: [approve, reject]\n",
  b: "      gates:\n        ship:\n          prompt: Ship it?\n          outputs: ship\n          x-hive:\n            answers: [ship]\n",
};

/**
 * The gates on a for the cases of a gate with a when: billing, which opens only
 * when its when holds, declared before plan-review, which opens on every
 * hand-off of done.
 */
const WHEN_GATES =
  "      gates:\n        billing:\n          when: the change touches billing\n          prompt: Approve the billing change?\n" +
  "          outputs: approve or reject\n          x-hive:\n            answers: [approve, reject]\n" +
  GATES.a.replace("      gates:\n", "");

/** Where b's answer changes takes the run: back to a stage, or to end. */
type Back = "a" | "b" | "end";

/**
 * b's gate, review, which takes approve or changes, then the gates `more`
 * gives, and b's edges: on the answer changes, back to the stage `back`, or
 * to end, and otherwise on to end.
 */
function review(back: Back, more = ""): string {
  return (
    "      gates:\n        review:\n          prompt: Ship the change?\n          outputs: approve or changes\n" +
    "          x-hive:\n            answers: [approve, changes]\n" +
    more +
    `      to:\n        - stage: ${back}\n          when: the human asks for changes\n          x-hive: { answer: { review: changes } }\n` +
    "        - stage: end\n          when: otherwise\n"
  );
}

/**
 * A tree of two stages, as start → a → b → end, with a gate on each stage
 * `gated` names, or, for `a-when`, the gates WHEN_GATES gives on a. The
 * foreman runs both, or with `child` set, the planner runs a, as a child run.
 * With `back` set, b has the gate review first, whose answer changes sends the
 * run back to `back`, or to end, followed by its own gate when `gated` names b.
 */
function tree(gated: ("a" | "b" | "a-when")[], child = false, back?: Back): string {
  const gate = (stage: "a" | "b") =>
    stage === "a" && gated.includes("a-when") ? WHEN_GATES : gated.includes(stage) ? GATES[stage] : "";
  return `schemaVersion: "0.1"
name: Gated factory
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
    to: a
  stages:
    a:
      worker: ${child ? "planner" : "foreman"}
      prompt: Plan the change.
      outputs: The plan.
${gate("a")}      to: b
    b:
      worker: foreman
      prompt: Make the change.
${back === undefined ? `${gate("b")}      to: end\n` : review(back, gated.includes("b") ? GATES.b.replace("      gates:\n", "") : "")}`;
}

interface Setup {
  home: string;
  tree: string;
  /** The folder the fake claude records into. */
  record: string;
  env: Record<string, string | undefined>;
}

/**
 * A home with a clone set for the tree's repository, the fake claude, and the
 * two-stage tree with the gates `gated` names, whose a the planner runs with
 * `child` set, and whose b's answer changes sends the run back to `back`, or
 * to end, or the tree `files` in its place. `calls` holds the block of each call of the
 * fake, or the blocks it gives in turn, while hive refuses them. The fake
 * exits after each hand-off, as a session that ends its turn does, unless
 * `wait` is set, when it waits to be stopped. With `github` set, the clone's
 * origin is on GitHub, as a tree that delivers needs, with the fake gh.
 */
function setup(
  t: TestContext,
  calls: (string | string[])[],
  gated: ("a" | "b" | "a-when")[],
  {
    wait = false,
    child = false,
    back = undefined as Back | undefined,
    files = undefined as TreeFiles | undefined,
    github = false,
  } = {},
): Setup {
  const home = tempHome(t);
  const record = tempDir(t);
  // None of the CLAUDE variables of the shell the tests run in, so that only the test's own reach the fake.
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("CLAUDE"));
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(inherited.map((name) => [name, undefined])),
    HIVE_HOME: home,
    HIVE_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: record,
    FAKE_CLAUDE_AFTER_HANDOFF: wait ? "wait" : "exit",
    HIVE_RUN: undefined,
  };
  calls.forEach((blocks, call) =>
    [blocks].flat().forEach((block, n) => (env[`FAKE_CLAUDE_${call + 1}_BLOCK${n === 0 ? "" : `_${n + 1}`}`] = block)),
  );
  if (github) Object.assign(env, deliveryEnv(tempDir(t)));
  const set = runCli(["repo", "set", "johngaynor/hive-ai", (github ? githubClone(t, "hive-ai") : gitClone(t)).path], { env });
  assert.equal(set.code, 0, set.stderr);
  const dir = writeTree(
    t,
    files ?? {
      "factory.yaml": tree(gated, child, back),
      "workers/foreman/worker.md": WORKER,
      "workers/planner/worker.md": child ? PLANNER : undefined,
    },
  );
  return { home, tree: dir, record, env };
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

/** The arguments of the fake's call `call`. */
function argvOf(s: Setup, call: number): string[] {
  return readFileSync(path.join(s.record, `argv.${call}`), "utf8").split("\0").slice(0, -1);
}

/** How many times the fake was called. */
function calls(s: Setup): number {
  const file = path.join(s.record, "count");
  return existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : 0;
}

/** A run's events, each as its kind, with the stage a stage event enters and the mode of a session. */
function kinds(s: Setup, id: string): string[] {
  return loggedEvents(s.home, id).map((event) =>
    event.kind === "stage" ? `stage ${event.stage}` : event.kind === "session" ? `session ${event.mode}` : (event.kind as string),
  );
}

/** The two lines hive prints for a run that waits at the gate. */
function assertWaits(stderr: string, id: string, stage: string, gate: string, prompt: string, answers: string): void {
  assert.match(stderr, new RegExp(`^hive: run ${id} waits at the gate ${gate} of the stage ${stage}: ${prompt.replace("?", "\\?")}$`, "m"));
  assert.match(
    stderr,
    new RegExp(`^hive: answer it with hive answer ${id} ${gate} <answer> \\[<words>\\], where <answer> is ${answers}$`, "m"),
  );
}

test("hive run stops at a gate once its stage hands off, with nothing of the run left running, logs the gate, says how to answer it, and exits 3", (t) => {
  // The session waits once it has handed off, so that hive has to stop it.
  const s = setup(t, [A_DONE], ["a"], { wait: true });
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 3, run.stderr);
  assertWaits(run.stderr, id, "a", "plan-review", "Approve the plan?", "approve or reject");
  assert.deepEqual(kinds(s, id), ["start", "stage a", "session started", "handoff", "gate"]);
  const gate = loggedEvents(s.home, id).at(-1)!;
  assert.deepEqual(
    [gate.stage, gate.gate, gate.prompt, gate.answers],
    ["a", "plan-review", "Approve the plan?", ["approve", "reject"]],
  );
  assert.equal(readFileSync(path.join(s.record, "stopped"), "utf8").trim(), "TERM");
  assert.equal(isAlive(Number(readFileSync(path.join(s.record, "pid.1"), "utf8"))), false);
  assert.equal(calls(s), 1);
  // A session may not run hive answer, nor hive watch, whatever commands its tree allows.
  assert.ok(argvOf(s, 1).includes("--disallowedTools=Bash(hive answer:*),Bash(hive watch:*)"), argvOf(s, 1).join(" "));

  const log = runCli(["log", id], { env: s.env });
  assert.equal(log.code, 0, log.stderr);
  assert.match(log.stdout, /^\S+Z {2}gate {5}plan-review at a: Approve the plan\? Answers: approve or reject$/m);
});

test("hive answer, from another process once hive run has exited, records the answer and carries the run on to the stage the hand-off named, in the foreman's session, to its end", (t) => {
  const s = setup(t, [A_DONE, B_DONE], ["a"]);
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 3, run.stderr);

  const answered = runCli(["answer", id, "plan-review", "approve", "Looks", "good."], { env: s.env });
  assert.equal(answered.code, 0, answered.stderr);
  assert.match(answered.stderr, new RegExp(`^hive: run ${id}: the gate plan-review is answered approve$`, "m"));
  assert.match(answered.stderr, new RegExp(`run ${id} done: Made the change\\.`));
  assert.equal(calls(s), 2);
  const session = argvOf(s, 1).find((arg) => arg.startsWith("--session-id="))!.slice("--session-id=".length);
  assert.ok(argvOf(s, 2).includes(`--resume=${session}`), argvOf(s, 2).join(" "));
  assert.ok(argvOf(s, 2).at(-1)!.startsWith("# The stage b\n"), argvOf(s, 2).at(-1));
  assert.match(argvOf(s, 2).at(-1)!, /answered the gate plan-review of the stage a: approve, which took the run to this stage\. They said: Looks good\./);
  assert.deepEqual(kinds(s, id).slice(4), ["gate", "answer", "resumed", "stage b", "session resumed", "handoff", "end"]);
  const logged = loggedEvents(s.home, id);
  assert.deepEqual(
    [logged[5]!.stage, logged[5]!.gate, logged[5]!.answer, logged[5]!.words],
    ["a", "plan-review", "approve", "Looks good."],
  );
  assert.equal(logged.at(-1)!.outcome, "done");

  const log = runCli(["log", id], { env: s.env });
  assert.match(log.stdout, /^\S+Z {2}answer {3}approve to plan-review at a: Looks good\.$/m);
});

test("hive answer carries the run on to its next gate, and exits 3 there, and the answer to that gate ends the run", (t) => {
  const s = setup(t, [A_DONE, B_DONE], ["a", "b"]);
  const id = (() => {
    const run = hiveRun(s);
    assert.equal(run.code, 3, run.stderr);
    return onlyRun(s);
  })();
  const first = runCli(["answer", id, "plan-review", "approve"], { env: s.env });
  assert.equal(first.code, 3, first.stderr);
  assertWaits(first.stderr, id, "b", "ship", "Ship it?", "ship");
  const second = runCli(["answer", id, "ship", "ship"], { env: s.env });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(calls(s), 2);
  assert.deepEqual(kinds(s, id).slice(4), [
    "gate", "answer", "resumed", "stage b", "session resumed", "handoff", "gate", "answer", "resumed", "end",
  ]);
  assert.equal(loggedEvents(s.home, id)[5]!.words, "");
});

test("a gate on a stage a child run runs stops the run once the child hands off, and the answer carries it on to the foreman's stage", (t) => {
  // The child waits once it has handed off: a child's session is stopped on its hand-off, as nothing resumes it.
  const s = setup(t, [A_DONE, B_DONE], ["a"], { wait: true, child: true });
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 3, run.stderr);
  assertWaits(run.stderr, id, "a", "plan-review", "Approve the plan?", "approve or reject");
  assert.deepEqual(kinds(s, id), ["start", "stage a", "session started", "handoff", "gate"]);
  assert.equal(loggedEvents(s.home, id)[2]!.worker, "planner");
  assert.equal(readFileSync(path.join(s.record, "stopped"), "utf8").trim(), "TERM");
  assert.equal(isAlive(Number(readFileSync(path.join(s.record, "pid.1"), "utf8"))), false);

  s.env.FAKE_CLAUDE_AFTER_HANDOFF = "exit";
  const answered = runCli(["answer", id, "plan-review", "approve"], { env: s.env });
  assert.equal(answered.code, 0, answered.stderr);
  assert.equal(calls(s), 2);
  // The foreman has not run yet, so its session starts here, with the ask.
  assert.ok(argvOf(s, 2).some((arg) => arg.startsWith("--session-id=")), argvOf(s, 2).join(" "));
  assert.deepEqual(kinds(s, id).slice(4), ["gate", "answer", "resumed", "stage b", "session started", "handoff", "end"]);
  assert.equal(loggedEvents(s.home, id)[8]!.worker, "foreman");
});

/** A hand-off of a done at the stage a of the tree with WHEN_GATES, with `gates` as its gates line, or none. */
const whenDone = (gates?: string) => (gates === undefined ? A_DONE : `${A_DONE}\ngates: ${gates}`);

const whenRows: {
  name: string;
  /** The blocks the session gives at a, in turn, while hive refuses them. */
  blocks: string[];
  /** The reason the first block is refused for, or `undefined` when it is recorded. */
  refused?: RegExp;
  /** The gates the run waits at, in turn, each answered approve. */
  asked: string[];
}[] = [
  {
    name: "a hand-off with no gates line",
    blocks: [whenDone(), whenDone("none")],
    refused: /no gates: the stage a has gates that open only when their when holds, billing: give gates: with those whose when holds, comma-separated, or none/,
    asked: ["plan-review"],
  },
  {
    name: "a hand-off that names a gate with no when",
    blocks: [whenDone("plan-review"), whenDone("none")],
    refused: /gates names plan-review, which is not a gate of the stage a with a when: give billing, comma-separated, or none/,
    asked: ["plan-review"],
  },
  {
    name: "a hand-off that names a gate the stage does not have",
    blocks: [whenDone("ship"), whenDone("none")],
    refused: /gates names ship, which is not a gate of the stage a with a when/,
    asked: ["plan-review"],
  },
  { name: "a hand-off that says none", blocks: [whenDone("none")], asked: ["plan-review"] },
  // The gate with a when is declared first, so it is asked first, then the gate with none.
  { name: "a hand-off that names the gate with a when", blocks: [whenDone("billing")], asked: ["billing", "plan-review"] },
];

for (const row of whenRows) {
  test(`a stage with a gate with a when, declared before a gate with none, on ${row.name}: asks each open gate in turn, in the order declared`, (t) => {
    const s = setup(t, [row.blocks, B_DONE], ["a-when"]);
    const run = hiveRun(s);
    const id = onlyRun(s);
    const said = readFileSync(path.join(s.record, "handoff"), "utf8");
    assert.equal(run.code, 3, run.stderr + said);
    // The stage's message names the gate with a when, and the line that says whether it holds.
    const message = argvOf(s, 1).at(-1)!;
    assert.match(message, /^gates: <the gates whose when holds, comma-separated, or none>$/m);
    assert.match(message, /^ {2}- billing: when the change touches billing$/m);

    if (row.refused !== undefined) {
      assert.match(said, row.refused);
      const logged = loggedEvents(s.home, id);
      const refused = logged.findIndex((event) => event.kind === "refused");
      // The refusal leaves the run in the stage, with no hand-off, until the next block.
      const state = foldRun(id, readEvents(s.home, id).slice(0, refused + 1))!;
      assert.deepEqual({ stage: state.stage, handoff: state.handoff, status: state.status }, { stage: "a", handoff: null, status: "running" });
    }

    const prompts: Record<string, string> = { billing: "Approve the billing change?", "plan-review": "Approve the plan?" };
    let waits = run.stderr;
    row.asked.forEach((gate, i) => {
      assertWaits(waits, id, "a", gate, prompts[gate]!, "approve or reject");
      const answered = runCli(["answer", id, gate, "approve", `Words for ${gate}.`], { env: s.env });
      const last = i === row.asked.length - 1;
      assert.equal(answered.code, last ? 0 : 3, answered.stderr);
      waits = answered.stderr;
    });
    // Each open gate was asked once, in turn, at a, and only then did the run go on to b.
    const logged = loggedEvents(s.home, id);
    assert.deepEqual(
      logged.filter((event) => event.kind === "gate" || event.kind === "answer").map((event) => `${event.kind} ${event.gate}`),
      row.asked.flatMap((gate) => [`gate ${gate}`, `answer ${gate}`]),
    );
    assert.deepEqual(kinds(s, id).slice(-5), ["resumed", "stage b", "session resumed", "handoff", "end"]);
    assert.equal(logged.at(-1)!.outcome, "done");
    assert.equal(calls(s), 2);
    // b's session is told every answer that let the run go on, with what the human said to each, in turn.
    const told = argvOf(s, 2).at(-1)!;
    row.asked.forEach((gate, i) => {
      const last = i === row.asked.length - 1;
      assert.match(
        told,
        new RegExp(`^The human answered the gate ${gate} of the stage a: approve, which ${last ? "took the run to this stage" : "passed it"}\\. They said: Words for ${gate}\\.$`, "m"),
      );
    });
    const handoff = logged.find((event) => event.kind === "handoff")!;
    assert.deepEqual(handoff.gates, row.asked.includes("billing") ? ["billing"] : []);

    const log = runCli(["log", id], { env: s.env });
    assert.match(log.stdout, new RegExp(`handoff  done at a, next b, gates ${row.asked.includes("billing") ? "billing" : "none"}: Planned the change\\.`));
  });
}


const sentBack: {
  name: string;
  back: "a" | "b";
  child?: boolean;
  /** The gates the tree has beside review: with b, b's gate ship, declared after review. */
  gated?: "b"[];
  /** The blocks of the fake's calls once it is sent back, after a's and b's. */
  again: string[];
  /** The run's events from its entry on the answer. */
  entered: string[];
}[] = [
  {
    name: "an earlier stage",
    back: "a",
    again: [A_DONE, B_DONE],
    entered: ["stage a", "session resumed", "handoff", "stage b", "session resumed", "handoff", "gate"],
  },
  { name: "the gated stage itself", back: "b", again: [B_DONE], entered: ["stage b", "session resumed", "handoff", "gate"] },
  // The answer ends the asking: ship, the gate declared after review, is not asked before the run goes back.
  {
    name: "the gated stage itself, leaving the stage's next gate unasked",
    back: "b",
    gated: ["b"],
    again: [B_DONE],
    entered: ["stage b", "session resumed", "handoff", "gate"],
  },
  {
    name: "an earlier stage a child run runs",
    back: "a",
    child: true,
    again: [A_DONE, B_DONE],
    entered: ["stage a", "session started", "handoff", "stage b", "session resumed", "handoff", "gate"],
  },
];

for (const row of sentBack) {
  test(`an answer an edge takes sends the run back to ${row.name}, whose session is given what the human said, and hive answer exits 3 when the run waits again`, (t) => {
    const s = setup(t, [A_DONE, B_DONE, ...row.again], row.gated ?? [], { back: row.back, child: row.child });
    const run = hiveRun(s);
    const id = onlyRun(s);
    assert.equal(run.code, 3, run.stderr);
    assertWaits(run.stderr, id, "b", "review", "Ship the change?", "approve or changes");
    // b's session is told that only the answer takes the edge back, which its next may not name.
    assert.match(argvOf(s, 2).at(-1)!, new RegExp(`so next may not name them:\n  - ${row.back}: on the answer changes to the gate review,`));

    const answered = runCli(["answer", id, "review", "changes", "Keep", "the", "old", "footer."], { env: s.env });
    assert.equal(answered.code, 3, answered.stderr);
    assertWaits(answered.stderr, id, "b", "review", "Ship the change?", "approve or changes");
    assert.equal(calls(s), 2 + row.again.length);
    assert.deepEqual(kinds(s, id).slice(7), ["gate", "answer", "resumed", ...row.entered]);
    const message = argvOf(s, 3).at(-1)!;
    assert.ok(message.startsWith(`# The stage ${row.back}\n`), message);
    assert.match(message, /answered the gate review of the stage b: changes, which took the run to this stage\. They said: Keep the old footer\./);
    // b is entered once more, which counts against its cap, and its gate is open again.
    assert.equal(foldRun(id, readEvents(s.home, id))!.entries.b, 2);
  });
}

const passes: {
  name: string;
  /** The gates the tree has beside review: with b, b's gate ship, declared after review. */
  gated: "b"[];
  /** The gates the run waits at after review, each answered with its first answer. */
  then: { gate: string; prompt: string; answers: string }[];
}[] = [
  { name: "the hand-off's next", gated: [], then: [] },
  {
    name: "the next gate the hand-off opened, then the hand-off's next",
    gated: ["b"],
    then: [{ gate: "ship", prompt: "Ship it?", answers: "ship" }],
  },
];

for (const row of passes) {
  test(`an answer that no edge takes passes the gate, and the run goes to ${row.name}`, (t) => {
    const s = setup(t, [A_DONE, B_DONE], row.gated, { back: "a" });
    const run = hiveRun(s);
    const id = onlyRun(s);
    assert.equal(run.code, 3, run.stderr);
    let answered = runCli(["answer", id, "review", "approve", "Ship", "it."], { env: s.env });
    for (const next of row.then) {
      assert.equal(answered.code, 3, answered.stderr);
      assertWaits(answered.stderr, id, "b", next.gate, next.prompt, next.answers);
      answered = runCli(["answer", id, next.gate, next.answers.split(" ")[0]!], { env: s.env });
    }
    assert.equal(answered.code, 0, answered.stderr);
    assert.match(answered.stderr, new RegExp(`run ${id} done: Made the change\\.`));
    assert.equal(calls(s), 2);
    assert.deepEqual(kinds(s, id).slice(7), [
      "gate", "answer", "resumed", ...row.then.flatMap(() => ["gate", "answer", "resumed"]), "end",
    ]);
    assert.equal(loggedEvents(s.home, id).at(-1)!.outcome, "done");
  });
}

/** Why a run ended on b's answer changes, with the words "Not this one.", as a pattern. */
const TURNED_DOWN = "the human answered the gate review of the stage b: changes, which takes the run to end\\. They said: Not this one\\.";

const turnedDown: {
  name: string;
  /** The gates the tree has beside review: with b, b's gate ship, declared after review. */
  gated: "b"[];
}[] = [
  { name: "its only gate", gated: [] },
  // The answer ends the asking: ship, the gate declared after review, is never asked.
  { name: "the first of its gates, leaving the next unasked", gated: ["b"] },
];

for (const row of turnedDown) {
  test(`an answer whose edge goes to end, to ${row.name}, ends the run failed with what the human said, starts no session, and hive answer exits 1`, (t) => {
    const s = setup(t, [A_DONE, B_DONE], row.gated, { back: "end" });
    const run = hiveRun(s);
    const id = onlyRun(s);
    assert.equal(run.code, 3, run.stderr);
    assertWaits(run.stderr, id, "b", "review", "Ship the change?", "approve or changes");

    const answered = runCli(["answer", id, "review", "changes", "Not", "this", "one."], { env: s.env });
    assert.equal(answered.code, 1, answered.stderr);
    assert.match(answered.stderr, new RegExp(`^hive: run ${id} failed: ${TURNED_DOWN}$`, "m"));
    assert.equal(calls(s), 2);
    assert.deepEqual(kinds(s, id).slice(7), ["gate", "answer", "resumed", "end"]);
    const end = loggedEvents(s.home, id).at(-1)!;
    assert.deepEqual([end.outcome, end.exitCode, end.signal], ["failed", null, null]);

    const log = runCli(["log", id], { env: s.env });
    assert.equal(log.code, 0, log.stderr);
    assert.match(
      log.stdout,
      new RegExp(`^\\S+Z {2}answer {3}changes to review at b: Not this one\\.\n\\S+Z {2}resumed .*\n\\S+Z {2}end {6}failed: ${TURNED_DOWN}\n$`, "m"),
    );

    // The run has ended: it no longer waits, and takes no answer or resume.
    const waiting = runCli(["waiting"], { env: s.env });
    assert.equal(waiting.code, 0, waiting.stderr);
    assert.equal(waiting.stdout, "No run waits at a gate.\n");
    for (const args of [["answer", id, "review", "approve"], ["resume", id]]) {
      const again = runCli(args, { env: s.env });
      assert.equal(again.code, 1, again.stderr);
      assert.match(again.stderr, new RegExp(`^hive: run ${id} has ended, as failed`, "m"));
    }
    assert.equal(calls(s), 2);
    assert.deepEqual(kinds(s, id).slice(7), ["gate", "answer", "resumed", "end"]);
  });
}

test("examples/sdlc waits after plan, until an answer of changes sends it back to plan with what the human said and an approval takes it through build and review to its pull request", (t) => {
  const s = setup(t, [SDLC.define, SDLC.plan, SDLC.plan, SDLC.build, SDLC.pass], [], { files: exampleFiles("sdlc"), github: true });
  // build writes the footer, which deliver puts up.
  s.env.FAKE_CLAUDE_4_WRITE = "johngaynor/hive-ai/footer.html";
  const prompt = "Read the Plan. Approve it to build it, or say what to change.";
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 3, run.stderr);
  assertWaits(run.stderr, id, "plan", "approval", prompt, "approve or changes");
  assert.equal(calls(s), 2);
  // plan's session is told that only the human's answer takes the edge back to plan.
  assert.match(argvOf(s, 2).at(-1)!, /so next may not name them:\n  - plan: on the answer changes to the gate approval,/);

  const changes = runCli(["answer", id, "approval", "changes", "Keep", "the", "old", "footer."], { env: s.env });
  assert.equal(changes.code, 3, changes.stderr);
  assertWaits(changes.stderr, id, "plan", "approval", prompt, "approve or changes");
  assert.equal(calls(s), 3);
  // plan is entered again in the foreman's session, resumed, with what the human said.
  const session = argvOf(s, 1).find((arg) => arg.startsWith("--session-id="))!.slice("--session-id=".length);
  assert.ok(argvOf(s, 3).includes(`--resume=${session}`), argvOf(s, 3).join(" "));
  const message = argvOf(s, 3).at(-1)!;
  assert.ok(message.startsWith("# The stage plan\n"), message);
  assert.match(message, /answered the gate approval of the stage plan: changes, which took the run to this stage\. They said: Keep the old footer\./);

  const approved = runCli(["answer", id, "approval", "approve"], { env: s.env });
  assert.equal(approved.code, 3, approved.stderr);
  assert.match(
    approved.stderr,
    new RegExp(`run ${id} waits at the stage deliver for the checks of its pull requests: https://github\\.com/johngaynor/hive-ai/pull/1$`, "m"),
  );
  assert.equal(calls(s), 5);
  assert.deepEqual(kinds(s, id), [
    "start",
    "stage define",
    "session started",
    "handoff",
    "stage plan",
    "session resumed",
    "handoff",
    "gate",
    "answer",
    "resumed",
    "stage plan",
    "session resumed",
    "handoff",
    "gate",
    "answer",
    "resumed",
    "stage build",
    "session resumed",
    "handoff",
    "stage review",
    "session started",
    "handoff",
    "stage deliver",
    "pulls",
  ]);
});

/** A pid no process has: that of a process that has run and exited. */
function deadPid(): number {
  return spawnSync("true").pid!;
}

const at = "2026-12-11T10:01:00.000Z";
const SESSION = "0b6c1a52-7a43-4c39-9b6e-4f1d3c2a9e10";
const ENTERED: RunEvent[] = [
  { kind: "stage", at, stage: "a" },
  { kind: "session", at, worker: "foreman", session: SESSION, mode: "started", pid: deadPid() },
];
const HANDED_OFF: RunEvent[] = [
  ...ENTERED,
  { kind: "handoff", at, status: "done", stage: "a", next: "b", outputs: "The plan.", summary: "Planned the change." },
];
const WAITING: RunEvent[] = [
  ...HANDED_OFF,
  { kind: "gate", at, stage: "a", gate: "plan-review", prompt: "Approve the plan?", answers: ["approve", "reject"] },
];
const ANSWERED: RunEvent[] = [...WAITING, { kind: "answer", at, stage: "a", gate: "plan-review", answer: "approve", words: "" }];

/**
 * A run of the gated tree in a new home, made by setup with `options`, logged
 * as `after` says, after a start whose hive is no longer running.
 */
function loggedRun(
  t: TestContext,
  after: RunEvent[],
  calls: string[] = [],
  options: Parameters<typeof setup>[3] = {},
): { s: Setup; id: string } {
  const s = setup(t, calls, ["a"], options);
  return { s, id: logRun(s, after) };
}

/** Logs a run of the setup's tree in its home, as loggedRun does, with its id from `now`, and gives its id. */
function logRun(s: Setup, after: RunEvent[], now: Date = new Date()): string {
  const resolved = resolve(readTree(s.tree));
  assert.ok(resolved.ok);
  const run = makeRun(s.home, now);
  appendEvent(run.dir, { kind: "start", at, tree: s.tree, ask: ASK, factory: resolved.factory, repositories: [], pid: deadPid() });
  for (const event of after) appendEvent(run.dir, event);
  return run.id;
}

/** A run that handed off a with `outputs`, and waits at its gate since `since`. */
function waitingSince(since: string, outputs: string): RunEvent[] {
  return [
    ...ENTERED,
    { kind: "handoff", at, status: "done", stage: "a", next: "b", outputs, summary: "Planned the change." },
    { kind: "gate", at: since, stage: "a", gate: "plan-review", prompt: "Approve the plan?", answers: ["approve", "reject"] },
  ];
}

test("hive waiting lists each run that waits at a gate, oldest first, with what it asks, what its stage returned and the answers it takes, and skips a run whose log can't be read", (t) => {
  const s = setup(t, [], ["a"]);
  // The run started first waits since later, so that the list goes by its gate, not by its start.
  const later = logRun(s, waitingSince("2026-12-11T10:05:00.000Z", "Change footer.html."), new Date("2026-12-11T09:00:00Z"));
  const older = logRun(s, waitingSince("2026-12-11T10:02:00.000Z", ""), new Date("2026-12-11T09:30:00Z"));
  logRun(s, [
    ...ANSWERED,
    { kind: "stage", at, stage: "b" },
    { kind: "handoff", at, status: "done", stage: "b", next: "end", outputs: "", summary: "Made the change." },
    { kind: "end", at, outcome: "done", reason: "handoff", exitCode: 0, signal: null },
  ]);
  const entry = (id: string, since: string, returned: string) => [
    `${id}  waits at the gate plan-review of the stage a, since ${since}`,
    "  asks:      Approve the plan?",
    `  returned:  ${returned}`,
    "  answers:   approve or reject",
    `  answer it: hive answer ${id} plan-review <answer> [<words>]`,
  ];
  const expected = [
    ...entry(older, "2026-12-11T10:02:00.000Z", "no outputs"),
    "",
    ...entry(later, "2026-12-11T10:05:00.000Z", "Change footer.html."),
    "",
  ].join("\n");

  const listed = runCli(["waiting"], { env: s.env });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout, expected);
  assert.equal(listed.stderr, "");

  const bad = path.join(s.home, "runs", "20261211T080000Z-ffff");
  mkdirSync(bad);
  writeFileSync(path.join(bad, "log.jsonl"), "not an event\n");
  const skipped = runCli(["waiting"], { env: s.env });
  assert.equal(skipped.code, 1, skipped.stderr);
  assert.equal(skipped.stdout, expected);
  assert.match(skipped.stderr, /^hive: run 20261211T080000Z-ffff was skipped, since its log can't be read: .*log\.jsonl:1: not an event hive can read$/m);
});

test("hive waiting says that no run waits, in a home with no runs, and exits 0", (t) => {
  const listed = runCli(["waiting"], { env: { HIVE_HOME: tempHome(t) } });
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stdout, "No run waits at a gate.\n");
  assert.equal(listed.stderr, "");
});

const refusals: {
  name: string;
  after?: RunEvent[];
  unknown?: boolean;
  args?: string[];
  inSession?: boolean;
  reason: (id: string) => RegExp;
}[] = [
  {
    name: "an answer the gate does not list",
    after: WAITING,
    args: ["plan-review", "maybe"],
    reason: () => /^hive: the gate plan-review takes approve or reject, not maybe$/m,
  },
  { name: "a run that does not exist", unknown: true, reason: (id) => new RegExp(`^hive: no run ${id} in `, "m") },
  {
    name: "a run that has ended",
    after: [...ENTERED, { kind: "end", at, outcome: "failed", reason: "the session exited without a hand-off", exitCode: 1, signal: null }],
    reason: (id) => new RegExp(`^hive: run ${id} has ended, as failed$`, "m"),
  },
  {
    name: "a run that waits at no gate",
    after: ENTERED,
    reason: (id) => new RegExp(`^hive: run ${id} waits at no gate: it is at work on the stage a$`, "m"),
  },
  {
    name: "a gate the run does not wait at",
    after: WAITING,
    args: ["ship", "ship"],
    reason: (id) => new RegExp(`^hive: run ${id} waits at the gate plan-review of the stage a, not ship$`, "m"),
  },
  {
    name: "a gate already answered",
    after: ANSWERED,
    reason: () => /^hive: the gate plan-review of the stage a has been answered already, as approve$/m,
  },
  {
    name: "an answer given from inside a run's session",
    after: WAITING,
    inSession: true,
    reason: () => /^hive: hive answer takes a human's answer, and HIVE_RUN says it was run from inside a run's session$/m,
  },
];

for (const row of refusals) {
  test(`hive answer refuses ${row.name}, saying why, and leaves the log as it was`, (t) => {
    const { s, id } = row.unknown ? { s: setup(t, [], ["a"]), id: "20261211T100000Z-abcd" } : loggedRun(t, row.after ?? []);
    const file = path.join(s.home, "runs", id, "log.jsonl");
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    const env = row.inSession ? { ...s.env, HIVE_RUN: id } : s.env;
    const answered = runCli(["answer", id, ...(row.args ?? ["plan-review", "approve"])], { env });
    assert.equal(answered.code, 1, answered.stderr);
    assert.match(answered.stderr, row.reason(id));
    assert.match(answered.stderr, /^hive: nothing was recorded$/m);
    assert.equal(existsSync(file) ? readFileSync(file, "utf8") : null, before);
    if (!row.unknown) assert.deepEqual(readdirSync(path.join(s.home, "runs", id)), ["log.jsonl"]);
    assert.equal(calls(s), 0);
  });
}

test("hive resume puts a run killed after its gated stage handed off, before its gate was logged, at the gate", (t) => {
  const { s, id } = loggedRun(t, HANDED_OFF);
  const resumed = runCli(["resume", id], { env: s.env });
  assert.equal(resumed.code, 3, resumed.stderr);
  assertWaits(resumed.stderr, id, "a", "plan-review", "Approve the plan?", "approve or reject");
  assert.deepEqual(kinds(s, id).slice(4), ["resumed", "gate"]);
  assert.equal(calls(s), 0);
});

test("hive resume carries on a run whose answer was logged but which did not go on, to the stage the hand-off named", (t) => {
  const { s, id } = loggedRun(t, ANSWERED, [B_DONE]);
  const resumed = runCli(["resume", id], { env: s.env });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.ok(argvOf(s, 1).includes(`--resume=${SESSION}`), argvOf(s, 1).join(" "));
  assert.deepEqual(kinds(s, id).slice(6), ["resumed", "stage b", "session resumed", "handoff", "end"]);
});

const endedOnAnswer: {
  name: string;
  /** What the answer's event holds besides its gate and answer. */
  answer: Record<string, unknown>;
  code: number;
  outcome: string;
  /** The end's reason, as a pattern. */
  reason: string;
}[] = [
  {
    name: "ends a run failed, starting no session, when the answer logged takes an edge to end",
    answer: { words: "Not this one." },
    code: 1,
    outcome: "failed",
    reason: TURNED_DOWN,
  },
  {
    // A trial killed between its suite's answer and its end, which a human picks up.
    name: "ends a benchmark's trial done, starting no session, when its suite's answer logged takes an edge to end",
    answer: { words: "given by the benchmark suite footer", by: "suite" },
    code: 0,
    outcome: "done",
    reason:
      "the trial ends at the gate review of the stage b, where its benchmark suite answered changes, whose edge goes to end, and is judged on its work so far",
  },
];

for (const row of endedOnAnswer) {
  test(`hive resume ${row.name} and the run's end was not logged`, (t) => {
    const { s, id } = loggedRun(
      t,
      [
        ...ANSWERED,
        { kind: "resumed", at, pid: deadPid() },
        { kind: "stage", at, stage: "b" },
        { kind: "session", at, worker: "foreman", session: SESSION, mode: "resumed", pid: deadPid() },
        { kind: "handoff", at, status: "done", stage: "b", next: "end", outputs: "", summary: "Made the change." },
        { kind: "gate", at, stage: "b", gate: "review", prompt: "Ship the change?", answers: ["approve", "changes"] },
        { kind: "answer", at, stage: "b", gate: "review", answer: "changes", ...row.answer } as RunEvent,
      ],
      [],
      { back: "end" },
    );
    const resumed = runCli(["resume", id], { env: s.env });
    assert.equal(resumed.code, row.code, resumed.stderr);
    assert.match(resumed.stderr, new RegExp(`^hive: run ${id} ${row.outcome}: ${row.reason}$`, "m"));
    assert.equal(calls(s), 0);
    assert.deepEqual(kinds(s, id).slice(-3), ["answer", "resumed", "end"]);
    const end = loggedEvents(s.home, id).at(-1)!;
    assert.deepEqual([end.outcome, end.exitCode, end.signal], [row.outcome, null, null]);
    assert.match(end.reason as string, new RegExp(`^${row.reason}$`));
  });
}
