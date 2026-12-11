// What hive adds to a worker's prompt so that its session can say how its work
// ended: the hand-off block's lines, and the exact command that records it.
// In a stage of a blueprint, it names the stage, where the run can go from it,
// and the outputs it declares, with the block's lines for them. When the
// worker lists commands under x-hive, it names them too, as the session may
// run them.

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

/** The instructions for a session of the run `run`, in `stage` when it runs one, that may run `commands` too. */
export function handoffInstructions(run: string, stage: BlueprintStage | null = null, commands: readonly string[] = []): string {
  return stage === null ? foremanInstructions(run, commands) : stageInstructions(run, stage, commands);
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

Give these two lines, each once, and no others. ${closing(commands)}`;
}

function stageInstructions(run: string, stage: BlueprintStage, commands: readonly string[]): string {
  const targets = stageTargets(stage);
  const edges = stage.to.map((edge) => (edge.when === null ? `  - ${edge.stage}` : `  - ${edge.stage}: when ${edge.when}`));
  const outputs =
    declaresOutputs(stage)
      ? `- outputs: what the stage returns, on one line, which a hand-off must give.\n  The stage declares them as: ${stage.outputs!.trim()}`
      : "- outputs: what the stage returns, on one line. The stage declares none, so\n  it may be left empty.";
  return `## Hand off

This session runs the stage ${stage.name} of this factory's blueprint. When its
work is done, or you can't go on with it, record how it ended with this
command, the block on its stdin, as the last thing you do:

hive handoff ${run} <<'EOF'
stage: ${stage.name}
status: done
next: ${targets.length === 1 ? targets[0] : "<the stage the run goes to next>"}
outputs: <what the stage returns, on one line>
summary: <one to three sentences, on one line, on what you did>
EOF

- stage: ${stage.name}, the stage this session runs.
- status: done when the stage's work is done, or failed when it can't be done.
- next: the stage the run goes to next, which a hand-off of done must give,
  one of:
${edges.join("\n")}
${outputs}
- summary: what you did, and for failed, why it can't be done.

Give these lines, each once, and no others. ${closing(commands)}`;
}

const CHECKS = `hive handoff checks the block
and says why when it refuses one: fix what it names and run it again. Once it
has recorded a hand-off, hive stops this session.`;

/** How the instructions end: with no list, as they did before a tree could give one. */
function closing(commands: readonly string[]): string {
  if (commands.length === 0) {
    return `${CHECKS} It is the one command you
can run, and you can't run it again once it has been recorded.
`;
  }
  return `${CHECKS} You can't run it again once it has
been recorded.

Beside hive handoff, you may run these commands, each alone or with arguments
after it:

${commands.map((command) => `- ${command}`).join("\n")}

Run each one as it is written here, not as another command that does the
same, such as the program it runs: a command that is not on this list may be
refused.
`;
}

/** The worker's prompt, followed by the instructions. */
export function withHandoffInstructions(
  prompt: string,
  run: string,
  stage: BlueprintStage | null = null,
  commands: readonly string[] = [],
): string {
  const body = prompt.replace(/\n+$/, "");
  const instructions = handoffInstructions(run, stage, commands);
  return body === "" ? instructions : `${body}\n\n${instructions}`;
}
