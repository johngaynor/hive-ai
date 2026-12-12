import assert from "node:assert/strict";
import { test } from "node:test";
import { firesIn, parseCron } from "../src/cron.ts";

/**
 * Each row's last fire time up to `upTo`, after `after`, and how many fire
 * times the window holds. 2026-12-12 is a Saturday.
 */
const fires: { name: string; cron: string; after: string; upTo: string; last: string | null; count: number }[] = [
  { name: "a step", cron: "*/15 * * * *", after: "2026-12-12T09:00:00Z", upTo: "2026-12-12T09:44:59Z", last: "2026-12-12T09:30:00Z", count: 2 },
  { name: "a range with a step", cron: "10-50/20 * * * *", after: "2026-12-12T09:00:00Z", upTo: "2026-12-12T10:00:00Z", last: "2026-12-12T09:50:00Z", count: 3 },
  { name: "a value with a step, which runs to the field's end", cron: "5/20 9 * * *", after: "2026-12-12T00:00:00Z", upTo: "2026-12-13T00:00:00Z", last: "2026-12-12T09:45:00Z", count: 3 },
  { name: "a range", cron: "0 9-17 * * *", after: "2026-12-12T08:00:00Z", upTo: "2026-12-12T12:30:00Z", last: "2026-12-12T12:00:00Z", count: 4 },
  { name: "a list", cron: "0 3,15 * * *", after: "2026-12-11T00:00:00Z", upTo: "2026-12-12T14:00:00Z", last: "2026-12-12T03:00:00Z", count: 3 },
  { name: "month and day names, in any case", cron: "0 0 * Dec-DEC mon-fri", after: "2026-12-10T12:00:00Z", upTo: "2026-12-15T12:00:00Z", last: "2026-12-15T00:00:00Z", count: 3 },
  // The 13th or a Monday: the 13th is a Sunday, and the 14th a Monday.
  { name: "both day fields restricted, where either matches", cron: "0 0 13 * 1", after: "2026-12-12T12:00:00Z", upTo: "2026-12-15T12:00:00Z", last: "2026-12-14T00:00:00Z", count: 2 },
  // A step from * still restricts a day field, yet a day must then match both.
  { name: "a day field that starts with *, where both must match", cron: "0 0 */2 * 1", after: "2026-12-01T12:00:00Z", upTo: "2026-12-31T12:00:00Z", last: "2026-12-21T00:00:00Z", count: 2 },
  { name: "7 for Sunday", cron: "0 0 * * 7", after: "2026-12-12T12:00:00Z", upTo: "2026-12-14T12:00:00Z", last: "2026-12-13T00:00:00Z", count: 1 },
  { name: "@daily, over three days", cron: "@daily", after: "2026-12-09T00:00:00Z", upTo: "2026-12-12T08:00:00Z", last: "2026-12-12T00:00:00Z", count: 3 },
  { name: "@hourly, with spaces around it", cron: "  @hourly ", after: "2026-12-12T08:00:00Z", upTo: "2026-12-12T08:59:00Z", last: null, count: 0 },
  { name: "@yearly, over a long window", cron: "@yearly", after: "2020-06-01T00:00:00Z", upTo: "2026-12-12T00:00:00Z", last: "2026-01-01T00:00:00Z", count: 6 },
  { name: "every minute, over a long window", cron: "* * * * *", after: "2026-12-01T00:00:30Z", upTo: "2026-12-12T00:00:00Z", last: "2026-12-12T00:00:00Z", count: 11 * 24 * 60 },
  { name: "@every 90m, from its anchor", cron: "@every 90m", after: "2026-12-12T00:00:00Z", upTo: "2026-12-12T04:00:00Z", last: "2026-12-12T03:00:00Z", count: 2 },
  { name: "@every 1h30m, as 90m", cron: "@every 1h30m", after: "2026-12-12T00:00:00Z", upTo: "2026-12-12T04:30:00Z", last: "2026-12-12T04:30:00Z", count: 3 },
];

test("a schedule's last fire time, and how many fall in a window, for each form of cron", () => {
  for (const row of fires) {
    const parsed = parseCron(row.cron);
    assert.ok(parsed.ok, `${row.name}: ${parsed.ok ? "" : parsed.message}`);
    const got = firesIn(parsed.schedule, new Date(row.after), new Date(row.upTo));
    assert.deepEqual(
      { last: got.last?.toISOString() ?? null, count: got.count },
      { last: row.last === null ? null : new Date(row.last).toISOString(), count: row.count },
      row.name,
    );
  }
});

const unreadable: { cron: string; message: RegExp }[] = [
  { cron: "61 * * * *", message: /^minute 61 is outside 0-59$/ },
  { cron: "0 24 * * *", message: /^hour 24 is outside 0-23$/ },
  { cron: "0 0 0 * *", message: /^day of the month 0 is outside 1-31$/ },
  { cron: "0 0 * foo *", message: /^month "foo" is not a number or a name$/ },
  { cron: "0 0 * * 1-8", message: /^day of the week 8 is outside 0-7$/ },
  { cron: "*/0 * * * *", message: /step that is not a whole number of at least 1/ },
  { cron: "30-10 * * * *", message: /ends before it starts/ },
  { cron: "0 0 * *", message: /^has 4 fields, and a cron has five$/ },
  { cron: "@fortnightly", message: /is not a descriptor hive knows/ },
  { cron: "@every 30s", message: /^"30s" is not a duration: @every takes/ },
  { cron: "@every 0m", message: /^0m is less than 1m/ },
];

test("a cron hive can't read is refused, saying why", () => {
  for (const row of unreadable) {
    const parsed = parseCron(row.cron);
    assert.equal(parsed.ok, false, row.cron);
    if (!parsed.ok) assert.match(parsed.message, row.message, row.cron);
  }
});
