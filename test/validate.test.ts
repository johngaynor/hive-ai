import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runCli, writeTree } from "./helpers.ts";
import type { TreeFiles } from "./helpers.ts";

for (const example of ["minimal", "one-stage", "sdlc"]) {
  test(`the ${example} example tree is valid, with nothing on stderr`, () => {
    const run = runCli(["validate", `examples/${example}`]);
    assert.equal(run.stderr, "");
    assert.equal(run.code, 0);
    assert.equal(run.stdout, `examples/${example}: valid\n`);
  });
}

const FACTORY = `schemaVersion: "0.1"
name: Test factory
repositories:
  - owner: acme
    name: shop
workerDefaults:
  model: m
`;

const FOREMAN = `---
workerRole: foreman
---
Do the work.
`;

const IMPLEMENTER = `---
workerRole: implement
---
Build it.
`;

const BLUEPRINT = `blueprint:
  worker: foreman
  start:
    to: build
  stages:
    build:
      worker: implementer
      prompt:
        file: stages/build.md
      to: review
    review:
      worker: implementer
      prompt: Review the change.
      to: end
`;

/** The foreman's worker.md, with an x-hive of the given lines. */
function workerWithHive(lines: string): string {
  return `---\nworkerRole: foreman\nx-hive:\n${lines}---\nDo the work.\n`;
}

/** The build stage's edge and a gate on it, with more lines from a row. */
function gateWith(lines: string): string {
  return `      to: review\n      gates:\n        approve:\n          prompt: Approve it?\n          outputs: yes or no\n${lines}`;
}

/**
 * The build stage with a gate, approve, that takes approve or changes, and two
 * edges: one to `target`, back to build unless a row gives another, with the
 * edge x-hive given, and one on to review.
 */
function answerEdge(hive: string, target = "build"): string {
  return BLUEPRINT.replace(
    "      to: review\n",
    `      to:\n        - stage: ${target}\n          when: the human asks for changes\n          x-hive: ${hive}\n        - stage: review\n          when: otherwise\n` +
      "      gates:\n        approve:\n          prompt: Approve it?\n          outputs: approve or changes\n" +
      "          x-hive:\n            answers: [approve, changes]\n",
  );
}

/**
 * The blueprint with review made a delivery stage, as examples/sdlc's deliver
 * is: its gate, merge, takes merged or closed, each with an edge to end, and
 * an edge back to build on what the forge says.
 */
const DELIVERY = BLUEPRINT.replace(
  "      to: end\n",
  "      x-hive: { deliver: pull-request }\n" +
    "      gates:\n        merge:\n          prompt: Merge it?\n          outputs: merged or closed\n" +
    "          x-hive:\n            answers: [merged, closed]\n" +
    "      to:\n" +
    "        - stage: build\n          when: a check failed, or it conflicts\n          x-hive: { forge: [check-failed, conflict] }\n" +
    "        - stage: end\n          when: it is merged\n          x-hive: { answer: { merge: merged } }\n" +
    "        - stage: end\n          when: it is closed\n          x-hive: { answer: { merge: closed } }\n",
);

/** What validation says of a gate's answer that is not a word. */
const ANSWER_RULE = "must be one word, of letters, digits, _ and -, that starts with a letter or digit";

/** What validation says of an entry of x-hive.commands it can't allow. */
const ENTRY_RULE = "an entry is a command and its fixed words, of letters, digits and _ - . / : = @ + %, one space apart";

/** A valid tree, with the files of a row in place of its own. */
function tree(files: TreeFiles): TreeFiles {
  return { "factory.yaml": FACTORY, "workers/foreman/worker.md": FOREMAN, ...files };
}

/** A valid tree with a blueprint, with the files of a row in place of its own. */
function blueprintTree(blueprint: string, files: TreeFiles = {}): TreeFiles {
  return tree({
    "factory.yaml": FACTORY + blueprint,
    "workers/implementer/worker.md": IMPLEMENTER,
    "stages/build.md": "Build it.\n",
    ...files,
  });
}

/** A scorer of the foreman, with a label that passes and one that fails. */
const SCORER = `---
name: Rigour
workers: [foreman]
labels:
  - value: good
    score: 1
  - value: poor
    score: 0
passingScore: 0.5
---
Judge how closely the work was checked.
`;

/** A commit's full SHA, as a task pins it. */
const SHA = "f6ce0ad7de6344586a81e022cb64c1229ff657a6";

/** A suite of the foreman with one configuration and one task, one. */
const SUITE = `name: Footer
worker: foreman
configurations:
  - name: sonnet
    workers:
      - worker: foreman
        model: sonnet
tasks: [one]
`;

/** A task pinning one repository in each form. */
const TASK = `title: One
prompt: Add a footer.
successCriteria: The README ends with a footer.
startingRepoRefs:
  - github:acme/shop@${SHA}
  - codeForge: github
    owner: acme/team
    repo: docs
    ref: ${SHA}
`;

/**
 * A valid tree whose build stage has a gate, approve, that takes approve or
 * changes, and a suite of the whole blueprint with the x-hive given.
 */
function answeringTree(hive: string): TreeFiles {
  return blueprintTree(answerEdge("{ answer: { approve: changes } }"), {
    "benchmarks/footer/suite.yaml": `name: Footer\nscopeMode: task\nx-hive: ${hive}\ntasks: [one]\n`,
    "benchmarks/footer/tasks/one.yaml": TASK,
  });
}

/** A valid tree with a scorer and a suite of one task, with the files of a row in place of its own. */
function scoredTree(files: TreeFiles = {}): TreeFiles {
  return tree({
    "scorers/rigour/scorer.md": SCORER,
    "benchmarks/footer/suite.yaml": SUITE,
    "benchmarks/footer/tasks/one.yaml": TASK,
    ...files,
  });
}

const passing: { name: string; files: TreeFiles }[] = [
  { name: "an unknown key under x-", files: tree({ "factory.yaml": `${FACTORY}x-colour: red\n` }) },
  { name: "a second worker with an empty frontmatter", files: tree({ "workers/helper/worker.md": "---\n---\nHelp.\n" }) },
  { name: "a worker.md with CRLF line endings", files: tree({ "workers/foreman/worker.md": FOREMAN.replace(/\n/g, "\r\n") }) },
  { name: "a blueprint", files: blueprintTree(BLUEPRINT) },
  {
    name: "commands under x-hive on workerDefaults and a worker, and a key hive does not know under x-hive",
    files: tree({
      "factory.yaml": `${FACTORY}  x-hive:\n    commands: [npm run test:unit, node --test]\n    colour: red\n`,
      "workers/foreman/worker.md": workerWithHive("  commands: [make check, ./scripts/check.sh --fast, NODE_ENV=test npm test]\n"),
    }),
  },
  {
    name: "a gate with the answers it takes under x-hive",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive:\n            answers: [approve, reject, needs-work]\n"))),
  },
  { name: "an edge that an answer to its stage's gate takes", files: blueprintTree(answerEdge("{ answer: { approve: changes } }")) },
  {
    name: "an edge to end that an answer to its stage's gate takes",
    files: blueprintTree(answerEdge("{ answer: { approve: changes } }", "end")),
  },
  { name: "a delivery stage, as examples/sdlc has", files: blueprintTree(DELIVERY) },
  {
    name: "a blueprint and a stage with x-hive.maxEntries",
    files: blueprintTree(
      BLUEPRINT.replace("  worker: foreman\n", "  x-hive:\n    maxEntries: 3\n  worker: foreman\n").replace(
        "      to: review\n",
        "      to: review\n      x-hive: { maxEntries: 1 }\n",
      ),
    ),
  },
  {
    name: "a scorer of each target, and a suite with tasks and configurations",
    files: blueprintTree(BLUEPRINT, {
      "scorers/rigour/scorer.md": SCORER,
      "scorers/review/scorer.md": SCORER.replace("name: Rigour", "name: Review").replace("workers: [foreman]", "stages: [build, review]"),
      "scorers/whole/scorer.md": SCORER.replace("name: Rigour", "name: Whole").replace("workers: [foreman]", "scopeMode: task"),
      "benchmarks/footer/suite.yaml": SUITE.replace(
        "        model: sonnet\n",
        "        model: sonnet\n  - name: codex\n    workers:\n      - worker: implementer\n        harness:\n          type: codex\n          model: gpt\n",
      ),
      "benchmarks/footer/tasks/one.yaml": TASK,
      "benchmarks/build/suite.yaml": "name: Build\nstage: build\ntasks: [one, two]\n",
      "benchmarks/build/tasks/one.yaml": TASK,
      "benchmarks/build/tasks/two.yaml": TASK.replace("title: One", "title: Two"),
    }),
  },
  { name: "a suite that answers its blueprint's gate under x-hive", files: answeringTree("{ answers: { build: { approve: approve } } }") },
];

for (const row of passing) {
  test(`a tree with ${row.name} is valid`, (t) => {
    const run = runCli(["validate", writeTree(t, row.files)]);
    assert.equal(run.stderr, "");
    assert.equal(run.code, 0);
  });
}

const failing: { name: string; files: TreeFiles; line: string }[] = [
  {
    name: "no name",
    files: tree({ "factory.yaml": FACTORY.replace("name: Test factory\n", "") }),
    line: "factory.yaml: name: is required",
  },
  {
    name: "an unknown key not under x-",
    files: tree({ "factory.yaml": `${FACTORY}colour: red\n` }),
    line: "factory.yaml: colour: is not an OFS field; a key of your own goes under an x- key",
  },
  {
    name: "both model and harness in workerDefaults",
    files: tree({ "factory.yaml": `${FACTORY}  harness:\n    type: claude-code\n    model: m\n` }),
    line: "factory.yaml: workerDefaults: declare exactly one of model or harness",
  },
  {
    name: "a duplicate key in factory.yaml",
    files: tree({ "factory.yaml": `${FACTORY}name: Again\n` }),
    line: "factory.yaml: name: is a duplicate key (line 8); each key may appear once",
  },
  {
    name: "an alias with no anchor in factory.yaml",
    files: tree({ "factory.yaml": `${FACTORY}x-colour: *nope\n` }),
    line: "factory.yaml: line 8: the alias *nope has no anchor before it",
  },
  {
    name: "an alias with no anchor in a worker.md",
    files: tree({ "workers/foreman/worker.md": "---\nworkerRole: foreman\nx-colour: *nope\n---\n" }),
    line: "workers/foreman/worker.md: line 3: the alias *nope has no anchor before it",
  },
  {
    name: "an alias inside its own anchor",
    files: tree({
      "factory.yaml":
        FACTORY +
        "blueprint:\n  worker: foreman\n  start:\n    to: a\n  stages: &s\n" +
        "    a:\n      worker: foreman\n      start:\n        to: a\n      stages: *s\n      to: end\n",
    }),
    line: "factory.yaml: line 17: the alias *s is inside its own anchor, so its data would never end",
  },
  {
    name: "too many aliases",
    files: tree({
      "factory.yaml":
        FACTORY +
        "x-a: &a [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]\n" +
        "x-b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]\n" +
        "x-c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b, *b]\n" +
        "x-d: [*c, *c, *c, *c, *c, *c, *c, *c, *c, *c]\n",
    }),
    line: "factory.yaml: can't be read as YAML: Excessive alias count indicates a resource exhaustion attack",
  },
  {
    name: "no foreman",
    files: tree({ "workers/foreman/worker.md": IMPLEMENTER }),
    line: "workers/: workerRole: no worker is the foreman; exactly one worker must declare workerRole: foreman",
  },
  {
    name: "two foremen",
    files: tree({ "workers/second/worker.md": FOREMAN }),
    line: "workers/: workerRole: foreman, second each declare foreman; exactly one worker may",
  },
  {
    name: "a worker.md with no closing fence",
    files: tree({ "workers/foreman/worker.md": "---\nworkerRole: foreman\nDo the work.\n" }),
    line: "workers/foreman/worker.md: has no closing --- fence after its frontmatter",
  },
  {
    name: "an undeclared requiredRepos entry",
    files: tree({
      "workers/foreman/worker.md": "---\nworkerRole: foreman\nrequiredRepos:\n  - owner: acme\n    name: blog\n---\n",
    }),
    line: "workers/foreman/worker.md: requiredRepos[0]: acme/blog is not a repository that factory.yaml declares",
  },
  {
    name: "an x-hive on workerDefaults that is not a mapping",
    files: tree({ "factory.yaml": `${FACTORY}  x-hive: [npm test]\n` }),
    line: "factory.yaml: workerDefaults.x-hive: must be a mapping of hive's own keys, such as commands",
  },
  {
    name: "an x-hive.commands on a worker that is not a list",
    files: tree({ "workers/foreman/worker.md": workerWithHive("  commands: npm test\n") }),
    line: "workers/foreman/worker.md: x-hive.commands: must be a list of the commands a session may run, such as [npm test]",
  },
  {
    name: "an x-hive.commands entry that is not text",
    files: tree({ "factory.yaml": `${FACTORY}  x-hive:\n    commands: [npm test, 3]\n` }),
    line: "factory.yaml: workerDefaults.x-hive.commands[1]: must be text: a command and its fixed words, such as npm test",
  },
  {
    name: "a blank x-hive.commands entry",
    files: tree({ "workers/foreman/worker.md": workerWithHive('  commands: ["  "]\n') }),
    line: "workers/foreman/worker.md: x-hive.commands[0]: must not be empty",
  },
  {
    name: "an x-hive.commands entry of *",
    files: tree({ "factory.yaml": `${FACTORY}  x-hive:\n    commands: ["*"]\n` }),
    line: `factory.yaml: workerDefaults.x-hive.commands[0]: "*" can't be allowed: ${ENTRY_RULE}`,
  },
  {
    name: "an x-hive.commands entry that would close its rule and start another",
    files: tree({ "workers/foreman/worker.md": workerWithHive('  commands: ["npm test),Edit(*"]\n') }),
    line: `workers/foreman/worker.md: x-hive.commands[0]: "npm test),Edit(*" can't be allowed: ${ENTRY_RULE}`,
  },
  {
    name: "an x-hive.commands entry with a shell operator",
    files: tree({ "factory.yaml": `${FACTORY}  x-hive:\n    commands: [npm test && rm -rf .]\n` }),
    line: `factory.yaml: workerDefaults.x-hive.commands[0]: "npm test && rm -rf ." can't be allowed: ${ENTRY_RULE}`,
  },
  {
    name: "an x-hive.commands entry with two spaces between its words",
    files: tree({ "workers/foreman/worker.md": workerWithHive('  commands: ["npm  test"]\n') }),
    line: `workers/foreman/worker.md: x-hive.commands[0]: "npm  test" can't be allowed: ${ENTRY_RULE}`,
  },
  {
    name: "a blueprint.worker that is not the foreman",
    files: blueprintTree(BLUEPRINT.replace("worker: foreman", "worker: implementer")),
    line: "factory.yaml: blueprint.worker: must name the foreman, foreman, not implementer",
  },
  {
    name: "a to with no such sibling",
    files: blueprintTree(BLUEPRINT.replace("to: review", "to: deploy")),
    line: "factory.yaml: blueprint.stages.build.to: there is no stage named deploy in this scope",
  },
  {
    name: "end unreachable",
    files: blueprintTree(BLUEPRINT.replace("to: end", "to: build")),
    line: "factory.yaml: blueprint: end can't be reached from start",
  },
  {
    name: "an x-hive.maxEntries of 0 on a stage",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", "      to: review\n      x-hive:\n        maxEntries: 0\n")),
    line: "factory.yaml: blueprint.stages.build.x-hive.maxEntries: must be a whole number of 1 or more",
  },
  {
    name: "an x-hive.maxEntries that is a string on the blueprint",
    files: blueprintTree(BLUEPRINT.replace("  worker: foreman\n", '  x-hive:\n    maxEntries: "5"\n  worker: foreman\n')),
    line: "factory.yaml: blueprint.x-hive.maxEntries: must be a whole number of 1 or more",
  },
  {
    name: "a key under x-hive that hive does not read",
    files: blueprintTree(BLUEPRINT.replace("      to: end\n", "      to: end\n      x-hive:\n        maxEntry: 3\n")),
    line: "factory.yaml: blueprint.stages.review.x-hive.maxEntry: is not a key hive reads on a stage; a stage's x-hive takes maxEntries and deliver",
  },
  {
    name: "a stage's x-hive.deliver of another value",
    files: blueprintTree(DELIVERY.replace("deliver: pull-request", "deliver: merge-request")),
    line: "factory.yaml: blueprint.stages.review.x-hive.deliver: must be pull-request, the one way hive delivers a run's work so far",
  },
  {
    name: "x-hive.deliver on the blueprint",
    files: blueprintTree(BLUEPRINT.replace("  worker: foreman\n", "  x-hive:\n    deliver: pull-request\n  worker: foreman\n")),
    line: "factory.yaml: blueprint.x-hive.deliver: is not a key hive reads on a blueprint; a blueprint's x-hive takes maxEntries",
  },
  {
    name: "an edge's x-hive.forge on a stage with no x-hive.deliver",
    files: blueprintTree(DELIVERY.replace("      x-hive: { deliver: pull-request }\n", "")),
    line: "factory.yaml: blueprint.stages.review.to[0].x-hive.forge: the stage review has no x-hive: { deliver: pull-request }, so it opens no pull request the forge could speak of",
  },
  {
    name: "an edge's x-hive.forge with a word it does not take",
    files: blueprintTree(DELIVERY.replace("[check-failed, conflict]", "[check-failed, red]")),
    line: "factory.yaml: blueprint.stages.review.to[0].x-hive.forge[1]: red is not what the forge says; forge takes check-failed and conflict",
  },
  {
    name: "an edge's x-hive.forge beside an answer",
    files: blueprintTree(DELIVERY.replace("{ forge: [check-failed, conflict] }", "{ forge: [check-failed, conflict], answer: { merge: closed } }")),
    line: "factory.yaml: blueprint.stages.review.to[0].x-hive.forge: is beside answer; an edge is taken on a human's answer or on what the forge says, not both",
  },
  {
    name: "an x-hive that is not a mapping",
    files: blueprintTree(BLUEPRINT.replace("  worker: foreman\n", "  x-hive: 5\n  worker: foreman\n")),
    line: "factory.yaml: blueprint.x-hive: must be a mapping, such as { maxEntries: 5 }",
  },
  {
    name: "a gate's x-hive.answers that is an empty list",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive:\n            answers: []\n"))),
    line: "factory.yaml: blueprint.stages.build.gates.approve.x-hive.answers: must be a list of at least one answer a human may give, such as [approve, reject]",
  },
  {
    name: "a gate's x-hive.answers that is not a list",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive:\n            answers: approve\n"))),
    line: "factory.yaml: blueprint.stages.build.gates.approve.x-hive.answers: must be a list of at least one answer a human may give, such as [approve, reject]",
  },
  {
    name: "a gate's answer listed twice",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive:\n            answers: [approve, approve]\n"))),
    line: "factory.yaml: blueprint.stages.build.gates.approve.x-hive.answers[1]: approve is listed twice; each answer is listed once",
  },
  {
    name: "a gate's answer of two words",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive:\n            answers: [send it back]\n"))),
    line: `factory.yaml: blueprint.stages.build.gates.approve.x-hive.answers[0]: ${ANSWER_RULE}`,
  },
  {
    name: "a gate's answer that would be read as an option",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive:\n            answers: [--yes]\n"))),
    line: `factory.yaml: blueprint.stages.build.gates.approve.x-hive.answers[0]: ${ANSWER_RULE}`,
  },
  {
    name: "a gate's answer that is not text",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive:\n            answers: [3]\n"))),
    line: `factory.yaml: blueprint.stages.build.gates.approve.x-hive.answers[0]: ${ANSWER_RULE}`,
  },
  {
    name: "a key under a gate's x-hive that hive does not read",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive:\n            answer: [approve]\n"))),
    line: "factory.yaml: blueprint.stages.build.gates.approve.x-hive.answer: is not a key hive reads on a gate; a gate's x-hive takes answers",
  },
  {
    name: "a gate's x-hive that is not a mapping",
    files: blueprintTree(BLUEPRINT.replace("      to: review\n", gateWith("          x-hive: [approve]\n"))),
    line: "factory.yaml: blueprint.stages.build.gates.approve.x-hive: must be a mapping, such as { answers: [approve, reject] }",
  },
  {
    name: "an edge's answer that names no gate of its stage",
    files: blueprintTree(answerEdge("{ answer: { ship: changes } }")),
    line: "factory.yaml: blueprint.stages.build.to[0].x-hive.answer: ship is not a gate of the stage build, whose gates are approve",
  },
  {
    name: "an edge to end whose answer names no gate of its stage",
    files: blueprintTree(answerEdge("{ answer: { ship: changes } }", "end")),
    line: "factory.yaml: blueprint.stages.build.to[0].x-hive.answer: ship is not a gate of the stage build, whose gates are approve",
  },
  {
    name: "an edge's answer on a stage with no gate",
    files: blueprintTree(answerEdge("{ answer: { approve: changes } }").replace(/      gates:\n(?: {8}.*\n)+/, "")),
    line: "factory.yaml: blueprint.stages.build.to[0].x-hive.answer: approve is not a gate of the stage build, which has no gates",
  },
  {
    name: "an edge's answer that its gate does not list",
    files: blueprintTree(answerEdge("{ answer: { approve: maybe } }")),
    line: "factory.yaml: blueprint.stages.build.to[0].x-hive.answer: the gate approve takes approve or changes, not maybe",
  },
  {
    name: "an edge to end whose answer its gate does not list",
    files: blueprintTree(answerEdge("{ answer: { approve: maybe } }", "end")),
    line: "factory.yaml: blueprint.stages.build.to[0].x-hive.answer: the gate approve takes approve or changes, not maybe",
  },
  {
    name: "an edge's answer that names a gate but no answer",
    files: blueprintTree(answerEdge("{ answer: approve }")),
    line: "factory.yaml: blueprint.stages.build.to[0].x-hive.answer: must name one gate of the stage and one of its answers, such as { approve: changes }",
  },
  {
    name: "an edge's answer on a start edge",
    files: blueprintTree(
      answerEdge("{ answer: { approve: changes } }").replace(
        "    to: build\n",
        "    to:\n      - stage: build\n        when: always\n        x-hive: { answer: { approve: changes } }\n",
      ),
    ),
    line: "factory.yaml: blueprint.start.to[0].x-hive.answer: start has no gate, so no answer takes an edge from it",
  },
  {
    name: "a key under an edge's x-hive that hive does not read",
    files: blueprintTree(answerEdge("{ answers: { approve: changes } }")),
    line: "factory.yaml: blueprint.stages.build.to[0].x-hive.answers: is not a key hive reads on an edge; an edge's x-hive takes answer or forge",
  },
  {
    name: "an edge's x-hive that is not a mapping",
    files: blueprintTree(answerEdge("[changes]")),
    line: "factory.yaml: blueprint.stages.build.to[0].x-hive: must be a mapping, such as { answer: { approve: changes } }",
  },
  {
    name: "a missing prompt file",
    files: blueprintTree(BLUEPRINT, { "stages/build.md": undefined }),
    line: "factory.yaml: blueprint.stages.build.prompt.file: stages/build.md does not exist",
  },
  {
    name: "a scorer with an empty rubric",
    files: scoredTree({ "scorers/rigour/scorer.md": SCORER.replace("Judge how closely the work was checked.\n", "\n  \n") }),
    line: "scorers/rigour/scorer.md: has no rubric; the body after the frontmatter is the scorer's rubric, and must not be empty",
  },
  {
    name: "a scorer of a worker that doesn't exist",
    files: scoredTree({ "scorers/rigour/scorer.md": SCORER.replace("workers: [foreman]", "workers: [foreman, tester]") }),
    line: "scorers/rigour/scorer.md: workers[1]: there is no worker named tester in workers/",
  },
  {
    name: "a scorer of a stage that doesn't exist",
    files: blueprintTree(BLUEPRINT, { "scorers/rigour/scorer.md": SCORER.replace("workers: [foreman]", "stages: [build, deploy]") }),
    line: "scorers/rigour/scorer.md: stages[1]: there is no stage named deploy in the blueprint",
  },
  {
    name: "a scorer of stages with no blueprint",
    files: scoredTree({ "scorers/rigour/scorer.md": SCORER.replace("workers: [foreman]", "stages: [build]") }),
    line: "scorers/rigour/scorer.md: stages[0]: build can't be a stage of the blueprint, since factory.yaml declares no blueprint",
  },
  {
    name: "a scorer with both workers and stages",
    files: blueprintTree(BLUEPRINT, { "scorers/rigour/scorer.md": SCORER.replace("workers: [foreman]", "workers: [foreman]\nstages: [build]") }),
    line: "scorers/rigour/scorer.md: target exactly one of workers, stages or scopeMode",
  },
  {
    name: "two scorers with one name",
    files: scoredTree({ "scorers/second/scorer.md": SCORER }),
    line: "scorers/second/scorer.md: name: Rigour is the name of scorers/rigour/scorer.md too; each scorer's name is used once in a factory",
  },
  {
    name: "a label's value used twice",
    files: scoredTree({ "scorers/rigour/scorer.md": SCORER.replace("value: poor", "value: good") }),
    line: "scorers/rigour/scorer.md: labels[1].value: good is the value of labels[0] too; each label's value is used once",
  },
  {
    name: "no label that passes",
    files: scoredTree({ "scorers/rigour/scorer.md": SCORER.replace("passingScore: 0.5", "passingScore: 1").replace("score: 1", "score: 0.9") }),
    line: "scorers/rigour/scorer.md: labels: no label scores at or above passingScore, 1, so the scorer could never pass a run",
  },
  {
    name: "no label that fails",
    files: scoredTree({ "scorers/rigour/scorer.md": SCORER.replace("passingScore: 0.5", "passingScore: 0") }),
    line: "scorers/rigour/scorer.md: labels: no label scores below passingScore, 0, so the scorer could never fail a run",
  },
  {
    name: "a runner in scorerDefaults with no file",
    files: scoredTree({ "factory.yaml": `${FACTORY}scorerDefaults:\n  runner: remote\n` }),
    line: "factory.yaml: scorerDefaults.runner: runners/remote.yaml does not exist",
  },
  {
    name: "two suites with one name",
    files: scoredTree({ "benchmarks/second/suite.yaml": SUITE.replace("tasks: [one]\n", "") }),
    line: "benchmarks/second/suite.yaml: name: Footer is the name of benchmarks/footer/suite.yaml too; each suite's name is used once in a factory",
  },
  {
    name: "a suite of a worker that doesn't exist",
    files: scoredTree({ "benchmarks/footer/suite.yaml": SUITE.replace("worker: foreman\nconfigurations", "worker: tester\nconfigurations") }),
    line: "benchmarks/footer/suite.yaml: worker: there is no worker named tester in workers/",
  },
  {
    name: "a suite with both a worker and scopeMode",
    files: scoredTree({ "benchmarks/footer/suite.yaml": SUITE.replace("worker: foreman\nconfigurations", "worker: foreman\nscopeMode: task\nconfigurations") }),
    line: "benchmarks/footer/suite.yaml: target exactly one of worker, stage or scopeMode",
  },
  {
    name: "a task listed with no file",
    files: scoredTree({ "benchmarks/footer/suite.yaml": SUITE.replace("tasks: [one]", "tasks: [one, two]") }),
    line: "benchmarks/footer/suite.yaml: tasks[1]: benchmarks/footer/tasks/two.yaml does not exist",
  },
  {
    name: "a task file not listed",
    files: scoredTree({ "benchmarks/footer/tasks/two.yaml": TASK }),
    line: "benchmarks/footer/tasks/two.yaml: is not listed in the tasks of benchmarks/footer/suite.yaml; each task file is listed there once",
  },
  {
    name: "a task file not listed whose name starts with a dot",
    files: scoredTree({ "benchmarks/footer/tasks/.draft.yaml": TASK }),
    line: "benchmarks/footer/tasks/.draft.yaml: is not listed in the tasks of benchmarks/footer/suite.yaml; each task file is listed there once",
  },
  {
    // A case-insensitive disk finds one.yaml for One, but its name is not One's.
    name: "a task listed by its file's name in another case",
    files: scoredTree({ "benchmarks/footer/suite.yaml": SUITE.replace("tasks: [one]", "tasks: [one, One]") }),
    line: "benchmarks/footer/suite.yaml: tasks[1]: benchmarks/footer/tasks/One.yaml does not exist",
  },
  {
    name: "two configurations with one name",
    files: scoredTree({ "benchmarks/footer/suite.yaml": SUITE.replace("tasks:", "  - name: sonnet\n    workers: []\ntasks:") }),
    line: "benchmarks/footer/suite.yaml: configurations[1].name: sonnet is the name of configurations[0] too; each configuration's name is used once in a suite",
  },
  {
    name: "a configuration naming no worker",
    files: scoredTree({ "benchmarks/footer/suite.yaml": SUITE.replace("      - worker: foreman\n", "      - worker: tester\n") }),
    line: "benchmarks/footer/suite.yaml: configurations[0].workers[0].worker: there is no worker named tester in workers/",
  },
  {
    name: "a pin that isn't a 40-character SHA",
    files: scoredTree({ "benchmarks/footer/tasks/one.yaml": TASK.replace(`shop@${SHA}`, "shop@f6ce0ad") }),
    line: "benchmarks/footer/tasks/one.yaml: startingRepoRefs[0]: must be <forge>:<owner>/<repo>@<commit>, with the commit's full 40-character SHA",
  },
  {
    name: "a pin in the object form whose ref isn't a 40-character SHA",
    files: scoredTree({ "benchmarks/footer/tasks/one.yaml": TASK.replace(`ref: ${SHA}`, "ref: main") }),
    line: "benchmarks/footer/tasks/one.yaml: startingRepoRefs[1].ref: must be a commit's full 40-character SHA",
  },
  {
    name: "a suite that answers a stage the blueprint doesn't have",
    files: answeringTree("{ answers: { deploy: { approve: approve } } }"),
    line: "benchmarks/footer/suite.yaml: x-hive.answers.deploy: there is no stage named deploy in the blueprint",
  },
  {
    name: "a suite that answers a gate the stage doesn't have",
    files: answeringTree("{ answers: { review: { approve: approve } } }"),
    line: "benchmarks/footer/suite.yaml: x-hive.answers.review.approve: approve is not a gate of the stage review, which has no gates",
  },
  {
    name: "a suite that gives an answer the gate doesn't list",
    files: answeringTree("{ answers: { build: { approve: reject } } }"),
    line: "benchmarks/footer/suite.yaml: x-hive.answers.build.approve: the gate approve takes approve or changes, not reject",
  },
  {
    name: "a suite that gives answers in a tree with no blueprint",
    files: scoredTree({ "benchmarks/footer/suite.yaml": `${SUITE}x-hive: { answers: { build: { approve: approve } } }\n` }),
    line: "benchmarks/footer/suite.yaml: x-hive.answers: answers a blueprint's gates, and factory.yaml has no blueprint",
  },
  {
    name: "an unknown key under a suite's x-hive",
    files: answeringTree("{ answer: { build: { approve: approve } } }"),
    line: "benchmarks/footer/suite.yaml: x-hive.answer: is not a key hive reads on a suite; a suite's x-hive takes answers",
  },
];

for (const row of failing) {
  test(`a tree with ${row.name} is invalid`, (t) => {
    const run = runCli(["validate", writeTree(t, row.files)]);
    assert.equal(run.code, 1);
    const lines = run.stderr.trimEnd().split("\n");
    assert.deepEqual(lines.slice(0, -1), [row.line]);
    assert.match(lines.at(-1)!, /: 1 error$/);
  });
}

// Root reads any file, so these run only as another user.
const asRoot = process.getuid?.() === 0;

const unreadable: { name: string; files: TreeFiles; path: string; line: string }[] = [
  {
    name: "a worker.md",
    files: tree({}),
    path: "workers/foreman/worker.md",
    line: "workers/foreman/worker.md: can't be read (EACCES)",
  },
  { name: "the workers/ folder", files: tree({}), path: "workers", line: "workers/: can't be read (EACCES)" },
  {
    name: "the folder a prompt file is in",
    files: blueprintTree(BLUEPRINT),
    path: "stages",
    line: "factory.yaml: blueprint.stages.build.prompt.file: stages/build.md can't be read (EACCES)",
  },
];

for (const row of unreadable) {
  test(`a tree with ${row.name} hive can't read is invalid, without a crash`, { skip: asRoot }, (t) => {
    const root = writeTree(t, row.files);
    const locked = path.join(root, row.path);
    chmodSync(locked, 0o000);
    let run;
    try {
      run = runCli(["validate", root]);
    } finally {
      chmodSync(locked, 0o755);
    }
    assert.equal(run.code, 1);
    const lines = run.stderr.trimEnd().split("\n");
    assert.deepEqual(lines.slice(0, -1), [row.line]);
    assert.match(lines.at(-1)!, /: 1 error$/);
  });
}

test("every error is listed, across files", (t) => {
  const root = writeTree(
    t,
    tree({
      "factory.yaml": FACTORY.replace("name: Test factory\n", "") + "colour: red\n",
      "workers/foreman/worker.md": "---\nworkerRole: foreman\nmodel: m\nharness:\n  model: x\n---\n",
    }),
  );
  const run = runCli(["validate", root]);
  assert.equal(run.code, 1);
  assert.deepEqual(run.stderr.trimEnd().split("\n"), [
    "factory.yaml: name: is required",
    "factory.yaml: colour: is not an OFS field; a key of your own goes under an x- key",
    "workers/foreman/worker.md: harness: model is declared too; declare model or harness, not both",
    `${root}: 3 errors`,
  ]);
});
