// What hive adds to a worker's prompt so that its session can say how its work
// ended: the hand-off block's lines, and the exact command that records it.
// In a blueprint, the foreman's session runs its stages one after another, so
// its system prompt, which stays the same from stage to stage, holds the
// general rules, and each stage's message names the stage, its prompt, where
// the run can go from it and the outputs it declares, with the block to give.
// When the worker lists commands under x-hive, the system prompt names them
// too, as the session may run them.

import { declaresOutputs, stageTargets } from "../handoff.ts";
import type { BlueprintStage } from "../model.ts";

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
comes back to this session with the message of the stage the run goes to
next. ${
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

/** The worker's prompt, followed by the instructions. */
export function withHandoffInstructions(prompt: string, run: string, stages = false, commands: readonly string[] = []): string {
  const body = prompt.replace(/\n+$/, "");
  const instructions = handoffInstructions(run, stages, commands);
  return body === "" ? instructions : `${body}\n\n${instructions}`;
}
