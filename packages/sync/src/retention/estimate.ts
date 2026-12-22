// Estimates how much space raw retention would free per month on a connector, and whether it helps at all.

import { filtersBots } from "@pragnatics/core";
import { addDays, addMonths } from "@pragnatics/core/range";
import { ANALYTICS_TYPES } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import {
  CONNECTOR_COLUMNS,
  type ConnectorRow,
  type Db,
  type Exec,
  RETENTION_CAPS,
  zoneOf,
} from "./connectors.ts";
import { at, dayOf, eventDaySql, kindDaySql, type Window } from "./day-sql.ts";
import { DAY_KINDS, exportedOf, hasOf, KINDS, PERIOD_KIND_NAMES } from "./kinds.ts";
import { monthPeriods, periodKindSql, weekStartsOf } from "./periods.ts";
import { pauseText, retentionPause, timedOut } from "./steps.ts";

// ---------------------------------------------------------------------------
// How much space a month saves
// ---------------------------------------------------------------------------

/** Bytes per row (indexes included) when a table has too few rows to measure. */
export const ROW_BYTES: Record<string, number> = {
  // Measured on a synthetic month of 2,000,000 pageviews, 500,000 visits and
  // 100,000 pages (PostgreSQL 17), each table's whole size (indexes, TOAST
  // and free space in its pages) over its rows: the month saved as 344,728
  // totals_breakdowns rows took 134 MB, 176,582 totals_period_visitors rows
  // 40 MB, and 495 totals_day_state rows 160 KB.
  pageviews: 292,
  events: 345,
  event_properties: 150,
  visits: 315,
  totals_days: 790,
  totals_breakdowns: 390,
  totals_period_visitors: 230,
  totals_day_state: 330,
};

/** Each table's bytes per row (indexes and partitions included), from Postgres's own counts. */
async function rowBytes(db: Exec): Promise<Record<string, number>> {
  const out = { ...ROW_BYTES };
  const rows = await db.execute<{ t: string; bytes: string; n: string }>(sql`
    select t, sum(pg_total_relation_size(c.oid))::text as bytes, sum(case when c.relkind = 'p' then 0 else greatest(c.reltuples, 0) end)::text as n
    from unnest(${`{${Object.keys(ROW_BYTES).join(",")}}`}::text[]) t
    join pg_class c on c.oid = t::regclass
      or c.oid in (select inhrelid from pg_inherits where inhparent = t::regclass)
    group by t`);
  for (const r of rows) {
    const n = Number(r.n);
    // Only from enough rows: a small table's pages are mostly empty. A
    // partitioned table's own count is its partitions' again: left out.
    if (n >= 10_000) out[r.t] = Math.max(Number(r.bytes) / n, 40);
  }
  return out;
}

export interface RetentionEstimate {
  connectorId: string;
  name: string;
  /** The month it is worked out from (`YYYY-MM`, the newest whole month with raw rows), or null. */
  month: string | null;
  /** Raw rows of that month, and their bytes on disk. */
  rawRows: number;
  rawBytes: number;
  /** Rows its saved totals would add, and their bytes. */
  totalsRows: number;
  totalsBytes: number;
  /** Saving it as totals takes less space than its raw rows. */
  saves: boolean;
  /**
   * Another connector keeps raw rows in the same month: its partitions
   * (shared, one per UTC month) give the space back only once those go too.
   */
  shared: boolean;
  /** Saving is paused for the connector (a step too large to save in time), in words. */
  paused: string | null;
  /** Why there is no estimate (no raw rows, or counting took too long). */
  note?: string;
}

/**
 * How much space raw retention would free per month on a connector: the raw
 * rows of its newest whole month with raw rows, against the totals rows that
 * month would be saved as (one middle day counted with the same queries that
 * save it, times the month's days with rows, plus the month's page rows and
 * week and month visitors). Bytes per row are the tables' own (or ROW_BYTES).
 * Read only; each query is limited to `timeoutMs`.
 */
export async function estimateRetention(
  db: Db,
  connectorId: string,
  timeoutMs = 10_000,
): Promise<RetentionEstimate> {
  const [c] = await db.execute<ConnectorRow>(
    sql`select ${CONNECTOR_COLUMNS} from connectors c where c.id = ${connectorId}`,
  );
  if (!c) throw new Error(`No connector ${connectorId}`);
  const out: RetentionEstimate = {
    connectorId,
    name: c.name,
    month: null,
    rawRows: 0,
    rawBytes: 0,
    totalsRows: 0,
    totalsBytes: 0,
    saves: false,
    shared: false,
    paused: null,
  };
  const pause = retentionPause(c.config);
  if (pause) out.paused = pauseText(pause, c.id);
  const tz = await zoneOf(db, c);
  const has = hasOf(c);
  const starts = await weekStartsOf(db, c.id);
  const bytes = await rowBytes(db);
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set transaction read only`));
      await tx.execute(sql.raw(`set local statement_timeout = ${Math.max(1, timeoutMs)}`));
      const [newest] = await tx.execute<{ d: string | null; first: string | null }>(sql`
        select (max(viewed_at) at time zone ${tz})::date::text as d,
          (min(viewed_at) at time zone ${tz})::date::text as first
        from pageviews where connector_id = ${c.id}`);
      if (!newest?.d || !newest.first) {
        out.note = "No raw rows stored yet.";
        return;
      }
      // The newest whole month, else the newest month.
      const last = `${newest.d.slice(0, 7)}-01`;
      const month =
        addMonths(last, -1) >= `${newest.first.slice(0, 7)}-01` ? addMonths(last, -1) : last;
      out.month = month.slice(0, 7);
      const w: Window = {
        connectorId: c.id,
        tz,
        start: month,
        end: addMonths(month, 1),
        filterBots: filtersBots(c),
      };
      const days = await tx.execute<{ d: string; n: number }>(sql`
        select ${dayOf("viewed_at", tz)}::text as d, count(*)::int as n from pageviews
        where connector_id = ${c.id} and viewed_at >= ${at(w.start, tz)} and viewed_at < ${at(w.end, tz)}
        group by 1 order by 2, 1`);
      const [raw] = await tx.execute<{
        events: number;
        props: number;
        visits: number;
        pages: number;
        entries: number;
        shared: boolean;
      }>(sql`
        select
          (select count(*)::int from events where connector_id = ${c.id}
            and occurred_at >= ${at(w.start, tz)} and occurred_at < ${at(w.end, tz)}) as events,
          (select count(*)::int from event_properties p join events e on e.id = p.event_id and e.occurred_at = p.occurred_at
            where e.connector_id = ${c.id} and e.occurred_at >= ${at(w.start, tz)} and e.occurred_at < ${at(w.end, tz)}) as props,
          (select count(*)::int from visits where connector_id = ${c.id}
            and started_at >= ${at(w.start, tz)} and started_at < ${at(w.end, tz)}) as visits,
          (select count(distinct page_key)::int from pageviews where connector_id = ${c.id}
            and viewed_at >= ${at(w.start, tz)} and viewed_at < ${at(w.end, tz)}) as pages,
          (select count(distinct entry_page_key)::int from visits where connector_id = ${c.id}
            and started_at >= ${at(w.start, tz)} and started_at < ${at(w.end, tz)}) as entries,
          exists (select 1 from pageviews where connector_id <> ${c.id}
            and viewed_at >= ${at(w.start, tz)} and viewed_at < ${at(w.end, tz)}) as shared`);
      const pageviews = days.reduce((n, d) => n + d.n, 0);
      out.shared = raw?.shared ?? false;
      out.rawRows = pageviews + (raw?.events ?? 0) + (raw?.props ?? 0) + (raw?.visits ?? 0);
      out.rawBytes =
        pageviews * (bytes.pageviews ?? 0) +
        (raw?.events ?? 0) * (bytes.events ?? 0) +
        (raw?.props ?? 0) * (bytes.event_properties ?? 0) +
        (raw?.visits ?? 0) * (bytes.visits ?? 0);
      // One middle day, counted as it would be saved.
      const middle = days[Math.floor(days.length / 2)]?.d;
      let dayRows = 0;
      let dayVisitors = 0;
      if (middle) {
        const d: Window = { ...w, start: middle, end: addDays(middle, 1) };
        for (const kd of KINDS) {
          const [r] = await tx.execute<{ n: number }>(
            sql`select count(*)::int as n from (${kindDaySql(d, has, kd, exportedOf(c))}) s`,
          );
          dayRows += r?.n ?? 0;
        }
        const [e] = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from (${eventDaySql(d, has)}) s`,
        );
        dayRows += e?.n ?? 0;
        if (!exportedOf(c))
          for (const kind of DAY_KINDS) {
            const [r] = await tx.execute<{ n: number }>(sql`
              select count(*)::int as n from (${periodKindSql(c.id, tz, { period: "day", start: middle, end: d.end }, kind)}) s`);
            dayVisitors += r?.n ?? 0;
          }
      }
      const pages = raw?.pages ?? 0;
      const entries = raw?.entries ?? 0;
      const weeks = monthPeriods(month, starts).filter((p) => p.period === "week").length;
      // Week and month visitors of the other fields: about a day's, per period.
      const periodRows = exportedOf(c)
        ? 0
        : pages +
          entries +
          (weeks + 1) * (dayVisitors + 1) +
          weeks *
            (Math.min(pages, RETENTION_CAPS.weekPages) +
              Math.min(entries, RETENTION_CAPS.weekPages));
      const breakdownRows = days.length * dayRows + (exportedOf(c) ? 0 : pages + entries);
      const visitorRows = periodRows + days.length * dayVisitors;
      const stateRows =
        days.length * 4 + (exportedOf(c) ? 0 : (weeks + 1) * PERIOD_KIND_NAMES.length);
      out.totalsRows = days.length + breakdownRows + visitorRows + stateRows;
      out.totalsBytes =
        days.length * (bytes.totals_days ?? 0) +
        breakdownRows * (bytes.totals_breakdowns ?? 0) +
        visitorRows * (bytes.totals_period_visitors ?? 0) +
        stateRows * (bytes.totals_day_state ?? 0);
    });
  } catch (error) {
    if (!timedOut(error)) throw error;
    out.note = `Counting this connector's rows took longer than ${Math.round(timeoutMs / 1000)} seconds, so there is no estimate.`;
    out.month = null;
  }
  out.rawBytes = Math.round(out.rawBytes);
  out.totalsBytes = Math.round(out.totalsBytes);
  // Worth it only when the totals take clearly less: at most 80% of the raw rows.
  out.saves = out.month !== null && out.totalsBytes <= out.rawBytes * 0.8;
  return out;
}

/** The estimate of each website analytics connector of a project. */
export async function projectRetentionEstimate(db: Db, projectId: string) {
  const linked = await db.execute<{ id: string }>(sql`
    select c.id from connectors c join project_connectors pc on pc.connector_id = c.id
    where pc.project_id = ${projectId} and c.type in (${sql.join(
      ANALYTICS_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )}) order by c.name, c.id`);
  const connectors: RetentionEstimate[] = [];
  for (const { id } of linked) connectors.push(await estimateRetention(db, id));
  const known = connectors.filter((c) => c.month !== null);
  const rawBytes = known.reduce((n, c) => n + c.rawBytes, 0);
  const totalsBytes = known.reduce((n, c) => n + c.totalsBytes, 0);
  return {
    connectors,
    rawBytes,
    totalsBytes,
    saves: known.length > 0 ? totalsBytes <= rawBytes * 0.8 : null,
  };
}

/**
 * Whether keeping less raw data would free space on this server: some
 * website analytics connector's saved totals take clearly less than its raw
 * rows. Null when no connector can say. Kept for an hour.
 */
let helpsCache: { at: number; helps: boolean | null } | null = null;
export async function retentionHelps(db: Db, now = Date.now()): Promise<boolean | null> {
  if (helpsCache && now - helpsCache.at < 3600_000) return helpsCache.helps;
  const all = await db.execute<{ id: string }>(sql`
    select id from connectors where type in (${sql.join(
      ANALYTICS_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )})`);
  let helps: boolean | null = null;
  for (const { id } of all) {
    const e = await estimateRetention(db, id, 5_000);
    if (e.month === null) continue;
    helps = helps || e.saves;
    if (helps) break;
  }
  helpsCache = { at: now, helps };
  return helps;
}
