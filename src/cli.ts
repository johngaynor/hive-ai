#!/usr/bin/env node
// The hive command.

import { parseArgs } from "node:util";
import { runLog } from "./commands/log.ts";
import { runRepoSet } from "./commands/repo.ts";
import { runResolve } from "./commands/resolve.ts";
import { runRun } from "./commands/run.ts";
import { runValidate } from "./commands/validate.ts";
import { hiveHome } from "./home.ts";

const HELP = `Usage: hive <command> [options]

Hive runs coding agents from an Open Factory Spec (OFS) tree.

Commands:
  validate <tree>   Check a tree against the OFS v0.1 schemas and the spec's cross-file rules
  resolve <tree>    Print the factory model hive works from, with each worker's settings inherited
  repo set <owner/name> <path>
                    Record the local clone a repository's worktrees are made from
  run <tree> <ask>  Run the tree's foreman on the ask, in worktrees, as a headless Claude Code session
  log <run>         Print what a run did, in order

Hive keeps what belongs to this machine in HIVE_HOME, or ~/.hive.

Options:
  -h, --help        Show this help, or a command's with hive <command> --help
`;

const VALIDATE_HELP = `Usage: hive validate <tree>

Checks the OFS tree in the folder <tree>: its factory.yaml and each
workers/<name>/worker.md against the OFS v0.1 schemas, then the spec's
cross-file rules. Prints each error as <file>: <field>: <message>.

Exits 0 when the tree is valid, 1 when it is not, and 2 on a usage error.
`;

const RESOLVE_HELP = `Usage: hive resolve <tree>

Checks the OFS tree in the folder <tree> as hive validate does, then prints
the factory model hive works from as JSON: its repositories, its workers,
each with its settings inherited from workerDefaults as the spec's section 4
says, and its blueprint, with each stage's prompt read in from its file.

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

const RUN_HELP = `Usage: hive run <tree> <ask>

Runs the foreman of the OFS tree in the folder <tree> on <ask>. It checks
first, and starts nothing when the tree is not valid, when it has a
blueprint, when the foreman's harness is not claude-code, or when a
repository it prepares has no clone set with hive repo set.

Then it makes a run in HIVE_HOME/runs/<run>/, logs its start, makes a
detached worktree at work/<owner>/<name> of each repository it prepares, at
the HEAD of its clone, and runs the foreman as a headless Claude Code session
in work/, given the foreman's prompt, the ask and its model. HIVE_CLAUDE
names the command, which is claude unless it is set. The repositories it
prepares are each one not deferred, and each the foreman's requiredRepos
names. Put -- before an ask that starts with -, as in
hive run <tree> -- "- Add a footer".

When the session exits, it logs the run's end. The session can't hand off
yet, so the end is failed, and hive run exits 1. It exits 2 on a usage error.
`;

const LOG_HELP = `Usage: hive log <run>

Prints each event of the run <run> in HIVE_HOME/runs/, in the order it was
logged: its time, its kind and what happened.

Exits 0 with the events, 1 when there is no such run, and 2 on a usage error.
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
      options: { help: { type: "boolean", short: "h" } },
    });
  } catch (error) {
    return usage((error as Error).message, HELP);
  }
  const [command, ...rest] = parsed.positionals;
  const help = parsed.values.help === true;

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
    case "run":
      if (help) {
        process.stdout.write(RUN_HELP);
        return 0;
      }
      if (rest.length !== 2) return usage("run takes one tree and one ask", RUN_HELP);
      if (rest[1]!.trim() === "") return usage("the ask is empty", RUN_HELP);
      return runRun(rest[0]!, rest[1]!, hiveHome(), process.env, { out, err });
    case "log":
      if (help) {
        process.stdout.write(LOG_HELP);
        return 0;
      }
      if (rest.length !== 1) return usage("log takes one run", LOG_HELP);
      return runLog(rest[0]!, hiveHome(), { out, err });
    default:
      return usage(`${command} is not a hive command`, HELP);
  }
}

process.exitCode = await main(process.argv.slice(2));
