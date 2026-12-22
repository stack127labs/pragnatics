// Cuts a date range into runs of raw days and totals days (parts), with the hours left out at the edges.

import type { CopyProfile } from "@pragnatics/analytics";
import { dayStart, localTime, planDays } from "../hours.ts";
import {
  addDays,
  customRange,
  type DateRange,
  PRESETS,
  type Preset,
  presetRange,
  today,
  type WeekStart,
} from "../range.ts";
import type { StatsQuery } from "../stats.ts";

/** The start of a day in a time zone: an exact instant. */
export interface DayStart {
  day: string;
  tz: string;
}

/**
 * Hours a raw range leaves out at its start or end, [from, to) as ISO times:
 * they are in the connector's day `day`, which is not copied whole.
 */
export interface LeftOut {
  from: string;
  to: string;
  day: string;
  /** The connector's time zone (its days). */
  tz: string;
  /** The project's day they are in (a date of the asked range). */
  asked: string;
  /** The project's time zone (notes give its local times). */
  projectTz: string;
  /** Nothing of the asked range is left: its numbers are all zero. */
  none?: true;
}

/** A run of days of one kind. Raw parts carry the exact instants they read. */
export interface Part {
  days: "totals" | "raw";
  /** First day, and the day after the last (dates of the range). */
  start: string;
  end: string;
  bounds?: { start: DayStart; end: DayStart };
  /** Totals parts cut by hours (hourParts): the exact instants they count. */
  totalsBounds?: { start: DayStart; end: DayStart };
  /**
   * Totals parts of a range not cut by hours (the old rule, rawEdges): the
   * connector's whole days on their own dates, exactly as before hours
   * existed, so they meet the raw parts at the connector's midnights.
   */
  wholeDays?: true;
  /** Raw parts at the range's edges: the hours they leave out. */
  leftOut?: LeftOut[];
}

/** How an asked range splits into parts. One part: a plain raw or totals range. */
export interface Split {
  range: DateRange;
  preset?: Preset;
  parts: Part[];
}

/** The asked dates, in the project's time zone (`all_time` from `firstDay`). */
export function askedRange(q: StatsQuery, tz: string, firstDay?: string, weekStart?: WeekStart) {
  const input = q.range ?? "last_30_days";
  if (typeof input !== "string") return { range: customRange(input.from, input.to) };
  if (!PRESETS.includes(input)) throw new Error(`Unknown time range: ${input}`);
  return { range: presetRange(input, today(tz, q.now), firstDay, weekStart), preset: input };
}

/** The project's date at the start of a connector's day (the two time zones can differ). */
function projectDay(day: string, connectorTz: string, projectTz: string) {
  if (connectorTz === projectTz) return day;
  return today(projectTz, new Date(dayStart(day, connectorTz)));
}

/**
 * The exact instants a raw range [start, end) (the project's days, every one
 * of them copied) can read, and the hours it leaves out. It reads from the
 * start of its first day in the project's time zone, unless that instant is
 * in a connector day that is not copied whole (the project's time zone is
 * ahead of the connector's): then it starts where the copied days start, in
 * the connector's time zone. The end the same way (the project's time zone
 * behind the connector's). A connector without an export (`copied`
 * undefined) reads the asked range. Each connector day is in the time zone
 * that applied to it (`zoneOn`: GA4 does not move days before a time zone
 * change), so a range near a change is cut where the copied days really start.
 */
export function rawEdges(
  copied: [string, string][] | undefined,
  range: DateRange,
  projectTz: string,
  connectorTz: string,
  /** The connector's time zone on a day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string = () => connectorTz,
): { start: DayStart; end: DayStart; leftOut: { start?: LeftOut; end?: LeftOut } } {
  let start: DayStart = { day: range.start, tz: projectTz };
  let end: DayStart = { day: range.end, tz: projectTz };
  const leftOut: { start?: LeftOut; end?: LeftOut } = {};
  if (!copied) return { start, end, leftOut };
  // The connector's day an instant is in, in the zone that applied to that day.
  const ownDay = (ms: number) => {
    let day = today(connectorTz, new Date(ms));
    for (let i = 0; i < 2; i++) day = today(zoneOn(day), new Date(ms));
    return day;
  };
  const isCopied = (d: string) => copied.some(([a, b]) => d >= a && d <= b);
  const iso = (ms: number) => new Date(ms).toISOString();
  const askedStart = dayStart(range.start, projectTz);
  const askedEnd = dayStart(range.end, projectTz);
  // The connector's days the asked start reaches back into must be copied.
  const firstOwn = ownDay(askedStart);
  let first = range.start;
  while (first > firstOwn && isCopied(addDays(first, -1))) first = addDays(first, -1);
  let startMs = askedStart;
  if (first > firstOwn) {
    const tz = zoneOn(first);
    startMs = Math.min(Math.max(dayStart(first, tz), askedStart), askedEnd);
    if (startMs > askedStart) {
      // Past the asked end: nothing of the range is left, so it ends where it starts.
      start = startMs === askedEnd ? end : { day: first, tz };
      leftOut.start = {
        from: iso(askedStart),
        to: iso(startMs),
        day: addDays(first, -1),
        tz: zoneOn(addDays(first, -1)),
        asked: range.start,
        projectTz,
      };
    }
  }
  // And the connector's days the asked end reaches forward into.
  const lastOwn = ownDay(askedEnd - 1);
  let after = range.end;
  while (after <= lastOwn && isCopied(after)) after = addDays(after, 1);
  if (after <= lastOwn) {
    const tz = zoneOn(after);
    const endMs = Math.min(Math.max(dayStart(after, tz), askedStart), askedEnd);
    if (endMs < askedEnd) {
      // Before the start (or the asked start): nothing is left, so it ends where it starts.
      end = endMs <= startMs ? start : { day: after, tz };
      leftOut.end = {
        from: iso(endMs),
        to: iso(askedEnd),
        day: after,
        tz,
        asked: addDays(range.end, -1),
        projectTz,
      };
    }
  }
  // Nothing of the asked range is left: say so in its note.
  if (start === end) for (const l of [leftOut.start, leftOut.end]) if (l) l.none = true;
  return { start, end, leftOut };
}

/**
 * What a raw range says about hours it leaves out: a note each, and the
 * days in meta.unavailable. `what` names a compared period.
 */
/** "the hours from 24 Nov 13:30 to 25 Nov 00:00 (Asia/Kolkata)": the project's local times. */
const hoursText = (l: LeftOut) =>
  `the hours from ${localTime(Date.parse(l.from), l.projectTz)} to ${localTime(Date.parse(l.to), l.projectTz)} (${l.projectTz})`;

export function leftOutMeta(list: LeftOut[], what = "", wholeDays = false) {
  return {
    notes: list.map(
      (l) =>
        `${what}${l.asked}: ${hoursText(l)} are left out. They belong to the connector's day ${l.day}, which ${wholeDays ? "these questions read only whole, on its own date (not one of the asked dates)" : "is kept only as one total for the whole day (its hours are not copied yet)"}. ${l.none ? "Nothing of the asked range is left, so its numbers are 0 because no time is counted, not because nothing happened." : `The numbers cover the rest of ${l.asked}.`}`,
    ),
    unavailable: list.map((l) => ({
      start: l.asked,
      end: l.asked,
      reason: `${what ? `${what}t` : "T"}he hours from ${localTime(Date.parse(l.from), l.projectTz)} to ${localTime(Date.parse(l.to), l.projectTz)} are left out: that day of the connector is one daily total${wholeDays ? " here" : " until its hours are copied"}.${l.none ? " So there are no numbers for this range yet." : ""}`,
      detail: `${what}${hoursText(l)} belong to the connector's day ${l.day}, kept only as one total for the whole day.`,
    })),
  };
}

/**
 * The first day `all_time` covers, in the project's time zone: the earliest
 * of the first copied (raw) day and the first totals day with data, both the
 * connector's days. Undefined for a connector without an export (the raw path
 * finds its first pageview) or without data.
 */
export function firstDataDay(
  profile: CopyProfile,
  projectTz: string,
  connectorTz: string,
  /** The connector's time zone on a day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string = () => connectorTz,
) {
  const first = [profile.raw.days?.[0]?.[0], profile.totals?.firstData ?? undefined]
    .filter((d): d is string => Boolean(d))
    .sort()[0];
  return first ? projectDay(first, zoneOn(first), projectTz) : undefined;
}

/**
 * The parts of a range. A connector without an export has one part: totals when
 * it has totals days, else raw. A connector that copies raw days from an export
 * routes each day from the days copied whole (`profile.raw.days`, as
 * committed): a copied day is raw, every other day totals (a day with no
 * totals stored answers empty). So the rows of a day whose copy is not
 * finished are never counted, and copied days before or between totals days
 * stay raw.
 */
export function splitRange(
  profile: CopyProfile,
  q: StatsQuery,
  projectTz: string,
  connectorTz: string,
  /** The connector's time zone on a day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string = () => connectorTz,
  weekStart?: WeekStart,
  /** The first day `all_time` covers, when known (stats.ts, allTimeFirstDay: a connector without an export finds its first pageview). */
  firstDay = firstDataDay(profile, projectTz, connectorTz, zoneOn),
): Split {
  const copied = profile.raw.days;
  const { range, preset } = askedRange(q, projectTz, firstDay, weekStart);
  const whole = (days: Part["days"]): Split => ({
    range,
    preset,
    parts: [{ days, start: range.start, end: range.end }],
  });
  if (!copied) return whole(profile.totals ? "totals" : "raw");
  if (!profile.raw.from) return whole("totals");
  const runs: Part[] = [];
  for (let d = range.start; d < range.end; d = addDays(d, 1)) {
    const days = copied.some(([a, b]) => d >= a && d <= b) ? "raw" : "totals";
    const last = runs.at(-1);
    if (last?.days === days) last.end = addDays(d, 1);
    else runs.push({ days, start: d, end: addDays(d, 1) });
  }
  // With hours, cut by the connector's days (hourParts), when every totals
  // day the range holds only part of has its hours (else as before). An
  // hourly chart always: an hour without hours is unknown there, never cut.
  const site = profile.totals?.hours?.site;
  if (site?.length && !sameDays(range, projectTz, zoneOn)) {
    const parts = hourParts(copied, range, projectTz, connectorTz, zoneOn);
    const now = (q.now ?? new Date()).getTime();
    const hourly = (q as { step?: string }).step === "hour";
    const exact =
      hourly ||
      parts.every((p) => {
        const b = p.totalsBounds;
        if (!b) return true;
        const w = { from: dayStart(b.start.day, b.start.tz), to: dayStart(b.end.day, b.end.tz) };
        const plan = planDays(
          {
            ptz: projectTz,
            zoneOn,
            spans: { site },
            windows: [w],
            bounded: true,
            now,
            ...(profile.totals?.spans ? { stored: profile.totals.spans } : {}),
          },
          [{ start: p.start, end: p.end }],
          "site",
        );
        return plan.fallback.length === 0;
      });
    if (exact) return { range, preset, parts };
  }
  const edges = rawEdges(copied, range, projectTz, connectorTz, zoneOn);
  const parts = runs.map((run, i): Part => {
    // As before hours: a totals part never reads hours (they would cut it at
    // the project's midnight while the raw part next to it stops at the
    // connector's, and the hours between would be counted by neither).
    if (run.days === "totals") return site?.length ? { ...run, wholeDays: true } : run;
    const first = i === 0;
    const last = i === runs.length - 1;
    const leftOut = [
      ...(first && edges.leftOut.start ? [edges.leftOut.start] : []),
      ...(last && edges.leftOut.end ? [edges.leftOut.end] : []),
    ];
    return {
      ...run,
      bounds: {
        // Where a raw run meets a totals day: that totals day's own edge, in
        // the time zone of the day (GA4 does not move days before a zone change).
        start: first ? edges.start : { day: run.start, tz: zoneOn(addDays(run.start, -1)) },
        end: last ? edges.end : { day: run.end, tz: zoneOn(run.end) },
      },
      ...(leftOut.length ? { leftOut } : {}),
    };
  });
  return { range, preset, parts };
}

/** Whether the connector's days of a range are the project's days (same midnights). */
function sameDays(range: DateRange, projectTz: string, zoneOn: (day: string) => string) {
  for (const d of [range.start, range.end])
    if (dayStart(d, zoneOn(d)) !== dayStart(d, projectTz)) return false;
  return zoneOn(range.start) === projectTz && zoneOn(addDays(range.end, -1)) === projectTz;
}

/**
 * The parts of a range cut by the connector's days: runs of copied (raw) and totals connector days, each reading
 * its instants inside the range. Where the kinds meet: the totals day's own
 * edge, in the time zone of that day. Dates are the project's dates the
 * instants fall on.
 */
function hourParts(
  copied: [string, string][],
  range: DateRange,
  projectTz: string,
  connectorTz: string,
  zoneOn: (day: string) => string,
): Part[] {
  const ownDay = (ms: number) => {
    let day = today(connectorTz, new Date(ms));
    for (let i = 0; i < 2; i++) day = today(zoneOn(day), new Date(ms));
    return day;
  };
  const isCopied = (d: string) => copied.some(([a, b]) => d >= a && d <= b);
  const from = dayStart(range.start, projectTz);
  const to = dayStart(range.end, projectTz);
  const runs: { days: Part["days"]; first: string; after: string }[] = [];
  for (let d = ownDay(from); d <= ownDay(to - 1); d = addDays(d, 1)) {
    const days = isCopied(d) ? "raw" : "totals";
    const last = runs.at(-1);
    if (last?.days === days) last.after = addDays(d, 1);
    else runs.push({ days, first: d, after: addDays(d, 1) });
  }
  // Where two runs meet: the totals day's own edge (GA4 does not move days before a zone change).
  const edge = (d: string, i: number): DayStart =>
    runs[i]?.days === "totals" ? { day: d, tz: zoneOn(d) } : { day: d, tz: zoneOn(addDays(d, -1)) };
  return runs.flatMap((run, i): Part[] => {
    const start: DayStart = i === 0 ? { day: range.start, tz: projectTz } : edge(run.first, i);
    const end: DayStart =
      i === runs.length - 1 ? { day: range.end, tz: projectTz } : edge(run.after, i + 1);
    const a = Math.max(dayStart(start.day, start.tz), from);
    const b = Math.min(dayStart(end.day, end.tz), to);
    if (a >= b) return [];
    const dates = {
      start: today(projectTz, new Date(a)),
      end: addDays(today(projectTz, new Date(b - 1)), 1),
    };
    return [
      run.days === "raw"
        ? { days: "raw", ...dates, bounds: { start, end } }
        : { days: "totals", ...dates, totalsBounds: { start, end } },
    ];
  });
}
