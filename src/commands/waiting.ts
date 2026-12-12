// hive waiting: lists each run in HIVE_HOME/runs/ that waits at a gate for a
// human's answer, or for the checks of a delivery stage's pull requests,
// oldest first, by when its gate or its pull requests were logged. For a gate:
// its stage and gate, what the gate asks, what the stage returned, the answers
// the gate takes, and how to answer it. For a delivery stage's gate, which
// hive watch opens once the checks pass, each pull request in place of what
// the stage returned, and that merged and closed are answered by merging or
// closing them on GitHub, where hive watch sees it. For the checks: its stage
// and each pull request. It reads the run store alone and changes
// nothing. A run whose log can't be read is named on stderr and skipped, so
// that one bad log does not hide the others.

import { DELIVERY_ANSWERS } from "../blueprint.ts";
import { waitingGate } from "../gates.ts";
import { listed } from "../handoff.ts";
import { UnknownRunError, foldRun, listRuns, readEvents } from "../store/log.ts";
import type { GateEvent, PullsEvent, RunState } from "../store/log.ts";
import type { Output } from "./validate.ts";

/** A run that waits, with the event that stopped it: its gate, or its delivery stage's pull requests. */
interface Waiting {
  state: RunState;
  stoppedBy: GateEvent | PullsEvent;
}

/** Lists the runs that wait, and returns 0, or 1 when a run's log could not be read. */
export function runWaiting(home: string, output: Output): number {
  const waiting: Waiting[] = [];
  let unreadable = false;
  for (const id of listRuns(home)) {
    let state: RunState | null;
    let gate: GateEvent | undefined;
    let pulls: PullsEvent | undefined;
    try {
      const events = readEvents(home, id);
      state = foldRun(id, events);
      gate = events.findLast((event): event is GateEvent => event.kind === "gate");
      pulls = events.findLast((event): event is PullsEvent => event.kind === "pulls");
    } catch (error) {
      // A run's folder is made before its start is logged: one with no log yet waits at nothing.
      if (error instanceof UnknownRunError) continue;
      output.err(`hive: run ${id} was skipped, since its log can't be read: ${(error as Error).message}`);
      unreadable = true;
      continue;
    }
    // The current entry's gate is the last one logged, since a run waits only at its current entry's gate.
    if (state?.waiting != null && gate !== undefined) waiting.push({ state, stoppedBy: gate });
    // Likewise its pull requests: the last ones logged are the current entry's.
    else if (state?.checking != null && pulls !== undefined) waiting.push({ state, stoppedBy: pulls });
  }

  if (waiting.length === 0) {
    output.out("No run waits at a gate.");
    return unreadable ? 1 : 0;
  }
  waiting.sort((a, b) => a.stoppedBy.at.localeCompare(b.stoppedBy.at) || a.state.id.localeCompare(b.state.id));
  waiting.forEach((run, i) => {
    if (i > 0) output.out("");
    for (const line of describe(run)) output.out(line);
  });
  return unreadable ? 1 : 0;
}

/** The lines that say what a run waits on, and how to answer it. */
function describe({ state, stoppedBy }: Waiting): string[] {
  const { id } = state;
  if (stoppedBy.kind === "pulls") {
    return [
      `${id}  waits at the stage ${stoppedBy.stage} for the checks of its pull requests, since ${stoppedBy.at}`,
      ...pullLines(stoppedBy.pulls),
    ];
  }
  const gate = stoppedBy;
  const { stage, gate: name } = state.waiting!;
  // The gate as the model the run's start logged has it, or as its gate event logged it.
  const model = waitingGate(state)?.gate;
  const prompt = model?.prompt ?? gate.prompt;
  const answers = model?.answers ?? gate.answers;
  const head = [`${id}  waits at the gate ${name} of the stage ${stage}, since ${gate.at}`, `  asks:      ${prompt}`];
  // A delivery stage's gate, which hive watch opened: merged and closed are what a human does on GitHub.
  if (state.checking !== null) {
    const others = answers.filter((answer) => !DELIVERY_ANSWERS.includes(answer));
    return [
      ...head,
      ...pullLines(state.checking.pulls),
      `  answers:   ${listed(answers, "or")}`,
      `  on GitHub: merge or close the pull requests, which hive watch sees`,
      ...(others.length > 0 ? [`  answer it: hive answer ${id} ${name} <answer> [<words>], where <answer> is ${listed(others, "or")}`] : []),
    ];
  }
  const returned = state.handoff?.outputs ?? "";
  return [
    ...head,
    `  returned:  ${returned === "" ? "no outputs" : returned}`,
    `  answers:   ${listed(answers, "or")}`,
    `  answer it: hive answer ${id} ${name} <answer> [<words>]`,
  ];
}

/** A line for each pull request. */
function pullLines(pulls: PullsEvent["pulls"]): string[] {
  return pulls.map((pull) => `  pull:      ${pull.owner}/${pull.name}#${pull.number} ${pull.url}`);
}
