import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { REPO, tempDir } from "./helpers.ts";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";

// The only case that runs the built dist/ as npm installs it.
test("installing the package puts a hive command on the PATH that lists validate", (t) => {
  const dir = tempDir(t);
  const packed = JSON.parse(
    execFileSync(npm, ["pack", "--json", "--pack-destination", dir], { cwd: REPO, encoding: "utf8" }),
  ) as { filename: string }[];
  const tarball = path.join(dir, packed[0]!.filename);
  const prefix = path.join(dir, "prefix");
  execFileSync(npm, ["install", "-g", "--prefix", prefix, "--prefer-offline", "--no-audit", "--no-fund", tarball], {
    cwd: dir,
    encoding: "utf8",
  });
  const help = execFileSync(path.join(prefix, "bin", "hive"), ["--help"], { encoding: "utf8" });
  assert.match(help, /^\s+validate <tree>/m);
});
