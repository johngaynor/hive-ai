import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { runCli, tempHome } from "./helpers.ts";
import { appendEvent, foldRun, makeRun, readEvents } from "../src/store/log.ts";
import type { RunEvent } from "../src/store/log.ts";
import type { ResolvedFactory } from "../src/model.ts";

const GOOD = "status: done\nsummary: Added the footer.\n";

/** A run in a new home, with its start logged and the events a row adds after it. */
function makeLoggedRun(t: TestContext, after: RunEvent[]): { home: string; id: string } {
  const home = tempHome(t);
  const run = makeRun(home);
  appendEvent(run.dir, {
    kind: "start",
    at: "2026-12-11T10:00:00.000Z",
    tree: "/tree",
    ask: "Add a footer",
    factory: { foreman: "foreman" } as ResolvedFactory,
    repositories: [],
  });
  for (const event of after) appendEvent(run.dir, event);
  return { home, id: run.id };
}

const ENDED: RunEvent = {
  kind: "end",
  at: "2026-12-11T10:05:00.000Z",
  outcome: "failed",
  reason: "the session exited without a hand-off",
  exitCode: 1,
  signal: null,
};

const HANDED_OFF: RunEvent = { kind: "handoff", at: "2026-12-11T10:04:00.000Z", status: "done", summary: "Did it." };

const refusals: { name: string; block?: string; after?: RunEvent[]; unknownRun?: boolean; reason: RegExp }[] = [
  { name: "an unknown line", block: `${GOOD}next: review\n`, reason: /line 3: next is not a line a hand-off has/ },
  { name: "a duplicate line", block: `${GOOD}status: failed\n`, reason: /line 3: status is given twice/ },
  { name: "a line that is not key: value", block: `${GOOD}Added it\n`, reason: /line 3: not a key: value line/ },
  { name: "no summary", block: "status: done\n", reason: /no summary/ },
  { name: "an empty summary", block: "status: done\nsummary:\n", reason: /no summary/ },
  { name: "no status", block: "summary: Added the footer.\n", reason: /no status/ },
  { name: "a bad status", block: "status: finished\nsummary: Added the footer.\n", reason: /status is finished, and must be done or failed/ },
  { name: "an unknown run", unknownRun: true, reason: /no run 20990101T000000Z-abcd/ },
  { name: "an ended run", after: [ENDED], reason: /run \S+ has ended, as failed/ },
  { name: "a run that has handed off already", after: [HANDED_OFF], reason: /run \S+ has handed off already/ },
];

for (const row of refusals) {
  test(`hive handoff refuses ${row.name}, and records no hand-off`, (t) => {
    const { home, id: made } = makeLoggedRun(t, row.after ?? []);
    const id = row.unknownRun === true ? "20990101T000000Z-abcd" : made;
    const before = readEvents(home, made);

    const run = runCli(["handoff", id], { env: { HIVE_HOME: home }, input: row.block ?? GOOD });
    assert.equal(run.code, 1, run.stderr);
    assert.match(run.stderr, row.reason);
    assert.match(run.stderr, /the hand-off was not recorded/);

    const events = readEvents(home, made);
    // What was logged before stays as it was, and the run's state gains no hand-off.
    assert.deepEqual(events.slice(0, before.length), before);
    assert.deepEqual(foldRun(made, events)!.handoff, foldRun(made, before)!.handoff);
    if (row.unknownRun === true) {
      assert.equal(events.length, before.length);
    } else {
      // The refusal is logged, with its reason.
      assert.equal(events.length, before.length + 1);
      const refused = events.at(-1)!;
      assert.equal(refused.kind, "refused");
      assert.ok(refused.kind === "refused" && refused.reasons.some((reason) => row.reason.test(reason)));
    }
  });
}

test("hive handoff records a good block as the run's hand-off", (t) => {
  const { home, id } = makeLoggedRun(t, []);
  const run = runCli(["handoff", id], { env: { HIVE_HOME: home }, input: GOOD });
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /recorded the hand-off of run \S+: done: Added the footer\./);
  const state = foldRun(id, readEvents(home, id))!;
  assert.equal(state.status, "running");
  assert.deepEqual({ status: state.handoff!.status, summary: state.handoff!.summary }, { status: "done", summary: "Added the footer." });
});
