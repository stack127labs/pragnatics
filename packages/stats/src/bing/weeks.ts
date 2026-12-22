// Bing's Friday weeks: which whole weeks a date range covers and the SQL that keeps only their rows.

import { sql } from "drizzle-orm";
import { addDays, type DateRange } from "../range.ts";
import type { BingWeeks } from "./question.ts";

const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
const FRIDAY = 5;

/** Counted weeks, with their Fridays (the dates of their rows). */
export type Weeks = BingWeeks & { first: string | null; last: string | null };

/**
 * The Friday weeks whose 7 days are all inside the range (Fridays from the
 * first day + 7 to the day after the last), between the first and newest
 * weeks Bing has given.
 */
export function coveredWeeks(
  range: DateRange,
  newestWeek: string | null,
  firstWeek?: string | null,
): Weeks {
  const none = { from: null, to: null, count: 0, first: null, last: null };
  if (!newestWeek) return none;
  const start = addDays(range.start, 7);
  const lo = firstWeek && firstWeek > start ? firstWeek : start;
  const first = addDays(lo, (FRIDAY - weekday(lo) + 7) % 7);
  const hi = range.end < newestWeek ? range.end : newestWeek;
  const last = addDays(hi, -((weekday(hi) - FRIDAY + 7) % 7));
  if (first > last) return none;
  const count = Math.round((Date.parse(last) - Date.parse(first)) / (7 * 86_400_000)) + 1;
  return { from: addDays(first, -7), to: addDays(last, -1), count, first, last };
}

/**
 * The compared period's weeks, as many as the range's: when the compared
 * period holds more whole weeks (the range's newest week isn't out yet), the
 * ones placed like the range's in their own period are kept, so sums compare
 * the same number of weeks. Fewer is left as it is (`partial` says so).
 */
export function sameWeekCount(
  prevWeeks: Weeks,
  weeks: Weeks,
  rangeStart: string,
  prevStart: string,
): Weeks {
  if (!weeks.count || !weeks.first || !prevWeeks.first || prevWeeks.count <= weeks.count)
    return prevWeeks;
  const shift = Date.parse(rangeStart) - Date.parse(prevStart);
  const target = Date.parse(weeks.first) - shift;
  const spare = prevWeeks.count - weeks.count;
  let best = 0;
  for (let k = 1; k <= spare; k++) {
    const at = (j: number) =>
      Math.abs(Date.parse(addDays(prevWeeks.first as string, 7 * j)) - target);
    if (at(k) < at(best)) best = k;
  }
  const first = addDays(prevWeeks.first, 7 * best);
  const last = addDays(first, 7 * (weeks.count - 1));
  return { from: addDays(first, -7), to: addDays(last, -1), count: weeks.count, first, last };
}

/** Rows of the counted weeks. */
export const inWeeks = (w: Weeks) =>
  w.first && w.last ? sql`week between ${w.first} and ${w.last}` : sql`false`;

/** Every counted Friday, in order. */
export const fridays = (w: Weeks) => {
  const out: string[] = [];
  for (let d = w.first; d && w.last && d <= w.last; d = addDays(d, 7)) out.push(d);
  return out;
};
