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
// Each automation's settings cascade on from its worker's, SPEC §4's first
// chain, by the same rules, and its requiredRepos are added to the worker's
// rather than replacing them. An automation that names no worker starts the
// foreman's. An automation of a stage sets none of them, and its runs take
// the stage's worker's settings as they are.
//
// Each scorer's settings cascade from scorerDefaults to the scorer, SPEC §4's
// second chain, by the same rules: an omitted field inherits, and so does
// `runner: null`; secrets and mcpServers replace the inherited ones whole.
// A scorer never takes a model from workerDefaults: one set at neither level
// is "", which leaves it to Claude Code, as it does for a worker. The model
// keeps scorerDefaults' own model too, for a judge that is no scorer's, as a
// benchmark's correctness scorer.
//
// Automations are keyed by their folder's name and webhook sources by their
// file's name, which is each one's identity in OFS. Scorers and suites are
// keyed by their folder's name, their slug, which is a stable path; each keeps
// its name, which is its identity in OFS.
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
  AutomationTarget,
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
  RepoPin,
  Repository,
  RequiredRepo,
  ResolvedAutomation,
  ResolvedFactory,
  ResolvedScorer,
  ResolvedSuite,
  ResolvedWebhook,
  ResolvedWorker,
  ScorerTarget,
  SuiteTarget,
  Trigger,
  WorkerOverride,
} from "../model.ts";

/** The harness `model: <id>` selects. */
export const DEFAULT_HARNESS = "claude-code";

/** How many times a run may enter a stage, when neither the stage nor the blueprint sets `x-hive.maxEntries`. */
export const DEFAULT_MAX_ENTRIES = 5;

/** The share of eligible runs a scorer scores, as a percentage, when it sets no samplingRate. */
export const DEFAULT_SAMPLING_RATE = 100;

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
  const resolvedWorkers = new Map(workers);
  const automations = tree.automations.map(
    (file): [string, ResolvedAutomation] => [file.name, automationOf(file, resolvedWorkers, foreman!, blueprint, repositories)],
  );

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
      automations: Object.fromEntries(automations),
      webhooks: Object.fromEntries(tree.webhooks.map((file) => [file.name, webhookOf(file)])),
      scorers: Object.fromEntries(tree.scorers.map((file) => [file.slug, scorerOf(file, factory.scorerDefaults ?? {})])),
      benchmarks: Object.fromEntries(tree.benchmarks.map((suite) => [suite.slug, suiteOf(suite)])),
      scorerDefaults: { model: factory.scorerDefaults?.model ?? "" },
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
  scorerDefaults?: RawScorerSettings;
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

interface RawAutomation extends RawSettings {
  displayName?: string | null;
  enabled?: boolean;
  worker?: string;
  stage?: string;
  requiredRepos?: { owner: string; name: string; codeForge?: string }[];
  triggers: RawTrigger[];
}

interface RawTrigger {
  provider: string;
  event: string;
  filter?: Record<string, unknown>;
  schedule?: { name?: string | null; cron: string };
}

interface RawWebhook {
  authMode?: ResolvedWebhook["authMode"];
  signatureScheme?: string;
  secretName: string;
  deliveryIdHeader?: string;
  enabled?: boolean;
}

/** The settings scorerDefaults, or a scorer, may set. */
interface RawScorerSettings {
  model?: string;
  runner?: string | null;
  secrets?: string[];
  mcpServers?: Record<string, McpServer>;
}

interface RawScorer extends RawScorerSettings {
  name: string;
  description?: string | null;
  workers?: string[];
  stages?: string[];
  scopeMode?: "task";
  labels: { value: string; score: number; description?: string | null }[];
  passingScore: number;
  samplingRate?: number;
}

interface RawSuite {
  name: string;
  description?: string | null;
  worker?: string;
  stage?: string;
  scopeMode?: "task";
  correctnessScorer?: { runner?: string; model?: string };
  configurations?: { name: string; workers?: RawWorkerOverride[] }[];
  tasks?: string[];
  "x-hive"?: { answers?: Record<string, Record<string, string>> };
}

interface RawWorkerOverride {
  worker: string;
  model?: string;
  harness?: { type: string; model: string; auth?: RawAuth | null };
}

interface RawTask {
  title: string;
  prompt: string;
  successCriteria: string;
  tags?: string[];
  startingRepoRefs?: (string | { codeForge: string; owner: string; repo: string; ref: string })[];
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
export function overrideHarness(above: Harness, level: RawSettings): Harness {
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
// Automations and webhook sources

/**
 * An automation, with the settings of each run it starts: its worker's, or its
 * stage's worker's, with its own over them. Validation has found its worker,
 * or its stage in the blueprint, and the stage's worker.
 */
function automationOf(
  file: Tree["automations"][number],
  workers: ReadonlyMap<string, ResolvedWorker>,
  foreman: string,
  blueprint: BlueprintScope | null,
  repositories: readonly Repository[],
): ResolvedAutomation {
  const raw = file.frontmatter as RawAutomation;
  let target: AutomationTarget;
  let worker: ResolvedWorker;
  if (raw.stage !== undefined) {
    target = { stage: raw.stage };
    worker = workers.get(stageNamed(blueprint!, raw.stage)!.worker)!;
  } else {
    target = { worker: raw.worker ?? foreman };
    worker = workers.get(target.worker)!;
  }
  const requiredRepos = worker.requiredRepos.map((repo) => ({ ...repo }));
  for (const entry of raw.requiredRepos ?? []) {
    const repo = requiredRepo(entry, repositories);
    const listed = requiredRepos.some((other) => other.owner === repo.owner && other.name === repo.name && other.codeForge === repo.codeForge);
    if (!listed) requiredRepos.push(repo);
  }
  return {
    name: file.name,
    displayName: raw.displayName ?? null,
    enabled: raw.enabled ?? true,
    target,
    triggers: raw.triggers.map(triggerOf),
    prompt: file.prompt,
    settings: {
      harness: overrideHarness(worker.harness, raw),
      runner: raw.runner ?? worker.runner,
      networkPolicy: worker.networkPolicy === null ? null : policyOf(worker.networkPolicy),
      secrets: [...(raw.secrets ?? worker.secrets)],
      mcpServers: serversOf(raw.mcpServers ?? worker.mcpServers),
      commands: [...worker.commands],
      requiredRepos,
    },
  };
}

/** The stage of that name in a blueprint, in a nested scope too, where each name is used once. */
function stageNamed(scope: Pick<BlueprintScope, "stages">, name: string): BlueprintStage | undefined {
  for (const stage of Object.values(scope.stages)) {
    if (stage.name === name) return stage;
    const inner = stage.scope === null ? undefined : stageNamed(stage.scope, name);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

/** A trigger, with its schedule's name `null` when it omits one or sets it to null, which OFS reads as the same. */
function triggerOf(raw: RawTrigger): Trigger {
  const schedule = raw.schedule;
  return {
    provider: raw.provider,
    event: raw.event,
    filter: structuredClone(raw.filter ?? {}),
    schedule:
      schedule === undefined
        ? null
        : { name: schedule.name ?? null, cron: schedule.cron },
  };
}

function webhookOf(file: Tree["webhooks"][number]): ResolvedWebhook {
  const raw = file.data as RawWebhook;
  return {
    name: file.name,
    authMode: raw.authMode ?? "token",
    signatureScheme: raw.signatureScheme ?? null,
    secretName: raw.secretName,
    deliveryIdHeader: raw.deliveryIdHeader ?? null,
    enabled: raw.enabled ?? true,
  };
}

// ---------------------------------------------------------------------------
// Scorers and benchmarks

/** A scorer, with its settings inherited from scorerDefaults. */
function scorerOf(file: Tree["scorers"][number], defaults: RawScorerSettings): ResolvedScorer {
  const raw = file.frontmatter as RawScorer;
  let target: ScorerTarget;
  if (raw.workers !== undefined) target = { workers: [...raw.workers] };
  else if (raw.stages !== undefined) target = { stages: [...raw.stages] };
  else target = { scopeMode: "task" };
  return {
    slug: file.slug,
    name: raw.name,
    description: raw.description ?? null,
    target,
    labels: raw.labels.map((label) => ({ value: label.value, score: label.score, description: label.description ?? null })),
    passingScore: raw.passingScore,
    samplingRate: raw.samplingRate ?? DEFAULT_SAMPLING_RATE,
    model: raw.model ?? defaults.model ?? "",
    runner: raw.runner ?? defaults.runner ?? null,
    secrets: [...(raw.secrets ?? defaults.secrets ?? [])],
    mcpServers: serversOf(raw.mcpServers ?? defaults.mcpServers ?? {}),
    rubric: file.rubric,
  };
}

/** A suite, with its tasks in the order it lists them. */
function suiteOf(suite: Tree["benchmarks"][number]): ResolvedSuite {
  const raw = suite.data as RawSuite;
  let target: SuiteTarget;
  if (raw.worker !== undefined) target = { worker: raw.worker };
  else if (raw.stage !== undefined) target = { stage: raw.stage };
  else target = { scopeMode: "task" };
  // Validation has found a file for each task the suite lists.
  const files = new Map(suite.tasks.map((task) => [task.slug, task]));
  return {
    slug: suite.slug,
    name: raw.name,
    description: raw.description ?? null,
    target,
    correctnessScorer: { model: raw.correctnessScorer?.model ?? null, runner: raw.correctnessScorer?.runner ?? null },
    configurations: (raw.configurations ?? []).map((configuration) => ({
      name: configuration.name,
      workers: (configuration.workers ?? []).map(overrideOf),
    })),
    tasks: (raw.tasks ?? []).map((slug) => {
      const task = files.get(slug)!.data as RawTask;
      return {
        slug,
        title: task.title,
        prompt: task.prompt,
        successCriteria: task.successCriteria,
        tags: [...(task.tags ?? [])],
        startingRepoRefs: (task.startingRepoRefs ?? []).map(pinOf),
      };
    }),
    answers: Object.fromEntries(Object.entries(raw["x-hive"]?.answers ?? {}).map(([stage, gates]) => [stage, { ...gates }])),
  };
}

function overrideOf(raw: RawWorkerOverride): WorkerOverride {
  if (raw.harness === undefined) return { worker: raw.worker, model: raw.model!, harness: null };
  const harness: NonNullable<WorkerOverride["harness"]> = { type: raw.harness.type, model: raw.harness.model };
  if (raw.harness.auth !== undefined) harness.auth = raw.harness.auth === null ? null : authOf(raw.harness.auth);
  return { worker: raw.worker, model: null, harness };
}

/**
 * A task's pinned repository, from its shorthand,
 * `<forge>:<owner>/<repo>@<commit>`, where the owner may hold a `/` and the
 * name is what follows the last one, or from its object form.
 */
function pinOf(ref: string | { codeForge: string; owner: string; repo: string; ref: string }): RepoPin {
  if (typeof ref !== "string") return { codeForge: ref.codeForge, owner: ref.owner, name: ref.repo, commit: ref.ref };
  // The schema's pattern holds no : or @ in the forge, the owner or the name.
  const colon = ref.indexOf(":");
  const at = ref.lastIndexOf("@");
  const path = ref.slice(colon + 1, at);
  const slash = path.lastIndexOf("/");
  return { codeForge: ref.slice(0, colon), owner: path.slice(0, slash), name: path.slice(slash + 1), commit: ref.slice(at + 1) };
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
