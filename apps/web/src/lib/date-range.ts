// The Date range picker's rules (components/dashboard/DateRangePicker.tsx):
// presets to days, day counts, typed dates, limits and labels. Days are
// "YYYY-MM-DD" strings in the project's time zone; "today" is always passed
// in, so the same inputs give the same answer.

import { isDay, type RangeKey, type StepPer } from "./analytics-search.ts";

/** A preset's id. The analytics page's ids, plus This month and Last month. */
export type DatePreset = Exclude<RangeKey, "custom"> | "month" | "last-month";

export type { StepPer };

/**
 * What the picker holds: a preset (its days move with today) or two fixed
 * days, both included. `per` says the days are a whole calendar month or
 * year that the arrows move by that unit (see stepUnit).
 */
export type DateRangeValue = { preset: DatePreset } | { from: string; to: string; per?: StepPer };

/** The presets in the order the list shows them. */
export const DATE_PRESETS: { id: DatePreset; label: string; short: string }[] = [
  { id: "today", label: "Today", short: "Today" },
  { id: "yesterday", label: "Yesterday", short: "Yesterday" },
  { id: "7d", label: "Last 7 days", short: "7 days" },
  { id: "30d", label: "Last 30 days", short: "30 days" },
  { id: "90d", label: "Last 90 days", short: "90 days" },
  { id: "month", label: "This month", short: "This month" },
  { id: "last-month", label: "Last month", short: "Last month" },
  { id: "year", label: "This year", short: "This year" },
  { id: "all", label: "All time", short: "All time" },
];

export const isPreset = (v: DateRangeValue): v is { preset: DatePreset } => "preset" in v;

const DAY_MS = 86_400_000;
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The day `n` days after `day` (before it when negative). */
export const addDays = (day: string, n: number) => fromMs(dayMs(day) + n * DAY_MS);

/** Days from `from` to `to`, both included. */
export const countDays = (from: string, to: string) =>
  Math.round((dayMs(to) - dayMs(from)) / DAY_MS) + 1;

/** "30 days", "1 day". */
export const daysText = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/** Today in a time zone: "2026-11-29". */
const todayFormatters = new Map<string, Intl.DateTimeFormat>();

export function todayIn(timeZone: string, now: number | Date = Date.now()): string {
  // en-CA writes dates as YYYY-MM-DD.
  let fmt = todayFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    todayFormatters.set(timeZone, fmt);
  }
  return fmt.format(now);
}

/** The first day of `day`'s month, moved `months` months. */
export function monthStart(day: string, months = 0): string {
  const [y, m] = day.split("-").map(Number) as [number, number];
  return fromMs(Date.UTC(y, m - 1 + months, 1));
}

/** The last day of `day`'s month. */
export const monthEnd = (day: string) => addDays(monthStart(day, 1), -1);

export interface Limits {
  /** Today in the project's time zone: the last day that can be picked. */
  today: string;
  /**
   * The newest day with data, for a connector that is days behind (Bing):
   * Last 7, 30 and 90 days and All time end on it, This month, Last month
   * and This year stop at it (one that starts after it, This month on the
   * 1st, stays as it is: a period with no data yet), no later day can be
   * picked, and the next arrow stops there. Default (or a day after today):
   * today.
   */
  lastDay?: string;
  /** The first day with data: no earlier day can be picked. */
  minDate?: string;
  /** The most days a range may cover. */
  maxDays?: number;
}

/** The last day that can be picked: `lastDay` when it is before today, else today. */
export const lastDayOf = ({ today, lastDay }: Pick<Limits, "today" | "lastDay">): string =>
  lastDay && lastDay < today ? lastDay : today;

/**
 * A preset's days, before any limit. `from` is null for All time without a
 * first day. Rolling presets (Last 7, 30, 90 days, All time) end on `last`,
 * the newest day with data (default today); calendar ones keep today's
 * month or year.
 */
function presetDays(preset: DatePreset, today: string, minDate?: string, last = today) {
  switch (preset) {
    case "today":
      return { from: today, to: today };
    case "yesterday": {
      const y = addDays(today, -1);
      return { from: y, to: y };
    }
    case "7d":
      return { from: addDays(last, -6), to: last };
    case "30d":
      return { from: addDays(last, -29), to: last };
    case "90d":
      return { from: addDays(last, -89), to: last };
    case "month":
      return { from: monthStart(today), to: today };
    case "last-month": {
      const start = monthStart(today, -1);
      return { from: start, to: monthEnd(start) };
    }
    case "year":
      return { from: `${today.slice(0, 4)}-01-01`, to: today };
    case "all":
      return { from: minDate ?? null, to: last };
  }
}

/** Keeps a day inside minDate and the last day that can be picked (today, or `lastDay`). */
export function clampDay(day: string, limits: Limits): string {
  const { minDate } = limits;
  const last = lastDayOf(limits);
  if (day > last) return last;
  if (minDate && day < minDate) return minDate;
  return day;
}

export interface Resolved {
  /** Null only for All time with no minDate: every day up to `to`. */
  from: string | null;
  to: string;
  /** The preset, or null for custom days. */
  preset: DatePreset | null;
}

/**
 * A value's days, kept inside minDate and today (Last 90 days with data from
 * 12 Oct starts on 12 Oct). Presets also stop at `lastDay`; custom days
 * don't (they stay as picked). The name stays the preset's.
 */
export function resolveRange(value: DateRangeValue, limits: Limits): Resolved {
  const { today, minDate } = limits;
  const last = lastDayOf(limits);
  const raw = isPreset(value)
    ? presetDays(value.preset, today, minDate, last)
    : { from: value.from, to: value.to };
  // A calendar preset that starts after the newest day with data (This month
  // on the 1st, with data 2 days behind) stays as it is: no data yet. Its
  // last day is never after today (calendar presets end today at the latest).
  if (isPreset(value) && raw.from !== null && raw.from > last)
    return { from: raw.from, to: raw.to, preset: value.preset };
  // Custom days stay as picked up to today: lastDay limits only new picks
  // (the calendar, typed days, the arrows), so the button and the page's
  // period line show the same days.
  const keep = isPreset(value) ? limits : { ...limits, lastDay: undefined };
  const to = clampDay(raw.to, keep);
  const from = raw.from === null ? null : clampDay(raw.from, keep);
  return {
    from: from !== null && from > to ? to : from,
    to,
    preset: isPreset(value) ? value.preset : null,
  };
}

/** `day` moved `months` months, keeping its day but never past the month's end (as the API does). */
function addMonths(day: string, months: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

/**
 * The days a range is compared with, both included, as the API picks them
 * (core range.ts, compareRange): "previous" is the same number of days
 * right before, except Last month (the whole month before) and This month
 * or This year so far (the same days of the month or year before); "year"
 * is the same days a year earlier (whole months stay whole months). Null
 * with Compare off, or without a first day.
 */
export function comparedDays(
  r: Resolved,
  compare: "previous" | "year" | "none",
): { from: string; to: string } | null {
  if (compare === "none" || r.from === null) return null;
  const start = r.from;
  const end = addDays(r.to, 1);
  const n = countDays(r.from, r.to);
  let before: { start: string; end: string };
  if (compare === "year") {
    const months = start.endsWith("-01") && end.endsWith("-01");
    before = {
      start: addMonths(start, -12),
      end: months ? addMonths(end, -12) : addDays(addMonths(r.to, -12), 1),
    };
  } else if (r.preset === "last-month") before = { start: addMonths(start, -1), end: start };
  else if (r.preset === "month" || r.preset === "year") {
    const begin = addMonths(start, r.preset === "month" ? -1 : -12);
    // Never past the range's own first day.
    before = { start: begin, end: [addDays(begin, n), start].sort()[0] as string };
  } else before = { start: addDays(start, -n), end: start };
  // A year earlier overlaps ranges longer than a year: the API compares none.
  if (before.end > start) return null;
  return { from: before.start, to: addDays(before.end, -1) };
}

/**
 * The presets a picker offers: the asked ones (all by default) in list order,
 * without those longer than maxDays.
 */
export function availablePresets(limits: Limits, only?: DatePreset[]) {
  return DATE_PRESETS.filter((p) => {
    if (only && !only.includes(p.id)) return false;
    if (!limits.maxDays) return true;
    const r = resolveRange({ preset: p.id }, limits);
    return r.from !== null && countDays(r.from, r.to) <= limits.maxDays;
  });
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LONG_MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

const parts = (day: string) => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return { y, m, d, mon: MONTHS[m - 1] as string };
};

/** "29 Nov 2026". */
export function dayLabel(day: string): string {
  const { y, d, mon } = parts(day);
  return `${d} ${mon} ${y}`;
}

/**
 * Two days as short as they read clearly: "29 Nov 2026", "1 – 15 Nov 2026",
 * "31 Oct – 29 Nov 2026", "28 Dec 2025 – 3 Jan 2026". With `year: false`
 * the year leaves when both days are in the same one ("1 – 15 Nov").
 */
export function spanLabel(from: string, to: string, { year = true } = {}): string {
  const a = parts(from);
  const b = parts(to);
  const y = (n: number) => (year ? ` ${n}` : "");
  if (a.y !== b.y) return `${a.d} ${a.mon} ${a.y} – ${b.d} ${b.mon} ${b.y}`;
  if (from === to) return `${a.d} ${a.mon}${y(a.y)}`;
  if (a.m === b.m) return `${a.d} – ${b.d} ${b.mon}${y(b.y)}`;
  return `${a.d} ${a.mon} – ${b.d} ${b.mon}${y(b.y)}`;
}

/**
 * A set of days, short enough for one quiet line: runs of days in a row as
 * spans ("1 – 3 Dec 2026"), two runs joined ("28 Nov 2026 and 2 – 3 Dec
 * 2026"), and more than two runs as a count over their span ("4 days in
 * 26 Nov – 3 Dec 2026"). Empty for no days.
 */
export function daySetLabel(days: readonly string[]): string {
  const sorted = [...new Set(days)].sort();
  const runs: [string, string][] = [];
  for (const d of sorted) {
    const last = runs.at(-1);
    if (last && addDays(last[1], 1) === d) last[1] = d;
    else runs.push([d, d]);
  }
  const first = sorted[0];
  const end = sorted.at(-1);
  if (!first || !end) return "";
  if (runs.length > 2) return `${daysText(sorted.length)} in ${spanLabel(first, end)}`;
  return runs.map(([a, b]) => spanLabel(a, b)).join(" and ");
}

/** The days of a resolved range as text: a span, or "Up to 29 Nov 2026" for All time without a first day. */
export function resolvedDates(r: Resolved, options?: { year?: boolean }): string {
  return r.from === null ? `Up to ${dayLabel(r.to)}` : spanLabel(r.from, r.to, options);
}

/** The trigger's name: the preset's ("Last 30 days") or the days ("1 – 15 Nov 2026"). */
export function rangeName(r: Resolved): string {
  if (r.preset) return DATE_PRESETS.find((p) => p.id === r.preset)?.label ?? r.preset;
  return resolvedDates(r);
}

/**
 * The range's name with its exact days: "Last 30 days, 1 – 30 Nov 2026" for a
 * preset, the days alone for custom days (they are its name). `served` is the
 * days the answer covers (the API's `meta.range`, last day included): only
 * the API knows them for sure (a connector's own time zone, days after
 * today), so they win over the days worked out here.
 */
export function rangeNameAndDates(r: Resolved, served?: { start: string; end: string }): string {
  const days = served ? spanLabel(served.start, served.end) : resolvedDates(r);
  if (!r.preset) return days;
  // "All time, up to 29 Nov 2026": lower case after the comma.
  return `${rangeName(r)}, ${days.replace(/^Up/, "up")}`;
}

/** The format typed dates take, shown as the fields' placeholder. */
export const DAY_FORMAT = "2026-11-01";

/**
 * A typed date as a day, or null. Takes 2026-11-01 (the placeholder's
 * format) and also "1 Nov 2026" / "1 November 2026", any case.
 */
export function parseDay(text: string): string | null {
  const t = text.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (iso) {
    const day = `${iso[1]}-${iso[2]?.padStart(2, "0")}-${iso[3]?.padStart(2, "0")}`;
    return isDay(day) ? day : null;
  }
  const named = /^(\d{1,2})\s+([a-z]+)\.?,?\s+(\d{4})$/i.exec(t);
  if (named) {
    const word = (named[2] as string).toLowerCase();
    const m = LONG_MONTHS.findIndex((name) => word.length >= 3 && name.startsWith(word));
    if (m < 0) return null;
    const day = `${named[3]}-${String(m + 1).padStart(2, "0")}-${(named[1] as string).padStart(2, "0")}`;
    return isDay(day) ? day : null;
  }
  return null;
}

export type Checked =
  | { ok: true; from: string; to: string; days: number }
  | { ok: false; error: string | null };

/**
 * Two typed dates against the limits. `error` is null when nothing is wrong
 * yet but a day is still missing (the picker then says to pick it).
 */
export function checkRange(fromText: string, toText: string, limits: Limits): Checked {
  const { today, minDate, maxDays } = limits;
  const last = lastDayOf(limits);
  if (!fromText.trim() || !toText.trim()) {
    const typed = fromText.trim() || toText.trim();
    if (typed && !parseDay(typed))
      return {
        ok: false,
        error: `${fromText.trim() ? "From" : "To"}: type a date like ${DAY_FORMAT}.`,
      };
    return { ok: false, error: null };
  }
  const from = parseDay(fromText);
  const to = parseDay(toText);
  if (!from) return { ok: false, error: `From: type a date like ${DAY_FORMAT}.` };
  if (!to) return { ok: false, error: `To: type a date like ${DAY_FORMAT}.` };
  if (from > to) return { ok: false, error: "From must be on or before To." };
  if (to > last)
    return {
      ok: false,
      error:
        last === today
          ? `To can't be after today, ${dayLabel(today)}.`
          : `To can't be after ${dayLabel(last)}, the newest day with data.`,
    };
  if (minDate && from < minDate)
    return {
      ok: false,
      error: `From can't be before ${dayLabel(minDate)}, the first day with data.`,
    };
  const days = countDays(from, to);
  if (maxDays && days > maxDays) return { ok: false, error: `Pick ${daysText(maxDays)} or fewer.` };
  return { ok: true, from, to, days };
}

/**
 * A click on a day while picking custom days: the first click starts the
 * range, the second ends it; a click before the start starts again.
 */
export function clickDay(
  current: { from: string | null; to: string | null },
  day: string,
): { from: string; to: string | null } {
  if (current.from && !current.to && day >= current.from) return { from: current.from, to: day };
  return { from: day, to: null };
}

/** The calendar unit two days fill exactly: a whole year, a whole month, or neither. */
export function wholePeriod(from: string, to: string): StepPer | undefined {
  if (from.endsWith("-01-01") && to === `${from.slice(0, 4)}-12-31`) return "year";
  if (from.endsWith("-01") && to === monthEnd(from)) return "month";
  return undefined;
}

/**
 * Custom days picked in the picker: a whole calendar month or year gets that
 * unit, so the arrows move 1 – 31 Jan to February, not by 31 days.
 */
export function pickedDays(from: string, to: string, current?: DateRangeValue): DateRangeValue {
  // The same days applied again keep their unit (or none), so Apply with no
  // change never changes what the arrows step by.
  if (current && "from" in current && current.from === from && current.to === to) return current;
  const per = wholePeriod(from, to);
  return per ? { from, to, per } : { from, to };
}

/** How the back and forward arrows move a range. */
export type StepUnit = { kind: "days"; days: number } | { kind: "month" } | { kind: "year" };

/**
 * What one arrow press moves a range by, or null when it can't move (All
 * time). Calendar presets move by their unit (This and Last month by a
 * month, This year by a year); other presets by their own length (Last 30
 * days by 30 days, Today by a day). Custom days move by their `per` when
 * they fill it exactly, otherwise by their own length: days that only happen
 * to be a whole month (Last 30 days moved back to 1 – 30 Apr) keep moving by
 * 30 days, so the length never changes and back then forward returns to the
 * start. A whole Monday-to-Sunday week is 7 days, the same either way.
 */
export function stepUnit(value: DateRangeValue, today: string, last?: string): StepUnit | null {
  if (isPreset(value)) {
    switch (value.preset) {
      case "all":
        return null;
      case "month":
      case "last-month":
        return { kind: "month" };
      case "year":
        return { kind: "year" };
      default: {
        const raw = presetDays(value.preset, today) as { from: string; to: string };
        return { kind: "days", days: countDays(raw.from, raw.to) };
      }
    }
  }
  const { from, to, per } = value;
  if (per && wholePeriod(from, to) === per) return { kind: per };
  // A month or year cut short at the newest day (a step landed there) still steps by it.
  if (
    per &&
    to === last &&
    wholePeriod(from, per === "month" ? monthEnd(from) : `${from.slice(0, 4)}-12-31`) === per
  )
    return { kind: per };
  return { kind: "days", days: countDays(from, to) };
}

/** The presets a day-count step can land on when it ends today, by length. */
const ROLLING: Record<number, DatePreset> = { 1: "today", 7: "7d", 30: "30d", 90: "90d" };

export type Step = { ok: true; value: DateRangeValue } | { ok: false; reason: string };

/**
 * The range one arrow press earlier (`-1`) or later (`1`), or why that arrow
 * is off: All time; later when the next range would start after today (or,
 * for day counts, end after it); earlier when the whole range would be
 * before minDate; either when the new range (kept inside minDate and today)
 * is longer than maxDays. Steps keep their unit: month and year steps land as
 * custom days with `per`, day-count steps as plain custom days. A step that
 * reaches today lands on the preset that means the same: a month step on This
 * month, a year step on This year, and a day-count step ending today on
 * Today or Last 7, 30 or 90 days only when the length is exactly that. The
 * steps start from the range's own days, not the ones kept inside minDate,
 * so the length never shrinks.
 */
export function stepRange(value: DateRangeValue, direction: -1 | 1, limits: Limits): Step {
  const { today, minDate, maxDays } = limits;
  // Today, or the newest day with data: the next arrow stops there.
  const last = lastDayOf(limits);
  const unit = stepUnit(value, today, last);
  if (!unit) return { ok: false, reason: "All time doesn't move" };
  const raw = isPreset(value)
    ? (presetDays(value.preset, today, undefined, last) as { from: string; to: string })
    : { from: value.from, to: value.to };
  let from: string;
  let to: string;
  if (unit.kind === "days") {
    from = addDays(raw.from, direction * unit.days);
    to = addDays(raw.to, direction * unit.days);
  } else if (unit.kind === "month") {
    from = monthStart(raw.from, direction);
    to = monthEnd(from);
  } else {
    const year = Number(raw.from.slice(0, 4)) + direction;
    from = `${year}-01-01`;
    to = `${year}-12-31`;
  }
  if (minDate && to < minDate) return { ok: false, reason: "No earlier days with data" };
  if (from > last || (unit.kind === "days" && to > last))
    return { ok: false, reason: "No later days yet" };
  // A month or year that holds the newest day stops there, as Last month does.
  if (to > last) to = last;
  let next: DateRangeValue;
  if (unit.kind === "days") {
    // Today and Yesterday are today's own days, never the newest day's.
    const preset = to === last ? ROLLING[unit.days] : undefined;
    next = preset && (last === today || preset !== "today") ? { preset } : { from, to };
  } else if (from === (unit.kind === "month" ? monthStart(today) : `${today.slice(0, 4)}-01-01`))
    // The month or year today is in: This month or This year.
    next = { preset: unit.kind };
  else next = { from, to, per: unit.kind };
  if (maxDays) {
    const r = resolveRange(next, limits);
    if (r.from !== null && countDays(r.from, r.to) > maxDays)
      return { ok: false, reason: `Longer than ${daysText(maxDays)}` };
  }
  return { ok: true, value: next };
}
