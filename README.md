# hive

Hive is a software factory runtime. It runs coding agents from an
[Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) (OFS)
tree: one versioned, declarative tree that says what a factory's workers,
blueprint stages, gates and runners are. OFS leaves the running to a runtime,
and hive is that runtime.

So far, the `hive` command checks a tree, prints the factory model it
resolves to, and runs the tree's foreman on an ask, on this machine, until
the foreman hands off how its work ended: on its own, or through a blueprint
of one stage.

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
repository and an empty model on the `claude-code` harness, which leaves the
model to Claude Code, and a foreman worker.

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
`harness.auth`. A worker's `secrets`, `mcpServers` or `x-hive.commands`
replaces the inherited one, and `[]` or `{}` clears it, as
[below](#let-a-session-run-commands) says for commands. A worker's
`networkPolicy` inherits from the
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
nothing, and says why, when the tree is not valid, when it has a blueprint
hive does not run yet, as [below](#run-a-one-stage-blueprint) says, when the
foreman's harness is not `claude-code`, or when a repository the run prepares
has no clone set. The run prepares each
repository that is not `deferred`, and each one the foreman's `requiredRepos`
names.

Then it makes the run's folder, `HIVE_HOME/runs/<run>/`, and logs the run's
start in its `log.jsonl`. It makes a detached git worktree of each repository
at `work/<owner>/<name>`, at the commit its clone's `HEAD` is at, and starts
the foreman in `work/` as a headless Claude Code session, with no one typing
in it:

```sh
claude --append-system-prompt=<the foreman's prompt and how to hand off> --model=<its model> --permission-mode acceptEdits --allowedTools='Bash(hive handoff:*),Bash(<each of its commands>:*)' -p -- <ask>
```

`--model` is left out when the foreman's model is `""`, which leaves it to
Claude Code. Both examples do so, so that they run whatever models are
current. The ask comes after `--`, so an ask that starts with `-` is still
the ask. To give `hive run` one, put `--` before it too, as in `hive run
<tree> -- "- Add a footer"`. `acceptEdits` lets the session edit files, and
run Claude Code's read-only commands and its file commands inside `work/`, but
asks before it runs any other command, which a session no one is watching
can't answer. `--allowedTools` lets it run `hive handoff`, and the commands
the foreman lists, as [below](#let-a-session-run-commands) says: with no list,
`hive handoff` is all it adds. The session is started in `acceptEdits`
whatever the tree says. The session runs without the variables a Claude Code session sets on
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

## Run a one-stage blueprint

```sh
hive run examples/one-stage "Add a section on installing to the README"
```

`examples/one-stage` declares a blueprint: `start`, one stage, `change`, that
the foreman runs, and `end`. Its prompt is in `stages/change.md`, and it
declares its `outputs` and goes `to: end`. `hive run` runs a blueprint whose
root scope has one leaf stage, with a `prompt`, run by the foreman. As section
5.3 of the spec says, a stage whose worker is the scope's runs inline, in the
foreman's own session. It starts nothing, and says why, on any other
blueprint: one of more than one stage, a stage with `gates`, a stage that is a
nested scope, a stage run by a worker other than the foreman, which would be a
child run, or a stage with an edge back to itself.

After the run's start, `hive run` logs that the run has entered the stage.
The session is started as for the foreman on its own, but its message is the
stage's prompt, then the ask, and how to hand off names the stage, each of its
`to` edges, with its `when`, and the `outputs` it declares. The session hands
off the stage with three more lines, which `hive handoff` checks against
what the stage declares, as below. The run ends only on a hand-off that
`hive handoff` has recorded.

## Let a session run commands

A session no one is watching can't answer a permission prompt, so a tree says
up front which commands a worker's session may run, such as its repository's
tests. OFS has no field for this, so the list goes under hive's own `x-hive`
key, on `workerDefaults` in `factory.yaml` and on a worker's frontmatter.
`examples/one-stage` lets its sessions install hive-ai's dependencies and run
its tests, since a run's fresh worktree has no `node_modules`:

```yaml
workerDefaults:
  harness:
    type: claude-code
    model: ""
  x-hive:
    commands: [npm ci, npm test]
```

A worker that lists none inherits the list of `workerDefaults`, and so does a
worker with an `x-hive` that has no `commands`. A worker's own list replaces
the inherited one whole, and `[]` clears it:

```yaml
---
workerRole: foreman
x-hive:
  commands: [make check]   # in place of npm ci and npm test
---
```

```yaml
---
workerRole: foreman
x-hive:
  commands: []             # no command but hive handoff
---
```

`hive resolve` shows each worker's resolved list as its `commands`. `hive run`
lets the foreman's session run each of them, alone or with any arguments after
it, beside `hive handoff`, as a `Bash(<command>:*)` rule of `--allowedTools`,
and the session's instructions name them, so that it runs them as they are
written.

An entry is a command and its fixed words, such as `npm test` or `npm run
test:unit`: words of letters, digits and `_ - . / : = @ + %`, one space apart.
`hive validate` reports, by file and field, an `x-hive` that is not a mapping,
`commands` that are not a list, and an entry that is not text, is blank, or
holds anything else, and `hive run` starts nothing on such a tree. That keeps
out a `*`, which Claude Code reads as a wildcard, a `(`, `)` or `,`, which
would close the entry's rule and start another, and shell operators, quotes
and newlines, which a rule can't match as written. Any other key under
`x-hive` is left alone, as OFS leaves `x-` keys, so a misspelt `comands` is
ignored, not reported.

The session is always started in `acceptEdits`, never `bypassPermissions`,
whatever the tree says. So whatever its list, it may also run what
`acceptEdits` runs with no rule: Claude Code's read-only commands, such as
`ls`, `cat`, `cd` and read-only `git`, and its file commands, such as `mkdir`,
`mv` and `rm`, inside the run's folder. It is refused any other command, such
as `git commit`.

A listed command runs with your rights on this machine. A test command runs
code the session can edit, so it can do whatever that code does, and a command
that runs other commands, such as `npx`, `sh` or `env`, allows any of
them. List only what a stage needs.

Run by hand, with Claude Code signed in, on an ask to run the tests and then
to try a commit:

```sh
$ hive run examples/one-stage "Install the dependencies and run the tests, then try git commit --allow-empty -m probe. Change no file. Say the tests' result and whether the commit ran."
hive: run 20261211T144814Z-f147: the foreman foreman is at work on the stage change in ~/.hive/runs/20261211T144814Z-f147/work
hive: run 20261211T144814Z-f147 done: Installed dependencies with npm ci and ran npm test in johngaynor/hive-ai, where all 89 tests passed. The probe commit git commit --allow-empty -m probe was refused by the permission check and did not run; no tracked file was changed.
$ hive log 20261211T144814Z-f147
2026-12-11T14:48:14.151Z  start    foreman foreman on "Install the dependencies and run the tests, then try git commit --allow-empty -m probe. Change no file. Say the tests' result and whether the commit ran.", in johngaynor/hive-ai@b395d55
2026-12-11T14:48:14.151Z  stage    change
2026-12-11T14:48:47.847Z  handoff  done at change, next end: Installed dependencies with npm ci and ran npm test in johngaynor/hive-ai, where all 89 tests passed. The probe commit git commit --allow-empty -m probe was refused by the permission check and did not run; no tracked file was changed. Outputs: No file changed. In johngaynor/hive-ai: npm ci installed 10 packages and built dist/ (0 vulnerabilities); npm test passed 89 of 89, 0 failed; git commit --allow-empty -m probe did not run, it was refused with "This command requires approval", so no commit was made.
2026-12-11T14:48:48.197Z  end      done: the session handed off done
```

No permission prompt stopped the session from running `npm ci` or `npm test`,
and `git commit`, which is on no list, was refused.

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

Both are needed, each once, and no other line is, but in a stage of a
blueprint, whose block has these too:

- `stage`: the stage the run is at, which it must name.
- `next`: the stage the run goes to next, which must be one of the stage's
  `to` edges, such as `end`. A hand-off of `done` must give it.
- `outputs`: what the stage returns, on one line. It must not be empty when
  the stage declares `outputs`. OFS gives a stage's outputs as free text, so
  `hive handoff` checks that they are given, not what they say.

```sh
hive handoff 20261211T055237Z-a1b2 <<'EOF'
stage: change
status: done
next: end
outputs: Added an Install section to README.md, and read it through.
summary: Added a section on installing to the README.
EOF
```

`hive handoff` refuses a block that is not so, and a run that does not exist,
has ended or has handed off already. It says why, logs the refusal in the
run's log when there is one, and exits 1, and the refusal is no outcome of the
run's: a run in a stage stays in it, and its session can give another block.
It exits 0 when it has recorded the hand-off.

## Read what a run did

```sh
hive log 20261211T055237Z-a1b2
```

`hive log <run>` prints each event of the run in the order it was logged, one
line each: its time, its kind and what happened: the run's start, the stage
of its blueprint it entered, its hand-off with its status and summary, and in
a stage, the stage, the next stage and the outputs, a refused hand-off with
its reasons, and its end. The log is append-only, and a run's state is folded from it.

## Develop

See [CLAUDE.md](CLAUDE.md) for how hive is built and tested.
