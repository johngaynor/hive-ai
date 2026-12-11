# hive

Hive is a software factory runtime. It runs coding agents from an
[Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) (OFS)
tree: one versioned, declarative tree that says what a factory's workers,
blueprint stages, gates and runners are. OFS leaves the running to a runtime,
and hive is that runtime.

So far, the `hive` command checks a tree and prints the factory model it
resolves to.

## Install

Hive runs on Node 24 or later. From a clone of this repo:

```sh
npm install
npm install -g .
```

The first builds `dist/`, and the second puts the `hive` command on your PATH.

## Check a tree

```sh
hive validate examples/minimal
```

`hive validate <tree>` reads the tree's `factory.yaml` and each
`workers/<name>/worker.md`, and checks them against the OFS v0.1 schemas,
which are pinned in `schemas/ofs-0.1/`, and the spec's cross-file rules, such
as that exactly one worker is the foreman, and that every stage of a
blueprint can reach `end`. It prints each error as `<file>: <field>: <message>`
and exits 1, or says the tree is valid and exits 0. Other resource files, such
as `runners/` and `automations/`, are not checked yet: it says so when a tree
has them.

`examples/minimal` is the smallest tree hive takes: a `factory.yaml` with one
repository and a default model, and a foreman worker.

`examples/ocnus` is a larger one: the steps of
[ocnus](https://github.com/johngaynor/ocnus-ai) written as a tree. It has four
workers, and a blueprint of two nested scopes, the write-up phase and the
build phase, each with its stages, its gates and the edges between them. Its
stage prompts are short summaries of ocnus's skills, not their text.

## See the resolved model

```sh
hive resolve examples/minimal
```

`hive resolve <tree>` checks the tree as `hive validate` does, and refuses it
with the same errors when it is not valid. Otherwise it prints, as JSON, the
one factory model the rest of hive works from: the repositories, each worker
with its prompt and its settings, and the blueprint, with each stage's prompt
read in from its file.

Each worker's settings are inherited from `workerDefaults` as section 4 of the
spec says. An omitted field inherits. `null` inherits on `model`, `runner`,
`networkPolicy` and `harness.type`, and clears `harness.reasoningLevel` and
`harness.auth`. A worker's `secrets` or `mcpServers` replaces the inherited
one, and `[]` or `{}` clears it. A worker's `networkPolicy` inherits from the
top-level `networkPolicy` of `factory.yaml`. `model: <id>`, at any level,
selects `<id>` on the `claude-code` harness, and keeps a `reasoningLevel` or
`auth` set above it.

## Develop

See [CLAUDE.md](CLAUDE.md) for how hive is built and tested.
