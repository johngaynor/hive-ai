import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, git, gitClone, runCli, tempDir, tempHome, writeTree } from "./helpers.ts";
import type { Clone, Run, TreeFiles } from "./helpers.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");

const FACTORY = `schemaVersion: "0.1"
name: Test factory
repositories:
  - owner: acme
    name: shop
  - owner: acme
    name: docs
    deferred: true
  - owner: acme
    name: wiki
    deferred: true
workerDefaults:
  model: claude-test-model
`;

const BODY = "You are the foreman.\nDo the work the ask names.\n";

/** The foreman, which needs the deferred acme/docs, with more frontmatter from a row. */
function foreman(frontmatter = ""): string {
  return `---\nworkerRole: foreman\nrequiredRepos:\n  - owner: acme\n    name: docs\n${frontmatter}---\n${BODY}`;
}

/** A blueprint whose root scope, driven by the foreman, has the stages given. */
function blueprint(stages: string): string {
  return `blueprint:\n  worker: foreman\n  start:\n    to: build\n  stages:\n${stages}`;
}

/** A leaf stage the foreman runs, with more lines from a row, and its edges. */
function stage(name: string, to: string, more = ""): string {
  return `    ${name}:\n      worker: foreman\n      prompt: Do the ${name} work.\n${more}      to: ${to}\n`;
}

/** A stage's gates, with one gate of the name given, and more lines from a row. */
function gate(name: string, more: string): string {
  return `      gates:\n        ${name}:\n          prompt: Approve it?\n          outputs: yes or no\n${more}`;
}

/** A gate's answers, as gate() takes them. */
const ANSWERS = "          x-hive:\n            answers: [yes, no]\n";

const BUILDER = "---\ndescription: Builds what it is given.\n---\nYou build things.\n";

interface Setup {
  home: string;
  tree: string;
  /** The folder the fake claude records into. */
  record: string;
  clones: Record<"shop" | "docs" | "wiki", Clone>;
  env: Record<string, string | undefined>;
}

/** A home with a clone set for each repository but those a row leaves out, a tree, and the fake claude. */
function setup(t: TestContext, files: TreeFiles = {}, unset: string[] = []): Setup {
  const home = tempHome(t);
  const record = tempDir(t);
  const clones = { shop: gitClone(t), docs: gitClone(t), wiki: gitClone(t) };
  // None of the CLAUDE variables of the shell the tests run in, so that only the test's own reach the fake.
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("CLAUDE"));
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(inherited.map((name) => [name, undefined])),
    HIVE_HOME: home,
    HIVE_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: record,
    FAKE_CLAUDE_EXIT: "3",
    // What a Claude Code session marks the commands it runs with.
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CLAUDE_CODE_CHILD_SESSION: "1",
    CLAUDE_CODE_SESSION_ID: "parent",
    CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/parent.sock",
    // Claude Code's own settings, such as its folder, how it signs in and its provider.
    CLAUDE_CONFIG_DIR: "/claude/config",
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: "access",
    CLAUDE_CODE_OAUTH_TOKEN_FILE: "/claude/token",
    CLAUDE_CODE_USE_MANTLE: "1",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000",
  };
  for (const [name, clone] of Object.entries(clones)) {
    if (unset.includes(name)) continue;
    const run = runCli(["repo", "set", `acme/${name}`, clone.path], { env });
    assert.equal(run.code, 0, run.stderr);
  }
  const tree = writeTree(t, { "factory.yaml": FACTORY, "workers/foreman/worker.md": foreman(), ...files });
  return { home, tree, record, clones, env };
}

function hiveRun(s: Setup, args: string[] = ["Add a footer"]): Run {
  return runCli(["run", s.tree, ...args], { env: s.env });
}

/** The foreman's prompt, followed by how to hand off: the block's lines and the exact command. */
function assertHandoffPrompt(arg: string, id: string): void {
  const option = "--append-system-prompt=";
  assert.ok(arg.startsWith(`${option}${BODY}\n`), arg);
  const instructions = arg.slice(option.length + BODY.length);
  assert.ok(instructions.includes(`hive handoff ${id} <<'EOF'`), instructions);
  assert.match(instructions, /^status: done$/m);
  assert.match(instructions, /^summary: /m);
}

/** The one run in the home's runs folder. */
function onlyRun(s: Setup): string {
  const runs = readdirSync(path.join(s.home, "runs"));
  assert.equal(runs.length, 1);
  return runs[0]!;
}

const asks: { name: string; args: string[]; ask: string }[] = [
  { name: "an ask", args: ["Add a footer"], ask: "Add a footer" },
  // An ask that looks like an option is still the ask, to hive and to claude.
  { name: "an ask that starts with --", args: ["--", "--dangerously-skip-permissions"], ask: "--dangerously-skip-permissions" },
];

for (const row of asks) {
  test(`hive run makes a worktree of each repository it prepares and starts the foreman's session there on ${row.name}`, (t) => {
    const s = setup(t);
    const run = hiveRun(s, row.args);
    assert.equal(run.code, 1, run.stderr);
    const id = onlyRun(s);
    const work = path.join(s.home, "runs", id, "work");

    for (const name of ["shop", "docs"] as const) {
      const worktree = path.join(work, "acme", name);
      assert.equal(git(worktree, "rev-parse", "HEAD"), s.clones[name].head);
      assert.equal(git(worktree, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", `${name}'s worktree is detached`);
    }
    assert.equal(existsSync(path.join(work, "acme", "wiki")), false);

    const argv = readFileSync(path.join(s.record, "argv"), "utf8").split("\0").slice(0, -1);
    assertHandoffPrompt(argv[0]!, id);
    assert.deepEqual(argv.slice(1), [
      "--model=claude-test-model",
      "--permission-mode",
      "acceptEdits",
      "--allowedTools=Bash(hive handoff:*)",
      "--disallowedTools=Bash(hive answer:*)",
      "-p",
      "--",
      row.ask,
    ]);
    const vars = readFileSync(path.join(s.record, "env"), "utf8").split("\n");
    assert.ok(vars.includes(`HIVE_RUN=${id}`));
    assert.ok(vars.includes(`HIVE_HOME=${s.home}`));
    // The run's own hive comes first on the session's PATH.
    const pathVar = vars.find((line) => line.startsWith("PATH="))!.slice("PATH=".length);
    assert.equal(pathVar.split(":")[0], path.join(s.home, "runs", id, "bin"));
    assert.equal(readFileSync(path.join(s.record, "cwd"), "utf8").trim(), realpathSync(work));
    const claudeVars = readFileSync(path.join(s.record, "env"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("CLAUDE"))
      .sort();
    // The markers of the session that started hive go; Claude Code's own settings stay.
    assert.deepEqual(claudeVars, [
      "CLAUDE_CODE_MAX_OUTPUT_TOKENS=8000",
      "CLAUDE_CODE_OAUTH_TOKEN_FILE=/claude/token",
      "CLAUDE_CODE_SESSION_ACCESS_TOKEN=access",
      "CLAUDE_CODE_USE_MANTLE=1",
      "CLAUDE_CONFIG_DIR=/claude/config",
    ]);
  });
}

test("hive run leaves out --model when the foreman's resolved model is the harness's default", (t) => {
  const s = setup(t, { "factory.yaml": FACTORY.replace("  model: claude-test-model\n", '  harness:\n    type: claude-code\n    model: ""\n') });
  assert.equal(hiveRun(s).code, 1);
  const argv = readFileSync(path.join(s.record, "argv"), "utf8").split("\0");
  assert.equal(argv.some((arg) => arg.startsWith("--model")), false);
});

/** The instructions' list of the commands a session may run beside hive handoff. */
const COMMANDS_LIST = /^Beside hive handoff, you may run these commands/m;

const commandRows: {
  name: string;
  /** Lines added to workerDefaults. */
  defaults: string;
  /** Frontmatter added to the foreman's worker.md. */
  frontmatter: string;
  allowed: string;
  /** The commands the instructions name, or `[]` when they name none. */
  named: string[];
}[] = [
  {
    name: "a list on workerDefaults",
    defaults: "  x-hive:\n    commands: [npm test, make check]\n",
    frontmatter: "",
    allowed: "--allowedTools=Bash(hive handoff:*),Bash(npm test:*),Bash(make check:*)",
    named: ["npm test", "make check"],
  },
  {
    name: "the foreman's [] clearing the default's list",
    defaults: "  x-hive:\n    commands: [npm test, make check]\n",
    frontmatter: "x-hive:\n  commands: []\n",
    allowed: "--allowedTools=Bash(hive handoff:*)",
    named: [],
  },
  {
    name: "a tree that asks for bypassPermissions",
    defaults: "  x-hive:\n    permissionMode: bypassPermissions\n",
    frontmatter: "x-hive:\n  permissionMode: bypassPermissions\n  commands: [npm test]\n",
    allowed: "--allowedTools=Bash(hive handoff:*),Bash(npm test:*)",
    named: ["npm test"],
  },
];

for (const row of commandRows) {
  test(`hive run starts the foreman's session with its resolved commands allowed beside hive handoff, in acceptEdits, on ${row.name}`, (t) => {
    const s = setup(t, { "factory.yaml": FACTORY + row.defaults, "workers/foreman/worker.md": foreman(row.frontmatter) });
    const run = hiveRun(s);
    assert.equal(run.code, 1, run.stderr);
    const id = onlyRun(s);
    const argv = readFileSync(path.join(s.record, "argv"), "utf8").split("\0").slice(0, -1);
    assertHandoffPrompt(argv[0]!, id);
    assert.deepEqual(argv.slice(1), [
      "--model=claude-test-model",
      "--permission-mode",
      "acceptEdits",
      row.allowed,
      "--disallowedTools=Bash(hive answer:*)",
      "-p",
      "--",
      "Add a footer",
    ]);
    assert.equal(argv.some((arg) => /bypassPermissions|--dangerously-skip-permissions/.test(arg)), false, argv.join(" "));
    const instructions = argv[0]!;
    if (row.named.length === 0) {
      assert.doesNotMatch(instructions, COMMANDS_LIST);
      assert.match(instructions, /It is the one command you\ncan run/);
    } else {
      assert.match(instructions, COMMANDS_LIST);
      for (const command of row.named) assert.match(instructions, new RegExp(`^- ${command}$`, "m"));
    }
  });
}

const refusals: { name: string; files?: TreeFiles; unset?: string[]; error: RegExp }[] = [
  {
    name: "a tree hive validate rejects",
    files: { "factory.yaml": FACTORY.replace("name: Test factory\n", "") },
    error: /factory\.yaml: name: is required/,
  },
  { name: "a repository with no clone set", unset: ["docs"], error: /no clone is set for acme\/docs/ },
  {
    name: "a foreman on another harness",
    files: { "workers/foreman/worker.md": foreman("harness:\n  type: codex\n  model: gpt\n") },
    error: /the foreman foreman runs on the codex harness/,
  },
  {
    name: "a blueprint whose gate lists no answers",
    files: { "factory.yaml": FACTORY + blueprint(stage("build", "end", gate("approve", ""))) },
    error: /the gate approve of the stage build lists no answers under x-hive: answers, and hive passes a gate only on an answer it lists/,
  },
  {
    name: "a blueprint whose gate has a when",
    files: {
      "factory.yaml":
        FACTORY + blueprint(stage("build", "end", gate("approve", "          when: the change is risky\n" + ANSWERS))),
    },
    error: /the gate approve of the stage build has a when, which hive does not run yet/,
  },
  {
    name: "a blueprint whose stage has two gates",
    files: {
      "factory.yaml":
        FACTORY + blueprint(stage("build", "end", gate("approve", ANSWERS) + gate("ship", ANSWERS).replace("      gates:\n", ""))),
    },
    error: /the stage build has more than one gate, approve and ship, which hive does not run yet/,
  },
  {
    name: "a blueprint whose answer's edge goes to end",
    files: {
      "factory.yaml":
        FACTORY +
        blueprint(
          stage("build", "end", gate("approve", ANSWERS)).replace(
            "      to: end\n",
            "      to:\n        - stage: end\n          when: the human said no\n          x-hive: { answer: { approve: no } }\n" +
              "        - stage: build\n          when: otherwise\n",
          ),
        ),
    },
    error: /the edge from the stage build to end is taken on the answer no to the gate approve, and hive does not end a run on an answer yet/,
  },
  {
    name: "a blueprint whose stage has only edges an answer takes",
    files: {
      "factory.yaml":
        FACTORY +
        blueprint(
          stage("build", "end", gate("approve", ANSWERS)).replace(
            "      to: end\n",
            "      to:\n        - stage: ship\n          when: the human said no\n          x-hive: { answer: { approve: no } }\n",
          ) + stage("ship", "end"),
        ),
    },
    error: /every edge of the stage build is taken on an answer to its gate, so its hand-off has no next to name/,
  },
  {
    name: "a blueprint whose stage is a nested scope",
    files: {
      "factory.yaml":
        FACTORY +
        blueprint(
          "    build:\n      worker: builder\n      start:\n        to: inner\n      stages:\n" +
            "        inner:\n          worker: builder\n          prompt: Build it.\n          to: end\n      to: end\n",
        ),
      "workers/builder/worker.md": BUILDER,
    },
    error: /the stage build is a nested scope, which hive does not run yet/,
  },
  {
    name: "a blueprint whose stage another worker runs on a harness other than claude-code",
    files: {
      "factory.yaml": FACTORY + blueprint(stage("build", "end").replace("worker: foreman", "worker: builder")),
      "workers/builder/worker.md": BUILDER.replace("---\n", "---\nharness:\n  type: codex\n  model: gpt\n"),
    },
    error: /the stage build is run by builder, which runs on the codex harness, and hive runs only claude-code so far/,
  },
  {
    name: "a blueprint whose start has edges to two stages",
    files: {
      "factory.yaml":
        FACTORY +
        blueprint(stage("build", "end") + stage("check", "end")).replace(
          "    to: build\n",
          "    to:\n      - stage: build\n        when: it needs building\n      - stage: check\n        when: it is built\n",
        ),
    },
    error: /its blueprint's start has edges to more than one stage, build and check, and hive can't judge a when on start/,
  },
];

for (const row of refusals) {
  test(`hive run starts nothing on ${row.name}`, (t) => {
    const s = setup(t, row.files, row.unset);
    const run = hiveRun(s);
    assert.equal(run.code, 1);
    assert.match(run.stderr, row.error);
    assert.equal(existsSync(path.join(s.home, "runs")), false);
    assert.deepEqual(readdirSync(s.record), []);
  });
}

test("hive run logs the run's start and its failed end, and hive log prints them in order", (t) => {
  const s = setup(t);
  const run = hiveRun(s);
  assert.equal(run.code, 1);
  const id = onlyRun(s);
  assert.match(run.stderr, new RegExp(`run ${id} failed: the session exited without a hand-off \\(exit code 3\\)`));

  const events = readFileSync(path.join(s.home, "runs", id, "log.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    events.map((event) => event.kind),
    ["start", "end"],
  );
  assert.equal(events[0].ask, "Add a footer");
  assert.deepEqual(
    events[0].repositories.map((repo: { owner: string; name: string; commit: string }) => [repo.name, repo.commit]),
    [
      ["shop", s.clones.shop.head],
      ["docs", s.clones.docs.head],
    ],
  );
  assert.equal(events[0].factory.foreman, "foreman");
  assert.deepEqual(
    { outcome: events[1].outcome, reason: events[1].reason, exitCode: events[1].exitCode },
    { outcome: "failed", reason: "the session exited without a hand-off", exitCode: 3 },
  );

  const log = runCli(["log", id], { env: s.env });
  assert.equal(log.stderr, "");
  assert.equal(log.code, 0);
  const lines = log.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^\S+Z {2}start {4}foreman foreman on "Add a footer", in acme\/shop@[0-9a-f]{7} acme\/docs@[0-9a-f]{7}$/);
  assert.match(lines[1]!, /^\S+Z {2}end {6}failed: the session exited without a hand-off \(exit code 3\)$/);
});

const handoffs: { name: string; status: "done" | "failed"; code: number; after: "wait" | "exit" }[] = [
  { name: "a hand-off of done stops the session", status: "done", code: 0, after: "wait" },
  { name: "a hand-off of failed stops the session", status: "failed", code: 1, after: "wait" },
  // A session whose last act is its hand-off exits before hive run reads the log again.
  { name: "a hand-off just before the session exits counts", status: "done", code: 0, after: "exit" },
];

for (const row of handoffs) {
  test(`${row.name}, and hive run ends the run as ${row.status}`, (t) => {
    const s = setup(t);
    s.env.FAKE_CLAUDE_BLOCK = `status: ${row.status}\nsummary: Added the footer.`;
    s.env.FAKE_CLAUDE_AFTER_HANDOFF = row.after;
    const run = hiveRun(s);
    const id = onlyRun(s);
    assert.equal(run.code, row.code, run.stderr + readFileSync(path.join(s.record, "handoff"), "utf8"));
    assert.match(readFileSync(path.join(s.record, "handoff"), "utf8"), /recorded the hand-off/);
    if (row.after === "wait") {
      // hive run stopped the session, which was still waiting.
      assert.equal(readFileSync(path.join(s.record, "stopped"), "utf8").trim(), "TERM");
    }
    assert.match(run.stderr, new RegExp(`run ${id} ${row.status}: Added the footer\\.`));

    const argv = readFileSync(path.join(s.record, "argv"), "utf8").split("\0").slice(0, -1);
    assertHandoffPrompt(argv[0]!, id);
    assert.ok(argv.includes("--allowedTools=Bash(hive handoff:*)"));

    const text = readFileSync(path.join(s.home, "runs", id, "log.jsonl"), "utf8");
    const events = text.trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((event) => event.kind),
      ["start", "handoff", "end"],
    );
    assert.deepEqual(
      { status: events[1].status, summary: events[1].summary },
      { status: row.status, summary: "Added the footer." },
    );
    assert.equal(events[2].outcome, row.status);
    // What was logged before the hand-off is still there, byte for byte: later events are only appended.
    const before = readFileSync(path.join(s.record, "log-before"), "utf8");
    assert.notEqual(before, "");
    assert.ok(text.startsWith(before));

    const log = runCli(["log", id], { env: s.env });
    assert.equal(log.code, 0, log.stderr);
    const lines = log.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0]!, /^\S+Z {2}start {4}foreman foreman on "Add a footer"/);
    assert.match(lines[1]!, new RegExp(`^\\S+Z {2}handoff {2}${row.status}: Added the footer\\.$`));
    assert.match(lines[2]!, new RegExp(`^\\S+Z {2}end {6}${row.status}: the session handed off ${row.status}$`));
  });
}

test("hive log prints a refused hand-off with its reasons", (t) => {
  const s = setup(t);
  s.env.FAKE_CLAUDE_BLOCK = "status: finished\nsummary: Added the footer.";
  const run = hiveRun(s);
  // The fake stops at the refusal, so the session exits without a hand-off.
  assert.equal(run.code, 1);
  const id = onlyRun(s);
  assert.match(readFileSync(path.join(s.record, "handoff"), "utf8"), /the hand-off was not recorded/);
  const log = runCli(["log", id], { env: s.env });
  const lines = log.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[1]!, /^\S+Z {2}refused {2}status is finished, and must be done or failed$/);
  assert.match(lines[2]!, /^\S+Z {2}end {6}failed: the session exited without a hand-off \(exit code 1\)$/);
});

for (const id of ["20990101T000000Z-abcd", "../runs"]) {
  test(`hive log names an unknown run in its error: ${id}`, (t) => {
    const run = runCli(["log", id], { env: { HIVE_HOME: tempHome(t) } });
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, new RegExp(`no run ${id.replace(/[.]/g, "\\.")}`));
  });
}
