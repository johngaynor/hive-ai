import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, deliveryEnv, git, githubClone, loggedEvents, runCli, startCli, tempDir, tempHome, waitFor, writeTree } from "./helpers.ts";
import type { GithubClone, Run } from "./helpers.ts";
import { foldRun, readEvents } from "../src/store/log.ts";
import { isAlive } from "../src/commands/resume.ts";

const FAKE_CLAUDE = path.join(REPO, "test", "fixtures", "fake-claude");

const ASK = "Add a footer";

/** A factory on GitHub with two repositories, whose blueprint builds, then delivers, as examples/sdlc does, with changes back to build. */
const FACTORY = `schemaVersion: "0.1"
name: Watch factory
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
          outputs: merged, closed or changes
          x-hive:
            answers: [merged, closed, changes]
      to:
        - stage: build
          when: a check failed, or it conflicts
          x-hive: { forge: [check-failed, conflict] }
        - stage: build
          when: the human asks for changes
          x-hive: { answer: { merge: changes } }
        - stage: end
          when: it is merged
          x-hive: { answer: { merge: merged } }
        - stage: end
          when: it is closed
          x-hive: { answer: { merge: closed } }
`;

const BUILT = "stage: build\nstatus: done\nnext: deliver\nsummary: Built the footer.";

interface Setup {
  home: string;
  tree: string;
  record: { claude: string; gh: string };
  clones: Record<"shop" | "docs", GithubClone>;
  env: Record<string, string | undefined>;
}

/**
 * A home with a GitHub clone set for acme/shop and acme/docs, the tree, the
 * fake gh and the fake claude, whose call <n> hands build off after writing
 * to the files `writes[n - 1]` names, from the run's work/.
 */
function setup(t: TestContext, writes: string[][], factory = FACTORY): Setup {
  const home = tempHome(t);
  const record = { claude: tempDir(t), gh: tempDir(t) };
  const clones = { shop: githubClone(t, "shop", "acme"), docs: githubClone(t, "docs", "acme") };
  const inherited = Object.keys(process.env).filter((name) => name.startsWith("CLAUDE"));
  const env: Record<string, string | undefined> = {
    ...Object.fromEntries(inherited.map((name) => [name, undefined])),
    ...deliveryEnv(record.gh),
    HIVE_HOME: home,
    HIVE_RUN: undefined,
    HIVE_WATCH_INTERVAL: undefined,
    HIVE_CLAUDE: FAKE_CLAUDE,
    FAKE_CLAUDE_RECORD: record.claude,
    FAKE_CLAUDE_AFTER_HANDOFF: "exit",
  };
  writes.forEach((files, i) => {
    env[`FAKE_CLAUDE_${i + 1}_BLOCK`] = BUILT;
    env[`FAKE_CLAUDE_${i + 1}_WRITE`] = files.join(" ");
  });
  for (const [name, clone] of Object.entries(clones)) {
    const set = runCli(["repo", "set", `acme/${name}`, clone.path], { env });
    assert.equal(set.code, 0, set.stderr);
  }
  const tree = writeTree(t, { "factory.yaml": factory, "workers/foreman/worker.md": "---\nworkerRole: foreman\n---\nYou are the foreman.\n" });
  return { home, tree, record, clones, env };
}

/** Runs the tree to its delivery stage, where it waits for its checks, and gives the run's id. */
function deliver(s: Setup): string {
  const before = new Set(runs(s));
  const run = runCli(["run", s.tree, ASK], { env: s.env });
  assert.equal(run.code, 3, run.stderr);
  assert.match(run.stderr, /hive watch asks to merge them once their checks pass/);
  const made = runs(s).filter((id) => !before.has(id));
  assert.equal(made.length, 1);
  return made[0]!;
}

function runs(s: Setup): string[] {
  try {
    return readdirSync(path.join(s.home, "runs")).sort();
  } catch {
    return [];
  }
}

function watch(s: Setup, env: Record<string, string | undefined> = {}): Run {
  return runCli(["watch", "--once"], { env: { ...s.env, ...env } });
}

interface PullFile {
  state: "OPEN" | "MERGED" | "CLOSED";
  /** The statusCheckRollup's state, or `null` for no rollup, as on a commit with no check. */
  checks: string | null;
  head?: string;
  /** Its mergeable, as CONFLICTING. */
  mergeable?: string;
  /** The rollup's contexts' nodes, each check on its head. */
  contexts?: Record<string, unknown>[];
  /** GitHub's mergeStateStatus, as BEHIND for one only behind its default branch, or none. */
  mergeState?: string;
}

/** Sets what the fake gh's GraphQL gives for a pull request. */
function setPull(s: Setup, name: "shop" | "docs", number: number, pull: PullFile): void {
  const json = {
    url: `https://github.com/acme/${name}/pull/${number}`,
    state: pull.state,
    headRefOid: pull.head ?? "c0ffee0000000000000000000000000000000000",
    mergeable: pull.mergeable ?? "MERGEABLE",
    statusCheckRollup: pull.checks === null ? null : { state: pull.checks, contexts: { nodes: pull.contexts ?? [] } },
    ...(pull.mergeState === undefined ? {} : { mergeStateStatus: pull.mergeState }),
  };
  writeFileSync(path.join(s.record.gh, `pull.acme.${name}.${number}.json`), JSON.stringify(json));
}

/** The arguments of each call of the fake gh, in order. */
function ghCalls(s: Setup): string[][] {
  const count = Number(readFileSync(path.join(s.record.gh, "count"), "utf8"));
  return Array.from({ length: count }, (_, i) =>
    readFileSync(path.join(s.record.gh, `argv.${i + 1}`), "utf8").split("\0").slice(0, -1),
  );
}

const graphqlCalls = (s: Setup) => ghCalls(s).filter((call) => call[0] === "api" && call[1] === "graphql");
const updateCalls = (s: Setup) => ghCalls(s).filter((call) => call[0] === "api" && call[1] === "-X");

/** How many times the fake claude has been run. */
const claudeCount = (s: Setup) => Number(readFileSync(path.join(s.record.claude, "count"), "utf8"));

/** No call of the fake gh merged a pull request. */
function mergedNothing(s: Setup): void {
  for (const call of ghCalls(s)) {
    assert.notDeepEqual(call.slice(0, 2), ["pr", "merge"], call.join(" "));
    assert.ok(!call.join(" ").includes("mutation"), call.join(" "));
  }
}

function logOf(s: Setup, id: string): string {
  return readFileSync(path.join(s.home, "runs", id, "log.jsonl"), "utf8");
}

const kindsOf = (s: Setup, id: string) => loggedEvents(s.home, id).map((event) => event.kind);
const stateOf = (s: Setup, id: string) => foldRun(id, readEvents(s.home, id))!;

test("hive watch asks GitHub about the pull requests of every waiting run in one call", (t) => {
  const s = setup(t, [["acme/shop/footer.html"], ["acme/docs/footer.html"]]);
  const shop = deliver(s);
  const docs = deliver(s);
  setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING" });
  setPull(s, "docs", 2, { state: "OPEN", checks: "PENDING" });
  const before = ghCalls(s).length;

  const watched = watch(s);
  assert.equal(watched.code, 0, watched.stderr);
  const calls = ghCalls(s).slice(before);
  assert.deepEqual(calls.map((call) => call.slice(0, 2).join(" ")), ["auth status", "api graphql"]);
  const asked = calls[1]!;
  // The pulls are numbered in the order of the runs' ids, which two runs made in the same second take from their
  // random part: so each repository is checked with its own number, whichever it is.
  const variables = Object.fromEntries(asked.filter((arg) => /^[onp]\d+=/.test(arg)).map((arg) => arg.split("=") as [string, string]));
  const asks = [0, 1].map((i) => `${variables[`o${i}`]}/${variables[`n${i}`]}#${variables[`p${i}`]}`).sort();
  assert.deepEqual(asks, ["acme/docs#2", "acme/shop#1"], asked.join(" "));
  // mergeStateStatus is in GitHub's merge info preview, which hides it from a query without its Accept header.
  assert.ok(asked.join(" ").includes("-H Accept: application/vnd.github.merge-info-preview+json"), asked.join(" "));
  // Each value is a variable of the query, never written into it.
  assert.ok(!asked.find((arg) => arg.startsWith("query="))!.includes("shop"));

  for (const [id, url] of [[shop, "https://github.com/acme/shop/pull/1"], [docs, "https://github.com/acme/docs/pull/2"]] as const) {
    const seen = loggedEvents(s.home, id).at(-1)!;
    assert.equal(seen.kind, "seen");
    assert.deepEqual(seen.pulls, [{ url, state: "open", head: "c0ffee0000000000000000000000000000000000", checks: "running", behind: false, conflict: false, failed: [] }]);
    assert.equal(stateOf(s, id).status, "checking");
    const log = runCli(["log", id], { env: s.env });
    assert.match(log.stdout, new RegExp(`^\\S+Z {2}seen {5}at deliver: ${url} open, head c0ffee0, checks running$`, "m"));
  }
  mergedNothing(s);
});

test("hive watch with no --once passes again until no run waits on GitHub, then exits 0", async (t) => {
  const s = setup(t, [["acme/shop/footer.html"], ["acme/docs/footer.html"]]);
  const shop = deliver(s);
  const docs = deliver(s);
  setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING" });
  setPull(s, "docs", 2, { state: "OPEN", checks: "PENDING" });

  const started = startCli(["watch"], { env: { ...s.env, HIVE_WATCH_INTERVAL: "0.1" } });
  await waitFor(() => graphqlCalls(s).length >= 2, "a second pass");
  assert.equal(stateOf(s, shop).status, "checking");
  setPull(s, "shop", 1, { state: "MERGED", checks: "SUCCESS" });
  setPull(s, "docs", 2, { state: "MERGED", checks: "SUCCESS" });
  const done = await started.done;
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stderr, /^hive: no run waits on GitHub$/m);
  assert.equal(stateOf(s, shop).status, "done");
  assert.equal(stateOf(s, docs).status, "done");
  mergedNothing(s);
});

const refusals: { name: string; env: Record<string, string>; says: RegExp }[] = [
  { name: "run from inside a run's session", env: { HIVE_RUN: "20261211T055237Z-a1b2" }, says: /HIVE_RUN says it was run from inside a run's session\nhive: nothing was changed/ },
  { name: "gh signed out", env: { FAKE_GH_AUTH: "fail" }, says: /gh is not signed in: You are not logged into any GitHub hosts.*\nhive: sign in with gh auth login/ },
  { name: "GitHub out of reach", env: { FAKE_GH_GRAPHQL: "fail" }, says: /GitHub could not be asked about the pull requests: .*error connecting to api.github.com/ },
];

for (const row of refusals) {
  test(`hive watch exits 1 and changes no log when ${row.name}`, (t) => {
    const s = setup(t, [["acme/shop/footer.html"]]);
    const id = deliver(s);
    setPull(s, "shop", 1, { state: "MERGED", checks: "SUCCESS" });
    const before = logOf(s, id);
    const watched = watch(s, row.env);
    assert.equal(watched.code, 1, watched.stderr);
    assert.match(watched.stderr, row.says);
    assert.equal(logOf(s, id), before);
  });
}

test("hive watch takes no interval that is not a positive number of seconds, and --once on no other command", (t) => {
  const s = setup(t, []);
  for (const interval of ["0", "-1", "soon"]) {
    const watched = runCli(["watch"], { env: { ...s.env, HIVE_WATCH_INTERVAL: interval } });
    assert.equal(watched.code, 2, watched.stderr);
    assert.match(watched.stderr, /HIVE_WATCH_INTERVAL is .*, and is a positive number of seconds/);
  }
  const waiting = runCli(["waiting", "--once"], { env: s.env });
  assert.equal(waiting.code, 2, waiting.stderr);
  assert.match(waiting.stderr, /--once is an option of hive watch alone/);
});

const gates: {
  name: string;
  checks: string | null;
  /** How long ago the watch first saw the head with no check, or `null` when it sees it first now. */
  firstSeen?: number;
  opens: boolean;
}[] = [
  { name: "running", checks: "PENDING", opens: false },
  { name: "passed", checks: "SUCCESS", opens: true },
  { name: "none, first seen now", checks: null, opens: false },
  { name: "none, first seen 4 minutes ago", checks: null, firstSeen: 4 * 60 * 1000, opens: true },
];

for (const row of gates) {
  test(`hive watch, with the checks ${row.name}, ${row.opens ? "opens" : "does not open"} the delivery stage's gate`, (t) => {
    const s = setup(t, [["acme/shop/footer.html"]]);
    const id = deliver(s);
    const url = "https://github.com/acme/shop/pull/1";
    const head = git(s.clones.shop.origin, "rev-parse", `hive/${id}`);
    setPull(s, "shop", 1, { state: "OPEN", checks: row.checks, head });
    if (row.firstSeen !== undefined) {
      const at = new Date(Date.now() - row.firstSeen).toISOString();
      const event = { kind: "seen", at, stage: "deliver", pulls: [{ url, state: "open", head, checks: "none", behind: false, conflict: false, failed: [] }] };
      appendFileSync(path.join(s.home, "runs", id, "log.jsonl"), `${JSON.stringify(event)}\n`);
    }

    const watched = watch(s);
    assert.equal(watched.code, 0, watched.stderr);
    const kinds = kindsOf(s, id);
    assert.deepEqual(kinds.slice(kinds.lastIndexOf("pulls") + 1), row.opens ? ["seen", "gate"] : ["seen"]);
    assert.equal(stateOf(s, id).status, row.opens ? "waiting" : "checking");

    // A second pass sees the same, and logs no second seen event, nor a second gate.
    const again = watch(s);
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual(kindsOf(s, id), kinds);

    const waiting = runCli(["waiting"], { env: s.env });
    assert.equal(waiting.code, 0, waiting.stderr);
    if (row.opens) {
      assert.match(watched.stderr, new RegExp(`run ${id}: the checks of its pull requests passed, so it waits at the gate merge`));
      assert.equal(
        waiting.stdout,
        [
          `${id}  waits at the gate merge of the stage deliver, since ${loggedEvents(s.home, id).at(-1)!.at}`,
          "  asks:      Merge it?",
          `  pull:      acme/shop#1 ${url}`,
          "  answers:   merged, closed or changes",
          "  on GitHub: merge or close the pull requests, which hive watch sees",
          `  answer it: hive answer ${id} merge <answer> [<words>], where <answer> is changes`,
          "",
        ].join("\n"),
      );
    } else {
      assert.match(waiting.stdout, /waits at the stage deliver for the checks of its pull requests/);
    }
    mergedNothing(s);
  });
}

const ends: {
  name: string;
  /** Whether a pass with the checks passed opens the gate first. */
  gateOpen: boolean;
  /** What GitHub shows of shop's pull request, and of docs', when the run put both up. */
  shop: PullFile["state"];
  docs?: PullFile["state"];
  outcome: "done" | "failed" | null;
}[] = [
  { name: "merged, with the gate open", gateOpen: true, shop: "MERGED", outcome: "done" },
  { name: "merged, with the gate not open yet", gateOpen: false, shop: "MERGED", outcome: "done" },
  { name: "closed without merging", gateOpen: false, shop: "CLOSED", outcome: "failed" },
  { name: "one merged and the other open", gateOpen: false, shop: "MERGED", docs: "OPEN", outcome: null },
];

for (const row of ends) {
  test(`hive watch, with the pull requests ${row.name}, ${row.outcome === null ? "leaves the run waiting" : `ends the run ${row.outcome}`}`, (t) => {
    const s = setup(t, [row.docs === undefined ? ["acme/shop/footer.html"] : ["acme/shop/footer.html", "acme/docs/footer.html"]]);
    const id = deliver(s);
    const shopUrl = "https://github.com/acme/shop/pull/1";
    if (row.gateOpen) {
      setPull(s, "shop", 1, { state: "OPEN", checks: "SUCCESS" });
      assert.equal(watch(s).code, 0);
      assert.equal(stateOf(s, id).status, "waiting");
    }
    setPull(s, "shop", 1, { state: row.shop, checks: "PENDING" });
    if (row.docs !== undefined) setPull(s, "docs", 2, { state: row.docs, checks: "PENDING" });
    const before = kindsOf(s, id).length;

    const watched = watch(s);
    assert.equal(watched.code, 0, watched.stderr);
    const state = stateOf(s, id);
    const added = loggedEvents(s.home, id).slice(before);
    mergedNothing(s);
    if (row.outcome === null) {
      assert.deepEqual(added.map((event) => event.kind), ["seen"]);
      assert.equal(state.status, "checking");
      return;
    }
    const answer = row.outcome === "done" ? "merged" : "closed";
    const words =
      answer === "merged"
        ? `GitHub shows the pull request merged: ${shopUrl}`
        : `GitHub shows a pull request closed without merging: ${shopUrl}`;
    // The gate is logged first when it has not opened.
    assert.deepEqual(
      added.map((event) => event.kind),
      ["seen", ...(row.gateOpen ? [] : ["gate"]), "answer", "resumed", "end"],
    );
    const recorded = added.find((event) => event.kind === "answer")!;
    assert.deepEqual([recorded.answer, recorded.by, recorded.words], [answer, "watch", words]);
    assert.equal(state.status, row.outcome);
    assert.equal(state.end!.reason, `the human answered the gate merge of the stage deliver: ${answer}, which takes the run to end. They said: ${words}`);
    assert.match(watched.stderr, new RegExp(`^hive: run ${id}: the gate merge is answered ${answer} by hive watch$`, "m"));
    const log = runCli(["log", id], { env: s.env });
    assert.match(log.stdout, new RegExp(`^\\S+Z {2}answer {3}${answer} to merge at deliver by hive watch: GitHub shows`, "m"));
  });
}

test("hive watch, when closed takes the run back to a stage rather than to end, keeps watching the run it carried on, which waits on GitHub again", (t) => {
  // The tree's closed edge goes back to build, which delivers again and waits for the new pull request's checks.
  const factory = FACTORY.replace("        - stage: end\n          when: it is closed", "        - stage: build\n          when: it is closed");
  assert.notEqual(factory, FACTORY);
  const s = setup(t, [["acme/shop/footer.html"], ["acme/shop/footer.html"]], factory);
  const id = deliver(s);
  setPull(s, "shop", 1, { state: "CLOSED", checks: "PENDING" });

  const watched = watch(s);
  assert.equal(watched.code, 0, watched.stderr);
  const kinds = kindsOf(s, id);
  assert.deepEqual(kinds.slice(kinds.lastIndexOf("answer")), ["answer", "resumed", "stage", "session", "handoff", "stage", "pulls"]);
  const state = stateOf(s, id);
  assert.equal(state.status, "checking");
  // The run waits on GitHub again, so the watch does not say that none does.
  assert.doesNotMatch(watched.stderr, /no run waits on GitHub/);
  mergedNothing(s);
});

for (const answer of ["merged", "closed"]) {
  test(`hive answer refuses ${answer} at the delivery stage's open gate, and records nothing`, (t) => {
    const s = setup(t, [["acme/shop/footer.html"]]);
    const id = deliver(s);
    setPull(s, "shop", 1, { state: "OPEN", checks: "SUCCESS" });
    assert.equal(watch(s).code, 0);
    const before = logOf(s, id);
    const answered = runCli(["answer", id, "merge", answer], { env: s.env });
    assert.equal(answered.code, 1, answered.stderr);
    assert.match(
      answered.stderr,
      new RegExp(`^hive: the gate merge of the delivery stage deliver is answered ${answer} only from GitHub: merge or close the pull requests on GitHub, where hive watch sees it\nhive: nothing was recorded$`, "m"),
    );
    assert.equal(logOf(s, id), before);
  });
}

test("hive watch leaves a run whose merged answer did not go on for hive resume, which ends it done", (t) => {
  const s = setup(t, [["acme/shop/footer.html"]]);
  const id = deliver(s);
  setPull(s, "shop", 1, { state: "OPEN", checks: "SUCCESS" });
  assert.equal(watch(s).code, 0);
  // As when the watch was killed once it had recorded merged.
  const answer = { kind: "answer", at: new Date().toISOString(), stage: "deliver", gate: "merge", answer: "merged", words: "GitHub shows the pull request merged.", by: "watch" };
  appendFileSync(path.join(s.home, "runs", id, "log.jsonl"), `${JSON.stringify(answer)}\n`);
  setPull(s, "shop", 1, { state: "MERGED", checks: "SUCCESS" });
  const before = logOf(s, id);

  const watched = watch(s);
  assert.equal(watched.code, 0, watched.stderr);
  assert.match(watched.stderr, new RegExp(`^hive: run ${id}: its answer merged to the gate merge is logged, and it did not go on: pick it up with hive resume ${id}$`, "m"));
  assert.equal(logOf(s, id), before);

  const resumed = runCli(["resume", id], { env: s.env });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(stateOf(s, id).status, "done");
  assert.deepEqual(kindsOf(s, id).slice(-2), ["resumed", "end"]);
});

test("hive answer changes at the delivery stage's gate sends the run back to build, which delivers again on the same branch and pull request", (t) => {
  const s = setup(t, [["acme/shop/footer.html"], ["acme/shop/footer.html"]]);
  const id = deliver(s);
  const url = "https://github.com/acme/shop/pull/1";
  setPull(s, "shop", 1, { state: "OPEN", checks: "SUCCESS" });
  assert.equal(watch(s).code, 0);
  // GitHub has the pull request open on the run's branch now.
  writeFileSync(path.join(s.record.gh, "open.json"), JSON.stringify([{ url, number: 1 }]));
  const before = ghCalls(s).length;

  const answered = runCli(["answer", id, "merge", "changes", "Name the year."], { env: s.env });
  assert.equal(answered.code, 3, answered.stderr);
  // build's session, resumed, is told the answer and the words.
  const message = readFileSync(path.join(s.record.claude, "argv.2"), "utf8").split("\0").at(-2)!;
  assert.ok(message.includes("Name the year."), message);
  const kinds = kindsOf(s, id);
  assert.deepEqual(kinds.slice(kinds.lastIndexOf("answer")), ["answer", "resumed", "stage", "session", "handoff", "stage", "pulls"]);

  // A second commit on the run's branch in shop's origin, and the same pull request brought up to date.
  const branch = `hive/${id}`;
  assert.equal(git(s.clones.shop.origin, "rev-list", "--count", `${s.clones.shop.head}..${branch}`), "2");
  const calls = ghCalls(s).slice(before);
  assert.deepEqual(calls.map((call) => call.slice(0, 3).join(" ")), [`pr list --repo`, "pr edit 1"]);
  assert.equal(ghCalls(s).filter((call) => call[0] === "pr" && call[1] === "create").length, 1);
  const state = stateOf(s, id);
  assert.equal(state.status, "checking");
  assert.deepEqual(state.checking!.pulls.map((pull) => pull.url), [url]);
  mergedNothing(s);
});

/** A check run of GitHub Actions on a pull request's head, as the rollup's contexts give it, in the check suite of the workflow run `suite`. */
function actionsCheck(name: string, id: number, status: string, conclusion: string | null, suite = 7): Record<string, unknown> {
  return {
    __typename: "CheckRun",
    databaseId: id,
    name,
    status,
    conclusion,
    detailsUrl: `https://github.com/acme/shop/actions/runs/${suite}/job/${id}`,
    checkSuite: { databaseId: suite, app: { slug: "github-actions" } },
  };
}

/** The message the fake claude's call `n` was started with, its last argument. */
function messageOf(s: Setup, n: number): string {
  return readFileSync(path.join(s.record.claude, `argv.${n}`), "utf8").split("\0").at(-2)!;
}

/**
 * Resolves once the run sent back is at its delivery stage again, with its
 * `pulls` events numbering `deliveries`, and its hive resume, the run's
 * pickup `pickup`, has exited.
 */
async function backAtDelivery(s: Setup, id: string, deliveries = 2, pickup = 1): Promise<void> {
  await waitFor(() => kindsOf(s, id).filter((kind) => kind === "pulls").length === deliveries, "the run back at its delivery stage");
  const resume = path.join(s.home, "runs", id, `resume.${pickup}.log`);
  await waitFor(() => existsSync(resume) && readFileSync(resume, "utf8").includes("hive watch asks to merge them"), "its hive resume to exit");
}

/** Pushes a commit to the repository's main that gives it its own `file`, which conflicts with the run's, and gives main's new head. */
function conflictOnMain(s: Setup, repo: "shop" | "docs" = "shop", file = "footer.html"): string {
  const clone = s.clones[repo];
  writeFileSync(path.join(clone.path, file), "The footer from main.\n");
  const plain = ["-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  git(clone.path, "add", file);
  git(clone.path, ...plain, "commit", "-q", "-m", "a footer on main");
  git(clone.path, "push", "-q", "origin", "main");
  return git(clone.origin, "rev-parse", "main");
}

/** Says that GitHub has shop's pull request `number` open on the run's branch, so that a delivery brings it up to date. */
function openOnGithub(s: Setup, number = 1): void {
  writeFileSync(path.join(s.record.gh, "open.json"), JSON.stringify([{ url: `https://github.com/acme/shop/pull/${number}`, number }]));
}

/** Resolves once the run has ended. */
async function ended(s: Setup, id: string): Promise<void> {
  await waitFor(() => stateOf(s, id).end !== null, "the run's end");
}

const failedChecks: {
  name: string;
  checks: string;
  contexts: Record<string, unknown>[];
  sendsBack: boolean;
}[] = [
  {
    name: "a check failed, with none running",
    checks: "FAILURE",
    contexts: [actionsCheck("tests", 11, "COMPLETED", "FAILURE"), actionsCheck("lint", 12, "COMPLETED", "SUCCESS")],
    sendsBack: true,
  },
  {
    name: "one check failed beside one still running",
    checks: "FAILURE",
    contexts: [actionsCheck("tests", 11, "COMPLETED", "FAILURE"), actionsCheck("lint", 12, "IN_PROGRESS", null)],
    sendsBack: false,
  },
  {
    name: "one check failed beside one of the same name still running in another workflow",
    checks: "FAILURE",
    contexts: [actionsCheck("tests", 11, "COMPLETED", "FAILURE", 7), actionsCheck("tests", 12, "IN_PROGRESS", null, 8)],
    sendsBack: false,
  },
];

for (const row of failedChecks) {
  test(`hive watch, when ${row.name}, ${row.sendsBack ? "sends the run back to build once for that head, with the check's name, link and log tail" : "does nothing yet"}`, async (t) => {
    const s = setup(t, [["acme/shop/footer.html"], ["acme/shop/footer.html"]]);
    const id = deliver(s);
    const head = git(s.clones.shop.origin, "rev-parse", `hive/${id}`);
    // 250 lines of the failed job's log, of which build is given the last 200.
    writeFileSync(path.join(s.record.gh, "log.11"), Array.from({ length: 250 }, (_, i) => `tests\tnpm test\tline ${i + 1}`).join("\n") + "\n");
    setPull(s, "shop", 1, { state: "OPEN", checks: row.checks, head, contexts: row.contexts });
    openOnGithub(s);
    const before = kindsOf(s, id).length;

    const watched = watch(s);
    assert.equal(watched.code, 0, watched.stderr);
    if (!row.sendsBack) {
      assert.deepEqual(kindsOf(s, id).slice(before), ["seen"]);
      assert.equal(stateOf(s, id).status, "checking");
      assert.ok(!ghCalls(s).some((call) => call[0] === "run"));
      return;
    }
    const sent = loggedEvents(s.home, id)[before + 1]!;
    assert.equal(sent.kind, "sendback");
    const url = "https://github.com/acme/shop/pull/1";
    const link = "https://github.com/acme/shop/actions/runs/7/job/11";
    const pulls = sent.pulls as { url: string; head: string; failed: { name: string; url: string; log: string }[] }[];
    assert.deepEqual(pulls.map((pull) => [pull.url, pull.head, pull.failed.map((check) => [check.name, check.url])]), [[url, head, [["tests", link]]]]);
    const tail = pulls[0]!.failed[0]!.log.split("\n");
    assert.equal(tail.length, 200);
    assert.deepEqual([tail[0], tail.at(-1)], ["tests\tnpm test\tline 51", "tests\tnpm test\tline 250"]);
    assert.ok(ghCalls(s).some((call) => call.join(" ") === "run view --job 11 --log-failed --repo acme/shop"));
    assert.match(watched.stderr, new RegExp(`run ${id}: hive watch saw a check fail on ${url}, so it sends the run back`));

    // The detached hive resume enters build, whose message holds the check's name, link and log tail, and delivers again.
    await backAtDelivery(s, id);
    const kinds = kindsOf(s, id);
    assert.deepEqual(kinds.slice(kinds.indexOf("sendback")), ["sendback", "resumed", "stage", "session", "handoff", "stage", "pulls"]);
    const message = messageOf(s, 2);
    for (const said of ["Sent back from the stage deliver: a check failed", "### tests", link, "line 250"]) assert.ok(message.includes(said), said);
    assert.ok(!message.includes("line 50\n"), message);
    const log = runCli(["log", id], { env: s.env });
    assert.match(log.stdout, new RegExp(`^\\S+Z {2}sendback {2}check-failed at deliver: ${url} at ${head.slice(0, 7)}, failed tests ${link}$`, "m"));

    assert.deepEqual(stateOf(s, id).checking!.pulls.map((pull) => pull.url), [url]);
    // GitHub still shows the same head failing: the next pass sends nothing back.
    const again = watch(s);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(kindsOf(s, id).filter((kind) => kind === "sendback").length, 1);
    assert.equal(stateOf(s, id).status, "checking");
    mergedNothing(s);
  });
}

const behinds: { name: string; env: Record<string, string>; says: RegExp }[] = [
  { name: "brings it up to date", env: {}, says: /is behind its default branch, so hive watch asked GitHub to bring it up to date at its head [0-9a-f]{7}$/m },
  {
    name: "says why when GitHub refuses",
    env: { FAKE_GH_UPDATE: "fail" },
    says: /GitHub did not bring https:\/\/github.com\/acme\/shop\/pull\/1 up to date at its head [0-9a-f]{7}: .*expected head sha didn't match current head ref.*; hive watch asks again once its head moves$/m,
  },
];

for (const row of behinds) {
  test(`hive watch, with a pull request only behind its default branch, ${row.name}, once for its head, and starts no session`, (t) => {
    const s = setup(t, [["acme/shop/footer.html"]]);
    const id = deliver(s);
    const url = "https://github.com/acme/shop/pull/1";
    const head = git(s.clones.shop.origin, "rev-parse", `hive/${id}`);
    setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING", head, mergeState: "BEHIND" });
    const sessions = claudeCount(s);

    const watched = watch(s, row.env);
    assert.equal(watched.code, 0, watched.stderr);
    assert.match(watched.stderr, row.says);
    assert.deepEqual(updateCalls(s), [["api", "-X", "PUT", "repos/acme/shop/pulls/1/update-branch", "-f", `expected_head_sha=${head}`]]);
    assert.equal(claudeCount(s), sessions);
    const kinds = kindsOf(s, id);
    assert.deepEqual(kinds.slice(kinds.lastIndexOf("pulls") + 1), ["seen", "updated"]);
    const updated = loggedEvents(s.home, id).at(-1)!;
    assert.deepEqual([updated.stage, updated.url, updated.head], ["deliver", url, head]);
    assert.equal(stateOf(s, id).status, "checking");
    const log = runCli(["log", id], { env: s.env });
    assert.match(log.stdout, new RegExp(`^\\S+Z {2}updated  at deliver: ${url} at head ${head.slice(0, 7)}, ${row.env.FAKE_GH_UPDATE ? "refused" : "asked"}`, "m"));

    // A second pass at the same head asks nothing more, and logs nothing.
    const again = watch(s, row.env);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(updateCalls(s).length, 1);
    assert.deepEqual(kindsOf(s, id), kinds);

    // At a new head, still behind, it asks again, at that head.
    const moved = "beef000000000000000000000000000000000000";
    setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING", head: moved, mergeState: "BEHIND" });
    assert.equal(watch(s, row.env).code, 0);
    assert.deepEqual(updateCalls(s).at(-1), ["api", "-X", "PUT", "repos/acme/shop/pulls/1/update-branch", "-f", `expected_head_sha=${moved}`]);
    assert.equal(updateCalls(s).length, 2);
    assert.equal(claudeCount(s), sessions);
    mergedNothing(s);
  });
}

const conflicts: { name: string; file: string; settles: boolean }[] = [
  { name: "settles the conflict, and deliver concludes the merge without forcing", file: "footer.html", settles: true },
  { name: "leaves the conflict markers, and deliver commits nothing and ends the run failed, naming the file", file: "footer.html", settles: false },
  { name: "leaves the conflict markers in a file whose name is not ASCII, and deliver ends the run failed, naming it", file: "pié.html", settles: false },
];

for (const row of conflicts) {
  test(`hive watch sends a run in conflict back to build, with main merged into its worktree, whose session ${row.name}`, async (t) => {
    const file = `acme/shop/${row.file}`;
    const s = setup(t, [[file], row.settles ? [] : [file]]);
    if (row.settles) s.env.FAKE_CLAUDE_2_SETTLE = file;
    const id = deliver(s);
    const branch = `hive/${id}`;
    const old = git(s.clones.shop.origin, "rev-parse", branch);
    const main = conflictOnMain(s, "shop", row.file);
    setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING", head: old, mergeable: "CONFLICTING" });
    openOnGithub(s);

    const watched = watch(s);
    assert.equal(watched.code, 0, watched.stderr);
    const url = "https://github.com/acme/shop/pull/1";
    assert.match(watched.stderr, new RegExp(`run ${id}: hive watch saw ${url} in conflict with its default branch, so it sends the run back`));
    const log = () => runCli(["log", id], { env: s.env }).stdout;
    if (!row.settles) {
      await ended(s, id);
      const state = stateOf(s, id);
      assert.equal(state.status, "failed");
      assert.equal(state.end!.reason, `acme/shop's merge of its default branch still has conflict markers in ${row.file}, which the stage before was to settle, so hive committed nothing`);
      // Nothing was committed or pushed: GitHub's branch is at its old head.
      assert.equal(git(s.clones.shop.origin, "rev-parse", branch), old);
      assert.equal(kindsOf(s, id).filter((kind) => kind === "pulls").length, 1);
      return;
    }
    await backAtDelivery(s, id);

    // build was told the file in conflict, and settled it in the merge of main.
    const message = messageOf(s, 2);
    for (const said of ["Sent back from the stage deliver: a conflict", `- ${file}`, "uncommitted"]) assert.ok(message.includes(said), said);
    assert.equal(git(s.clones.shop.origin, "show", `${branch}:${row.file}`), "Settled by call 2.");
    // The merge comes before build's entry is logged.
    const kinds = kindsOf(s, id);
    assert.deepEqual(kinds.slice(kinds.indexOf("sendback")), ["sendback", "resumed", "stage", "session", "handoff", "stage", "pulls"]);

    // deliver's next commit concludes the merge: two parents, the old head and main's.
    const [, ...parents] = git(s.clones.shop.origin, "rev-list", "--parents", "-n", "1", branch).split(" ");
    assert.deepEqual(parents, [old, main]);
    // The old head is an ancestor of the branch's new one, so the push was not forced.
    git(s.clones.shop.origin, "merge-base", "--is-ancestor", old, branch);
    assert.deepEqual(stateOf(s, id).checking!.pulls.map((pull) => pull.url), [url]);
    assert.match(log(), new RegExp(`^\\S+Z {2}sendback {2}conflict at deliver: ${url} at ${old.slice(0, 7)}$`, "m"));
    mergedNothing(s);
  });
}

test("hive resume, picking up a run stopped in the stage it was sent back to, tells that stage again what conflicts", async (t) => {
  // build's session, sent back, works until hive resume is stopped; the session picked up settles the conflict.
  const s = setup(t, [["acme/shop/footer.html"]]);
  const id = deliver(s);
  const branch = `hive/${id}`;
  const old = git(s.clones.shop.origin, "rev-parse", branch);
  const main = conflictOnMain(s);
  setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING", head: old, mergeable: "CONFLICTING" });
  openOnGithub(s);

  const watched = watch(s, { FAKE_CLAUDE_2_WAIT: "1" });
  assert.equal(watched.code, 0, watched.stderr);
  const resume = Number(/hive resume carries it on, pid (\d+)/.exec(watched.stderr)![1]);
  await waitFor(() => existsSync(path.join(s.record.claude, "pid.2")), "build's session");
  process.kill(resume, "SIGTERM");
  await waitFor(() => stateOf(s, id).status === "stopped", "the run to stop");

  const resumed = runCli(["resume", id], {
    env: { ...s.env, FAKE_CLAUDE_3_SETTLE: "acme/shop/footer.html", FAKE_CLAUDE_3_BLOCK: BUILT },
  });
  assert.equal(resumed.code, 3, resumed.stderr);
  const message = messageOf(s, 3);
  for (const said of ["picked it up here", "Sent back from the stage deliver: a conflict", "- acme/shop/footer.html"]) assert.ok(message.includes(said), said);
  const [, ...parents] = git(s.clones.shop.origin, "rev-list", "--parents", "-n", "1", branch).split(" ");
  assert.deepEqual(parents, [old, main]);
  assert.equal(git(s.clones.shop.origin, "show", `${branch}:footer.html`), "Settled by call 3.");
});

test("hive watch's send-back counts against build's cap, and a run past it ends failed, naming the stage", async (t) => {
  const factory = FACTORY.replace("      prompt: Make the change.\n", "      prompt: Make the change.\n      x-hive: { maxEntries: 1 }\n");
  assert.notEqual(factory, FACTORY);
  const s = setup(t, [["acme/shop/footer.html"]], factory);
  const id = deliver(s);
  writeFileSync(path.join(s.record.gh, "log.11"), "tests\tnpm test\tfailed\n");
  setPull(s, "shop", 1, { state: "OPEN", checks: "FAILURE", contexts: [actionsCheck("tests", 11, "COMPLETED", "FAILURE")] });

  const watched = watch(s);
  assert.equal(watched.code, 0, watched.stderr);
  await ended(s, id);
  const state = stateOf(s, id);
  assert.equal(state.status, "failed");
  assert.equal(state.end!.reason, "the stage build has been entered 1 time, its cap, so the run did not enter it again");
  assert.deepEqual(kindsOf(s, id).slice(-3), ["sendback", "resumed", "end"]);
});

test("hive watch moves the other runs on in the same pass while a run it sent back has its session at work", async (t) => {
  const s = setup(t, [["acme/shop/footer.html"], ["acme/docs/footer.html"]]);
  const shop = deliver(s);
  const docs = deliver(s);
  setPull(s, "shop", 1, { state: "OPEN", checks: "FAILURE", contexts: [actionsCheck("tests", 11, "COMPLETED", "FAILURE")] });
  setPull(s, "docs", 2, { state: "MERGED", checks: "SUCCESS" });
  const pid = path.join(s.record.claude, "pid.3");
  // shop's build, sent back, works until it is killed.
  t.after(() => {
    if (existsSync(pid)) {
      try {
        process.kill(Number(readFileSync(pid, "utf8")));
      } catch {
        // It has ended already.
      }
    }
  });

  const watched = watch(s, { FAKE_CLAUDE_3_WAIT: "1" });
  assert.equal(watched.code, 0, watched.stderr);
  // The watch has exited, docs has ended done, and shop's build session still runs.
  assert.equal(stateOf(s, docs).status, "done");
  await waitFor(() => existsSync(pid) && readFileSync(pid, "utf8").trim() !== "", "shop's build session");
  const session = Number(readFileSync(pid, "utf8"));
  assert.ok(isAlive(session));
  assert.equal(stateOf(s, shop).end, null);
  assert.equal(stateOf(s, shop).stage, "build");

  process.kill(session);
  await ended(s, shop);
  assert.equal(stateOf(s, shop).status, "failed");
});

test("hive watch asks no update of a pull request that is not behind", (t) => {
  const s = setup(t, [["acme/shop/footer.html"]]);
  deliver(s);
  for (const mergeState of ["CLEAN", "BLOCKED", "DIRTY", "UNKNOWN"]) {
    setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING", mergeState });
    assert.equal(watch(s).code, 0);
  }
  assert.deepEqual(updateCalls(s), []);
});

test("hive run, back at the delivery stage, takes in GitHub's update of the run's branch by a merge, and pushes without forcing", (t) => {
  const s = setup(t, [["acme/shop/footer.html"], ["acme/shop/footer.html"]]);
  const id = deliver(s);
  const branch = `hive/${id}`;
  // GitHub's Update branch: the default branch, with a commit since, merged into the run's branch on GitHub's side.
  const github = tempDir(t);
  git(github, "clone", "-q", s.clones.shop.origin, ".");
  const plain = (...args: string[]) => git(github, "-c", "user.name=GitHub", "-c", "user.email=noreply@github.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args);
  writeFileSync(path.join(github, "NEWS.md"), "News since the run started.\n");
  git(github, "add", "NEWS.md");
  plain("commit", "-q", "-m", "news on main");
  plain("push", "-q", "origin", "main");
  plain("checkout", "-q", branch);
  plain("merge", "-q", "--no-edit", "main");
  plain("push", "-q", "origin", branch);
  const update = git(github, "rev-parse", "HEAD");
  setPull(s, "shop", 1, { state: "OPEN", checks: "SUCCESS", head: update });
  assert.equal(watch(s).code, 0);
  writeFileSync(path.join(s.record.gh, "open.json"), JSON.stringify([{ url: "https://github.com/acme/shop/pull/1", number: 1 }]));

  const answered = runCli(["answer", id, "merge", "changes", "Name the year."], { env: s.env });
  assert.equal(answered.code, 3, answered.stderr);
  assert.equal(stateOf(s, id).status, "checking");
  const pushed = git(s.clones.shop.origin, "rev-parse", branch);
  assert.notEqual(pushed, update);
  // GitHub's commit is under the new head, which took it in by a merge, never by a rebase.
  git(s.clones.shop.origin, "merge-base", "--is-ancestor", update, pushed);
  assert.equal(git(s.clones.shop.origin, "rev-list", "--count", "--merges", `${update}..${pushed}`), "1");
  mergedNothing(s);
});

test("hive watch sends back a run that a hive watch still running carried on in its own process, and its hive resume takes it", async (t) => {
  // The tree's closed edge goes back to build, which hive watch runs in its own process.
  const factory = FACTORY.replace("        - stage: end\n          when: it is closed", "        - stage: build\n          when: it is closed");
  const s = setup(t, [["acme/shop/footer.html"], ["acme/shop/footer.html"], ["acme/shop/footer.html"]], factory);
  const id = deliver(s);
  setPull(s, "shop", 1, { state: "CLOSED", checks: "PENDING" });
  assert.equal(watch(s).code, 0);
  assert.equal(stateOf(s, id).status, "checking");
  // As a looping hive watch that carried the run on, which still runs: its pid, logged as the run's pickup, is alive.
  const file = path.join(s.home, "runs", id, "log.jsonl");
  const lines = readFileSync(file, "utf8").trimEnd().split("\n");
  const at = lines.findLastIndex((line) => JSON.parse(line).kind === "resumed");
  lines[at] = JSON.stringify({ ...JSON.parse(lines[at]!), pid: process.pid });
  writeFileSync(file, `${lines.join("\n")}\n`);
  writeFileSync(path.join(s.record.gh, "log.11"), "tests\tnpm test\tfailed\n");
  setPull(s, "shop", 2, { state: "OPEN", checks: "FAILURE", contexts: [actionsCheck("tests", 11, "COMPLETED", "FAILURE")] });

  const watched = watch(s);
  assert.equal(watched.code, 0, watched.stderr);
  await backAtDelivery(s, id, 3, 2);
  assert.doesNotMatch(readFileSync(path.join(s.home, "runs", id, "resume.2.log"), "utf8"), /still running/);
  assert.equal(stateOf(s, id).status, "checking");
});

test("two hive watch at once send a run back once, as only one claims its pickup", async (t) => {
  const s = setup(t, [["acme/shop/footer.html"], ["acme/shop/footer.html"]]);
  const id = deliver(s);
  writeFileSync(path.join(s.record.gh, "log.11"), "tests\tnpm test\tfailed\n");
  setPull(s, "shop", 1, { state: "OPEN", checks: "FAILURE", contexts: [actionsCheck("tests", 11, "COMPLETED", "FAILURE")] });
  openOnGithub(s);

  const watches = [startCli(["watch", "--once"], { env: s.env }), startCli(["watch", "--once"], { env: s.env })];
  for (const done of await Promise.all(watches.map((started) => started.done))) assert.equal(done.code, 0, done.stderr);
  await backAtDelivery(s, id);
  const kinds = kindsOf(s, id);
  assert.equal(kinds.filter((kind) => kind === "sendback").length, 1);
  // The watch that did not claim the run may log what it saw of GitHub at any point while the other sends it back, as
  // when it runs slower: a seen event is what a watch saw, which moves nothing, so the order is checked without them.
  const moves = kinds.slice(kinds.indexOf("sendback")).filter((kind) => kind !== "seen");
  assert.deepEqual(moves, ["sendback", "resumed", "stage", "session", "handoff", "stage", "pulls"]);
});

test("hive watch sends back a run in conflict in two repositories, and deliver pushes neither when one is left unsettled", async (t) => {
  // build's session, sent back, settles shop's footer and leaves docs' conflict markers in place.
  const s = setup(t, [["acme/shop/footer.html", "acme/docs/footer.html"], ["acme/docs/footer.html"]]);
  s.env.FAKE_CLAUDE_2_SETTLE = "acme/shop/footer.html";
  const id = deliver(s);
  const branch = `hive/${id}`;
  const heads = { shop: git(s.clones.shop.origin, "rev-parse", branch), docs: git(s.clones.docs.origin, "rev-parse", branch) };
  conflictOnMain(s, "shop");
  conflictOnMain(s, "docs");
  setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING", head: heads.shop, mergeable: "CONFLICTING" });
  setPull(s, "docs", 2, { state: "OPEN", checks: "PENDING", head: heads.docs, mergeable: "CONFLICTING" });

  const watched = watch(s);
  assert.equal(watched.code, 0, watched.stderr);
  await ended(s, id);
  const state = stateOf(s, id);
  assert.equal(state.status, "failed");
  assert.equal(state.end!.reason, "acme/docs's merge of its default branch still has conflict markers in footer.html, which the stage before was to settle, so hive committed nothing");
  // Neither branch moved on GitHub: shop's settled merge was not pushed either.
  assert.equal(git(s.clones.shop.origin, "rev-parse", branch), heads.shop);
  assert.equal(git(s.clones.docs.origin, "rev-parse", branch), heads.docs);
});

test("a claim hive watch handed on that no hive resume takes is given up when that hive resume refuses the run, and taken over once its process has ended", async (t) => {
  const s = setup(t, [["acme/shop/footer.html"], ["acme/shop/footer.html"]]);
  const id = deliver(s);
  const claim = path.join(s.home, "runs", id, "pickup.1");
  // As a looping hive watch that handed its claim on: hive resume, refusing a run that waits for its checks, gives it up.
  writeFileSync(claim, `${process.pid}\nhanded\n`);
  const refused = runCli(["resume", id], { env: { ...s.env, HIVE_PICKUP_TOKEN: "handed" } });
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(refused.stderr, /waits at the stage deliver for the checks of its pull requests/);
  assert.ok(!existsSync(claim));

  // A claim handed to a hive resume that ended before it took it is taken over by the watch's next send-back.
  const gone = spawnSync("true").pid!;
  writeFileSync(claim, `${gone}\nhanded\n`);
  writeFileSync(path.join(s.record.gh, "log.11"), "tests\tnpm test\tfailed\n");
  setPull(s, "shop", 1, { state: "OPEN", checks: "FAILURE", contexts: [actionsCheck("tests", 11, "COMPLETED", "FAILURE")] });
  openOnGithub(s);
  const watched = watch(s);
  assert.equal(watched.code, 0, watched.stderr);
  await backAtDelivery(s, id);
  assert.equal(kindsOf(s, id).filter((kind) => kind === "sendback").length, 1);
});

test("hive watch sends back a run in conflict whose head was made on GitHub, on a main that brings in a line like a conflict marker, and deliver settles it", async (t) => {
  const s = setup(t, [["acme/shop/footer.html"], []]);
  s.env.FAKE_CLAUDE_2_SETTLE = "acme/shop/footer.html";
  const id = deliver(s);
  const branch = `hive/${id}`;
  const clone = s.clones.shop.path;
  const plain = ["-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  // As GitHub's Update branch, or a person, does: a commit on the run's branch that the run's worktree never fetched.
  git(clone, "fetch", "-q", "origin", branch);
  git(clone, "checkout", "-q", "-b", "on-github", "FETCH_HEAD");
  writeFileSync(path.join(clone, "notes.txt"), "A note pushed on GitHub.\n");
  git(clone, "add", "notes.txt");
  git(clone, ...plain, "commit", "-q", "-m", "a note");
  git(clone, "push", "-q", "origin", `HEAD:${branch}`);
  const head = git(clone, "rev-parse", "HEAD");
  git(clone, "checkout", "-q", "main");
  // main brings in a doc that shows a conflict, which is none of the run's.
  const doc = "<<<<<<< ours\nour line\n=======\ntheir line\n>>>>>>> theirs";
  writeFileSync(path.join(clone, "CONFLICTS.md"), `${doc}\n`);
  git(clone, "add", "CONFLICTS.md");
  git(clone, ...plain, "commit", "-q", "-m", "a doc on conflicts");
  conflictOnMain(s);
  setPull(s, "shop", 1, { state: "OPEN", checks: "PENDING", head, mergeable: "CONFLICTING" });
  openOnGithub(s);

  const watched = watch(s);
  assert.equal(watched.code, 0, watched.stderr);
  await backAtDelivery(s, id);
  assert.equal(git(s.clones.shop.origin, "show", `${branch}:footer.html`), "Settled by call 2.");
  // main's doc is pushed as it is, and the commit made on GitHub is kept, with no forced push.
  assert.equal(git(s.clones.shop.origin, "show", `${branch}:CONFLICTS.md`), doc);
  git(s.clones.shop.origin, "merge-base", "--is-ancestor", head, branch);
});
