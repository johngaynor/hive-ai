import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { readTree } from "../src/loader/read.ts";
import { resolve } from "../src/loader/resolve.ts";
import type { ResolvedFactory, ResolvedWorker } from "../src/model.ts";
import { runCli, writeTree } from "./helpers.ts";
import type { TreeFiles } from "./helpers.ts";

/** The commands each example lets its foreman run. */
const COMMANDS: Record<string, string[]> = { minimal: [], "one-stage": ["npm ci", "npm test"], sdlc: ["npm ci", "npm run typecheck", "npm test"] };

for (const example of ["minimal", "one-stage", "sdlc"]) {
  test(`hive resolve prints the ${example} example's model as JSON, leaving the model to Claude Code`, () => {
    const run = runCli(["resolve", `examples/${example}`]);
    assert.equal(run.stderr, "");
    assert.equal(run.code, 0);
    const model = JSON.parse(run.stdout) as ResolvedFactory;
    assert.equal(model.foreman, "foreman");
    const foreman = model.workers.foreman!;
    assert.match(foreman.prompt, /^You are the foreman of this factory\./);
    assert.deepEqual(foreman.harness, { type: "claude-code", model: "", reasoningLevel: null, auth: null });
    assert.deepEqual(foreman.commands, COMMANDS[example]);
  });
}

test("hive resolve gives examples/sdlc's plan its approval gate, whose answer changes takes the edge back to plan", () => {
  const run = runCli(["resolve", "examples/sdlc"]);
  assert.equal(run.code, 0, run.stderr);
  const plan = (JSON.parse(run.stdout) as ResolvedFactory).blueprint!.stages.plan!;
  assert.deepEqual(plan.gates, {
    approval: {
      when: null,
      prompt: "Read the Plan. Approve it to build it, or say what to change.",
      outputs: "approve, or changes with what to change",
      answers: ["approve", "changes"],
    },
  });
  assert.deepEqual(plan.to, [
    { stage: "plan", when: "The human asks for changes to the Plan.", answer: { gate: "approval", answer: "changes" }, forge: null },
    { stage: "build", when: "The human approves the Plan.", answer: null, forge: null },
  ]);
  assert.equal(plan.deliver, null);
});

test("hive resolve marks examples/sdlc's deliver as a delivery stage, whose edges the forge's word and the merge gate's answers take", () => {
  const run = runCli(["resolve", "examples/sdlc"]);
  assert.equal(run.code, 0, run.stderr);
  const model = JSON.parse(run.stdout) as ResolvedFactory;
  assert.deepEqual(model.repositories, [{ owner: "johngaynor", name: "hive-ai", codeForge: "github", deferred: false }]);
  const deliver = model.blueprint!.stages.deliver!;
  assert.equal(deliver.deliver, "pull-request");
  assert.deepEqual(deliver.gates.merge!.answers, ["merged", "closed", "changes"]);
  assert.deepEqual(
    deliver.to.map(({ stage, answer, forge }) => ({ stage, answer, forge })),
    [
      { stage: "build", answer: null, forge: ["check-failed", "conflict"] },
      { stage: "build", answer: { gate: "merge", answer: "changes" }, forge: null },
      { stage: "end", answer: { gate: "merge", answer: "merged" }, forge: null },
      { stage: "end", answer: { gate: "merge", answer: "closed" }, forge: null },
    ],
  );
  // review hands the change on to deliver.
  assert.deepEqual(model.blueprint!.stages.review!.to.map((edge) => edge.stage), ["build", "deliver"]);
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
  x-hive:
    commands: [npm test]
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
  commands: ["npm test"],
};

const inheritance: { name: string; defaults: string; frontmatter: string; foreman: Partial<ResolvedWorker> }[] = [
  { name: "an omitted field inherits", defaults: DEFAULTS_HARNESS, frontmatter: "", foreman: INHERITED },
  {
    name: "nothing set at any level gives no runner, policy, secrets, servers or commands",
    defaults: DEFAULTS_MODEL,
    frontmatter: "",
    foreman: { runner: null, networkPolicy: null, secrets: [], mcpServers: {}, commands: [] },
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
    name: "secrets, mcpServers and x-hive.commands replace the inherited ones",
    defaults: DEFAULTS_HARNESS,
    frontmatter:
      "secrets: [B]\nmcpServers:\n  tools:\n    command: tools\n    args: [--stdio]\nx-hive:\n  commands: [make check, npm run lint]\n",
    foreman: {
      secrets: ["B"],
      mcpServers: { tools: { command: "tools", args: ["--stdio"] } },
      commands: ["make check", "npm run lint"],
    },
  },
  {
    name: "secrets: [], mcpServers: {} and x-hive.commands: [] clear",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "secrets: []\nmcpServers: {}\nx-hive:\n  commands: []\n",
    foreman: { secrets: [], mcpServers: {}, commands: [] },
  },
  {
    name: "an x-hive with no commands inherits",
    defaults: DEFAULTS_HARNESS,
    frontmatter: "x-hive:\n  note: kept for later\n",
    foreman: { commands: ["npm test"] },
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
          x-hive:
            answers: [yes, no]
      to:
        - stage: build
          when: the human said no
          x-hive: { answer: { approve: no } }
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
    commands: [],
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
      start: [{ stage: "build", when: null, answer: null, forge: null }],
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
          gates: { approve: { when: null, prompt: "Approve the change?", outputs: "yes or no", answers: ["yes", "no"] } },
          to: [
            { stage: "build", when: "the human said no", answer: { gate: "approve", answer: "no" }, forge: null },
            { stage: "end", when: "the human said yes", answer: null, forge: null },
          ],
          maxEntries: 5,
          deliver: null,
        },
      },
    },
  } satisfies ResolvedFactory);
});

/** A blueprint of a stage, a, and a nested scope, b, with a stage, inner, each with the x-hive `caps` gives it. */
function cappedBlueprint(caps: { blueprint?: string; a?: string; inner?: string }): string {
  return `${HEAD}workerDefaults:
  model: m
blueprint:
${caps.blueprint ?? ""}  worker: foreman
  start:
    to: a
  stages:
    a:
${caps.a ?? ""}      worker: foreman
      prompt: Do it.
      to: b
    b:
      worker: builder
      start:
        to: inner
      stages:
        inner:
${caps.inner ?? ""}          worker: builder
          prompt: Build it.
          to: end
      to: end
`;
}

const maxEntries: { name: string; caps: { blueprint?: string; a?: string; inner?: string }; want: Record<string, number> }[] = [
  { name: "5 on every stage by default", caps: {}, want: { a: 5, b: 5, inner: 5 } },
  {
    name: "the blueprint's own on every stage, nested ones too",
    caps: { blueprint: "  x-hive:\n    maxEntries: 2\n" },
    want: { a: 2, b: 2, inner: 2 },
  },
  {
    name: "a stage's own on that stage alone",
    caps: {
      blueprint: "  x-hive:\n    maxEntries: 2\n",
      a: "      x-hive:\n        maxEntries: 7\n",
      inner: "          x-hive: { maxEntries: 1 }\n",
    },
    want: { a: 7, b: 2, inner: 1 },
  },
];

for (const row of maxEntries) {
  test(`hive resolve shows each stage's maxEntries: ${row.name}`, (t) => {
    const root = writeTree(t, {
      "factory.yaml": cappedBlueprint(row.caps),
      "workers/foreman/worker.md": worker(""),
      "workers/builder/worker.md": "---\n---\nBuild.\n",
    });
    const run = runCli(["resolve", root]);
    assert.equal(run.code, 0, run.stderr);
    const stages = (JSON.parse(run.stdout) as ResolvedFactory).blueprint!.stages;
    assert.deepEqual(
      { a: stages.a!.maxEntries, b: stages.b!.maxEntries, inner: stages.b!.scope!.stages.inner!.maxEntries },
      row.want,
    );
  });
}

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
