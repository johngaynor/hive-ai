// hive waiting: lists each run in HIVE_HOME/runs/ that waits at a gate for a
// human's answer, oldest first, by when its gate was logged: its stage and
// gate, what the gate asks, what the stage returned, the answers the gate
// takes, and how to answer it. It reads the run store alone and changes
// nothing. A run whose log can't be read is named on stderr and skipped, so
// that one bad log does not hide the others.

import { waitingGate } from "../gates.ts";
import { listed } from "../handoff.ts";
import { UnknownRunError, foldRun, listRuns, readEvents } from "../store/log.ts";
import type { GateEvent, RunState } from "../store/log.ts";
import type { Output } from "./validate.ts";

/** A run that waits, with the gate event that stopped it. */
interface Waiting {
  state: RunState;
  gate: GateEvent;
}

/** Lists the runs that wait, and returns 0, or 1 when a run's log could not be read. */
export function runWaiting(home: string, output: Output): number {
  const waiting: Waiting[] = [];
  let unreadable = false;
  for (const id of listRuns(home)) {
    let state: RunState | null;
    let gate: GateEvent | undefined;
    try {
      const events = readEvents(home, id);
      state = foldRun(id, events);
      gate = events.findLast((event): event is GateEvent => event.kind === "gate");
    } catch (error) {
      // A run's folder is made before its start is logged: one with no log yet waits at nothing.
      if (error instanceof UnknownRunError) continue;
      output.err(`hive: run ${id} was skipped, since its log can't be read: ${(error as Error).message}`);
      unreadable = true;
      continue;
    }
    // The current entry's gate is the last one logged, since a run waits only at its current entry's gate.
    if (state?.waiting != null && gate !== undefined) waiting.push({ state, gate });
  }

  if (waiting.length === 0) {
    output.out("No run waits at a gate.");
    return unreadable ? 1 : 0;
  }
  waiting.sort((a, b) => a.gate.at.localeCompare(b.gate.at) || a.state.id.localeCompare(b.state.id));
  waiting.forEach((run, i) => {
    if (i > 0) output.out("");
    for (const line of describe(run)) output.out(line);
  });
  return unreadable ? 1 : 0;
}

/** The lines that say what a run waits on, and how to answer it. */
function describe({ state, gate }: Waiting): string[] {
  const { id } = state;
  const { stage, gate: name } = state.waiting!;
  // The gate as the model the run's start logged has it, or as its gate event logged it.
  const model = waitingGate(state)?.gate;
  const prompt = model?.prompt ?? gate.prompt;
  const answers = model?.answers ?? gate.answers;
  const returned = state.handoff?.outputs ?? "";
  return [
    `${id}  waits at the gate ${name} of the stage ${stage}, since ${gate.at}`,
    `  asks:      ${prompt}`,
    `  returned:  ${returned === "" ? "no outputs" : returned}`,
    `  answers:   ${listed(answers, "or")}`,
    `  answer it: hive answer ${id} ${name} <answer> [<words>]`,
  ];
}
