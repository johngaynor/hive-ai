// What hive adds to a worker's prompt so that its session can say how its work
// ended: the hand-off block's lines, and the exact command that records it.
// In a blueprint, the foreman's session runs its stages one after another, so
// its system prompt, which stays the same from stage to stage, holds the
// general rules, and each stage's message names the stage, its prompt, where
// the run can go from it and the outputs it declares, with the block to give.
// A stage another worker runs is a child run, a fresh session of that worker,
// given the same general rules, and a message with the stage's part, its
// inputs, the ask and what the run's stages have handed off. When the run
// comes back to the foreman, its session is told first what those children
// handed off.

import { declaresOutputs, stageTargets } from "../handoff.ts";
import type { BlueprintStage } from "../model.ts";
import type { HandoffEvent } from "../store/log.ts";

/** The command, as the session's Bash tool may run it and no other. */
export const HANDOFF_TOOL = "Bash(hive handoff:*)";

/** The instructions for the system prompt of a session of the run `run`, which runs stages of a blueprint when `stages` is set. */
export function handoffInstructions(run: string, stages = false): string {
  return stages ? stagesInstructions(run) : foremanInstructions(run);
}

function foremanInstructions(run: string): string {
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
has recorded a hand-off, hive stops this session. It is the one command you
can run, and you can't run it again once it has been recorded.
`;
}

function stagesInstructions(run: string): string {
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
that stage's message when this session runs it. It is the one command you
can run, and you can't run it again in a stage once it has been recorded.
`;
}

/**
 * A stage's part of its message: the stage's name, its prompt, and how to hand
 * it off, with its `to` edges and their `when`, and the outputs it declares.
 */
export function stagePart(run: string, stage: BlueprintStage): string {
  const targets = stageTargets(stage);
  const edges = stage.to.map((edge) => (edge.when === null ? `  - ${edge.stage}` : `  - ${edge.stage}: when ${edge.when}`));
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
summary: <one to three sentences, on one line, on what you did>
EOF

- stage: ${stage.name}, the stage the run is at.
- status: done when the stage's work is done, or failed when it can't be done.
- next: the stage the run goes to next, which a hand-off of done must give,
  one of:
${edges.join("\n")}
${outputs}
- summary: what you did, and for failed, why it can't be done.

Give these lines, each once, and no others.`;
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
 * ask, and each hand-off the run has logged before it, with its stage, its
 * outputs and its summary.
 */
export function childMessage(run: string, stage: BlueprintStage, ask: string, handoffs: HandoffEvent[]): string {
  const parts = [stagePart(run, stage)];
  const inputs = (stage.inputs ?? "").trim();
  if (inputs !== "") parts.push(`## The stage's inputs\n\nThe stage ${stage.name} declares its inputs as: ${inputs}`);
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
export function withHandoffInstructions(prompt: string, run: string, stages = false): string {
  const body = prompt.replace(/\n+$/, "");
  const instructions = handoffInstructions(run, stages);
  return body === "" ? instructions : `${body}\n\n${instructions}`;
}
