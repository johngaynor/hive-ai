import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { readTree } from "../src/loader/read.ts";
import { resolve } from "../src/loader/resolve.ts";
import type { ResolvedFactory, ResolvedWorker } from "../src/model.ts";
import { runCli, writeTree } from "./helpers.ts";
import type { TreeFiles } from "./helpers.ts";

test("hive resolve prints the minimal example's model as JSON", () => {
  const run = runCli(["resolve", "examples/minimal"]);
  assert.equal(run.stderr, "");
  assert.equal(run.code, 0);
  const model = JSON.parse(run.stdout) as ResolvedFactory;
  assert.equal(model.foreman, "foreman");
  const foreman = model.workers.foreman!;
  assert.match(foreman.prompt, /^You are the foreman of this factory\./);
  assert.deepEqual(foreman.harness, { type: "claude-code", model: "claude-sonnet-4-5", reasoningLevel: null, auth: null });
});

test("hive resolve prints the ocnus example's model, with its two phases as nested scopes", () => {
  const run = runCli(["resolve", "examples/ocnus"]);
  assert.equal(run.stderr, "");
  assert.equal(run.code, 0);
  const model = JSON.parse(run.stdout) as ResolvedFactory;
  assert.equal(model.foreman, "orchestrator");
  assert.deepEqual(Object.keys(model.workers).sort(), ["ocnus-build", "ocnus-defects", "ocnus-write-up", "orchestrator"]);

  // The defect pass clears the Linear server the other workers inherit.
  assert.deepEqual(Object.keys(model.workers["ocnus-build"]!.mcpServers), ["linear-server"]);
  assert.deepEqual(model.workers["ocnus-defects"]!.mcpServers, {});

  const stages = model.blueprint!.stages;
  assert.deepEqual(Object.keys(stages), ["write-up-phase", "build-phase"]);
  const writeUp = stages["write-up-phase"]!.scope!;
  assert.deepEqual(Object.keys(writeUp.stages), ["research", "quick", "define", "plan", "breakdown"]);
  assert.deepEqual(
    writeUp.start.map((edge) => edge.stage),
    ["research", "quick", "define"],
  );
  const build = stages["build-phase"]!.scope!;
  assert.deepEqual(Object.keys(build.stages), ["refresh", "build", "defect-pass", "review", "pr"]);

  // Each leaf stage's prompt is read in from its file.
  assert.equal(build.stages.build!.promptFile, "stages/build.md");
  assert.match(build.stages.build!.prompt!, /^Build the card in its task/);
  // The review step sends the work back to the build step, or on to the pr step.
  assert.deepEqual(
    build.stages.review!.to.map((edge) => edge.stage),
    ["build", "pr"],
  );
  // The human's merge is a gate.
  assert.deepEqual(Object.keys(build.stages.pr!.gates), ["merge"]);
});

test("hive --help lists resolve", () => {
  const run = runCli(["--help"]);
  assert.equal(run.code, 0);
  assert.match(run.stdout, /^\s+resolve <tree>/m);
});

test("hive resolve refuses an invalid tree with the errors hive validate gives", (t) => {
  const root = writeTree(t, {
    "factory.yaml": factory(DEFAULTS_MODEL).replace("name: Test factory\n", ""),
    "workers/foreman/worker.md": worker(""),
  });
  const run = runCli(["resolve", root]);
  assert.equal(run.code, 1);
  assert.equal(run.stdout, "");
  assert.deepEqual(run.stderr.trimEnd().split("\n"), ["factory.yaml: name: is required", `${root}: 1 error`]);
});

const HEAD = `schemaVersion: "0.1"
name: Test factory
repositories:
  - owner: acme
    name: shop
`;

/** workerDefaults with the model shorthand, and no network policy. */
const DEFAULTS_MODEL = `workerDefaults:
  model: m
`;

/** workerDefaults with an explicit harness and every other setting, and a network policy. */
const DEFAULTS_HARNESS = `workerDefaults:
  harness:
    type: codex
    model: gpt
    reasoningLevel: high
    auth:
      source: environment
  runner: local
  secrets: [A]
  mcpServers:
    docs:
      url: https://docs.example.com/mcp
networkPolicy:
  allowedHosts: [example.com]
`;

function factory(defaults: string): string {
  return HEAD + defaults;
}

function worker(frontmatter: string): string {
  return `---\nworkerRole: foreman\n${frontmatter}---\nDo the work.\n`;
}

/** What the foreman inherits from DEFAULTS_HARNESS when it sets nothing. */
const INHERITED: Partial<ResolvedWorker> = {
  harness: { type: "codex", model: "gpt", reasoningLevel: "high", auth: { source: "environment" } },
  runner: "local",
  networkPolicy: { allowedHosts: ["example.com"] },
  secrets: ["A"],
  mcpServers: { docs: { url: "https://docs.example.com/mcp" } },
};

const inheritance: { name: string; defaults: string; frontmatter: string; foreman: Partial<ResolvedWorker> }[] = [
  { name: "an omitted field inherits", defaults: DEFAULTS_HARNESS, frontmatter: "", foreman: INHERITED },
  {
    name: "nothing set at any level gives no runner, policy, secrets or servers",
    defaults: DEFAULTS_MODEL,
    frontmatter: "",
    foreman: { runner: null, networkPolicy: null, secrets: [], mcpServers: {} },
  },
  {
    name: "a value set on the worker overrides",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "harness:\n  type: claude-code\nrunner: remote\nnetworkPolicy: {}\n",
    foreman: {
      harness: { type: "claude-code", model: "gpt", reasoningLevel: "high", auth: { source: "environment" } },
      runner: "remote",
      networkPolicy: {},
    },
  },
  {
    name: "model: null inherits",
    defaults: DEFAULTS_MODEL,
    frontmatter: "model: null\n",
    foreman: { harness: { type: "claude-code", model: "m", reasoningLevel: null, auth: null } },
  },
  { name: "runner: null inherits", defaults: DEFAULTS_HARNESS, frontmatter: "runner: null\n", foreman: { runner: "local" } },
  {
    name: "networkPolicy: null inherits",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "networkPolicy: null\n",
    foreman: { networkPolicy: { allowedHosts: ["example.com"] } },
  },
  {
    name: "harness.type: null inherits",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "harness:\n  type: null\n  model: o\n",
    foreman: { harness: { type: "codex", model: "o", reasoningLevel: "high", auth: { source: "environment" } } },
  },
  {
    name: "harness.reasoningLevel: null clears",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "harness:\n  reasoningLevel: null\n",
    foreman: { harness: { type: "codex", model: "gpt", reasoningLevel: null, auth: { source: "environment" } } },
  },
  {
    name: "an empty harness.reasoningLevel clears",
    defaults: DEFAULTS_HARNESS,
    frontmatter: 'harness:\n  reasoningLevel: ""\n',
    foreman: { harness: { type: "codex", model: "gpt", reasoningLevel: null, auth: { source: "environment" } } },
  },
  {
    name: "harness.auth: null clears",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "harness:\n  auth: null\n",
    foreman: { harness: { type: "codex", model: "gpt", reasoningLevel: "high", auth: null } },
  },
  {
    name: "secrets and mcpServers replace the inherited ones",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "secrets: [B]\nmcpServers:\n  tools:\n    command: tools\n    args: [--stdio]\n",
    foreman: { secrets: ["B"], mcpServers: { tools: { command: "tools", args: ["--stdio"] } } },
  },
  {
    name: "secrets: [] and mcpServers: {} clear",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "secrets: []\nmcpServers: {}\n",
    foreman: { secrets: [], mcpServers: {} },
  },
  {
    name: "the model shorthand on a worker selects claude-code",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "model: sonnet\n",
    foreman: { harness: { type: "claude-code", model: "sonnet", reasoningLevel: "high", auth: { source: "environment" } } },
  },
  {
    name: "an empty harness.model stays empty, for the harness's own default",
    defaults: DEFAULTS_HARNESS,
    frontmatter: 'harness:\n  model: ""\n',
    foreman: { harness: { type: "codex", model: "", reasoningLevel: "high", auth: { source: "environment" } } },
  },
];

for (const row of inheritance) {
  test(`resolve: ${row.name}`, (t) => {
    const model = resolveFiles(t, {
      "factory.yaml": factory(row.defaults),
      "workers/foreman/worker.md": worker(row.frontmatter),
      "runners/local.yaml": "type: local\n",
      "runners/remote.yaml": "type: local\n",
    });
    const foreman = model.workers.foreman!;
    const picked = Object.fromEntries(Object.keys(row.foreman).map((key) => [key, foreman[key as keyof ResolvedWorker]]));
    assert.deepEqual(picked, row.foreman);
  });
}

test("resolve gives the whole model of a tree with a blueprint, with each stage's prompt read from its file", (t) => {
  const model = resolveFiles(t, {
    "factory.yaml": `schemaVersion: "0.1"
name: Test factory
description: Builds the shop.
codeForges: [github]
repositories:
  - owner: acme
    name: shop
  - owner: acme
    name: docs
    deferred: true
workerDefaults:
  model: m
blueprint:
  worker: foreman
  start:
    to: build
  stages:
    build:
      worker: implementer
      prompt:
        file: stages/build.md
      gates:
        approve:
          prompt: Approve the change?
          outputs: yes or no
      to:
        - stage: build
          when: the human said no
        - stage: end
          when: the human said yes
`,
    "workers/foreman/worker.md": worker(""),
    "workers/implementer/worker.md": "---\nrequiredRepos:\n  - owner: acme\n    name: docs\n---\nBuild it.\n",
    "stages/build.md": "Build the change.\r\n",
  });
  const implementer: ResolvedWorker = {
    name: "implementer",
    description: null,
    role: "custom",
    prompt: "Build it.\n",
    harness: { type: "claude-code", model: "m", reasoningLevel: null, auth: null },
    runner: null,
    networkPolicy: null,
    secrets: [],
    mcpServers: {},
    requiredRepos: [{ owner: "acme", name: "docs", codeForge: "github" }],
  };
  assert.deepEqual(model, {
    name: "Test factory",
    description: "Builds the shop.",
    repositories: [
      { owner: "acme", name: "shop", codeForge: "github", deferred: false },
      { owner: "acme", name: "docs", codeForge: "github", deferred: true },
    ],
    foreman: "foreman",
    workers: {
      foreman: { ...implementer, name: "foreman", role: "foreman", prompt: "Do the work.\n", requiredRepos: [] },
      implementer,
    },
    blueprint: {
      worker: "foreman",
      start: [{ stage: "build", when: null }],
      stages: {
        build: {
          name: "build",
          displayName: null,
          description: null,
          worker: "implementer",
          inputs: null,
          outputs: null,
          prompt: "Build the change.\n",
          promptFile: "stages/build.md",
          scope: null,
          gates: { approve: { when: null, prompt: "Approve the change?", outputs: "yes or no" } },
          to: [
            { stage: "build", when: "the human said no" },
            { stage: "end", when: "the human said yes" },
          ],
        },
      },
    },
  } satisfies ResolvedFactory);
});

test("resolve keeps a worker, MCP server, stage and gate named __proto__ as an entry", (t) => {
  const model = resolveFiles(t, {
    "factory.yaml": `${HEAD}workerDefaults:
  model: m
  mcpServers:
    __proto__:
      command: tools
blueprint:
  worker: __proto__
  start:
    to: __proto__
  stages:
    __proto__:
      worker: __proto__
      prompt: Do it.
      gates:
        __proto__:
          prompt: Approve?
          outputs: yes or no
      to: end
`,
    "workers/__proto__/worker.md": worker(""),
  });
  const records: [string, object][] = [
    ["workers", model.workers],
    ["mcpServers", model.workers.__proto__!.mcpServers],
    ["stages", model.blueprint!.stages],
    ["gates", model.blueprint!.stages.__proto__!.gates],
  ];
  for (const [name, record] of records) {
    assert.deepEqual(Object.keys(record), ["__proto__"], name);
    assert.equal(Object.getPrototypeOf(record), Object.prototype, name);
  }
  assert.equal(model.foreman, "__proto__");
});

function resolveFiles(t: TestContext, files: TreeFiles): ResolvedFactory {
  const result = resolve(readTree(writeTree(t, files)));
  assert.ok(result.ok, result.ok ? "" : result.errors.map((error) => `${error.file}: ${error.field}: ${error.message}`).join("\n"));
  return result.factory;
}
