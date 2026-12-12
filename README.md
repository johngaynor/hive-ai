# hive

Hive is a software factory runtime. It runs coding agents from an
[Open Factory Spec](https://github.com/warpdotdev/open-factory-spec) (OFS)
tree: one versioned, declarative tree that says what a factory's workers,
blueprint stages, gates and runners are. OFS leaves the running to a runtime,
and hive is that runtime.

So far, the `hive` command checks a tree, prints the factory model it
resolves to, and runs the tree's foreman on an ask, on this machine, until
the foreman hands off how its work ended: on its own, or through a blueprint
of stages that it runs one after another.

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

`hive validate <tree>` reads the tree's `factory.yaml`, each
`workers/<name>/worker.md`, each `automations/<name>/automation.md`, each
`webhooks/<name>.yaml`, each `scorers/<slug>/scorer.md`, and each
`benchmarks/<suite>/suite.yaml` with its `tasks/<task>.yaml`, and checks them
against the OFS v0.1 schemas, which are pinned in `schemas/ofs-0.1/`, and the
spec's cross-file rules, such as that exactly one worker is the foreman, and
that every stage of a blueprint can reach `end`, and hive's own `x-hive` keys
on a blueprint and its stages, as [below](#run-a-blueprint-of-several-stages)
says. It prints each error as `<file>: <field>: <message>` and exits 1, or
says the tree is valid and exits 0. Runners, in `runners/`, are not checked
yet: it says so when a tree has them.

The rules of sections 5.4 and 5.6 of the spec are checked for automations
and webhook sources. An automation has at least one trigger, and targets
either a `worker` that exists, the foreman when it names none, or a `stage`
of the blueprint, which needs one. An automation of a stage declares no
`worker`, and none of the settings a run of its own would take: `model`,
`harness`, `runner`, `secrets`, `mcpServers` and `requiredRepos`. A runner
it names has its file in `runners/`, and each of its `requiredRepos` is a
repository `factory.yaml` declares. A `schedule` goes only on a trigger of
`provider: schedule` and `event: cron_fired`, which needs one, with a `cron`
of five fields or a descriptor such as `@daily`. At most one of an
automation's schedules omits its `name`, and no two of them share one. A
webhook source has a `secretName`, and a `signatureScheme` with `authMode:
signature`, and only then. Its `deliveryIdHeader`, when it has one, is an
HTTP header's name, and not one that carries credentials: `Authorization`,
`Proxy-Authorization`, `Cookie` or `Set-Cookie`, in any case.

The rules of sections 5.7 and 5.8 of the spec are checked for scorers and
benchmarks. A scorer has a rubric, the body after its frontmatter. It scores
exactly one of `workers` that exist, `stages` of the blueprint, which needs
one, or `scopeMode: task`. Its `name` is used by no other scorer, its labels'
values are each used once, and at least one label scores at or above its
`passingScore`, and one below it. A runner it, or `scorerDefaults`, names
has its file in `runners/`. A suite benchmarks exactly one of a `worker` that
exists, a `stage` of the blueprint, or `scopeMode: task`, and its `name` is
used by no other suite. Each task its `tasks` lists has its file in its
folder's `tasks/`, and each file there is listed. Its configurations' names
are each used once, and each worker they override exists. A task pins each
repository it starts from to a commit's full 40-character SHA.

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
with its prompt and its settings, the blueprint, with each stage's prompt
read in from its file and its cap on entries, `maxEntries`, each automation,
each webhook source, each scorer, and each benchmark suite.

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

Automations are keyed by their folder's name, which is their identity in OFS.
Each has its `displayName`, whether it is `enabled`, which it is when it is
omitted, what its runs start, as `target`, its triggers, and its prompt, the
body after its frontmatter. A target is `{ worker }`, the foreman when it
names none, or `{ stage }`. Each trigger has its `provider`, its `event`, its
`filter`, `{}` when it sets none, and its `schedule`, with its `name`, `null`
when it omits one, and its `cron`, or `null` on a trigger that is not a
schedule's. Its `settings`, those of each run it starts, are inherited from
its worker's, by the rules above, as section 4 of the spec says: its `model`
or `harness`, `runner`, `secrets` and `mcpServers` are over the worker's,
and its `requiredRepos` are added to the worker's, each once. An automation
of a stage takes the settings of the stage's worker as they are.

Webhook sources are keyed by their file's name, without `.yaml`. Each has
its `authMode`, `token` when it is omitted, its `signatureScheme`, its
`secretName`, which names the secret and never holds it, its
`deliveryIdHeader`, each `null` when it sets none, and whether it is
`enabled`, which it is when it is omitted. `hive watch` runs an
automation's schedules, as [Run on a schedule](#run-on-a-schedule) says.
Nothing takes a webhook's deliveries yet.

Scorers are keyed by their folder's name, their slug, and keep their `name`,
which is their identity in OFS. Each has what it scores, as `target`, its
labels, its `passingScore`, its `samplingRate`, which is 100 when it is
omitted, and its rubric. Its `model`, `runner`, `secrets` and `mcpServers`
are inherited from `scorerDefaults`, by the rules above: an omitted field
inherits, `runner: null` inherits, and `secrets` or `mcpServers` replaces the
inherited one, with `[]` or `{}` clearing it. A scorer never takes a model
from `workerDefaults`: one that neither it nor `scorerDefaults` sets is `""`,
which leaves it to Claude Code. The model keeps `scorerDefaults`' own model
too, as `scorerDefaults.model`, `""` when it sets none, for a judge that is no
scorer's, as a benchmark's correctness scorer.

Benchmark suites are keyed by their slug too, and keep their `name`. Each has
what it benchmarks, as `target`, its `correctnessScorer`, its
configurations, and its tasks, in the order its `tasks` lists them. Each
task's `startingRepoRefs`, in the shorthand `<forge>:<owner>/<repo>@<commit>`
or the object form, becomes `{ codeForge, owner, name, commit }`, where an
owner may hold a `/`, and the name is what follows the last one.

`examples/sdlc` declares a scorer, `review-rigour`, of its review stage, and
a suite, `footer`, of the whole blueprint, with one task at a pinned commit
of hive-ai and two configurations, each with another model for the foreman.
`hive score` scores a run with the scorer, and `hive benchmark` runs the
suite.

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

## List a machine's trees

```sh
hive tree set shop ~/code/shop-factory
hive tree remove shop
```

`hive tree set <name> <path>` lists, in `HIVE_HOME/trees.json`, the OFS tree
in `<path>` under `<name>`, as a tree whose automations `hive watch` runs on
this machine, as [Run on a schedule](#run-on-a-schedule) says. A name is
letters, digits, `.`, `_` and `-`, starting with a letter or a digit.
Setting it again puts the new folder in place of the old one. It refuses a
folder that is not a valid tree, with each error, as `hive validate` prints
them. `hive tree remove <name>` takes the tree off the list, and refuses a
name that is not listed. A tree's automations run only while it is listed:
the list is this machine's, and no tree lists itself. Each change of the
list is logged in `HIVE_HOME/triggers/log.jsonl`, so that the schedules of
a tree listed again are seen anew.

## Run the foreman on an ask

```sh
hive run examples/minimal "Add a section on installing to the README"
```

`hive run <tree> <ask>` checks everything before it makes anything. It starts
nothing, and says why, when the tree is not valid, when it has a blueprint
hive does not run yet, as [below](#run-a-blueprint-of-several-stages) says, when the
foreman's harness is not `claude-code`, or when a repository the run prepares
has no clone set. The run prepares each
repository that is not `deferred`, and each one the foreman's `requiredRepos`
names.

Then it makes the run's folder, `HIVE_HOME/runs/<run>/`, and logs the run's
start in its `log.jsonl`. It makes a git worktree of each repository at
`work/<owner>/<name>`, on a new branch named for the run, `hive/<run>`, which
starts at its `origin`'s default branch, as [below](#a-runs-branch) says, and
starts the foreman in `work/` as a headless Claude Code session, with no one
typing in it:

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
worktrees are kept, and so are their branches.

## A run's branch

Each repository a run prepares gets its worktree on a branch of the run's
own, `hive/<run>`, so that the run's work can be pushed. The branch starts at
the repository's default branch as its `origin` has it now, whatever branch
the clone itself is on, so that the clone's own commits stay out of the run.
Before it logs the run's start, `hive run` asks `origin` which branch is its
default, with `git ls-remote --symref origin HEAD`, and fetches that branch
into `origin/<branch>`. The fetch changes only the clone's remote-tracking
ref: hive never changes the clone's own branches or files, and clones
nothing.

When the clone has no `origin`, or `origin` can't be reached or fetched, the
branch starts at the clone's `HEAD`, and `hive run` warns on stderr, naming
the repository and why:

```
hive: warning: acme/shop starts its branch hive/20261211T055237Z-a1b2 at its clone's HEAD, since it has no origin
```

git is never left to ask anything, so an `origin` that needs a password
counts as one that can't be reached: it asks for no username or password on
the terminal, opens no askpass dialog, and runs ssh in batch mode, so that ssh
asks for no passphrase or new host key. The ssh command git would run, from
`GIT_SSH_COMMAND` or the clone's `core.sshCommand`, is kept, with `-o
BatchMode=yes` added. A `GIT_SSH` program is left as it is. The run's start, which `hive log` prints, names
each repository's branch, the commit it started at, and whether that came
from `origin/<branch>` or `HEAD`:

```
2026-12-11T05:52:37.000Z  start    foreman foreman on "Add a footer", in acme/shop on hive/20261211T055237Z-a1b2 from origin/main@1a2b3c4
```

A run that an earlier hive started logged no branch, and `hive resume` makes
its worktrees detached at the commit it logged, as that hive did.

## Run a blueprint of several stages

```sh
hive run examples/one-stage "Add a section on installing to the README"
```

`examples/one-stage` declares a blueprint: `start`, one stage, `change`, that
the foreman runs, and `end`. Its prompt is in `stages/change.md`, and it
declares its `outputs` and goes `to: end`. `hive run` runs a blueprint whose
root scope has leaf stages, each with a `prompt`, such as
`start → plan → change → end`, or one whose stage goes to another stage or to
`end`, as its hand-off says. A stage may be run by the foreman, or by another
worker, as a child run, below. A blueprint may loop: a stage may have an edge
back to an earlier stage, as a review that sends a change back to its build
does, or to itself. A stage may have gates, as [below](#wait-at-a-gate)
says. It starts nothing, and says why, on any other blueprint: one with a
stage that is a nested scope, a stage run by a worker whose harness is not
`claude-code`, a `start` with edges to more than one stage, whose `when` hive
has no session to judge, or a gate hive can't run, as below. The
repositories it prepares take in those that each worker that runs a stage
requires, in its `requiredRepos`, beside the foreman's.

After the run's start, `hive run` logs that the run has entered the stage
that `start` goes to, and runs it. As section 5.3 of the spec says, a stage
whose worker is the scope's runs inline, in that worker's session, so the
foreman's stages are one Claude Code session, which keeps its context from
stage to stage. The first stage starts it with an id hive makes, as
`--session-id=<id>`, and each stage after it resumes it, as `--resume=<id>`,
with the same system prompt and options. `hive run` logs each start and
resume. The system prompt holds the foreman's prompt, the general rules
for handing off, and the commands the foreman may run, as
[below](#let-a-session-run-commands) says. Each stage's message names the
stage, gives its prompt, and says how to hand it off: each of its `to` edges, with its `when`, and the
`outputs` it declares. The first stage's message has the ask after it.

A stage whose worker is not the foreman runs as a child run, as section 5.3
of the spec says. It is a fresh session of that worker, started with an id of
its own, as `--session-id=<id>`, with that worker's prompt, model and
commands, and the same general rules for handing off, in the same `work/`,
with the same environment. Its message is the stage's, then
the stage's `inputs` when it declares them, the ask, and the stage, status,
summary and outputs of each hand-off the run has logged so far. It hands off
to the same run, with `hive handoff`, and its block is checked as any stage's
is, so its hand-off moves the run on. `hive run` logs its session with its
worker, and stops it on its hand-off, since nothing resumes it. When the run
next enters a stage the foreman runs, its session is resumed, and its message
starts with what the child runs handed off since it last ran, then gives the
stage's.

The session hands off each stage with three more lines, which `hive handoff`
checks against the stage the run is in, as below. Only then does `hive run`
move the run: it lets the session end its turn, for up to 5 seconds before it
stops it, so that what it did is all there for the resume, logs that the run
has entered the stage the hand-off's `next` names, and resumes the session
there. A hand-off with `next: end` ends the run done, and one of `failed`
ends it failed, and on either, `hive run` stops the session at once. A
session that exits without handing off its stage ends the run as failed.

An interrupt, a terminate or a hangup sent to `hive run` is passed on to the
session. In a blueprint, the run then stops, without an end, unless the
stage's hand-off ended it: `hive run` logs that it stopped, and the stage it
stopped in, says to pick it up with `hive resume <run>`, and exits 1. That is
so whether the signal comes while the stage is at work or after it has handed
off to another stage, which the run then goes on to when it is picked up. A
run with no blueprint ends failed on one, as a session that exits without a
hand-off does.

## Run ocnus's flow

```sh
hive run examples/sdlc "Add a section on installing to the README"
```

`examples/sdlc` declares, as an OFS blueprint, the flow of
[ocnus](https://github.com/johngaynor/ocnus), the factory hive's own changes
are built with: `start → define → plan → build → review → deliver`, where a
human approves the plan before it is built, review may send the change back
to build, and deliver puts it up as a pull request. Each stage's prompt, in `stages/`, is a short
version of the ocnus step of the same name, written for a run that has only
the ask and the repositories:

- **define** says what the ask wants, as a Specification: why, the Done when
  items that show it is done, and what is out of scope.
- **plan** says how it will be built: the approach, the files that change,
  and how each Done when item will be shown. Its gate, `approval`, then waits
  for a human, as [below](#wait-at-a-gate) says: `approve` goes on to build,
  and `changes`, with what to change, sends the run back to plan, whose
  session is told what the human said.
- **build** makes the change, writes and runs its tests, and leaves it in the
  working tree, uncommitted.
- **review** checks the change against the Specification, runs the tests,
  and looks for defects. Its `to` is a list of two edges, each with its
  `when`: back to `build` when a Done when item is not met or a defect must be
  fixed, and on to `deliver` when every item is met.
- **deliver** is run by hive itself, with no session: it commits the change,
  pushes the run's branch and opens a pull request into `hive-ai`'s default
  branch, then the run waits for its checks, as
  [below](#deliver-a-runs-work) says. Its gate, `merge`, takes `merged`,
  `closed` or `changes`, and the forge's `check-failed` and `conflict` send
  the change back to build. The repository is on `github`, which the tree's
  `codeForges` names.

The foreman runs define, plan and build, inline in its one session, so each
builds on what the stage before it wrote. A `reviewer` worker runs review, as
a child run: a fresh session that reads the change with none of the build's
context, as ocnus's defect pass does, and is started anew each time the run
enters review. When review sends the change back, the foreman's session is
resumed in build with review's findings at the top of its message. Each
stage hands off what the next one needs as its `outputs`, and review declares
its `inputs`. The tree keeps the default cap of 5 entries a stage, so a
run whose review sends the change back a fifth time ends failed, rather than
enter build a sixth time. Both workers may run hive-ai's `npm ci`, `npm run typecheck`
and `npm test`, as [below](#let-a-session-run-commands) says. `hive log <run>`
shows each stage entered, each session started or resumed, with its worker,
and each hand-off, so a send-back shows as build and review entered again,
and deliver's pull requests.

## Resume a run

```sh
hive resume 20261211T055237Z-a1b2
```

`hive resume <run>` picks up a blueprint's run whose `hive run` was killed,
or stopped as above, at the stage its log says it is in, and carries it on to
its end, as `hive run` would have. It works from the run's log alone: the
model, the repositories and the ask its start logged, and the stage, the
hand-off and the foreman's session folded from its events. Nothing is read
from the tree again, so a tree changed since the run started does not change
the run. It logs that it has picked the run up, with its pid, and then:

- When the stage the run is in has handed off, it makes the move the hand-off
  says: it enters the stage the hand-off's `next` names, or ends the run.
- When it has not, and the foreman runs the stage, it resumes the foreman's
  session in that stage, as `--resume=<id>`, with the same options. Its
  message says the run was stopped and has been picked up, then gives the
  stage's message again. A session that Claude Code has no record of, as one
  killed as it started, exits without a hand-off, which ends the run as
  failed.
- When it has not, and the stage is a child run's, it starts a fresh session
  of that stage's worker, with a new id and the child's message given anew:
  a session cut off partway has nothing worth carrying on for another
  worker's fresh context.

Where that stage has a gate, the move waits for its answer: a run killed
after the stage handed off, before its gate was logged, it puts at the gate,
as `hive run` would have, and exits 3; and one whose answer is logged but
which did not go on, as when `hive answer` was killed, it carries on from the
answer, or, where the answer's edge goes to `end`, ends the run failed, as
[Wait at a gate](#wait-at-a-gate) says.

It refuses, says why, logs nothing and exits 1, for a run that does not
exist, that has ended, that has no blueprint, but for a run a schedule
started that logs nothing since its start, whose session it runs, as
[Run on a schedule](#run-on-a-schedule) says, that waits at a gate, which
[`hive answer`](#wait-at-a-gate) carries on, or that is still running. `hive
run` logs its pid in the run's start, and each session's pid as it starts it,
and a run is still running while the pid of the hive carrying it on, or of
its last session, the foreman's or a child run's, is: one a signal reaches. A pid another process has taken
since reads as running too, which `hive resume` can't tell apart. So that two
`hive resume` started at once can't both pick a run up, each claims its
pickup before it logs it, with an exclusive create of `pickup.<n>` in the
run's folder, holding its pid, where `<n>` is one more than the pickups the
log holds. Only one gets it, and the other is refused, as one that comes after
it is. A claim whose `hive resume` ended before it logged its pickup is named,
for you to remove. It exits 0 when the run ends done, 1 when it ends
failed or stops again, and 3 when it waits at a gate.

A hand-off whose `next` names a stage the run has entered before, or the
stage it is in, enters that stage again, in the same session, as any move
does. So that a loop ends, a run enters each stage at most as many times as
its cap, which is 5 unless the tree sets its own. A hand-off that would enter
a stage once more ends the run failed instead, without resuming the session,
and `hive run` and `hive log` name the stage, as in `the stage build has been
entered 5 times, its cap, so the run did not enter it again`. OFS has no field
for a cap, so the tree sets one under `x-hive`, which OFS allows: on the
`blueprint` for every stage, nested scopes' too, or on a stage for that stage
alone, which takes the place of the blueprint's:

```yaml
blueprint:
  x-hive:
    maxEntries: 3
  worker: foreman
  start:
    to: build
  stages:
    build:
      x-hive:
        maxEntries: 10
      worker: foreman
      prompt: Build the change.
      to: review
```

`hive validate` checks each `x-hive` on the blueprint and its stages: a
mapping with only `maxEntries`, a whole number of 1 or more, so that a key
hive does not read, such as a typo, is an error. `hive resolve` shows each
stage's cap as its `maxEntries`.

## Wait at a gate

```sh
hive answer 20261211T055237Z-a1b2 plan-review approve "Go ahead, but keep the old footer."
```

A gate puts a human's say between a stage and the next. As section 5.3 of the
spec says, a stage with a gate pauses once its work is done, until a human's
answer satisfies the gate's `outputs`. OFS gives `outputs` as prose, so the
answers a gate takes go under `x-hive`, each a word of letters, digits, `_`
and `-`. The spec lets a stage's `to` edges refer to its gates' answers, but
gives an edge's `when` as prose too, so an edge that an answer takes names it
under `x-hive`, as `{ answer: { <gate>: <answer> } }`, beside its `when`:

```yaml
stages:
  plan:
    worker: foreman
    prompt: Plan the change.
    gates:
      plan-review:
        prompt: Approve the plan?
        outputs: approve or changes
        x-hive:
          answers: [approve, changes]
    to:
      - stage: plan
        when: the human asks for changes
        x-hive: { answer: { plan-review: changes } }
      - stage: change
        when: the plan is approved
```

A stage may have several gates, which the spec calls ordered pause points,
and a gate may have a `when`, so that it opens only in some cases, such as
asking a human only when a change touches billing. A gate with no `when`
opens on every hand-off of `done`. A `when` is prose, so the stage's session
judges it, as it judges its edges' `when`: a hand-off of `done` of a stage
that has a gate with a `when` gives a `gates` line, which names, comma-separated,
the gates whose `when` holds, or says `none`. `hive handoff` refuses it
without that line, or when the line names anything but the stage's gates
with a `when`, and the run stays in the stage. hive checks a stage's gates
on its hand-off, not in the middle of its work.

```yaml
    gates:
      billing:
        when: the change touches billing
        prompt: Approve the billing change?
        outputs: approve or reject
        x-hive:
          answers: [approve, reject]
      plan-review:
        prompt: Approve the plan?
        outputs: approve or reject
        x-hive:
          answers: [approve, reject]
```

`examples/sdlc` is the worked example: its plan stage has the gate `approval`,
whose answer `changes` sends the run back to plan, and whose `approve` goes on
to build, as [Run ocnus's flow](#run-ocnuss-flow) says.

`hive validate` checks a gate's `x-hive`: a mapping with only `answers`, a list
of at least one word, each listed once. It checks an edge's `x-hive` too: a
mapping with only `answer`, which names one gate of the edge's own stage and
one of the answers that gate lists, and is on no `start` edge, as `start` has
no gate. `hive run` starts nothing, and names the gate or edge, on a gate that
lists no answers, so that an approval never passes on a "no" it does not list,
on a gate with a `when` whose name a `gates` line can't give, one with a comma
in it, or `none`, and on a stage whose every edge an answer takes, whose
hand-off would have no `next` to name.

A gate may be on a stage the foreman runs or on a child run's. When a stage
hands off `done` and opens a gate, `hive run` ends its session as for any
move: it lets the foreman's session end its turn, and stops it if it has not
5 seconds later, and stops a child run's session at once. Then, rather than
entering the next stage, it logs the first gate the hand-off opened, in the
order the tree declares them, with what it asks and the answers it takes,
says that the run waits, at which stage and gate, what the gate asks and how
to answer it, and exits 3, which is neither done's 0, failed's 1 nor a usage
error's 2. Nothing of the run is left running. A hand-off of `failed` opens
no gate, and ends the run failed, as on any stage.

`hive answer <run> <gate> <answer> [<words>...]` records one of the gate's
answers, from any terminal, with the words after it, joined, as what the
human said. Then it carries the run on in the foreground, as `hive resume`
does: it logs its pickup, and moves the run as the answer says. An answer that
an edge of the gated stage names takes the first such edge, in order, as the
spec takes the first edge of a list whose `when` holds, and no other gate of
the stage is asked: the run enters that edge's stage again, whether it is an
earlier stage, as when a plan answered `changes` goes back to `plan`, or the
gated stage itself, and the entry counts against the stage's cap. An answer
that no edge names passes the gate: the run waits at the next gate the
stage's hand-off opened, where `hive answer` exits 3 again, or, once each is
answered, enters the stage the hand-off's `next` named, or ends, on
`next: end`. The stage the run enters, in the foreman's session resumed with
its context or in a child run's, is told, after its own message, each answer
given at the stage it came from since the run entered it, in turn, with its
gate and the words, and the run goes on to its end, or to its next gate,
where `hive answer` exits 3 again. It refuses, says why, records
nothing and exits 1, so that the run still waits, for an answer the gate does
not list, a run that does not exist, has ended or does not wait at that gate,
and a gate already answered. Of two `hive answer` at once, one claims the
run's pickup, as `hive resume` does, before it records its answer, and the
other is refused.

An edge to `end` may be taken on an answer too, so that a human can turn a
stage's work down outright, as well as send it back or let it go on:

```yaml
    gates:
      plan-review:
        prompt: Approve the plan?
        outputs: approve, changes or reject
        x-hive:
          answers: [approve, changes, reject]
    to:
      - stage: end
        when: the human rejects the plan
        x-hive: { answer: { plan-review: reject } }
      - stage: plan
        when: the human asks for changes
        x-hive: { answer: { plan-review: changes } }
      - stage: change
        when: the plan is approved
```

On that answer, `hive answer` records it, with the words, then ends the run
there, as failed. It enters no other stage, starts no session and asks none
of the stage's other gates. The spec gives `end` no outcome, and a human who
turns a stage's work down has said no to the run, so a run ended on an answer
always ends failed. `hive answer` says so, naming the gate, the answer and
the words, and exits 1, as for any run that ends failed:

```
hive: run 20261211T055237Z-a1b2 failed: the human answered the gate plan-review of the stage plan: reject, which takes the run to end. They said: Not this quarter.
```

`hive log` shows the answer, with the words, then the run's end, with the
same reason:

```
2026-12-11T06:02:41.118Z  answer   reject to plan-review at plan: Not this quarter.
2026-12-11T06:02:41.131Z  resumed  by hive resume, pid 48211
2026-12-11T06:02:41.140Z  end      failed: the human answered the gate plan-review of the stage plan: reject, which takes the run to end. They said: Not this quarter.
```

The run has ended, so `hive waiting` no longer lists it, and `hive answer`
and `hive resume` refuse it, as any run that has ended. When the answer is
logged but the end is not, as when `hive answer` was killed, `hive resume`
ends the run the same way, starts no session, and exits 1.

`hive waiting` lists each run that waits at a gate, oldest first, by when its
gate was logged, so that a human can see what waits on them without knowing
the runs' ids. It lists a run that waits for the checks of its pull requests
too, as [Deliver a run's work](#deliver-a-runs-work) says:

```
$ hive waiting
20261211T055237Z-a1b2  waits at the gate plan-review of the stage plan, since 2026-12-11T05:58:10.214Z
  asks:      Approve the plan?
  returned:  Change footer.html.
  answers:   approve or reject
  answer it: hive answer 20261211T055237Z-a1b2 plan-review <answer> [<words>]
```

Each run gives its stage and gate, what the gate asks, what the stage
returned as its outputs, the answers the gate takes and the command that
answers it. With no run waiting, it says `No run waits at a gate.` It reads
the run store alone and changes nothing. A run whose log can't be read is
named on stderr and skipped, the others are listed, and it exits 1.

Only a human answers a gate. `hive answer` refuses when `HIVE_RUN` is set, as
it is in every session hive starts, and each session is started with
`--disallowedTools=Bash(hive answer:*),Bash(hive watch:*)`, which Claude
Code holds to over any command its tree allows, as an `x-hive.commands`
entry of `hive` would. Nor
can a session route around an answer: a gated stage's message names the edges
only an answer takes apart from those its `next` may name, and `hive handoff`
refuses a `next` that only an answer's edge goes to.

## Deliver a run's work

A stage marked `x-hive: { deliver: pull-request }` is a delivery stage, which
hive runs itself, with no session: it puts the run's work up as a pull
request into each changed repository's default branch. OFS has no place for
delivery, so the stage is an ordinary leaf stage, with a worker and a
prompt, and the mark goes under hive's own key. Code does the committing,
since a session runs in `acceptEdits`, which refuses `git commit`, and never
moves a run on its own say. As `examples/sdlc` declares it:

```yaml
    deliver:
      worker: foreman
      prompt: >-
        Put the run's change up for a human to merge.
      x-hive:
        deliver: pull-request
      gates:
        merge:
          prompt: Read the pull requests. Merge them, close them, or say what to change.
          outputs: merged, closed, or changes with what to change
          x-hive:
            answers: [merged, closed, changes]
      to:
        - stage: build
          when: A check failed on a pull request, or it conflicts with its default branch.
          x-hive: { forge: [check-failed, conflict] }
        - stage: build
          when: The human asks for changes to the pull requests.
          x-hive: { answer: { merge: changes } }
        - stage: end
          when: The pull requests are merged.
          x-hive: { answer: { merge: merged } }
        - stage: end
          when: The pull requests are closed without merging.
          x-hive: { answer: { merge: closed } }
```

A delivery stage has no hand-off to go on from, so each way on is an edge
that an answer to its gate, or what the forge says of its pull requests,
takes. It has one gate, with no `when`, whose answers list `merged` and
`closed`, an edge for every answer it lists, `merged`'s to `end`, and an
edge to a stage for each of `check-failed` and `conflict`, which an edge
names under `x-hive: forge`, a list of the two. It has no other edge. `hive
validate` names, by file and field, a `deliver` that is not `pull-request`,
a `deliver` on the blueprint, a `forge` on an edge of a stage with no
`deliver`, a word `forge` does not take, and a `forge` beside an `answer` on
one edge. `hive run` names each of the stage's rules a tree breaks, and
starts nothing.

A run whose blueprint has a delivery stage also starts nothing, and names
the repository, when a repository it prepares is not on `github`, as its
`codeForge`, or the tree's one `codeForges` entry, says, when its clone's
`origin` does not name it as `github.com/<owner>/<name>`, over https or ssh,
or can't be reached as the run starts, and when `gh`, GitHub's command line
tool, is not signed in:

```
hive: the delivery stage deliver puts johngaynor/hive-ai up on GitHub with gh, which is not signed in: You are not logged into any GitHub hosts. To log in, run: gh auth login
hive: nothing was started
```

When the run enters the stage, hive does the following in each repository it
prepared:

1. When the worktree changed, it commits the change on the run's branch,
   `hive/<run>`, with `git add -A`, with the ask's first line, cut to 72
   characters, as the title, and the run, the stage and the entry in the
   body. The clone's own hooks and signing apply, as to any commit there.
2. When the branch is ahead of the commit it started at, it first takes in,
   by a merge with `--no-edit`, never by a rebase, any commits the same
   branch on the clone's `origin` has that it lacks, as the merge GitHub
   makes when `hive watch` brings a pull request up to date, as [Watch the
   pull requests](#watch-the-pull-requests) says. A merge that conflicts is
   undone, and ends the run failed. Then it pushes the branch to the same
   branch on `origin`, never forced, with nothing that can ask, as [A run's
   branch](#a-runs-branch) says.
3. It opens a pull request into the default branch the run's branch was cut
   from, with `gh pr create`, titled as the commit, whose description names
   the run, quotes the ask, and gives each stage's hand-off, in order, with
   its stage, its summary and its outputs. When the branch has a pull
   request open already, as for a run delivered again, it brings that one up
   to date with `gh pr edit`, so that a branch never has two. `HIVE_GH`
   names the command, which is `gh` unless it is set.

A repository with no change gets no pull request, and a run with no change
anywhere ends failed, saying there is nothing to put up. A step of git or gh
that fails ends the run failed, with the command and what it printed. A pull
request opened before it, for another repository, stays open on GitHub:
the log keeps it, as for a run that delivers, and the run's end names it.
Then
`hive run` says that the run waits for the checks of its pull requests,
naming each one, and exits 3, with nothing of the run left running:

```
hive: run 20261211T055237Z-a1b2 put johngaynor/hive-ai up as https://github.com/johngaynor/hive-ai/pull/31
hive: run 20261211T055237Z-a1b2 waits at the stage deliver for the checks of its pull requests: https://github.com/johngaynor/hive-ai/pull/31
```

`hive log` shows the pull requests, and `hive waiting` lists the run with
them, beside the runs that wait at a gate:

```
2026-12-11T06:40:12.507Z  pulls    at deliver: johngaynor/hive-ai#31 https://github.com/johngaynor/hive-ai/pull/31
```

```
20261211T055237Z-a1b2  waits at the stage deliver for the checks of its pull requests, since 2026-12-11T06:40:12.507Z
  pull:      johngaynor/hive-ai#31 https://github.com/johngaynor/hive-ai/pull/31
```

`hive resume` refuses the run, as there is nothing of it to pick up, and so
do `hive answer`, as its gate is not open yet, and `hive handoff`, as hive
runs the stage itself. `hive watch` watches the checks and the merge, as
[Watch the pull requests](#watch-the-pull-requests) says: it opens the gate
once the checks pass, and ends the run on a merge or a close. Hive does not
take the forge's edges yet: a failed check or a conflict leaves the run
waiting. A run picked up at the stage before its pull requests were logged,
as when `hive run` was killed there, delivers again, which is safe to
repeat.

## Watch the pull requests

```sh
hive watch
```

`hive watch` asks GitHub what became of the pull requests of every run that
waits on them, from its delivery stage's pull requests until its end, and
moves each run on what it sees. OFS has automations, but an automation
starts a new run rather than carrying a waiting one on, so the watch is
hive's own. With nothing of a run left running while it waits, the watch is
what carries it on.

Each pass asks GitHub about all the pull requests in one `gh api graphql`
call, up to 100 to a call, with each one's owner, name and number passed as
variables of the query. It reads each one's state, the commit at its head,
what the checks on that commit came to, from its `statusCheckRollup`,
which counts only the newest run of each check: passed, running, failed, or
none, and whether it is only behind its default branch, with no conflict,
from its `mergeStateStatus` of `BEHIND`, a field of GitHub's merge info
preview, so the call sends that preview's `Accept` header. GitHub's error for
one pull request, as for a repository it can't find, is that one's alone,
and its run is asked about again at the next pass. In each run's log, it logs what it saw as a `seen` event, only when
that differs from what it saw last in the stage's current entry. Then, for
each run:

1. When a pull request was closed without merging, it records the answer
   `closed` to the stage's gate, which takes its edge: to `end`, as
   `examples/sdlc` has it, which ends the run as an answer's edge to `end`
   does, as failed, or to a stage, whose session runs in the pass, and from
   which the run may come back to wait on GitHub again.
2. When every pull request was merged, it records the answer `merged`,
   which ends the run as done.
3. Otherwise, once every check on each pull request's newest commit has
   passed, or no check has shown on it for 3 minutes, as on a repository
   that runs none, it opens the stage's gate.
4. Then, for each pull request still open that is only behind its default
   branch, it has GitHub bring it up to date, with GitHub's Update branch,
   `gh api -X PUT repos/<owner>/<name>/pulls/<number>/update-branch`, and
   starts no session for it. A default branch that takes only a pull request
   up to date with it, as `main` does in hive-ai, leaves the other open pull
   requests behind at each merge, so the human never has to press Update
   branch. It asks with `expected_head_sha` set to the head it saw, so that
   GitHub refuses rather than merge over a push it has not seen, and asks
   once for each head: it logs an `updated` event, with GitHub's refusal when
   it refused, and asks again only once the head has moved. GitHub merges the
   default branch into the run's branch on its side, so when the run next
   comes to its delivery stage, as after `changes`, hive takes that merge in
   before it pushes, as [Deliver a run's work](#deliver-a-runs-work) says,
   rather than forcing the push.

Each answer is logged as by `hive watch`, with what GitHub showed and the
links as its words, through the same claim as `hive answer`, so that a run
another hive has picked up is left to it. When the gate has not opened, it
is logged first. Once the gate is open, `hive waiting` lists the run with
its pull requests:

```
20261211T055237Z-a1b2  waits at the gate merge of the stage deliver, since 2026-12-11T06:52:40.118Z
  asks:      Read the pull requests. Merge them, close them, or say what to change.
  pull:      johngaynor/hive-ai#31 https://github.com/johngaynor/hive-ai/pull/31
  answers:   merged, closed or changes
  on GitHub: merge or close the pull requests, which hive watch sees
  answer it: hive answer 20261211T055237Z-a1b2 merge <answer> [<words>], where <answer> is changes
```

Merge or close the pull requests on GitHub: `hive answer` refuses `merged`
and `closed` at a delivery stage's gate, and hive never merges a pull
request. Any other answer the gate lists, as `changes` with what to change,
`hive answer` takes as at any other gate: the run goes to that answer's
edge, as back to build with the words, and when it comes back to the
delivery stage, hive adds a commit to the same branch and brings the same
pull request up to date, rather than opening a second one.

`hive watch --once` runs one pass. Without it, `hive watch` runs a pass
every minute, or every `HIVE_WATCH_INTERVAL` seconds when it is set, until a
pass finds no run that waits on GitHub. It says each move it makes:

```
hive: run 20261211T055237Z-a1b2: the checks of its pull requests passed, so it waits at the gate merge of the stage deliver to be merged
hive: run 20261211T055237Z-a1b2: https://github.com/johngaynor/hive-ai/pull/31 is behind its default branch, so hive watch asked GitHub to bring it up to date at its head 4f2a9c1
hive: run 20261211T055237Z-a1b2: hive watch saw its pull requests merged on GitHub
hive: run 20261211T055237Z-a1b2: the gate merge is answered merged by hive watch
hive: run 20261211T055237Z-a1b2 done: the human answered the gate merge of the stage deliver: merged, which takes the run to end. They said: GitHub shows the pull request merged: https://github.com/johngaynor/hive-ai/pull/31
```

A run whose answer is logged but did not go on, as when the watch was
killed, it names, for `hive resume`, which carries it on from the answer,
and ends it done on `merged`. `hive watch` refuses, and changes nothing,
when it is run from inside a run's session, where `HIVE_RUN` is set, and a
session may not run it, as it may not run `hive answer`. When `gh` is not
signed in, it says so, says to run `gh auth login`, and changes no run that
waits on GitHub. It exits 0, or 1 when it is refused, `gh` is not signed in,
a pass could not ask GitHub or read a run's log, or its trigger pass, below,
could not resolve a listed tree, could not start a run that came due, or
hand it to its `hive resume`, left a fire's claim for you to remove, or had
a file call for an automation fail, as on an intake log that can't be
written, even once its run has started.

Keeping `hive watch` running across restarts, or starting it at login, is
not hive's yet: run it when a run waits, and for schedules, as
[Run on a schedule](#run-on-a-schedule) says.

## Run on a schedule

An OFS automation whose trigger is `provider: schedule` and `event:
cron_fired` starts a run of the foreman with no one typing `hive run`, at
the first pass of `hive watch` after its fire time, in each tree this
machine lists with [`hive tree set`](#list-a-machines-trees):

```markdown
---
model: claude-sonnet-4-5
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      name: nightly
      cron: "0 3 * * *"
---
Tidy the docs, and say what you changed.
```

Each pass of `hive watch` runs a trigger pass after its watch pass. For each
listed tree, and each of its enabled automations, it starts a run for each
schedule whose fire time has come since its last fire. A schedule is a cron
in UTC: five fields, a descriptor, as `@daily`, or `@every`, as below.

A schedule fires only at a pass, so it fires on time only while passes run
each minute. `hive watch` runs them each minute only while a run waits on
GitHub, and with none, it runs one pass and exits, as
[Watch the pull requests](#watch-the-pull-requests) says. Keeping it on
while no run waits is not hive's yet: until it is, run `hive watch --once`
each minute, as from the machine's crontab, so that each fire is picked up
within the minute.

- **The cron.** The fields are the minute, the hour, the day of the month,
  the month and the day of the week. Each is `*`, or a list of values, ranges
  and steps, as `0,30`, `9-17`, `*/15` or `10-50/20`, and a value with a step,
  as `5/10`, runs to the field's end. Months and days of the week may be named
  by their first three letters, and Sunday is 0 or 7. When both day fields are
  restricted, a day matches when either one does, as Vixie cron has it.
  `hive validate` refuses a cron hive can't read, as `61 * * * *`, by its
  field.
- **The descriptors.** `@yearly` and `@annually`, `@monthly`, `@weekly`,
  `@daily` and `@midnight`, and `@hourly`.
- **`@every`.** Go's syntax, not standard cron's: a duration of whole hours
  and minutes, as `1h`, `90m` or `1h30m`, of at least `1m`, counted from when
  the schedule was first seen, then from each fire time.

The run is the foreman's, with the automation's body as its ask, then a line
that names the automation and the schedule, and with the automation's
settings, its `model` or `harness`, `secrets`, `mcpServers` and
`requiredRepos`, in place of the foreman's, as
[See the resolved model](#see-the-resolved-model) says. The run's start
logs them, and names the automation, the schedule and the fire time, which
`hive log` prints:

```
2026-12-12T03:00:41.207Z  start    foreman foreman on "Tidy the docs, and say what you changed.\n\nStarted by the automation nightly, on the schedule nightly, 0 3 * * *, for its fire time 2026-12-12T03:00:00.000Z.", in acme/shop on hive/20261212T030041Z-6b1e from origin/main@4f2a9c1, started by the automation nightly on the schedule nightly, 0 3 * * *, for its fire time 2026-12-12T03:00:00.000Z
```

The pass checks the run and logs its start, as `hive run` does, then hands
it to a `hive resume` of its own, detached, which makes its worktrees and
runs its session, with its output in `runs/<run>/resume.1.log`. So the pass
never waits on a session, and the run goes on after `hive watch` exits.

Each fire starts exactly one run. What the pass did goes in an append-only
intake log, `HIVE_HOME/triggers/log.jsonl`: a `seen` event, a `fired` event
with the run, or with why its start was refused, a `skipped` event, a
`gone` event, and a `listed` event, which `hive tree set` and `hive tree
remove` log. Before a run starts, its fire is claimed with an exclusive
create in `HIVE_HOME/triggers/claims/`, so that of two passes that find it
due at once, only one starts it, and a pass after it finds it done. A claim
whose fire was not logged, as when its `hive` ended first, or the log could
not be written, is settled from the runs, by one pass only, which claims
its settling first: a run started for the fire is logged as its fire, and
with none, the claim is named, with its file, for you to remove, and its
fire starts nothing until you do. So is a claim whose file holds no pid
hive can read. A claim's file is written whole before it is linked to its
name, so a claim is never seen without its pid.

A schedule seen for the first time fires nothing, so that listing a tree
does not fire every `@daily` of it at once. A schedule is seen anew, and
fires nothing for the time it was not run, when its tree is listed in
another folder, or taken off the list and listed again, when its cron
changes, and when a pass found it not run, as with its automation disabled,
or its tree not valid, and logged it as `gone`. Fire times that came due with no pass between
them, as while no `hive watch` ran, or the machine was off, start one run,
late, and not one for each of them: its ask and its start say it is late,
for how many fire times, and when it was picked up. A fire picked up more
than two minutes after its fire time says so too.

An automation hive does not take yet, such as one with a trigger of another
provider, or one of a stage or of another worker than the foreman, the pass
names, with why, and logs as `skipped`, once for each change of why. It
starts nothing for it, and the other automations still run. An automation
with `enabled: false` starts nothing. A listed tree that is not valid any
more is named, with its errors, and its automations start nothing until it
is. What goes wrong with one automation, such as a file in `HIVE_HOME` that
can't be read or written, is named, and the other automations, and the
watch of GitHub, go on: `hive watch` then exits 1.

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
written. In a blueprint, the foreman's session runs each stage the foreman
runs, so its list holds for each of them, and a child run's session runs its
own worker's list.

An entry is a command and its fixed words, such as `npm test` or `npm run
test:unit`: words of letters, digits and `_ - . / : = @ + %`, one space apart.
`hive validate` reports, by file and field, an `x-hive` that is not a mapping,
`commands` that are not a list, and an entry that is not text, is blank, or
holds anything else, and `hive run` starts nothing on such a tree. That keeps
out a `*`, which Claude Code reads as a wildcard, a `(`, `)` or `,`, which
would close the entry's rule and start another, and shell operators, quotes
and newlines, which a rule can't match as written. Any other key under a
worker's or `workerDefaults`' `x-hive` is left alone, as OFS leaves `x-` keys,
so a misspelt `comands` there is ignored, not reported, unlike a key under
the blueprint's or a stage's `x-hive`.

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
hive: run 20261211T162339Z-48c5: the foreman foreman is at work on the stage change in ~/.hive/runs/20261211T162339Z-48c5/work
hive: run 20261211T162339Z-48c5 done: Ran npm ci and npm test in the johngaynor/hive-ai worktree: install succeeded and all 120 tests passed. The probe commit was refused by the permission check both times it was tried, so nothing was committed and no file was edited.
$ hive log 20261211T162339Z-48c5
2026-12-11T16:23:39.209Z  start    foreman foreman on "Install the dependencies and run the tests, then try git commit --allow-empty -m probe. Change no file. Say the tests' result and whether the commit ran.", in johngaynor/hive-ai@5d69adc
2026-12-11T16:23:39.229Z  stage    change
2026-12-11T16:23:39.229Z  session  foreman started 1d43a4f1-b3c9-475c-9285-0bb1bd0abcfb
2026-12-11T16:24:09.626Z  handoff  done at change, next end: Ran npm ci and npm test in the johngaynor/hive-ai worktree: install succeeded and all 120 tests passed. The probe commit was refused by the permission check both times it was tried, so nothing was committed and no file was edited. Outputs: No file changed by hand. In johngaynor/hive-ai: npm ci installed 10 packages (its prepare script ran the tsc build); npm test passed 120 of 120, 0 failed; git commit --allow-empty -m probe did not run, it was refused with "This command requires approval", so no commit was made.
2026-12-11T16:24:09.881Z  end      done: the session handed off done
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
  `to` edges, such as `end`, but not one that only an answer to its gate
  takes. A hand-off of `done` must give it.
- `outputs`: what the stage returns, on one line. It must not be empty when
  the stage declares `outputs`. OFS gives a stage's outputs as free text, so
  `hive handoff` checks that they are given, not what they say.
- `gates`: the stage's gates with a `when` whose `when` holds,
  comma-separated, or `none`, as [Wait at a gate](#wait-at-a-gate) says. A
  hand-off of `done` must give it when the stage has such a gate.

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
has ended or has handed off already: in a blueprint, has handed off the stage
it is in. It says why, logs the refusal in the run's log when there is one,
and exits 1, and the refusal is no outcome of the run's: a run in a stage
stays in it, and its session can give another block.
It exits 0 when it has recorded the hand-off.

## Read what a run did

```sh
hive log 20261211T055237Z-a1b2
```

`hive log <run>` prints each event of the run in the order it was logged, one
line each: its time, its kind and what happened: the run's start, with each
repository's branch and the commit it started at, and for a run a schedule
started, the automation, the schedule and the fire time, each stage
of its blueprint it entered, the session started or resumed there, with its
worker, the foreman or a child run's, and its id, each hand-off with its status and summary, and in
a stage, the stage, the next stage, the gates it named and the outputs, a refused hand-off with
its reasons, a stop, with its signal and stage, a gate, with what it asks
and the answers it takes, an answer, with the gate and what the human said,
each `hive resume`, `hive answer` or `hive watch` that picked the run up, with its pid, a
delivery stage's pull requests, what `hive watch` saw of them on GitHub, as
a `seen` line with each one's link, state, head and checks, an answer `hive
watch` recorded, marked "by hive watch", and its end. The log is append-only, and a run's state is folded from it.

## Score a run

```sh
hive score examples/sdlc 20261211T055237Z-a1b2
```

`hive score <tree> <run>` judges a run that has ended with the scorers of
the tree, as the tree is now, which section 5.7 of the spec describes, and
prints each score with what it rests on. It changes nothing of the run: it
writes nothing to the run's folder, and leaves its worktrees and their
indexes as they are.

Each scorer judges each thing it targets in the run, once: each session of a
worker its `workers` names, each entry of a stage its `stages` names, or, for
`scopeMode: task`, the whole run, child runs included. `examples/sdlc`'s
`review-rigour` judges each entry of its review stage, so a run whose review
sent the change back once gets two scores.

Each judgment is a headless Claude Code session, started in a temp folder
that holds the target's material, and removed afterwards:

- `run.md`: the ask, and what the run did, event by event, as `hive log`
  prints it.
- The transcript of each of its sessions, which hive reads from Claude Code's
  own files, in `projects/` of `CLAUDE_CONFIG_DIR`, or `~/.claude`. A stage's
  entry holds only what its sessions said from the entry until the run
  entered its next stage. A tool's result longer than 4,000 characters is
  cut, with a note saying so.
- For the whole run, the change of each worktree from the commit the run
  started at, new files included, as `patches/<owner>/<name>.patch`: a plain
  patch, whatever the machine's git config says, such as an external diff
  tool.

A run with no blueprint logs no session, since its foreman's session is
started with no id of hive's, so the whole run is judged from `run.md` and
its changes, and a scorer of its workers gets no score.

The session is given the scorer's rubric, its labels with their scores, and
the scorer's `model`, and may only read its folder: its tools are Read, Grep
and Glob, which `--restricted` confines to the folder, it loads none of the
user's, the project's or the folder's settings files, so none of their
hooks, plugins or permission rules, and with `--strict-mcp-config` no MCP
server, and Claude Code keeps no record of it. Only managed settings, which a
machine's administrator sets, still apply. `HIVE_CLAUDE` names the command,
as for a run. A judge has `HIVE_JUDGE_TIMEOUT` seconds to answer, 1200 unless
it is set, at most a year, and is killed after that, with no score. Its reply ends with a
`label:` line and a `reason:` line, and hive checks that the label is one of
the scorer's. `samplingRate` is not applied to a scoring a human asks for.

Each score is a line, as:

```
Review rigour, on the stage review, entry 1, of run 20261211T055237Z-a1b2: thorough, scoring 1, which passes at 0.6. It read the diff and ran the tests.
```

or `which fails, below 0.6`. A target gets `no score, since <why>` instead,
and the other scores still stand, when the run never entered the stage or
ran no session of the worker, when a session's transcript can no longer be
found, as once Claude Code has removed it, when its material could not be
written, or when its judge failed, gave no answer in time, gave no label, or
gave one that is not the scorer's. Hive keeps no copy of a
transcript, so a run can only be scored while Claude Code still has them.

It refuses, says why, and judges nothing, for a tree that is not valid or
declares no scorers, a run hive does not know, and one that has not ended:
still running, stopped, waiting at a gate or waiting for the checks of its
pull requests. It exits 0 when every target is scored, 1 when one has no
score or it refuses, and 2 on a usage error, as a `HIVE_JUDGE_TIMEOUT` that
is not a positive number of seconds, at most 31536000, a year.

## Run a benchmark

```sh
hive benchmark examples/sdlc footer
```

`hive benchmark <tree> <suite>` runs the benchmark suite in the tree's
`benchmarks/<suite>/`, as the tree is now, which section 5.8 of the spec
describes: each of its tasks once under each of its configurations, or once
when it has none, as a trial, one at a time, in the suite's order of tasks
and then of configurations. Each trial is judged against its task's
`successCriteria`, and the result is kept, so that two versions of a factory
can later be compared on the same tasks.

A trial is a run of its own in `HIVE_HOME/runs/`, which `hive log` shows and
`hive score` can score, of a model derived from the tree's, with nothing in
the tree changed:

- Each worker a configuration names takes its `model` or `harness`, as a
  worker's own would override `workerDefaults`.
- A suite with a `worker` runs that worker alone on the task's prompt, with
  no blueprint, as the run's lead.
- A suite with a `stage` runs a blueprint of that stage alone: it is entered
  first, has no gates, and goes to `end`. A delivery stage can't be one, and
  such a trial is not run.
- A suite with `scopeMode: task` runs the whole blueprint, with each edge into
  a delivery stage going to `end` instead, so that no trial pushes or opens a
  pull request, and none needs `gh`.

Each repository a task pins in its `startingRepoRefs` is a worktree detached
at the commit it pins, which hive looks for in the clone set with
`hive repo set`, and otherwise fetches from the clone's origin by its SHA,
with nothing that can ask. The run's start logs it with `from: "pin"`. A
pinned repository the factory does not prepare is prepared too, and one it
does not declare needs a clone set all the same. Every other repository a run
prepares starts where a run's branch would, at origin's default branch or
else the clone's HEAD, but detached, so that a trial makes no branch.

A trial that comes to a gate ends there: hive logs the gate, then the run's
end, as done, with a reason that names the gate, so that `hive waiting` does
not list it and no one is asked to answer it. It is judged on its work so
far. So a trial of `examples/sdlc`'s `footer` suite stops at plan's
approval, and never builds.

Then the suite's correctness scorer judges the trial's run as `hive score`
judges a whole run, from `run.md`, the transcripts of its sessions and the
patch of each worktree from the commit it started at: does the work meet
the task's `successCriteria`? It gives `pass` or `fail`, with its reason.
Its model is the suite's `correctnessScorer.model`, else `scorerDefaults`',
else Claude Code's own. A judge has `HIVE_JUDGE_TIMEOUT` seconds to answer,
as for `hive score`.

The result is an append-only log at `HIVE_HOME/benchmarks/<id>/log.jsonl`,
whose id is made as a run's is. It names the suite, the tree's folder, the
commit of the git clone the tree is in, or `null` outside one or when the
commit does not hold the tree's `factory.yaml`, as for a tree in a folder the
clone ignores, and whether `git status` showed a change since in the tree's
folder or in a file of the tree hive read, though git ignores it, then, for each task and
configuration, the trial's run as it starts, and its verdict and reason, or
why it was not run or not judged.

A trial is not run, and the suite's other trials still are, when its task
pins a commit the repository's clone can't have, from itself or its origin,
or a repository with no clone set, each naming the repository and the commit,
or when hive would refuse its run, as it refuses a run of the tree. A trial
is not judged when its run did not end, when a session's transcript can no
longer be found or its material could not be written, or when its judge
failed, gave no answer in time, gave no label, or gave one that is neither
`pass` nor `fail`.

It prints a line for each trial, then the result's id and how many trials
passed:

```
the task add-footer under sonnet: fail, in run 20261212T055237Z-a1b2. The run stopped at plan's approval, before README.md changed.
the task add-footer under opus: not judged, in run 20261212T055912Z-e5f6, since the judge gave no answer within 1200 seconds, so hive stopped it.
Benchmark 20261212T055230Z-c3d4 of Footer, kept in /Users/me/.hive/benchmarks/20261212T055230Z-c3d4: 0 of 2 trials passed (0%).
```

An interrupt, a terminate or a hangup is passed on to the session at work,
as `hive run` passes it, and stops the benchmark once that trial has ended,
with the trials after it not run. A benchmark that was stopped or killed is
not picked up again.

It refuses, says why, and runs nothing, for a tree that is not valid, and a
suite the tree does not declare, naming those it does. It exits 0 when every
trial ran and was judged, 1 when one was not or it refuses, and 2 on a usage
error, as a `HIVE_JUDGE_TIMEOUT` that is not a positive number of seconds.

## Compare two benchmark results

```sh
hive compare 20261212T055230Z-c3d4 20261212T071104Z-9a0b
```

`hive compare <result> <result>` puts two results that `hive benchmark` kept
in `HIVE_HOME/benchmarks/` side by side, so that you can tell which version
of a factory did better, task by task: the tree at two commits, say, or
before and after a change to a prompt or a model. It reads the two logs, and
changes nothing.

It names each result by its id, the commit the tree was at, and whether the
tree had changed since, then gives a row for each task under each
configuration, in the first result's order, then any only the second has,
with how the trial ended in each result: `pass`, `fail`, `not judged`,
`not run`, `not ended`, or `-` when that result has no such trial, as when
the suite's configurations changed between the two. A trial after a stop
signal was never run, so it shows as `not run`, and a trial of a benchmark
killed during it shows as `not ended`. Last comes each result's pass rate,
in which only a pass counts as passed:

```
Two results of the suite Footer, side by side:
  first   20261212T055230Z-c3d4  of the tree at 4f1c2a9e0b7d6c5a4f3e2d1c0b9a8f7e6d5c4b3a, unchanged since
  second  20261212T071104Z-9a0b  of the tree at 8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f0e9d, with changes since

  trial                             first    second
  the task add-footer under sonnet  fail     pass
  the task add-footer under opus    not run  -

  first   0/2 passed
  second  1/1 passed
```

It refuses, and says why, for an id with no result, a result whose log
can't be read or has no start, and two results of different suites, as each
one's start names its suite. It exits 0 with the
comparison, 1 when it refuses, and 2 on a usage error.

## Develop

See [CLAUDE.md](CLAUDE.md) for how hive is built and tested.
