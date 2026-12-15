// Time ranges as calendar dates in a time zone (the project's, or a connector's for its own days). A range is
// [start, end): `end` is the day after the last day. Converting dates to UTC
// instants happens in SQL (`date::timestamp at time zone tz`), so daylight
// saving and half-hour zones such as India's are always exact.

export const PRESETS = [
  "today",
  "yesterday",
  "last_7_days",
  "last_30_days",
  "last_90_days",
  "this_week",
  "last_week",
  "this_month",
  "last_month",
  "this_year",
  "last_year",
  "all_time",
] as const;
export type Preset = (typeof PRESETS)[number];

export type Compare = "none" | "previous" | "year";
export type Step = "hour" | "day" | "week" | "month";

export interface DateRange {
  /** First day, `YYYY-MM-DD`, in the project's time zone. */
  start: string;
  /** Day after the last day. */
  end: string;
}

const DAY_MS = 86_400_000;
const toMs = (date: string) => Date.parse(`${date}T00:00:00Z`);
const toDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const addDays = (date: string, days: number) => toDate(toMs(date) + days * DAY_MS);
export const daysBetween = (range: DateRange) =>
  Math.round((toMs(range.end) - toMs(range.start)) / DAY_MS);

/** Adds months, keeping the day of the month but never running past the month's end. */
export function addMonths(date: string, months: number) {
  const [y = 0, m = 1, d = 1] = date.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

const startOfMonth = (date: string) => `${date.slice(0, 7)}-01`;
const startOfYear = (date: string) => `${date.slice(0, 4)}-01-01`;

/** The day a project's weeks start on, as JavaScript counts days: 0 Sunday, 1 Monday, 6 Saturday. */
export const WEEK_STARTS = [1, 0, 6] as const;
export type WeekStart = (typeof WEEK_STARTS)[number];
export const DEFAULT_WEEK_START: WeekStart = 1;
export const WEEK_START_NAMES: Record<WeekStart, string> = {
  1: "Monday",
  0: "Sunday",
  6: "Saturday",
};
export const isWeekStart = (v: unknown): v is WeekStart =>
  (WEEK_STARTS as readonly unknown[]).includes(v);

/** The first day of the week holding `date` (weeks start on `weekStart`, Monday by default). */
export const startOfWeek = (date: string, weekStart: WeekStart = DEFAULT_WEEK_START) =>
  addDays(date, -((new Date(toMs(date)).getUTCDay() - weekStart + 7) % 7));

/**
 * Days to add before SQL's `date_trunc('week', …)` (which starts weeks on
 * Monday) and take away after it, so weeks start on `weekStart`.
 */
export const weekShiftDays = (weekStart: WeekStart = DEFAULT_WEEK_START) => (8 - weekStart) % 7;

/** One date format per time zone: making one costs far more than using it (hot in charts). */
const dayFormats = new Map<string, Intl.DateTimeFormat>();

/** Today's date in a time zone. */
export function today(timeZone: string, now = new Date()) {
  let f = dayFormats.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormats.set(timeZone, f);
  }
  return f.format(now);
}

/**
 * The dates a preset covers on a given day. `all_time` needs the first day
 * with data, which the caller looks up. "this week" and "last week" start on
 * the project's `weekStart` (Monday by default).
 */
export function presetRange(
  preset: Preset,
  day: string,
  firstDay?: string,
  weekStart: WeekStart = DEFAULT_WEEK_START,
): DateRange {
  const tomorrow = addDays(day, 1);
  const last = (n: number) => ({ start: addDays(tomorrow, -n), end: tomorrow });
  switch (preset) {
    case "today":
      return { start: day, end: tomorrow };
    case "yesterday":
      return { start: addDays(day, -1), end: day };
    case "last_7_days":
      return last(7);
    case "last_30_days":
      return last(30);
    case "last_90_days":
      return last(90);
    case "this_week":
      return { start: startOfWeek(day, weekStart), end: tomorrow };
    case "last_week":
      return { start: addDays(startOfWeek(day, weekStart), -7), end: startOfWeek(day, weekStart) };
    case "this_month":
      return { start: startOfMonth(day), end: tomorrow };
    case "last_month":
      return { start: addMonths(startOfMonth(day), -1), end: startOfMonth(day) };
    case "this_year":
      return { start: startOfYear(day), end: tomorrow };
    case "last_year":
      return { start: `${Number(day.slice(0, 4)) - 1}-01-01`, end: startOfYear(day) };
    case "all_time":
      return { start: firstDay && firstDay < day ? firstDay : day, end: tomorrow };
  }
}

/**
 * The period to compare with. "previous" is the same number of days right
 * before, except for calendar months and years: last month compares with the
 * whole month before, and "this month so far" on the 21st compares with the
 * 1st to the 21st of last month. "year" is the same dates a year earlier
 * (29 February becomes 28 February; whole months stay whole months).
 */
export function compareRange(
  range: DateRange,
  compare: Compare,
  preset?: Preset,
): DateRange | null {
  // All time has no days before it.
  if (compare === "none" || preset === "all_time") return null;
  if (compare === "year") {
    // Whole months stay whole months (February 2029 compares with all of
    // February 2028). Other ranges move their last day back a year, so a
    // range ending 28 February 2029 doesn't take in 29 February 2028, and
    // 29 February 2028 compares with 28 February 2027 (one day, not none).
    const months = range.start.endsWith("-01") && range.end.endsWith("-01");
    const end = months
      ? addMonths(range.end, -12)
      : addDays(addMonths(addDays(range.end, -1), -12), 1);
    const before = { start: addMonths(range.start, -12), end };
    // Longer ranges would overlap their own year-earlier copy.
    if (before.end > range.start)
      throw new Error("Comparing with a year earlier needs a range of one year or less");
    return before;
  }
  const { start } = range;
  const months = preset === "last_month" ? 1 : preset === "last_year" ? 12 : 0;
  if (months) return { start: addMonths(start, -months), end: start };
  const sameDays = preset === "this_month" ? 1 : preset === "this_year" ? 12 : 0;
  if (sameDays) {
    const begin = addMonths(start, -sameDays);
    return { start: begin, end: minDate(addDays(begin, daysBetween(range)), start) };
  }
  return { start: addDays(start, -daysBetween(range)), end: start };
}

const minDate = (a: string, b: string) => (a < b ? a : b);

/** Chart steps: hours up to 2 days, days up to 90 days, weeks up to a year, months beyond. */
export function autoStep(range: DateRange): Step {
  const days = daysBetween(range);
  if (days <= 2) return "hour";
  if (days <= 90) return "day";
  if (days <= 366) return "week";
  return "month";
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Checks a custom range. `to` is the last day, as people say it. */
export function customRange(from: string, to: string): DateRange {
  if (!DATE.test(from) || !DATE.test(to) || Number.isNaN(toMs(from)) || Number.isNaN(toMs(to)))
    throw new Error("Dates must look like 2026-11-21");
  if (to < from) throw new Error("The end date is before the start date");
  return { start: from, end: addDays(to, 1) };
}

/** Presets that count back from a day: they end at the newest day with data. */
const ROLLING = new Set<Preset>(["last_7_days", "last_30_days", "last_90_days", "all_time"]);

export interface DelayedRange {
  range: DateRange;
  prev: DateRange | null;
  /** A calendar preset's days were cut at the newest day. */
  cut: boolean;
}

/**
 * Ranges for a connector whose newest day is days behind today (Bing; Search
 * Console has the same delay). Rolling presets (last 7, 30 or 90 days, all
 * time) end at the newest day with data, so "last 30 days" is 30 days of data.
 * Calendar presets (today, this week, this month, last month, …) keep their
 * own days, cut at the newest day; a period that starts after the newest day
 * stays as it is (the caller says it has no data). The compared period of a
 * cut month or year is the same days of the month or year before (as "this
 * month so far"). Custom days stay as picked. Without a newest day (no data
 * yet), presets count from `today`.
 */
export function delayedRange(
  input: Preset | { from: string; to: string },
  compare: Compare,
  newestDay: string | null,
  today: string,
  firstDay?: string,
  weekStart: WeekStart = DEFAULT_WEEK_START,
): DelayedRange {
  if (typeof input !== "string") {
    const range = customRange(input.from, input.to);
    return { range, prev: compareRange(range, compare), cut: false };
  }
  if (!PRESETS.includes(input)) throw new Error(`Unknown time range: ${input}`);
  const newest = newestDay ?? today;
  if (ROLLING.has(input)) {
    const range = presetRange(input, newest, firstDay, weekStart);
    return { range, prev: compareRange(range, compare, input), cut: false };
  }
  const whole = presetRange(input, today, undefined, weekStart);
  const end = addDays(newest, 1);
  if (whole.end <= end || whole.start >= end)
    return { range: whole, prev: compareRange(whole, compare, input), cut: false };
  const range = { start: whole.start, end };
  const like = input === "last_month" ? "this_month" : input === "last_year" ? "this_year" : input;
  return { range, prev: compareRange(range, compare, like), cut: true };
}
