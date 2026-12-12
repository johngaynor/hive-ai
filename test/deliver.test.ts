import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, deliveryEnv, git, githubClone, loggedEvents, runCli, tempDir, tempHome, writeTree } from "./helpers.ts";
import type { GithubClone, Run } from "./helpers.ts";
import { isAlive } from "../src/commands/resume.ts";
import { mergeBase, unsettled } from "../src/runner/worktree.ts";
import { foldRun, readEvents } from "../src/store/log.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");

/** An ask of two lines: the first is the pull request's title. */
const ASK = "Add a footer\nWith the year in it.";

/** A factory on GitHub with two repositories, whose blueprint builds, then delivers, as examples/sdlc does. */
const FACTORY = `schemaVersion: "0.1"
name: Delivery factory
codeForges: [github]
repositories:
  - owner: acme
    name: shop
  - owner: acme
    name: docs
workerDefaults:
  model: claude-test-model
blueprint:
  worker: foreman
  start:
    to: build
  stages:
    build:
      worker: foreman
      prompt: Make the change.
      to: deliver
    deliver:
      worker: foreman
      prompt: Put the change up.
      x-hive: { deliver: pull-request }
      gates:
        merge:
          prompt: Merge it?
          outputs: merged or closed
          x-hive:
            answers: [merged, closed]
      to:
        - stage: build
          when: a check failed, or it conflicts
          x-hive: { forge: [check-failed, conflict] }
        - stage: end
          when: it is merged
          x-hive: { answer: { merge: merged } }
        - stage: end
          when: it is closed
          x-hive: { answer: { merge: closed } }
`;

const BUILT = "stage: build\nstatus: done\nnext: deliver\noutputs: Added footer.html.\nsummary: Added the footer.";

interface Setup {
  home: string;
  tree: string;
  /** The folders the fake claude and the fake gh record into. */
  record: { claude: string; gh: string };
  clones: Record<"shop" | "docs", GithubClone>;
  env: Record<string, string | undefined>;
}

/**
 * A home with a GitHub clone set for acme/shop and acme/docs, the tree, the
 * fake claude, which hands build off once, after writing to each file `write`
 * names, from the run's work/, and the fake gh.
 */
function setup(t: TestContext, write: string[]): Setup {
  const home = tempHome(t);
  const record = { claude: tempDir(t), gh: tempDir(t) };
  const clones = { shop: githubClone(t, "shop", "acme"), docs: githubClone(t, "docs", "acme") };
  // None of the CLAUDE variables of the shell the tests run in, so that only the test's own reach the fake.
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("CLAUDE"));
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(inherited.map((name) => [name, undefined])),
    ...deliveryEnv(record.gh),
    HIVE_HOME: home,
    HIVE_RUN: undefined,
    HIVE_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: record.claude,
    FAKE_CLAUDE_AFTER_HANDOFF: "exit",
    FAKE_CLAUDE_1_BLOCK: BUILT,
    FAKE_CLAUDE_1_WRITE: write.length > 0 ? write.join(" ") : undefined,
  };
  for (const [name, clone] of Object.entries(clones)) {
    const set = runCli(["repo", "set", `acme/${name}`, clone.path], { env });
    assert.equal(set.code, 0, set.stderr);
  }
  const tree = writeTree(t, { "factory.yaml": FACTORY, "workers/foreman/worker.md": "---\nworkerRole: foreman\n---\nYou are the foreman.\n" });
  return { home, tree, record, clones, env };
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

/** The arguments of each call of the fake gh, in order. */
function ghCalls(s: Setup): string[][] {
  const count = Number(readFileSync(path.join(s.record.gh, "count"), "utf8"));
  return Array.from({ length: count }, (_, i) =>
    readFileSync(path.join(s.record.gh, `argv.${i + 1}`), "utf8").split("\0").slice(0, -1),
  );
}

/** The branches of a clone's origin that a run pushed. */
function runBranches(clone: GithubClone): string[] {
  const listed = git(clone.origin, "for-each-ref", "--format=%(refname:short)", "refs/heads/hive/");
  return listed === "" ? [] : listed.split("\n");
}

const opens: {
  name: string;
  /** What gh pr list gives for shop's branch: the pull request open on it already, or none. */
  open: { url: string; number: number } | null;
}[] = [
  { name: "a new pull request", open: null },
  // A run delivered again, as one picked up at the stage, finds its pull request open and brings it up to date.
  { name: "the pull request already open on the run's branch", open: { url: "https://github.com/acme/shop/pull/7", number: 7 } },
];

for (const row of opens) {
  test(`a delivery stage commits and pushes the change of the one repository that changed, and puts it up as ${row.name}, then the run waits for its checks`, (t) => {
    const s = setup(t, ["acme/shop/footer.html"]);
    if (row.open !== null) writeFileSync(path.join(s.record.gh, "open.json"), JSON.stringify([row.open]));
    const url = row.open?.url ?? "https://github.com/acme/shop/pull/1";
    const number = row.open?.number ?? 1;
    const run = hiveRun(s);
    const id = onlyRun(s);
    const branch = `hive/${id}`;
    assert.equal(run.code, 3, run.stderr);
    assert.match(run.stderr, new RegExp(`^hive: run ${id}: hive puts the run's work up at the stage deliver, with no session$`, "m"));
    assert.match(run.stderr, new RegExp(`^hive: run ${id} put acme/shop up as ${url}$`, "m"));
    assert.match(run.stderr, new RegExp(`^hive: run ${id} waits at the stage deliver for the checks of its pull requests: ${url}$`, "m"));
    // Only build ran a session: hive ran deliver itself.
    assert.equal(readFileSync(path.join(s.record.claude, "count"), "utf8").trim(), "1");

    // One commit, a child of the commit the run started at, on the run's branch in shop's origin, and none in docs'.
    const shop = s.clones.shop;
    assert.deepEqual(runBranches(shop), [branch]);
    assert.equal(git(shop.origin, "rev-parse", `${branch}^`), shop.head);
    assert.equal(git(shop.origin, "log", "-1", "--format=%s", branch), "Add a footer");
    assert.equal(git(shop.origin, "log", "-1", "--format=%b", branch), `hive run ${id}, stage deliver, entry 1.`);
    assert.equal(git(shop.origin, "diff-tree", "--no-commit-id", "--name-only", "-r", branch), "footer.html");
    assert.deepEqual(runBranches(s.clones.docs), []);
    // The clones' own branches are as they were.
    assert.equal(git(shop.path, "rev-parse", "main"), shop.head);

    // gh was asked once to open a pull request, or to bring the open one up to date, into main from the run's branch.
    const calls = ghCalls(s);
    assert.deepEqual(calls[0], ["auth", "status"]);
    assert.deepEqual(calls[1], ["pr", "list", "--repo", "acme/shop", "--head", branch, "--state", "open", "--json", "url,number"]);
    const fields = ["--base", "main", "--title", "Add a footer", "--body-file"];
    const opened = calls[2]!;
    assert.deepEqual(
      opened.slice(0, -1),
      row.open === null
        ? ["pr", "create", "--repo", "acme/shop", "--head", branch, ...fields]
        : ["pr", "edit", "7", "--repo", "acme/shop", ...fields],
    );
    assert.equal(calls.length, 3, calls.map((call) => call.join(" ")).join("\n"));
    const body = readFileSync(path.join(s.record.gh, "body.3"), "utf8");
    assert.ok(body.includes(`hive run \`${id}\``), body);
    assert.ok(body.includes("> Add a footer\n> With the year in it.\n"), body);
    assert.ok(body.includes("### build: done, next deliver\n\nAdded the footer.\n\n**Outputs:** Added footer.html.\n"), body);

    // The log has the pull requests, which hive log shows.
    const pulls = loggedEvents(s.home, id).at(-1)!;
    assert.equal(pulls.kind, "pulls");
    assert.deepEqual(pulls.pulls, [{ owner: "acme", name: "shop", url, number, head: branch }]);
    const log = runCli(["log", id], { env: s.env });
    assert.equal(log.code, 0, log.stderr);
    assert.match(log.stdout, new RegExp(`^\\S+Z {2}pulls {4}at deliver: acme/shop#${number} ${url}\n$`, "m"));

    // Nothing of the run runs: neither its hive nor its session.
    const state = foldRun(id, readEvents(s.home, id))!;
    assert.equal(state.status, "checking");
    assert.equal(isAlive(state.pid!), false);
    assert.equal(isAlive(state.sessionPid!), false);

    // hive waiting lists it, with its pull request.
    const waiting = runCli(["waiting"], { env: s.env });
    assert.equal(waiting.code, 0, waiting.stderr);
    assert.match(waiting.stdout, new RegExp(`^${id} {2}waits at the stage deliver for the checks of its pull requests, since \\S+Z\n {2}pull: {6}acme/shop#${number} ${url}\n$`));

    // hive resume, hive answer and hive handoff each refuse it, and log nothing.
    const before = readFileSync(path.join(s.home, "runs", id, "log.jsonl"), "utf8");
    const resumed = runCli(["resume", id], { env: s.env });
    assert.equal(resumed.code, 1, resumed.stderr);
    assert.match(resumed.stderr, new RegExp(`^hive: run ${id} waits at the stage deliver for the checks of its pull requests, ${url}, and there is nothing to pick up$`, "m"));
    const answered = runCli(["answer", id, "merge", "merged"], { env: s.env });
    assert.equal(answered.code, 1, answered.stderr);
    assert.match(answered.stderr, new RegExp(`waits at no gate: it waits at the stage deliver for the checks of its pull requests, ${url}`));
    assert.equal(readFileSync(path.join(s.home, "runs", id, "log.jsonl"), "utf8"), before);
    const handoff = runCli(["handoff", id], { env: s.env, input: "stage: deliver\nstatus: done\nnext: end\nsummary: Merged." });
    assert.equal(handoff.code, 1, handoff.stderr);
    assert.match(handoff.stderr, new RegExp(`run ${id} is at the stage deliver, which hive runs itself, with no session, so it takes no hand-off`));
    assert.equal(foldRun(id, readEvents(s.home, id))!.status, "checking");
  });
}

test("a delivery stage ends the run failed when no repository changed, saying there is nothing to put up, and opens no pull request", (t) => {
  const s = setup(t, []);
  const run = hiveRun(s);
  const id = onlyRun(s);
  assert.equal(run.code, 1, run.stderr);
  assert.match(
    run.stderr,
    new RegExp(`^hive: run ${id} failed: there is nothing to put up: no repository's worktree has changed since the run started$`, "m"),
  );
  assert.deepEqual(runBranches(s.clones.shop), []);
  assert.deepEqual(runBranches(s.clones.docs), []);
  assert.deepEqual(ghCalls(s), [["auth", "status"]]);
  const events = loggedEvents(s.home, id);
  assert.equal(events.some((event) => event.kind === "pulls"), false);
  assert.deepEqual([events.at(-1)!.kind, events.at(-1)!.outcome], ["end", "failed"]);
  assert.equal(existsSync(path.join(s.home, "runs", id, "pulls")), false);
});

test("a delivery stage that fails after it opened a pull request logs that pull request, and the run's end names it as still open", (t) => {
  const s = setup(t, ["acme/shop/footer.html", "acme/docs/footer.html"]);
  // docs' origin turns down every push, once shop's pull request is open.
  writeFileSync(path.join(s.clones.docs.origin, "hooks", "pre-receive"), "#!/bin/sh\necho 'pushes are closed' >&2\nexit 1\n", { mode: 0o755 });
  const run = hiveRun(s);
  const id = onlyRun(s);
  const url = "https://github.com/acme/shop/pull/1";
  assert.equal(run.code, 1, run.stderr);
  assert.match(
    run.stderr,
    new RegExp(`^hive: run ${id} failed: git push .+ failed in .+/work/acme/docs: .*pushes are closed.*\\. The pull request it opened before is still open: ${url}$`, "ms"),
  );
  assert.deepEqual(runBranches(s.clones.shop), [`hive/${id}`]);
  assert.deepEqual(runBranches(s.clones.docs), []);

  // The pull request that is open is logged before the run's end, and hive log shows it.
  const events = loggedEvents(s.home, id);
  assert.deepEqual(events.slice(-2).map((event) => event.kind), ["pulls", "end"]);
  assert.deepEqual(events.at(-2)!.pulls, [{ owner: "acme", name: "shop", url, number: 1, head: `hive/${id}` }]);
  assert.equal(events.at(-1)!.outcome, "failed");
  const log = runCli(["log", id], { env: s.env });
  assert.match(log.stdout, new RegExp(`^\\S+Z {2}pulls {4}at deliver: acme/shop#1 ${url}$`, "m"));
  // The run has ended, so it waits for nothing.
  assert.equal(foldRun(id, readEvents(s.home, id))!.status, "failed");
});

test("a merge of the default branch that a hive stopped before it kept its conflicts is read from git's index, never from an earlier merge's record", (t) => {
  const shop = githubClone(t, "shop");
  const plain = ["-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  const work = shop.path;
  const main = tempDir(t);
  git(main, "clone", "-q", shop.origin, ".");
  // Gives `file` one text on the run's branch and another on main, so that merging main in conflicts on it.
  const conflictOn = (file: string) => {
    writeFileSync(path.join(work, file), "The run's line.\n");
    git(work, "add", file);
    git(work, ...plain, "commit", "-q", "-m", `the run's ${file}`);
    writeFileSync(path.join(main, file), "main's line.\n");
    git(main, "add", file);
    git(main, ...plain, "commit", "-q", "-m", `main's ${file}`);
    git(main, "push", "-q", "origin", "main");
  };
  git(work, "checkout", "-q", "-b", "hive/run");

  // The first send-back's merge keeps a.txt, which the session settles and delivery commits.
  conflictOn("a.txt");
  assert.deepEqual(mergeBase(work, "main", "first"), { ok: true, files: ["a.txt"] });
  writeFileSync(path.join(work, "a.txt"), "Settled.\n");
  git(work, "add", "a.txt");
  git(work, ...plain, "commit", "-q", "--no-edit");

  // The second's merge is stopped once its record of a.txt is gone, here by a fetch that fails, and the merge is then
  // made as a hive stopped before it kept its conflicts leaves it.
  conflictOn("b.txt");
  git(work, "remote", "set-url", "origin", path.join(tempDir(t), "gone"));
  assert.equal(mergeBase(work, "main", "second").ok, false);
  git(work, "remote", "set-url", "origin", shop.url);
  git(work, "fetch", "-q", "origin", "main:refs/remotes/origin/main");
  assert.throws(() => git(work, "merge", "--no-commit", "--no-ff", "--quiet", "refs/remotes/origin/main"));

  // Picked up, the merge under way is read from git's index: b.txt, which still holds its markers.
  assert.deepEqual(mergeBase(work, "main", "second"), { ok: true, files: ["b.txt"] });
  assert.deepEqual(unsettled(work, "second"), { ok: true, files: ["b.txt"] });
});

const sessionGit: { name: string; does: string[][] }[] = [
  { name: "stages the file with its markers", does: [["add", "a.txt"]] },
  { name: "commits the merge itself, markers and all", does: [["add", "a.txt"], ["commit", "-q", "--no-edit"]] },
];

for (const row of sessionGit) {
  test(`a file left in conflict is still checked for markers when the session ${row.name}, and when hive is then stopped and picks the stage up`, (t) => {
    const shop = githubClone(t, "shop");
    const plain = ["-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
    const work = shop.path;
    const main = tempDir(t);
    git(main, "clone", "-q", shop.origin, ".");
    git(work, "checkout", "-q", "-b", "hive/run");
    writeFileSync(path.join(work, "a.txt"), "The run's line.\n");
    git(work, "add", "a.txt");
    git(work, ...plain, "commit", "-q", "-m", "the run's a.txt");
    writeFileSync(path.join(main, "a.txt"), "main's line.\n");
    git(main, "add", "a.txt");
    git(main, ...plain, "commit", "-q", "-m", "main's a.txt");
    git(main, "push", "-q", "origin", "main");

    assert.deepEqual(mergeBase(work, "main", "sent"), { ok: true, files: ["a.txt"] });
    for (const args of row.does) git(work, ...plain, ...args);
    assert.deepEqual(unsettled(work, "sent"), { ok: true, files: ["a.txt"] });
    // Picked up, the stage merges main in again for the same send-back, and keeps a.txt.
    assert.deepEqual(mergeBase(work, "main", "sent"), { ok: true, files: ["a.txt"] });
    assert.deepEqual(unsettled(work, "sent"), { ok: true, files: ["a.txt"] });
    // A later send-back's check takes none of this one's files.
    assert.deepEqual(unsettled(work, "later"), { ok: true, files: [] });
  });
}
