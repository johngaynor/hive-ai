// Resolves a tree that readTree has read into the factory model everything
// after the loader works from. It refuses a tree that fails validation, so it
// reads only what has the shape the schemas give it.
//
// Each worker's settings cascade from workerDefaults to the worker, as SPEC §4
// says:
//
// - An omitted field inherits.
// - `null` inherits on model, runner, networkPolicy and harness.type, and
//   clears harness.reasoningLevel and harness.auth. An empty reasoningLevel
//   clears too.
// - secrets, mcpServers and hive's own x-hive.commands replace the inherited
//   list or map whole, and `[]` or `{}` clears it. An x-hive with no commands
//   inherits them.
// - networkPolicy has no place in workerDefaults: a worker inherits the
//   top-level networkPolicy of factory.yaml.
//
// Each record of the model, such as workers by name, is made with
// Object.fromEntries, which defines every name as the record's own property,
// so that a name the tree gives, such as __proto__, is kept as an entry rather
// than set as the record's prototype.
//
// The spec says `model: <id>` selects <id> on the runtime's default harness,
// and leaves how it meets a harness from the level above open. Hive reads it,
// at any level, as a sparse harness override of `type: claude-code` and
// `model: <id>`, so a reasoningLevel or auth from above still applies.

import { readTreeFile } from "./read.ts";
import type { Tree, TreeError } from "./read.ts";
import { validateTree } from "./validate.ts";
import type {
  BlueprintEdge,
  BlueprintGate,
  BlueprintScope,
  BlueprintStage,
  Deliver,
  EdgeAnswer,
  ForgeEvent,
  Harness,
  HarnessAuth,
  McpServer,
  NetworkPolicy,
  Repository,
  RequiredRepo,
  ResolvedFactory,
  ResolvedWorker,
} from "../model.ts";

/** The harness `model: <id>` selects. */
export const DEFAULT_HARNESS = "claude-code";

/** How many times a run may enter a stage, when neither the stage nor the blueprint sets `x-hive.maxEntries`. */
export const DEFAULT_MAX_ENTRIES = 5;

export type ResolveResult = { ok: true; factory: ResolvedFactory } | { ok: false; errors: TreeError[] };

/** The model of a tree, or every error that stops hive from making one, as `hive validate` gives them. */
export function resolve(tree: Tree): ResolveResult {
  const errors = validateTree(tree);
  if (errors.length > 0 || tree.factory === undefined) return { ok: false, errors };

  const factory = tree.factory.data as RawFactory;
  const forges = factory.codeForges ?? [];
  const onlyForge = forges.length === 1 ? forges[0]! : null;
  const repositories: Repository[] = factory.repositories.map((repo) => ({
    owner: repo.owner,
    name: repo.name,
    codeForge: repo.codeForge ?? onlyForge,
    deferred: repo.deferred ?? false,
  }));

  const defaults = factory.workerDefaults;
  const base: Settings = {
    harness: overrideHarness({ type: DEFAULT_HARNESS, model: "", reasoningLevel: null, auth: null }, defaults),
    runner: defaults.runner ?? null,
    networkPolicy: factory.networkPolicy == null ? null : policyOf(factory.networkPolicy),
    secrets: [...(defaults.secrets ?? [])],
    mcpServers: serversOf(defaults.mcpServers ?? {}),
    commands: [...(defaults["x-hive"]?.commands ?? [])],
  };

  const workers: [string, ResolvedWorker][] = [];
  let foreman: string | undefined;
  for (const file of tree.workers) {
    const raw = file.frontmatter as RawWorker;
    const role = raw.workerRole ?? "custom";
    if (role === "foreman") foreman = file.name;
    const resolved: ResolvedWorker = {
      name: file.name,
      description: raw.description ?? null,
      role,
      prompt: file.prompt,
      harness: overrideHarness(base.harness, raw),
      runner: raw.runner ?? base.runner,
      networkPolicy: raw.networkPolicy == null ? base.networkPolicy : policyOf(raw.networkPolicy),
      secrets: raw.secrets === undefined ? [...base.secrets] : [...raw.secrets],
      mcpServers: serversOf(raw.mcpServers ?? base.mcpServers),
      commands: [...(raw["x-hive"]?.commands ?? base.commands)],
      requiredRepos: (raw.requiredRepos ?? []).map((entry) => requiredRepo(entry, repositories)),
    };
    workers.push([file.name, resolved]);
  }

  const promptErrors: TreeError[] = [];
  const blueprint =
    factory.blueprint === undefined
      ? null
      : {
          worker: factory.blueprint.worker,
          ...scopeOf(tree.root, factory.blueprint, factory.blueprint["x-hive"]?.maxEntries ?? DEFAULT_MAX_ENTRIES, promptErrors),
        };
  if (promptErrors.length > 0) return { ok: false, errors: promptErrors };

  return {
    ok: true,
    factory: {
      name: factory.name,
      description: factory.description ?? null,
      repositories,
      // Validation has found exactly one foreman.
      foreman: foreman!,
      workers: Object.fromEntries(workers),
      blueprint,
    },
  };
}

// ---------------------------------------------------------------------------
// The settings of a level, as the schemas let them be written

interface RawHarness {
  type?: string | null;
  model?: string | null;
  reasoningLevel?: string | null;
  auth?: RawAuth | null;
}

interface RawAuth {
  source: "secret" | "environment";
  secretName?: string;
}

interface RawSettings {
  model?: string | null;
  harness?: RawHarness;
  runner?: string | null;
  secrets?: string[];
  mcpServers?: Record<string, McpServer>;
  "x-hive"?: RawHiveKeys;
}

/** Hive's own keys on a level, which validation has checked. */
interface RawHiveKeys {
  commands?: string[];
}

interface RawWorker extends RawSettings {
  description?: string | null;
  workerRole?: string | null;
  networkPolicy?: NetworkPolicy | null;
  requiredRepos?: { owner: string; name: string; codeForge?: string }[];
}

interface RawFactory {
  name: string;
  description?: string | null;
  codeForges?: string[];
  repositories: { owner: string; name: string; codeForge?: string; deferred?: boolean }[];
  networkPolicy?: NetworkPolicy | null;
  workerDefaults: RawSettings;
  blueprint?: { worker: string; "x-hive"?: RawHive } & RawScope;
}

/** Hive's own keys on a blueprint or a stage, which validation has checked. */
interface RawHive {
  maxEntries?: number;
  /** On a stage alone. */
  deliver?: Deliver;
}

interface RawScope {
  start: { to: RawEdges };
  stages: Record<string, RawStage>;
}

type RawEdges = string | { stage: string; when: string; "x-hive"?: unknown }[];

/** A gate's own keys under `x-hive`, which validation has checked. */
interface RawGateHive {
  answers?: string[];
}

interface RawStage {
  displayName?: string | null;
  description?: string | null;
  worker: string;
  inputs?: string;
  outputs?: string;
  prompt?: string | { file: string };
  gates?: Record<string, { when?: string; prompt: string; outputs: string; "x-hive"?: RawGateHive }>;
  to: RawEdges;
  start?: RawScope["start"];
  stages?: RawScope["stages"];
  "x-hive"?: RawHive;
}

/** What a worker inherits, resolved for the level above it. */
interface Settings {
  harness: Harness;
  runner: string | null;
  networkPolicy: NetworkPolicy | null;
  secrets: string[];
  mcpServers: Record<string, McpServer>;
  commands: string[];
}

// ---------------------------------------------------------------------------
// The rules

/** The harness a level gets from the one above it and its own `model` or `harness`. */
function overrideHarness(above: Harness, level: RawSettings): Harness {
  if (typeof level.model === "string") return { ...above, type: DEFAULT_HARNESS, model: level.model };
  const harness = level.harness;
  if (harness === undefined) return { ...above };
  const resolved = { ...above };
  if (typeof harness.type === "string") resolved.type = harness.type;
  // An empty model is kept: it defers to the harness's own default.
  if (typeof harness.model === "string") resolved.model = harness.model;
  if (harness.reasoningLevel !== undefined) {
    resolved.reasoningLevel = harness.reasoningLevel === null || harness.reasoningLevel === "" ? null : harness.reasoningLevel;
  }
  if (harness.auth !== undefined) resolved.auth = harness.auth === null ? null : authOf(harness.auth);
  return resolved;
}

function authOf(auth: RawAuth): HarnessAuth {
  return auth.source === "secret" ? { source: "secret", secretName: auth.secretName! } : { source: "environment" };
}

function policyOf(policy: NetworkPolicy): NetworkPolicy {
  const resolved: NetworkPolicy = {};
  if (policy.allowedHosts !== undefined) resolved.allowedHosts = [...policy.allowedHosts];
  if (policy.deniedHosts !== undefined) resolved.deniedHosts = [...policy.deniedHosts];
  return resolved;
}

function serversOf(servers: Record<string, McpServer>): Record<string, McpServer> {
  const resolved: [string, McpServer][] = [];
  for (const [name, server] of Object.entries(servers)) {
    const copy: McpServer = {};
    if (server.command !== undefined) copy.command = server.command;
    if (server.args !== undefined) copy.args = [...server.args];
    if (server.env !== undefined) copy.env = { ...server.env };
    if (server.url !== undefined) copy.url = server.url;
    if (server.headers !== undefined) copy.headers = { ...server.headers };
    resolved.push([name, copy]);
  }
  return Object.fromEntries(resolved);
}

/** A requiredRepos entry with its forge: its own, or that of the repository it names. */
function requiredRepo(entry: { owner: string; name: string; codeForge?: string }, repositories: readonly Repository[]): RequiredRepo {
  const declared = repositories.find((repo) => repo.owner === entry.owner && repo.name === entry.name);
  return { owner: entry.owner, name: entry.name, codeForge: entry.codeForge ?? declared?.codeForge ?? null };
}

// ---------------------------------------------------------------------------
// The blueprint

/**
 * A scope's start and stages. `maxEntries` is the blueprint's cap, which each
 * stage takes, nested scopes' too, unless it sets its own.
 */
function scopeOf(root: string, scope: RawScope, maxEntries: number, errors: TreeError[]): Omit<BlueprintScope, "worker"> {
  const stages: [string, BlueprintStage][] = [];
  for (const [name, stage] of Object.entries(scope.stages)) {
    let prompt: string | null = null;
    let promptFile: string | null = null;
    if (typeof stage.prompt === "string") {
      prompt = stage.prompt;
    } else if (stage.prompt !== undefined) {
      promptFile = stage.prompt.file;
      prompt = readTreeFile(root, promptFile, errors, "does not exist") ?? null;
    }
    const gates = Object.entries(stage.gates ?? {}).map(
      ([gate, raw]): [string, BlueprintGate] => {
        const answers = raw["x-hive"]?.answers;
        return [gate, { when: raw.when ?? null, prompt: raw.prompt, outputs: raw.outputs, answers: answers === undefined ? null : [...answers] }];
      },
    );
    const resolved: BlueprintStage = {
      name,
      displayName: stage.displayName ?? null,
      description: stage.description ?? null,
      worker: stage.worker,
      inputs: stage.inputs ?? null,
      outputs: stage.outputs ?? null,
      prompt,
      promptFile,
      scope: stage.stages === undefined ? null : scopeOf(root, { start: stage.start!, stages: stage.stages }, maxEntries, errors),
      gates: Object.fromEntries(gates),
      to: edgesOf(stage.to),
      maxEntries: stage["x-hive"]?.maxEntries ?? maxEntries,
      deliver: stage["x-hive"]?.deliver ?? null,
    };
    stages.push([name, resolved]);
  }
  return { start: edgesOf(scope.start.to), stages: Object.fromEntries(stages) };
}

function edgesOf(to: RawEdges): BlueprintEdge[] {
  if (typeof to === "string") return [{ stage: to, when: null, answer: null, forge: null }];
  return to.map((edge) => ({ stage: edge.stage, when: edge.when, answer: answerOf(edge["x-hive"]), forge: forgeOf(edge["x-hive"]) }));
}

/**
 * An edge's `x-hive.forge`, the forge's events that take it, or `null` when
 * its x-hive gives none. Validation has checked that it is a list of distinct
 * events.
 */
function forgeOf(hive: unknown): ForgeEvent[] | null {
  if (typeof hive !== "object" || hive === null || !Object.hasOwn(hive, "forge")) return null;
  const forge = (hive as { forge: unknown }).forge;
  return Array.isArray(forge) ? forge.map((event) => String(event) as ForgeEvent) : null;
}

/**
 * An edge's `x-hive.answer`, `{ <gate>: <answer> }`, as the gate and the
 * answer, or `null` when its x-hive gives none. Validation has checked that it
 * names one gate and one of its answers.
 */
function answerOf(hive: unknown): EdgeAnswer | null {
  if (typeof hive !== "object" || hive === null || !Object.hasOwn(hive, "answer")) return null;
  const answer = (hive as { answer: unknown }).answer;
  if (typeof answer !== "object" || answer === null) return null;
  const [entry] = Object.entries(answer);
  return entry === undefined ? null : { gate: entry[0], answer: String(entry[1]) };
}
