// A schedule's cron, as an OFS automation writes it: five fields in UTC, a
// descriptor such as @daily, or @every <duration>, and when it fires.
//
// The five fields are minute, hour, day of the month, month and day of the
// week. Each is `*`, or a list of values, ranges and steps, as `0,30`,
// `9-17`, `*/15`, `10-50/20` or `5/10`, which is `5-59/10`. Months and days
// of the week may be named by their first three letters, in any case, and a
// day of the week is 0 to 7, where both 0 and 7 are Sunday. When both day
// fields are restricted, a day matches when either one does, as Vixie cron
// has it; when either starts with `*`, a day must match both.
//
// @every is Go's syntax, not standard cron's: a duration of whole hours and
// minutes, as 1h, 90m or 1h30m, of at least 1m. It has no fixed times of its
// own, so it fires each duration after an anchor: the time its schedule was
// first seen, then each fire it made.

export type Schedule =
  | {
      kind: "cron";
      minutes: number[];
      hours: number[];
      days: Set<number>;
      months: Set<number>;
      weekdays: Set<number>;
      /** Whether either day field starts with `*`, so that a day must match both, rather than either. */
      bothDays: boolean;
    }
  | { kind: "every"; minutes: number };

export type ParsedCron = { ok: true; schedule: Schedule } | { ok: false; message: string };

const DESCRIPTORS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface Field {
  name: string;
  min: number;
  max: number;
  /** Names of its values, from `min`, or none. */
  names?: string[];
}

const FIELDS: Field[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of the month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTHS },
  // 7 is Sunday too, and is folded onto 0.
  { name: "day of the week", min: 0, max: 7, names: WEEKDAYS },
];

/** Reads a schedule's cron, or says why it can't. */
export function parseCron(text: string): ParsedCron {
  const cron = text.trim();
  if (cron.startsWith("@every")) return parseEvery(cron);
  const expanded = cron.startsWith("@") ? DESCRIPTORS[cron] : cron;
  if (expanded === undefined) {
    return { ok: false, message: `${cron} is not a descriptor hive knows; it knows ${Object.keys(DESCRIPTORS).join(", ")} and @every` };
  }
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) return { ok: false, message: `has ${parts.length} fields, and a cron has five` };
  const values: number[][] = [];
  for (const [i, part] of parts.entries()) {
    const read = parseField(part, FIELDS[i]!);
    if (typeof read === "string") return { ok: false, message: read };
    values.push(read);
  }
  const [minutes, hours, days, months, weekdays] = values as [number[], number[], number[], number[], number[]];
  return {
    ok: true,
    schedule: {
      kind: "cron",
      minutes,
      hours,
      days: new Set(days),
      months: new Set(months),
      weekdays: new Set(weekdays.map((day) => day % 7)),
      bothDays: parts[2]!.startsWith("*") || parts[4]!.startsWith("*"),
    },
  };
}

/** `@every <n>h<n>m`, in whole minutes, at least 1m. */
function parseEvery(cron: string): ParsedCron {
  const duration = cron.slice("@every".length).trim();
  const match = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(duration);
  const usage = "@every takes a duration of whole hours and minutes, as 1h, 90m or 1h30m, of at least 1m";
  if (duration === "" || match === null) return { ok: false, message: `${JSON.stringify(duration)} is not a duration: ${usage}` };
  const minutes = Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
  if (minutes < 1) return { ok: false, message: `${duration} is less than 1m: ${usage}` };
  return { ok: true, schedule: { kind: "every", minutes } };
}

/** A field's values, sorted and each once, or why it can't be read. */
function parseField(text: string, field: Field): number[] | string {
  const values = new Set<number>();
  for (const item of text.split(",")) {
    const [range, stepText, ...more] = item.split("/");
    if (more.length > 0 || range === undefined) return `${field.name} ${JSON.stringify(item)} has more than one /`;
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) return `${field.name} ${JSON.stringify(item)} has a step that is not a whole number of at least 1`;
      step = Number(stepText);
    }
    let low: number;
    let high: number;
    if (range === "*") {
      low = field.min;
      high = field.max;
    } else {
      const bounds = range.split("-");
      if (bounds.length > 2) return `${field.name} ${JSON.stringify(item)} is not a value, a range or *`;
      const from = valueOf(bounds[0]!, field);
      if (typeof from === "string") return from;
      low = from;
      if (bounds.length === 2) {
        const to = valueOf(bounds[1]!, field);
        if (typeof to === "string") return to;
        if (to < from) return `${field.name} ${JSON.stringify(item)} is a range that ends before it starts`;
        high = to;
      } else {
        // A value with a step runs to the field's end, as 5/10 does in a minute: 5-59/10.
        high = stepText === undefined ? from : field.max;
      }
    }
    for (let value = low; value <= high; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

function valueOf(text: string, field: Field): number | string {
  const named = field.names?.indexOf(text.toLowerCase()) ?? -1;
  if (named !== -1) return field.min + named;
  if (!/^\d+$/.test(text)) return `${field.name} ${JSON.stringify(text)} is not a number${field.names ? " or a name" : ""}`;
  const value = Number(text);
  if (value < field.min || value > field.max) return `${field.name} ${value} is outside ${field.min}-${field.max}`;
  return value;
}

/** The fire times of a schedule in a window, after `after` and up to `upTo`: the latest, and how many there are. */
export interface Fires {
  /** The latest fire time in the window, or `null` when it has none. */
  last: Date | null;
  count: number;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * The fire times of the schedule after `after`, and up to `upTo`, both
 * included only as `upTo` is. For @every, `after` is its anchor: it fires
 * each duration after it.
 */
export function firesIn(schedule: Schedule, after: Date, upTo: Date): Fires {
  const from = after.getTime();
  const to = upTo.getTime();
  if (to <= from) return { last: null, count: 0 };
  if (schedule.kind === "every") {
    const step = schedule.minutes * MINUTE;
    const count = Math.floor((to - from) / step);
    return { last: count === 0 ? null : new Date(from + count * step), count };
  }
  const perDay = schedule.hours.length * schedule.minutes.length;
  const lastOfDay = schedule.hours.at(-1)! * 60 * MINUTE + schedule.minutes.at(-1)! * MINUTE;
  let last: number | null = null;
  let count = 0;
  for (let day = Math.floor(from / DAY) * DAY; day <= to; day += DAY) {
    if (!dayMatches(schedule, new Date(day))) continue;
    // A day wholly in the window counts whole, so that a long window costs a step a day.
    if (day > from && day + lastOfDay <= to) {
      count += perDay;
      last = day + lastOfDay;
      continue;
    }
    for (const hour of schedule.hours) {
      for (const minute of schedule.minutes) {
        const time = day + hour * 60 * MINUTE + minute * MINUTE;
        if (time > from && time <= to) {
          count++;
          last = time;
        }
      }
    }
  }
  return { last: last === null ? null : new Date(last), count };
}

function dayMatches(schedule: Extract<Schedule, { kind: "cron" }>, day: Date): boolean {
  if (!schedule.months.has(day.getUTCMonth() + 1)) return false;
  const ofMonth = schedule.days.has(day.getUTCDate());
  const ofWeek = schedule.weekdays.has(day.getUTCDay());
  return schedule.bothDays ? ofMonth && ofWeek : ofMonth || ofWeek;
}
