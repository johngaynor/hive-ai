// Validates a tree that readTree has read: each file against the pinned OFS
// v0.1 schemas, then the cross-file rules of SPEC §5.1–5.4 and §5.6–5.8
// that JSON Schema can't express, and hive's own keys under x-hive, which the
// schemas leave open.

import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import { formatField, treeFileKind } from "./read.ts";
import type { AutomationFile, ScorerFile, SuiteFile, Tree, TreeError, WebhookFile, WorkerFile } from "./read.ts";

/** Checks a tree against the schemas and the spec's cross-file rules, and returns every error. */
export function validateTree(tree: Tree): TreeError[] {
  const errors = [...tree.errors];
  if (tree.factory) errors.push(...checkSchema("factory.schema.json", tree.factory.file, tree.factory.data));
  for (const worker of tree.workers) {
    if (worker.frontmatter !== undefined) {
      errors.push(...checkSchema("worker.schema.json", worker.file, worker.frontmatter));
    }
  }
  for (const automation of tree.automations) {
    if (automation.frontmatter !== undefined) {
      errors.push(...checkSchema("automation.schema.json", automation.file, automation.frontmatter));
    }
  }
  for (const webhook of tree.webhooks) {
    if (webhook.data !== undefined) errors.push(...checkSchema("webhook.schema.json", webhook.file, webhook.data));
  }
  for (const scorer of tree.scorers) {
    if (scorer.frontmatter !== undefined) {
      errors.push(...checkSchema("scorer.schema.json", scorer.file, scorer.frontmatter));
    }
  }
  for (const suite of tree.benchmarks) {
    if (suite.data !== undefined) errors.push(...checkSchema("benchmark-suite.schema.json", suite.file, suite.data));
    for (const task of suite.tasks) {
      if (task.data !== undefined) errors.push(...checkSchema("benchmark-task.schema.json", task.file, task.data));
    }
  }
  if (tree.errors.some((error) => error.file === tree.root)) return errors;
  errors.push(...checkRules(tree));
  // A stable sort keeps each file's errors in the order they were found.
  return errors.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

// ---------------------------------------------------------------------------
// The schemas

const SCHEMA_DIR = new URL("../../schemas/ofs-0.1/", import.meta.url);

interface Schemas {
  ajv: Ajv2020;
  /** Where each object of each schema is, so that a error's schema can be named and its branches compiled. */
  located: Map<object, string>;
}

let schemas: Schemas | undefined;

/**
 * Registers every pinned schema under its file name, which is how their
 * relative $refs name each other, since they have no $id.
 */
function loadSchemas(): Schemas {
  if (schemas) return schemas;
  // strictTypes is off because the schemas use union types, and if, not and
  // required with no type, which Ajv's default would warn about on every run.
  const ajv = new Ajv2020({ allErrors: true, verbose: true, strictTypes: false });
  const located = new Map<object, string>();
  const files = readdirSync(SCHEMA_DIR).filter((name) => name.endsWith(".schema.json")).sort();
  for (const file of files) {
    const schema = JSON.parse(readFileSync(new URL(file, SCHEMA_DIR), "utf8")) as object;
    locate(schema, `${file}#`, located);
    ajv.addSchema(schema, file);
  }
  schemas = { ajv, located };
  return schemas;
}

function locate(node: unknown, at: string, located: Map<object, string>): void {
  if (node === null || typeof node !== "object") return;
  located.set(node, at);
  for (const [key, value] of Object.entries(node)) {
    locate(value, `${at}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`, located);
  }
}

function checkSchema(schemaFile: string, file: string, data: unknown): TreeError[] {
  const { ajv } = loadSchemas();
  const validate = ajv.getSchema(schemaFile);
  if (!validate) throw new Error(`hive: the schema ${schemaFile} is missing from ${SCHEMA_DIR.pathname}`);
  if (validate(data)) return [];
  const seen = new Set<string>();
  const out: TreeError[] = [];
  for (const issue of reduceErrors(validate.errors ?? [])) {
    const at = [...pointerToPath(issue.pointer, data), ...(issue.key === undefined ? [] : [issue.key])];
    const error: TreeError = at.length ? { file, field: formatField(at), message: issue.message } : { file, message: issue.message };
    const line = `${error.field}\0${error.message}`;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(error);
  }
  return out;
}

/** One error to report: where it is, as Ajv's instancePath and a key under it, and what it says. */
interface Issue {
  pointer: string;
  key?: string;
  message: string;
}

/**
 * Turns Ajv's errors into one issue each, with each failed oneOf or anyOf
 * reduced. Ajv lists the errors of each of a oneOf's branches just before the
 * oneOf's own error, in branch order. When exactly one branch has the shape of
 * the data, its errors are what is wrong, and stand in place of the oneOf's;
 * otherwise the oneOf becomes one line, such as "declare exactly one of model
 * or harness".
 */
function reduceErrors(errors: readonly ErrorObject[]): Issue[] {
  const found: Issue[][] = [];
  let k = errors.length - 1;
  while (k >= 0) {
    const error = errors[k]!;
    if (error.keyword === "oneOf" || error.keyword === "anyOf") {
      const counts = branchErrorCounts(error);
      const total = counts?.reduce((sum, n) => sum + n, 0) ?? 0;
      if (counts && total <= k) {
        const block = errors.slice(k - total, k);
        const branches: ErrorObject[][] = [];
        let start = 0;
        for (const n of counts) {
          branches.push(block.slice(start, start + n));
          start += n;
        }
        found.push(reduceCombinator(error, branches));
        k -= total + 1;
        continue;
      }
    }
    found.push(issuesFor(error));
    k -= 1;
  }
  return found.reverse().flat();
}

function reduceCombinator(error: ErrorObject, branches: ErrorObject[][]): Issue[] {
  const tooMany = error.keyword === "oneOf" && Array.isArray(error.params.passingSchemas);
  if (!tooMany) {
    const fitting = branches.filter(
      (branch) => !branch.some((e) => e.keyword === "type" && e.instancePath === error.instancePath),
    );
    if (fitting.length === 1 && fitting[0]!.length > 0) return reduceErrors(fitting[0]!);
  }
  return issuesFor(error);
}

/**
 * How many errors each of a oneOf's or anyOf's branches gives on the same
 * data, found by checking the data against each branch alone.
 */
function branchErrorCounts(error: ErrorObject): number[] | undefined {
  const { ajv, located } = loadSchemas();
  const at = error.parentSchema ? located.get(error.parentSchema) : undefined;
  if (!at || !Array.isArray(error.schema)) return undefined;
  const counts: number[] = [];
  for (let i = 0; i < error.schema.length; i++) {
    let branch: ValidateFunction | undefined;
    try {
      branch = ajv.getSchema(`${at}/${error.keyword}/${i}`);
    } catch {
      return undefined;
    }
    if (!branch) return undefined;
    counts.push(branch(error.data) ? 0 : (branch.errors?.length ?? 0));
  }
  return counts;
}

/** Plain words for the oneOf, anyOf and not rules of the schemas, by where they are. */
const RULE_MESSAGES: Record<string, { message: string; key?: string }> = {
  "common.schema.json#/$defs/modelXorHarnessRequired": { message: "declare exactly one of model or harness" },
  "common.schema.json#/$defs/modelXorHarnessOptional": {
    key: "harness",
    message: "model is declared too; declare model or harness, not both",
  },
  "common.schema.json#/$defs/mcpServerEntry": { message: "declare exactly one of command or url" },
  "common.schema.json#/$defs/mcpServerEntry/allOf/0/then": { message: "args and env go only with command" },
  "common.schema.json#/$defs/mcpServerEntry/allOf/1/then": { message: "headers go only with url" },
  "common.schema.json#/$defs/harnessAuth/then/allOf/1/then": {
    key: "secretName",
    message: "goes only with source: secret",
  },
  "common.schema.json#/$defs/harnessOverride/allOf/1": {
    message: "declare at least one of type, model, reasoningLevel or auth",
  },
  "factory.schema.json#/$defs/blueprintEdges": { message: "must be a stage name, or a list of { stage, when } edges" },
  "factory.schema.json#/$defs/blueprintStage": {
    message: "declare either prompt, for a leaf stage, or start and stages, for a nested scope",
  },
  "factory.schema.json#/$defs/blueprintStage/properties/prompt": { message: "must be text, or { file: <path> }" },
  "automation.schema.json#/allOf/1/then": {
    key: "stage",
    message:
      "an automation of a stage declares none of worker, model, harness, runner, secrets, mcpServers or requiredRepos; its runs take the stage's own worker and settings",
  },
  "automation.schema.json#/$defs/trigger/allOf/0/else": {
    key: "schedule",
    message: "goes only on a trigger with provider: schedule and event: cron_fired",
  },
  "webhook.schema.json#/allOf/0/else": { key: "signatureScheme", message: "goes only with authMode: signature" },
  "scorer.schema.json#": { message: "target exactly one of workers, stages or scopeMode" },
  "benchmark-suite.schema.json#": { message: "target exactly one of worker, stage or scopeMode" },
};

/** Plain words for the patterns of the schemas, by where they are, in place of the pattern itself. */
const PATTERN_MESSAGES: Record<string, string> = {
  "benchmark-task.schema.json#/properties/startingRepoRefs/items/oneOf/0":
    "must be <forge>:<owner>/<repo>@<commit>, with the commit's full 40-character SHA",
  "benchmark-task.schema.json#/properties/startingRepoRefs/items/oneOf/1/properties/owner":
    "must be one or more names joined by /, with no space, : or @",
  "benchmark-task.schema.json#/properties/startingRepoRefs/items/oneOf/1/properties/repo":
    "must be one name, with no space, /, : or @",
  "benchmark-task.schema.json#/properties/startingRepoRefs/items/oneOf/1/properties/ref": "must be a commit's full 40-character SHA",
  "automation.schema.json#/$defs/inlineSchedule/properties/cron":
    "must be a five-field cron expression, in UTC, or a descriptor such as @daily or @every 1h",
};

const RESERVED_STAGE_NAMES = new Set(["start", "end", "foreman"]);

function issuesFor(error: ErrorObject): Issue[] {
  const pointer = error.instancePath;
  const params = error.params as Record<string, unknown>;
  // An error inside propertyNames is told by the propertyNames error that follows it.
  if ((error as ErrorObject & { propertyName?: string }).propertyName !== undefined) return [];
  switch (error.keyword) {
    case "if":
      // Ajv adds this after the errors of `then`, which say what is wrong.
      return [];
    case "required":
      return [{ pointer, key: String(params.missingProperty), message: "is required" }];
    case "additionalProperties":
      return [
        {
          pointer,
          key: String(params.additionalProperty),
          message: "is not an OFS field; a key of your own goes under an x- key",
        },
      ];
    case "propertyNames": {
      const name = String(params.propertyName);
      let message = "is not a valid name";
      if (RESERVED_STAGE_NAMES.has(name)) message = "is reserved: start, end and foreman can't name a stage";
      else if (name.includes("/")) message = "must not contain /";
      else if (name.trim() === "") message = "must not be blank";
      return [{ pointer, key: name, message }];
    }
    case "type":
      return [{ pointer, message: `must be ${typeWords(params.type)}` }];
    case "const":
      return [{ pointer, message: `must be ${JSON.stringify(params.allowedValue)}` }];
    case "enum":
      return [
        {
          pointer,
          message: `must be one of ${(params.allowedValues as unknown[]).map((v) => (v === null ? "null" : String(v))).join(", ")}`,
        },
      ];
    case "minLength":
    case "pattern": {
      if (error.parentSchema && (error.parentSchema as { pattern?: string }).pattern === "\\S") {
        return [{ pointer, message: "must not be empty" }];
      }
      const at = error.parentSchema ? loadSchemas().located.get(error.parentSchema) : undefined;
      const words = error.keyword === "pattern" && at ? PATTERN_MESSAGES[at] : undefined;
      return [{ pointer, message: words ?? error.message ?? "is not valid" }];
    }
    case "uniqueItems":
      return [{ pointer, message: `must not list the same entry twice (entries ${params.j} and ${params.i})` }];
    case "minItems":
      return [{ pointer, message: `must list at least ${params.limit}` }];
    case "minProperties":
      return [{ pointer, message: `must have at least ${params.limit}` }];
    case "oneOf":
    case "anyOf":
    case "not": {
      const { located } = loadSchemas();
      const at = error.parentSchema ? located.get(error.parentSchema) : undefined;
      const rule = at ? RULE_MESSAGES[at] : undefined;
      if (rule) return [{ pointer, key: rule.key, message: rule.message }];
      return [{ pointer, message: error.keyword === "not" ? "is not allowed here" : (error.message ?? "is not valid") }];
    }
    default:
      return [{ pointer, message: error.message ?? "is not valid" }];
  }
}

function typeWords(type: unknown): string {
  const words: Record<string, string> = {
    object: "a mapping",
    array: "a list",
    string: "text",
    boolean: "true or false",
    number: "a number",
    integer: "a whole number",
    null: "null",
  };
  const types = Array.isArray(type) ? type : String(type).split(",");
  return types.map((t) => words[String(t)] ?? String(t)).join(" or ");
}

/** Turns an instancePath into a field path, with list indexes as numbers. */
function pointerToPath(pointer: string, data: unknown): (string | number)[] {
  if (pointer === "") return [];
  const at: (string | number)[] = [];
  let node = data;
  for (const raw of pointer.split("/").slice(1)) {
    const part = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(node)) {
      at.push(Number(part));
      node = node[Number(part)];
    } else {
      at.push(part);
      node = isRecord(node) ? node[part] : undefined;
    }
  }
  return at;
}

// ---------------------------------------------------------------------------
// The cross-file rules of SPEC §5.1–5.4 and §5.6–5.8
//
// The schemas have checked each file's shape already, and said what is wrong
// with it, so these rules read only what has the shape they expect, and
// leave the rest alone.

const FACTORY = "factory.yaml";

function checkRules(tree: Tree): TreeError[] {
  const errors: TreeError[] = [];
  const factory = isRecord(tree.factory?.data) ? tree.factory.data : undefined;
  const workerNames = new Set(tree.workers.map((worker) => worker.name));

  if (factory) checkCodeForges(factory, errors);
  checkWorkers(tree, errors);
  const foreman = theForeman(tree.workers);
  if (factory) {
    for (const worker of tree.workers) {
      if (isRecord(worker.frontmatter)) checkRequiredRepos(worker.file, worker.frontmatter, factory, errors);
    }
    const defaults = recordAt(factory, "workerDefaults");
    checkRunner(tree.root, FACTORY, ["workerDefaults", "runner"], defaults?.runner, errors);
    if (defaults) checkHiveKeys(FACTORY, ["workerDefaults"], defaults, errors);
  }
  for (const worker of tree.workers) {
    const frontmatter = isRecord(worker.frontmatter) ? worker.frontmatter : undefined;
    if (!frontmatter) continue;
    checkSpawnableBy(worker, frontmatter, factory, workerNames, errors);
    checkRunner(tree.root, worker.file, ["runner"], frontmatter.runner, errors);
    checkHiveKeys(worker.file, [], frontmatter, errors);
  }
  if (factory && isRecord(factory.blueprint)) {
    checkBlueprint(tree.root, factory.blueprint, workerNames, foreman, errors);
  }
  // The stages a scorer or a suite may name, `null` when there is no
  // blueprint, or `undefined` when factory.yaml or its blueprint could not be
  // read, which says nothing either way.
  // Each stage's gates, by its name, for the answers a suite gives them, by the same rule.
  let stages: ReadonlySet<string> | null | undefined;
  let gates: ReadonlyMap<string, Record<string, unknown>> | null | undefined;
  if (factory && factory.blueprint === undefined) stages = gates = null;
  else if (factory && isRecord(factory.blueprint)) {
    gates = stageGatesOf(factory.blueprint);
    stages = new Set(gates.keys());
  }
  checkAutomations(tree.root, tree.automations, factory, workerNames, stages, errors);
  checkWebhooks(tree.webhooks, errors);
  if (factory) checkRunner(tree.root, FACTORY, ["scorerDefaults", "runner"], recordAt(factory, "scorerDefaults")?.runner, errors);
  checkScorers(tree.root, tree.scorers, workerNames, stages, errors);
  checkSuites(tree.root, tree.benchmarks, workerNames, stages, gates, errors);
  return errors;
}

/**
 * Every stage's gates in a blueprint, by the stage's name, in nested scopes
 * too, whose names are each used once in it: `{}` for a stage with none.
 */
function stageGatesOf(blueprint: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const gates = new Map<string, Record<string, unknown>>();
  const scopes = [blueprint.stages];
  while (scopes.length > 0) {
    const stages = scopes.pop();
    if (!isRecord(stages)) continue;
    for (const [name, stage] of Object.entries(stages)) {
      if (!gates.has(name)) gates.set(name, isRecord(stage) && isRecord(stage.gates) ? stage.gates : {});
      if (isRecord(stage)) scopes.push(stage.stages);
    }
  }
  return gates;
}

/**
 * What is wrong with a worker or a stage an automation, a scorer or a suite names at `at`,
 * as `kind`, or nothing. `stages` is as checkRules gives it.
 */
function checkTarget(
  file: string,
  at: (string | number)[],
  kind: "worker" | "stage",
  name: unknown,
  workerNames: ReadonlySet<string>,
  stages: ReadonlySet<string> | null | undefined,
  errors: TreeError[],
): void {
  if (typeof name !== "string" || name.trim() === "") return;
  const field = formatField(at);
  if (kind === "worker") {
    if (!workerNames.has(name)) errors.push({ file, field, message: `there is no worker named ${name} in workers/` });
  } else if (stages === null) {
    errors.push({ file, field, message: `${name} can't be a stage of the blueprint, since factory.yaml declares no blueprint` });
  } else if (stages !== undefined && !stages.has(name)) {
    errors.push({ file, field, message: `there is no stage named ${name} in the blueprint` });
  }
}

/**
 * §5.7: each scorer has a rubric; the workers or stages it scores exist, and
 * stages need a blueprint; its name is used by no other scorer; its labels'
 * values are each used once, and at least one label passes and one fails; and
 * a runner it names has its file.
 */
function checkScorers(
  root: string,
  scorers: readonly ScorerFile[],
  workerNames: ReadonlySet<string>,
  stages: ReadonlySet<string> | null | undefined,
  errors: TreeError[],
): void {
  const named = new Map<string, string>();
  for (const scorer of scorers) {
    const frontmatter = scorer.frontmatter;
    if (frontmatter === undefined) continue;
    const file = scorer.file;
    if (scorer.rubric.trim() === "") {
      errors.push({ file, message: "has no rubric; the body after the frontmatter is the scorer's rubric, and must not be empty" });
    }
    if (!isRecord(frontmatter)) continue;
    checkDuplicateName(file, frontmatter.name, named, "scorer", errors);
    for (const kind of ["worker", "stage"] as const) {
      const list = frontmatter[`${kind}s`];
      if (!Array.isArray(list)) continue;
      for (const [i, name] of list.entries()) checkTarget(file, [`${kind}s`, i], kind, name, workerNames, stages, errors);
    }
    checkLabels(file, frontmatter, errors);
    checkRunner(root, file, ["runner"], frontmatter.runner, errors);
  }
}

/**
 * §5.4: the worker or the stage an automation targets exists, and a stage
 * needs a blueprint; a runner it names has its file; every requiredRepos
 * entry is a repository factory.yaml declares; and at most one of its inline
 * schedules omits its name, and no name is used by two of them. The schema has
 * said already that a stage target sets no worker and no per-run override, and
 * that a schedule goes only on a trigger of schedule and cron_fired.
 */
function checkAutomations(
  root: string,
  automations: readonly AutomationFile[],
  factory: Record<string, unknown> | undefined,
  workerNames: ReadonlySet<string>,
  stages: ReadonlySet<string> | null | undefined,
  errors: TreeError[],
): void {
  for (const automation of automations) {
    if (!isRecord(automation.frontmatter)) continue;
    const frontmatter = automation.frontmatter;
    const file = automation.file;
    checkTarget(file, ["worker"], "worker", frontmatter.worker, workerNames, stages, errors);
    checkTarget(file, ["stage"], "stage", frontmatter.stage, workerNames, stages, errors);
    checkRunner(root, file, ["runner"], frontmatter.runner, errors);
    if (factory) checkRequiredRepos(file, frontmatter, factory, errors);
    if (!Array.isArray(frontmatter.triggers)) continue;
    let unnamed: number | undefined;
    const named = new Map<string, number>();
    for (const [i, trigger] of frontmatter.triggers.entries()) {
      // A schedule on any other trigger has its error from the schema.
      if (!isRecord(trigger) || trigger.provider !== "schedule" || trigger.event !== "cron_fired" || !isRecord(trigger.schedule)) continue;
      // optionalText: a null name is an omitted one, and any text, a blank one too, is a name.
      const name = trigger.schedule.name;
      if (name === undefined || name === null) {
        if (unnamed === undefined) unnamed = i;
        else {
          errors.push({
            file,
            field: formatField(["triggers", i, "schedule"]),
            message: `has no name, and nor has triggers[${unnamed}].schedule; at most one schedule in an automation may omit its name`,
          });
        }
        continue;
      }
      if (typeof name !== "string") continue;
      const first = named.get(name);
      if (first === undefined) named.set(name, i);
      else {
        errors.push({
          file,
          field: formatField(["triggers", i, "schedule", "name"]),
          // A blank name, or one with spaces at its ends, is quoted, so that it can be seen.
          message: `${name !== "" && name.trim() === name ? name : JSON.stringify(name)} is the name of triggers[${first}].schedule too; each schedule's name is used once in an automation`,
        });
      }
    }
  }
}

/** An HTTP header's name: a token of RFC 9110, section 5.6.2. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Headers that carry credentials, which SPEC §5.6 keeps a webhook's delivery id out of, in lower case. */
const CREDENTIAL_HEADERS = new Set(["authorization", "proxy-authorization", "cookie", "set-cookie"]);

/**
 * §5.6: a webhook source's deliveryIdHeader is a valid HTTP header name, and
 * not one that carries credentials. The schema has said already that it has a
 * secretName, and a signatureScheme with authMode: signature and only then.
 */
function checkWebhooks(webhooks: readonly WebhookFile[], errors: TreeError[]): void {
  for (const webhook of webhooks) {
    if (!isRecord(webhook.data)) continue;
    const header = webhook.data.deliveryIdHeader;
    if (typeof header !== "string" || header.trim() === "") continue;
    const file = webhook.file;
    if (!HEADER_NAME.test(header)) {
      errors.push({
        file,
        field: "deliveryIdHeader",
        message: "must be an HTTP header's name, of letters, digits and ! # $ % & ' * + - . ^ _ ` | ~, with no space or colon",
      });
    } else if (CREDENTIAL_HEADERS.has(header.toLowerCase())) {
      errors.push({ file, field: "deliveryIdHeader", message: `${header} carries credentials, so it can't carry the delivery's id` });
    }
  }
}

/**
 * A name a scorer or a suite gives itself, which is its identity, so no other
 * of its kind may give it too. `named` holds each name seen so far, with its file.
 */
function checkDuplicateName(
  file: string,
  name: unknown,
  named: Map<string, string>,
  kind: "scorer" | "suite",
  errors: TreeError[],
): void {
  if (typeof name !== "string" || name.trim() === "") return;
  const first = named.get(name);
  if (first === undefined) named.set(name, file);
  else errors.push({ file, field: "name", message: `${name} is the name of ${first} too; each ${kind}'s name is used once in a factory` });
}

/** §5.7: each label's value is used once, and at least one label scores at or above passingScore, and one below it. */
function checkLabels(file: string, frontmatter: Record<string, unknown>, errors: TreeError[]): void {
  const labels = frontmatter.labels;
  if (!Array.isArray(labels)) return;
  const seen = new Map<string, number>();
  for (const [i, label] of labels.entries()) {
    if (!isRecord(label) || typeof label.value !== "string" || label.value.trim() === "") continue;
    const first = seen.get(label.value);
    if (first === undefined) seen.set(label.value, i);
    else {
      errors.push({
        file,
        field: formatField(["labels", i, "value"]),
        message: `${label.value} is the value of labels[${first}] too; each label's value is used once`,
      });
    }
  }
  const passing = frontmatter.passingScore;
  // A label with no score as a number has its error from the schema, which says enough.
  const scores = labels.map((label) => (isRecord(label) ? label.score : undefined));
  if (typeof passing !== "number" || labels.length < 2 || !scores.every((score) => typeof score === "number")) return;
  if (!scores.some((score) => (score as number) >= passing)) {
    errors.push({ file, field: "labels", message: `no label scores at or above passingScore, ${passing}, so the scorer could never pass a run` });
  }
  if (!scores.some((score) => (score as number) < passing)) {
    errors.push({ file, field: "labels", message: `no label scores below passingScore, ${passing}, so the scorer could never fail a run` });
  }
}

/**
 * §5.8: each suite's name is used by no other suite; the worker or stage it
 * benchmarks exists, and a stage needs a blueprint; each task it lists has
 * its file in tasks/, and each file there is listed; and its configurations'
 * names are each used once, and each worker they override exists. Hive's
 * own `x-hive` on it gives the answers its trials take at the blueprint's
 * gates (checkSuiteHive).
 */
function checkSuites(
  root: string,
  suites: readonly SuiteFile[],
  workerNames: ReadonlySet<string>,
  stages: ReadonlySet<string> | null | undefined,
  gates: ReadonlyMap<string, Record<string, unknown>> | null | undefined,
  errors: TreeError[],
): void {
  const named = new Map<string, string>();
  for (const suite of suites) {
    if (!isRecord(suite.data)) continue;
    const data = suite.data;
    const file = suite.file;
    checkDuplicateName(file, data.name, named, "suite", errors);
    checkTarget(file, ["worker"], "worker", data.worker, workerNames, stages, errors);
    checkTarget(file, ["stage"], "stage", data.stage, workerNames, stages, errors);
    checkSuiteHive(data["x-hive"], gates, (at, message) => errors.push({ file, field: formatField(["x-hive", ...at]), message }));

    // A tasks that is not a list has its error from the schema, and the files are not checked against it.
    if (data.tasks === undefined || Array.isArray(data.tasks)) {
      const listed = new Set<unknown>(data.tasks ?? []);
      // The files readTree read, which resolve takes each task from, matched by their exact names, so that a
      // slug that differs from its file's name in case alone, which a case-insensitive disk finds, has no file.
      const read = new Set(suite.tasks.map((task) => task.slug));
      for (const [i, slug] of ((data.tasks as unknown[] | undefined) ?? []).entries()) {
        if (typeof slug !== "string" || slug.trim() === "") continue;
        const field = formatField(["tasks", i]);
        if (/[/\\]/.test(slug) || slug === "." || slug === "..") {
          errors.push({ file, field, message: `${slug} is not a task's slug, which is its file's name in tasks/, without .yaml` });
          continue;
        }
        if (read.has(slug)) continue;
        const rel = `benchmarks/${suite.slug}/tasks/${slug}.yaml`;
        const kind = treeFileKind(root, rel);
        // readTree has said already that a symlink is not followed, or that a file can't be read.
        if (kind === "symlink" || kind.startsWith("unreadable")) continue;
        errors.push({ file, field, message: `${rel} ${fileProblem(kind === "file" ? "missing" : kind)}` });
      }
      for (const task of suite.tasks) {
        if (!listed.has(task.slug)) {
          errors.push({ file: task.file, message: `is not listed in the tasks of ${file}; each task file is listed there once` });
        }
      }
    }

    if (!Array.isArray(data.configurations)) continue;
    const configurations = new Map<string, number>();
    for (const [i, configuration] of data.configurations.entries()) {
      if (!isRecord(configuration)) continue;
      const name = configuration.name;
      if (typeof name === "string" && name.trim() !== "") {
        const first = configurations.get(name);
        if (first === undefined) configurations.set(name, i);
        else {
          errors.push({
            file,
            field: formatField(["configurations", i, "name"]),
            message: `${name} is the name of configurations[${first}] too; each configuration's name is used once in a suite`,
          });
        }
      }
      if (!Array.isArray(configuration.workers)) continue;
      for (const [k, override] of configuration.workers.entries()) {
        if (!isRecord(override)) continue;
        checkTarget(file, ["configurations", i, "workers", k, "worker"], "worker", override.worker, workerNames, stages, errors);
      }
    }
  }
}

/** The keys hive reads under `x-hive` on a suite. */
const SUITE_KEYS = ["answers"];

/**
 * Hive's own keys on a suite: a mapping with only `answers`, the answers its
 * trials give the blueprint's gates, as `{ <stage>: { <gate>: <answer> } }`.
 * Each stage is one of the blueprint's, each gate one of its gates, and each
 * answer one the gate lists. `gates` is each stage's gates, `null` when there
 * is no blueprint, or `undefined` when it could not be read, and then the
 * answers are not checked against it. A key hive does not read is an error,
 * as on a stage.
 */
function checkSuiteHive(
  hive: unknown,
  gates: ReadonlyMap<string, Record<string, unknown>> | null | undefined,
  add: (at: (string | number)[], message: string) => void,
): void {
  if (hive === undefined) return;
  if (!isRecord(hive)) {
    add([], "must be a mapping, such as { answers: { plan: { approval: approve } } }");
    return;
  }
  for (const [key, value] of Object.entries(hive)) {
    if (!SUITE_KEYS.includes(key)) {
      add([key], `is not a key hive reads on a suite; a suite's x-hive takes ${SUITE_KEYS.join(", ")}`);
      continue;
    }
    if (!isRecord(value)) {
      add([key], "must be a mapping of each stage to the answers its gates take, such as { plan: { approval: approve } }");
      continue;
    }
    if (gates === null) {
      add([key], "answers a blueprint's gates, and factory.yaml has no blueprint");
      continue;
    }
    for (const [stage, answers] of Object.entries(value)) {
      if (!isRecord(answers)) {
        add([key, stage], "must be a mapping of the stage's gates to the answer each takes, such as { approval: approve }");
        continue;
      }
      const stageGates = gates?.get(stage);
      if (gates !== undefined && stageGates === undefined) {
        add([key, stage], `there is no stage named ${stage} in the blueprint`);
        continue;
      }
      for (const [gate, answer] of Object.entries(answers)) {
        if (typeof answer !== "string") {
          add([key, stage, gate], "must be one of the answers the gate lists under x-hive: answers");
          continue;
        }
        const problem = stageGates === undefined ? null : gateAnswerProblem(stage, stageGates, gate, answer);
        if (problem !== null) add([key, stage, gate], problem);
      }
    }
  }
}

/** §5.1: with more than one forge, every repository names its own. */
function checkCodeForges(factory: Record<string, unknown>, errors: TreeError[]): void {
  const forges = Array.isArray(factory.codeForges) ? factory.codeForges : [];
  if (forges.length <= 1 || !Array.isArray(factory.repositories)) return;
  for (const [i, repo] of factory.repositories.entries()) {
    if (isRecord(repo) && repo.codeForge === undefined) {
      errors.push({
        file: FACTORY,
        field: formatField(["repositories", i, "codeForge"]),
        message: "is required, since codeForges lists more than one forge",
      });
    }
  }
}

/** §5.1: every requiredRepos entry of a worker's or an automation's frontmatter, in `file`, is a repository factory.yaml declares. */
function checkRequiredRepos(file: string, frontmatter: Record<string, unknown>, factory: Record<string, unknown>, errors: TreeError[]): void {
  if (!Array.isArray(frontmatter.requiredRepos)) return;
  const forges = Array.isArray(factory.codeForges) ? factory.codeForges : [];
  const onlyForge = forges.length === 1 && typeof forges[0] === "string" ? forges[0] : undefined;
  const repos = (Array.isArray(factory.repositories) ? factory.repositories : []).filter(isRecord);
  for (const [i, entry] of frontmatter.requiredRepos.entries()) {
    if (!isRecord(entry) || typeof entry.owner !== "string" || typeof entry.name !== "string") continue;
    const same = repos.filter((repo) => repo.owner === entry.owner && repo.name === entry.name);
    const forgeOf = (repo: Record<string, unknown>) => (typeof repo.codeForge === "string" ? repo.codeForge : onlyForge);
    const named = `${entry.owner}/${entry.name}`;
    const field = formatField(["requiredRepos", i]);
    if (typeof entry.codeForge === "string") {
      if (!same.some((repo) => forgeOf(repo) === entry.codeForge)) {
        errors.push({
          file,
          field,
          message: `${named} on ${entry.codeForge} is not a repository that factory.yaml declares`,
        });
      }
    } else if (same.length === 0) {
      errors.push({ file, field, message: `${named} is not a repository that factory.yaml declares` });
    } else if (new Set(same.map(forgeOf)).size > 1) {
      errors.push({
        file,
        field: formatField(["requiredRepos", i, "codeForge"]),
        message: `is required, since ${named} is on more than one forge in factory.yaml`,
      });
    }
  }
}

/** §5.2: at least one worker, and exactly one foreman. */
function checkWorkers(tree: Tree, errors: TreeError[]): void {
  // A workers/ folder that could not be read has its error already.
  if (tree.errors.some((error) => error.file === "workers/")) return;
  if (tree.workers.length === 0) {
    errors.push({ file: "workers/", message: "declares no worker; a tree needs at least one, as workers/<name>/worker.md" });
    return;
  }
  const foremen = tree.workers.filter((worker) => roleOf(worker) === "foreman").map((worker) => worker.name);
  // A worker whose frontmatter could not be read may be the foreman.
  const allRead = tree.workers.every((worker) => worker.frontmatter !== undefined);
  if (foremen.length === 0 && allRead) {
    errors.push({
      file: "workers/",
      field: "workerRole",
      message: "no worker is the foreman; exactly one worker must declare workerRole: foreman",
    });
  } else if (foremen.length > 1) {
    errors.push({
      file: "workers/",
      field: "workerRole",
      message: `${foremen.join(", ")} each declare foreman; exactly one worker may`,
    });
  }
}

function theForeman(workers: readonly WorkerFile[]): string | undefined {
  const foremen = workers.filter((worker) => roleOf(worker) === "foreman");
  return foremen.length === 1 ? foremen[0]!.name : undefined;
}

function roleOf(worker: WorkerFile): unknown {
  return isRecord(worker.frontmatter) ? worker.frontmatter.workerRole : undefined;
}

/** §5.2: spawnableBy names workers that exist, and is not declared alongside a blueprint. */
function checkSpawnableBy(
  worker: WorkerFile,
  frontmatter: Record<string, unknown>,
  factory: Record<string, unknown> | undefined,
  workerNames: ReadonlySet<string>,
  errors: TreeError[],
): void {
  if (frontmatter.spawnableBy === undefined) return;
  if (factory && factory.blueprint !== undefined) {
    errors.push({
      file: worker.file,
      field: "spawnableBy",
      message: "must not be declared, since factory.yaml declares a blueprint, whose graph says who spawns whom",
    });
    return;
  }
  if (!Array.isArray(frontmatter.spawnableBy)) return;
  for (const [i, name] of frontmatter.spawnableBy.entries()) {
    if (typeof name === "string" && name.trim() !== "" && !workerNames.has(name)) {
      errors.push({
        file: worker.file,
        field: formatField(["spawnableBy", i]),
        message: `there is no worker named ${name} in workers/`,
      });
    }
  }
}

/** §5.2: a runner that is named has its runners/<runner>.yaml. */
function checkRunner(root: string, file: string, at: (string | number)[], runner: unknown, errors: TreeError[]): void {
  if (typeof runner !== "string" || runner.trim() === "") return;
  const field = formatField(at);
  if (/[/\\]/.test(runner) || runner === "." || runner === "..") {
    errors.push({ file, field, message: `${runner} is not a runner's name, which is its file's name in runners/` });
    return;
  }
  const rel = `runners/${runner}.yaml`;
  const kind = treeFileKind(root, rel);
  if (kind !== "file") errors.push({ file, field, message: `${rel} ${fileProblem(kind)}` });
}

/**
 * One word of an x-hive.commands entry. It keeps out `*`, which Claude Code
 * reads as a wildcard; `(`, `)` and `,`, which would close the entry's rule
 * in --allowedTools and start another; and shell operators, quotes and
 * newlines, which a rule can't match as written.
 */
const COMMAND_WORD = "[A-Za-z0-9_\\-./:=@+%]+";
const COMMAND_ENTRY = new RegExp(`^${COMMAND_WORD}( ${COMMAND_WORD})*$`);

/**
 * Hive's own keys on a level: workerDefaults in factory.yaml, at `at`, or a
 * worker's frontmatter. x-hive is a mapping, and its commands a list of
 * entries a session can be allowed. Any other key under x-hive is left alone,
 * as OFS leaves x- keys.
 */
function checkHiveKeys(file: string, at: (string | number)[], level: Record<string, unknown>, errors: TreeError[]): void {
  if (!Object.hasOwn(level, "x-hive")) return;
  const hive = level["x-hive"];
  const add = (path: (string | number)[], message: string) => errors.push({ file, field: formatField([...at, "x-hive", ...path]), message });
  if (!isRecord(hive)) {
    add([], "must be a mapping of hive's own keys, such as commands");
    return;
  }
  if (!Object.hasOwn(hive, "commands")) return;
  const commands = hive.commands;
  if (!Array.isArray(commands)) {
    add(["commands"], "must be a list of the commands a session may run, such as [npm test]");
    return;
  }
  for (const [i, entry] of commands.entries()) {
    if (typeof entry !== "string") {
      add(["commands", i], "must be text: a command and its fixed words, such as npm test");
    } else if (entry.trim() === "") {
      add(["commands", i], "must not be empty");
    } else if (!COMMAND_ENTRY.test(entry)) {
      add(
        ["commands", i],
        `${JSON.stringify(entry)} can't be allowed: an entry is a command and its fixed words, of letters, digits and _ - . / : = @ + %, one space apart`,
      );
    }
  }
}

function fileProblem(kind: string): string {
  if (kind === "missing") return "does not exist";
  if (kind === "symlink") return "is a symlink, which hive does not follow";
  if (kind === "outside") return "is outside the factory's root";
  if (kind.startsWith("unreadable")) return `can't be read ${kind.slice("unreadable ".length)}`;
  return "is not a file";
}

/** One scope of a blueprint: the root, or a nested scope's stage. */
interface Scope {
  at: (string | number)[];
  worker: unknown;
  start: unknown;
  stages: Record<string, unknown>;
  /** The workers that drive this scope and each scope it is in, from the root down. */
  drivers: string[];
}

/**
 * §5.3: the blueprint's workers, stage names, edges, reachability, prompt
 * files and containment, and hive's own `x-hive` on the blueprint, each
 * stage, each gate and each edge.
 */
function checkBlueprint(
  root: string,
  blueprint: Record<string, unknown>,
  workerNames: ReadonlySet<string>,
  foreman: string | undefined,
  errors: TreeError[],
): void {
  const add = (at: (string | number)[], message: string) => errors.push({ file: FACTORY, field: formatField(at), message });

  if (typeof blueprint.worker === "string" && blueprint.worker.trim() !== "") {
    if (!workerNames.has(blueprint.worker)) {
      add(["blueprint", "worker"], `there is no worker named ${blueprint.worker} in workers/`);
    } else if (foreman !== undefined && blueprint.worker !== foreman) {
      add(["blueprint", "worker"], `must name the foreman, ${foreman}, not ${blueprint.worker}`);
    }
  }
  checkHive(blueprint["x-hive"], ["blueprint", "x-hive"], BLUEPRINT_KEYS, add);
  if (!isRecord(blueprint.stages)) return;

  // Every stage's name, where it first appears, to find a name used twice.
  const firstSeen = new Map<string, (string | number)[]>();
  const scopes: Scope[] = [
    {
      at: ["blueprint"],
      worker: blueprint.worker,
      start: blueprint.start,
      stages: blueprint.stages,
      drivers: typeof blueprint.worker === "string" ? [blueprint.worker] : [],
    },
  ];
  for (let s = 0; s < scopes.length; s++) {
    const scope = scopes[s]!;
    const nested = s > 0;
    const names = new Set(Object.keys(scope.stages));

    // start.to names sibling stages, never end.
    const startEdges = isRecord(scope.start) ? edgesOf(scope.start.to, [...scope.at, "start", "to"]) : [];
    if (isRecord(scope.start)) checkEdgesHive(scope.start.to, null, [...scope.at, "start", "to"], add);
    // An edge to no sibling is reported once, and the scope's reachability not checked.
    let broken = false;
    for (const edge of startEdges) {
      if (edge.target === "end") add(edge.at, "start can't go straight to end; it names a stage in this scope");
      else if (!names.has(edge.target)) add(edge.at, noSibling(edge.target, firstSeen, scopes));
      else continue;
      broken = true;
    }

    const next = new Map<string, string[]>();
    for (const [name, stage] of Object.entries(scope.stages)) {
      const at = [...scope.at, "stages", name];
      const first = firstSeen.get(name);
      if (first) add(at, `the stage name ${name} is used at ${formatField(first)} too; each stage name is used once in a blueprint`);
      else firstSeen.set(name, at);
      if (!isRecord(stage)) continue;
      checkHive(stage["x-hive"], [...at, "x-hive"], STAGE_KEYS, add);
      if (isRecord(stage.gates)) {
        for (const [gate, raw] of Object.entries(stage.gates)) {
          if (isRecord(raw)) checkGateHive(raw["x-hive"], [...at, "gates", gate, "x-hive"], add);
        }
      }

      const worker = typeof stage.worker === "string" && stage.worker.trim() !== "" ? stage.worker : undefined;
      const isScope = isRecord(stage.stages);
      if (worker !== undefined && !workerNames.has(worker)) {
        add([...at, "worker"], `there is no worker named ${worker} in workers/`);
      } else if (worker !== undefined && isScope && scope.drivers.includes(worker)) {
        add([...at, "worker"], `${worker} drives a scope this one is in, and a worker can't contain a scope it staffs`);
      } else if (worker !== undefined && nested && worker === foreman) {
        add([...at, "worker"], `the foreman, ${foreman}, can't staff a stage in a nested scope`);
      }

      // to names sibling stages, or end.
      const edges = edgesOf(stage.to, [...at, "to"]);
      const marked = isRecord(stage["x-hive"]) && Object.hasOwn(stage["x-hive"], "deliver");
      checkEdgesHive(stage.to, { name, gates: isRecord(stage.gates) ? stage.gates : {}, deliver: marked }, [...at, "to"], add);
      next.set(name, edges.map((edge) => edge.target));
      for (const edge of edges) {
        if (edge.target !== "end" && !names.has(edge.target)) {
          add(edge.at, noSibling(edge.target, firstSeen, scopes));
          broken = true;
        }
      }

      if (isRecord(stage.prompt) && typeof stage.prompt.file === "string" && stage.prompt.file.trim() !== "") {
        const kind = treeFileKind(root, stage.prompt.file);
        if (kind !== "file") add([...at, "prompt", "file"], `${stage.prompt.file} ${fileProblem(kind)}`);
      }

      if (isScope) {
        scopes.push({
          at,
          worker: stage.worker,
          start: stage.start,
          stages: stage.stages as Record<string, unknown>,
          drivers: worker === undefined ? scope.drivers : [...scope.drivers, worker],
        });
      }
    }

    // end is reachable from start, when every edge goes somewhere.
    const entries = startEdges.map((edge) => edge.target);
    if (!broken && entries.length > 0 && !reachesEnd(entries, next)) {
      add(scope.at, "end can't be reached from start");
    }
  }
}

/** The keys hive reads under `x-hive` on a blueprint, and where each goes. */
const BLUEPRINT_KEYS = { on: "a blueprint", keys: ["maxEntries"] };

/** The keys hive reads under `x-hive` on a stage: a delivery stage's mark, beside its cap. */
const STAGE_KEYS = { on: "a stage", keys: ["maxEntries", "deliver"] };

/** The one value of a stage's `x-hive.deliver`. */
const DELIVER = "pull-request";

/**
 * Hive's own keys on a blueprint or a stage: a mapping with only the `keys`
 * it reads there. `maxEntries`, the times a run may enter a stage, is a whole
 * number of 1 or more. `deliver`, on a stage alone, is `pull-request`: hive
 * runs the stage itself and puts the run's work up as pull requests. A key
 * hive does not read is an error, so that a typo is caught.
 */
function checkHive(
  hive: unknown,
  at: (string | number)[],
  where: { on: string; keys: string[] },
  add: (at: (string | number)[], message: string) => void,
): void {
  if (hive === undefined) return;
  if (!isRecord(hive)) {
    add(at, "must be a mapping, such as { maxEntries: 5 }");
    return;
  }
  for (const [key, value] of Object.entries(hive)) {
    if (!where.keys.includes(key)) {
      add([...at, key], `is not a key hive reads on ${where.on}; ${where.on}'s x-hive takes ${where.keys.join(" and ")}`);
    } else if (key === "deliver") {
      if (value !== DELIVER) add([...at, key], `must be ${DELIVER}, the one way hive delivers a run's work so far`);
    } else if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
      add([...at, key], "must be a whole number of 1 or more");
    }
  }
}

/** The keys hive reads under `x-hive` on a gate. */
const GATE_KEYS = ["answers"];

/** An answer a gate lists: a word that can't be read as an option, as `hive answer` takes it. */
const ANSWER_WORD = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Hive's own keys on a gate: a mapping with only `answers`, the answers a
 * human may give it, a list of distinct words, at least one. A key hive does
 * not read is an error, as on a stage, so that a typo is caught.
 */
function checkGateHive(hive: unknown, at: (string | number)[], add: (at: (string | number)[], message: string) => void): void {
  if (hive === undefined) return;
  if (!isRecord(hive)) {
    add(at, "must be a mapping, such as { answers: [approve, reject] }");
    return;
  }
  for (const [key, value] of Object.entries(hive)) {
    if (!GATE_KEYS.includes(key)) {
      add([...at, key], `is not a key hive reads on a gate; a gate's x-hive takes ${GATE_KEYS.join(", ")}`);
      continue;
    }
    if (!Array.isArray(value) || value.length === 0) {
      add([...at, key], "must be a list of at least one answer a human may give, such as [approve, reject]");
      continue;
    }
    const seen = new Set<unknown>();
    for (const [i, answer] of value.entries()) {
      if (typeof answer !== "string" || !ANSWER_WORD.test(answer)) {
        add([...at, key, i], "must be one word, of letters, digits, _ and -, that starts with a letter or digit");
      } else if (seen.has(answer)) {
        add([...at, key, i], `${answer} is listed twice; each answer is listed once`);
      }
      seen.add(answer);
    }
  }
}

/** The keys hive reads under `x-hive` on an edge. */
const EDGE_KEYS = ["answer", "forge"];

/** What the forge may say of a delivery stage's pull requests, which an edge's `x-hive.forge` lists. */
const FORGE_EVENTS = ["check-failed", "conflict"];

/**
 * Hive's own keys on each edge of a `to` list: a mapping with `answer`, the
 * gate of the edge's stage and the one of its answers that takes the edge, as
 * `{ <gate>: <answer> }`, or `forge`, what the forge says of a delivery
 * stage's pull requests that takes it, but not both. `from` is the stage the
 * edges go from, with its gates and whether it is marked to deliver, or `null`
 * for start, which has no gate and delivers nothing, so nothing takes an edge
 * from it on an answer or the forge's word. A key hive does not read is an
 * error, as on a gate.
 */
function checkEdgesHive(
  to: unknown,
  from: { name: string; gates: Record<string, unknown>; deliver: boolean } | null,
  at: (string | number)[],
  add: (at: (string | number)[], message: string) => void,
): void {
  if (!Array.isArray(to)) return;
  for (const [i, edge] of to.entries()) {
    if (!isRecord(edge) || !Object.hasOwn(edge, "x-hive")) continue;
    const hive = edge["x-hive"];
    const here = [...at, i, "x-hive"];
    if (!isRecord(hive)) {
      add(here, "must be a mapping, such as { answer: { approve: changes } }");
      continue;
    }
    for (const [key, value] of Object.entries(hive)) {
      if (!EDGE_KEYS.includes(key)) {
        add([...here, key], `is not a key hive reads on an edge; an edge's x-hive takes ${EDGE_KEYS.join(" or ")}`);
        continue;
      }
      if (key === "forge") {
        checkEdgeForge(value, from, [...here, key], add);
        if (Object.hasOwn(hive, "answer")) {
          add([...here, key], "is beside answer; an edge is taken on a human's answer or on what the forge says, not both");
        }
        continue;
      }
      const problem = edgeAnswerProblem(value, from);
      if (problem !== null) add([...here, key], problem);
    }
  }
}

/**
 * An edge's `x-hive.forge`: a list of distinct words of FORGE_EVENTS, on an
 * edge of a stage marked `x-hive: { deliver: pull-request }`, whose pull
 * requests the forge speaks of.
 */
function checkEdgeForge(
  value: unknown,
  from: { name: string; deliver: boolean } | null,
  at: (string | number)[],
  add: (at: (string | number)[], message: string) => void,
): void {
  if (from === null) {
    add(at, "start delivers nothing, so nothing the forge says takes an edge from it");
    return;
  }
  if (!from.deliver) {
    add(at, `the stage ${from.name} has no x-hive: { deliver: ${DELIVER} }, so it opens no pull request the forge could speak of`);
    return;
  }
  if (!Array.isArray(value) || value.length === 0) {
    add(at, `must be a list of what the forge says that takes the edge, of ${FORGE_EVENTS.join(" and ")}, such as [${FORGE_EVENTS.join(", ")}]`);
    return;
  }
  const seen = new Set<unknown>();
  for (const [i, event] of value.entries()) {
    if (typeof event !== "string" || !FORGE_EVENTS.includes(event)) {
      add([...at, i], `${typeof event === "string" ? event : JSON.stringify(event)} is not what the forge says; forge takes ${FORGE_EVENTS.join(" and ")}`);
    } else if (seen.has(event)) {
      add([...at, i], `${event} is listed twice; each is listed once`);
    }
    seen.add(event);
  }
}

/** What is wrong with an edge's `x-hive.answer`, from the stage `from`, or `null` when nothing is. */
function edgeAnswerProblem(value: unknown, from: { name: string; gates: Record<string, unknown> } | null): string | null {
  if (from === null) return "start has no gate, so no answer takes an edge from it";
  const entries = isRecord(value) ? Object.entries(value) : [];
  if (entries.length !== 1 || typeof entries[0]![1] !== "string") {
    return "must name one gate of the stage and one of its answers, such as { approve: changes }";
  }
  const [gate, answer] = entries[0]! as [string, string];
  return gateAnswerProblem(from.name, from.gates, gate, answer, "takes an edge");
}

/**
 * What is wrong with the answer `answer` to the gate `gate` of the stage
 * `stage`, whose gates are `gates`, or `null` when nothing is: the gate is
 * one of them, and lists the answer under its `x-hive.answers`. `does` says
 * what the answer would do, for a gate that lists none.
 */
function gateAnswerProblem(stage: string, gates: Record<string, unknown>, gate: string, answer: string, does = "is given"): string | null {
  const names = Object.keys(gates);
  if (!Object.hasOwn(gates, gate)) {
    return `${gate} is not a gate of the stage ${stage}, ${names.length === 0 ? "which has no gates" : `whose gates are ${names.join(", ")}`}`;
  }
  const raw = gates[gate];
  const hive = isRecord(raw) ? raw["x-hive"] : undefined;
  const answers = isRecord(hive) && Array.isArray(hive.answers) ? hive.answers.filter((a): a is string => typeof a === "string") : [];
  if (answers.length === 0) return `the gate ${gate} lists no answers under x-hive: answers, so no answer to it ${does}`;
  if (!answers.includes(answer)) return `the gate ${gate} takes ${orList(answers)}, not ${answer}`;
  return null;
}

/** Words joined as a list that ends with `or`, as in `approve, reject or changes`. */
function orList(words: readonly string[]): string {
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`;
}

function edgesOf(to: unknown, at: (string | number)[]): { target: string; at: (string | number)[] }[] {
  if (typeof to === "string") return to.trim() === "" ? [] : [{ target: to, at }];
  if (!Array.isArray(to)) return [];
  const edges: { target: string; at: (string | number)[] }[] = [];
  for (const [i, edge] of to.entries()) {
    if (isRecord(edge) && typeof edge.stage === "string" && edge.stage.trim() !== "") {
      edges.push({ target: edge.stage, at: [...at, i, "stage"] });
    }
  }
  return edges;
}

function noSibling(target: string, firstSeen: ReadonlyMap<string, unknown>, scopes: readonly Scope[]): string {
  const elsewhere = firstSeen.has(target) || scopes.some((scope) => Object.hasOwn(scope.stages, target));
  return elsewhere
    ? `${target} is a stage of another scope; an edge goes to a stage in its own scope, or end`
    : `there is no stage named ${target} in this scope`;
}

function reachesEnd(entries: readonly string[], next: ReadonlyMap<string, string[]>): boolean {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const stage = queue.shift()!;
    if (stage === "end") return true;
    if (seen.has(stage)) continue;
    seen.add(stage);
    queue.push(...(next.get(stage) ?? []));
  }
  return false;
}

function recordAt(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
