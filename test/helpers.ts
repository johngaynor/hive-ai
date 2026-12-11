// Shared by the tests: temp folders, writing a tree, a hive home, a git
// clone, running the CLI, or starting it to signal it, waiting on what a run
// logs, and an example tree's files with the hand-offs a run of examples/sdlc
// takes.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

function cliEnv(options: CliOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...process.env, ...options.env })) {
    if (value !== undefined) env[name] = value;
  }
  return env;
}

// Node 24 may warn that type stripping is experimental; that is Node's, not hive's.
const cliArgs = (args: string[]) => ["--disable-warning=ExperimentalWarning", path.join(REPO, "src", "cli.ts"), ...args];

/** Runs `node src/cli.ts <args>` from the repo's root. */
export function runCli(args: string[], options: CliOptions = {}): Run {
  const result = spawnSync(process.execPath, cliArgs(args), {
    cwd: REPO,
    encoding: "utf8",
    env: cliEnv(options),
    input: options.input ?? "",
  });
  return { stdout: result.stdout, stderr: result.stderr, code: result.status };
}

export interface StartedCli {
  /** The CLI's process, for a test to signal or kill. */
  child: ChildProcess;
  /** Resolves once it has exited and its output has closed. */
  done: Promise<Run>;
}

/**
 * Starts `node src/cli.ts <args>` from the repo's root without waiting for it,
 * with an empty stdin, so that a test can signal it, or kill it, while it runs.
 */
export function startCli(args: string[], options: Omit<CliOptions, "input"> = {}): StartedCli {
  const child = spawn(process.execPath, cliArgs(args), { cwd: REPO, env: cliEnv(options), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk) => (stdout += chunk));
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const done = new Promise<Run>((resolve) => child.on("close", (code) => resolve({ stdout, stderr, code })));
  return { child, done };
}

/** Resolves once `check` holds, read every 20 ms, or rejects, naming `what`, after `ms`. */
export function waitFor(check: () => boolean, what: string, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() > until) {
        clearInterval(timer);
        reject(new Error(`waited ${ms} ms for ${what}`));
      }
    }, 20);
  });
}

/** A run's events in the home, as the JSON its log holds, or none when it has no log yet. */
export function loggedEvents(home: string, id: string): Record<string, unknown>[] {
  const file = path.join(home, "runs", id, "log.jsonl");
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  // A line being written may not be whole yet.
  return text.split("\n").slice(0, -1).map((line) => JSON.parse(line));
}

/** Waits for the home's one run to log an event `match` holds to, and gives the run's id. */
export async function waitForEvent(home: string, match: (event: Record<string, unknown>) => boolean): Promise<string> {
  let id = "";
  await waitFor(() => {
    const runs = existsSync(path.join(home, "runs")) ? readdirSync(path.join(home, "runs")) : [];
    id = runs[0] ?? "";
    return runs.length === 1 && loggedEvents(home, id).some(match);
  }, "the event in the run's log");
  return id;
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

export interface GithubClone extends Clone {
  /** The bare repository its `origin` reaches, whose `HEAD` is `main`. */
  origin: string;
  /** The URL its `origin` is set to, which `insteadOf` maps onto `origin`. */
  url: string;
}

/**
 * A new git clone with one commit on `main`, pushed to a bare repository as
 * its `origin`. Its `origin` reads `https://github.com/<owner>/<name>`, of
 * johngaynor unless a test gives another owner, which the clone's
 * `url.<bare>.insteadOf` maps onto the bare repository, so that git reaches
 * no network. Both are removed once the test ends.
 */
export function githubClone(t: TestContext, name: string, owner = "johngaynor"): GithubClone {
  const origin = realpathSync(tempDir(t));
  git(origin, "init", "-q", "--bare", "-b", "main");
  const dir = realpathSync(tempDir(t));
  const url = `https://github.com/${owner}/${name}`;
  // As gitClone, with no hooks or signing of the machine's.
  const plain = (...args: string[]) =>
    git(dir, "-c", "user.name=hive test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", ...args);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), `The ${name} repository.\n`);
  git(dir, "add", "README.md");
  plain("commit", "-q", "-m", "first commit");
  git(dir, "remote", "add", "origin", url);
  git(dir, "config", `url.${origin}.insteadOf`, url);
  plain("push", "-q", "origin", "main");
  return { path: dir, head: git(dir, "rev-parse", "HEAD"), origin, url };
}

/** The fake gh, which a test's HIVE_GH names. */
export const FAKE_GH = path.join(REPO, "test", "fixtures", "fake-gh");

/**
 * What a test that delivers adds to hive's environment: the fake gh, which
 * records into `record`, and git with none of the machine's own settings, such
 * as its hooks or signing, and a name and email to commit with.
 */
export function deliveryEnv(record: string): Record<string, string> {
  return {
    HIVE_GH: FAKE_GH,
    FAKE_GH_RECORD: record,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "hive test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "hive test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
}

/** Runs git in a folder and gives its output, trimmed. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** The files of the example tree `name`, by their paths in it. */
export function exampleFiles(name: string): TreeFiles {
  const root = path.join(REPO, "examples", name);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(
    files.map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return [path.relative(root, file), readFileSync(file, "utf8")];
    }),
  );
}

/** The hand-off a session gives at each stage of examples/sdlc, as a run of it in the tests takes them. */
export const SDLC = {
  define: "stage: define\nstatus: done\nnext: plan\noutputs: Why: a footer. Done when: the page has a footer.\nsummary: Wrote the Specification.",
  plan: "stage: plan\nstatus: done\nnext: build\noutputs: Approach: add footer.html. Tests: a page test.\nsummary: Wrote the Plan.",
  build: "stage: build\nstatus: done\nnext: review\noutputs: Added footer.html and its test, and npm test passed.\nsummary: Built the footer.",
  sendBack: "stage: review\nstatus: done\nnext: build\noutputs: Not met: the page test does not check the footer's text.\nsummary: Sent the footer back to build.",
  rebuild: "stage: build\nstatus: done\nnext: review\noutputs: The page test checks the footer's text, and npm test passed.\nsummary: Fixed the page test.",
  pass: "stage: review\nstatus: done\nnext: deliver\noutputs: Every Done when item is met, and no defect found.\nsummary: The footer passed review.",
};
