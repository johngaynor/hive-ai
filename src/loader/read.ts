// Reads an OFS tree's files. The loader is the only code in hive that reads a
// tree: everything else is given what it returns.
//
// It reads factory.yaml, workers/*/worker.md, automations/*/automation.md,
// webhooks/*.yaml, scorers/*/scorer.md, benchmarks/*/suite.yaml and
// benchmarks/*/tasks/*.yaml as SPEC §2 and §3 say: it follows no symlinks,
// turns CRLF and CR into LF, rejects duplicate YAML keys, and requires the ---
// fences around a worker's, an automation's or a scorer's frontmatter, keeping
// the body after them as the worker's prompt, the automation's run prompt or
// the scorer's rubric.

import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, visit } from "yaml";
import type { Document, Node as YamlNode } from "yaml";

/** One thing wrong with a tree, in the file it is in and, where there is one, the field. */
export interface TreeError {
  /** The file's path from the tree's root, such as `workers/foreman/worker.md`. */
  file: string;
  /** Where in the file, such as `workerDefaults.model` or `line 3`. */
  field?: string;
  message: string;
}

/** A YAML document that parsed, or `undefined` when it did not. */
export interface ParsedFile {
  file: string;
  data: unknown;
}

export interface WorkerFile {
  /** The worker's name, which is its folder's name (SPEC §2). */
  name: string;
  file: string;
  /** The frontmatter, or `undefined` when it could not be read. An empty frontmatter is `{}`. */
  frontmatter: unknown;
  /** The body after the closing fence: the worker's prompt. */
  prompt: string;
}

export interface AutomationFile {
  /** The automation's name, which is its folder's name (SPEC §2). */
  name: string;
  file: string;
  /** The frontmatter, or `undefined` when it could not be read. An empty frontmatter is `{}`. */
  frontmatter: unknown;
  /** The body after the closing fence: the prompt of each run it starts. */
  prompt: string;
}

export interface WebhookFile {
  /** The webhook source's name, which is its file's name without .yaml (SPEC §2). */
  name: string;
  file: string;
  /** The source, or `undefined` when it did not parse. */
  data: unknown;
}

export interface ScorerFile {
  /** Its folder's name in scorers/, a stable path; its identity is its `name` (SPEC §2). */
  slug: string;
  file: string;
  /** The frontmatter, or `undefined` when it could not be read. An empty frontmatter is `{}`. */
  frontmatter: unknown;
  /** The body after the closing fence: the scorer's rubric. */
  rubric: string;
}

export interface SuiteFile {
  /** Its folder's name in benchmarks/, a stable path; its identity is its `name` (SPEC §2). */
  slug: string;
  /** Its suite.yaml, from the tree's root. */
  file: string;
  /** The manifest, or `undefined` when it is missing or did not parse. */
  data: unknown;
  /** Each tasks/<slug>.yaml in the suite's folder, by its slug. */
  tasks: TaskFile[];
}

export interface TaskFile {
  /** Its file's name without .yaml, which the suite's `tasks` lists. */
  slug: string;
  file: string;
  /** The task, or `undefined` when it did not parse. */
  data: unknown;
}

export interface Tree {
  root: string;
  /** `undefined` when factory.yaml is missing or did not parse. */
  factory: ParsedFile | undefined;
  workers: WorkerFile[];
  automations: AutomationFile[];
  webhooks: WebhookFile[];
  scorers: ScorerFile[];
  benchmarks: SuiteFile[];
  /** Folders of resources this version of hive does not check yet, such as `runners/`. */
  unchecked: string[];
  errors: TreeError[];
}

/** Resource folders SPEC §2 lists that hive does not check yet. */
const UNCHECKED_FOLDERS = ["runners"];

const NOT_FOLLOWED = "is a symlink, which hive does not follow";

export function readTree(root: string): Tree {
  const tree: Tree = {
    root,
    factory: undefined,
    workers: [],
    automations: [],
    webhooks: [],
    scorers: [],
    benchmarks: [],
    unchecked: [],
    errors: [],
  };
  const rootKind = kindOf(root);
  if (rootKind !== "dir") {
    let message = "is not a folder";
    if (rootKind === "missing") message = "no such folder";
    else if (rootKind.startsWith("unreadable")) message = cantRead(rootKind);
    tree.errors.push({ file: root, message });
    return tree;
  }

  tree.factory = readFactory(root, tree.errors);
  tree.workers = readWorkers(root, tree.errors);
  tree.automations = readAutomations(root, tree.errors);
  tree.webhooks = readWebhooks(root, tree.errors);
  tree.scorers = readScorers(root, tree.errors);
  tree.benchmarks = readBenchmarks(root, tree.errors);
  tree.unchecked = UNCHECKED_FOLDERS.filter((name) => kindOf(path.join(root, name)) === "dir").map(
    (name) => `${name}/`,
  );
  return tree;
}

/** What a relative path in the tree points at, without following symlinks. */
export type TreeFileKind = "file" | "missing" | "outside" | "symlink" | "not-a-file" | `unreadable (${string})`;

/**
 * Says whether `rel` names a regular file inside the tree, checking each folder
 * on the way so that no symlink is followed and the path never leaves the root.
 */
export function treeFileKind(root: string, rel: string): TreeFileKind {
  if (path.isAbsolute(rel) || rel.includes("\\")) return "outside";
  const normal = path.posix.normalize(rel);
  if (normal === ".." || normal.startsWith("../")) return "outside";
  const parts = normal.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0) return "not-a-file";
  let at = root;
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    const kind = kindOf(at);
    if (kind === "missing") return "missing";
    if (kind === "symlink") return "symlink";
    if (kind.startsWith("unreadable")) return kind as TreeFileKind;
    const last = i === parts.length - 1;
    if (last) return kind === "file" ? "file" : "not-a-file";
    if (kind !== "dir") return "missing";
  }
  return "missing";
}

function readFactory(root: string, errors: TreeError[]): ParsedFile | undefined {
  const file = "factory.yaml";
  const text = readTreeFile(root, file, errors, "is missing; a factory tree has one at its root");
  if (text === undefined) return undefined;
  const parsed = parseYaml(text, file, 0, errors);
  return parsed.ok ? { file, data: parsed.data } : undefined;
}

function readWorkers(root: string, errors: TreeError[]): WorkerFile[] {
  const workers: WorkerFile[] = [];
  for (const name of folderNames(root, "workers", errors)) {
    const file = `workers/${name}/worker.md`;
    const text = readTreeFile(root, file, errors, "is missing; each folder in workers/ needs one");
    if (text === undefined) {
      workers.push({ name, file, frontmatter: undefined, prompt: "" });
      continue;
    }
    const { frontmatter, body } = parseFrontmatter(text, file, errors);
    workers.push({ name, file, frontmatter, prompt: body });
  }
  return workers;
}

function readAutomations(root: string, errors: TreeError[]): AutomationFile[] {
  const automations: AutomationFile[] = [];
  for (const name of folderNames(root, "automations", errors)) {
    const file = `automations/${name}/automation.md`;
    const text = readTreeFile(root, file, errors, "is missing; each folder in automations/ needs one");
    if (text === undefined) {
      automations.push({ name, file, frontmatter: undefined, prompt: "" });
      continue;
    }
    const { frontmatter, body } = parseFrontmatter(text, file, errors);
    automations.push({ name, file, frontmatter, prompt: body });
  }
  return automations;
}

/** Each webhooks/<name>.yaml. A symlink is reported and left out, and anything else that is not a .yaml file is left alone. */
function readWebhooks(root: string, errors: TreeError[]): WebhookFile[] {
  const webhooks: WebhookFile[] = [];
  for (const entry of listFolder(root, "webhooks", errors)) {
    if (!entry.name.endsWith(".yaml") || entry.isDirectory()) continue;
    const file = `webhooks/${entry.name}`;
    if (entry.isSymbolicLink()) {
      errors.push({ file, message: NOT_FOLLOWED });
      continue;
    }
    if (!entry.isFile()) continue;
    const text = readTreeFile(root, file, errors, "is missing");
    const parsed = text === undefined ? undefined : parseYaml(text, file, 0, errors);
    webhooks.push({ name: entry.name.slice(0, -".yaml".length), file, data: parsed?.ok ? parsed.data : undefined });
  }
  return webhooks;
}

function readScorers(root: string, errors: TreeError[]): ScorerFile[] {
  const scorers: ScorerFile[] = [];
  for (const slug of folderNames(root, "scorers", errors)) {
    const file = `scorers/${slug}/scorer.md`;
    const text = readTreeFile(root, file, errors, "is missing; each folder in scorers/ needs one");
    if (text === undefined) {
      scorers.push({ slug, file, frontmatter: undefined, rubric: "" });
      continue;
    }
    const { frontmatter, body } = parseFrontmatter(text, file, errors);
    scorers.push({ slug, file, frontmatter, rubric: body });
  }
  return scorers;
}

function readBenchmarks(root: string, errors: TreeError[]): SuiteFile[] {
  const suites: SuiteFile[] = [];
  for (const slug of folderNames(root, "benchmarks", errors)) {
    const file = `benchmarks/${slug}/suite.yaml`;
    const text = readTreeFile(root, file, errors, "is missing; each folder in benchmarks/ needs one");
    const parsed = text === undefined ? undefined : parseYaml(text, file, 0, errors);
    const tasks: TaskFile[] = [];
    const folder = `benchmarks/${slug}/tasks`;
    // A task's slug may start with a dot: OFS names no file in tasks/ that is not a task.
    for (const entry of listFolder(root, folder, errors, { dotNames: true })) {
      if (!entry.name.endsWith(".yaml") || entry.isDirectory()) continue;
      const taskFile = `${folder}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        errors.push({ file: taskFile, message: NOT_FOLLOWED });
        continue;
      }
      if (!entry.isFile()) continue;
      const taskText = readTreeFile(root, taskFile, errors, "is missing");
      const task = taskText === undefined ? undefined : parseYaml(taskText, taskFile, 0, errors);
      tasks.push({ slug: entry.name.slice(0, -".yaml".length), file: taskFile, data: task?.ok ? task.data : undefined });
    }
    suites.push({ slug, file, data: parsed?.ok ? parsed.data : undefined, tasks });
  }
  return suites;
}

/**
 * The names of the folders in the tree's folder `rel`, such as `workers`, in
 * order, or none when it is missing. A symlink in it is reported and left
 * out, and so is the folder itself when it is a symlink or can't be read.
 */
function folderNames(root: string, rel: string, errors: TreeError[]): string[] {
  const names: string[] = [];
  for (const entry of listFolder(root, rel, errors)) {
    if (entry.isSymbolicLink()) {
      errors.push({ file: `${rel}/${entry.name}/`, message: NOT_FOLLOWED });
      continue;
    }
    if (entry.isDirectory()) names.push(entry.name);
  }
  return names;
}

/**
 * What is in the tree's folder `rel`, sorted by name, or nothing when it is
 * missing. Names that start with a dot are left out, unless `dotNames` is
 * set. A folder that is a symlink, is not a folder or can't be read is
 * reported, and gives nothing.
 */
function listFolder(root: string, rel: string, errors: TreeError[], options: { dotNames?: boolean } = {}): Dirent[] {
  // Each folder on the way to it has been listed already, and is no symlink.
  const kind = kindOf(path.join(root, rel));
  if (kind === "missing") return [];
  if (kind === "symlink") {
    errors.push({ file: `${rel}/`, message: NOT_FOLLOWED });
    return [];
  }
  if (kind !== "dir") {
    errors.push({ file: `${rel}/`, message: kind.startsWith("unreadable") ? cantRead(kind) : "is not a folder" });
    return [];
  }
  let listed;
  try {
    listed = readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch (error) {
    errors.push({ file: `${rel}/`, message: cantRead(unreadable(error)) });
    return [];
  }
  return listed
    .filter((entry) => options.dotNames === true || !entry.name.startsWith("."))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Which version of a tree a benchmark ran: the commit of the git clone it is in, and whether its files have changed since. */
export interface TreeVersion {
  /**
   * The commit the clone's HEAD is at, or `null` when the tree is in no git
   * clone, or one with no commit, or its factory.yaml is not in that commit,
   * as for a tree in a folder the clone ignores.
   */
  commit: string | null;
  /** Whether git sees a change in the tree's files since that commit, or `null` with no commit. */
  changed: boolean | null;
}

/**
 * The commit the git clone that holds the tree is at, and whether the tree
 * has changed since: whether `git status` sees a change in its folder, or in
 * any of `files`, the files of the tree the loader read, from its root, each
 * of which counts though git ignores it. git reads the clone's .git, the
 * .gitignore files above the tree and the git config for it, outside the
 * tree's root, which CLAUDE.md allows here alone; it reaches no
 * remote and takes no lock. Each path is given to git as it is named, never
 * as a pattern, so that a file named with `*`, `?`, `[` or a leading `:`
 * names that file alone.
 */
export function treeVersion(root: string, files: readonly string[]): TreeVersion {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" };
  const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8", env });
  const ran = (result: ReturnType<typeof git>) => result.error === undefined && result.status === 0;
  const head = git("rev-parse", "--verify", "--quiet", "HEAD^{commit}");
  if (!ran(head)) return { commit: null, changed: null };
  const commit = head.stdout.trim();
  // A tree whose factory.yaml the commit does not hold is not in it at all.
  const tracked = git("ls-tree", "--name-only", commit, "--", "factory.yaml");
  if (!ran(tracked) || tracked.stdout.trim() === "") return { commit: null, changed: null };
  const folder = git("status", "--porcelain", "--untracked-files=all", "--", ".");
  // With no path, git status would look at the whole clone.
  const read = files.length === 0 ? null : git("status", "--porcelain", "--untracked-files=all", "--ignored=matching", "--", ...files);
  if (!ran(folder) || (read !== null && !ran(read))) return { commit, changed: null };
  return { commit, changed: folder.stdout.trim() !== "" || (read !== null && read.stdout.trim() !== "") };
}

/** Every file of the tree the loader read, from its root, as `readTree` gives them, and each stage prompt file the model names. */
export function treeFiles(tree: Tree, promptFiles: readonly string[]): string[] {
  return [
    ...(tree.factory === undefined ? [] : [tree.factory.file]),
    ...tree.workers.map((worker) => worker.file),
    ...tree.automations.map((automation) => automation.file),
    ...tree.webhooks.map((webhook) => webhook.file),
    ...tree.scorers.map((scorer) => scorer.file),
    ...tree.benchmarks.flatMap((suite) => [suite.file, ...suite.tasks.map((task) => task.file)]),
    ...promptFiles,
  ];
}

/** Reads a file of the tree as text with LF line endings, or records why it can't. */
export function readTreeFile(
  root: string,
  file: string,
  errors: TreeError[],
  whenMissing: string,
): string | undefined {
  const kind = treeFileKind(root, file);
  if (kind === "missing") errors.push({ file, message: whenMissing });
  else if (kind === "symlink") errors.push({ file, message: NOT_FOLLOWED });
  else if (kind.startsWith("unreadable")) errors.push({ file, message: cantRead(kind) });
  else if (kind !== "file") errors.push({ file, message: "is not a file" });
  if (kind !== "file") return undefined;
  let text;
  try {
    text = readFileSync(path.join(root, file), "utf8");
  } catch (error) {
    errors.push({ file, message: cantRead(unreadable(error)) });
    return undefined;
  }
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

/** Splits a worker.md, an automation.md or a scorer.md into its frontmatter, as data, and its body. */
function parseFrontmatter(
  text: string,
  file: string,
  errors: TreeError[],
): { frontmatter: unknown; body: string } {
  const lines = text.split("\n");
  const fence = /^---[ \t]*$/;
  if (!fence.test(lines[0] ?? "")) {
    errors.push({ file, field: "line 1", message: "must begin with a --- fence before its frontmatter" });
    return { frontmatter: undefined, body: "" };
  }
  const close = lines.findIndex((line, i) => i > 0 && fence.test(line));
  if (close === -1) {
    errors.push({ file, message: "has no closing --- fence after its frontmatter" });
    return { frontmatter: undefined, body: "" };
  }
  const body = lines.slice(close + 1).join("\n");
  const parsed = parseYaml(lines.slice(1, close).join("\n"), file, 1, errors);
  if (!parsed.ok) return { frontmatter: undefined, body };
  // SPEC §3: an empty frontmatter block is an empty mapping.
  return { frontmatter: parsed.data ?? {}, body };
}

/**
 * Parses one YAML document. Each error is recorded with its line, which
 * `lineOffset` moves to the line in the file the YAML starts after. A duplicate
 * key is recorded with the field it repeats.
 */
function parseYaml(
  text: string,
  file: string,
  lineOffset: number,
  errors: TreeError[],
): { ok: true; data: unknown } | { ok: false } {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { prettyErrors: false, lineCounter, uniqueKeys: true });
  if (doc.errors.length === 0) {
    // yaml lists no error for an alias with no anchor, nor for one inside
    // its own anchor, whose data never ends and would overflow the stack of
    // whatever walks it.
    const alias = badAlias(doc);
    if (alias) {
      const line = lineCounter.linePos(alias.offset).line + lineOffset;
      const message =
        alias.problem === "no anchor"
          ? `the alias *${alias.name} has no anchor before it`
          : `the alias *${alias.name} is inside its own anchor, so its data would never end`;
      errors.push({ file, field: `line ${line}`, message });
      return { ok: false };
    }
    // toJS throws, rather than listing an error, on more aliases than yaml allows.
    try {
      return { ok: true, data: doc.toJS() };
    } catch (error) {
      errors.push({ file, message: `can't be read as YAML: ${(error as Error).message}` });
      return { ok: false };
    }
  }
  for (const error of doc.errors) {
    const line = lineCounter.linePos(error.pos[0]).line + lineOffset;
    if (error.code === "DUPLICATE_KEY") {
      const at = keyPathAt(doc.contents, error.pos[0]);
      errors.push({
        file,
        field: at ? formatField(at) : `line ${line}`,
        message: `is a duplicate key (line ${line}); each key may appear once`,
      });
    } else {
      errors.push({ file, field: `line ${line}`, message: error.message });
    }
  }
  return { ok: false };
}

/**
 * The first alias in a document that has no anchor before it, or that is
 * inside the node its anchor is on. It reads the document once, in order,
 * keeping the last node each anchor was set on, as yaml resolves an alias to.
 * An alias can only name an anchor set before it, so a cycle always runs
 * through an anchor on a node the alias is inside.
 */
function badAlias(
  doc: Document,
): { name: string; offset: number; problem: "no anchor" | "cycle" } | undefined {
  const anchors = new Map<string, unknown>();
  let found: { name: string; offset: number; problem: "no anchor" | "cycle" } | undefined;
  visit(doc, (_, node, path) => {
    if (isAlias(node)) {
      const target = anchors.get(node.source);
      if (target !== undefined && !path.includes(target as never)) return undefined;
      found = {
        name: node.source,
        offset: node.range?.[0] ?? 0,
        problem: target === undefined ? "no anchor" : "cycle",
      };
      return visit.BREAK;
    }
    // An empty document's contents are null.
    const anchor = (node as { anchor?: string } | null)?.anchor;
    if (anchor) anchors.set(anchor, node);
    return undefined;
  });
  return found;
}

/** The path to the mapping key that starts at `offset`, such as `["blueprint", "stages", "a"]`. */
function keyPathAt(node: YamlNode | null, offset: number, at: (string | number)[] = []): (string | number)[] | undefined {
  if (isMap(node)) {
    for (const pair of node.items) {
      const key = isScalar(pair.key) ? String(pair.key.value) : String(pair.key);
      if (isScalar(pair.key) && pair.key.range?.[0] === offset) return [...at, key];
      const found = keyPathAt(pair.value as YamlNode | null, offset, [...at, key]);
      if (found) return found;
    }
  } else if (isSeq(node)) {
    for (const [i, item] of node.items.entries()) {
      const found = keyPathAt(item as YamlNode | null, offset, [...at, i]);
      if (found) return found;
    }
  }
  return undefined;
}

/** Writes a path into a document as `repositories[0].owner`. */
export function formatField(at: readonly (string | number)[]): string {
  let out = "";
  for (const part of at) {
    if (typeof part === "number") out += `[${part}]`;
    else out += out === "" ? part : `.${part}`;
  }
  return out;
}

/** What can't be read, with the error's code, such as `unreadable (EACCES)`. */
function unreadable(error: unknown): `unreadable (${string})` {
  return `unreadable (${(error as NodeJS.ErrnoException).code ?? (error as Error).message})`;
}

/** The message for a path that can't be read, such as `can't be read (EACCES)`. */
function cantRead(kind: string): string {
  return `can't be read ${kind.slice("unreadable ".length)}`;
}

/**
 * What a path is, without following a symlink. An error other than a missing
 * path, such as EACCES, gives `unreadable`, so that the tree is reported on
 * rather than hive crashing.
 */
function kindOf(p: string): "file" | "dir" | "symlink" | "other" | "missing" | `unreadable (${string})` {
  try {
    const stat = lstatSync(p);
    if (stat.isSymbolicLink()) return "symlink";
    if (stat.isDirectory()) return "dir";
    if (stat.isFile()) return "file";
    return "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      return "missing";
    }
    return unreadable(error);
  }
}
