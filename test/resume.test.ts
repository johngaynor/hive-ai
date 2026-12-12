import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  REPO,
  gitClone,
  loggedEvents,
  runCli,
  startCli,
  tempDir,
  tempHome,
  waitFor,
  waitForEvent,
  writeTree,
} from "./helpers.ts";
import { PICKED_UP } from "../src/blueprint.ts";
import { claimPickup, isAlive, takePickup } from "../src/commands/resume.ts";
import { readTree } from "../src/loader/read.ts";
import { resolve } from "../src/loader/resolve.ts";
import type { ResolvedFactory } from "../src/model.ts";
import { appendEvent, makeRun } from "../src/store/log.ts";
import type { RunEvent, StartEvent } from "../src/store/log.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");
const ASK = "Add a footer";
const A_DONE = "stage: a\nstatus: done\nnext: b\noutputs: Change footer.html.\nsummary: Planned the change.";
const B_DONE = "stage: b\nstatus: done\nnext: end\noutputs:\nsummary: Made the change.";

/** A tree of two stages, as start → a → b → end, the foreman's or, with `reviewer` set, b the reviewer's, or with no blueprint. */
function tree(blueprint = true, reviewer = false): string {
  const stages = `blueprint:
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
      worker: ${reviewer ? "reviewer" : "foreman"}
      prompt: Make the change.
      to: end
`;
  return `schemaVersion: "0.1"
name: Two-stage factory
repositories:
  - owner: johngaynor
    name: hive-ai
workerDefaults:
  harness:
    type: claude-code
    model: ""
${blueprint ? stages : ""}`;
}

const WORKER = readFileSync(path.join(REPO, "examples", "one-stage", "workers", "foreman", "worker.md"), "utf8");
const REVIEWER = "---\ndescription: Reviews a change.\n---\nYou review changes with fresh eyes.\n";

interface Setup {
  home: string;
  tree: string;
  /** The folder the fake claude records into. */
  record: string;
  env: Record<string, string | undefined>;
}

/**
 * A home with a clone set for the tree's repository, the fake claude, and the
 * two-stage tree. `calls` holds the block of each call of the fake, or `null`
 * for a call that waits, without handing off, until it is killed. The fake
 * exits after each hand-off, as a session that ends its turn does. With
 * `reviewer` set, b is run by the reviewer, as a child run.
 */
function setup(t: TestContext, calls: (string | null)[], blueprint = true, reviewer = false): Setup {
  const home = tempHome(t);
  const record = tempDir(t);
  // None of the CLAUDE variables of the shell the tests run in, so that only the test's own reach the fake.
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("CLAUDE"));
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(inherited.map((name) => [name, undefined])),
    HIVE_HOME: home,
    HIVE_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: record,
    FAKE_CLAUDE_AFTER_HANDOFF: "exit",
  };
  calls.forEach((block, call) => {
    if (block === null) env[`FAKE_CLAUDE_${call + 1}_WAIT`] = "1";
    else env[`FAKE_CLAUDE_${call + 1}_BLOCK`] = block;
  });
  const set = runCli(["repo", "set", "johngaynor/hive-ai", gitClone(t).path], { env });
  assert.equal(set.code, 0, set.stderr);
  const dir = writeTree(t, {
    "factory.yaml": tree(blueprint, reviewer),
    "workers/foreman/worker.md": WORKER,
    "workers/reviewer/worker.md": reviewer ? REVIEWER : undefined,
  });
  return { home, tree: dir, record, env };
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

/**
 * Starts hive run on the tree, and waits for the fake's call 2, which waits, in b, to write its pid, once the
 * run has logged b's session: the foreman's, resumed, or that of the worker `child` names, started.
 */
async function runUntilB(s: Setup, child?: string): Promise<{ started: ReturnType<typeof startCli>; id: string; fake: number }> {
  const started = startCli(["run", s.tree, ASK], { env: s.env });
  const id = await waitForEvent(
    s.home,
    (event) => event.kind === "session" && (child === undefined ? event.mode === "resumed" : event.worker === child),
  );
  const pidFile = path.join(s.record, "pid.2");
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), "the fake's pid in b");
  return { started, id, fake: Number(readFileSync(pidFile, "utf8").trim()) };
}

/** The session id the fake's call 1 was started with. */
function sessionOf(s: Setup): string {
  return argvOf(s, 1).find((arg) => arg.startsWith("--session-id="))!.slice("--session-id=".length);
}

test("hive resume picks up a run whose hive run was killed in b, resumes the foreman's session there, and ends the run, without reading the tree again", async (t) => {
  const s = setup(t, [A_DONE, null, B_DONE]);
  const { started, id, fake } = await runUntilB(s);
  started.child.kill("SIGKILL");
  process.kill(fake, "SIGKILL");
  await started.done;
  await waitFor(() => !isAlive(fake), "the killed fake to be gone");
  assert.deepEqual(kinds(s, id), ["start", "stage a", "session started", "handoff", "stage b", "session resumed"]);

  // A tree changed, and broken, after the run started changes nothing: the run works from its log.
  writeFileSync(path.join(s.tree, "factory.yaml"), "{ this is not a factory\n");

  const resumed = runCli(["resume", id], { env: s.env });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stderr, new RegExp(`^hive: run ${id}: picked up at the stage b$`, "m"));
  assert.match(resumed.stderr, new RegExp(`run ${id} done: Made the change\\.`));
  assert.equal(calls(s), 3);
  const third = argvOf(s, 3);
  assert.ok(third.includes(`--resume=${sessionOf(s)}`), third.join(" "));
  // The system prompt is the one the run started with.
  assert.equal(third[0], argvOf(s, 1)[0]);
  const message = third.at(-1)!;
  assert.ok(message.startsWith(`${PICKED_UP}\n\n# The stage b\n`), message);
  assert.ok(message.includes("Make the change.") && !message.includes("The ask:"), message);
  assert.equal(readFileSync(path.join(s.record, "cwd.3"), "utf8"), readFileSync(path.join(s.record, "cwd.1"), "utf8"));

  assert.deepEqual(kinds(s, id).slice(6), ["resumed", "session resumed", "handoff", "end"]);
  const logged = loggedEvents(s.home, id);
  assert.equal(logged[9]!.outcome, "done");
  assert.equal(typeof logged[6]!.pid, "number");
  const log = runCli(["log", id], { env: s.env });
  assert.equal(log.code, 0, log.stderr);
  assert.match(log.stdout, new RegExp(`^\\S+Z {2}resumed {2}by hive resume, pid ${logged[6]!.pid}$`, "m"));
});

test("hive resume picks up a run whose hive run was killed in a child stage with a fresh session of that stage's worker", async (t) => {
  const s = setup(t, [A_DONE, null, B_DONE], true, true);
  const { started, id, fake } = await runUntilB(s, "reviewer");
  started.child.kill("SIGKILL");
  process.kill(fake, "SIGKILL");
  await started.done;
  await waitFor(() => !isAlive(fake), "the killed fake to be gone");
  assert.deepEqual(kinds(s, id), ["start", "stage a", "session started", "handoff", "stage b", "session started"]);

  const resumed = runCli(["resume", id], { env: s.env });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.match(resumed.stderr, new RegExp(`^hive: run ${id}: picked up at the stage b$`, "m"));
  assert.match(resumed.stderr, new RegExp(`run ${id} done: Made the change\\.`));
  assert.equal(calls(s), 3);
  const [second, third] = [argvOf(s, 2), argvOf(s, 3)];
  // A fresh session of the reviewer: its prompt, a new id, and nothing resumed.
  assert.ok(third[0]!.startsWith("--append-system-prompt=You review changes with fresh eyes.\n"), third[0]);
  const idOf = (argv: string[]) => argv.find((arg) => arg.startsWith("--session-id="))?.slice("--session-id=".length);
  const fresh = idOf(third);
  assert.ok(fresh !== undefined && fresh !== idOf(second) && fresh !== sessionOf(s), third.join(" "));
  assert.equal(third.some((arg) => arg.startsWith("--resume")), false, third.join(" "));
  // Its message is the child's, given anew, not that of a session picked up partway.
  const message = third.at(-1)!;
  assert.ok(message.startsWith("# The stage b\n"), message);
  assert.ok(!message.includes(PICKED_UP) && message.includes(`The ask:\n\n${ASK}`) && message.includes("Planned the change."), message);

  assert.deepEqual(kinds(s, id).slice(6), ["resumed", "session started", "handoff", "end"]);
  const logged = loggedEvents(s.home, id);
  assert.deepEqual([logged[7]!.worker, logged[7]!.session], ["reviewer", fresh]);
  assert.equal(logged[9]!.outcome, "done");
});

/** A pid no process has: that of a process that has run and exited. */
function deadPid(): number {
  return spawnSync("true").pid!;
}

/**
 * A run of the tree in a new home, logged as `after` says, after a start whose
 * hive is no longer running, and whose model is the tree's as `logged` gives it.
 */
function loggedRun(
  t: TestContext,
  blueprint: boolean,
  after: (factory: ResolvedFactory) => RunEvent[],
  start: Partial<StartEvent> = {},
  logged: (factory: ResolvedFactory) => ResolvedFactory = (factory) => factory,
) {
  const s = setup(t, [], blueprint);
  const resolved = resolve(readTree(s.tree));
  assert.ok(resolved.ok);
  const run = makeRun(s.home);
  const at = "2026-12-11T10:00:00.000Z";
  const factory = logged(resolved.factory);
  appendEvent(run.dir, { kind: "start", at, tree: s.tree, ask: ASK, factory, repositories: [], pid: deadPid(), ...start });
  for (const event of after(resolved.factory)) appendEvent(run.dir, event);
  return { s, id: run.id };
}

const at = "2026-12-11T10:01:00.000Z";
const SESSION = "0b6c1a52-7a43-4c39-9b6e-4f1d3c2a9e10";
const handoff = (stage: string, next: string, summary: string): RunEvent => ({ kind: "handoff", at, status: "done", stage, next, outputs: "", summary });
const session = (mode: "started" | "resumed", pid = deadPid()): RunEvent => ({ kind: "session", at, worker: "foreman", session: SESSION, mode, pid });

/**
 * The model as a hive before gates logged it, with no `answer` on its edges
 * and no `answers` on its gates.
 */
function beforeGates(factory: ResolvedFactory): ResolvedFactory {
  return JSON.parse(JSON.stringify(factory), (key, value) => (key === "answer" || key === "answers" ? undefined : value));
}

const lastHandoffs: { name: string; logged?: (factory: ResolvedFactory) => ResolvedFactory }[] = [
  { name: "a run" },
  { name: "a run logged by a hive from before gates,", logged: beforeGates },
];

for (const row of lastHandoffs) {
  test(`hive resume ends ${row.name} killed after its last stage handed off, without starting a session`, (t) => {
    const { s, id } = loggedRun(
      t,
      true,
      () => [
        { kind: "stage", at, stage: "a" },
        session("started"),
        handoff("a", "b", "Planned the change."),
        { kind: "stage", at, stage: "b" },
        session("resumed"),
        handoff("b", "end", "Made the change."),
      ],
      {},
      row.logged,
    );
    const resumed = runCli(["resume", id], { env: s.env });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.match(resumed.stderr, new RegExp(`run ${id} done: Made the change\\.`));
    assert.equal(calls(s), 0);
    const logged = loggedEvents(s.home, id);
    if (row.logged !== undefined) assert.equal(JSON.stringify(logged[0]!.factory).includes('"answer'), false);
    assert.deepEqual(logged.slice(7).map((event) => event.kind), ["resumed", "end"]);
    assert.equal(logged.at(-1)!.outcome, "done");
  });
}

// An interrupt, a terminate or a hangup, which hive passes on to the session, stops a blueprint's run without an end.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  test(`hive run sent ${signal} in a stage stops the run, not ends it, and hive resume picks it up`, async (t) => {
    const s = setup(t, [A_DONE, null, B_DONE]);
    const { started, id } = await runUntilB(s);
    started.child.kill(signal);
    const run = await started.done;
    assert.equal(run.code, 1, run.stderr);
    assert.match(run.stderr, new RegExp(`^hive: run ${id} stopped on ${signal} at the stage b: pick it up with hive resume ${id}$`, "m"));
    assert.deepEqual(kinds(s, id).slice(4), ["stage b", "session resumed", "stopped"]);
    const stopped = loggedEvents(s.home, id).at(-1)!;
    assert.deepEqual([stopped.signal, stopped.stage], [signal, "b"]);
    const log = runCli(["log", id], { env: s.env });
    assert.match(log.stdout, new RegExp(`^\\S+Z {2}stopped {2}on ${signal} at b, for hive resume to pick up$`, "m"));

    const resumed = runCli(["resume", id], { env: s.env });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(calls(s), 3);
    assert.ok(argvOf(s, 3).includes(`--resume=${sessionOf(s)}`), argvOf(s, 3).join(" "));
    assert.ok(argvOf(s, 3).at(-1)!.startsWith(PICKED_UP));
    assert.deepEqual(kinds(s, id).slice(7), ["resumed", "session resumed", "handoff", "end"]);
    assert.equal(loggedEvents(s.home, id).at(-1)!.outcome, "done");
  });
}

const refusals: {
  name: string;
  blueprint?: boolean;
  after?: RunEvent[];
  start?: Partial<StartEvent>;
  unknown?: boolean;
  /** The pid that has claimed the run's first pickup, as a hive resume does before it logs it. */
  claimed?: number;
  reason: (id: string) => RegExp;
}[] = [
  { name: "a run that does not exist", unknown: true, reason: (id) => new RegExp(`^hive: no run ${id} in `, "m") },
  {
    name: "a run that has ended",
    after: [
      { kind: "stage", at, stage: "a" },
      { kind: "end", at, outcome: "failed", reason: "the session exited without a hand-off", exitCode: 1, signal: null },
    ],
    reason: (id) => new RegExp(`^hive: run ${id} has ended, as failed: the session exited without a hand-off \\(exit code 1\\)$`, "m"),
  },
  {
    name: "a run with no blueprint",
    blueprint: false,
    reason: (id) => new RegExp(`^hive: run ${id} has no blueprint, and hive resume picks up only a blueprint's run$`, "m"),
  },
  {
    name: "a run that waits at a gate",
    after: [
      { kind: "stage", at, stage: "a" },
      handoff("a", "b", "Planned the change."),
      { kind: "gate", at, stage: "a", gate: "plan-review", prompt: "Approve the plan?", answers: ["approve"] },
    ],
    reason: (id) =>
      new RegExp(`^hive: run ${id} waits at the gate plan-review of the stage a for a human's answer: answer it with hive answer ${id} plan-review <answer>$`, "m"),
  },
  {
    name: "a run that waits for the checks of its pull requests",
    after: [
      { kind: "stage", at, stage: "a" },
      handoff("a", "b", "Planned the change."),
      { kind: "stage", at, stage: "b" },
      {
        kind: "pulls",
        at,
        stage: "b",
        pulls: [{ owner: "johngaynor", name: "hive-ai", url: "https://github.com/johngaynor/hive-ai/pull/3", number: 3, head: "hive/x" }],
      },
    ],
    reason: (id) =>
      new RegExp(`^hive: run ${id} waits at the stage b for the checks of its pull requests, https://github\\.com/johngaynor/hive-ai/pull/3, and there is nothing to pick up$`, "m"),
  },
  {
    name: "a run whose hive runs",
    start: { pid: process.pid },
    after: [{ kind: "stage", at, stage: "a" }],
    reason: (id) => new RegExp(`^hive: run ${id} is still running: the hive carrying it on, pid ${process.pid}, runs\\. A pid another process`, "m"),
  },
  {
    name: "a run whose foreman's session runs",
    after: [{ kind: "stage", at, stage: "a" }, session("started", process.pid)],
    reason: (id) => new RegExp(`^hive: run ${id} is still running: its foreman's session, pid ${process.pid}, runs\\.`, "m"),
  },
  {
    name: "a run whose child run's session runs",
    after: [
      { kind: "stage", at, stage: "a" },
      session("started"),
      handoff("a", "b", "Planned the change."),
      { kind: "stage", at, stage: "b" },
      { kind: "session", at, worker: "reviewer", session: SESSION, mode: "started", pid: process.pid },
    ],
    reason: (id) => new RegExp(`^hive: run ${id} is still running: the session of its worker reviewer, pid ${process.pid}, runs\\.`, "m"),
  },
  {
    name: "a run another hive resume is picking up",
    claimed: process.pid,
    after: [{ kind: "stage", at, stage: "a" }],
    reason: (id) => new RegExp(`^hive: run ${id} is being picked up by another hive resume, pid ${process.pid}$`, "m"),
  },
  {
    name: "a run whose pickup was claimed by a hive resume that died before logging it",
    claimed: deadPid(),
    after: [{ kind: "stage", at, stage: "a" }],
    reason: (id) => new RegExp(`^hive: run ${id} was claimed by hive resume, pid \\d+, which ended before it logged its pickup: remove .*pickup\\.1 to pick it up$`, "m"),
  },
];

for (const row of refusals) {
  test(`hive resume refuses ${row.name}, saying why, and logs nothing`, (t) => {
    const { s, id } = row.unknown
      ? { s: setup(t, []), id: "20261211T100000Z-abcd" }
      : loggedRun(t, row.blueprint ?? true, () => row.after ?? [], row.start);
    if (row.claimed !== undefined) writeFileSync(path.join(s.home, "runs", id, "pickup.1"), `${row.claimed}\n`);
    const file = path.join(s.home, "runs", id, "log.jsonl");
    const before = existsSync(file) ? readFileSync(file, "utf8") : null;
    const resumed = runCli(["resume", id], { env: s.env });
    assert.equal(resumed.code, 1, resumed.stderr);
    assert.match(resumed.stderr, row.reason(id));
    if (!row.unknown) assert.match(resumed.stderr, new RegExp(`^hive: run ${id} was not picked up$`, "m"));
    assert.equal(existsSync(file) ? readFileSync(file, "utf8") : null, before);
    assert.equal(calls(s), 0);
  });
}

test("of two hive resume started at once on one run, one picks it up and the other is refused", async (t) => {
  const { s, id } = loggedRun(t, true, () => [
    { kind: "stage", at, stage: "a" },
    session("started"),
    { kind: "stopped", at, signal: "SIGINT", stage: "a" },
  ]);
  // The one that picks the run up waits in a, so that it is still running when the other is refused.
  s.env.FAKE_CLAUDE_1_WAIT = "1";
  const both = [startCli(["resume", id], { env: s.env }), startCli(["resume", id], { env: s.env })];
  const refused = await Promise.race(both.map((started) => started.done.then((run) => ({ started, run }))));
  const other = both.find((started) => started !== refused.started)!;
  assert.equal(refused.run.code, 1, refused.run.stderr);
  assert.match(refused.run.stderr, new RegExp(`^hive: run ${id} (is being picked up by another hive resume|is still running)`, "m"));
  await waitFor(() => existsSync(path.join(s.record, "pid.1")), "the session of the one that picked the run up");
  assert.equal(calls(s), 1);
  assert.deepEqual(kinds(s, id).slice(4), ["resumed", "session resumed"]);
  other.child.kill("SIGTERM");
  const stopped = await other.done;
  assert.equal(stopped.code, 1, stopped.stderr);
  assert.deepEqual(kinds(s, id).slice(4), ["resumed", "session resumed", "stopped"]);
});

test("a claim handed on whose hive resume ended is taken over under its lock, by one process alone", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pickup.1");
  const lock = `${file}.lock`;
  const gone = spawnSync("true").pid!;
  const stale = `${gone}\nhanded\n`;
  writeFileSync(file, stale);

  // While another process holds the lock to take the claim over, this one stands back and leaves the claim as it is.
  writeFileSync(lock, `${process.pid}\n`);
  assert.equal(claimPickup(dir, "r", 1), `run r: another hive is taking over its claim, pid ${process.pid}`);
  assert.equal(readFileSync(file, "utf8"), stale);
  // A lock left by a process that ended is named, with how to clear it.
  writeFileSync(lock, `${gone}\n`);
  assert.equal(claimPickup(dir, "r", 1), `run r: the lock on its claim was left by pid ${gone}, which ended: remove ${lock} to pick it up`);

  // With no lock held, the claim is taken over, and the lock is gone after.
  rmSync(lock);
  assert.equal(claimPickup(dir, "r", 1, "mine"), null);
  assert.equal(readFileSync(file, "utf8"), `${process.pid}\nmine\n`);
  assert.ok(!existsSync(lock));
  // The claim taken over is live: a second claimant is refused.
  assert.equal(claimPickup(dir, "r", 1), `run r is being picked up by another hive resume, pid ${process.pid}`);
});

test("hive resume takes a claim handed to it under the claim's lock, and never once another process has taken it over", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pickup.1");
  const lock = `${file}.lock`;
  const gone = spawnSync("true").pid!;
  writeFileSync(file, `${gone}\nhanded\n`);

  // While another process holds the lock, the claim is not taken, and is left as it is, with why said.
  writeFileSync(lock, `${process.pid}\n`);
  assert.equal(takePickup(dir, 1, "handed"), `the claim handed on in ${file} could not be taken: another hive is taking over its claim, pid ${process.pid}`);
  assert.equal(readFileSync(file, "utf8"), `${gone}\nhanded\n`);
  // A lock left by a process that ended is named, with how to clear it.
  writeFileSync(lock, `${gone}\n`);
  assert.equal(takePickup(dir, 1, "handed"), `the claim handed on in ${file} could not be taken: the lock on its claim was left by pid ${gone}, which ended: remove ${lock} to pick it up`);
  rmSync(lock);

  // Taken over by another claimant first, the claim no longer holds the token, so hive resume does not take it.
  assert.equal(claimPickup(dir, "r", 1, "theirs"), null);
  assert.equal(takePickup(dir, 1, "handed"), false);
  assert.equal(readFileSync(file, "utf8"), `${process.pid}\ntheirs\n`);

  // A claim that still holds the token is taken, and the lock is gone after.
  writeFileSync(file, `${process.pid}\nhanded\n`);
  assert.equal(takePickup(dir, 1, "handed"), true);
  assert.equal(readFileSync(file, "utf8"), `${process.pid}\n`);
  assert.ok(!existsSync(lock));
});

test("a claim in a run folder hive can't write is refused with why, not thrown, and leaves nothing behind", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "pickup.1");
  const gone = spawnSync("true").pid!;
  writeFileSync(file, `${gone}\nhanded\n`);
  chmodSync(dir, 0o555);
  try {
    assert.match(claimPickup(dir, "r", 1)!, new RegExp(`^run r could not be claimed in ${file}: EACCES`));
    assert.match(takePickup(dir, 1, "handed") as string, new RegExp(`^the claim handed on in ${file} could not be taken: EACCES`));
    assert.match(claimPickup(dir, "r", 2)!, /^run r could not be claimed in .*pickup\.2: EACCES/);
  } finally {
    chmodSync(dir, 0o755);
  }
  assert.equal(readFileSync(file, "utf8"), `${gone}\nhanded\n`);
  assert.deepEqual(readdirSync(dir), ["pickup.1"]);
});
