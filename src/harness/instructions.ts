// What hive adds to a worker's prompt so that its session can say how its work
// ended: the hand-off block's lines, and the exact command that records it.
// In a blueprint, the foreman's session runs its stages one after another, so
// its system prompt, which stays the same from stage to stage, holds the
// general rules, and each stage's message names the stage, its prompt, where
// the run can go from it, the outputs it declares and the gates it has that
// open on a when, with the block to give.
// When the worker lists commands under x-hive, the system prompt names them
// too, as the session may run them.
// A stage another worker runs is a child run, a fresh session of that worker,
// given the same general rules, and a message with the stage's part, its
// inputs, the ask and what the run's stages have handed off. When the run
// comes back to the foreman, its session is told first what those children
// handed off. A stage the run enters on a human's answers to gates is told
// each answer and what the human said, whoever runs it, and on a benchmark's
// trial's suite's answers, each answer and the suite that gave it.

import { NO_GATES, answerOnlyEdges, declaresOutputs, stageTargets, whenGates } from "../handoff.ts";
import type { BlueprintStage } from "../model.ts";
import type { AnswerEvent, HandoffEvent } from "../store/log.ts";

/** The command, as the session's Bash tool may run it. */
export const HANDOFF_TOOL = "Bash(hive handoff:*)";

/**
 * The rule that lets the session's Bash tool run a command of a worker's
 * list, alone or with any arguments after it, as HANDOFF_TOOL does for hive
 * handoff. Validation has kept out what would make it allow more.
 */
export function commandRule(command: string): string {
  return `Bash(${command}:*)`;
}

/**
 * The instructions for the system prompt of a session of the run `run`, which
 * runs stages of a blueprint when `stages` is set, and may run `commands` too.
 */
export function handoffInstructions(run: string, stages = false, commands: readonly string[] = []): string {
  return stages ? stagesInstructions(run, commands) : foremanInstructions(run, commands);
}

function foremanInstructions(run: string, commands: readonly string[]): string {
  return `## Hand off

When the work is done, or you can't go on with it, record how it ended with
this command, the block on its stdin, as the last thing you do:

hive handoff ${run} <<'EOF'
status: done
summary: <one to three sentences, on one line, on what you did>
EOF

- status: done when the ask is done, or failed when it can't be done.
- summary: what you did, and for failed, why it can't be done.

Give these two lines, each once, and no others. hive handoff checks the block
and says why when it refuses one: fix what it names and run it again. Once it
has recorded a hand-off, hive stops this session. ${
    commands.length === 0
      ? `It is the one command you
can run, and you can't run it again once it has been recorded.
`
      : `You can't run it again once it has
been recorded.
${commandsList(commands)}`
  }`;
}

function stagesInstructions(run: string, commands: readonly string[]): string {
  return `## Hand off

This session runs stages of this factory's blueprint, one after another. Each
stage starts with a message that names the stage, gives its prompt, and says
the block that hands it off. When a stage's work is done, or you can't go on
with it, record how it ended with this command, the stage's block on its
stdin, as the last thing you do in the stage:

hive handoff ${run} <<'EOF'
<the block the stage's message gives>
EOF

hive handoff checks the block and says why when it refuses one: fix what it
names and run it again. Once it has recorded the stage's hand-off, end your
turn: hive checks the hand-off against the blueprint, then ends the run, or
moves it to the stage its next names, and comes back to this session with
that stage's message when this session runs it. ${
    commands.length === 0
      ? `It is the one command you can run, and you can't run it again in a
stage once it has been recorded.
`
      : `You can't run it again in a stage once it has been recorded.
${commandsList(commands)}`
  }`;
}

/** The commands a session may run beside hive handoff, which end its instructions when the worker lists any. */
function commandsList(commands: readonly string[]): string {
  return `
Beside hive handoff, you may run these commands, each alone or with arguments
after it:

${commands.map((command) => `- ${command}`).join("\n")}

Run each one as it is written here, not as another command that does the
same, such as the program it runs: a command that is not on this list may be
refused.
`;
}

/**
 * A stage's part of its message: the stage's name, its prompt, and how to hand
 * it off, with its `to` edges and their `when`, the outputs it declares, and,
 * when it has gates that open on a `when`, each of them, with the `gates` line
 * that says which hold. An edge that only a human's answer to the stage's gate
 * takes is named apart, as one `next` may not name.
 */
export function stagePart(run: string, stage: BlueprintStage): string {
  const targets = stageTargets(stage);
  const conditional = whenGates(stage);
  const gatesLine = conditional.length === 0 ? "" : `gates: <the gates whose when holds, comma-separated, or ${NO_GATES}>\n`;
  const gates =
    conditional.length === 0
      ? ""
      : `- gates: which of the stage's gates that open on a when hold, comma-separated,
  or ${NO_GATES}, which a hand-off of done must give. Its gates are not asked
  now: once the stage hands off done, the run waits at each gate that opens, in
  turn, for a human's answer, before it goes to the next stage. Of:
${conditional.map((name) => `  - ${name}: when ${stage.gates[name]!.when!.trim()}`).join("\n")}
`;
  const when = (edge: BlueprintStage["to"][number]) => (edge.when === null ? "" : `, when ${edge.when}`);
  const edges = stage.to
    .filter((edge) => (edge.answer ?? null) === null)
    .map((edge) => (edge.when === null ? `  - ${edge.stage}` : `  - ${edge.stage}: when ${edge.when}`));
  const answered = answerOnlyEdges(stage).map(
    (edge) => `  - ${edge.stage}: on the answer ${edge.answer.answer} to the gate ${edge.answer.gate}${when(edge)}`,
  );
  const byAnswer =
    answered.length === 0
      ? ""
      : `\n  Only a human's answer to the stage's gate takes these edges, once the\n  stage is handed off, so next may not name them:\n${answered.join("\n")}`;
  const outputs = declaresOutputs(stage)
    ? `- outputs: what the stage returns, on one line, which a hand-off must give.\n  The stage declares them as: ${stage.outputs!.trim()}`
    : "- outputs: what the stage returns, on one line. The stage declares none, so\n  it may be left empty.";
  return `# The stage ${stage.name}

The run is at the stage ${stage.name} of this factory's blueprint.

${(stage.prompt ?? "").replace(/\s+$/, "")}

## Hand off the stage ${stage.name}

When the stage's work is done, or you can't go on with it, hand it off with
this block, as the last thing you do in the stage:

hive handoff ${run} <<'EOF'
stage: ${stage.name}
status: done
next: ${targets.length === 1 ? targets[0] : "<the stage the run goes to next>"}
outputs: <what the stage returns, on one line>
${gatesLine}summary: <one to three sentences, on one line, on what you did>
EOF

- stage: ${stage.name}, the stage the run is at.
- status: done when the stage's work is done, or failed when it can't be done.
- next: the stage the run goes to next, which a hand-off of done must give,
  one of:
${edges.join("\n")}${byAnswer}
${outputs}
${gates}- summary: what you did, and for failed, why it can't be done.

Give these lines, each once, and no others.`;
}

/**
 * What a stage the run entered on answers to gates is told: for each answer,
 * in turn, the gate, its stage, the answer, and what the human said with it,
 * or, for one a benchmark's trial took from its suite, the suite that gave it.
 * Each passed its gate, but the last, which took the run to this stage.
 */
export function answerPart(answers: readonly AnswerEvent[]): string {
  const lines = answers.map((answer, i) => {
    const what = i === answers.length - 1 ? "took the run to this stage" : "passed it";
    if (answer.by === "suite") {
      return `The gate ${answer.gate} of the stage ${answer.stage} was answered ${answer.answer}, ${answer.words}, which ${what}.`;
    }
    const said = answer.words === "" ? "They said nothing more." : `They said: ${answer.words}`;
    return `The human answered the gate ${answer.gate} of the stage ${answer.stage}: ${answer.answer}, which ${what}. ${said}`;
  });
  const whose = answers.some((answer) => answer.by === "suite") ? "The" : "The human's";
  return `## ${whose} ${answers.length === 1 ? "answer" : "answers"}\n\n${lines.join("\n")}`;
}

/** The ask, as the first message a session gets in a run gives it. */
export function askPart(ask: string): string {
  return `The ask:\n\n${ask}`;
}

/** Each hand-off as a list item: its stage, status and next, its summary, and its outputs when it gives any. */
function handoffList(handoffs: HandoffEvent[]): string {
  return handoffs
    .map((handoff) => {
      const next = handoff.next ? `, next ${handoff.next}` : "";
      const outputs = handoff.outputs ? `\n  Outputs: ${handoff.outputs}` : "";
      return `- The stage ${handoff.stage}, ${handoff.status}${next}: ${handoff.summary}${outputs}`;
    })
    .join("\n");
}

/**
 * A child run's message: the stage's part, the inputs the stage declares, the
 * human's answers when the run entered the stage on them, the ask, and each
 * hand-off the run has logged before it, with its stage, its outputs and its
 * summary.
 */
export function childMessage(
  run: string,
  stage: BlueprintStage,
  ask: string,
  handoffs: HandoffEvent[],
  answers: readonly AnswerEvent[] = [],
): string {
  const parts = [stagePart(run, stage)];
  const inputs = (stage.inputs ?? "").trim();
  if (inputs !== "") parts.push(`## The stage's inputs\n\nThe stage ${stage.name} declares its inputs as: ${inputs}`);
  if (answers.length > 0) parts.push(answerPart(answers));
  parts.push(askPart(ask));
  parts.push(
    handoffs.length === 0
      ? "## What the run's stages handed off\n\nNo stage of the run has handed off yet."
      : `## What the run's stages handed off\n\nThe stages before this one handed off, in order:\n\n${handoffList(handoffs)}`,
  );
  return parts.join("\n\n");
}

/**
 * What the foreman's session is told first when the run comes back to it: what
 * the stages other workers ran handed off since it last ran.
 */
export function catchUpPart(handoffs: HandoffEvent[]): string {
  return `# Handed off since this session last ran

While this session waited, other workers ran stages of the run as child runs,
and handed them off, in order:

${handoffList(handoffs)}`;
}

/** The worker's prompt, followed by the instructions. */
export function withHandoffInstructions(prompt: string, run: string, stages = false, commands: readonly string[] = []): string {
  const body = prompt.replace(/\n+$/, "");
  const instructions = handoffInstructions(run, stages, commands);
  return body === "" ? instructions : `${body}\n\n${instructions}`;
}
