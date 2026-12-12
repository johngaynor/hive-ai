#!/usr/bin/env node
// The hive command.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { runAnswer } from "./commands/answer.ts";
import { runBenchmark } from "./commands/benchmark.ts";
import { runCompare } from "./commands/compare.ts";
import { runHandoff } from "./commands/handoff.ts";
import { runLog } from "./commands/log.ts";
import { runRepoSet } from "./commands/repo.ts";
import { runResolve } from "./commands/resolve.ts";
import { runResume } from "./commands/resume.ts";
import { runRun } from "./commands/run.ts";
import { runScore } from "./commands/score.ts";
import { runTreeRemove, runTreeSet } from "./commands/tree.ts";
import { runValidate } from "./commands/validate.ts";
import { runWaiting } from "./commands/waiting.ts";
import { runWatch, watchInterval } from "./commands/watch.ts";
import { judgeTimeout } from "./harness/judge.ts";
import { hiveHome } from "./home.ts";

const HELP = `Usage: hive <command> [options]

Hive runs coding agents from an Open Factory Spec (OFS) tree.

Commands:
  validate <tree>   Check a tree against the OFS v0.1 schemas and the spec's cross-file rules
  resolve <tree>    Print the factory model hive works from, with each worker's settings inherited
  repo set <owner/name> <path>
                    Record the local clone a repository's worktrees are made from
  tree set <name> <path>
                    List a tree whose automations hive watch runs on this machine
  tree remove <name>
                    Take a tree off this machine's list
  run <tree> <ask>  Run the tree's foreman on the ask, in worktrees, as a headless Claude Code session
  resume <run>      Pick up a blueprint's run that was killed or stopped, and carry it on to its end
  answer <run> <gate> <answer> [<words>...]
                    Answer the gate a run waits at, and carry the run on
  waiting           List the runs that wait at a gate, with what each asks
  watch [--once]    Watch the pull requests of the runs that wait on GitHub: ask to merge once
                    their checks pass, and move each run on when they are merged or closed;
                    then start a run for each schedule of the listed trees that came due
  handoff <run>     Record how a run's session says its work ended, from a block on stdin
  log <run>         Print what a run did, in order
  score <tree> <run>
                    Judge a run that has ended with the tree's scorers, and print each score
  benchmark <tree> <suite>
                    Run a benchmark suite's tasks from their pinned commits, judge each, and keep the result
  compare <result> <result>
                    Put two kept results of a benchmark suite side by side, task by task

Hive keeps what belongs to this machine in HIVE_HOME, or ~/.hive.

Options:
  -h, --help        Show this help, or a command's with hive <command> --help
`;

const VALIDATE_HELP = `Usage: hive validate <tree>

Checks the OFS tree in the folder <tree>: its factory.yaml, each
workers/<name>/worker.md, each automations/<name>/automation.md, each
webhooks/<name>.yaml, each scorers/<slug>/scorer.md, and each
benchmarks/<suite>/suite.yaml with its tasks/<task>.yaml, against the OFS
v0.1 schemas, then the spec's cross-file rules. Prints each error as
<file>: <field>: <message>.

Exits 0 when the tree is valid, 1 when it is not, and 2 on a usage error.
`;

const RESOLVE_HELP = `Usage: hive resolve <tree>

Checks the OFS tree in the folder <tree> as hive validate does, then prints
the factory model hive works from as JSON: its repositories, its workers,
each with its settings inherited from workerDefaults as the spec's section 4
says, its blueprint, with each stage's prompt read in from its file, its
automations, each with its target, its triggers, its prompt and its settings
inherited from its worker, its webhook sources, its scorers, each with its
rubric and its settings inherited from scorerDefaults, scorerDefaults' own
model, and its benchmark suites, each with its tasks and the commits they
pin.

Exits 0 with the model, 1 with the errors when the tree is not valid, and 2
on a usage error.
`;

const REPO_HELP = `Usage: hive repo set <owner/name> <path>

Records, in HIVE_HOME/repos.json, that the git clone in the folder <path> is
the one each worktree of the repository <owner/name> is made from. HIVE_HOME
is ~/.hive unless it is set. An owner may hold a /: the name is what follows
the last one. It puts the new clone in place of any set before, and refuses a
folder that is not the top of a git clone.

Exits 0 when it is recorded, 1 when it is refused, and 2 on a usage error.
`;

const TREE_HELP = `Usage: hive tree set <name> <path>
       hive tree remove <name>

hive tree set lists, in HIVE_HOME/trees.json, the OFS tree in the folder
<path> under <name>, as one whose automations hive watch runs on this
machine. HIVE_HOME is ~/.hive unless it is set. A name is letters, digits,
., _ and -, starting with a letter or a digit. It puts the new folder in
place of any listed under the name before, and refuses a folder that is not
a valid tree, with each error, as hive validate prints them.

hive tree remove takes the tree listed under <name> off the list, and
refuses a name that is not listed. Each change of the list is logged in
HIVE_HOME/triggers/log.jsonl, so that the schedules of a tree listed again
are seen anew, and fire nothing for the time it was not listed.

Exits 0 when it is done, 1 when it is refused, and 2 on a usage error.
`;

const RUN_HELP = `Usage: hive run <tree> <ask>

Runs the foreman of the OFS tree in the folder <tree> on <ask>. It checks
first, and starts nothing when the tree is not valid, when it has a
blueprint hive can't run yet, when the foreman's harness, or that of a
worker that runs a stage, is not claude-code, or when a repository it
prepares has no clone set with hive repo set. hive runs a blueprint of leaf
stages, entered from one stage. Its stages may loop, and each may have gates
that list their answers under x-hive. It starts nothing, and names the gate
or edge, on a gate that lists no answers, a gate with a when whose name has
a comma or is none, or a stage whose every edge an answer takes.

Then it makes a run in HIVE_HOME/runs/<run>/, logs its start, makes a
worktree at work/<owner>/<name> of each repository it prepares, on the run's
branch, hive/<run>, which starts at the default branch of its clone's
origin, fetched as the run starts, or at the clone's HEAD, with a warning,
when origin can't be reached, and runs the foreman as a headless Claude Code session
in work/, given the foreman's prompt, the ask and its model. HIVE_CLAUDE
names the command, which is claude unless it is set. The repositories it
prepares are each one not deferred, and each that the requiredRepos of the
foreman, or of a worker that runs a stage, names. Put -- before an ask
that starts with -, as in hive run <tree> -- "- Add a footer".

The session is told how to hand off with hive handoff, the one command it
may run. On its hand-off, hive run stops the session and logs the run's end,
as done or failed as the hand-off says, and exits 0 for done and 1 for
failed. A session that exits without a hand-off ends the run as failed, and
hive run exits 1. It exits 2 on a usage error.

In a blueprint, hive run logs each stage it enters, and runs the foreman's
stages in its one session: started in the first, with the ask, and resumed
with its context in each after it. A stage another worker runs is a child
run: a fresh session of that worker, with its prompt, model and commands,
in the same work/, whose message gives the stage's inputs, the ask and what the run's
stages have handed off. When the run comes back to the foreman, its session
is told first what the child runs handed off since it last ran. Each stage's
message gives its prompt and how to hand it off. Once hive handoff has
checked a stage's hand-off, hive run lets the foreman's session end its
turn, or stops a child's, and goes on to the stage the hand-off's next
names, or, on next: end or a hand-off of failed, ends the run.

A next may name a stage the run has entered before, or the one it is in,
and the run enters it again. A run enters each stage at most as many times
as its cap, 5 unless the tree sets x-hive: { maxEntries: <n> } on the
blueprint, for every stage, or on a stage, for that stage alone. A hand-off
that would enter a stage once more ends the run failed, naming the stage.

hive run passes an interrupt, a terminate or a hangup on to the session. In
a blueprint, the run then stops without an end, unless the stage's hand-off
ended it: hive run logs that it stopped, says to pick it up with hive resume
<run>, and exits 1. Without a blueprint, the run ends as failed.

A gate pauses the run once its stage hands off done. Write one as OFS does,
with the answers a human may give it under x-hive, each a word. An edge of
the stage may name, under x-hive, the answer of its gate that takes it, and
an answer that no edge names passes the gate:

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
    - stage: build
      when: the plan is approved

The session's next may not name a stage that only an answer's edge goes to:
only the human's answer takes the run there.

A gate with a when opens only when the stage's hand-off names it on its
gates line, which a hand-off of done gives when the stage has such a gate:
the gates whose when holds, comma-separated, or none. A stage's open gates
are asked one at a time, in the order the tree declares them.

hive run then ends the stage's session, as for any move: it lets the
foreman's session end its turn, and stops it if it has not, and stops a
child run's at once. It logs the first open gate, says that the run waits,
at which stage and gate, what the gate asks and how to answer it, and exits
3, with nothing of the run left running. hive answer <run> <gate> <answer>
carries it on: an answer an edge names takes that edge, and no other gate of
the stage is asked; any other answer passes its gate, to the next open gate,
or once each is answered, to the stage the hand-off named.

A stage marked x-hive: { deliver: pull-request } is a delivery stage, which
hive runs itself, with no session. In each repository whose worktree
changed, it commits the change on the run's branch, pushes the branch to the
clone's origin, never forced, and opens a pull request into the default
branch the run's branch was cut from, with gh, which HIVE_GH names, and
which is gh unless it is set. A repository with no change gets none, and a
run with no change anywhere ends failed. hive run then says that the run
waits for the checks of its pull requests, naming each, and exits 3, with
nothing of the run left running. hive watch opens the stage's gate once the
checks pass, and ends the run when the pull requests are merged, as done,
or takes closed's edge when one is closed. The stage has one gate, with no when,
whose x-hive answers list merged and closed, an edge for each answer, with
merged's to end, and an edge to a stage for each of check-failed and
conflict, named under the edge's x-hive: forge. It has no other edge. A run
whose blueprint has a delivery stage starts nothing, and names the
repository, when a repository it prepares is not on github, when its clone's
origin does not name it as github.com/<owner>/<name> or can't be reached,
and when gh is not signed in. A step of git or gh that fails at the stage
ends the run failed, naming each pull request it opened before, which stays
open and is logged.

Exits 0 when the run ends done, 1 when it ends failed or stops, 3 when it
waits at a gate or for the checks of its pull requests, and 2 on a usage
error.
`;

const RESUME_HELP = `Usage: hive resume <run>

Picks up the run <run> in HIVE_HOME/runs/, a blueprint's run whose hive run
was killed, or stopped by an interrupt, a terminate or a hangup, at the stage
its log says it is in, and carries it on to its end, as hive run does. It
works from the run's log alone: the model, the repositories and the ask its
start logged, so a tree changed since the run started does not change it.

Where the stage it is in has handed off, it makes the move the hand-off says.
Where it has not, it resumes the foreman's session, with --resume and the
context it had, telling it that the run was stopped and has been picked up,
then giving the stage's message again. A session Claude Code has no record
of exits without a hand-off, which ends the run as failed. In a stage
another worker runs, a child run, it starts a fresh session of that worker
instead, with the stage's message given anew.

Where the stage it is in has a gate, it goes on only once the gate is
answered: a run killed after the stage handed off, before its gate was
logged, it puts at the gate, and exits 3, and one whose answer was logged
but which did not go on, as when hive answer or hive watch was killed, it
carries on, at a delivery stage too: merged ends the run done.

It refuses, says why, and changes nothing, for a run that does not exist,
has ended, has no blueprint, but for a run a schedule started that logs
nothing since its start, whose session it runs, waits at a gate for hive
answer, waits for the checks of its delivery stage's pull requests with no
answer logged, or is still running: one whose hive, or whose last session, the foreman's or a child
run's, has a pid that is still
running. A pid another process
has taken since reads as running too. Of two hive resume started at once on
one run, one picks it up and the other is refused: each claims its pickup,
as pickup.<n> in the run's folder, before it logs it.

Exits 0 when the run ends done, 1 when it ends failed, stops again or is
refused, 3 when it waits at a gate, and 2 on a usage error.
`;

const ANSWER_HELP = `Usage: hive answer <run> <gate> <answer> [<words>...]

Records a human's answer to the gate <gate> that the run <run> in
HIVE_HOME/runs/ waits at, with the words after it, joined, as what they
said, then carries the run on from its log, as hive resume does, and on to
its end or its next gate. <answer> is one of the answers the gate lists
under x-hive. An answer that an edge of the gated stage names under x-hive
sends the run to that edge's stage, the first such edge in order, as when
changes sends it back to an earlier stage or to the gated stage itself,
and the run enters it again, with no other gate of the stage asked. An
answer whose edge goes to end ends the run there, as failed, with no
session started and no other gate asked: it says that the run failed,
naming the gate, the answer and the words, which hive log shows as the
run's end, and exits 1. Every other answer passes the gate, to the next
gate the hand-off opened, or once each is answered, to the stage the
hand-off named. The stage the run enters is given the answer and the
words. Put -- before words that start with -.

It refuses, says why, and records nothing, so that the run still waits, for
an answer the gate does not list, a run that does not exist, has ended or
does not wait at that gate, a gate already answered, and an answer run from
inside a run's session, where HIVE_RUN is set: only a human answers a gate,
and a session may not run hive answer. At a delivery stage's gate, which
hive watch opens once the checks pass, it refuses merged and closed: merge
or close the pull requests on GitHub, where hive watch sees it, and records
the answer. Its other answers, such as changes, it takes: the run goes back
to that edge's stage, and when it comes back to the delivery stage, adds a
commit to the same branch and pull request.

Exits 0 when the run ends done, 1 when it ends failed, as on an answer
whose edge goes to end, stops or the answer is refused, 3 when it waits at
its next gate, and 2 on a usage error.
`;

const WAITING_HELP = `Usage: hive waiting

Lists each run in HIVE_HOME/runs/ that waits at a gate for a human's
answer, or for the checks of its delivery stage's pull requests, oldest
first, by when its gate or its pull requests were logged. For a gate: the
run, its stage and gate, what the gate asks, what the stage returned as its
outputs, the answers the gate takes, and the hive answer command that
answers it. For a delivery stage's gate, which hive watch opens once the
checks pass, each pull request in place of the outputs, that merged and
closed are answered by merging or closing them on GitHub, which hive watch
sees, and the hive answer command for its other answers. For the checks:
the run, its stage and each pull request. Says so when no run waits. It
changes nothing.

A run whose log can't be read is named on stderr and skipped, and the
others are listed.

Exits 0, 1 when a run's log could not be read, and 2 on a usage error.
`;

const WATCH_HELP = `Usage: hive watch [--once]

Watches the pull requests of every run in HIVE_HOME/runs/ that waits on
GitHub, from its delivery stage's pull requests until its end. Each pass
asks GitHub about all of them in one call, with gh, which HIVE_GH names, and
logs what it saw in a run's log, as a seen event, when it differs from what
it saw last. Then, for each run:

- When a pull request was closed without merging, it records the answer
  closed to the stage's gate, which takes its edge: to end, which ends the
  run as an answer's edge to end does, as failed, or to a stage, whose
  session runs in the pass.
- When every pull request was merged, it records the answer merged, which
  ends the run as done.
- Otherwise, once every check on each pull request's newest commit has
  passed, or no check has shown on it for 3 minutes, it opens the stage's
  gate, which hive waiting then lists with the pull requests.

Each answer is logged as by hive watch, with what GitHub showed, and the
gate is logged first when it has not opened. A run whose answer is logged
but did not go on it names, for hive resume. hive watch never merges a pull
request, and hive answer refuses merged and closed.

Then each pass runs a trigger pass over the trees hive tree set lists. For
each enabled automation of the foreman with a trigger of provider schedule
and event cron_fired, it starts a run of the foreman for each schedule whose
fire time has come since its last fire: a UTC cron of five fields, a
descriptor such as @daily, or @every 1h30m. The run's ask is the
automation's body, then a line that names the automation and the schedule,
and it takes the automation's settings in place of the foreman's. The pass
logs the run's start, then hands it to a hive resume of its own, detached,
with its output in runs/<run>/resume.1.log. Each fire starts one run, which
the pass claims in HIVE_HOME/triggers/claims/ and logs in
HIVE_HOME/triggers/log.jsonl. A schedule seen for the first time fires
nothing, as does one seen anew: one whose tree was listed again, whose cron
changed, or that a pass found not run, as with its automation disabled,
or its tree not valid.
Fire times that came due with no pass between them, as while no hive watch
ran, start one run, late, for all of them. An automation hive does not take
yet, as one of another provider, or of a stage, is named, with why, and
starts nothing. A schedule fires only at a pass, and with no run waiting on
GitHub, hive watch runs one pass and exits: run hive watch --once each
minute, as from the machine's crontab, for each fire to be on time.

With --once it runs one pass. Otherwise it runs a pass every
HIVE_WATCH_INTERVAL seconds, 60 unless it is set, until a pass finds no run
that waits on GitHub. It refuses, and changes nothing, when it is run from
inside a run's session, where HIVE_RUN is set. When gh is not signed in, it
changes no run that waits on GitHub.

Exits 0, 1 when it is refused, gh is not signed in, a pass could not ask
GitHub or read a run's log, a listed tree is not valid, a run that came due
could not be started, or could not be handed to its hive resume, a fire's
claim is left for a human to remove, or a file call for an automation
failed, as on an intake log that can't be written, even once its run has
started, and 2 on a usage error, as a HIVE_WATCH_INTERVAL that is not a
positive number of seconds.
`;

const HANDOFF_HELP = `Usage: hive handoff <run> <<'EOF'
status: done
summary: <what the session did>
EOF

Records how the session of the run <run> in HIVE_HOME/runs/ says its work
ended, from the block of key: value lines on its stdin, one value on each
line. status is done or failed, and summary says what the session did. Both
are needed, each once, and no other line is.

It refuses a block that is not so, and a run that does not exist, has ended,
has handed off already, or is at a delivery stage, which hive runs itself,
and says why. A refusal is logged in the run's
log, when there is one, and is no outcome of the run's. hive run, not hive
handoff, ends the run once it sees the hand-off.

Exits 0 when the hand-off is recorded, 1 when it is refused, and 2 on a usage
error.
`;

const LOG_HELP = `Usage: hive log <run>

Prints each event of the run <run> in HIVE_HOME/runs/, in the order it was
logged: its time, its kind and what happened.

Exits 0 with the events, 1 when there is no such run, and 2 on a usage error.
`;

const SCORE_HELP = `Usage: hive score <tree> <run>

Judges the run <run> in HIVE_HOME/runs/, which has ended, with the scorers
of the OFS tree in the folder <tree>, as the tree is now, and prints each
score with what it rests on. It changes nothing of the run: it writes
nothing to the run's folder, and leaves its worktrees and their indexes as
they are.

Each scorer judges each thing it targets in the run, once: each session of a
worker its workers names, each entry of a stage its stages names, or, for
scopeMode: task, the whole run, child runs included. The material of each is
written to a temp folder, removed afterwards: run.md, which says what the
run did, event by event, and the transcript of each session, which Claude
Code keeps in CLAUDE_CONFIG_DIR, or ~/.claude, under projects/. A stage's
entry holds only what its sessions said from the entry until the next stage
was entered. The whole run holds every session in full, and the change of
each worktree from the commit the run started at, new files included, as a
plain patch whatever the machine's git config says. A run with no blueprint
logs no session, so the whole run is judged from run.md and its changes,
and a worker's sessions get no score.

A judge is a headless Claude Code session, started in that folder with the
scorer's rubric and labels, and its model, which may only read its folder:
its tools are Read, Grep and Glob, which restricted mode confines to the
folder, it loads no settings file of the user's, the project's or the
folder's, so none of their hooks, plugins or permission rules, and no MCP
server, and Claude Code keeps no record of it. Only managed settings, which
a machine's administrator sets, still apply. HIVE_CLAUDE names the command,
which is claude unless it is set. A judge has HIVE_JUDGE_TIMEOUT seconds to
answer, 1200 unless it is set, at most a year, and is killed after that. Its reply ends with
a label: line and a reason: line, and hive checks that the label is one of
the scorer's. samplingRate is not applied to a scoring a human asks for.

Each score is printed as a line:

  <scorer>, on <what it judged>, of run <run>: <label>, scoring <score>,
  which passes at <passingScore>. <reason>

or "which fails, below <passingScore>". A target gets "no score, since
<why>" instead, and the other scores still stand, when the run never
entered the stage or ran no session of the worker, when its session's
transcript can no longer be found, when its material could not be written,
or when its judge failed, gave no answer in time, gave no label, or gave one
that is not the scorer's.

It refuses, says why, and judges nothing, for a tree that is not valid or
declares no scorers, a run hive does not know, and a run that has not ended:
one still running, stopped, waiting at a gate, or waiting for the checks of
its pull requests.

Exits 0 when every target is scored, 1 when a target has no score or it
refuses, and 2 on a usage error, as a HIVE_JUDGE_TIMEOUT that is not a
positive number of seconds, at most 31536000, a year.
`;

const BENCHMARK_HELP = `Usage: hive benchmark <tree> <suite>

Runs the benchmark suite in the folder benchmarks/<suite> of the OFS tree in
the folder <tree>, as the tree is now: each of its tasks once under each of
its configurations, or once when it has none, as a trial, one at a time, in
the suite's order of tasks and then of configurations.

A trial is a run of its own in HIVE_HOME/runs/, which hive log shows and
hive score can score, of a model derived from the tree's, with nothing in the
tree changed. Each worker a configuration names takes its model or harness.
For a suite with a worker, that worker runs alone on the task's prompt, with
no blueprint. For a stage, the blueprint is that stage alone, with no gates,
going to end. For scopeMode: task, it is the whole blueprint, with each edge
into a delivery stage going to end instead, so that a trial pushes nothing
and opens no pull request.

Each repository a task pins is a detached worktree at the commit it pins,
which is looked for in the clone set with hive repo set, and otherwise
fetched from the clone's origin by its SHA, with nothing that can ask. Every
other repository a run prepares is detached where a run's branch would start,
so that a trial makes no branch. A trial that comes to a gate ends there, as
done, with a reason that names the gate, so that hive waiting does not list
it, and is judged on its work so far.

Then the suite's correctness scorer judges each trial's run, from what it did,
the transcripts of its sessions and the change it made, as hive score judges
a whole run: pass or fail against its task's successCriteria, with the
reason. Its model is the suite's correctnessScorer model, else
scorerDefaults', else Claude Code's own. A judge has HIVE_JUDGE_TIMEOUT
seconds to answer, 1200 unless it is set, at most a year, and is killed after
that.

The result is kept in HIVE_HOME/benchmarks/<id>/log.jsonl: the suite, the
tree and the commit of the git clone it is in, or null when that commit does
not hold its factory.yaml, with whether the tree's folder, or a file of the
tree hive read, though git ignores it, had changed since, and for each task and configuration, its run, and its verdict
and reason, or why it was not run or not judged. A trial is not run, and the
others still are, when its task pins a commit its repository's clone can't
have, or a repository with no clone set, naming the repository and the commit.

It prints a line for each trial:

  the task <task> under <configuration>: pass, in run <run>. <reason>

or fail, or "not judged, in run <run>, since <why>", or "not run, since
<why>", then the result's id and how many trials passed. An interrupt, a
terminate or a hangup is passed on to the session at work, and stops the
benchmark once its trial has ended, with the trials after it not run.

It refuses, says why, and runs nothing, for a tree that is not valid, and a
suite the tree does not declare, naming those it does.

Exits 0 when every trial ran and was judged, 1 when one was not or it
refuses, and 2 on a usage error, as a HIVE_JUDGE_TIMEOUT that is not a
positive number of seconds, at most 31536000, a year.
`;

const COMPARE_HELP = `Usage: hive compare <result> <result>

Puts two results of the same benchmark suite that hive benchmark kept in
HIVE_HOME/benchmarks/ side by side, such as of the tree at two commits, or
before and after a change to a prompt or a model. It changes nothing.

It names each result by its id, the commit the tree was at, and whether the
tree had changed since, then gives a row for each task under each
configuration, in the first result's order, then any only the second has,
with how it ended in each:

  pass, fail, not judged, not run, as for a trial after a stop signal,
  not ended, as for a benchmark killed during it, or - when the result has
  no such trial

then each result's pass rate, as <passed>/<trials> passed. A trial that did
not pass, however it ended, is not counted as passed.

It refuses, and says why, for an id with no result, a result whose log
can't be read or has no start, and results of different suites, as each
one's start names its suite.

Exits 0 with the comparison, 1 when it refuses, and 2 on a usage error.
`;

const out = (line: string) => process.stdout.write(`${line}\n`);
const err = (line: string) => process.stderr.write(`${line}\n`);

function usage(message: string, help: string): number {
  err(`hive: ${message}`);
  process.stderr.write(`\n${help}`);
  return 2;
}

async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { help: { type: "boolean", short: "h" }, once: { type: "boolean" } },
    });
  } catch (error) {
    return usage((error as Error).message, HELP);
  }
  const [command, ...rest] = parsed.positionals;
  const help = parsed.values.help === true;
  if (parsed.values.once === true && command !== "watch") return usage("--once is an option of hive watch alone", HELP);

  if (command === undefined) {
    if (help) {
      process.stdout.write(HELP);
      return 0;
    }
    return usage("name a command", HELP);
  }
  switch (command) {
    case "validate":
      if (help) {
        process.stdout.write(VALIDATE_HELP);
        return 0;
      }
      if (rest.length !== 1) return usage("validate takes one tree", VALIDATE_HELP);
      return runValidate(rest[0]!, { out, err });
    case "resolve":
      if (help) {
        process.stdout.write(RESOLVE_HELP);
        return 0;
      }
      if (rest.length !== 1) return usage("resolve takes one tree", RESOLVE_HELP);
      return runResolve(rest[0]!, { out, err });
    case "repo":
      if (help) {
        process.stdout.write(REPO_HELP);
        return 0;
      }
      if (rest[0] !== "set" || rest.length !== 3) return usage("repo set takes an owner/name and a path", REPO_HELP);
      return runRepoSet(rest[1]!, rest[2]!, hiveHome(), { out, err });
    case "tree":
      if (help) {
        process.stdout.write(TREE_HELP);
        return 0;
      }
      if (rest[0] === "set" && rest.length === 3) return runTreeSet(rest[1]!, rest[2]!, hiveHome(), { out, err });
      if (rest[0] === "remove" && rest.length === 2) return runTreeRemove(rest[1]!, hiveHome(), { out, err });
      return usage("tree takes set with a name and a path, or remove with a name", TREE_HELP);
    case "run":
      if (help) {
        process.stdout.write(RUN_HELP);
        return 0;
      }
      if (rest.length !== 2) return usage("run takes one tree and one ask", RUN_HELP);
      if (rest[1]!.trim() === "") return usage("the ask is empty", RUN_HELP);
      return runRun(rest[0]!, rest[1]!, hiveHome(), process.env, { out, err });
    case "resume":
      if (help) {
        process.stdout.write(RESUME_HELP);
        return 0;
      }
      if (rest.length !== 1) return usage("resume takes one run", RESUME_HELP);
      return runResume(rest[0]!, hiveHome(), process.env, { out, err });
    case "answer":
      if (help) {
        process.stdout.write(ANSWER_HELP);
        return 0;
      }
      if (rest.length < 3) return usage("answer takes a run, a gate and an answer, then any words", ANSWER_HELP);
      return runAnswer(rest[0]!, rest[1]!, rest[2]!, rest.slice(3).join(" "), hiveHome(), process.env, { out, err });
    case "waiting":
      if (help) {
        process.stdout.write(WAITING_HELP);
        return 0;
      }
      if (rest.length !== 0) return usage("waiting takes no arguments", WAITING_HELP);
      return runWaiting(hiveHome(), { out, err });
    case "watch": {
      if (help) {
        process.stdout.write(WATCH_HELP);
        return 0;
      }
      if (rest.length !== 0) return usage("watch takes no arguments, but --once", WATCH_HELP);
      const interval = watchInterval(process.env);
      if (!interval.ok) return usage(interval.message, WATCH_HELP);
      return runWatch(parsed.values.once === true, interval.seconds, hiveHome(), process.env, { out, err });
    }
    case "handoff":
      if (help) {
        process.stdout.write(HANDOFF_HELP);
        return 0;
      }
      if (rest.length !== 1) return usage("handoff takes one run, and the block on stdin", HANDOFF_HELP);
      return runHandoff(rest[0]!, readFileSync(0, "utf8"), hiveHome(), { out, err });
    case "log":
      if (help) {
        process.stdout.write(LOG_HELP);
        return 0;
      }
      if (rest.length !== 1) return usage("log takes one run", LOG_HELP);
      return runLog(rest[0]!, hiveHome(), { out, err });
    case "score": {
      if (help) {
        process.stdout.write(SCORE_HELP);
        return 0;
      }
      if (rest.length !== 2) return usage("score takes one tree and one run", SCORE_HELP);
      const timeout = judgeTimeout(process.env);
      if (!timeout.ok) return usage(timeout.message, SCORE_HELP);
      return runScore(rest[0]!, rest[1]!, timeout.seconds, hiveHome(), process.env, { out, err });
    }
    case "benchmark": {
      if (help) {
        process.stdout.write(BENCHMARK_HELP);
        return 0;
      }
      if (rest.length !== 2) return usage("benchmark takes one tree and one suite", BENCHMARK_HELP);
      const timeout = judgeTimeout(process.env);
      if (!timeout.ok) return usage(timeout.message, BENCHMARK_HELP);
      return runBenchmark(rest[0]!, rest[1]!, timeout.seconds, hiveHome(), process.env, { out, err });
    }
    case "compare":
      if (help) {
        process.stdout.write(COMPARE_HELP);
        return 0;
      }
      if (rest.length !== 2) return usage("compare takes two results", COMPARE_HELP);
      return runCompare([rest[0]!, rest[1]!], hiveHome(), { out, err });
    default:
      return usage(`${command} is not a hive command`, HELP);
  }
}

process.exitCode = await main(process.argv.slice(2));
