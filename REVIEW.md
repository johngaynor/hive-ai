# Reviewing a change to hive

This file tells the review step how much care a change to hive-ai calls for, and how to judge what its defect pass finds.
The review step reads it from `main`, never from the branch under review, so a change cannot lower its own tier, or loosen these rules, by changing it.
[ocnus's guide to a repo's `REVIEW.md`](https://github.com/johngaynor/ocnus-ai/blob/main/guide/tasks/review-md.md) says how the review step uses it.

## Sensitive paths

- `.github/`
- `package.json`
- `src/commands/answer.ts`
- `src/commands/resume.ts`
- `src/commands/watch.ts`
- `src/deliver.ts`
- `src/forge/`
- `src/gates.ts`
- `src/handoff.ts`
- `src/harness/`
- `src/run.ts`
- `src/runner/`
- `src/watch.ts`

A change that touches one of these paths is high-tier: the review step gives it a second defect pass on these files alone, and its pull request asks you to read their diff in full.
Each item is one path from the repo's root, and matches as a prefix: a folder, ending in `/`, matches every file under it.
A bug in any of them reaches past hive itself, or breaks its promise that an agent never moves a run on its own say.
The `.github/` folder holds the `tests` workflow and the ruleset that guard what merges into `main`.
The `package.json` file says what each checkout installs, what it runs on install (`prepare`), and what the `hive` command runs.
The commands `hive answer` and `hive watch`, in `src/commands/answer.ts` and `src/commands/watch.ts`, each refuse to run inside a run's session, where `HIVE_RUN` is set, so that only a human answers a gate.
The command `hive resume`, in `src/commands/resume.ts`, claims a run before it carries it on, so that two hives never carry on one run, nor run its delivery stage twice.
The delivery stage, in `src/deliver.ts`, commits, pushes and opens pull requests.
The forge, in `src/forge/`, runs `gh` against GitHub.
The gate check, in `src/gates.ts`, checks a gate's answer before it is recorded, and refuses a delivery stage's `merged` or `closed` from anyone but `hive watch`, so that only a merge seen on GitHub ends a run done from a delivery stage.
The hand-off check, in `src/handoff.ts`, checks a hand-off against its stage before anything is recorded.
The harness, in `src/harness/`, starts `claude` with its permission mode, its allowed and denied commands, its environment and the `hive` shim.
The run's start, in `src/run.ts`, checks before anything is made that each clone's origin names the GitHub repository its delivery stage pushes to, the one check of it before the push, and that `gh` is signed in, and it logs each run's end.
The runner, in `src/runner/`, runs git on the machine's clones, with a push that is never forced and git kept from asking.
The watch, in `src/watch.ts`, records what it reads on GitHub as a human's answer to a delivery gate.

The rest of `src/`, such as `src/blueprint.ts`, `src/store/`, `src/loader/` and the other commands, is not on the list: it acts on hand-offs and answers the files above have checked, keeps the run's log, only reads, or hands its work to the files above or to `src/home.ts`.
The home, in `src/home.ts`, stays off too: it keeps hive's own list of clones, in `HIVE_HOME`, and runs git only to read a clone, with `git rev-parse`.
Docs, example trees and tests are not on it either, so a change to them alone is never high-tier.
A new path goes at its sorted place in the list, one a line.

## Failures

- Code outside `src/loader/` that reads a tree's files, or a loader that follows a symlink or reads outside the tree's root, but for the git of `treeVersion`, which the Rules section of `CLAUDE.md` allows.
- Any change under `schemas/ofs-0.1/`, which is Warp's, copied byte for byte.
- A key of hive's own in a tree outside `x-hive`, or a core OFS field read other than as OFS's `SPEC.md` writes it.
- A commit message that does not follow Conventional Commits.
- A crash on bad input or on a file call that fails, such as an uncaught exception, where hive should say what is wrong.
- Reading a run's state and then acting on it with nothing claimed in between, so that two processes can both act on it.
- A log that does not match what happened, such as an event logged before the thing it records, or a push, a pull request or a session's start left out of it.
- A command hive starts, such as git, `gh` or `claude`, that can stop to ask for input, wait on the network with no limit, take text passed to it as an option, or get more or less of hive's environment than it needs.
- Making something, such as a branch, a worktree or a log entry, before every check that could refuse the run is done.
- A test that depends on the machine, the real `claude` or `gh`, the network, or timing, rather than the fakes in `test/fixtures/`.
- A new test case that repeats another case, new or already there, either by taking the same path and differing only in an input, rather than being a row of one table-driven case, or because it checks only what another case already checks.
- A doc, help text, comment or link left saying what the code does not do.
- An order the tree declares taken from a plain object's keys, which puts integer-like names first.

The defect pass grades a finding of one of these kinds at least Important, even where it harms nothing yet.
The first four each break a rule in the Rules section of `CLAUDE.md`, and each of the others is a kind of defect that reviews of merged hive-ai cards found more than once.

## Ignore

- `package-lock.json`

The defect pass reports nothing in these paths, which no one writes by hand: npm writes `package-lock.json`.
A change to the dependencies is read in the sensitive `package.json`, but a change to the lockfile alone, such as a version moved within its range, is not reported, though `npm ci` installs what the lockfile pins.
Each item is one path from the repo's root, and matches as a prefix, as a sensitive path does.
A new path goes at its sorted place in the list, one a line.

## Don't nitpick

- Wording that follows OFS's words and hive's docs, even where another word would read better.
- How a comment is written, so long as what it says is true.
- How code is laid out, such as its line breaks, its line length and the order of its imports, since hive-ai has no formatter.

The defect pass leaves these out of its report.
