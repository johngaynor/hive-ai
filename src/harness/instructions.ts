// What hive adds to a worker's prompt so that its session can say how its work
// ended: the hand-off block's lines, and the exact command that records it.

/** The command, as the session's Bash tool may run it and no other. */
export const HANDOFF_TOOL = "Bash(hive handoff:*)";

/** The instructions for a session of the run `run`. */
export function handoffInstructions(run: string): string {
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

/** The worker's prompt, followed by the instructions. */
export function withHandoffInstructions(prompt: string, run: string): string {
  const body = prompt.replace(/\n+$/, "");
  return body === "" ? handoffInstructions(run) : `${body}\n\n${handoffInstructions(run)}`;
}
