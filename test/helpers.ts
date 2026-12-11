// Shared by the tests: temp folders, writing a tree, a hive home, a git
// clone, and running the CLI.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

export interface CliOptions {
  /** Variables set on top of the test's environment; one set to `undefined` is removed. */
  env?: Record<string, string | undefined>;
  /** What the CLI reads on its stdin; it reads an empty stdin when this is not given. */
  input?: string;
}

/** Runs `node src/cli.ts <args>` from the repo's root. */
export function runCli(args: string[], options: CliOptions = {}): Run {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...process.env, ...options.env })) {
    if (value !== undefined) env[name] = value;
  }
  // Node 24 may warn that type stripping is experimental; that is Node's, not hive's.
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", path.join(REPO, "src", "cli.ts"), ...args],
    { cwd: REPO, encoding: "utf8", env, input: options.input ?? "" },
  );
  return { stdout: result.stdout, stderr: result.stderr, code: result.status };
}

/** A path for a new HIVE_HOME, which does not exist yet, removed once the test ends. */
export function tempHome(t: TestContext): string {
  return path.join(tempDir(t), "hive");
}

export interface Clone {
  /** Its folder, with symlinks resolved, as hive records it. */
  path: string;
  /** The commit its HEAD is at. */
  head: string;
}

/** A new git clone with one commit, removed once the test ends. */
export function gitClone(t: TestContext): Clone {
  const dir = realpathSync(tempDir(t));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  git("init", "-q");
  writeFileSync(path.join(dir, "README.md"), "A repository.\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "first commit");
  return { path: dir, head: git("rev-parse", "HEAD") };
}

/** Runs git in a folder and gives its output, trimmed. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
