# hive

Hive is a software factory runtime. It runs coding agents from an
[Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) (OFS)
tree: one versioned, declarative tree that says what a factory's workers,
blueprint stages, gates and runners are. OFS leaves the running to a runtime,
and hive is that runtime.

This is its first piece: the `hive` command, which checks a tree.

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

## Develop

See [CLAUDE.md](CLAUDE.md) for how hive is built and tested.
