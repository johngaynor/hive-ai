#!/usr/bin/env node
// The hive command.

import { parseArgs } from "node:util";
import { runValidate } from "./commands/validate.ts";

const HELP = `Usage: hive <command> [options]

Hive runs coding agents from an Open Factory Spec (OFS) tree.

Commands:
  validate <tree>   Check a tree against the OFS v0.1 schemas and the spec's cross-file rules

Options:
  -h, --help        Show this help, or a command's with hive <command> --help
`;

const VALIDATE_HELP = `Usage: hive validate <tree>

Checks the OFS tree in the folder <tree>: its factory.yaml and each
workers/<name>/worker.md against the OFS v0.1 schemas, then the spec's
cross-file rules. Prints each error as <file>: <field>: <message>.

Exits 0 when the tree is valid, 1 when it is not, and 2 on a usage error.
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
    default:
      return usage(`${command} is not a hive command`, HELP);
  }
}

process.exitCode = main(process.argv.slice(2));
