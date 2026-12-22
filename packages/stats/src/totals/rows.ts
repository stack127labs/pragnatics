import { type SQL, sql } from "drizzle-orm";
import { type Filter, type FilterField, inGroups, matchValue, notOtherRow } from "../filters.ts";
import { tablesFor } from "../group-tables.ts";
import {
  type DayPlan,
  dayStart,
  hourKindOf,
  ownDayOf,
  ownDays,
  planDays,
  type TotalsHours,
  type Window,
} from "../hours.ts";
import { addDays, type DateRange } from "../range.ts";
import type { StatsStores } from "../stats.ts";
import type { Breakdown } from "./breakdowns.ts";
import { isoOf, nextMonth } from "./dates.ts";
import { periodDates, type Totals } from "./question.ts";

const PATH_FIELDS = new Set<FilterField>(["page", "entry_page", "exit_page"]);

/**
 * A filter on the rows `alias`. The column is qualified: inside the group
 * test's subqueries a bare page_key is the group table's own (page_group_pages),
 * which would let every page through.
 */
export function filterSql(
  fields: Breakdown["fields"],
  f: Filter,
  projectId: string,
  alias: string,
): SQL {
  const col = `${alias}.${fields[f.field] as string}`;
  const test =
    f.field === "group"
      ? inGroups(sql.raw(col), projectId, f.values)
      : sql`(${sql.join(
          f.values.map((v) => matchValue(sql.raw(col), f.op ?? "is", v, PATH_FIELDS.has(f.field))),
          sql` or `,
        )})`;
  return f.not ? sql`not coalesce(${test}, false)` : test;
}

export const filterAll = (b: Breakdown, filters: Filter[], t: Totals, alias: string = ROWS) => {
  const parts = filters.map((f) => filterSql(b.fields, f, t.projectId, alias));
  if (t.metricPages !== undefined && b.fields.page) {
    const col = sql.raw(`${alias}.${b.fields.page}`);
    parts.push(
      t.metricPages.length
        ? sql`(${notOtherRow(col)} and ${col} in (select page_key from metric_pages))`
        : sql`false`,
    );
  }
  return parts;
};

/** The alias of rowsOf's table. */
export const ROWS = "tr";

/**
 * The kinds of a page breakdown's rows per month: raw data retention keeps
 * only the most viewed pages of a saved day one by one (the rest is one
 * (other) row), and every page of the month in these.
 */
const MONTH_ROWS: Record<string, string> = { page: "page_month", entry_page: "entry_page_month" };
/** The day row that holds the pages not kept one by one. */
const OTHER_ROW = "(other)";

/** The whole calendar months in the asked (and compared) days, before `until`. */
function wholeMonths(t: Totals, until: string) {
  const out: string[] = [];
  for (const r of [t.range, t.prev]) {
    if (!r) continue;
    for (
      let m = r.start.endsWith("-01") ? r.start : nextMonth(r.start);
      nextMonth(m) <= r.end && nextMonth(m) <= until;
      m = nextMonth(m)
    )
      out.push(m);
  }
  return out;
}

/**
 * The rows of a breakdown (as ROWS): the day totals, or one kind of totals_breakdowns.
 * With `t` (and `months`), a page breakdown's whole months saved by raw data
 * retention come from their month rows (every page) instead of their days
 * when the days kept only the most viewed pages (an (other) row). Not for
 * day or week chart steps: a month row is dated the 1st.
 */
export const rowsOf = (b: Breakdown, t?: Totals, months = true) => {
  const as = sql.raw(ROWS);
  if (t?.hours) return hourRowsOf(b, t, t.hours);
  if (b.kind === null) return sql`totals_days ${as} where true`;
  const monthKind = MONTH_ROWS[b.kind];
  const whole = monthKind && t?.keptFrom && months ? wholeMonths(t, t.keptFrom) : [];
  if (!whole.length) return sql`totals_breakdowns ${as} where ${as}.kind = ${b.kind}`;
  const list = sql.join(
    whole.map((m) => sql`${m}::date`),
    sql`, `,
  );
  // Only months a day of which kept just its most viewed pages (an (other)
  // row): otherwise the days have every page, and bounds per day are closer.
  return sql`(
    with saved as (
      select distinct date_trunc('month', date)::date as date from totals_breakdowns
      where kind = ${b.kind} and path = ${OTHER_ROW} and date_trunc('month', date)::date in (${list})
      intersect
      select date from totals_breakdowns where kind = ${monthKind} and date in (${list}))
    select * from totals_breakdowns
    where kind = ${b.kind} and date_trunc('month', date)::date not in (select date from saved)
    union all
    select * from totals_breakdowns where kind = ${monthKind} and date in (select date from saved)
  ) ${as} where true`;
};

/** How each connector day of the asked and compared periods counts, for a breakdown (hours.ts). */
export const planOf = (t: Totals, b: Pick<Breakdown, "kind">): DayPlan =>
  planDays(t.hours as TotalsHours, periodDates(t), hourKindOf(b.kind));

/** The columns that tell a breakdown's rows apart within a day (totals_breakdowns' key). */
const VALUE_COLUMNS = [
  "path",
  "channel",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
];
/** Numbers a visit active on both sides of a cut counts on both: capped at the whole day's. */
const CAPPED = new Set(["visits", "engaged_visits", "visit_seconds"]);
const HOUR_NUMBERS = [
  "visits",
  "engaged_visits",
  "pageviews",
  "events",
  "visit_seconds",
  "engagement_seconds",
  "new_visitors",
  "key_events",
  "revenue",
];

/**
 * The rows of a breakdown when the connector has hours (as ROWS, `date` the
 * project's date): whole connector days from their daily rows, dated by the
 * project's day that holds their middle; days the range or a chart step cuts
 * from their pieces of hours inside, added up per connector day, project
 * date and value, each dated by the project's day its pieces start in
 * (hours.ts). A cut day's part has no visitors (null) but at most the whole
 * day's (`visitors_hi`, the same value's daily row), and its visits, engaged
 * visits and visit time never more than the whole day's. Whole rows have
 * `visitors_hi` = visitors.
 */
function hourRowsOf(b: Breakdown, t: Totals, h: TotalsHours) {
  const as = sql.raw(ROWS);
  const plan = planOf(t, b);
  const whole = plan.uses.filter((u) => u.mode === "whole");
  const cut = plan.uses.filter((u) => u.mode === "cut");
  const site = b.kind === null;
  const table = sql.raw(site ? "totals_days" : "totals_breakdowns");
  const kind = site ? sql`` : sql` and r.kind = ${b.kind}`;
  const parts: SQL[] = [];
  if (whole.length)
    parts.push(sql`select m.p::date as date, r.* exclude (date), r.visitors as visitors_hi from ${table} r
      join (values ${sql.join(
        whole.map((u) => sql`(${u.day}, ${u.date})`),
        sql`, `,
      )}) m(d, p) on r.date = m.d::date where true${kind}`);
  if (cut.length) {
    // An hourly chart keys each piece by its start.
    const values = [
      ...(h.cuts === "all" ? ["starts_at"] : []),
      ...(site ? [] : [...VALUE_COLUMNS, "page_key"]),
    ];
    const keys = values.map((c) => `x.${c}`).join(", ");
    const sums = HOUR_NUMBERS.map((n) => `${known(`h.${n}`, n)}`).join(", ");
    const numbers = HOUR_NUMBERS.map((n) =>
      CAPPED.has(n) ? `least(x.${n}, r.${n}) as ${n}` : `x.${n}`,
    ).join(", ");
    const join = site
      ? "r.date = x.cday"
      : `r.date = x.cday and r.kind = '${(b.kind as string).replaceAll("'", "''")}' and ${VALUE_COLUMNS.map(
          (c) => `r.${c} = x.${c}`,
        ).join(" and ")}`;
    parts.push(sql`select x.date, ${sql.raw(site ? (keys ? `${keys}, ` : "") : `'${(b.kind as string).replaceAll("'", "''")}' as kind, ${keys}, r.title, `)}
        ${sql.raw(numbers)}, null::bigint as visitors, r.visitors as visitors_hi
      from (
        select c.d::date as cday, (h.starts_at at time zone ${h.ptz})::date as date${sql.raw(
          values.length ? `, ${values.map((c) => `h.${c}`).join(", ")}` : "",
        )}, ${sql.raw(sums)}
        from totals_hours h
        join (values ${sql.join(
          cut.map((u) => sql`(${u.day}, ${isoOf(u.from)}, ${isoOf(u.to)})`),
          sql`, `,
        )}) c(d, lo, hi) on h.date = c.d::date and h.starts_at >= c.lo::timestamptz and h.starts_at < c.hi::timestamptz
        where h.kind = ${hourKindOf(b.kind)}
        group by all
      ) x
      left join ${table} r on ${sql.raw(join)}`);
  }
  if (!parts.length)
    return sql`(select *, null::bigint as visitors_hi, null::timestamptz as starts_at from ${table} r where false) ${as} where true`;
  return sql`(${sql.join(parts, sql` union all by name `)}) ${as} where true`;
}

/**
 * Days are cut (some connector day of a period is not one whole project
 * day): the stored day, week and month visitors (the connector's days) can't
 * answer, so visitors are asked for the exact hours (`cover`).
 */
export function cutDays(t: Totals): boolean {
  if (!t.hours) return false;
  const plan = planOf(t, { kind: null });
  return periodDates(t).some((d, p) => {
    const own = ownDays(plan.cover[p] ?? null, t.hours?.zoneOn ?? (() => t.tz), t.tz);
    return !own || own.start !== d.start || own.end !== d.end;
  });
}

/** The instants a period's rows cover, for asking the connector (hours.ts). */
export const coverOf = (t: Totals, b: Pick<Breakdown, "kind">, period: number): Window | null =>
  t.hours ? (planOf(t, b).cover[period] ?? null) : null;

/** YYYY-MM months covering all periods of a totals question (with +/- 1 month margin for ISO weeks & TZ shifts). */
function monthsOfTotals(t: Totals): string[] {
  const out = new Set<string>();
  for (const r of periodDates(t)) {
    const from = new Date(Date.parse(`${r.start}T00:00:00Z`) - 32 * 86_400_000);
    const to = new Date(Date.parse(`${r.end}T00:00:00Z`) + 32 * 86_400_000);
    let y = from.getUTCFullYear();
    let m = from.getUTCMonth() + 1;
    const ey = to.getUTCFullYear();
    const em = to.getUTCMonth() + 1;
    while (y < ey || (y === ey && m <= em)) {
      out.add(`${y}-${String(m).padStart(2, "0")}`);
      if (++m > 12) {
        m = 1;
        y++;
      }
    }
  }
  return [...out];
}

/** Runs a query on the connector's counting copy, with the page groups when used. */
export async function counted<T>(s: StatsStores, t: Totals, query: SQL, groups = t.groups) {
  return s.analytics.query<T>(t.connector.id, query, {
    tables: await tablesFor(s, t.projectId, t.preview, groups, t.metricPages),
    months: monthsOfTotals(t),
    // Hours are kept per connector day (layout.ts): only the days an answer can cut.
    ...(t.hours ? { days: hourDaysOf(t.hours, periodDates(t)) } : {}),
  });
}

/**
 * The connector days whose hours an answer can read: days a period holds
 * only part of, or a chart step cuts (every touched day for an hourly chart).
 */
function hourDaysOf(h: TotalsHours, dates: DateRange[]): string[] {
  const out = new Set<string>();
  const tz0 = h.zoneOn(dates[0]?.start ?? "");
  h.windows.forEach((w, p) => {
    if (!dates[p]) return;
    const last = ownDayOf(Math.max(w.to - 1, w.from), h.zoneOn, tz0);
    for (let day = ownDayOf(w.from, h.zoneOn, tz0); day <= last; day = addDays(day, 1)) {
      const zone = h.zoneOn(day);
      const own = { from: dayStart(day, zone), to: dayStart(addDays(day, 1), zone) };
      if (
        h.cuts === "all" ||
        own.from < w.from ||
        own.to > w.to ||
        (h.cuts ?? []).some((c) => c > own.from && c < own.to)
      )
        out.add(day);
    }
  });
  return [...out];
}

/**
 * The sum of a number that a day or row may lack (null): null when any row
 * lacks it, so a range mixing known and unknown days never understates.
 */
export const known = (col: string, as: string) =>
  `case when count(*) = count(${col}) then sum(${col}) end::float8 as ${as}`;
