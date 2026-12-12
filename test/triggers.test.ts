import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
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

/** An automation of the foreman with the model its runs take, on the schedule `cron`, named nightly. */
function scheduled(cron = '"@daily"'): string {
  return `---
model: claude-nightly-model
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
        /for its fire time 2026-12-14T00:00:00\.000Z\. The fire is late: it stands for the 3 fire times that came due since 2026-12-11T00:00:00\.000Z, while no hive watch ran\.$/,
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
  assert.deepEqual(readFileSync(path.join(s.home, "triggers", "log.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).kind), ["seen"]);
});
