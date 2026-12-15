// Ranges with both kinds of days.
// A connector's day is raw (its export copied whole) or totals (the connector's own
// totals per day), decided per day: the counting copy's profile lists the
// days copied whole (committed on the connector config); they are raw and
// every other day is totals. A range is cut
// into runs of one kind (parts); each part is answered on its own, by the
// totals or raw path, and the parts are put together:
//
// - Numbers that can be added (visits, pageviews, events, engaged visits, new
//   visitors, key events, revenue) are added; rates and averages are worked
//   out again from the sums.
// - Visitors are never added (the same person can be in two parts). The
//   overview's visitors are the connector's own number for the whole range:
//   a stored ISO week or month (the connector stores them over raw days too),
//   else asked from the connector for the range (range-visitors.ts). Only when
//   it cannot answer (and for top list rows) is visitors null, with
//   visitorsAtLeast the biggest part and visitorsAtMost the sum. Chart steps
//   in two parts that are a whole ISO week or month use the stored number;
//   other chart steps with totals days are asked from the connector, all in
//   one question over the whole range (steps on raw days only keep their
//   exact count).
// - Revenue in different currencies is never added: it is null, and a note
//   names the currencies.
// - A filter or breakdown a totals part cannot answer does not fail the
//   question: the answer covers the other days, and meta.unavailable says
//   which days are missing and why.
// - Time zones: a totals day is the connector's day, [00:00, next 00:00) in the
//   connector's time zone. A raw part reads the exact instants between: from the
//   end of the totals day before it (or the range's start in the project's
//   time zone) to the start of the totals day after it (or the range's end).
//   No hour is counted twice or lost where the parts meet.
// - At the range's edges the project's day and the connector's day can differ
//   (Asia/Kolkata and America/New_York). Raw rows are complete only within
//   the copied days' own hours, so a raw part never reads hours of a
//   connector day that is not copied whole: it stops at the copied days' own
//   start or end, and meta.notes and meta.unavailable name the hours left out
//   (a totals day cannot be split into hours). `rawEdges` works this out,
//   for raw parts here and for plain raw ranges in stats.ts.
// - When the connector has hours of its totals days and its days are not the project's, the range is cut by the
//   connector's days instead (hourParts): each run of raw or totals days
//   reads its exact instants inside the range, a totals run through its
//   hours (`totalsBounds`), so nothing is left out where the kinds meet or
//   at the range's edges.
//
// A compared period is answered the same way, on its own (`separateCompare`
// in stats.ts), when its days are of another kind than the asked range's.

import type { CopyProfile } from "@pragnatics/analytics";
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import type { FilterField } from "./filters.ts";
import { OTHER_PAGE_KEY } from "./filters.ts";
import { type GroupsNeeded, tablesFor } from "./group-tables.ts";
import { dayStart, localTime, planDays } from "./hours.ts";
import {
  checkMetricFilters,
  type MetricFilter,
  type MetricFilterField,
  matchesMetricFilters,
  metricFiltersSql,
  needsFullMetrics,
} from "./metric-filters.ts";
import {
  addDays,
  customRange,
  type DateRange,
  dayText,
  PRESETS,
  type Preset,
  presetRange,
  type Step,
  today,
  type WeekStart,
} from "./range.ts";
import { askedNote, countedNote, fallbackNote, wholeDaysNote } from "./range-visitors.ts";
import {
  eventProperties as anyEventProperties,
  keyEvents as anyKeyEvents,
  overTime as anyOverTime,
  overview as anyOverview,
  topList as anyTop,
  type Breakdown,
  change,
  checkRawHaving,
  type KeyEventsQuery,
  type Meta,
  type Metrics,
  type OverTime,
  type Overview,
  partRankSource,
  type StatsQuery,
  type StatsStores,
  type TopList,
  type TopQuery,
  type TopRow,
  unknownNumbers,
} from "./stats.ts";
import { chartSteps } from "./step-spans.ts";
import { compareText, localeKey, matchSql, orderRows, orderSql, topOrder } from "./top-order.ts";
import {
  askedSteps,
  askRange,
  cutDays,
  exactVisits,
  FIELD_WORDS,
  otherWindowOf,
  resolveTotals,
  retentionKeptFrom,
  storedPeriodVisitors,
  type Totals,
  type TotalsMetrics,
  visitsRanged,
  whoseZone,
} from "./totals.ts";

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

const lastDay = (end: string) => addDays(end, -1);
const nextMonthStart = (d: string) => {
  const [y = 0, m = 1] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};

/** One part of the question, with no compared period. */
const partQuery = <Q extends StatsQuery>(q: Q, p: Part): Q => ({
  ...q,
  range: { from: p.start, to: lastDay(p.end) },
  compare: "none",
  metricFilters: undefined,
  part: true,
  ...(p.bounds ? { bounds: p.bounds } : {}),
  ...(p.totalsBounds ? { totalsBounds: p.totalsBounds } : {}),
  ...(p.wholeDays ? { totalsWhole: true as const } : {}),
});

type Answered<T> =
  | { ok: T }
  | {
      reason: string;
      /** One plain sentence for people (cannotAnswerError), and the fields no stored breakdown has. */
      plain?: string;
      detail?: string;
      fields?: string[];
      rawDays?: string;
    };

/** A part the totals days cannot answer (a plain Error with the reason), or a real failure. */
export async function answerable<T>(run: () => Promise<T>): Promise<Answered<T>> {
  try {
    return { ok: await run() };
  } catch (error) {
    if ((error as Error).constructor !== Error) throw error;
    const e = error as Error & {
      plain?: unknown;
      detail?: unknown;
      fields?: unknown;
      rawDays?: unknown;
    };
    return {
      reason: e.message,
      ...(typeof e.plain === "string" ? { plain: e.plain } : {}),
      ...(typeof e.detail === "string" ? { detail: e.detail } : {}),
      ...(Array.isArray(e.fields) ? { fields: e.fields as string[] } : {}),
      ...(typeof e.rawDays === "string" ? { rawDays: e.rawDays } : {}),
    };
  }
}

/** "9 – 10 Nov 2026", "25 Nov – 5 Dec 2026", "2 Oct 2025 – 24 Nov 2026", "6 Dec 2026". */
export function spanText(start: string, end: string) {
  const [a, b] = [dayText(start), dayText(end)];
  if (start === end) return a;
  if (start.slice(0, 7) === end.slice(0, 7)) return `${a.split(" ")[0]} – ${b}`;
  return start.slice(0, 4) === end.slice(0, 4)
    ? `${a.replace(/ \d{4}$/, "")} – ${b}`
    : `${a} – ${b}`;
}

/**
 * The plain words for days a filter or breakdown leaves out (meta.unavailable
 * reason): the refusal's own sentence, then which days do have it. "GA4's
 * daily reports have no referrers. Referrers show only for days from your
 * BigQuery export (25 Nov – 5 Dec 2026)."
 */
function leftOutPlain(
  a: { reason: string; plain?: string; fields?: string[]; rawDays?: string },
  raw: { start: string; end: string }[],
) {
  if (!a.plain) return a.reason;
  if (!raw.length) return a.plain;
  const days = raw.map((p) => spanText(p.start, p.end)).join(", ");
  const words = (a.fields ?? []).map((f) => FIELD_WORDS[f as FilterField] ?? f);
  const what = words.length
    ? `${words.join(" and ").replace(/^./, (c) => c.toUpperCase())} show`
    : "These show";
  return `${a.plain} ${what} only for ${a.rawDays ? `days from ${a.rawDays} (${days})` : days}.`;
}

/** Every part answered: totals parts may be unavailable, raw parts must answer. */
function answerParts<T>(split: Split, run: (p: Part) => Promise<T>): Promise<Answered<T>[]> {
  return Promise.all(
    split.parts.map((p) =>
      p.days === "totals" ? answerable(() => run(p)) : run(p).then((ok) => ({ ok })),
    ),
  );
}

const oks = <T>(answers: Answered<T>[]) => answers.flatMap((a) => ("ok" in a ? [a.ok] : []));

// ---------------------------------------------------------------------------
// Adding up parts
// ---------------------------------------------------------------------------

type Numbers = Partial<Record<string, unknown>>;

const ADDED = [
  "visits",
  "pageviews",
  "events",
  "engagedVisits",
  "newVisitors",
  "keyEvents",
  "revenue",
  "entries",
  "exits",
] as const;

const sum = (a: unknown, b: unknown) =>
  typeof a === "number" && typeof b === "number" ? a + b : null;

/** The visitors of a part as at least and at most (null at most: unknown). */
function bounds(n: Numbers | null): { lo: number; hi: number | null } {
  if (!n) return { lo: 0, hi: 0 };
  if (typeof n.visitors === "number") return { lo: n.visitors, hi: n.visitors };
  const lo = typeof n.visitorsAtLeast === "number" ? n.visitorsAtLeast : 0;
  const hi = typeof n.visitorsAtMost === "number" ? n.visitorsAtMost : null;
  return { lo, hi };
}

/**
 * A part's visits as at least and at most: exact, or a range when its rows of
 * several pages could count a visit twice (totals.ts, TOTALS_NOTES.split).
 * Null when the part has no visits at all.
 */
function visitBounds(n: Numbers): { lo: number; hi: number | null } | null {
  if (typeof n.visits === "number") return { lo: n.visits, hi: n.visits };
  if (typeof n.visitsAtLeast === "number")
    return { lo: n.visitsAtLeast, hi: typeof n.visitsAtMost === "number" ? n.visitsAtMost : null };
  return null;
}

/**
 * Two parts' numbers together. A part with no row for a value (null) had
 * none of it. Rates and averages are worked out again from the sums. Visits
 * that are a range in one part are a range together (at least and at most
 * added), and the numbers made from visits are then null.
 */
export function addParts<T extends object>(first: T | null, second: T | null): T {
  const a = first as Numbers | null;
  const b = second as Numbers | null;
  if (!a || !b) {
    return { ...(a ?? b ?? {}) } as T;
  }
  const out: Numbers = { ...b };
  for (const key of ADDED)
    if (key in a || key in b) out[key] = key in a && key in b ? sum(a[key], b[key]) : null;
  delete out.visitsAtLeast;
  delete out.visitsAtMost;
  const va = visitBounds(a);
  const vb = visitBounds(b);
  const ranged = "visitsAtLeast" in a || "visitsAtLeast" in b;
  if (ranged && va && vb) {
    out.visits = null;
    out.visitsAtLeast = va.lo + vb.lo;
    out.visitsAtMost = va.hi === null || vb.hi === null ? null : va.hi + vb.hi;
    for (const key of ["engagedVisits", "newVisitors"] as const) if (key in out) out[key] = null;
  }
  const x = bounds(a);
  const y = bounds(b);
  out.visitors = null;
  out.visitorsAtLeast = Math.max(x.lo, y.lo);
  out.visitorsAtMost = x.hi === null || y.hi === null ? null : x.hi + y.hi;
  const visits = typeof out.visits === "number" ? out.visits : null;
  const engaged = typeof out.engagedVisits === "number" ? out.engagedVisits : null;
  const rate = (n: number) => (visits ? Math.round((n / visits) * 1000) / 10 : null);
  if ("pagesPerVisit" in out)
    out.pagesPerVisit =
      visits && typeof out.pageviews === "number"
        ? Math.round((out.pageviews / visits) * 100) / 100
        : null;
  if ("bounceRate" in out)
    out.bounceRate = engaged !== null && visits ? rate(visits - engaged) : null;
  if ("engagementRate" in out)
    out.engagementRate = engaged !== null && visits ? rate(engaged) : null;
  if ("avgVisitDuration" in out) {
    const time = (n: Numbers) =>
      typeof n.avgVisitDuration === "number" && typeof n.visits === "number"
        ? n.avgVisitDuration * n.visits
        : null;
    const ta = time(a);
    const tb = time(b);
    out.avgVisitDuration =
      visits && ta !== null && tb !== null ? Math.round((ta + tb) / visits) : null;
  }
  if (ranged)
    for (const key of ["pagesPerVisit", "bounceRate", "engagementRate", "avgVisitDuration"])
      if (key in out) out[key] = null;
  return out as T;
}

/** The parts' numbers together, in part order. */
const addAll = <T extends object>(list: T[]): T | null =>
  list.reduce<T | null>((acc, x) => (acc ? addParts(acc, x) : { ...x }), null);

/** The currencies of the parts' revenue; more than one means revenue is never added. */
function currencies(metas: Meta[]) {
  return [
    ...new Set(
      metas
        .flatMap((m) => (m.currency ? [m.currency] : (m.pendingCurrencies ?? [])))
        .filter((c): c is string => Boolean(c)),
    ),
  ].sort();
}

/** The note when revenue in different currencies is left out. */
export const currencyNote = (list: string[]) =>
  `revenue is null: these days have revenue in ${list.join(" and ")}, and Pragnatics never adds different currencies.`;

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

const MIXED_NOTE =
  "This range has totals days (the connector's own totals per day) and raw days (one row per pageview). visits, pageviews, events, engaged visits, new visitors, key events and revenue are added across the parts; visitors are never added (a person can be in two parts). The headline visitors are the connector's own number for the whole range when it can give one (a note says which days it covers), and chart steps with totals days its own number for each step; otherwise, and in top list rows, visitors is null with visitorsAtLeast (the biggest part) and visitorsAtMost (all parts together). Rates and averages are worked out from the added numbers.";

/** The project's time zone, the connector and its counting copy's profile (stats.ts, pick). */
export interface Picked {
  tz: string;
  /** The project's own time zone, for notes, when `tz` is another (a chart drawn in GA4's days). */
  projectTz?: string;
  /** The day the project's weeks start on (absent: Monday). */
  weekStart?: WeekStart;
  connector: AnalyticsConnectorRow;
  profile: CopyProfile;
}

/** The whole range as the connector's own days, to read its stored or asked visitors. */
function wholeTotals(q: StatsQuery, range: DateRange, picked: Picked): Totals {
  const totals = picked.profile.totals ?? {
    from: range.start,
    to: range.start,
    firstData: null,
    spans: [],
    numbers: [],
    kinds: {},
    periodKinds: [],
  };
  return resolveTotals(
    { ...q, range: { from: range.start, to: lastDay(range.end) }, compare: "none" },
    picked.connector,
    picked.tz,
    totals,
    picked.weekStart,
    retentionKeptFrom(picked.profile, picked.connector),
    picked.projectTz,
  );
}

/** Where the connector's days and the project's differ, what the visitors cover. */
const zoneNote = (t: Totals, projectTz: string, name = "visitors") =>
  t.tz === projectTz
    ? ""
    : ` The connector's days are in ${t.tz} and ${whoseZone(t, projectTz)} in ${projectTz}: ${name} ${name.includes(" and ") ? "cover" : "covers"} the connector's whole days ${t.range.start} to ${lastDay(t.range.end)}, while the other numbers cover the parts' exact times (meta.parts)${name.includes("visits") ? ", so pagesPerVisit stays null" : ""}.`;

/**
 * The headline visitors of a mixed range: a stored ISO week or month of the
 * connector, else the connector's own number asked for the range. Not exact
 * (the connector cannot answer): the range of the parts stays.
 *
 * Visits that are a range (a totals part's rows of several pages or events:
 * visitsRanged) come from the same question: the connector's own visits of
 * the whole range. Its Data API counts every day, raw or not, so there is no
 * need to ask for the totals parts alone and add the raw parts' visits (a
 * visit is in one day, so that would add up too, but it is more questions for
 * the same number). Raw parts count the export's sessions (`ga_session_id`)
 * that had a matching pageview. With a page or page group filter GA4 is asked
 * for page_view events only, so its visits (and visitors) are the sessions
 * with a page view of a matching page: the same rule. (Without a filter the
 * parts' visits are exact and added, never asked.)
 */
async function wholeVisitors(
  s: StatsStores,
  q: StatsQuery,
  split: Split,
  picked: Picked,
  m: Metrics,
  meta: Meta & { notes: string[] },
) {
  const { notes } = meta;
  const other = otherWindowOf(meta);
  const filters = q.filters ?? [];
  const t = wholeTotals(q, split.range, picked);
  // With hours, the project's exact instants are asked.
  const cover = t.hours && cutDays(t) ? (t.hours.windows[0] ?? null) : null;
  const exact = (v: number) => {
    m.visitors = v;
    delete m.visitorsAtLeast;
    delete m.visitorsAtMost;
  };
  if (m.visitors === null && !cover) {
    const stored = await storedPeriodVisitors(s, t, filters, [{ id: "0", ...split.range }]).catch(
      () => new Map<string, number>(),
    );
    const week = stored.get("0");
    if (week !== undefined) {
      exact(week);
      if (t.tz !== picked.tz) other("visitors");
      notes.push(
        `visitors is the connector's own number for this ISO week or month (its days), stored over raw and totals days alike.${zoneNote(t, picked.tz)}`,
      );
    }
  }
  const visitors = m.visitors === null;
  const visits = visitsRanged(m as unknown as TotalsMetrics);
  if (!visitors && !visits) return;
  const { start, end } = split.range;
  const filtered = filters.length > 0;
  const a = await askRange(s, t, filters, split.range, visits, cover);
  if ("visitors" in a) {
    // The exact hours could not be counted: the connector's whole days answered (askRange).
    const hours = cover && !a.whole;
    // GA4's whole days, or its own days in another time zone: other instants than the range's.
    const elsewhere = !!a.whole || (!hours && t.tz !== picked.tz);
    if (visitors) {
      exact(a.visitors);
      if (elsewhere) other("visitors");
      notes.push(
        a.whole
          ? wholeDaysNote(t.tz, a.whole)
          : hours
            ? askedNote(start, end, picked.tz, filtered, "", "visitors", false)
            : `${askedNote(start, end, t.tz, filtered)}${zoneNote(t, picked.tz)}`,
      );
    }
    if (visits && a.visits !== undefined) {
      exactVisits(m as unknown as TotalsMetrics, a.visits, t.tz === picked.tz || !!hours);
      if (elsewhere) other("visits");
      const n = a.whole
        ? wholeDaysNote(t.tz, a.whole, "", "visits")
        : hours
          ? askedNote(start, end, picked.tz, filtered, "", "visits", false)
          : `${askedNote(start, end, t.tz, filtered, "", "visits")}${zoneNote(t, picked.tz, "visits")}`;
      if (!notes.includes(n)) notes.push(n);
    }
    if (a.countedAt && (visitors || (visits && a.visits !== undefined))) {
      const n = countedNote(a.countedAt, picked.tz);
      if (!notes.includes(n)) notes.push(n);
      meta.countedAt = a.countedAt;
    }
  } else if (!a.quiet) {
    if (visitors) notes.push(fallbackNote(start, end, a.reason));
    if (visits) notes.push(fallbackNote(start, end, a.reason, "", true, "visits"));
  }
}

type MetaPart = NonNullable<Meta["parts"]>[number];

/**
 * The answer's meta: the first raw part's (connector, copy state, time zone),
 * the whole range, every part, and the totals parts' notes.
 */
function mixedMeta(
  split: Split,
  answers: Answered<{ meta: Meta }>[],
): { meta: Meta; clash: boolean } {
  const metas = oks(answers).map((a) => a.meta);
  const raw = metas.find((m) => m.days === "raw") ?? (metas[0] as Meta);
  const parts: MetaPart[] = split.parts.map((p, i) => {
    const a = answers[i] as Answered<{ meta: Meta }>;
    if ("reason" in a)
      return { days: p.days, start: p.start, end: lastDay(p.end), unavailable: a.reason };
    const r = a.ok.meta.range;
    return {
      days: p.days,
      start: r.start,
      end: r.end,
      from: r.from,
      to: r.to,
      timeZone: a.ok.meta.timeZone,
    };
  });
  // Plain words for people (reason), the technical why for the API (detail).
  const rawShown = parts.filter((p) => p.days === "raw" && !p.unavailable);
  const unavailable: NonNullable<Meta["unavailable"]> = parts.flatMap((p, i) => {
    const a = answers[i] as Answered<{ meta: Meta }>;
    if (!p.unavailable || !("reason" in a)) return [];
    const reason = leftOutPlain(a, rawShown);
    return [
      {
        start: p.start,
        end: p.end,
        reason,
        ...(reason !== p.unavailable ? { detail: a.detail ?? p.unavailable } : {}),
      },
    ];
  });
  const edges = leftOutMeta(split.parts.flatMap((p) => p.leftOut ?? []));
  const notes = [MIXED_NOTE];
  const shown = parts.filter((p) => !p.unavailable);
  for (const u of unavailable)
    notes.unshift(
      `Days ${u.start} to ${u.end} are left out of these numbers (they cover ${shown.map((p) => `${p.start} to ${p.end}`).join(", ")}): ${u.reason}${u.detail ? ` Why: ${u.detail}` : ""}`,
    );
  const totals = metas.find((m) => m.days === "totals");
  for (const n of totals?.notes ?? []) notes.push(`Totals days: ${n}`);
  if (totals && totals.timeZone !== raw.timeZone)
    notes.push(
      `Totals days are the connector's days in ${totals.timeZone}; raw days are counted in ${raw.timeZone}. Each raw part reads the exact times between the totals days next to it (parts[].from and parts[].to), so no hour is counted twice or missed.`,
    );
  const money = currencies(metas);
  if (money.length > 1) notes.push(currencyNote(money));
  notes.unshift(...edges.notes);
  unavailable.push(...edges.unavailable);
  const meta: Meta = {
    ...raw,
    days: "mixed",
    range: {
      start: split.range.start,
      end: lastDay(split.range.end),
      from: metas[0]?.range.from ?? raw.range.from,
      to: metas.at(-1)?.range.to ?? raw.range.to,
    },
    parts,
    ...(unavailable.length ? { unavailable } : {}),
    currency: money.length === 1 ? (money[0] as string) : null,
    notes,
  };
  delete meta.otherWindow;
  for (const m of metas) for (const n of m.otherWindow ?? []) otherWindowOf(meta)(n);
  return { meta, clash: money.length > 1 };
}

/** Revenue left out when the parts' currencies differ. */
const noRevenue = <T extends { revenue?: number | null }>(row: T, clash: boolean): T =>
  clash ? { ...row, revenue: null } : row;

// ---------------------------------------------------------------------------
// 1. Overview
// ---------------------------------------------------------------------------

export async function mixedOverview(
  s: StatsStores,
  q: StatsQuery,
  split: Split,
  picked?: Picked,
): Promise<Overview> {
  // Parts never ask the connector for their own visitors: the whole range is
  // asked once below (a part's number would be thrown away).
  const parts = { ...s, rangeVisitors: undefined };
  const answers = await answerParts(split, (p) => anyOverview(parts, partQuery(q, p)));
  const { meta, clash } = mixedMeta(split, answers);
  const current = addAll(oks(answers).map((a) => a.current)) as Metrics;
  // Parts that could not answer (a filter totals days lack) leave days out:
  // then no number for the whole range fits the other numbers. Hours left out
  // at the range's edges (two time zones) do not stop it: the note says which
  // days GA4's number covers.
  if (
    picked &&
    q.metricPages === undefined &&
    (current.visitors === null || visitsRanged(current as unknown as TotalsMetrics)) &&
    !meta.parts?.some((p) => p.unavailable)
  ) {
    meta.notes ??= [];
    await wholeVisitors(s, q, split, picked, current, meta as Meta & { notes: string[] });
  }
  return { meta, current: noRevenue(current, clash) };
}

// ---------------------------------------------------------------------------
// 2. Over time
// ---------------------------------------------------------------------------

export async function mixedOverTime(
  s: StatsStores,
  q: StatsQuery & { step?: Step },
  split: Split,
  picked?: Picked,
): Promise<OverTime> {
  const fallback = (() => {
    const days =
      (Date.parse(`${split.range.end}T00:00:00Z`) - Date.parse(`${split.range.start}T00:00:00Z`)) /
      86_400_000;
    return days <= 90 ? "day" : days <= 366 ? "week" : "month";
  })();
  const step: Step = q.step ?? fallback;
  // Parts never ask the connector for their steps' visitors: the steps still
  // without them are asked once below, over the whole range (a step in two
  // parts is asked whole).
  const parts = { ...s, rangeVisitors: undefined };
  const answers = await answerParts(split, (p) => anyOverTime(parts, { ...partQuery(q, p), step }));
  const { meta, clash } = mixedMeta(split, answers);
  // A step in two parts (a week across a switch, or a day where the parts
  // meet in two time zones) is one point with both parts added.
  const points = new Map<string, Metrics>();
  const joined = new Set<string>();
  for (const a of oks(answers))
    for (const p of a.points) {
      const there = points.get(p.time);
      if (there) joined.add(p.time);
      points.set(p.time, there ? addParts<Metrics>(there, p.current) : p.current);
    }
  // A whole ISO week or month in two parts: the connector's own stored number.
  const hourly = split.parts.some((p) => p.totalsBounds);
  if (
    picked &&
    q.metricPages === undefined &&
    !hourly &&
    (step === "week" || step === "month") &&
    !meta.parts?.some((p) => p.unavailable)
  ) {
    const t = wholeTotals(q, split.range, picked);
    const whole = [...joined].flatMap((time) => {
      const start = time.slice(0, 10);
      const end = step === "week" ? addDays(start, 7) : nextMonthStart(start);
      return start >= split.range.start && end <= split.range.end ? [{ id: time, start, end }] : [];
    });
    const stored = whole.length
      ? await storedPeriodVisitors(s, t, q.filters ?? [], whole).catch(() => new Map())
      : new Map<string, number>();
    for (const [time, visitors] of stored) {
      const m = points.get(time);
      if (!m) continue;
      m.visitors = visitors;
      delete m.visitorsAtLeast;
      delete m.visitorsAtMost;
      if (t.tz !== picked.tz) otherWindowOf(meta)("visitors");
    }
    if (stored.size)
      meta.notes?.push(
        `Chart steps that are a whole ISO week or month with both kinds of days use the connector's own visitors for that week or month (its days, in ${t.tz}).`,
      );
  }
  // Steps still without exact visitors (totals days, or both kinds): the
  // connector's own number for each step's days. Steps on raw days only are
  // counted exactly from single visits and keep their count. Not when a part
  // could not answer: its days are left out of the other numbers.
  if (
    picked &&
    q.metricPages === undefined &&
    step !== "hour" &&
    !meta.parts?.some((p) => p.unavailable)
  ) {
    const t = wholeTotals(q, split.range, picked);
    meta.notes ??= [];
    const before = meta.notes.length;
    const visitsAsked = [...points.values()].some((m) =>
      visitsRanged(m as unknown as TotalsMetrics),
    );
    await askedSteps(
      s,
      t,
      q.filters ?? [],
      step,
      [
        {
          steps: [...points].map(([time, m]) => ({
            first: time.slice(0, 10),
            m: m as unknown as TotalsMetrics,
          })),
          range: split.range,
          what: "",
          ...(hourly && t.hours ? { windows: stepWindows([...points.keys()], step, t) } : {}),
          other: otherWindowOf(meta),
        },
      ],
      meta.notes,
      t.tz === picked.tz || hourly,
      (at) => {
        if (!meta.countedAt || at < meta.countedAt) meta.countedAt = at;
      },
    );
    const zone = hourly
      ? ""
      : zoneNote(t, picked.tz, visitsAsked ? "visitors and visits" : "visitors");
    if (zone && meta.notes.length > before) {
      meta.notes[before] += zone;
      // The steps' visitors (and visits) cover the connector's own days, in another time zone.
      otherWindowOf(meta)("visitors");
      if (visitsAsked) otherWindowOf(meta)("visits");
    }
  }
  // A step where two parts in two time zones meet (the old rule, without
  // hours) holds a piece of a step of each zone: a day is then blank, never
  // drawn as one day; a week or month off by less than a day is drawn, its
  // number the exact count of its instants (points[].seam names them). A
  // step a left-out part cuts is blank too. The answer's totals are counted
  // apart and keep every hour.
  const chart = chartSteps({ meta, step, points: [...points].map(([time]) => ({ time })) });
  const kinds = new Map(chart.map((x) => [x.time, x]));
  const list = (kind: string) =>
    chart.filter((x) => x.kind === kind).map((x) => x.time.slice(0, 10));
  const steps = (days: string[], one: string, many: string) =>
    `${days.length > 1 ? "Chart steps" : "Chart step"} ${days.join(", ")} ${days.length > 1 ? many : one}`;
  // The days counted: the project's, or a tool compare chart's in GA4's days.
  const ours = `${picked?.projectTz && picked.projectTz !== picked.tz ? "the chart's" : "the project's"} days`;
  const blankSeams = list("blankSeam");
  const seams = list("seam");
  const gaps = list("gap");
  if (blankSeams.length || seams.length || gaps.length) meta.notes ??= [];
  if (blankSeams.length)
    meta.notes?.push(
      `${steps(blankSeams, "has", "have")} no numbers: the connector's days and ${ours} meet there in two time zones, so ${blankSeams.length > 1 ? "they cover" : "it covers"} more or less than one step.`,
    );
  if (seams.length)
    meta.notes?.push(
      `${steps(seams, "counts", "count")} exactly the instants in points[].seam: the connector's days and ${ours} meet there in two time zones, so ${seams.length > 1 ? "they cover" : "it covers"} a few hours more or less than one step.`,
    );
  if (gaps.length)
    meta.notes?.push(
      `${steps(gaps, "has", "have")} no numbers: part of ${gaps.length > 1 ? "them is" : "it is"} left out of this answer.`,
    );
  return {
    meta,
    step,
    points: [...points].map(([time, current]) => {
      const x = kinds.get(time);
      const blank = x?.kind === "blankSeam" || x?.kind === "gap";
      return {
        time,
        current: blank ? unknownNumbers(current) : noRevenue(current, clash),
        ...(x?.seam ? { seam: x.seam } : {}),
      };
    }),
  };
}

/** Each chart step's exact instants in the project's time zone, inside the range (ISO). */
function stepWindows(times: string[], step: Step, t: Totals) {
  const h = t.hours;
  const w = h?.windows[0];
  if (!h || !w) return {};
  return Object.fromEntries(
    times.flatMap((time) => {
      const start = time.slice(0, 10);
      const end =
        step === "day"
          ? addDays(start, 1)
          : step === "week"
            ? addDays(start, 7)
            : nextMonthStart(start);
      const from = Math.max(dayStart(start, h.ptz), w.from);
      const to = Math.min(dayStart(end, h.ptz), w.to);
      return from < to
        ? [[start, { from: new Date(from).toISOString(), to: new Date(to).toISOString() }]]
        : [];
    }),
  );
}

// ---------------------------------------------------------------------------
// 3. Top lists
// ---------------------------------------------------------------------------

const rank = (r: TopRow) => r.pageviews ?? r.events ?? r.visits ?? 0;

/**
 * A top list over raw and totals days: every value of the whole range ranked,
 * searched, sorted and paged in one query on the counting copy, over every
 * part's values (partRankSource) added up as addParts adds them; then the
 * shown values alone are counted in each part and their rows added up. So
 * any number of values (500,000 pages) ranks as one list, and only the shown
 * rows are read in full. Groups and event properties (a few values, counted
 * in memory on raw days anyway) add up every row of each part instead.
 */
const MIXED_METRIC_LABELS: Record<MetricFilterField, string> = {
  pageviews: "pageviews",
  visitors: "visitors",
  visits: "visits",
  bounceRate: "bounce rate",
  avgVisitDuration: "visit duration",
};

function assertMixedMetricsAvailable(
  ranked: { source: { missingMetrics?: MetricFilterField[] } }[],
  filters: readonly MetricFilter[],
) {
  for (const f of filters) {
    if (ranked.some(({ source }) => source.missingMetrics?.includes(f.metric))) {
      const msg = `Daily totals in this range don't have ${MIXED_METRIC_LABELS[f.metric]} for this breakdown. Filter by views or narrow the date range.`;
      throw Object.assign(new Error(msg), { plain: msg });
    }
  }
}

export async function mixedTop(s: StatsStores, q: TopQuery, split: Split): Promise<TopList> {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 10), 1), 1000);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  if (q.by === "group" || q.by === "property") return mixedTopInMemory(s, q, split, limit, offset);
  const order = topOrder(q);
  const having = q.having ?? [];
  checkMetricFilters(having);
  checkRawHaving(q.by as Breakdown, having);
  if (having.some((f) => f.metric === "visitors"))
    throw Object.assign(
      new Error(
        "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      ),
      {
        plain:
          "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      },
    );
  // Ranking by another number than pageviews, visitors or the name counts every number.
  const full =
    (!!order.sort && !["value", "visitors", "pageviews"].includes(order.sort)) ||
    needsFullMetrics(having);
  const one = (p: Part): TopQuery => ({
    ...partQuery(q, p),
    search: undefined,
    sort: undefined,
    dir: undefined,
    having: undefined,
  });
  const sources = await Promise.all(
    split.parts.map((p) =>
      p.days === "totals"
        ? answerable(() => partRankSource(s, one(p), full))
        : partRankSource(s, one(p), full).then((ok) => ({ ok })),
    ),
  );
  const ranked = sources.flatMap((a, i) => ("ok" in a ? [{ part: i, source: a.ok }] : []));
  const first = ranked[0]?.source;
  if (!first) throw new Error("No part of the range can answer this question");
  assertMixedMetricsAvailable(ranked, having);
  const known = (col: string) =>
    sql.raw(`case when count(*) = count(${col}) then sum(${col}) end as ${col}`);
  // A missing value is null in raw rows and '' in GA4's daily totals: one
  // "(none)"/"Unknown" row, as its filter ("no value") matches both.
  const union = sql.join(
    ranked.map(
      ({
        part,
        source,
      }) => sql`select ${sql.raw(String(part))} as part, nullif(key::varchar, '') as key,
        visitors::double as visitors, visits::double as visits, pageviews::double as pageviews,
        events::double as events, engaged::double as engaged, totaltime::double as totaltime,
        entries::double as entries, exits::double as exits, new_visitors::double as new_visitors,
        key_events::double as key_events, revenue::double as revenue,
        coalesce(is_split, false) as is_split
      from (${source.sql}) z`,
    ),
    sql` union all `,
  );
  const tables = await tablesFor(
    s,
    q.projectId,
    first.preview,
    ranked.reduce<GroupsNeeded>((a, { source: { groups: b } }) => {
      if (a === true || b === true) return true;
      if (!b) return a;
      return [...new Set([...(a || []), ...b])];
    }, false),
    first.metricPages,
  );
  const ranges = ranked.flatMap(({ source }) => source.ranges ?? []);
  const wantsVisitMetric = having.some(
    (f) => f.metric === "visits" || f.metric === "bounceRate" || f.metric === "avgVisitDuration",
  );
  if (wantsVisitMetric) {
    const [check] = await s.analytics.query<{ split_visits: boolean }>(
      first.connectorId,
      sql`select coalesce(bool_or(x.is_split), false) as split_visits from (
          select key, bool_or(is_split) as is_split from (${union}) u group by key
        ) x
        where ${matchSql(q.by, order.search, q.values, sql.raw("x.key"))}`,
      { ranges, tables },
    );
    if (check?.split_visits) {
      const msg =
        "Visits aren't exact here because daily totals count multi-page visits on each page. Filter by views instead.";
      throw Object.assign(new Error(msg), { plain: msg });
    }
  }
  const shownRows = await s.analytics.query<{ key: string | null; parts: string }>(
    first.connectorId,
    sql`select x.key, x.parts from (
        select key, string_agg(distinct part::varchar, ',') as parts,
          case when count(*) = 1 then max(visitors) end as visitors,
          ${known("visits")}, ${known("pageviews")}, ${known("events")}, ${known("engaged")},
          ${known("totaltime")}, ${known("entries")}, ${known("exits")},
          ${known("new_visitors")}, ${known("key_events")}, ${known("revenue")}
        from (${union}) u group by key
      ) x
      where ${matchSql(q.by, order.search, q.values, sql.raw("x.key"))}
        and ${metricFiltersSql(having, mixedSortSql)}
      order by ${orderSql(order, mixedSortSql, [
        sql`coalesce(x.pageviews, x.events, x.visits, 0) desc`,
        localeKey(sql.raw("x.key")),
        sql`x.key nulls first`,
      ])}
      limit ${limit + 1} offset ${offset}`,
    {
      // Raw parts read their own days; totals rows are not split by day.
      ranges,
      tables,
    },
  );
  const shown = shownRows.slice(0, limit);
  // Each part counts only the shown values it has.
  const has = shown.map((r) => new Set(r.parts.split(",").map(Number)));
  const answers = await Promise.all(
    split.parts.map((p, i) => {
      const values = shown.filter((_, j) => has[j]?.has(i)).map((r) => r.key);
      const run = () =>
        anyTop(s, { ...one(p), values, limit: Math.max(values.length, 1), offset: 0 });
      return p.days === "totals" ? answerable(run) : run().then((ok) => ({ ok }));
    }),
  );
  const { meta, clash } = mixedMeta(split, answers);
  const rows = new Map<string | null, TopRow>();
  for (const a of oks(answers))
    for (const r of a.rows) {
      const there = rows.get(r.value);
      rows.set(r.value, there ? addParts<TopRow>(there, r) : { ...r });
    }
  return {
    meta,
    by: q.by,
    rows: shown.flatMap((r) => {
      const row = rows.get(r.key);
      return row ? [noRevenue(row, clash)] : [];
    }),
    more: shownRows.length > limit,
  };
}

/** SQL: a mixed top list row's field (addParts' numbers), from mixedTop's added-up columns. */
function mixedSortSql(field: string): SQL | null {
  const rate = (n: string) =>
    sql.raw(
      `case when x.engaged is not null and x.visits <> 0 then round((${n}) / x.visits * 1000) / 10 end`,
    );
  switch (field) {
    case "value":
      return sql.raw("x.key");
    case "visitors":
    case "visits":
    case "pageviews":
    case "events":
    case "entries":
    case "exits":
    case "revenue":
      return sql.raw(`x.${field}`);
    case "newVisitors":
      return sql.raw("x.new_visitors");
    case "keyEvents":
      return sql.raw("x.key_events");
    case "engagedVisits":
      return sql.raw("x.engaged");
    case "bounceRate":
      return rate("x.visits - x.engaged");
    case "engagementRate":
      return rate("x.engaged");
    case "avgVisitDuration":
      return sql.raw(
        "case when x.totaltime is not null and x.visits <> 0 then round(x.totaltime / x.visits) end",
      );
    default:
      return null;
  }
}

/** mixedTop for groups and event properties: every row of each part, added up and paged here. */
async function mixedTopInMemory(
  s: StatsStores,
  q: TopQuery,
  split: Split,
  limit: number,
  offset: number,
): Promise<TopList> {
  const having = q.having ?? [];
  checkMetricFilters(having);
  checkRawHaving(q.by as Breakdown, having);
  if (having.some((f) => f.metric === "visitors"))
    throw Object.assign(
      new Error(
        "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      ),
      {
        plain:
          "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      },
    );
  const answers = await answerParts(split, (p) =>
    anyTop(s, { ...partQuery(q, p), having: undefined, all: true }),
  );
  const { meta, clash } = mixedMeta(split, answers);
  const rows = new Map<string | null, TopRow>();
  for (const a of oks(answers))
    for (const r of a.rows) {
      const there = rows.get(r.value);
      rows.set(r.value, there ? addParts<TopRow>(there, r) : { ...r });
    }
  if (
    having.some((f) => f.metric === "visits") &&
    [...rows.values()].some((r) => r.visits === null)
  ) {
    const msg =
      "Daily totals don't have exact visits per page group because visits can span multiple pages. Filter by views instead.";
    throw Object.assign(new Error(msg), { plain: msg });
  }
  // Each part was searched and sorted the same way; the sums are sorted again.
  const merged = orderRows(
    [...rows.values()].filter((r) => matchesMetricFilters(r, having)),
    topOrder(q),
    (a, b) => rank(b) - rank(a) || compareText(String(a.value), String(b.value)),
  );
  return {
    meta,
    by: q.by,
    rows: merged.slice(offset, offset + limit).map((r) => noRevenue(r, clash)),
    more: merged.length > offset + limit,
  };
}

/**
 * Page keys matching whole-dashboard performance filters (`metricFilters`)
 * across a mixed range's raw and totals parts.
 */
export async function mixedMatchingPages(
  s: StatsStores,
  q: StatsQuery,
  split: Split,
  metricFilters: readonly MetricFilter[],
): Promise<string[]> {
  checkMetricFilters(metricFilters);
  if (metricFilters.some((f) => f.metric === "visitors"))
    throw Object.assign(
      new Error(
        "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      ),
      {
        plain:
          "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      },
    );
  const full = needsFullMetrics(metricFilters);
  const one = (p: Part): TopQuery => ({
    ...partQuery(q, p),
    by: "page",
    search: undefined,
    sort: undefined,
    dir: undefined,
    having: undefined,
  });
  const sources = await Promise.all(
    split.parts.map((p) =>
      p.days === "totals"
        ? answerable(() => partRankSource(s, one(p), full))
        : partRankSource(s, one(p), full).then((ok) => ({ ok })),
    ),
  );
  const ranked = sources.flatMap((a, i) => ("ok" in a ? [{ part: i, source: a.ok }] : []));
  const first = ranked[0]?.source;
  if (!first) throw new Error("No part of the range can answer this question");
  assertMixedMetricsAvailable(ranked, metricFilters);
  const known = (col: string) =>
    sql.raw(`case when count(*) = count(${col}) then sum(${col}) end as ${col}`);
  const union = sql.join(
    ranked.map(
      ({ part, source }) => sql`select ${sql.raw(String(part))} as part,
        nullif(key::varchar, '') as key, visitors::double as visitors, visits::double as visits,
        pageviews::double as pageviews, events::double as events, engaged::double as engaged,
        totaltime::double as totaltime, entries::double as entries, exits::double as exits,
        new_visitors::double as new_visitors, key_events::double as key_events,
        revenue::double as revenue, coalesce(is_split, false) as is_split
      from (${source.sql}) z`,
    ),
    sql` union all `,
  );
  const wantsVisitMetric = metricFilters.some(
    (f) => f.metric === "visits" || f.metric === "bounceRate" || f.metric === "avgVisitDuration",
  );
  const rows = await s.analytics.query<{
    key: string | null;
    matched: boolean;
    split_visits: boolean;
  }>(
    first.connectorId,
    sql`select x.key,
        (${metricFiltersSql(metricFilters, mixedSortSql)}) as matched,
        x.is_split as split_visits
      from (
        select key,
          case when count(*) = 1 then max(visitors) end as visitors,
          ${known("visits")}, ${known("pageviews")}, ${known("events")}, ${known("engaged")},
          ${known("totaltime")}, ${known("entries")}, ${known("exits")},
          ${known("new_visitors")}, ${known("key_events")}, ${known("revenue")},
          bool_or(is_split) as is_split
        from (${union}) u group by key
      ) x
      where x.key is not null and x.key <> ${OTHER_PAGE_KEY}
        and ((${metricFiltersSql(metricFilters, mixedSortSql)})${wantsVisitMetric ? sql` or x.is_split` : sql``})`,
    {
      ranges: ranked.flatMap(({ source }) => source.ranges ?? []),
      tables: await tablesFor(
        s,
        q.projectId,
        first.preview,
        ranked.reduce<GroupsNeeded>((a, { source: { groups: b } }) => {
          if (a === true || b === true) return true;
          if (!b) return a;
          return [...new Set([...(a || []), ...b])];
        }, false),
      ),
    },
  );
  if (wantsVisitMetric && rows.some((r) => r.split_visits)) {
    const msg =
      "Visits aren't exact here because daily totals count multi-page visits on each page. Filter by views instead.";
    throw Object.assign(new Error(msg), { plain: msg });
  }
  return rows
    .filter((r) => r.matched)
    .map((r) => r.key)
    .filter((k): k is string => k !== null);
}

// ---------------------------------------------------------------------------
// 4. Events and key events
// ---------------------------------------------------------------------------

interface PropertiesAnswer {
  meta: Meta;
  event: string;
  properties: { key: string; events: number }[];
}

export async function mixedEventProperties(
  s: StatsStores,
  q: StatsQuery & { event: string },
  split: Split,
): Promise<PropertiesAnswer> {
  const reason =
    "Totals days have event counts by name only, with no event properties (top by=event, or key_events).";
  const answers: Answered<PropertiesAnswer>[] = await Promise.all(
    split.parts.map(async (p) =>
      p.days === "totals"
        ? { reason }
        : { ok: (await anyEventProperties(s, partQuery(q, p))) as PropertiesAnswer },
    ),
  );
  const keys = new Map<string, number>();
  for (const a of oks(answers))
    for (const p of a.properties) keys.set(p.key, (keys.get(p.key) ?? 0) + p.events);
  return {
    meta: mixedMeta(split, answers).meta,
    event: q.event,
    properties: [...keys]
      .map(([key, events]) => ({ key, events }))
      .sort((a, b) => b.events - a.events || compareText(a.key, b.key)),
  };
}

type KeyEventRow = {
  event: string | null;
  keyEvents: number | null;
  events: number | null;
  visitors: number | null;
  visitorsAtLeast?: number;
  visitorsAtMost?: number | null;
  revenue: number | null;
};

interface KeyEventsAnswer {
  meta: Meta;
  rows: KeyEventRow[];
  days: { date: string; keyEvents: number | null }[];
  more: boolean;
}

export async function mixedKeyEvents(
  s: StatsStores,
  q: KeyEventsQuery,
  split: Split,
): Promise<KeyEventsAnswer> {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 1000);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  // Every key event of each part (they are counted in memory on both kinds of days).
  const answers = await answerParts(
    split,
    async (p) => (await anyKeyEvents(s, { ...partQuery(q, p), all: true })) as KeyEventsAnswer,
  );
  const { meta, clash } = mixedMeta(split, answers);
  const rows = new Map<string | null, KeyEventRow>();
  const add = (r: KeyEventRow) => {
    const there = rows.get(r.event);
    if (!there) return rows.set(r.event, { ...r });
    const x = bounds(there);
    const y = bounds(r);
    rows.set(r.event, {
      event: r.event,
      keyEvents: sum(there.keyEvents, r.keyEvents),
      events: sum(there.events, r.events),
      visitors: null,
      visitorsAtLeast: Math.max(x.lo, y.lo),
      visitorsAtMost: x.hi === null || y.hi === null ? null : x.hi + y.hi,
      revenue:
        there.revenue === null && r.revenue === null
          ? null
          : sum(there.revenue ?? 0, r.revenue ?? 0),
    });
  };
  for (const a of oks(answers)) for (const r of a.rows) add(r);
  const merged = [...rows.values()].sort(
    (a, b) =>
      (b.keyEvents ?? 0) - (a.keyEvents ?? 0) ||
      (b.events ?? 0) - (a.events ?? 0) ||
      compareText(String(a.event), String(b.event)),
  );
  // A day where two parts meet (two time zones) is one day.
  const days = new Map<string, number | null>();
  for (const a of oks(answers))
    for (const d of a.days)
      days.set(d.date, days.has(d.date) ? sum(days.get(d.date), d.keyEvents) : d.keyEvents);
  return {
    meta,
    rows: merged.slice(offset, offset + limit).map((r) => noRevenue(r, clash)),
    days: [...days].map(([date, keyEvents]) => ({ date, keyEvents })),
    more: merged.length > offset + limit,
  };
}

// ---------------------------------------------------------------------------
// 5. A compared period answered on its own
// ---------------------------------------------------------------------------

/**
 * The compared period's meta and notes, added to the asked range's answer.
 * Revenue in two currencies has no change.
 */
function comparedMeta(now: Meta, before: Answered<{ meta: Meta }>): Meta {
  const notes = [...(now.notes ?? [])];
  if ("reason" in before) {
    notes.unshift(`The compared period cannot be answered for this question: ${before.reason}`);
    return { ...now, notes };
  }
  const b = before.ok.meta;
  notes.push(
    `The compared period (${b.range.start} to ${b.range.end}) has ${b.days} days, answered on its own.`,
  );
  for (const n of b.notes ?? []) if (!notes.includes(n)) notes.push(`Compared period: ${n}`);
  if (now.currency && b.currency && now.currency !== b.currency)
    notes.push(
      `The change in revenue is null: the asked period's revenue is in ${now.currency} and the compared period's in ${b.currency}.`,
    );
  // Days (or hours) the compared period leaves out, marked as its own.
  const unavailable = [
    ...(now.unavailable ?? []),
    ...(b.unavailable ?? []).map((u) => ({
      ...u,
      reason: `Compared period: ${u.reason}`,
      ...(u.detail ? { detail: `Compared period, ${u.detail}` } : {}),
    })),
  ];
  return { ...now, previous: b.range, notes, ...(unavailable.length ? { unavailable } : {}) };
}

const revenueComparable = (now: Meta, before: Meta) =>
  !(now.currency && before.currency && now.currency !== before.currency);

export function joinOverview(now: Overview, before: Answered<Overview>): Overview {
  const meta = comparedMeta(now.meta, before);
  if ("reason" in before) return { ...now, meta };
  const changes = change(now.current, before.ok.current);
  if (!revenueComparable(now.meta, before.ok.meta)) changes.revenue = null;
  return { meta, current: now.current, previous: before.ok.current, change: changes };
}

export function joinOverTime(now: OverTime, before: Answered<OverTime>): OverTime {
  const meta = comparedMeta(now.meta, before);
  if ("reason" in before) return { ...now, meta };
  // Compared steps line up by position.
  return {
    meta,
    step: now.step,
    points: now.points.map((p, i) => {
      const was = before.ok.points[i];
      if (!was) return p;
      return {
        ...p,
        previousTime: was.time,
        previous: was.current,
        ...(was.seam ? { previousSeam: was.seam } : {}),
      };
    }),
  };
}

export function joinTop(now: TopList, before: Answered<TopList>): TopList {
  const meta = comparedMeta(now.meta, before);
  if ("reason" in before) return { ...now, meta };
  const comparable = revenueComparable(now.meta, before.ok.meta);
  const earlier = new Map(before.ok.rows.map((r) => [r.value, r]));
  const rows = now.rows.map((row) => {
    const {
      value: _v,
      previous: _p,
      change: _c,
      ...was
    } = earlier.get(row.value) ??
    (Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, typeof v === "number" ? 0 : v]),
    ) as unknown as TopRow);
    const { value: _w, previous: _q, change: _d, ...current } = row;
    const changes = change(current, was);
    if (!comparable) changes.revenue = null;
    return { ...row, previous: was, change: changes };
  });
  return { ...now, meta, rows };
}
