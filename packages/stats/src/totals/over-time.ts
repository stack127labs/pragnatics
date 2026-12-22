import { sql } from "drizzle-orm";
import { checkFilters } from "../filters.ts";
import {
  dayStart,
  hourKindOf,
  hourLabel,
  hoursOf,
  ownDayOf,
  type TotalsHours,
  type Window,
} from "../hours.ts";
import {
  addDays,
  autoStep,
  type DateRange,
  type Step,
  startOfWeek,
  today,
  type WeekStart,
  weekShiftDays,
} from "../range.ts";
import type { StatsQuery, StatsStores } from "../stats.ts";
import { askedSteps, exactOf } from "./asked.ts";
import { type Breakdown, choose, numbersOf } from "./breakdowns.ts";
import { isoOf, later, nextMonth, sooner } from "./dates.ts";
import { meta, missingOf, otherWindowOf, sourceNote, splitNote } from "./meta.ts";
import { ga4Counted, metricsOf, newNote, newUnknown } from "./metrics.ts";
import { connectorZoneOn } from "./property-changes.ts";
import { type Totals, totalsDaysAre } from "./question.ts";
import { counted, planOf, ROWS } from "./rows.ts";
import { readOr, sums, UNKNOWN, unreadEventDays } from "./sums.ts";
import { boundsBefore, periodVisitors, usersOf, visitorBook, widened } from "./visitors.ts";

// ---------------------------------------------------------------------------
// 2. Over time
// ---------------------------------------------------------------------------

/** A day's step, in SQL: weeks start on the project's week start. */
const stepSql = (step: Exclude<Step, "hour">, weekStart: WeekStart) => {
  if (step === "day") return "date";
  if (step === "month") return "date_trunc('month', date)::date";
  const shift = weekShiftDays(weekStart);
  return shift
    ? `(date_trunc('week', date + ${shift}) - interval '${shift} days')::date`
    : "date_trunc('week', date)::date";
};
const STEPS_OF_TOTALS: Exclude<Step, "hour">[] = ["day", "week", "month"];

/** The first day of each step in [start, end). */
function buckets(range: DateRange, step: Exclude<Step, "hour">, weekStart: WeekStart) {
  const out: string[] = [];
  let d =
    step === "day"
      ? range.start
      : step === "week"
        ? startOfWeek(range.start, weekStart)
        : `${range.start.slice(0, 7)}-01`;
  while (d < range.end) {
    out.push(d);
    d = step === "day" ? addDays(d, 1) : step === "week" ? addDays(d, 7) : nextMonth(d);
  }
  return out;
}

/**
 * A chart of the project's hours on totals days: from the connector's hours only. An hour of a connector day whose
 * hours are not copied yet is unknown (every number null).
 */
async function hourlyOverTime(s: StatsStores, q: StatsQuery, t0: Totals) {
  const filters = q.filters ?? [];
  checkFilters(filters);
  const b = choose(
    t0,
    filters.map((f) => f.field),
  );
  const t: Totals = { ...t0, hours: { ...(t0.hours as TotalsHours), cuts: "all" } };
  const h = t.hours as TotalsHours;
  const plan = planOf(t, b);
  const as = sql.raw(ROWS);
  const key = sql`strftime(${as}.starts_at at time zone ${h.ptz}, '%Y-%m-%dT%H:00') || '|' || date_diff('minute', ${as}.starts_at at time zone 'UTC', ${as}.starts_at at time zone ${h.ptz})::varchar`;
  const [rows, m, unread, sent] = await Promise.all([
    sums(s, t, b, filters, key, [], false),
    meta(s, t, b, missingOf(t, b)),
    unreadEventDays(s, t, b),
    hoursSentUntil(s, t, b),
  ]);
  const has = numbersOf(t.profile, b);
  const zoneOn = connectorZoneOn(t.connector);
  const point = (p: number, x: { key: string; from: number; to: number }) => {
    const day = ownDayOf(x.from, zoneOn, t.tz);
    const open =
      plan.left.some((l) => l.period === p && l.from < x.to && l.to > x.from) ||
      unread.includes(day) ||
      // An hour of a day still coming in, after the last hour the connector sent.
      notSentYet(x, sent, zoneOn, t.tz);
    const row = rows.find((r) => r.period === p && r.key === x.key);
    const date = x.key.slice(0, 10);
    return metricsOf(
      open ? { period: p, key: x.key, ...UNKNOWN } : row,
      has,
      undefined,
      newUnknown(t, b, { start: date, end: addDays(date, 1) }),
    );
  };
  const times = h.windows[0] ? hoursOf(h.windows[0], h.ptz) : [];
  const prevTimes = t.prev && h.windows[1] ? hoursOf(h.windows[1], h.ptz) : [];
  splitNote(m, rows);
  const points = times.map((x, i) => {
    const before = prevTimes[i];
    return {
      time: hourLabel(x.key),
      current: point(0, x),
      ...(before ? { previousTime: hourLabel(before.key), previous: point(1, before) } : {}),
    };
  });
  const windows = (list: typeof times) =>
    Object.fromEntries(list.map((x) => [x.key, { from: isoOf(x.from), to: isoOf(x.to) }]));
  await askedSteps(
    s,
    t,
    filters,
    "hour",
    [
      {
        steps: points.map((p, i) => ({ first: times[i]?.key as string, m: p.current })),
        range: t.range,
        what: "",
        windows: windows(times),
        other: otherWindowOf(m),
      },
      ...(t.prev && prevTimes.length
        ? [
            {
              steps: points.flatMap((p, i) =>
                p.previous ? [{ first: prevTimes[i]?.key as string, m: p.previous }] : [],
              ),
              range: t.prev,
              what: "Compared period: ",
              windows: windows(prevTimes),
            },
          ]
        : []),
    ],
    m.notes,
  );
  return { meta: m, step: "hour" as const, points };
}

/**
 * Whether part of a project hour [from, to) is after the last hour the
 * connector sent of its day. Each of the connector's days the hour touches is
 * checked for its own part only: a project hour can cross the connector's
 * midnight (time zones apart by a part of an hour), and the part after that
 * midnight belongs to the next day, not to hours of the earlier day not sent.
 */
export function notSentYet(
  x: { from: number; to: number },
  sent: Map<string, number>,
  zoneOn: (day: string) => string,
  tz: string,
) {
  let from = x.from;
  while (from < x.to) {
    const day = ownDayOf(from, zoneOn, tz);
    const next = addDays(day, 1);
    const end = Math.min(x.to, firstInstantOf(next, zoneOn(next)));
    // A day that ends at or before `from` (never with a real zone): stop.
    if (end <= from) break;
    const until = sent.get(day);
    if (until !== undefined && end > until) return true;
    from = end;
  }
  return false;
}

/**
 * The first instant of a day in a zone: its midnight, or, when the clocks
 * jump past midnight (America/Santiago in early September: 23:59 is followed
 * by 01:00), the moment of the jump. dayStart then gives an hour of the day
 * before.
 */
export function firstInstantOf(day: string, zone: string) {
  let lo = dayStart(day, zone);
  if (today(zone, new Date(lo)) >= day) return lo;
  // The jump is within a few hours after it, on a whole minute.
  let hi = lo + 3 * 3_600_000;
  while (hi - lo > 60_000) {
    const mid = lo + Math.floor((hi - lo) / 120_000) * 60_000;
    if (today(zone, new Date(mid)) >= day) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * For each of the connector's days that is not final yet: the end (ms) of the
 * last of its hours the connector sent, of the answer's kind. The connector
 * sends a day's hours as they pass, hours late, so a later hour of that day
 * is not in yet: unknown, not 0. Final days are whole (an hour without rows
 * had nothing).
 */
async function hoursSentUntil(s: StatsStores, t: Totals, b: Breakdown) {
  const rows = await counted<{ day: string; until: string | null }>(
    s,
    t,
    sql`select h.date::varchar as day,
        epoch_ms(max(h.starts_at + h.minutes * interval '1 minute'))::varchar as until
      from totals_hours h
      where h.kind = ${hourKindOf(b.kind)} and h.date not in (
        select start from totals_day_state where period = 'day' and kind = 'site' and final)
      group by 1`,
    false,
  );
  return new Map(rows.flatMap((r) => (r.until ? [[r.day, Number(r.until)] as const] : [])));
}

/**
 * Whether every hour of the asked days has hours copied (an hourly chart
 * would have none of them unknown). The automatic step of a short range is
 * hours only then; else days, as before hours existed.
 */
function hoursKnown(t: Totals, q: StatsQuery) {
  try {
    const b = choose(
      t,
      (q.filters ?? []).map((f) => f.field),
    );
    const all: Totals = { ...t, hours: { ...(t.hours as TotalsHours), cuts: "all" } };
    return planOf(all, b).left.length === 0;
  } catch {
    return false;
  }
}

/** The instants of a step [start, end) (project dates) inside a window, as ISO. */
const stepWindow = (start: string, end: string, w: Window | undefined, ptz: string) => {
  const from = Math.max(dayStart(start, ptz), w?.from ?? Number.NEGATIVE_INFINITY);
  const to = Math.min(dayStart(end, ptz), w?.to ?? Number.POSITIVE_INFINITY);
  return from < to ? { from: isoOf(from), to: isoOf(to) } : null;
};

/**
 * A totals answer as a chart of `step` counts it: with hours, each step
 * starts at the project's midnight, and days it cuts count their hours
 * (every day with hours, for an hourly chart).
 */
export function stepCuts(t0: Totals, step: Step): Totals {
  if (!t0.hours) return t0;
  if (step === "hour") return { ...t0, hours: { ...t0.hours, cuts: "all" } };
  const times = [
    ...buckets(t0.range, step, t0.weekStart),
    ...(t0.prev ? buckets(t0.prev, step, t0.weekStart) : []),
  ];
  const ptz = t0.hours.ptz;
  return { ...t0, hours: { ...t0.hours, cuts: times.map((x) => dayStart(x, ptz)) } };
}

export async function totalsOverTime(s: StatsStores, q: StatsQuery & { step?: Step }, t0: Totals) {
  const auto = autoStep(t0.range);
  // Hours of totals days: only from the connector's hours.
  if (q.step === "hour" && !t0.hours)
    throw new Error(
      t0.keptFrom || !t0.profile.hours?.site?.length
        ? `${totalsDaysAre(t0)} there is no hour step${t0.keptFrom ? "" : " until the connector's hours are copied"}. Use step day, week or month.`
        : `${totalsDaysAre(t0)} there is no hour step. Use step day, week or month.`,
    );
  if (q.step === "hour" || (!q.step && auto === "hour" && t0.hours && hoursKnown(t0, q)))
    return hourlyOverTime(s, q, t0);
  const step = (q.step ?? (auto === "hour" ? "day" : auto)) as Exclude<Step, "hour">;
  if (!STEPS_OF_TOTALS.includes(step)) throw new Error(`Unknown chart step: ${step}`);
  const filters = q.filters ?? [];
  checkFilters(filters);
  const b = choose(
    t0,
    filters.map((f) => f.field),
  );
  const times = buckets(t0.range, step, t0.weekStart);
  const prevTimes = t0.prev ? buckets(t0.prev, step, t0.weekStart) : [];
  const t = stepCuts(t0, step);
  const cut = t.hours ? planOf(t, b).uses.some((u) => u.mode === "cut") : false;
  const [rows, m, book, unread] = await Promise.all([
    sums(
      s,
      t,
      b,
      filters,
      sql.raw(`(${stepSql(step, t.weekStart)})::varchar`),
      [],
      step === "month",
    ),
    meta(s, t, b, missingOf(t, b)),
    b.kind === null && !cut ? visitorBook(s, t) : null,
    unreadEventDays(s, t, b),
  ]);
  // Steps at the edges count only the days inside the range.
  const span = (start: string, range: DateRange) => {
    const end =
      step === "day" ? addDays(start, 1) : step === "week" ? addDays(start, 7) : nextMonth(start);
    return { start: later(start, range.start), end: sooner(end, range.end) };
  };
  // A breakdown's days, whole weeks and months: the connector's own visitors of the filtered values.
  // Not when hours cut the days: those are the connector's days, so asked.
  const periods =
    book || cut
      ? null
      : await periodVisitors(s, t, b, filters, [
          ...times.map((x) => ({ id: `0|${x}`, ...span(x, t.range) })),
          ...(t.prev
            ? prevTimes.map((x) => ({ id: `1|${x}`, ...span(x, t.prev as DateRange) }))
            : []),
        ]);
  const has = numbersOf(t.profile, b);
  // Steps cut by hours, until the connector answers: at least what they were
  // before hours (boundsBefore), at most every counted hour's whole days.
  const before =
    cut && has.has("visitors")
      ? await boundsBefore(
          s,
          t,
          b,
          filters,
          [
            ...times.map((x) => ({ id: `0|${x}`, p: 0, key: x, ...span(x, t.range) })),
            ...(t.prev
              ? prevTimes.map((x) => ({
                  id: `1|${x}`,
                  p: 1,
                  key: x,
                  ...span(x, t.prev as DateRange),
                }))
              : []),
          ],
          sql.raw(`(${stepSql(step, t.weekStart)})::varchar`),
          step === "month",
        )
      : null;
  // DuckDB writes a date as YYYY-MM-DD; a week or month truncation the same.
  const keyOf = (k: string | null) => (k ? k.slice(0, 10) : k);
  const point = (p: number, start: string, range: DateRange) => {
    const { start: from, end: to } = span(start, range);
    const row = rows.find((r) => r.period === p && keyOf(r.key) === start);
    const stored = periods?.get(`${p}|${start}`)?.get(null);
    const out = metricsOf(
      readOr(row, unread, from, to, p),
      has,
      book ? usersOf(book, from, to) : cut ? widened(before?.get(`${p}|${start}`), row) : stored,
      newUnknown(t, b, { start: from, end: to }),
    );
    if (stored && stored.atLeast === stored.atMost)
      ga4Counted(
        out,
        "visitors",
        ...(typeof stored.newVisitors === "number" ? ["newVisitors"] : []),
      );
    return out;
  };
  // Each step's exact instants, to ask the connector when hours cut the days.
  const windowsOf = (list: string[], range: DateRange, p: number) =>
    cut && t.hours
      ? Object.fromEntries(
          list.flatMap((x) => {
            const sp = span(x, range);
            const w = stepWindow(sp.start, sp.end, t.hours?.windows[p], t.hours?.ptz ?? t.tz);
            return w ? [[x, w]] : [];
          }),
        )
      : undefined;
  // Each step's stored visitors as before hours, when one exact number.
  const storedOf = (list: string[], p: number) =>
    Object.fromEntries(
      list.flatMap((x) => {
        const v = exactOf(before?.get(`${p}|${x}`)).stored;
        return v === undefined ? [] : [[x, v]];
      }),
    );
  splitNote(m, rows);
  const points = times.map((time, i) => ({
    time: `${time}T00:00`,
    current: point(0, time, t.range),
    ...(t.prev && prevTimes[i]
      ? {
          previousTime: `${prevTimes[i]}T00:00`,
          previous: point(1, prevTimes[i] as string, t.prev),
        }
      : {}),
  }));
  const stepped = points.flatMap((p, i) => [
    { m: p.current, open: newUnknown(t, b, span(times[i] as string, t.range)) },
    ...(p.previous && t.prev
      ? [{ m: p.previous, open: newUnknown(t, b, span(prevTimes[i] as string, t.prev)) }]
      : []),
  ]);
  newNote(
    m,
    stepped.map((x) => x.m),
    stepped.map((x) => x.open),
  );
  // Steps without exact visitors: the connector's own number for each step.
  const answered = await askedSteps(
    s,
    t,
    filters,
    step,
    [
      {
        steps: points.map((p) => ({ first: p.time.slice(0, 10), m: p.current })),
        range: t.range,
        what: "",
        windows: windowsOf(times, t.range, 0),
        stored: storedOf(times, 0),
        other: otherWindowOf(m),
      },
      ...(t.prev
        ? [
            {
              steps: points.flatMap((p) =>
                p.previous && p.previousTime
                  ? [{ first: p.previousTime.slice(0, 10), m: p.previous }]
                  : [],
              ),
              range: t.prev,
              what: "Compared period: ",
              windows: windowsOf(prevTimes, t.prev, 1),
              stored: storedOf(prevTimes, 1),
            },
          ]
        : []),
    ],
    m.notes,
    true,
    (at) => {
      if (!m.countedAt || at < m.countedAt) m.countedAt = at;
    },
  );
  if (answered && !has.has("visitors")) {
    const i = m.notes.indexOf(sourceNote(b, missingOf(t, b)));
    if (i >= 0)
      m.notes[i] = sourceNote(
        b,
        missingOf(t, b).filter((n) => n !== "visitors"),
        "visitors",
        true,
      );
  }
  return { meta: m, step, points };
}
