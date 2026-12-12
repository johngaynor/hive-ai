// The resolved factory model: one OFS tree as hive works from it, with each
// worker's settings inherited from workerDefaults, each automation's from its
// worker, and each scorer's from scorerDefaults, as SPEC §4 says. The loader makes it, and everything after
// the loader reads it, never the tree's files.

export interface ResolvedFactory {
  name: string;
  /** `null` when factory.yaml has none. */
  description: string | null;
  repositories: Repository[];
  /** The name of the one worker whose workerRole is foreman. */
  foreman: string;
  /** Every worker in workers/, by its name. */
  workers: Record<string, ResolvedWorker>;
  /** `null` when factory.yaml declares no blueprint. */
  blueprint: BlueprintScope | null;
  /**
   * Every automation in automations/, by its folder's name; `{}` when there
   * are none. A model an earlier hive logged has no such key.
   */
  automations: Record<string, ResolvedAutomation>;
  /**
   * Every webhook source in webhooks/, by its file's name without .yaml; `{}`
   * when there are none. A model an earlier hive logged has no such key.
   */
  webhooks: Record<string, ResolvedWebhook>;
  /**
   * Every scorer in scorers/, by its folder's name, its slug; `{}` when there
   * are none. A model an earlier hive logged has no such key.
   */
  scorers: Record<string, ResolvedScorer>;
  /**
   * Every benchmark suite in benchmarks/, by its folder's name, its slug; `{}`
   * when there are none. A model an earlier hive logged has no such key.
   */
  benchmarks: Record<string, ResolvedSuite>;
  /**
   * What scorerDefaults sets that a judge with no scorer of its own takes,
   * as a benchmark's correctness scorer does when its suite sets no model.
   * Its model is `""` when scorerDefaults sets none, which leaves it to Claude
   * Code. A model an earlier hive logged has no such key.
   */
  scorerDefaults: { model: string };
}

export interface Repository {
  owner: string;
  name: string;
  /** Its own codeForge, or the factory's only one, or `null` when codeForges lists none. */
  codeForge: string | null;
  deferred: boolean;
}

/** A repository a worker needs prepared for every run, as one factory.yaml declares. */
export interface RequiredRepo {
  owner: string;
  name: string;
  codeForge: string | null;
}

export interface ResolvedWorker {
  /** Its folder's name in workers/. */
  name: string;
  description: string | null;
  /** Its workerRole, which is `custom` when it is omitted or `null`. */
  role: string;
  /** The body of its worker.md, after the frontmatter. */
  prompt: string;
  harness: Harness;
  /** The runner's name in runners/, or `null` when none is set at any level. */
  runner: string | null;
  /** `null` when no policy applies, which allows egress; `{}` denies all non-platform egress. */
  networkPolicy: NetworkPolicy | null;
  /** The secret names exposed to its runs; `[]` when none are. */
  secrets: string[];
  /** The MCP servers exposed to its runs, by name; `{}` when none are. */
  mcpServers: Record<string, McpServer>;
  /**
   * The commands its sessions may run beside `hive handoff`, each alone or
   * with any arguments after it, from `x-hive.commands`; `[]` when none are.
   */
  commands: string[];
  requiredRepos: RequiredRepo[];
}

export interface Harness {
  /** Such as `claude-code`, which `model: <id>` selects. */
  type: string;
  /** `""` defers to the harness's own default model. */
  model: string;
  reasoningLevel: string | null;
  auth: HarnessAuth | null;
}

export type HarnessAuth = { source: "secret"; secretName: string } | { source: "environment" };

export interface NetworkPolicy {
  allowedHosts?: string[];
  deniedHosts?: string[];
}

export interface McpServer {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** The blueprint's root scope, or a nested scope inside a stage. */
export interface BlueprintScope {
  /** The worker that drives the scope. */
  worker: string;
  /** The scope's entry edges, in order. */
  start: BlueprintEdge[];
  /** The scope's stages by name, in workflow order. */
  stages: Record<string, BlueprintStage>;
}

export interface BlueprintStage {
  name: string;
  displayName: string | null;
  description: string | null;
  worker: string;
  inputs: string | null;
  outputs: string | null;
  /** A leaf stage's prompt, read in from its file when it names one; `null` for a nested scope. */
  prompt: string | null;
  /** The file the prompt was read from, from the tree's root, or `null` when it is inline or there is none. */
  promptFile: string | null;
  /** A nested scope's start and stages; `null` for a leaf stage. */
  scope: Omit<BlueprintScope, "worker"> | null;
  /** The stage's human gates by name, in order. */
  gates: Record<string, BlueprintGate>;
  /** The stage's outgoing edges, in order. */
  to: BlueprintEdge[];
  /**
   * How many times a run may enter the stage, from its own `x-hive.maxEntries`,
   * or the blueprint's, or 5. A run that would enter it once more ends failed.
   */
  maxEntries: number;
  /**
   * How hive itself runs the stage, from its `x-hive.deliver`, with no
   * session: `pull-request` puts the run's work up as a pull request into each
   * changed repository's default branch. `null` for a stage a worker's session
   * runs. A model an earlier hive logged has no such key, which reads as `null`.
   */
  deliver: Deliver | null;
}

/** How a delivery stage puts the run's work up. */
export type Deliver = "pull-request";

/** What the forge says of a delivery stage's pull requests, which an edge's `x-hive.forge` names. */
export type ForgeEvent = "check-failed" | "conflict";

export interface BlueprintEdge {
  /** A sibling stage's name, or `end`. */
  stage: string;
  /** `null` for an unconditional edge, a `to: <stage>`. */
  when: string | null;
  /**
   * The answer to a gate of the edge's stage that takes the edge, from its
   * `x-hive.answer`, as `{ <gate>: <answer> }`, or `null`. Only that answer
   * takes it: a hand-off's `next` never does. A model a hive before gates
   * logged in a run's start has no such key.
   */
  answer: EdgeAnswer | null;
  /**
   * What the forge says of a delivery stage's pull requests that takes the
   * edge, from its `x-hive.forge`, as `[check-failed, conflict]`, or `null`.
   * A model an earlier hive logged has no such key, which reads as `null`.
   */
  forge: ForgeEvent[] | null;
}

/** The gate, and the one of its answers, that takes an edge. */
export interface EdgeAnswer {
  gate: string;
  answer: string;
}

export interface BlueprintGate {
  when: string | null;
  prompt: string;
  outputs: string;
  /**
   * The answers a human may give the gate, from its `x-hive.answers`, or
   * `null` when it lists none, which hive does not run. An answer that an
   * edge of the stage names takes that edge, and every other passes the gate.
   * A model a hive before gates logged in a run's start has no such key.
   */
  answers: string[] | null;
}

/** What an automation's runs start: a worker's session, or a stage of the blueprint. */
export type AutomationTarget = { worker: string } | { stage: string };

export interface ResolvedAutomation {
  /** Its folder's name in automations/. */
  name: string;
  displayName: string | null;
  /** Whether it starts runs; `true` when it is omitted. */
  enabled: boolean;
  /** The worker it names, or the foreman when it names none, or its stage. */
  target: AutomationTarget;
  /** What starts a run of it, in the order it lists them; at least one. */
  triggers: Trigger[];
  /** The body of its automation.md, after the frontmatter: the prompt each run it starts is given. */
  prompt: string;
  /**
   * The settings of each run it starts: its worker's, with its own `model`
   * or `harness`, `runner`, `secrets` and `mcpServers` over them by the rules
   * of SPEC §4, and its `requiredRepos` added to the worker's, each once. An
   * automation of a stage sets none of them, and takes its stage's worker's
   * settings as they are.
   */
  settings: Pick<ResolvedWorker, "harness" | "runner" | "networkPolicy" | "secrets" | "mcpServers" | "commands" | "requiredRepos">;
}

export interface Trigger {
  /** Such as `github`, `schedule` or `webhook`. The runtime defines what each takes. */
  provider: string;
  /** Such as `pull_request_opened`, `cron_fired` or `received`. */
  event: string;
  /** What an event must match, each key ANDed with the others; `{}` when it sets none, which any event matches. */
  filter: Record<string, unknown>;
  /** The schedule of a `schedule`, `cron_fired` trigger; `null` on any other. */
  schedule: InlineSchedule | null;
}

export interface InlineSchedule {
  /**
   * Its identity within its automation, as written, a blank one too, or
   * `null` for the one schedule of an automation that may omit it, or set it
   * to null, which OFS reads as the same.
   */
  name: string | null;
  /** A five-field cron expression, in UTC, or a descriptor such as `@daily`, as written. */
  cron: string;
}

export interface ResolvedWebhook {
  /** Its file's name in webhooks/, without .yaml. */
  name: string;
  /** How a delivery is authenticated; `token` when it is omitted. */
  authMode: "token" | "url-token" | "signature";
  /** How a signature is checked, with `authMode: signature`; `null` with any other. */
  signatureScheme: string | null;
  /** The name of the secret that holds the token or the signing secret, never the secret itself. */
  secretName: string;
  /** The header that carries the sender's id for a delivery, or `null` when it names none. */
  deliveryIdHeader: string | null;
  /** Whether it takes deliveries; `true` when it is omitted. */
  enabled: boolean;
}

/** What a scorer judges: the sessions of some workers, the entries of some stages, or a whole run. */
export type ScorerTarget = { workers: string[] } | { stages: string[] } | { scopeMode: "task" };

export interface ResolvedScorer {
  /** Its folder's name in scorers/. */
  slug: string;
  /** Its identity in the factory, unique among its scorers. */
  name: string;
  description: string | null;
  target: ScorerTarget;
  /** The labels it may give, in the order it lists them. */
  labels: ScorerLabel[];
  /** The least score that passes, in [0, 1]. */
  passingScore: number;
  /** The share of eligible runs to score, from 0 to 100, which is 100 when it is omitted. */
  samplingRate: number;
  /**
   * Its model, or scorerDefaults', never workerDefaults'. `""` when neither
   * sets one, which leaves it to Claude Code.
   */
  model: string;
  /** The runner's name in runners/, or `null` when none is set at either level. */
  runner: string | null;
  /** The secret names exposed to it; `[]` when none are. */
  secrets: string[];
  /** The MCP servers exposed to it, by name; `{}` when none are. */
  mcpServers: Record<string, McpServer>;
  /** The body of its scorer.md, after the frontmatter. */
  rubric: string;
}

export interface ScorerLabel {
  value: string;
  /** In [0, 1]. */
  score: number;
  description: string | null;
}

/** What a suite benchmarks: one worker, one stage, or a whole run. */
export type SuiteTarget = { worker: string } | { stage: string } | { scopeMode: "task" };

export interface ResolvedSuite {
  /** Its folder's name in benchmarks/. */
  slug: string;
  /** Its identity in the factory, unique among its suites. */
  name: string;
  description: string | null;
  target: SuiteTarget;
  /** The suite's own model and runner for the built-in correctness scorer, each `null` when it sets none. */
  correctnessScorer: { model: string | null; runner: string | null };
  /** The variants it compares, in order; `[]` when it lists none. */
  configurations: SuiteConfiguration[];
  /** Its tasks, in the order its `tasks` lists them. */
  tasks: BenchmarkTask[];
  /**
   * The answers its trials give the blueprint's gates, from its
   * `x-hive.answers`, by stage and then by gate; `{}` when it gives none. A
   * model an earlier hive logged has no such key.
   */
  answers: Record<string, Record<string, string>>;
}

export interface SuiteConfiguration {
  /** Unique within its suite. */
  name: string;
  /** The model or harness each worker it names takes in this variant, in order. */
  workers: WorkerOverride[];
}

/**
 * A worker's model or harness in a configuration, as the suite writes it:
 * exactly one of `model` and `harness` is set, and the other is `null`. A
 * harness's `auth` is left out when the suite gives none, so that the
 * worker's own applies, and is `null` when the suite clears it.
 */
export interface WorkerOverride {
  worker: string;
  model: string | null;
  harness: { type: string; model: string; auth?: HarnessAuth | null } | null;
}

export interface BenchmarkTask {
  /** Its file's name in the suite's tasks/, without .yaml. */
  slug: string;
  title: string;
  prompt: string;
  successCriteria: string;
  /** `[]` when it has none. */
  tags: string[];
  /** The repositories a trial starts from, each at its commit; `[]` when it pins none. */
  startingRepoRefs: RepoPin[];
}

/** A repository at one commit, from a task's shorthand or object form. */
export interface RepoPin {
  codeForge: string;
  /** One or more segments joined by `/`. */
  owner: string;
  name: string;
  /** The commit's full 40-character SHA, as the task writes it. */
  commit: string;
}
