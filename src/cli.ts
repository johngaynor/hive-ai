#!/usr/bin/env node
// The hive command.

import { parseArgs } from "node:util";
import { runResolve } from "./commands/resolve.ts";
import { runValidate } from "./commands/validate.ts";

const HELP = `Usage: hive <command> [options]

Hive runs coding agents from an Open Factory Spec (OFS) tree.

Commands:
  validate <tree>   Check a tree against the OFS v0.1 schemas and the spec's cross-file rules
  resolve <tree>    Print the factory model hive works from, with each worker's settings inherited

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

const out = (line: string) => process.stdout.write(`${line}\n`);
const err = (line: string) => process.stderr.write(`${line}\n`);

function usage(message: string, help: string): number {
  err(`hive: ${message}`);
  process.stderr.write(`\n${help}`);
  return 2;
}

function main(argv: string[]): number {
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
    default:
      return usage(`${command} is not a hive command`, HELP);
  }
}

process.exitCode = main(process.argv.slice(2));
