import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, gitClone, loggedEvents, runCli, tempDir, tempHome, waitFor, writeTree } from "./helpers.ts";
import type { TreeFiles } from "./helpers.ts";
import { isAlive } from "../src/commands/resume.ts";
import { triggerPass } from "../src/triggers/pass.ts";
import type { TriggerPassResult } from "../src/triggers/pass.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");

/** The command each run's detached hive resume is started with: this repo's hive, as the tests run it. */
const HIVE = [process.execPath, "--disable-warning=ExperimentalWarning", path.join(REPO, "src", "cli.ts")];

const FACTORY = `schemaVersion: "0.1"
name: Scheduled factory
repositories:
  - owner: acme
    name: shop
workerDefaults:
  model: claude-test-model
`;

const BLUEPRINT = `blueprint:
  worker: foreman
  start:
    to: build
  stages:
    build:
      worker: foreman
      prompt: Make the change.
      to: end
`;

const FOREMAN = "---\nworkerRole: foreman\n---\nYou are the foreman.\n";

const BODY = "Tidy the docs, and say what you changed.";

/** An automation of the foreman with the model its runs take, on the schedule `cron`, named nightly, with more frontmatter from a row. */
function scheduled(cron = '"@daily"', more = ""): string {
  return `---
${more}model: claude-nightly-model
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      name: nightly
      cron: ${cron}
---
${BODY}
`;
}

interface Setup {
  home: string;
  tree: string;
  /** The folder the fake claude records into. */
  record: string;
  /** The environment hive and each run's detached hive resume run with. */
  env: NodeJS.ProcessEnv;
}

/**
 * A home with a clone set for acme/shop, the fake claude, and a tree listed
 * with hive tree set as nightly, which has the automation scheduled() gives
 * and the files of a row. Each run's session waits until it is killed with
 * `wait`, or else exits at once with no hand-off, which ends its run failed.
 */
function setup(t: TestContext, files: TreeFiles = {}, wait = false): Setup {
  const home = tempHome(t);
  const record = tempDir(t);
  const env: NodeJS.ProcessEnv = { ...process.env };
  // None of the CLAUDE or HIVE variables of the shell the tests run in, so that only the test's own reach the fake.
  for (const name of Object.keys(env)) if (name.startsWith("CLAUDE") || name.startsWith("HIVE_")) delete env[name];
  Object.assign(env, { HIVE_HOME: home, HIVE_CLAUDE: FAKE_CLAUDE, FAKE_CLAUDE_RECORD: record });
  if (wait) env.FAKE_CLAUDE_1_WAIT = "1";
  const cli = (args: string[]) => runCli(args, { env: { HIVE_HOME: home } });
  const set = cli(["repo", "set", "acme/shop", gitClone(t).path]);
  assert.equal(set.code, 0, set.stderr);
  const tree = writeTree(t, {
    "factory.yaml": FACTORY,
    "workers/foreman/worker.md": FOREMAN,
    "automations/nightly/automation.md": scheduled(),
    ...files,
  });
  const listed = cli(["tree", "set", "nightly", tree]);
  assert.equal(listed.code, 0, listed.stderr);
  return { home, tree, record, env };
}

interface Pass {
  result: TriggerPassResult;
  err: string;
}

/** Runs the trigger pass at the time `at`, and gives what it did and said. */
async function pass(s: Setup, at: string): Promise<Pass> {
  const err: string[] = [];
  const result = await triggerPass(s.home, s.env, { out: (line) => err.push(line), err: (line) => err.push(line) }, new Date(at), HIVE);
  return { result, err: err.join("\n") };
}

/** Every run in the home, by its id, in order. */
function runs(s: Setup): string[] {
  const dir = path.join(s.home, "runs");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Waits for each run's detached hive resume to end it, so that nothing of it is left running once the test ends. */
async function settle(s: Setup): Promise<void> {
  await waitFor(() => runs(s).every((id) => loggedEvents(s.home, id).some((event) => event.kind === "end")), "each run's end");
}

/** The start each run logged, with its trigger. */
function startOf(s: Setup, id: string): { ask: string; trigger: Record<string, unknown>; pid?: number } {
  return loggedEvents(s.home, id)[0] as never;
}

const SEEN = "2026-12-10T12:00:00Z";
const DAY_AFTER = "2026-12-11T00:00:30Z";

test("a due schedule starts a run of the foreman in a process of its own, with the automation's body as the ask and its settings, and hive log names the automation and the schedule", async (t) => {
  const s = setup(t, {}, true);
  const first = await pass(s, SEEN);
  assert.deepEqual(first.result, { started: [], ok: true });
  const due = await pass(s, DAY_AFTER);
  assert.equal(due.result.ok, true, due.err);
  assert.equal(due.result.started.length, 1, due.err);
  const id = due.result.started[0]!.run;
  assert.match(due.err, new RegExp(`^hive: nightly: automations/nightly: the schedule nightly, @daily: started run ${id} for its fire time 2026-12-11T00:00:00.000Z$`, "m"));

  // The pass has returned, and the session is still at work, in the hive resume the pass detached.
  const pidFile = path.join(s.record, "pid.1");
  await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n"), "the session's pid");
  const fake = Number(readFileSync(pidFile, "utf8").trim());
  const events = loggedEvents(s.home, id);
  assert.deepEqual(events.map((event) => event.kind), ["start", "resumed"]);
  assert.notEqual(events[1]!.pid, process.pid);
  assert.ok(isAlive(events[1]!.pid as number));

  const start = startOf(s, id);
  assert.equal(start.pid, undefined);
  assert.ok(start.ask.startsWith(`${BODY}\n\n`), start.ask);
  assert.equal(
    start.ask.slice(BODY.length + 2),
    "Started by the automation nightly, on the schedule nightly, @daily, for its fire time 2026-12-11T00:00:00.000Z.",
  );
  assert.deepEqual(start.trigger, {
    tree: "nightly",
    automation: "nightly",
    provider: "schedule",
    event: "cron_fired",
    target: { worker: "foreman" },
    schedule: "nightly",
    cron: "@daily",
    due: "2026-12-11T00:00:00.000Z",
    fires: 1,
  });
  const argv = readFileSync(path.join(s.record, "argv.1"), "utf8").split("\0");
  assert.ok(argv.includes("--model=claude-nightly-model"), argv.join(" "));
  assert.equal(argv.at(-2), start.ask);

  const log = runCli(["log", id], { env: { HIVE_HOME: s.home } });
  assert.equal(log.code, 0, log.stderr);
  assert.match(
    log.stdout.split("\n")[0]!,
    /, started by the automation nightly on the schedule nightly, @daily, for its fire time 2026-12-11T00:00:00\.000Z$/,
  );

  process.kill(fake, "SIGTERM");
  await settle(s);
  assert.match(readFileSync(path.join(s.home, "runs", id, "resume.1.log"), "utf8"), new RegExp(`^hive: run ${id}: picked up before its session$`, "m"));
});

const once: { name: string; passes: (s: Setup) => Promise<Pass[]>; runs: number; check?: (s: Setup, passes: Pass[]) => void }[] = [
  { name: "a schedule seen for the first time", passes: async (s) => [await pass(s, SEEN)], runs: 0, check: (_s, [seen]) => assert.match(seen!.err, /: the schedule nightly, @daily: seen for the first time, so it fires from its next fire time on$/m) },
  {
    name: "two passes at the same time, one after the other",
    passes: async (s) => [await pass(s, SEEN), await pass(s, DAY_AFTER), await pass(s, DAY_AFTER)],
    runs: 1,
    check: (_s, passes) => assert.deepEqual(passes[2]!.result, { started: [], ok: true }),
  },
  {
    name: "two passes at once",
    passes: async (s) => [await pass(s, SEEN), ...(await Promise.all([pass(s, DAY_AFTER), pass(s, DAY_AFTER)]))],
    runs: 1,
  },
  {
    name: "a @daily last fired three days back",
    passes: async (s) => [await pass(s, SEEN), await pass(s, DAY_AFTER), await pass(s, "2026-12-14T09:00:00Z")],
    runs: 2,
    check: (s, passes) => {
      const late = passes[2]!.result.started[0]!.run;
      const start = startOf(s, late);
      assert.equal(start.trigger.fires, 3);
      assert.equal(start.trigger.due, "2026-12-14T00:00:00.000Z");
      assert.match(
        start.ask,
        /for its fire time 2026-12-14T00:00:00\.000Z\. The fire is late: it stands for the 3 fire times that came due since 2026-12-11T00:00:00\.000Z, with no pass of hive watch between them, and was picked up at 2026-12-14T09:00:00\.000Z\.$/,
      );
      const log = runCli(["log", late], { env: { HIVE_HOME: s.home } });
      assert.match(log.stdout.split("\n")[0]!, /, for its fire time 2026-12-14T00:00:00\.000Z, late, for 3 fire times$/);
    },
  },
];

for (const row of once) {
  test(`each fire starts exactly one run: ${row.name} starts ${row.runs}`, async (t) => {
    const s = setup(t);
    const passes = await row.passes(s);
    for (const done of passes) assert.equal(done.result.ok, true, done.err);
    assert.equal(passes.flatMap((done) => done.result.started).length, row.runs);
    assert.equal(runs(s).length, row.runs);
    await settle(s);
    row.check?.(s, passes);
  });
}

const skipped: { name: string; files: TreeFiles; says: string }[] = [
  {
    name: "an automation of another provider",
    files: { "automations/chat/automation.md": "---\ntriggers:\n  - provider: slack\n    event: message_posted\n---\nAnswer it.\n" },
    says: "automations/chat: its trigger triggers[0], slack message_posted, is not one hive takes yet: it takes schedule cron_fired alone so far, so it starts nothing",
  },
  {
    name: "an automation of a stage",
    files: {
      "factory.yaml": FACTORY + BLUEPRINT,
      "automations/chat/automation.md": `---\nstage: build\ntriggers:\n  - provider: schedule\n    event: cron_fired\n    schedule:\n      cron: "@hourly"\n---\nBuild it.\n`,
    },
    says: "automations/chat: it targets the stage build, and hive starts only runs of the foreman so far, so it starts nothing",
  },
];

for (const row of skipped) {
  test(`${row.name} is named, with why, and starts nothing, while the tree's schedule still starts its run`, async (t) => {
    const s = setup(t, row.files);
    const first = await pass(s, SEEN);
    assert.equal(first.result.ok, true, first.err);
    assert.ok(first.err.split("\n").includes(`hive: nightly: ${row.says}`), first.err);
    const due = await pass(s, DAY_AFTER);
    assert.equal(due.result.ok, true, due.err);
    // It is named once, until why changes.
    assert.ok(!due.err.includes("automations/chat"), due.err);
    assert.deepEqual(due.result.started.map((started) => started.automation), ["nightly"]);
    assert.equal(runs(s).length, 1);
    await settle(s);
  });
}

test("hive watch runs the trigger pass after its watch pass, with no run waiting on GitHub", (t) => {
  const s = setup(t);
  const watched = runCli(["watch", "--once"], { env: { ...s.env } });
  assert.equal(watched.code, 0, watched.stderr);
  assert.match(
    watched.stderr,
    /^hive: nightly: automations\/nightly: the schedule nightly, @daily: seen for the first time, so it fires from its next fire time on\nhive: no run waits on GitHub\n$/,
  );
  assert.deepEqual(readFileSync(path.join(s.home, "triggers", "log.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).kind), ["listed", "seen"]);
});

/** Rewrites the tree's automation nightly, as a human editing the tree does. */
function rewrite(s: Setup, text: string): void {
  writeFileSync(path.join(s.tree, "automations", "nightly", "automation.md"), text);
}

const stops: { name: string; change: (s: Setup) => void; gap: boolean; restore: (s: Setup) => void }[] = [
  {
    name: "a tree that was not valid while passes ran, then valid again",
    change: (s) => rewrite(s, "---\nnot: [closed\n---\n"),
    gap: true,
    restore: (s) => rewrite(s, scheduled()),
  },
  {
    name: "an automation disabled while a pass ran, then enabled again",
    change: (s) => rewrite(s, scheduled('"@daily"', "enabled: false\n")),
    gap: true,
    restore: (s) => rewrite(s, scheduled()),
  },
  {
    name: "a tree taken off the list, then listed again",
    change: (s) => assert.equal(runCli(["tree", "remove", "nightly"], { env: { HIVE_HOME: s.home } }).code, 0),
    gap: true,
    restore: (s) => assert.equal(runCli(["tree", "set", "nightly", s.tree], { env: { HIVE_HOME: s.home } }).code, 0),
  },
  { name: "a schedule whose cron changed", change: () => {}, gap: false, restore: (s) => rewrite(s, scheduled('"0 6 * * *"')) },
];

for (const row of stops) {
  test(`${row.name} is seen anew, firing nothing for the time it was not run, then fires on time`, async (t) => {
    const s = setup(t);
    await pass(s, SEEN);
    assert.equal((await pass(s, DAY_AFTER)).result.started.length, 1);
    row.change(s);
    if (row.gap) assert.deepEqual((await pass(s, "2026-12-12T12:00:00Z")).result.started, []);
    row.restore(s);
    const back = await pass(s, "2026-12-14T12:00:00Z");
    assert.deepEqual(back.result, { started: [], ok: true }, back.err);
    assert.match(back.err, /: the schedule nightly, .+: seen anew, so it fires from its next fire time on$/m);
    const next = await pass(s, "2026-12-15T06:00:30Z");
    assert.equal(next.result.started.length, 1, next.err);
    assert.equal(startOf(s, next.result.started[0]!.run).trigger.fires, 1);
    await settle(s);
  });
}

test("a fire whose run can't start, as for a repos.json hive can't read, is logged with why, once, and the pass says so", async (t) => {
  const s = setup(t);
  await pass(s, SEEN);
  writeFileSync(path.join(s.home, "repos.json"), "{not json");
  const due = await pass(s, DAY_AFTER);
  assert.equal(due.result.ok, false);
  assert.deepEqual(due.result.started, []);
  assert.match(due.err, /^hive: .*repos\.json is not JSON hive can read: .+$/m);
  assert.match(due.err, /^hive: nightly: automations\/nightly: the schedule nightly, @daily: came due at 2026-12-11T00:00:00\.000Z, and no run was started$/m);
  const fired = readFileSync(path.join(s.home, "triggers", "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).at(-1);
  assert.equal(fired.kind, "fired");
  assert.equal(fired.run, null);
  assert.match(fired.refused[0], /repos\.json is not JSON hive can read/);
  assert.deepEqual(await pass(s, DAY_AFTER), { result: { started: [], ok: true }, err: "" });
  assert.deepEqual(runs(s), []);
});

/** The claim's file in s's HIVE_HOME of `key`, a fire's or a settling's, as claim() names it. */
function claimFile(s: Setup, key: string): string {
  return path.join(s.home, "triggers", "claims", createHash("sha256").update(key).digest("hex"));
}

const FIRE_KEY = JSON.stringify(["nightly", "nightly", "nightly", "2026-12-11T00:00:00.000Z"]);

const leftClaims: { name: string; claims: (dead: number) => [string, string][]; said: (file: string, dead: number) => string | null; freed: boolean }[] = [
  {
    name: "a fire claimed by a hive that ended before it started a run or logged the fire is named, for a human to remove, and fires once they do",
    claims: (dead) => [[FIRE_KEY, `${FIRE_KEY}\n${dead}\n`]],
    said: (file, dead) => `its fire time 2026-12-11T00:00:00.000Z was claimed by hive, pid ${dead}, which started no run for it and did not log the fire: remove ${file} to fire it`,
    freed: true,
  },
  {
    name: "a fire claimed in a file that holds no pid is named, for a human to remove, and fires once they do",
    claims: () => [[FIRE_KEY, `${FIRE_KEY}\n`]],
    said: (file) => `its fire time 2026-12-11T00:00:00.000Z was claimed in ${file}, which holds no pid hive can read: remove it to fire it`,
    freed: true,
  },
  {
    name: "a fire whose ended claimant another pass settles now is left to that pass, which logs it once",
    claims: (dead) => [
      [FIRE_KEY, `${FIRE_KEY}\n${dead}\n`],
      [JSON.stringify(["settle", FIRE_KEY]), `settle\n${process.ppid}\n`],
    ],
    said: () => null,
    freed: false,
  },
];

for (const row of leftClaims) {
  test(row.name, async (t) => {
    const s = setup(t);
    await pass(s, SEEN);
    const dead = spawnSync("true").pid!;
    mkdirSync(path.join(s.home, "triggers", "claims"), { recursive: true });
    for (const [key, text] of row.claims(dead)) writeFileSync(claimFile(s, key), text);
    const file = claimFile(s, FIRE_KEY);
    const due = await pass(s, DAY_AFTER);
    assert.deepEqual(due.result.started, []);
    const said = row.said(file, dead);
    if (said === null) assert.deepEqual(due, { result: { started: [], ok: true }, err: "" });
    else {
      assert.equal(due.result.ok, false);
      assert.ok(due.err.includes(said), due.err);
    }
    assert.deepEqual(runs(s), []);
    if (!row.freed) return;
    rmSync(file);
    const freed = await pass(s, "2026-12-11T00:02:00Z");
    assert.equal(freed.result.started.length, 1, freed.err);
    await settle(s);
  });
}

test("a fire whose run started but which was not logged, as on a log that could not be written then, is logged from the run's start, once, and starts no second run", async (t) => {
  const s = setup(t);
  await pass(s, SEEN);
  const first = await pass(s, DAY_AFTER);
  assert.equal(first.result.started.length, 1);
  await settle(s);
  // The fired event is taken out, as if it could not be written, so that only the claim, of this process, and the run's start are left.
  const log = path.join(s.home, "triggers", "log.jsonl");
  const lines = readFileSync(log, "utf8").trim().split("\n");
  writeFileSync(log, `${lines.filter((line) => JSON.parse(line).kind !== "fired").join("\n")}\n`);
  const run = first.result.started[0]!.run;
  const again = await pass(s, "2026-12-11T00:05:00Z");
  assert.deepEqual(again.result, { started: [], ok: true }, again.err);
  assert.match(again.err, new RegExp(`: run ${run} was started for its fire time 2026-12-11T00:00:00\\.000Z, and its fire, which was not logged then, is logged now$`, "m"));
  const fired = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((event) => event.kind === "fired");
  assert.deepEqual(fired.map((event) => [event.due, event.run, event.fires]), [["2026-12-11T00:00:00.000Z", run, 1]]);
  assert.deepEqual(await pass(s, "2026-12-11T00:06:00Z"), { result: { started: [], ok: true }, err: "" });
  assert.deepEqual(runs(s), [run]);
});
