// What hive adds to a worker's prompt so that its session can say how its work
// ended: the hand-off block's lines, and the exact command that records it.
// In a stage of a blueprint, it names the stage, where the run can go from it,
// and the outputs it declares, with the block's lines for them.

import { declaresOutputs, stageTargets } from "../handoff.ts";
import type { BlueprintStage } from "../model.ts";

/** The command, as the session's Bash tool may run it and no other. */
export const HANDOFF_TOOL = "Bash(hive handoff:*)";

/** The instructions for a session of the run `run`, in `stage` when it runs one. */
export function handoffInstructions(run: string, stage: BlueprintStage | null = null): string {
  return stage === null ? foremanInstructions(run) : stageInstructions(run, stage);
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

Give these two lines, each once, and no others. ${CLOSING}`;
}

function stageInstructions(run: string, stage: BlueprintStage): string {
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

Give these lines, each once, and no others. ${CLOSING}`;
}

const CLOSING = `hive handoff checks the block
and says why when it refuses one: fix what it names and run it again. Once it
has recorded a hand-off, hive stops this session. It is the one command you
can run, and you can't run it again once it has been recorded.
`;

/** The worker's prompt, followed by the instructions. */
export function withHandoffInstructions(prompt: string, run: string, stage: BlueprintStage | null = null): string {
  const body = prompt.replace(/\n+$/, "");
  const instructions = handoffInstructions(run, stage);
  return body === "" ? instructions : `${body}\n\n${instructions}`;
}
