import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { git, gitClone, runCli, tempDir, tempHome } from "./helpers.ts";

function repos(home: string): unknown {
  return JSON.parse(readFileSync(path.join(home, "repos.json"), "utf8"));
}

test("hive repo set records each clone in HIVE_HOME and changes nothing in it", (t) => {
  const home = tempHome(t);
  const shop = gitClone(t);
  const docs = gitClone(t);

  const first = runCli(["repo", "set", "acme/shop", shop.path], { env: { HIVE_HOME: home } });
  assert.equal(first.stderr, "");
  assert.equal(first.code, 0);
  assert.equal(first.stdout, `acme/shop: ${shop.path}\n`);
  // An owner may hold a /, so the name is what follows the last one.
  const second = runCli(["repo", "set", "acme/team/docs", docs.path], { env: { HIVE_HOME: home } });
  assert.equal(second.code, 0);

  assert.deepEqual(repos(home), { "acme/shop": shop.path, "acme/team/docs": docs.path });
  assert.deepEqual(readdirSync(home), ["repos.json"]);
  assert.equal(git(shop.path, "status", "--porcelain"), "");
  assert.equal(git(shop.path, "rev-parse", "HEAD"), shop.head);
});

test("hive repo set again puts the new clone in place of the old one", (t) => {
  const home = tempHome(t);
  const old = gitClone(t);
  const clone = gitClone(t);
  runCli(["repo", "set", "acme/shop", old.path], { env: { HIVE_HOME: home } });
  const run = runCli(["repo", "set", "acme/shop", clone.path], { env: { HIVE_HOME: home } });
  assert.equal(run.code, 0);
  assert.deepEqual(repos(home), { "acme/shop": clone.path });
});

const refused: { name: string; repo: string; path: (t: TestContext) => string; error: RegExp }[] = [
  { name: "a folder that is not a git clone", repo: "acme/shop", path: tempDir, error: /is not a git clone/ },
  {
    name: "a folder inside a clone",
    repo: "acme/shop",
    path: (t) => {
      const sub = path.join(gitClone(t).path, "sub");
      mkdirSync(sub);
      return sub;
    },
    error: /is not a git clone/,
  },
  { name: "a missing path", repo: "acme/shop", path: (t) => path.join(tempDir(t), "nothing"), error: /no such folder/ },
  { name: "a name with no owner", repo: "shop", path: (t) => gitClone(t).path, error: /shop is not an owner\/name/ },
  { name: "an empty name", repo: "acme/", path: (t) => gitClone(t).path, error: /acme\/ is not an owner\/name/ },
  { name: "an empty owner", repo: "/shop", path: (t) => gitClone(t).path, error: /\/shop is not an owner\/name/ },
];

for (const row of refused) {
  test(`hive repo set refuses ${row.name} and records nothing`, (t) => {
    const home = tempHome(t);
    const run = runCli(["repo", "set", row.repo, row.path(t)], { env: { HIVE_HOME: home } });
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, row.error);
    assert.equal(existsSync(path.join(home, "repos.json")), false);
  });
}
