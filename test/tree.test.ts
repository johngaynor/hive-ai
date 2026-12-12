import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { REPO, runCli, tempDir, tempHome, writeTree } from "./helpers.ts";

const MINIMAL = realpathSync(path.join(REPO, "examples", "minimal"));
const ONE_STAGE = realpathSync(path.join(REPO, "examples", "one-stage"));

function trees(home: string): unknown {
  return JSON.parse(readFileSync(path.join(home, "trees.json"), "utf8"));
}

test("hive tree set lists each tree in HIVE_HOME, in place of the one listed under its name before, and hive tree remove takes it off", (t) => {
  const home = tempHome(t);
  const env = { HIVE_HOME: home };
  const first = runCli(["tree", "set", "nightly", MINIMAL], { env });
  assert.equal(first.stderr, "");
  assert.equal(first.code, 0);
  assert.equal(first.stdout, `nightly: ${MINIMAL}\n`);
  assert.equal(runCli(["tree", "set", "shop", MINIMAL], { env }).code, 0);
  assert.deepEqual(trees(home), { nightly: MINIMAL, shop: MINIMAL });
  assert.deepEqual(readdirSync(home).sort(), ["trees.json", "triggers"]);

  const again = runCli(["tree", "set", "nightly", ONE_STAGE], { env });
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(trees(home), { nightly: ONE_STAGE, shop: MINIMAL });

  const removed = runCli(["tree", "remove", "nightly"], { env });
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(removed.stdout, "nightly: removed\n");
  assert.deepEqual(trees(home), { shop: MINIMAL });

  // Each change of the list is logged, so that the schedules of a tree listed again are seen anew; one that changes nothing is not.
  assert.equal(runCli(["tree", "set", "shop", MINIMAL], { env }).code, 0);
  const listed = readFileSync(path.join(home, "triggers", "log.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(
    listed.map((event) => [event.kind, event.tree, event.folder]),
    [["listed", "nightly", MINIMAL], ["listed", "shop", MINIMAL], ["listed", "nightly", ONE_STAGE], ["listed", "nightly", null]],
  );
});

/** trees.json as hive writes it, with shop listed. */
const SHOP = `${JSON.stringify({ shop: MINIMAL }, null, 2)}\n`;

const refused: { name: string; args: (t: TestContext) => string[]; error: RegExp; trees?: string; unloggable?: true }[] = [
  {
    name: "a folder that is not a valid tree, with why",
    args: (t) => ["set", "broken", writeTree(t, { "factory.yaml": "schemaVersion: \"0.1\"\nname: Broken\n" })],
    error: /^factory\.yaml: repositories: is required\n(.*\n)*workers\/: declares no worker.*\nhive: .+ is not a valid tree, so it was not listed\n$/,
  },
  {
    name: "a missing folder",
    args: (t) => ["set", "gone", path.join(tempDir(t), "nothing")],
    error: /is not a valid tree, so it was not listed/,
  },
  { name: "a name that is not a tree's", args: () => ["set", "../up", MINIMAL], error: /^hive: \.\.\/up is not a tree's name/ },
  { name: "a remove of a name that is not listed", args: () => ["remove", "nightly"], error: /^hive: no tree is listed as nightly, so nothing was removed$/m },
  {
    name: "a set over a trees.json hive can't read",
    args: () => ["set", "nightly", MINIMAL],
    trees: '{"shop":',
    error: /^hive: .+trees\.json is not JSON hive can read: .+\nhive: nightly was not listed\n$/,
  },
  {
    name: "a remove from a trees.json hive can't read",
    args: () => ["remove", "shop"],
    trees: '{"shop":',
    error: /^hive: .+trees\.json is not JSON hive can read: .+\nhive: shop was not removed\n$/,
  },
  {
    name: "a set whose change the intake log can't record, and puts the list back as it was",
    args: () => ["set", "nightly", MINIMAL],
    trees: SHOP,
    unloggable: true,
    error: /^hive: EISDIR.+\nhive: nightly was not listed, since the intake log could not record it\n$/,
  },
  {
    name: "a remove whose change the intake log can't record, and puts the list back as it was",
    args: () => ["remove", "shop"],
    trees: SHOP,
    unloggable: true,
    error: /^hive: EISDIR.+\nhive: shop was not removed, since the intake log could not record it\n$/,
  },
];

for (const row of refused) {
  test(`hive tree refuses ${row.name}, and lists nothing`, (t) => {
    const home = tempHome(t);
    const file = path.join(home, "trees.json");
    if (row.trees !== undefined) {
      mkdirSync(home, { recursive: true });
      writeFileSync(file, row.trees);
    }
    // A folder where the intake log goes can't be appended to.
    const log = path.join(home, "triggers", "log.jsonl");
    if (row.unloggable) mkdirSync(log, { recursive: true });
    const run = runCli(["tree", ...row.args(t)], { env: { HIVE_HOME: home } });
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, row.error);
    assert.equal(existsSync(file) ? readFileSync(file, "utf8") : undefined, row.trees);
    if (row.unloggable) assert.deepEqual(readdirSync(log), []);
    else assert.equal(existsSync(path.join(home, "triggers")), false);
  });
}

test("hive tree takes set with a name and a path, or remove with a name, and nothing else", (t) => {
  const home = tempHome(t);
  for (const args of [["tree"], ["tree", "set", "nightly"], ["tree", "remove"], ["tree", "list"]]) {
    const run = runCli(args, { env: { HIVE_HOME: home } });
    assert.equal(run.code, 2, args.join(" "));
    assert.match(run.stderr, /^hive: tree takes set with a name and a path, or remove with a name\n\nUsage: hive tree set/, args.join(" "));
  }
});
