import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, gitClone, runCli, tempDir, tempHome, writeTree } from "./helpers.ts";
import type { Run } from "./helpers.ts";
import { foldRun, readEvents } from "../src/store/log.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");
const EXAMPLE = path.join(REPO, "examples", "one-stage");
const FILES = ["factory.yaml", "workers/foreman/worker.md", "stages/change.md"];

const STAGE_PROMPT = readFileSync(path.join(EXAMPLE, "stages", "change.md"), "utf8");
const OUTPUTS = "What was changed, file by file, and how it was checked.";
const ASK = "Add a footer";

const GOOD = "stage: change\nstatus: done\nnext: end\noutputs: Added footer.html, and opened it.\nsummary: Added the footer.";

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
 * `edit`. The fake gives the blocks in turn, until hive records one.
 */
function setup(t: TestContext, blocks: string[], edit?: (factory: string) => string): Setup {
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
  blocks.forEach((block, i) => {
    env[i === 0 ? "FAKE_CLAUDE_BLOCK" : `FAKE_CLAUDE_BLOCK_${i + 1}`] = block;
  });
  const set = runCli(["repo", "set", "johngaynor/hive-ai", gitClone(t).path], { env });
  assert.equal(set.code, 0, set.stderr);
  let tree = EXAMPLE;
  if (edit !== undefined) {
    const files = Object.fromEntries(FILES.map((file) => [file, readFileSync(path.join(EXAMPLE, file), "utf8")]));
    const factory = edit(files["factory.yaml"]!);
    assert.notEqual(factory, files["factory.yaml"], "the edit changes the example's factory.yaml");
    tree = writeTree(t, { ...files, "factory.yaml": factory });
  }
  return { home, tree, record, env };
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
  const s = setup(t, [GOOD]);
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 0, run.stderr + readFileSync(path.join(s.record, "handoff"), "utf8"));
  assert.match(run.stderr, new RegExp(`run ${id} done: Added the footer\\.`));

  const argv = readFileSync(path.join(s.record, "argv"), "utf8").split("\0").slice(0, -1);
  // The session's message is the stage's prompt, then the ask.
  const message = argv.at(-1)!;
  assert.equal(argv.at(-2), "--");
  assert.ok(message.startsWith(STAGE_PROMPT.trimEnd()), message);
  assert.ok(message.endsWith(`\n\n${ASK}`), message);
  // The example leaves the model to Claude Code.
  assert.equal(argv.some((arg) => arg.startsWith("--model")), false, argv.join(" "));
  // The example lets its session install and run hive-ai's tests, beside hive handoff, in acceptEdits.
  assert.ok(argv.includes("--allowedTools=Bash(hive handoff:*),Bash(npm ci:*),Bash(npm test:*)"), argv.join(" "));
  assert.equal(argv[argv.indexOf("--permission-mode") + 1], "acceptEdits");
  // The instructions name the stage, where it can go, and its outputs.
  const instructions = argv[0]!;
  assert.ok(instructions.startsWith("--append-system-prompt=You are the foreman of this factory."), instructions);
  assert.ok(instructions.includes(`hive handoff ${id} <<'EOF'`), instructions);
  assert.match(instructions, /the stage change of this factory's blueprint/);
  assert.match(instructions, /^stage: change$/m);
  assert.match(instructions, /^next: end$/m);
  assert.match(instructions, /^ {2}- end$/m);
  assert.ok(instructions.includes(OUTPUTS), instructions);

  const logged = events(s, id);
  assert.deepEqual(
    logged.map((event) => event.kind),
    ["start", "stage", "handoff", "end"],
  );
  assert.equal(logged[1]!.stage, "change");
  assert.deepEqual(
    { stage: logged[2]!.stage, status: logged[2]!.status, next: logged[2]!.next, outputs: logged[2]!.outputs },
    { stage: "change", status: "done", next: "end", outputs: "Added footer.html, and opened it." },
  );
  assert.equal(logged[3]!.outcome, "done");

  const log = runCli(["log", id], { env: s.env });
  assert.equal(log.code, 0, log.stderr);
  const lines = log.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0]!, /^\S+Z {2}start {4}foreman foreman on "Add a footer", in johngaynor\/hive-ai@[0-9a-f]{7}$/);
  assert.match(lines[1]!, /^\S+Z {2}stage {4}change$/);
  assert.match(lines[2]!, /^\S+Z {2}handoff {2}done at change, next end: Added the footer\. Outputs: Added footer\.html, and opened it\.$/);
  assert.match(lines[3]!, /^\S+Z {2}end {6}done: the session handed off done$/);
});

const NO_OUTPUTS = (factory: string) => factory.replace(`      outputs: ${OUTPUTS}\n`, "");

const stageHandoffs: {
  name: string;
  block: string;
  edit?: (factory: string) => string;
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
];

for (const row of stageHandoffs) {
  const what = row.refused === undefined ? "records" : "refuses";
  test(`hive handoff ${what} ${row.name}, and the run ends only on an accepted hand-off`, (t) => {
    const s = setup(t, row.refused === undefined ? [row.block] : [row.block, GOOD], row.edit);
    const run = hiveRun(s);
    const id = onlyRun(s);
    const said = readFileSync(path.join(s.record, "handoff"), "utf8");
    assert.equal(run.code, 0, run.stderr + said);

    const logged = events(s, id);
    if (row.refused === undefined) {
      assert.deepEqual(
        logged.map((event) => event.kind),
        ["start", "stage", "handoff", "end"],
      );
      assert.equal(logged[2]!.outputs, "");
      return;
    }
    assert.match(said, row.refused);
    assert.match(said, /the hand-off was not recorded/);
    assert.deepEqual(
      logged.map((event) => event.kind),
      ["start", "stage", "refused", "handoff", "end"],
    );
    const reasons = logged[2]!.reasons as string[];
    assert.ok(reasons.some((reason) => row.refused!.test(reason)), reasons.join("; "));
    // The refusal leaves the run in the stage, with no hand-off, until the good block.
    const state = foldRun(id, readEvents(s.home, id).slice(0, 3))!;
    assert.deepEqual({ stage: state.stage, handoff: state.handoff, status: state.status }, { stage: "change", handoff: null, status: "running" });
    assert.equal(logged[4]!.outcome, "done");
  });
}
