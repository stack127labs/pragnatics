// Search Console totals with their days, and the chart over time.

import { sql } from "drizzle-orm";
import { addDays, type DateRange } from "../range.ts";
import { GSC_FILTER_FIELDS, gscFilterFields } from "./filter-fields.ts";
import { type Db, GSC_NOTES, GSC_PAGE_NOTES, type GscQuery } from "./question.ts";
import { earlier, filterSql, later, type Resolved, resolve, TABLES } from "./resolve.ts";
import {
  ctr,
  hiddenNote,
  MISSING_SQL,
  type MissingRow,
  missingParts,
  type Numbers,
  type Part,
  round,
  SUMS,
  shaped,
} from "./sums.ts";

// ---------------------------------------------------------------------------
// Totals and over time
// ---------------------------------------------------------------------------

export interface GscNumbers {
  clicks: number;
  impressions: number;
  /** Clicks ÷ impressions, 0 to 1. */
  ctr: number | null;
  /** Rounded to 0.1. */
  position: number | null;
  /** Filtered by page: Google's row limit was reached on a day in the range, so pages may be missing. */
  atLeast?: boolean;
}

export interface GscDayPoint {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
  position: number | null;
  /** Google is still processing this day: its numbers may change. */
  fresh: boolean;
}

interface Period {
  totals: GscNumbers | null;
  days: GscDayPoint[];
  /** Missing from query rows on days whose query rows are complete: hidden (anonymized) queries. */
  hidden: Part | null;
  /** Missing from query rows on days Google's row limit cut them: unknown (row limit). */
  unknown: (Part & { days: number }) | null;
}

/**
 * One period's totals and days: the site totals (gsc_daily, hidden queries
 * included), or with a filter the filtered field's rows summed per day. Days
 * with no row inside the data's days are 0 (position null).
 */
async function period(db: Db, r: Resolved, range: DateRange, fresh: Set<string>): Promise<Period> {
  if (r.empty(range) || !r.newestDay)
    return { totals: null, days: [], hidden: null, unknown: null };
  const first = r.firstDay ? later(range.start, r.firstDay) : range.start;
  const last = earlier(addDays(range.end, -1), r.newestDay);
  type Row = { date: string; clicks: number; impressions: number; psum: number; pimp: number };
  const rows = r.field
    ? await db.execute<Row>(sql`
        select date::text, sum(clicks)::int as clicks, sum(impressions)::int as impressions,
          coalesce(sum(position * impressions), 0)::float8 as psum,
          coalesce(sum(impressions) filter (where position is not null), 0)::int as pimp
        from ${sql.raw(TABLES[r.field])}
        where ${r.where()} and date between ${first} and ${last} and ${filterSql(r, TABLES[r.field])}
        group by date`)
    : await db.execute<Row>(sql`
        select date::text, sum(clicks)::int as clicks, sum(impressions)::int as impressions,
          coalesce(sum(position * impressions), 0)::float8 as psum,
          coalesce(sum(impressions) filter (where position is not null), 0)::int as pimp
        from gsc_daily where ${r.where()} and date between ${first} and ${last}
        group by date`);
  const byDay = new Map(rows.map((x) => [x.date, x]));
  const days: GscDayPoint[] = [];
  let clicks = 0;
  let impressions = 0;
  let psum = 0;
  let pimp = 0;
  for (let date = first; date <= last; date = addDays(date, 1)) {
    const x = byDay.get(date);
    const c = x?.clicks ?? 0;
    const i = x?.impressions ?? 0;
    clicks += c;
    impressions += i;
    psum += x?.psum ?? 0;
    pimp += x?.pimp ?? 0;
    days.push({
      date,
      clicks: c,
      impressions: i,
      ctr: ctr(c, i),
      position: x && x.pimp > 0 ? round(x.psum / x.pimp) : null,
      fresh: fresh.has(date),
    });
  }
  const totals: GscNumbers = {
    clicks,
    impressions,
    ctr: ctr(clicks, impressions),
    position: pimp > 0 ? round(psum / pimp) : null,
  };
  let hidden: Period["hidden"] = null;
  let unknown: Period["unknown"] = null;
  if (r.field === "page") {
    const [capped] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from gsc_day_state where ${r.where()}
        and date between ${first} and ${last} and 'page' = any(row_cap)`);
    totals.atLeast = (capped?.n ?? 0) > 0;
  } else if (!r.field) {
    const [h] = await db.execute<MissingRow>(sql`
      select ${MISSING_SQL("")}
      from gsc_day_state where ${r.where()} and date between ${first} and ${last}`);
    ({ hidden, unknown } = missingParts(h));
  }
  return { totals, days, hidden, unknown };
}

/**
 * The page's tiles and chart: clicks, impressions, CTR and average position
 * over the range, per day, and with compare the same for the compared period.
 * Without filters: the site totals (hidden queries included; `hidden` gives
 * their part). With one filter field (page, country or device): that field's
 * rows. Days carry fresh: true while Google is still processing them.
 */
export async function gscTotals(db: Db, q: GscQuery) {
  const r = await resolve(db, q, [], {
    compare: true,
    combine: true,
    filters: GSC_FILTER_FIELDS,
    what: "Totals",
  });
  r.meta.filterFields = gscFilterFields(r.type);
  const [now, was] = await Promise.all([
    period(db, r, r.range, new Set(r.freshDays)),
    r.prev ? period(db, r, r.prev, new Set()) : null,
  ]);
  const filterNotes =
    r.field === "page"
      ? [GSC_NOTES.pageFilter, GSC_NOTES.byPage]
      : r.field
        ? [GSC_NOTES.breakdownFilter]
        : [now.totals ? hiddenNote(now.totals, now.hidden, now.unknown) : null].filter(
            (n) => n !== null,
          );
  r.meta.notes.splice(
    -1,
    0,
    ...filterNotes,
    GSC_NOTES.position,
    GSC_NOTES.types,
    GSC_NOTES.missing,
  );
  if (r.field === "page") r.meta.pageNotes.push(GSC_PAGE_NOTES.pageFilter);
  r.meta.pageNotes.push(GSC_PAGE_NOTES.position);
  return {
    meta: r.meta,
    totals: now.totals,
    hidden: now.hidden,
    /** Missing from query rows on days Google's row limit cut them (see hidden). */
    unknown: now.unknown,
    ...(was ? { previous: was.totals } : {}),
    days: now.days,
    ...(was ? { previousDays: was.days } : {}),
  };
}

export async function gscOverTime(db: Db, q: GscQuery & { step?: string }) {
  const step = q.step ?? "day";
  if (step !== "day" && step !== "hour") throw new Error("step must be day or hour");
  const r = await resolve(
    db,
    q,
    [
      GSC_NOTES.position,
      ...(step === "hour"
        ? [
            "Google gives hourly numbers for about the last 10 days; Pragnatics keeps them after that. hour is the Pacific hour it starts, with its UTC offset (2026-11-01T01:00-07:00): the hour repeated when clocks go back in autumn comes twice, -07:00 then -08:00.",
          ]
        : []),
    ],
    {
      combine: true,
      // Google gives no pages per hour.
      filters: step === "hour" ? [] : ["page", "group"],
      what: step === "hour" ? "Hourly numbers" : "Days",
    },
  );
  if (r.field) r.meta.notes.splice(-1, 0, GSC_NOTES.pageFilter, GSC_NOTES.byPage);
  if (step === "hour") {
    const rows = await db.execute<Numbers & { local: string; epoch: number }>(sql`
      select to_char(hour at time zone 'America/Los_Angeles', 'YYYY-MM-DD"T"HH24:MI') as local,
        extract(epoch from hour)::float8 as epoch, ${SUMS}
      from gsc_hourly where ${r.where()} and date between ${r.from} and ${r.to}
      group by hour order by hour`);
    return {
      meta: r.meta,
      step,
      rows: rows.map(({ local, epoch, ...n }) => ({
        hour: withOffset(local, epoch),
        ...shaped(n),
      })),
    };
  }
  const rows = await db.execute<Numbers & { date: string }>(sql`
    select date::text, ${SUMS} from ${sql.raw(r.field ? TABLES[r.field] : "gsc_daily")}
    where ${r.where()} and date between ${r.from} and ${r.to}
      and ${filterSql(r, r.field ? TABLES[r.field] : "gsc_daily")}
    group by date order by date`);
  return { meta: r.meta, step, rows: rows.map(shaped) };
}

/**
 * A Pacific wall-clock hour (2026-11-01T01:00) with its UTC offset
 * (-07:00), from the instant it starts: the hour repeated when clocks go back
 * keeps its two offsets apart.
 */
export function withOffset(local: string, epochSeconds: number): string {
  const minutes = Math.round((Date.parse(`${local}:00Z`) - epochSeconds * 1000) / 60_000);
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${local}${sign}${hh}:${mm}`;
}
