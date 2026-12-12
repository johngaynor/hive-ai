// hive log <run>: prints a run's events, one line each, in the order they
// were logged, with what hive watch saw on the forge, the updates it asked
// of it, and the answers it recorded marked as its own, and for a run an
// automation's schedule started, the automation and the schedule.

import type { RunEvent } from "../store/log.ts";
import { UnknownRunError, readEvents } from "../store/log.ts";
import { listed } from "../handoff.ts";
import { describeEnd } from "../run.ts";
import { scheduleLabel } from "../triggers/support.ts";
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

/** `<time>  <kind>  <what happened>`, with the kinds padded to one width. */
export function formatEvent(event: RunEvent): string {
  const line = (what: string) => `${event.at}  ${event.kind.padEnd(7)}  ${what}`;
  switch (event.kind) {
    case "start": {
      const repos = event.repositories.map((repo) => {
        const commit = repo.commit.slice(0, 7);
        // A start an earlier hive logged names no branch, nor where its commit came from.
        if (repo.branch === undefined && repo.from === undefined) return `${repo.owner}/${repo.name}@${commit}`;
        // A benchmark's trial makes no branch.
        if (repo.branch === undefined) {
          if (repo.from === "pin") return `${repo.owner}/${repo.name} detached at its pinned commit ${commit}`;
          return `${repo.owner}/${repo.name} detached from ${repo.from === "origin" ? `origin/${repo.base}` : "HEAD"}@${commit}`;
        }
        const from = repo.from === "origin" ? `origin/${repo.base}` : "HEAD";
        return `${repo.owner}/${repo.name} on ${repo.branch} from ${from}@${commit}`;
      });
      const started = `foreman ${event.factory.foreman} on ${JSON.stringify(event.ask)}, in ${repos.join(" ") || "no repository"}`;
      if (event.trigger === undefined) return line(started);
      const { automation, schedule, cron, due, fires } = event.trigger;
      const late = fires > 1 ? `, late, for ${fires} fire times` : "";
      return line(`${started}, started by the automation ${automation} on ${scheduleLabel(schedule, cron)}, for its fire time ${due}${late}`);
    }
    case "stage":
      return line(event.stage);
    case "session":
      return line(`${event.worker} ${event.mode} ${event.session}`);
    case "handoff": {
      if (event.stage === undefined) return line(`${event.status}: ${event.summary}`);
      const next = event.next ? `, next ${event.next}` : "";
      const gates = event.gates === undefined ? "" : `, gates ${event.gates.length === 0 ? "none" : event.gates.join(", ")}`;
      const outputs = event.outputs ? ` Outputs: ${event.outputs}` : "";
      return line(`${event.status} at ${event.stage}${next}${gates}: ${event.summary}${outputs}`);
    }
    case "refused":
      return line(event.reasons.join("; "));
    case "stopped":
      return line(`on ${event.signal}${event.stage === null ? "" : ` at ${event.stage}`}, for hive resume to pick up`);
    case "resumed":
      return line(`by hive resume, pid ${event.pid}`);
    case "gate":
      return line(`${event.gate} at ${event.stage}: ${event.prompt} Answers: ${listed(event.answers, "or")}`);
    case "answer": {
      const by = event.by === "watch" ? " by hive watch" : "";
      return line(`${event.answer} to ${event.gate} at ${event.stage}${by}${event.words === "" ? "" : `: ${event.words}`}`);
    }
    case "pulls":
      return line(`at ${event.stage}: ${event.pulls.map((pull) => `${pull.owner}/${pull.name}#${pull.number} ${pull.url}`).join(", ")}`);
    case "seen":
      return line(
        `at ${event.stage}: ${event.pulls.map((pull) => `${pull.url} ${pull.state}, head ${pull.head.slice(0, 7)}, checks ${pull.checks}${pull.behind ? ", behind" : ""}`).join("; ")}`,
      );
    case "updated": {
      const at = `at ${event.stage}: ${event.url} at head ${event.head.slice(0, 7)}`;
      return line(event.refused === undefined ? `${at}, asked GitHub to bring it up to date` : `${at}, refused by GitHub: ${event.refused}`);
    }
    case "end":
      return line(`${event.outcome}: ${describeEnd(event.reason, event.exitCode, event.signal)}`);
  }
}
