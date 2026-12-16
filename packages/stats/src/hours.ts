// Hours of totals days, in the project's time zone.
//
// A totals day is a connector's day: [00:00, next 00:00) in the connector's
// time zone. A range is the project's days, as instants. Each connector day a
// range (or a chart step) touches is counted one of three ways:
//
// - whole: inside the range and not cut by a chart step: its daily rows,
//   dated by the project's day that holds its middle;
// - cut: it has hours of the kind the answer reads (totals_hours) and the
//   range's edge or a chart step falls inside it: its pieces of hours inside
//   the range, each dated by the project's day its start is in;
// - not hourly: no hours of that kind (not copied yet, or a kind kept per day
//   only, the page split). A day the range holds whole counts whole. When a
//   day at the range's edges that the range holds only part of has no hours,
//   the whole period is counted as before hours existed: the connector's
//   whole days on their own dates (`fallback`), with one note. Cutting one
//   edge and not the other would make a number lower than it was.
//
// So a project's day is the sum of the right hours, and when the two time
// zones line up nothing is cut: every answer is what it was.

import { addDays, type DateRange, today } from "./range.ts";

/** Instants [from, to), in milliseconds. */
export interface Window {
  from: number;
  to: number;
}

/** What a totals answer needs to cut days by hours. */
export interface TotalsHours {
  /** The project's time zone: dates and hours of the answer are its own. */
  ptz: string;
  /** The connector's time zone on a day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string;
  /** Days with hours, per kind (`site` and breakdown kinds), as runs [first, last]. */
  spans: Record<string, [string, string][]>;
  /** The instants of the asked period (0) and the compared one (1). */
  windows: Window[];
  /**
   * The window is a part of a mixed range (mixed.ts, totalsBounds): counted
   * as before, it holds only the connector days it touches (the parts next
   * to it hold the others).
   */
  bounded?: boolean;
  /**
   * More instants that cut days (chart steps), or "all": every day with hours
   * is counted in pieces and a day without hours is left out (hourly charts).
   */
  cuts?: number[] | "all";
  /** Now (ms): a connector day that starts later has no numbers, so it needs no hours. */
  now?: number;
  /**
   * The connector's days with totals stored, as runs: a day without (a raw
   * day, or none stored) has no totals to cut, so it needs no hours.
   * Absent: every day may have totals.
   */
  stored?: [string, string][];
}

/** How one connector day counts in one period. */
export interface DayUse {
  day: string;
  period: number;
  mode: "whole" | "cut";
  /** Whole days: the project's date it counts on. */
  date: string;
  /** The instants it counts: the day's own, or its part inside the window. */
  from: number;
  to: number;
  /** A day without hours counted whole on its own date though a chart step cuts it. */
  inexact?: boolean;
}

/** Hours of a day without hours that a window leaves out (its date is outside the range). */
export interface DayLeft {
  day: string;
  period: number;
  from: number;
  to: number;
}

/**
 * A period counted as the connector's whole days, as before hours existed:
 * some connector day at its edges has no hours of the kind yet.
 */
export interface DayFallback {
  period: number;
  /** The connector's days at the edges without hours. */
  missing: string[];
  /** The connector's days counted, [first, last] (null: none). */
  days: [string, string] | null;
  /** The connector's time zone on those days. */
  tz: string;
}

export interface DayPlan {
  uses: DayUse[];
  left: DayLeft[];
  fallback: DayFallback[];
  /** The instants each period's rows cover (null: none). */
  cover: (Window | null)[];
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

/**
 * Days' starts already worked out (by time zone and day): a chart of all
 * time plans every day of every question, and each start costs two
 * formatToParts calls. Cleared when it grows large.
 */
const starts = new Map<string, number>();

/** The instant a day (or local timestamp) starts in a time zone, in milliseconds. */
export function dayStart(day: string, tz: string) {
  const id = `${tz}|${day}`;
  const known = starts.get(id);
  if (known !== undefined) return known;
  const local =
    day.length > 10
      ? Date.parse(`${day.replace(" ", "T").replace(/Z$/i, "")}Z`)
      : Date.parse(`${day}T00:00:00Z`);
  if (tz === "UTC") {
    if (starts.size >= 100_000) starts.clear();
    starts.set(id, local);
    return local;
  }
  // Twice, so a day that starts on the other side of a clock change is exact.
  const start = local - offset(tz, local - offset(tz, local));
  if (starts.size >= 100_000) starts.clear();
  starts.set(id, start);
  return start;
}

/** The connector's day an instant is in, in the zone that applied to that day. */
export function ownDayOf(ms: number, zoneOn: (day: string) => string, tz: string) {
  let day = today(tz, new Date(ms));
  for (let i = 0; i < 2; i++) day = today(zoneOn(day), new Date(ms));
  return day;
}

/** Whether a day is in runs of days. */
export const inRuns = (runs: [string, string][] | undefined, day: string) =>
  (runs ?? []).some(([a, b]) => day >= a && day <= b);

/** The kind of hours a breakdown reads: `site` for the day totals. */
export const hourKindOf = (kind: string | null) => kind ?? "site";

const localTimeFormats = new Map<string, Intl.DateTimeFormat>();

/** A project time zone's local time of an instant, for notes: "24 Nov 13:30". */
export function localTime(ms: number, tz: string) {
  let fmt = localTimeFormats.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    if (localTimeFormats.size > 200) localTimeFormats.clear();
    localTimeFormats.set(tz, fmt);
  }
  const parts = fmt.formatToParts(ms);
  let day = "";
  let month = "";
  let hour = "";
  let minute = "";
  for (const x of parts) {
    if (x.type === "day") day = x.value;
    else if (x.type === "month") month = x.value;
    else if (x.type === "hour") hour = x.value;
    else if (x.type === "minute") minute = x.value;
  }
  return `${day} ${month} ${hour}:${minute}`;
}

/**
 * How every connector day of each period counts, for one kind of rows.
 * `dates[p]` is period p's project dates.
 *
 * A period is exact (cut by hours) only when every connector day at its
 * edges that it holds only part of has hours of the kind (or has not started
 * yet: it has no numbers). Otherwise the period is counted exactly as before
 * hours existed (`fallback`): the connector's whole days whose own date is
 * in the period, on their own dates, so no number is ever lower than it was.
 * Cutting one edge and not the other would lose (or add) hours.
 */
export function planDays(h: TotalsHours, dates: DateRange[], kind: string): DayPlan {
  const uses: DayUse[] = [];
  const left: DayLeft[] = [];
  const fallback: DayFallback[] = [];
  const cover: (Window | null)[] = [];
  const runs = h.spans[kind];
  const cuts = h.cuts === "all" ? null : [...(h.cuts ?? [])].sort((a, b) => a - b);
  const tz0 = h.zoneOn(dates[0]?.start ?? "");
  h.windows.forEach((w, period) => {
    const d = dates[period];
    if (!d) return;
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    const first = [ownDayOf(w.from, h.zoneOn, tz0), d.start].sort()[0] as string;
    const last = [ownDayOf(Math.max(w.to - 1, w.from), h.zoneOn, tz0), addDays(d.end, -1)]
      .sort()
      .at(-1) as string;
    const days: { day: string; own: Window; from: number; to: number; hours: boolean }[] = [];
    for (let day = first; day <= last; day = addDays(day, 1)) {
      const zone = h.zoneOn(day);
      const own = { from: dayStart(day, zone), to: dayStart(addDays(day, 1), zone) };
      // A day not started yet has no numbers: nothing to cut, so it needs no hours.
      const hours =
        inRuns(runs, day) ||
        (h.now !== undefined && own.from >= h.now) ||
        // (An hourly chart still shows such an hour as unknown, not as 0.)
        (h.cuts !== "all" && h.stored !== undefined && !inRuns(h.stored, day));
      days.push({ day, own, from: Math.max(own.from, w.from), to: Math.min(own.to, w.to), hours });
    }
    // Edge days the window holds only part of, without hours.
    const missing = days
      .filter((x) => x.from < x.to && (x.from !== x.own.from || x.to !== x.own.to) && !x.hours)
      .map((x) => x.day);
    if (h.cuts !== "all" && missing.length) {
      // As before hours existed: the connector's whole days on their own
      // dates, also one the window does not touch (zones 24 hours or more
      // apart); a part of a mixed range only the days it touches.
      const whole = days.filter(
        (x) => (!h.bounded || x.from < x.to) && x.day >= d.start && x.day < d.end,
      );
      for (const x of whole) {
        uses.push({ day: x.day, period, mode: "whole", date: x.day, ...x.own });
        lo = Math.min(lo, x.own.from);
        hi = Math.max(hi, x.own.to);
      }
      fallback.push({
        period,
        missing,
        days: whole.length ? [whole[0]?.day as string, whole.at(-1)?.day as string] : null,
        tz: h.zoneOn(missing[0] as string),
      });
      cover[period] = lo < hi ? { from: lo, to: hi } : null;
      return;
    }
    for (const { day, own, from, to, hours } of days) {
      // Only days the window touches (a part of a mixed range holds no other day).
      if (from >= to) continue;
      const stepCut = (cuts ?? []).some((c) => c > own.from && c < own.to);
      if (hours) {
        const inside = h.cuts === "all" || stepCut || from !== own.from || to !== own.to;
        if (inside) uses.push({ day, period, mode: "cut", date: day, from, to });
        else
          uses.push({
            day,
            period,
            mode: "whole",
            date: today(h.ptz, new Date((own.from + own.to) / 2)),
            from: own.from,
            to: own.to,
          });
        lo = Math.min(lo, from);
        hi = Math.max(hi, to);
        continue;
      }
      // No hours, and the window holds the whole day (else the period fell back).
      if (h.cuts === "all") {
        left.push({ day, period, from, to });
        continue;
      }
      uses.push(
        stepCut
          ? // A chart step cuts it: the whole day on its own date, as before.
            { day, period, mode: "whole", date: day, ...own, inexact: true }
          : {
              day,
              period,
              mode: "whole",
              date: today(h.ptz, new Date((own.from + own.to) / 2)),
              ...own,
            },
      );
      lo = Math.min(lo, own.from);
      hi = Math.max(hi, own.to);
    }
    cover[period] = lo < hi ? { from: lo, to: hi } : null;
  });
  return { uses, left, fallback, cover };
}

/**
 * The connector's own days a window is exactly (its edges are the
 * connector's midnights), or null: stored day, week and month visitors are
 * per connector day, so they answer only such a window.
 */
export function ownDays(
  w: Window | null,
  zoneOn: (day: string) => string,
  tz: string,
): DateRange | null {
  if (!w) return null;
  const start = ownDayOf(w.from, zoneOn, tz);
  const end = ownDayOf(w.to, zoneOn, tz);
  if (dayStart(start, zoneOn(start)) !== w.from) return null;
  if (dayStart(end, zoneOn(end)) !== w.to) return null;
  return start < end ? { start, end } : null;
}

/** The instants of the project's dates [start, end). */
export const projectWindow = (range: DateRange, ptz: string): Window => ({
  from: dayStart(range.start, ptz),
  to: dayStart(range.end, ptz),
});

/** A time zone's local hour of an instant with its UTC offset in minutes: "2026-11-01T01:00|-240" (as raw days key hours). */
export function hourKey(ms: number, tz: string) {
  const off = Math.round(offset(tz, ms) / 60_000);
  const local = new Date(ms + off * 60_000).toISOString();
  return `${local.slice(0, 13)}:00|${off}`;
}

/** An hour key as a chart's time: "2026-11-01T01:00-04:00". */
export function hourLabel(key: string) {
  const [time, minutes] = key.split("|");
  const m = Number(minutes);
  const abs = Math.abs(m);
  return `${time}${m < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/**
 * The project's hours of a window, each listed once with its instants
 * (walked every 15 minutes, so a clock change of half an hour is right).
 */
export function hoursOf(w: Window, tz: string) {
  const out: { key: string; from: number; to: number }[] = [];
  for (let at = w.from; at < w.to; at += 15 * 60_000) {
    const key = hourKey(at, tz);
    const last = out.at(-1);
    const to = Math.min(at + 15 * 60_000, w.to);
    if (last?.key === key) last.to = to;
    else out.push({ key, from: at, to });
  }
  return out;
}
