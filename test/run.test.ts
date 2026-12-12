import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, deliveryEnv, git, gitClone, githubClone, runCli, tempDir, tempHome, writeTree } from "./helpers.ts";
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
  clones: Record<"shop" | "docs" | "wiki", TestClone>;
  env: Record<string, string | undefined>;
}

/** A clone, with the bare repository its origin reaches when it has one. */
type TestClone = Clone & { origin?: string };

/** Makes the clone of the repository `name`. */
type MakeClone = (t: TestContext, name: string) => TestClone;

/**
 * A home with a clone set for each repository but those a row leaves out, each
 * made by `make`, a git clone with no origin unless a row gives another, a
 * tree, and the fake claude.
 */
function setup(t: TestContext, files: TreeFiles = {}, unset: string[] = [], make: MakeClone = (t) => gitClone(t)): Setup {
  const home = tempHome(t);
  const record = tempDir(t);
  const clones = { shop: make(t, "shop"), docs: make(t, "docs"), wiki: make(t, "wiki") };
  // None of the CLAUDE variables of the shell the tests run in, so that only the test's own reach the fake.
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("CLAUDE"));
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(inherited.map((name) => [name, undefined])),
    ...deliveryEnv(tempDir(t)),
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

/** Commits a new file in a git folder, with no hooks or signing of the machine's. */
function commitFile(dir: string, file: string, message: string): void {
  writeFileSync(path.join(dir, file), `${message}.\n`);
  git(dir, "add", file);
  git(dir, "-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", message);
}

/**
 * A clone whose own HEAD is on the branch side, one commit past its main,
 * while origin's main has moved on a commit since the clone last fetched,
 * from another clone, so that only a fetch as the run starts reaches it.
 */
const onSide: MakeClone = (t, name) => {
  const clone = githubClone(t, name);
  git(clone.path, "checkout", "-q", "-b", "side");
  commitFile(clone.path, "side.md", "Not on main");
  const other = path.join(tempDir(t), name);
  git(clone.origin, "clone", "-q", clone.origin, other);
  commitFile(other, "later.md", "Pushed to main after the clone fetched");
  git(other, "-c", "core.hooksPath=/dev/null", "push", "-q", "origin", "main");
  assert.notEqual(git(clone.path, "rev-parse", "origin/main"), git(clone.origin, "rev-parse", "main"));
  return { path: clone.path, head: git(clone.path, "rev-parse", "HEAD"), origin: clone.origin };
};

/**
 * A clone whose origin is an ssh URL, reached through GIT_SSH_COMMAND, which
 * a row sets to fakeSsh: hive must run it in batch mode, so that ssh never
 * asks for a passphrase or a host key.
 */
const sshOrigin: MakeClone = (t) => {
  const clone = gitClone(t);
  git(clone.path, "remote", "add", "origin", "ssh://git@example.invalid/acme/shop.git");
  return clone;
};

/** A fake ssh that records its arguments, one to a line, into the file FAKE_SSH_RECORD names, then fails as ssh does. */
function fakeSsh(t: TestContext): string {
  const file = path.join(tempDir(t), "ssh");
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" >> "$FAKE_SSH_RECORD"\necho "ssh: Could not resolve hostname" >&2\nexit 255\n`, { mode: 0o755 });
  return file;
}

/** A clone with no remote whose origin is set to a folder that does not exist. */
const lostOrigin: MakeClone = (t) => {
  const clone = gitClone(t);
  git(clone.path, "remote", "add", "origin", path.join(tempDir(t), "gone"));
  return clone;
};

const asks: {
  name: string;
  args: string[];
  ask: string;
  make?: MakeClone;
  /** Sets up what the row's run needs beside its clones, and gives what to add to its environment. */
  env?: (t: TestContext) => Record<string, string>;
  /** The commit each worktree starts at, from its clone, when it is not the clone's HEAD. */
  start?: (clone: TestClone) => string;
  /** What stderr says, after the repository, of why it starts at its HEAD, or `null` when it starts from its remote. */
  warning: RegExp | null;
}[] = [
  { name: "an ask", args: ["Add a footer"], ask: "Add a footer", warning: /it has no origin/ },
  // An ask that looks like an option is still the ask, to hive and to claude.
  {
    name: "an ask that starts with --",
    args: ["--", "--dangerously-skip-permissions"],
    ask: "--dangerously-skip-permissions",
    warning: /it has no origin/,
  },
  // The clone's own branch, and its commit, stay out of the run.
  {
    name: "a clone on another branch than its remote's default",
    args: ["Add a footer"],
    ask: "Add a footer",
    make: onSide,
    start: (clone) => git(clone.origin!, "rev-parse", "main"),
    warning: null,
  },
  {
    name: "a clone whose origin can't be reached",
    args: ["Add a footer"],
    ask: "Add a footer",
    make: lostOrigin,
    warning: /git ls-remote origin failed: .+/,
  },
  {
    name: "a clone whose origin is reached over ssh",
    args: ["Add a footer"],
    ask: "Add a footer",
    make: sshOrigin,
    env: (t) => ({ GIT_SSH_COMMAND: fakeSsh(t), FAKE_SSH_RECORD: path.join(tempDir(t), "ssh-args") }),
    warning: /git ls-remote origin failed: ssh: Could not resolve hostname/,
  },
];

for (const row of asks) {
  test(`hive run makes a worktree of each repository it prepares, on the run's branch, and starts the foreman's session there on ${row.name}`, (t) => {
    const s = setup(t, {}, [], row.make);
    const env = row.env?.(t) ?? {};
    Object.assign(s.env, env);
    const run = hiveRun(s, row.args);
    assert.equal(run.code, 1, run.stderr);
    const id = onlyRun(s);
    const work = path.join(s.home, "runs", id, "work");
    // The user's own ssh command is kept, and run so that it can't ask anything.
    if (env.FAKE_SSH_RECORD !== undefined) {
      const runs = readFileSync(env.FAKE_SSH_RECORD, "utf8").split("example.invalid\n").slice(0, -1);
      assert.equal(runs.length, 2, "ssh is run once for each prepared repository");
      for (const args of runs) assert.match(args, /^-o\nBatchMode=yes\n/m);
    }

    for (const name of ["shop", "docs"] as const) {
      const worktree = path.join(work, "acme", name);
      const clone = s.clones[name];
      assert.equal(git(worktree, "rev-parse", "HEAD"), row.start?.(clone) ?? clone.head);
      assert.equal(git(worktree, "branch", "--show-current"), `hive/${id}`, `${name}'s worktree is on the run's branch`);
      const warning = new RegExp(`^hive: warning: acme/${name} starts its branch hive/${id} at its clone's HEAD, since ${row.warning?.source}$`, "m");
      if (row.warning === null) assert.doesNotMatch(run.stderr, /warning/);
      else assert.match(run.stderr, warning);
    }
    assert.equal(existsSync(path.join(work, "acme", "wiki")), false);

    const argv = readFileSync(path.join(s.record, "argv"), "utf8").split("\0").slice(0, -1);
    assertHandoffPrompt(argv[0]!, id);
    assert.deepEqual(argv.slice(1), [
      "--model=claude-test-model",
      "--permission-mode",
      "acceptEdits",
      "--allowedTools=Bash(hive handoff:*)",
      "--disallowedTools=Bash(hive answer:*),Bash(hive watch:*)",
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
      "--disallowedTools=Bash(hive answer:*),Bash(hive watch:*)",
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

/**
 * The stage build, then a delivery stage, deliver, as examples/sdlc's: its
 * gate, merge, takes merged or closed, each with an edge to end, and an edge
 * back to build on what the forge says. `edit` changes its lines.
 */
function delivery(edit: (lines: string) => string = (lines) => lines): string {
  const lines =
    "    deliver:\n      worker: foreman\n      prompt: Put the change up.\n      x-hive: { deliver: pull-request }\n" +
    "      gates:\n        merge:\n          prompt: Merge it?\n          outputs: merged or closed\n" +
    "          x-hive:\n            answers: [merged, closed]\n" +
    "      to:\n" +
    "        - stage: build\n          when: a check failed, or it conflicts\n          x-hive: { forge: [check-failed, conflict] }\n" +
    "        - stage: end\n          when: it is merged\n          x-hive: { answer: { merge: merged } }\n" +
    "        - stage: end\n          when: it is closed\n          x-hive: { answer: { merge: closed } }\n";
  return blueprint(stage("build", "deliver") + edit(lines));
}

/** A factory whose repositories are on the forge `forge`, or on none. */
function onForge(forge: string | null): string {
  return forge === null ? FACTORY : FACTORY.replace("repositories:\n", `codeForges: [${forge}]\nrepositories:\n`);
}

/** Clones whose origin names on GitHub the repository each is set for, acme/<name>. */
const onGithub: MakeClone = (t, name) => githubClone(t, name, "acme");

/** Clones whose origin names another repository on GitHub than the one each is set for. */
const otherOrigin: MakeClone = (t, name) => githubClone(t, `${name}-fork`);

const refusals: {
  name: string;
  files?: TreeFiles;
  unset?: string[];
  make?: MakeClone;
  env?: Record<string, string>;
  error: RegExp;
}[] = [
  {
    name: "a delivery stage whose gate does not list closed",
    files: {
      "factory.yaml":
        onForge("github") +
        delivery((lines) =>
          lines.replace("[merged, closed]", "[merged, lost]").replace("{ merge: closed }", "{ merge: lost }"),
        ),
    },
    make: onGithub,
    error: /the gate merge of the delivery stage deliver does not list closed under x-hive: answers, which says its pull requests were closed/,
  },
  {
    name: "a delivery stage with no edge for conflict",
    files: { "factory.yaml": onForge("github") + delivery((lines) => lines.replace("[check-failed, conflict]", "[check-failed]")) },
    make: onGithub,
    error: /the delivery stage deliver has no edge taken on conflict under x-hive: forge, and needs one, to the stage that fixes it/,
  },
  {
    name: "a delivery stage whose gate's answer takes no edge",
    files: {
      "factory.yaml":
        onForge("github") + delivery((lines) => lines.replace(/ {8}- stage: end\n {10}when: it is closed\n.*\n/, "")),
    },
    make: onGithub,
    error: /the answer closed to the gate merge of the delivery stage deliver takes no edge, and a delivery stage has no hand-off to go on from/,
  },
  {
    name: "a delivery stage whose repository names no codeForge",
    files: { "factory.yaml": onForge(null) + delivery() },
    make: onGithub,
    error: /^hive: acme\/shop names no codeForge, and the delivery stage deliver puts a run's work up only on github so far$/m,
  },
  {
    name: "a delivery stage whose repository is on gitlab",
    files: { "factory.yaml": onForge("gitlab") + delivery() },
    make: onGithub,
    error: /^hive: acme\/shop is on gitlab, and the delivery stage deliver puts a run's work up only on github so far$/m,
  },
  {
    name: "a delivery stage whose repository's origin names another repository",
    files: { "factory.yaml": onForge("github") + delivery() },
    make: otherOrigin,
    error: /^hive: the clone set for acme\/shop, .+, has the origin https:\/\/github\.com\/johngaynor\/shop-fork, which does not name github\.com\/acme\/shop, where the delivery stage deliver opens its pull request$/m,
  },
  {
    name: "a delivery stage whose repository's origin can't be reached",
    files: { "factory.yaml": onForge("github") + delivery() },
    make: (t, name) => {
      const clone = onGithub(t, name);
      rmSync(clone.origin!, { recursive: true, force: true });
      return clone;
    },
    error: /^hive: the clone set for acme\/shop, .+, can't reach its origin, where the delivery stage deliver pushes the run's branch: git ls-remote origin failed: .+$/m,
  },
  {
    name: "a delivery stage when gh is not signed in",
    files: { "factory.yaml": onForge("github") + delivery() },
    make: onGithub,
    env: { FAKE_GH_AUTH: "fail" },
    error: /^hive: the delivery stage deliver puts acme\/shop and acme\/docs up on GitHub with gh, which is not signed in: You are not logged into any GitHub hosts\. To log in, run: gh auth login$/m,
  },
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
    name: "a blueprint whose gate with a when has a name a hand-off's gates line can't give",
    files: {
      "factory.yaml":
        FACTORY + blueprint(stage("build", "end", gate("none", "          when: the change is risky\n" + ANSWERS))),
    },
    error: /the gate none of the stage build has a when, and a hand-off can't name it on its gates line, which takes names without commas, or none/,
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
    const s = setup(t, row.files, row.unset, row.make);
    Object.assign(s.env, row.env ?? {});
    const run = hiveRun(s);
    assert.equal(run.code, 1);
    assert.match(run.stderr, row.error);
    assert.equal(existsSync(path.join(s.home, "runs")), false);
    assert.deepEqual(readdirSync(s.record), []);
  });
}

const starts: {
  name: string;
  make?: MakeClone;
  /** The commit a repository starts at, from its clone. */
  start: (clone: TestClone) => string;
  base: string | null;
  from: "origin" | "head";
  /** Where hive log says each one starts, before its commit. */
  logged: string;
}[] = [
  { name: "clones with no origin", start: (clone) => clone.head, base: null, from: "head", logged: "HEAD" },
  {
    name: "clones with a remote",
    make: onSide,
    start: (clone) => git(clone.origin!, "rev-parse", "main"),
    base: "main",
    from: "origin",
    logged: "origin/main",
  },
];

for (const row of starts) {
  test(`hive run logs the run's start and its failed end, and hive log prints them in order, on ${row.name}`, (t) => {
    const s = setup(t, {}, [], row.make);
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
      events[0].repositories.map(({ name, commit, branch, base, from }: Record<string, string>) => ({ name, commit, branch, base, from })),
      (["shop", "docs"] as const).map((name) => ({
        name,
        commit: row.start(s.clones[name]),
        branch: `hive/${id}`,
        base: row.base,
        from: row.from,
      })),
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
    const short = (name: "shop" | "docs") => row.start(s.clones[name]).slice(0, 7);
    assert.equal(
      lines[0]!.replace(/^\S+Z {2}/, ""),
      `start    foreman foreman on "Add a footer", in acme/shop on hive/${id} from ${row.logged}@${short("shop")} acme/docs on hive/${id} from ${row.logged}@${short("docs")}`,
    );
    assert.match(lines[0]!, /^\S+Z {2}start/);
    assert.match(lines[1]!, /^\S+Z {2}end {6}failed: the session exited without a hand-off \(exit code 3\)$/);
  });
}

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
