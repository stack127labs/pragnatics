// Day, ISO week and month arithmetic on the property's own days (YYYY-MM-DD).
import type { Ga4Period } from "@pragnatics/connectors";
import { DAY_MS } from "./tables.ts";

// ---------------------------------------------------------------------------
// Days: the property's own days.
// ---------------------------------------------------------------------------

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/** Today in a time zone (YYYY-MM-DD). */
export const dayIn = (timeZone: string, now: Date) => {
  let fmt = dayFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormatters.set(timeZone, fmt);
  }
  return fmt.format(now);
};

export const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** The later of some days (YYYY-MM-DD sorts as text). */
export const latest = (...days: string[]) => days.sort().at(-1) as string;
export const monthStart = (day: string) => `${day.slice(0, 7)}-01`;
export const monthEnd = (day: string) => {
  const d = new Date(`${monthStart(day)}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
};
/** The Monday of a day's ISO week. */
export const weekStart = (day: string) =>
  addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
export const earliest = (...days: string[]) => days.sort()[0] as string;
/** The last day of the ISO week or month that starts on `start`. */
export const periodEnd = (period: Ga4Period, start: string) =>
  period === "week" ? addDays(start, 6) : monthEnd(start);
/** The starts of the ISO weeks or months that [from, to] reads. */
export function periodStarts(period: Ga4Period, from: string, to: string) {
  const out: string[] = [];
  for (
    let d = period === "week" ? weekStart(from) : monthStart(from);
    d <= to;
    d = addDays(periodEnd(period, d), 1)
  )
    out.push(d);
  return out;
}
/** GA4's isoYearIsoWeek (202549) as the Monday of that week. */
export function isoWeekMonday(value: string): string | null {
  const m = /^(\d{4})(\d{2})$/.exec(value);
  if (!m) return null;
  const jan4 = `${m[1]}-01-04`;
  return addDays(weekStart(jan4), (Number(m[2]) - 1) * 7);
}
/** GA4's yearMonth (202511) as the month's first day. */
export const yearMonthStart = (value: string) =>
  /^\d{6}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-01` : null;

/** [from, to] cut into calendar months, newest first. */
export function months(from: string, to: string): [string, string][] {
  const out: [string, string][] = [];
  for (let start = monthStart(to); start >= monthStart(from); ) {
    out.push([start < from ? from : start, monthEnd(start) > to ? to : monthEnd(start)]);
    start = monthStart(addDays(start, -1));
  }
  return out;
}
