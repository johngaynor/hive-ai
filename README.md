# hive

Hive is a software factory runtime. It runs coding agents from an
[Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) (OFS)
tree: one versioned, declarative tree that says what a factory's workers,
blueprint stages, gates and runners are. OFS leaves the running to a runtime,
and hive is that runtime.

So far, the `hive` command checks a tree, prints the factory model it
resolves to, and runs the tree's foreman on an ask, on this machine, until
the foreman hands off how its work ended.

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

## Hive's home

What belongs to this machine and to no tree, such as where each repository's
clone is and what each run did, is kept in `HIVE_HOME`, which is `~/.hive`
unless it is set.

## Set a repository's clone

```sh
hive repo set johngaynor/hive-ai ~/code/hive-ai
```

`hive repo set <owner/name> <path>` records, in `HIVE_HOME/repos.json`, that
the git clone in `<path>` is the one each worktree of `<owner/name>` is made
from. An owner may hold a `/`: the name is what follows the last one. Setting
it again puts the new clone in place of the old one. It refuses a folder that
is not the top of a git clone. Hive clones nothing from a forge itself.

## Run the foreman on an ask

```sh
hive run examples/minimal "Add a section on installing to the README"
```

`hive run <tree> <ask>` checks everything before it makes anything. It starts
nothing, and says why, when the tree is not valid, when it has a blueprint,
which hive does not run yet, when the foreman's harness is not `claude-code`,
or when a repository the run prepares has no clone set. The run prepares each
repository that is not `deferred`, and each one the foreman's `requiredRepos`
names.

Then it makes the run's folder, `HIVE_HOME/runs/<run>/`, and logs the run's
start in its `log.jsonl`. It makes a detached git worktree of each repository
at `work/<owner>/<name>`, at the commit its clone's `HEAD` is at, and starts
the foreman in `work/` as a headless Claude Code session, with no one typing
in it:

```sh
claude --append-system-prompt=<the foreman's prompt and how to hand off> --model=<its model> --permission-mode acceptEdits --allowedTools='Bash(hive handoff:*)' -p -- <ask>
```

`--model` is left out when the foreman's model is `""`, which leaves it to
Claude Code. The ask comes after `--`, so an ask that starts with `-` is still
the ask. To give `hive run` one, put `--` before it too, as in `hive run
<tree> -- "- Add a footer"`. `acceptEdits` lets the session edit files, but
asks before it runs a command, which a session no one is watching can't
answer, but for `hive handoff`, the one command `--allowedTools` lets it run.
The session runs without the variables a Claude Code session sets on
the commands it runs, such as `CLAUDECODE` and `CLAUDE_CODE_CHILD_SESSION`, so
that a run started from inside Claude Code is a session of its own, and not
taken for that session's child. Every other variable stays, Claude Code's own
settings among them, such as `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`
and `CLAUDE_CODE_USE_BEDROCK`. `HIVE_CLAUDE` names the command, which is
`claude` unless it is set. The session also has `HIVE_RUN`, the run's id,
and `HIVE_HOME`, as an absolute path, and the run's `bin/` comes first on its
`PATH`, with a `hive` there that runs this same hive.

The foreman's prompt is followed by how to hand off, with `hive handoff`, as
below. `hive run` reads the run's log while the session runs, and on the
session's hand-off it stops the session, with `SIGTERM`, then `SIGKILL` if it
has not exited 5 seconds later. Then it logs the run's end, as done or failed
as the hand-off says, and exits 0 for done and 1 for failed. Only `hive run`
logs an end: a session never moves a run on its own say. When the session
exits without a hand-off, `hive run` ends the run as failed, and exits 1. The
worktrees are kept.

## Hand off a run's outcome

```sh
hive handoff 20261211T055237Z-a1b2 <<'EOF'
status: done
summary: Added a section on installing to the README.
EOF
```

`hive handoff <run>` records how the run's session says its work ended, from
the block of `key: value` lines on its stdin, one value on each line. Its
lines are:

- `status`: `done` when the ask is done, or `failed` when it can't be.
- `summary`: what the session did.

Both are needed, each once, and no other line is. `hive handoff` refuses a
block that is not so, and a run that does not exist, has ended or has handed
off already. It says why, logs the refusal in the run's log when there is
one, and exits 1, and the refusal is no outcome of the run's. It exits 0 when
it has recorded the hand-off.

## Read what a run did

```sh
hive log 20261211T055237Z-a1b2
```

`hive log <run>` prints each event of the run in the order it was logged, one
line each: its time, its kind and what happened: the run's start, its
hand-off with its status and summary, a refused hand-off with its reasons,
and its end. The log is append-only, and a run's state is folded from it.

## Develop

See [CLAUDE.md](CLAUDE.md) for how hive is built and tested.
