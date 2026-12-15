// The question a connector is asked for a project's dates when its days are
// in another time zone. The stats
// layer asks it when someone reads a range (packages/stats, windowAsk), and
// the sync asks the same question ahead for the presets (packages/sync,
// aheadRanges), so a kept answer is the one the next read looks for. Both
// build it here, so they can't drift apart.

import { addDays, type DateRange, today } from "./range.ts";

/** Instants [from, to), in milliseconds. */
export interface ZoneWindow {
  from: number;
  to: number;
}

/** The connector's days [start, end) asked, and the exact instants inside them (ISO), if cut. */
export interface DaysAsk {
  start: string;
  end: string;
  window?: { from: string; to: string };
}

const formats = new Map<string, Intl.DateTimeFormat>();
function offset(tz: string, ms: number) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(tz, f);
  }
  const parts = f.formatToParts(ms);
  const n = (type: string) => Number(parts.find((x) => x.type === type)?.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) - ms;
}

/** The instant a day starts in a time zone, in milliseconds. */
export function zoneDayStart(day: string, tz: string) {
  const local = Date.parse(`${day}T00:00:00Z`);
  // Twice, so a day that starts on the other side of a clock change is exact.
  return local - offset(tz, local - offset(tz, local));
}

/** The connector's day an instant is in, in the zone that applied to that day. */
export function connectorDayOf(ms: number, zoneOn: (day: string) => string, tz: string) {
  let day = today(tz, new Date(ms));
  for (let i = 0; i < 2; i++) day = today(zoneOn(day), new Date(ms));
  return day;
}

/** The connector's days that hold a window, and the window (ISO). */
export function windowDays(w: ZoneWindow, zoneOn: (day: string) => string, tz: string): DaysAsk {
  const start = connectorDayOf(w.from, zoneOn, tz);
  const end = addDays(connectorDayOf(Math.max(w.to - 1, w.from), zoneOn, tz), 1);
  return {
    start,
    end,
    window: { from: new Date(w.from).toISOString(), to: new Date(w.to).toISOString() },
  };
}

/**
 * The question for a project's dates [start, end) over the whole site, as
 * the stats layer asks it (planDays, cutDays and windowAsk in packages/stats):
 *
 * - a connector day at the edges that the dates hold only part of has no
 *   hours (`hasHours`; a day not started yet at `now` needs none): the
 *   dates asked as the connector's whole days, as before hours existed;
 * - the dates' instants are exactly the connector's days `start` to `end`:
 *   those days, uncut;
 * - else the connector's days that hold the instants, cut to them (`window`).
 */
export function projectDaysAsk(
  dates: DateRange,
  projectTz: string,
  zoneOn: (day: string) => string,
  hasHours: (day: string) => boolean,
  now?: number,
): DaysAsk {
  const w = { from: zoneDayStart(dates.start, projectTz), to: zoneDayStart(dates.end, projectTz) };
  const tz0 = zoneOn(dates.start);
  const first = [connectorDayOf(w.from, zoneOn, tz0), dates.start].sort()[0] as string;
  const last = [connectorDayOf(Math.max(w.to - 1, w.from), zoneOn, tz0), addDays(dates.end, -1)]
    .sort()
    .at(-1) as string;
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (let day = first; day <= last; day = addDays(day, 1)) {
    const own = {
      from: zoneDayStart(day, zoneOn(day)),
      to: zoneDayStart(addDays(day, 1), zoneOn(day)),
    };
    const from = Math.max(own.from, w.from);
    const to = Math.min(own.to, w.to);
    if (from >= to) continue;
    const part = from !== own.from || to !== own.to;
    if (part && !hasHours(day) && !(now !== undefined && own.from >= now))
      return { start: dates.start, end: dates.end };
    lo = Math.min(lo, from);
    hi = Math.max(hi, to);
  }
  if (!(lo < hi)) return { start: dates.start, end: dates.end };
  const start = connectorDayOf(lo, zoneOn, tz0);
  const end = connectorDayOf(hi, zoneOn, tz0);
  if (
    start === dates.start &&
    end === dates.end &&
    zoneDayStart(start, zoneOn(start)) === lo &&
    zoneDayStart(end, zoneOn(end)) === hi
  )
    return { start, end };
  return windowDays({ from: lo, to: hi }, zoneOn, tz0);
}
