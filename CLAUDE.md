# hive-ai

Hive is a software factory runtime that runs coding agents from an Open
Factory Spec (OFS) tree. It is a TypeScript package for Node 24 or later, with
the `hive` command as its entry point (`src/cli.ts`).

## Build and test

- **Make a checkout ready:** `just setup`, which runs `npm ci`. It installs the
  dependencies and builds `dist/`.
- **Type check:** `npm run typecheck` (`tsc --noEmit` over `src/` and `test/`).
- **Tests:** `npm test` runs the whole suite with `node --test`. Node strips the
  types of `src/` and `test/` itself, so the tests need no build, and the source
  keeps to syntax that can be erased (`erasableSyntaxOnly`). Import with the
  `.ts` extension, and import a type with `import type`.
- **Build:** `npm run build` writes `dist/` from `src/` with
  `tsconfig.build.json`. npm runs it on `npm install` and `npm pack`, through
  `prepare`.
- **Run without installing:** `node src/cli.ts validate examples/minimal`, or
  `node src/cli.ts resolve examples/minimal`. Commands that keep state, such
  as `hive repo set`, `hive run` and `hive handoff`, keep it in
  `HIVE_HOME`: set it to a temp folder to try them without touching
  `~/.hive`.

The pull request check is the `tests` job of `.github/workflows/tests.yml`,
which runs `npm ci`, the type check and the whole suite on Node 24.

### Which test areas a change needs

An area is one file, `test/<area>.test.ts`, run with
`node --test test/<area>.test.ts`, and several at once by naming each file.

| A change to | Needs |
|---|---|
| `src/loader/**`, `src/commands/validate.ts`, `examples/**` | `validate`, `resolve`, `run`, `blueprint`, `resume`, `gates`, `deliver`, `watch`, `score`, `benchmark`, `tree` and `triggers` |
| `src/model.ts` | `resolve`, `run`, `blueprint`, `resume`, `gates`, `deliver`, `watch`, `score`, `benchmark` and `triggers` |
| `src/commands/resolve.ts` | `resolve` |
| `src/cli.ts` | `validate`, `resolve`, `repo`, `run`, `blueprint`, `resume`, `gates`, `handoff`, `install`, `deliver`, `watch`, `score`, `benchmark`, `tree` and `triggers` |
| `src/home.ts`, `src/commands/repo.ts` | `repo`, `run`, `blueprint`, `resume`, `gates`, `benchmark` and `triggers` |
| `src/handoff.ts`, `src/commands/handoff.ts`, `src/store/**` | `handoff`, `run`, `blueprint`, `resume`, `gates`, `deliver`, `watch`, `score`, `benchmark` and `triggers` |
| `src/blueprint.ts` | `run`, `blueprint`, `resume`, `gates`, `handoff`, `deliver`, `watch`, `benchmark` and `triggers` |
| `src/run.ts`, `src/runner/**`, `src/harness/**`, `src/commands/run.ts`, `src/commands/log.ts`, `test/fixtures/fake-claude` | `run`, `blueprint`, `resume`, `gates`, `deliver`, `watch`, `score`, `benchmark` and `triggers` |
| `src/score.ts`, `src/harness/judge.ts`, `src/harness/transcript.ts`, `src/commands/score.ts` | `score` and `benchmark` |
| `src/benchmark.ts`, `src/store/benchmarks.ts`, `src/commands/benchmark.ts`, `src/commands/compare.ts` | `benchmark` |
| `src/deliver.ts`, `src/forge/**`, `test/fixtures/fake-gh` | `deliver`, `run`, `blueprint`, `gates` and `watch` |
| `src/commands/resume.ts` | `resume`, `gates`, `deliver`, `watch` and `triggers` |
| `src/gates.ts`, `src/commands/answer.ts` | `gates`, `handoff`, `blueprint`, `resume`, `deliver` and `watch` |
| `src/commands/waiting.ts` | `gates`, `deliver` and `watch` |
| `src/watch.ts` | `watch` |
| `src/commands/watch.ts` | `watch` and `triggers` |
| `src/cron.ts` | `cron`, `validate` and `triggers` |
| `src/trees.ts`, `src/commands/tree.ts` | `tree` and `triggers` |
| `src/triggers/**`, `src/detach.ts` | `triggers` |
| `test/<area>.test.ts` | that area |
| `test/helpers.ts`, `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.build.json`, `schemas/**`, `.github/workflows/**` | the whole suite |
| `README.md`, `REVIEW.md`, `CLAUDE.md`, `justfile`, `.gitignore` | nothing |

A file the table does not cover needs the whole suite, until a row is added
for it.

## Rules

- **Only the loader reads a tree's files.** `src/loader/` reads and checks a
  tree, and everything else is given what it returns. It follows no symlinks,
  and never reads outside the tree's root, but for one call: `treeVersion`,
  in `src/loader/read.ts`, asks git which commit of its clone the tree is in,
  and whether the tree's files have changed since, for a benchmark's result,
  and git reads the clone's `.git`, the `.gitignore` files above the tree and
  the git config for that.
- **The schemas in `schemas/ofs-0.1/` are never edited.** They are Warp's, copied
  byte for byte at the commit `SOURCE.md` names.
- **Hive's own keys in a tree go under `x-hive`.** OFS allows extension keys
  that start with `x-`, and hive reads a tree as OFS writes it, never with
  changed core fields.
- **Commits** follow Conventional Commits, as in `feat: validate an OFS tree`.
