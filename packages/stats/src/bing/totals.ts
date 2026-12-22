// Bing totals over time for the whole site or for the filtered pages.
import { type SQL, sql } from "drizzle-orm";
import { addDays, type DateRange } from "../range.ts";
import {
  type BingDayPoint,
  type BingNumbers,
  type BingWeekPoint,
  ctr,
  weighted,
} from "./numbers.ts";
import { BING_NOTES, type BingQuery, type Db } from "./question.ts";
import { pageGroup, resolve } from "./resolve.ts";
import { fridays, inWeeks, type Weeks } from "./weeks.ts";

// ---------------------------------------------------------------------------
// Site totals over time (complete: not limited to the top 100), or one page's weeks
// ---------------------------------------------------------------------------

interface Period {
  totals: BingNumbers | null;
  days: BingDayPoint[];
  weeks: BingWeekPoint[];
}

/** Site totals per day (complete), and per counted week with the top 100 pages' position. */
async function sitePeriod(
  db: Db,
  own: SQL,
  range: DateRange,
  w: Weeks,
  noData: boolean,
  /** The last day read (a combined answer stops at its connectors' common newest day). */
  until: string,
) {
  if (noData) return { totals: null, days: [], weeks: [] } satisfies Period;
  const days = await db.execute<{ day: string; clicks: number; impressions: number }>(sql`
    select day::text, sum(clicks)::int as clicks, sum(impressions)::int as impressions
    from bing_daily
    where ${own} and day >= ${range.start} and day < ${range.end} and day <= ${until}
    group by day order by day`);
  const rows = await db.execute<{ week: string; sum: number | null; impressions: number }>(sql`
    select week::text, sum(position * impressions)::float8 as sum,
      coalesce(sum(impressions) filter (where position is not null), 0)::int as impressions
    from bing_pages where ${own} and ${inWeeks(w)} group by week`);
  const byWeek = new Map(rows.map((r) => [r.week, r]));
  const weeks = fridays(w).map((week): BingWeekPoint => {
    const from = addDays(week, -7);
    const to = addDays(week, -1);
    const inside = days.filter((d) => d.day >= from && d.day <= to);
    const clicks = inside.reduce((n, d) => n + d.clicks, 0);
    const impressions = inside.reduce((n, d) => n + d.impressions, 0);
    const p = byWeek.get(week);
    return {
      week,
      from,
      to,
      clicks,
      impressions,
      ctr: ctr(clicks, impressions),
      position: p ? weighted(p.sum ?? 0, p.impressions) : null,
    };
  });
  const clicks = days.reduce((n, d) => n + d.clicks, 0);
  const impressions = days.reduce((n, d) => n + d.impressions, 0);
  return {
    totals: {
      clicks,
      impressions,
      ctr: ctr(clicks, impressions),
      position: weighted(
        rows.reduce((n, r) => n + (r.sum ?? 0), 0),
        rows.reduce((n, r) => n + r.impressions, 0),
      ),
    },
    days: days.map((d) => ({ ...d, ctr: ctr(d.clicks, d.impressions) })),
    weeks,
  } satisfies Period;
}

/**
 * The filtered pages' weekly top 100 rows, summed per counted week and over
 * them. atLeast: a page with rows was missing from some counted weeks, or a
 * page named with `is` was missing from some (or all) of them. Pages that
 * `not`, starts_with, ends_with or contains match are known only from their
 * rows, so one never in the top 100 can't be counted (or marked).
 */
async function pagePeriod(
  db: Db,
  own: SQL,
  /** A page in this answer: its page key, and its host too in a combined answer. */
  group: SQL,
  where: SQL,
  named: string[],
  w: Weeks,
  noData: boolean,
) {
  if (noData || !w.count) return { totals: null, days: [], weeks: [] } satisfies Period;
  const rows = await db.execute<{
    week: string;
    clicks: number;
    impressions: number;
    sum: number | null;
    posImpressions: number;
  }>(sql`
    select week::text, sum(clicks)::int as clicks, sum(impressions)::int as impressions,
      sum(position * impressions)::float8 as sum,
      coalesce(sum(impressions) filter (where position is not null), 0)::int as "posImpressions"
    from bing_pages where ${own} and ${inWeeks(w)} and ${where} group by week`);
  if (!rows.length) return { totals: null, days: [], weeks: [] } satisfies Period;
  const asked = named.length
    ? sql`union all
      select count(distinct week) as n from (values ${sql.join(
        named.map((v) => sql`(${v})`),
        sql`, `,
      )}) as asked (v)
      left join bing_pages on ${own} and ${inWeeks(w)}
        and (page_key = asked.v or page = asked.v)
      group by asked.v`
    : sql``;
  const [pages] = await db.execute<{ atLeast: boolean }>(sql`
    select coalesce(bool_or(n < ${w.count}), false) as "atLeast" from (
      select count(distinct week) as n from bing_pages
      where ${own} and ${inWeeks(w)} and ${where} group by ${group}
      ${asked}) p`);
  const byWeek = new Map(rows.map((r) => [r.week, r]));
  const weeks = fridays(w).map((week): BingWeekPoint => {
    const r = byWeek.get(week);
    return {
      week,
      from: addDays(week, -7),
      to: addDays(week, -1),
      clicks: r?.clicks ?? null,
      impressions: r?.impressions ?? null,
      ctr: r ? ctr(r.clicks, r.impressions) : null,
      position: r ? weighted(r.sum ?? 0, r.posImpressions) : null,
    };
  });
  const clicks = rows.reduce((n, r) => n + r.clicks, 0);
  const impressions = rows.reduce((n, r) => n + r.impressions, 0);
  return {
    totals: {
      clicks,
      impressions,
      ctr: ctr(clicks, impressions),
      position: weighted(
        rows.reduce((n, r) => n + (r.sum ?? 0), 0),
        rows.reduce((n, r) => n + r.posImpressions, 0),
      ),
      atLeast: pages?.atLeast ?? false,
    },
    days: [],
    weeks,
  } satisfies Period;
}

/**
 * The Quick glance numbers and the chart: site clicks, impressions and CTR
 * per day (complete), the top 100 pages' average position per counted week,
 * and with compare the same for the compared period. With a page filter:
 * those pages' weekly top 100 rows only (meta.grain week, days empty).
 */
export async function bingTotals(db: Db, q: BingQuery) {
  const r = await resolve(db, q, [], { compare: true, filters: true, combine: true });
  r.meta.grain = r.filtered ? "week" : "day";
  r.meta.notes.splice(
    -1,
    0,
    ...(r.filtered
      ? [BING_NOTES.pageFilter, BING_NOTES.weeks, BING_NOTES.position]
      : [BING_NOTES.days, BING_NOTES.weeks, BING_NOTES.sitePosition]),
  );
  const period = (range: DateRange, w: Weeks) =>
    r.filtered
      ? pagePeriod(db, r.own(), pageGroup(r.combined), r.where, r.named, w, r.empty(range))
      : sitePeriod(db, r.own(), range, w, r.empty(range), r.combined ? r.to : range.end);
  const [now, was] = await Promise.all([
    period(r.range, r.weeks),
    r.prev && r.prevWeeks ? period(r.prev, r.prevWeeks) : null,
  ]);
  if (r.filtered && !now.totals && !r.empty(r.range))
    r.meta.notes.unshift(
      r.weeks.count
        ? "No matching page was in Bing's top 100 pages in the counted weeks, so Bing gives no numbers for it."
        : "The range holds no whole Bing week, so a page's numbers can't be given. Pick a range that holds a whole Friday to Thursday week.",
    );
  else if (!r.filtered && !r.weeks.count && !r.empty(r.range))
    r.meta.notes.unshift(
      "The range holds no whole Bing week, so there is no average position. Pick a range that holds a whole Friday to Thursday week.",
    );
  // Sums compare only the same number of days (with a page filter: whole weeks).
  const prev = r.meta.previous;
  if (prev && r.prevWeeks) {
    const [n, m] = r.filtered ? [r.weeks.count, r.prevWeeks.count] : [r.meta.range.days, prev.days];
    if (r.filtered) {
      if (n && m && n !== m) prev.partial = true;
      else delete prev.partial;
    }
    if (prev.partial) {
      const unit = `${r.filtered ? "whole week" : "day"}${n === 1 ? "" : "s"}`;
      r.meta.notes.unshift(
        `Clicks and impressions aren't compared: this range has data for ${n} ${unit}, the compared period for ${m}.`,
      );
    }
  }
  return {
    meta: r.meta,
    totals: now.totals,
    ...(was ? { previous: was.totals } : {}),
    days: now.days,
    weeks: now.weeks,
    ...(was ? { previousDays: was.days, previousWeeks: was.weeks } : {}),
  };
}
