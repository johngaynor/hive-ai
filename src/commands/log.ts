// hive log <run>: prints a run's events, one line each, in the order they
// were logged.

import type { RunEvent } from "../store/log.ts";
import { UnknownRunError, readEvents } from "../store/log.ts";
import { describeEnd } from "../run.ts";
import type { Output } from "./validate.ts";

/** Prints the run's events and returns 0, or names a run it can't find and returns 1. */
export function runLog(id: string, home: string, output: Output): number {
  let events: RunEvent[];
  try {
    events = readEvents(home, id);
  } catch (error) {
    if (!(error instanceof UnknownRunError)) throw error;
    output.err(`hive: ${error.message}`);
    return 1;
  }
  for (const event of events) output.out(formatEvent(event));
  return 0;
}

/** `<time>  <kind>  <what happened>`. */
export function formatEvent(event: RunEvent): string {
  switch (event.kind) {
    case "start": {
      const repos = event.repositories.map((repo) => `${repo.owner}/${repo.name}@${repo.commit.slice(0, 7)}`);
      return `${event.at}  start  foreman ${event.factory.foreman} on ${JSON.stringify(event.ask)}, in ${repos.join(" ") || "no repository"}`;
    }
    case "end":
      return `${event.at}  end    ${event.outcome}: ${describeEnd(event.reason, event.exitCode, event.signal)}`;
  }
}
