// Shared by the tests: temp folders, writing a tree, and running the CLI.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";

/** The repo's root folder. */
export const REPO = fileURLToPath(new URL("../", import.meta.url));

/** A new empty folder, removed once the test ends. */
export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hive-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A tree's files, by their path from its root. A file set to `undefined` is left out. */
export type TreeFiles = Record<string, string | undefined>;

/** Writes the files into a new temp folder and returns its path. */
export function writeTree(t: TestContext, files: TreeFiles): string {
  const root = tempDir(t);
  for (const [rel, text] of Object.entries(files)) {
    if (text === undefined) continue;
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return root;
}

export interface Run {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Runs `node src/cli.ts <args>` from the repo's root. */
export function runCli(args: string[]): Run {
  // Node 24 may warn that type stripping is experimental; that is Node's, not hive's.
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", path.join(REPO, "src", "cli.ts"), ...args],
    { cwd: REPO, encoding: "utf8" },
  );
  return { stdout: result.stdout, stderr: result.stderr, code: result.status };
}
