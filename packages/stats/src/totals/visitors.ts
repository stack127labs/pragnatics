import { type SQL, sql } from "drizzle-orm";
import type { Filter, FilterField } from "../filters.ts";
import { inRuns, type TotalsHours } from "../hours.ts";
import { addDays, startOfWeek, WEEK_STARTS } from "../range.ts";
import type { StatsStores } from "../stats.ts";
import { matchSql } from "../top-order.ts";
import { type Breakdown, choose, type PeriodKind } from "./breakdowns.ts";
import { daysText, nextMonth, weekStartDay } from "./dates.ts";
import { periodDates, type Totals } from "./question.ts";
import { counted, cutDays, filterSql, planOf } from "./rows.ts";
import { groupSums, type Sums, sums } from "./sums.ts";

/**
 * The connector's own visitors per day, ISO week and month, for the exact
 * visitors of a range. A stored day without visitors is null (unknown); a day
 * not stored had none.
 */
interface VisitorBook {
  days: Map<string, number | null>;
  weeks: Map<string, number>;
  months: Map<string, number>;
}

export async function visitorBook(s: StatsStores, t: Totals): Promise<VisitorBook> {
  const from = t.prev && t.prev.start < t.range.start ? t.prev.start : t.range.start;
  // Before the copy is read: a copy rewritten after this check is only newer.
  const stale = await stalePeriods(s, t.connector.id, from, t.range.end);
  const [days, periods] = await Promise.all([
    counted<{ date: string; visitors: number | null }>(
      s,
      t,
      sql`select date::varchar as date, visitors::float8 as visitors from totals_days
        where date >= ${from}::date and date < ${t.range.end}::date`,
      false,
    ),
    counted<{ period: string; start: string; visitors: number }>(
      s,
      t,
      sql`select period, start::varchar as start, visitors::float8 as visitors from totals_period_visitors
        where kind = 'site' and start >= (${from}::date - 31) and start < ${t.range.end}::date`,
      false,
    ),
  ]);
  const fresh = (p: { period: string; start: string }) => !stale("site", p.period, p.start);
  return {
    days: new Map(days.map((d) => [d.date, d.visitors])),
    weeks: new Map(
      periods.filter((p) => p.period === "week" && fresh(p)).map((p) => [p.start, p.visitors]),
    ),
    months: new Map(
      periods.filter((p) => p.period === "month" && fresh(p)).map((p) => [p.start, p.visitors]),
    ),
  };
}

/** Whether a stored week or month (kind, period, start) is not to be used (stalePeriods). */
export type StalePeriod = (kind: string, period: string, start: string) => boolean;

/**
 * The stored weeks and months, of the site and of every breakdown, that count
 * as not stored: the range is asked from the connector, or keeps at least and
 * at most.
 * - Read before the latest write of one of their days that could still
 *   change then (totals_days.read_at, from 3 days before the read's UTC day:
 *   older days were final): the job that wrote the day again (GA4's 15-minute
 *   today job reads yesterday and today) did not read the week or month
 *   again, so its stored visitors may be behind its days.
 * - Or the counting copy's part that holds them (totals_period_visitors, the
 *   month of their start) is waiting to be rewritten: the copy's visitors may
 *   then be older than the read time checked here (Postgres), so that time
 *   says nothing about them. With no mark, the copy holds exactly these rows.
 * Checked in Postgres in one query (one snapshot), before the copy is read.
 */
export async function stalePeriods(
  s: StatsStores,
  connectorId: string,
  from: string,
  end: string,
): Promise<StalePeriod> {
  const rows = await s.db.execute<{ kind: string; period: string; start: string }>(sql`
    select st.kind, st.period, st.start::varchar as start from totals_day_state st
    where st.connector_id = ${connectorId} and st.period in ('week', 'month')
      and st.start >= (${from}::date - 31) and st.start < ${end}::date
      and exists (select 1 from totals_days d where d.connector_id = st.connector_id
        and d.date >= greatest(st.start, (st.read_at at time zone 'UTC')::date - 3)
        and d.date < (case when st.period = 'week' then st.start + 7
          else (st.start + interval '1 month')::date end)
        and d.read_at > st.read_at)
    union all
    select '*', '*', part from analytics_dirty
    where connector_id = ${connectorId} and kind = 'totals_period_visitors'`);
  const keys = new Set<string>();
  const waiting = new Set<string>();
  for (const r of rows)
    r.kind === "*" ? waiting.add(r.start) : keys.add(`${r.kind}|${r.period}|${r.start}`);
  return (kind, period, start) =>
    waiting.has("*") || waiting.has(start.slice(0, 7)) || keys.has(`${kind}|${period}|${start}`);
}

/**
 * The visitors of [start, end) from the connector's own numbers: the range is
 * covered by whole months, whole ISO weeks and days. One piece is exact.
 * Otherwise the biggest piece is a lower bound, and the sum of the pieces (or
 * a stored week or month that holds the whole range, if smaller) an upper bound.
 * A day with unknown visitors leaves no upper bound (null), unless a stored
 * week or month holds it.
 */
export function usersOf(book: VisitorBook, start: string, end: string): Bounds {
  const pieces: (number | null)[] = [];
  for (let d = start; d < end; ) {
    const month = book.months.get(d);
    if (d.endsWith("-01") && month !== undefined && nextMonth(d) <= end) {
      pieces.push(month);
      d = nextMonth(d);
      continue;
    }
    const week = book.weeks.get(d);
    if (week !== undefined && addDays(d, 7) <= end) {
      pieces.push(week);
      d = addDays(d, 7);
      continue;
    }
    // A day not stored had no visitors; a stored day without them is unknown.
    const day = book.days.get(d);
    pieces.push(day === undefined ? 0 : day);
    d = addDays(d, 1);
  }
  const knownPieces = pieces.filter((p): p is number => p !== null);
  const atLeast = knownPieces.length ? Math.max(...knownPieces) : 0;
  let atMost: number | null =
    knownPieces.length === pieces.length ? knownPieces.reduce((n, p) => n + p, 0) : null;
  const last = addDays(end, -1);
  const holding = [
    ...WEEK_STARTS.map((ws) =>
      startOfWeek(start, ws) === startOfWeek(last, ws)
        ? book.weeks.get(startOfWeek(start, ws))
        : undefined,
    ),
    start.slice(0, 7) === last.slice(0, 7) ? book.months.get(`${start.slice(0, 7)}-01`) : undefined,
  ];
  for (const h of holding)
    if (h !== undefined && (atMost === null || h < atMost)) atMost = Math.max(h, atLeast);
  return { atLeast, atMost };
}

/**
 * Visitors at least and at most; at most is null when some visitors are
 * unknown. `newVisitors`: the stored new visitors of the period, when one
 * value answers (raw data retention saves them).
 */
export type Bounds = { atLeast: number; atMost: number | null; newVisitors?: number | null };

/**
 * "day", "week" or "month" when [start, end) is exactly one day, one week
 * that can be stored (weekStartDay) or one calendar month. Only the site's
 * days are in totals_days; a value's day visitors are stored only for days
 * raw data retention saved.
 */
export function periodOf(start: string, end: string): "day" | "week" | "month" | null {
  if (end === addDays(start, 1)) return "day";
  if (weekStartDay(start) && end === addDays(start, 7)) return "week";
  if (start.endsWith("-01") && end === nextMonth(start)) return "month";
  return null;
}

/**
 * The connector's own visitors of a breakdown's values for ranges that are
 * exactly one ISO week or month (totals_period_visitors), by `key`. Used only
 * when one kind has every field of the filters and of the key, so the stored
 * values answer the question as the daily rows do. A key with one matching
 * value is exact; several values (a page key with several paths, a filter
 * with several values) give the biggest as at least and their sum as at most.
 * A value without stored rows for its week or month (not copied yet, its read
 * not finished, or read only part of the period), or whose stored visitors are
 * unknown (null), is left out, so the answer keeps the range from the days.
 */
export async function periodVisitors(
  s: StatsStores,
  t: Totals,
  b: Breakdown,
  filters: Filter[],
  ranges: { id: string; start: string; end: string }[],
  by?: { fields: FilterField[]; key: (kind: PeriodKind) => string },
  /**
   * The newest day a read must cover (for a week or month still running):
   * by default the newest stored totals day. A mixed range passes its own
   * last day (raw days can be newer than any totals day).
   */
  newest?: string,
  /** Only these keys (a top list's shown rows). */
  only?: (string | null)[],
): Promise<Map<string, Map<string | null, Bounds>>> {
  const out = new Map<string, Map<string | null, Bounds>>();
  const starts = ranges.map((r) => r.start).sort();
  const stale = starts.length
    ? await stalePeriods(
        s,
        t.connector.id,
        starts[0] as string,
        addDays(starts.at(-1) as string, 1),
      )
    : undefined;
  const query = periodVisitorsSql(t, b, filters, ranges, by, newest, stale);
  if (!query) return out;
  const rows = await counted<{
    id: string;
    key: string | null;
    lo: number;
    hi: number;
    nv: number | null;
  }>(
    s,
    t,
    only
      ? sql`select * from (${query}) pv where ${matchSql("", undefined, only, sql.raw("pv.key"))}`
      : query,
  );
  for (const r of rows) {
    if (!out.has(r.id)) out.set(r.id, new Map());
    out.get(r.id)?.set(r.key, {
      atLeast: r.lo,
      atMost: r.hi,
      ...(r.nv !== null ? { newVisitors: r.nv } : {}),
    });
  }
  return out;
}

/** periodVisitors' query (columns id, key, lo and hi), or null when no stored kind answers it. */
export function periodVisitorsSql(
  t: Totals,
  b: Breakdown,
  filters: Filter[],
  ranges: { id: string; start: string; end: string }[],
  by?: { fields: FilterField[]; key: (kind: PeriodKind) => string },
  newest?: string,
  /** Stored weeks and months not to use (stalePeriods): left to the days' range. */
  stale?: StalePeriod,
): SQL | null {
  if (t.metricPages !== undefined) return null;
  const wanted = [...new Set([...filters.map((f) => f.field), ...(by?.fields ?? [])])];
  const kind = b.periods.find(
    (k) =>
      k.kind !== "site" &&
      t.profile.periodKinds.includes(k.kind) &&
      wanted.every((f) => f in k.fields),
  );
  const windows = ranges.flatMap((r) => {
    const p = periodOf(r.start, r.end);
    return p && !(kind && stale?.(kind.kind, p, r.start)) ? [{ ...r, period: p }] : [];
  });
  if (!kind || !windows.length) return null;
  const want = sql.join(
    windows.map((w) => sql`(${w.id}, ${w.period}, ${w.start}::date, ${addDays(w.end, -1)}::date)`),
    sql`, `,
  );
  // Only periods whose read stored every page and covers the whole week or
  // month: to its last day, or to the newest day for one still running.
  return sql`
    select w.id, ${by ? sql.raw(`(${by.key(kind)})::varchar`) : sql`null::varchar`} as key,
      max(u.visitors)::float8 as lo, sum(u.visitors)::float8 as hi,
      (case when count(*) = 1 then max(u.new_visitors) end)::float8 as nv
    from (values ${want}) as w(id, p, s, last_day)
    join totals_period_visitors u on u.kind = ${kind.kind} and u.period = w.p and u.start = w.s
    join totals_day_state st on st.period = u.period and st.start = u.start and st.kind = u.kind
      and st.complete and st.through >= least(w.last_day, ${
        newest ? sql`${newest}::date` : sql`(select max(date) from totals_days)`
      })
    ${
      filters.length
        ? sql`where ${sql.join(
            filters.map((f) => filterSql(kind.fields, f, t.projectId, "u")),
            sql` and `,
          )}`
        : sql``
    }
    group by 1, 2
    -- A value whose users are unknown (several of the connector's values
    -- joined) leaves its key to the days' range.
    having count(*) = count(u.visitors)`;
}

/**
 * The asked range (id "0") and the compared one (id "1"), for the stored
 * week and month visitors. When hours cut the days (cutDays) those are the
 * connector's own week or month, as before hours existed: top lists keep
 * them (with storedWeekNote), the headline asks for the exact hours instead.
 */
export const bothRanges = (t: Totals) => [
  { id: "0", ...t.range },
  ...(t.prev ? [{ id: "1", ...t.prev }] : []),
];

/**
 * The note when a list's visitors are the connector's own stored week or
 * month while hours cut the days: they are its days, as before hours existed.
 */
export function storedWeekNote(t: Totals, periods: Map<string, Map<string | null, Bounds>> | null) {
  if (!t.hours || !periods?.size || !cutDays(t)) return null;
  const used = periodDates(t).flatMap((d, p) =>
    periods.get(String(p))?.size ? [periodOf(d.start, d.end)] : [],
  );
  const what = used.includes("month") ? "month" : "week";
  return `Visitors of the listed values are the connector's own number for its ${what} (its days, in ${t.tz}), as before hours were copied: the project's ${what} (${t.hours.ptz}) starts a few hours apart, so they can differ slightly. The other numbers are the project's days.`;
}

/**
 * The connector's own stored visitors of ranges that are exactly one ISO week
 * or calendar month, by id: the site's (no filters), or the filtered values'
 * when one stored breakdown has every filter field and the answer is one
 * number. Ranges with raw days too (a mixed range) are fine: the connector
 * stores its own week and month visitors over raw days as well. Only reads
 * that cover the whole week or month are used: to its last day, or to today
 * (the connector's) for one still running; raw days can be newer than any
 * totals day, so the newest totals day is not enough.
 */
export async function storedPeriodVisitors(
  s: StatsStores,
  t: Totals,
  filters: Filter[],
  ranges: { id: string; start: string; end: string }[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (t.metricPages !== undefined) return out;
  const wanted = ranges.flatMap((r) => {
    const p = periodOf(r.start, r.end);
    return p ? [{ ...r, period: p }] : [];
  });
  if (!wanted.length) return out;
  const newest = t.day;
  if (!filters.length) {
    const starts = wanted.map((w) => w.start).sort();
    // Before the copy is read: a copy rewritten after this check is only newer.
    const stale = await stalePeriods(
      s,
      t.connector.id,
      starts[0] as string,
      addDays(starts.at(-1) as string, 1),
    );
    // The site's reads keep how far they read (totals_day_state, kind site).
    const rows = await counted<{ period: string; start: string; visitors: number | null }>(
      s,
      t,
      sql`select u.period, u.start::varchar as start, u.visitors::float8 as visitors
        from totals_period_visitors u
        join totals_day_state st on st.kind = 'site' and st.period = u.period
          and st.start = u.start and st.complete
        where u.kind = 'site' and (${sql.join(
          wanted.map(
            (w) =>
              sql`(u.period = ${w.period} and u.start = ${w.start}::date and st.through >= least(${addDays(w.end, -1)}::date, ${newest}::date))`,
          ),
          sql` or `,
        )})`,
      false,
    );
    for (const w of wanted) {
      const r = rows.find((x) => x.period === w.period && x.start === w.start);
      if (r && r.visitors !== null && !stale("site", w.period, w.start)) out.set(w.id, r.visitors);
    }
    return out;
  }
  let b: Breakdown;
  try {
    b = choose(
      t,
      filters.map((f) => f.field),
    );
  } catch {
    return out;
  }
  const found = await periodVisitors(s, t, b, filters, wanted, undefined, newest);
  for (const w of wanted) {
    const v = found.get(w.id)?.get(null);
    if (v && v.atLeast === v.atMost) out.set(w.id, v.atLeast);
  }
  return out;
}

/**
 * Visitors of a top list's values as before hours were copied: from the
 * connector's own days whose dates are the asked (and compared) dates, by
 * `period|value`.
 */
export async function visitorsBefore(
  s: StatsStores,
  t: Totals,
  b: Breakdown,
  filters: Filter[],
  by: FilterField,
  keys: (string | null)[],
): Promise<Map<string, Bounds>> {
  const old: Totals = { ...t, hours: undefined };
  const rows =
    by === "group"
      ? await groupSums(s, old, b, filters)
      : await sums(s, old, b, filters, sql.raw(b.fields[by] as string), [
          matchSql(by, undefined, keys, sql.raw(b.fields[by] as string)),
        ]);
  const out = new Map<string, Bounds>();
  for (const r of rows)
    out.set(`${r.period}|${r.key}`, { atLeast: r.atLeast ?? 0, atMost: r.atMost });
  // A value with no row on those days had no visitors there.
  for (const k of keys)
    for (const p of t.prev ? [0, 1] : [0])
      if (!out.has(`${p}|${k}`)) out.set(`${p}|${k}`, { atLeast: 0, atMost: 0 });
  return out;
}

/**
 * Visitors as they were before hours were copied (the connector's own days
 * whose dates are asked, its stored weeks and months), for ranges keyed by
 * id, from rows keyed the same way (`key`, the step or nothing): the site's
 * from its visitor book, a breakdown's from its stored periods or its days.
 * A period cut by hours keeps these as its lower bound (widened).
 */
export async function boundsBefore(
  s: StatsStores,
  t: Totals,
  b: Breakdown,
  filters: Filter[],
  ranges: { id: string; p: number; key: string | null; start: string; end: string }[],
  key: SQL = sql`null::text`,
  months = true,
): Promise<Map<string, Bounds>> {
  const old: Totals = { ...t, hours: undefined };
  const out = new Map<string, Bounds>();
  if (b.kind === null) {
    const book = await visitorBook(s, old);
    for (const r of ranges) out.set(r.id, usersOf(book, r.start, r.end));
    return out;
  }
  const [periods, rows] = await Promise.all([
    periodVisitors(s, old, b, filters, ranges),
    sums(s, old, b, filters, key, [], months),
  ]);
  const keyOf = (k: string | null) => (k ? k.slice(0, 10) : k);
  for (const r of ranges) {
    const row = rows.find((x) => x.period === r.p && keyOf(x.key) === r.key);
    out.set(
      r.id,
      periods.get(r.id)?.get(null) ??
        (row ? { atLeast: row.atLeast ?? 0, atMost: row.atMost } : { atLeast: 0, atMost: 0 }),
    );
  }
  return out;
}

/**
 * Visitors of a value in a period cut by hours (cutDays): a cut day's part
 * has no visitors of its own. At least what they were before hours were
 * copied (`base`: the connector's own days whose dates are asked, or its
 * stored week or month), and at most the whole days the period's rows are
 * in, added up (`r`, the rows' `visitors_hi`), so neither bound is worse
 * than before and the upper one holds every counted hour.
 */
export function widened(base: Bounds | undefined, r: Sums | undefined): Bounds | undefined {
  const rows = r ? { atLeast: r.atLeast ?? 0, atMost: r.atMost } : undefined;
  if (!base || !rows) return base ?? rows;
  return {
    atLeast: Math.max(base.atLeast, rows.atLeast),
    atMost:
      base.atMost === null || rows.atMost === null ? null : Math.max(base.atMost, rows.atMost),
  };
}

/** The note on visitors of a list's values in a period cut by hours (widened). */
export function cutVisitorsNote(
  t: Totals,
  b: Pick<Breakdown, "kind">,
  periods: Map<string, Map<string | null, Bounds>> | null,
) {
  const h = t.hours as TotalsHours;
  const week = periods?.get("0")?.size ? periodOf(t.range.start, t.range.end) : null;
  // The connector's own days of the asked dates that have totals (a raw day has none).
  const own: string[] = [];
  for (let d = t.range.start; d < t.range.end; d = addDays(d, 1))
    if (!h.stored || inRuns(h.stored, d)) own.push(d);
  const read = [
    ...new Set(
      planOf(t, b)
        .uses.filter((u) => u.period === 0)
        .map((u) => u.day),
    ),
  ].sort();
  const lower =
    week === "week" || week === "month"
      ? `the connector's own number for its ${week} (its days, in ${t.tz})`
      : own.length
        ? `the connector's own numbers for ${daysText(own)} (${t.tz})`
        : null;
  const upper = read.length
    ? `the connector's whole days the counted hours are in (${daysText(read).replace(/^its /, "")}, ${t.tz}), added up`
    : "0";
  return `Visitors of the listed values: a part of a day cut by hours has no visitors of its own, so they are ${lower ? `at least ${lower}, as before hours were copied, and ` : ""}at most ${upper}. The other numbers are the project's days (${h.ptz}).`;
}
