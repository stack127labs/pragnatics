// GA4 BigQuery copy: GA4's daily export tables → Pragnatics' raw layer (visitors,
// visits, pageviews, events, event properties), like Umami's rows.
//
// Runs inside the GA4 sync (packages/sync/src/ga4.ts), before the Data API
// jobs, at most every 6 hours unless a copy is in progress:
//
// 1. Link check: the property's BigQuery link (GA4 Admin API), its dataset
//    and day tables (BigQuery API), and the property's key events. What was
//    found is kept on the connector config (`bigQuery`), with a message that
//    says exactly what is missing.
// 2. Copy: every day table not copied yet, oldest first, plus the last 3
//    day tables again once a day (Google changes a day for up to 72 hours).
//    One query job per day, ordered by visit and paged; each page's complete
//    visits are written in one transaction with the plan's place (job, page
//    token and the rows of a visit cut by the page end), so a stop only pauses it.
// 3. Which copy fills which day (BigQuery or the Data API), per day: a day whose table is copied
//    whole (its last page written; an empty table counts) is raw. The copied
//    days are kept on the connector config (`bigQuery.rawDays`, runs of days),
//    and the Data API's totals for the day are deleted in the same
//    transaction. Every other day (not copied yet, the newest 1 to 2 days,
//    days after the link is removed) stays totals: the Data API jobs write
//    every day not copied and skip copied ones (ga4.ts).
// 4. Once-per-session key events: after each page, the first event of each
//    such name in each visit written is the key event, over every stored
//    row of the visit (a visit across midnight is in two day tables).
// 5. A day read again replaces its rows: each read of the newest day tables
//    keeps which raw rows it wrote (ga4_export_rows), and the transaction
//    that writes a read's last page removes the rows the earlier read wrote
//    that this read no longer has (Google corrected the export), with visits
//    left without activity; the visits and visitors left are worked out
//    again. A day copied before ga4_export_rows existed has no earlier read
//    kept: its first read again replaces every raw row in the day's sure
//    hours (dayRange: never an hour a neighbouring day may own, around a
//    time zone change).
// 6. A day table bigger than the connector's limit on bytes billed
//    (`bigQueryMaxGb`) is not read: BigQuery refuses it without billing it,
//    the day is kept as "too big" with a note (`bigQuery.tooBig`) and stays
//    totals from the Data API. Raising the limit reads it at the next check.
//    A copied day read again that is now too big stops being raw in one
//    transaction: its raw rows go and the Data API reads its totals (onUncopied).
// 7. Any other BigQuery failure stays in this copy: ga4.ts goes on with the
//    Data API jobs, and the copy waits (`bigQuery.retryAt`) before it tries
//    again. A refused key still stops the run, so the next key is tried.
// 8. Days are the property's days in the time zone that applied to each day
//    (ga4ZoneOn: GA4 does not move days before a time zone change).
// 9. Streaming export (optional): Google fills `events_intraday_YYYYMMDD`
//    during the day and deletes it once the day's daily table is complete.
//    A day with an intraday table and no daily table is read from the
//    intraday table, the same way, before any daily table (the plan puts
//    them first), hourly (every 3 hours once a full read of the day bills
//    100 MB or more: INTRADAY_BIG_BYTES) until a read starts an hour after
//    the day ended. A full read makes the day raw and "still filling"
//    (`bigQuery.intradayDays`), unless GA4's daily totals of the day have
//    more pageviews than the read (with the page views the read had to skip,
//    cookieless pings: GA4 counts them): then the day stays totals and is
//    read again. When the daily table appears, the day is read from it: the
//    intraday rows it no longer has go (5) and the day stays raw.
// 10. A day still filling never stays partial: when the link check is not
//    ready (link removed, Daily off, no access), or no daily table is listed
//    INTRADAY_GIVE_UP_MS after the day ended, a day whose last intraday read
//    started before the day settled becomes a totals day again (its raw rows
//    go and the Data API reads its totals, as for a day too big). A day whose
//    last read settled keeps it: it has everything Google streamed, and stops
//    being "still filling" at INTRADAY_GIVE_UP_MS.

import {
  BigQueryAccessError,
  type BigQueryClient,
  type BigQueryLink,
  type BigQueryPage,
  BigQueryTooBig,
  checkBigQuery,
  dayQuery,
  dayTable,
  type Ga4Client,
  type Ga4ExportRow,
  type Ga4KeyEvent,
  HttpError,
  lacksBatchFields,
  translateExportRows,
  visitKey,
} from "@pragnatics/connectors";
import {
  ingestBatch,
  type PageKeySettings,
  type RawBatch,
  refreshVisitSummaries,
} from "@pragnatics/core";
import {
  ANALYTICS_BLOCK,
  analyticsDay,
  analyticsMonths,
  type Database,
  markAnalytics,
  schema,
} from "@pragnatics/db";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { setCursor } from "./bing.ts";
import { keyRefused } from "./credentials.ts";
import { describeError } from "./errors.ts";
import { ga4ZoneOn, ga4ZonesOn } from "./ga4-zones.ts";
import { rawFloor } from "./retention.ts";

// Shared with raw data retention (ga4-zones.ts); kept exported from here.
export { ga4ZoneOn, ga4ZonesOn };

const { connectors, syncState, syncWindowWork, ga4ExportRows } = schema;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
type SyncRunStats = schema.SyncRunStats;

const HOUR_MS = 3_600_000;
/** The link is checked, and new day tables looked for, this often. */
export const BIGQUERY_CHECK_MS = 6 * HOUR_MS;
/** With streaming export on, this often: intraday tables are read again at each check. */
export const BIGQUERY_INTRADAY_MS = HOUR_MS;
/**
 * An intraday table whose last full read billed this much or more (bytes
 * processed, before BigQuery's 10 MB minimum) is read again every
 * BIGQUERY_INTRADAY_BIG_MS instead of every check: each read again bills the
 * whole table again and rewrites its kept rows (ga4_export_rows).
 */
export const INTRADAY_BIG_BYTES = 100 * 1024 ** 2;
/** How often a big intraday table (INTRADAY_BIG_BYTES) is read again. */
export const BIGQUERY_INTRADAY_BIG_MS = 3 * HOUR_MS;
/**
 * A read again is due this much before its interval is over: a read starts
 * a little after its check, and the next check comes an interval after the
 * check, not the read.
 */
const INTRADAY_SLACK_MS = 15 * 60_000;
/**
 * A day still filling whose daily table is not listed this long after the
 * day ended will not get one (Google's daily export failed, or a standard
 * property went over 1 million events that day): its intraday read is final
 * (settled) or the day becomes a totals day again (not settled).
 */
export const INTRADAY_GIVE_UP_MS = 48 * HOUR_MS;
/**
 * An intraday table read that starts this long after its day ended (property
 * time zone) is its last: Google streams rows within a few minutes, and the
 * daily table, read when it appears, brings what came later.
 */
export const INTRADAY_SETTLE_MS = HOUR_MS;
/** The last day tables read again once a day (Google changes them for up to 72 hours). */
export const BIGQUERY_FRESH_TABLES = 3;
const REREAD_MS = 24 * HOUR_MS;
/**
 * Reads of this many newest day tables keep which raw rows they wrote
 * (ga4_export_rows), so a read again can remove rows Google took out. More
 * than BIGQUERY_FRESH_TABLES: newer tables not copied yet move the window.
 */
const KEEP_TABLES = 7;
export const BIGQUERY_SCOPE = "ga4-bigquery";
/** After a failure other than a refused key, the copy waits this long before trying again. */
export const BIGQUERY_RETRY_MS = HOUR_MS;

/** A day table bigger than the connector's limit: not read, the day stays totals. */
export interface TooBigDay {
  day: string;
  /** The limit it was refused at, in GB: a higher limit reads it again. */
  limitGb: number;
  /** What BigQuery said the query needs, in GB, when it said. */
  neededGb?: number;
}

/** What the connector config keeps under `bigQuery`. */
export interface BigQueryState extends BigQueryLink {
  /** The property's key events, from the last check that could read them. */
  keyEvents?: Ga4KeyEvent[];
  /** Days copied whole from BigQuery (raw days), as runs of days in a row [first, last]. */
  rawDays?: [string, string][];
  /** When the last day tables were last read again. */
  rereadAt?: string;
  /** Day tables too big for the connector's limit on bytes billed (bigQueryMaxGb). */
  tooBig?: TooBigDay[];
  /** The copy failed (not a refused key): no BigQuery call before this time. */
  retryAt?: string;
  /** The last failure, in Pragnatics' words, until a copy goes through again. */
  lastError?: string;
  /**
   * Raw days whose rows are from the day's intraday table (streaming
   * export), still filling: they are in `rawDays` too, and the daily table
   * replaces them when Google writes it. Oldest first.
   */
  intradayDays?: string[];
  /**
   * Each intraday table read whole, when that read started, and what it
   * billed in bytes (days kept as totals because the read had fewer
   * pageviews than GA4's totals too).
   */
  intradayReads?: IntradayRead[];
}

/** An intraday table read whole. */
export interface IntradayRead {
  day: string;
  /** When the read's query started. */
  at: string;
  /** What the read billed (bytes processed); absent on reads kept before it was. */
  bytes?: number;
}

/** How often an intraday table is read again, from its last full read's size. */
export const intradayEvery = (read: IntradayRead | undefined) =>
  (read?.bytes ?? 0) >= INTRADAY_BIG_BYTES ? BIGQUERY_INTRADAY_BIG_MS : BIGQUERY_INTRADAY_MS;

/** The raw days still filling from intraday tables (streaming export). */
export function intradayDays(state: BigQueryState | null): string[] {
  return state?.intradayDays ?? [];
}

/** The people's note about raw days still filling from the streaming export, or null. */
export function intradayNote(state: BigQueryState | null): string | null {
  const days = intradayDays(state);
  if (!days.length) return null;
  return `${days.join(" and ")} ${days.length > 1 ? "are" : "is"} read from GA4's streaming export (intraday table${days.length > 1 ? "s" : ""}) and still filling in: the numbers grow at each hourly read, and GA4's daily table replaces them when Google writes it (usually the next afternoon, property time).`;
}

/** The people's note about too-big days, or null when there are none. */
export function tooBigNote(state: BigQueryState | null): string | null {
  const days = state?.tooBig ?? [];
  if (!days.length) return null;
  const list = days.map((d) => d.day);
  const needed = Math.max(0, ...days.map((d) => d.neededGb ?? 0));
  const shown =
    list.length > 5
      ? `${list.slice(0, 5).join(", ")} and ${list.length - 5} more`
      : list.join(", ");
  return `${list.length} BigQuery day table(s) are bigger than the limit of ${days[0]?.limitGb} GB a query may bill (${shown})${needed ? `; the biggest needs about ${needed} GB` : ""}. Those days are not read from BigQuery: GA4's daily totals answer for them (a day copied before has its raw rows removed and its totals read from GA4's reports again). Raise "BigQuery GB per day table" in the connector's settings to read them.`;
}

/** The stored state, or null when the connector was never checked. */
export function bigQueryState(config: Record<string, unknown>): BigQueryState | null {
  const state = config.bigQuery;
  return state && typeof state === "object" ? (state as BigQueryState) : null;
}

/** The copied (raw) days of a state, as runs of days in a row. */
export function copiedSpans(state: BigQueryState | null): [string, string][] {
  return state?.rawDays ?? [];
}

/** Whether a day is in the runs. */
export const inSpans = (spans: [string, string][], day: string) =>
  spans.some(([a, b]) => day >= a && day <= b);

/** Whether every day of [from, to] is in the runs. */
export const allInSpans = (spans: [string, string][], from: string, to: string) =>
  spans.some(([a, b]) => from >= a && to <= b);

/** The runs with one more day, merged with its neighbours. */
export function withSpanDay(spans: [string, string][], day: string): [string, string][] {
  if (inSpans(spans, day)) return spans;
  const out: [string, string][] = [];
  for (const run of [...spans, [day, day] as [string, string]].sort((x, y) =>
    x[0].localeCompare(y[0]),
  )) {
    const last = out.at(-1);
    if (last && addDays(last[1], 1) >= run[0]) {
      if (run[1] > last[1]) last[1] = run[1];
    } else out.push([run[0], run[1]]);
  }
  return out;
}

/** The runs without one day (a run it is inside is cut in two). */
export function withoutSpanDay(spans: [string, string][], day: string): [string, string][] {
  const out: [string, string][] = [];
  for (const [a, b] of spans) {
    if (day < a || day > b) {
      out.push([a, b]);
      continue;
    }
    if (a < day) out.push([a, addDays(day, -1)]);
    if (day < b) out.push([addDays(day, 1), b]);
  }
  return out;
}

/** Whether the copy waits after a failure. */
export function bigQueryWaiting(state: BigQueryState | null, now: Date) {
  const at = state?.retryAt ? Date.parse(state.retryAt) : Number.NaN;
  return Number.isFinite(at) && at > now.getTime();
}

/**
 * Whether the link check (and the look for new day tables) is due: every 6
 * hours, or every hour while the link is ready and the streaming export is on
 * (the intraday tables are read again at checks) or a day is still filling.
 */
export function bigQueryCheckDue(state: BigQueryState | null, now: Date) {
  if (bigQueryWaiting(state, now)) return false;
  const at = state?.checkedAt ? Date.parse(state.checkedAt) : Number.NaN;
  // Days still filling wait for their daily table: looked for hourly too.
  // Not while the link is not ready: those days went back to totals or
  // wait for INTRADAY_GIVE_UP_MS, which the 6-hourly check sees.
  const hourly = state?.status === "ready" && (state.streaming || intradayDays(state).length > 0);
  const every = hourly ? BIGQUERY_INTRADAY_MS : BIGQUERY_CHECK_MS;
  return !Number.isFinite(at) || now.getTime() - at >= every;
}

/** The limit on bytes billed per day table query, in bytes. */
const limitBytes = (gb: number) => gb * 1024 ** 3;
const asGb = (bytes: number) => Math.ceil((bytes / 1024 ** 3) * 10) / 10;

/** A too-big day that the current limit may now read (it is higher than the one it was refused at). */
const tooBigFor = (state: BigQueryState | null, maxGb: number, day: string) =>
  (state?.tooBig ?? []).some((d) => d.day === day && d.limitGb >= maxGb);

/** The plan of a copy in progress, saved after every page. */
interface Plan {
  project: string;
  location: string;
  dataset: string;
  days: string[];
  index: number;
  /** The plan reads the last day tables again: rereadAt is set when it ends. */
  reread: boolean;
  /** The days of the plan that were copied (raw) when it was made: read again. */
  again?: string[];
  /** The days of the plan read from their intraday table (streaming export), not the daily one. */
  intraday?: string[];
  /**
   * Reads of days from this one on keep which raw rows they wrote
   * (ga4_export_rows): these day tables are read again later. Older days'
   * rows are dropped when the plan ends.
   */
  keepFrom?: string;
  /** The job of the day being read, and where in its results. */
  job?: {
    day: string;
    jobId: string;
    location: string;
    pageToken: string;
    /** The table has GA4's batch fields. */
    batch: boolean;
    /** Rows of the visit the previous page ended in. */
    carry: Ga4ExportRow[];
    /** Which read this is (its first job): ga4_export_rows.read. */
    read?: string;
    /** When the read's query started (an intraday read has the rows streamed before it). */
    startedAt?: string;
    /** What the read's query billed (bytes processed). */
    bytes?: number;
    /** Page views the read skipped so far (no visitor or visit ID: cookieless pings). */
    cookieless?: number;
    /**
     * The day is replaced whole when this read ends (see removeVanished),
     * decided before the day's first read wrote anything: a read cut short
     * and started again keeps it, so its own partial rows never count as an
     * earlier read.
     */
    replace?: boolean;
  };
}

export interface BigQueryCtx {
  db: Database;
  connectorId: string;
  propertyId: string;
  pageKeys: PageKeySettings;
  ga4: Ga4Client;
  bigQuery: BigQueryClient;
  /** The connector's limit on what one day table query may bill, in GB (bigQueryMaxGb). */
  maxGb: number;
  stats: SyncRunStats & { ga4: NonNullable<SyncRunStats["ga4"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
  /** Called when a day is copied whole: the Data API jobs write no totals for it. */
  onCopied: (spans: [string, string][]) => void;
  /**
   * Called in the transaction that makes copied days totals days again (a
   * table read again became bigger than the limit): the Data API reads them.
   */
  onUncopied?: (tx: Tx, days: string[]) => Promise<void>;
  /**
   * Aborted when BigQuery's share of the run is over (ctx.signal is aborted
   * then too): the request in flight stops, the plan stays, and GA4's
   * reports go on.
   */
  allowance?: AbortSignal;
}

const lane = (ctx: BigQueryCtx) =>
  and(eq(syncWindowWork.connectorId, ctx.connectorId), eq(syncWindowWork.scope, BIGQUERY_SCOPE));

async function loadPlan(ctx: BigQueryCtx): Promise<Plan | undefined> {
  const [row] = await ctx.db
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(and(lane(ctx), eq(syncWindowWork.key, "plan")));
  return row ? (JSON.parse(row.value.encoded) as Plan) : undefined;
}

async function savePlan(tx: Tx, ctx: BigQueryCtx, plan: Plan) {
  const encoded = { encoded: JSON.stringify(plan) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope: BIGQUERY_SCOPE, key: "plan", value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}

/** Merges fields into the stored `bigQuery` state. */
async function saveState(tx: Tx, connectorId: string, patch: Partial<BigQueryState>) {
  await tx
    .update(connectors)
    .set({
      config: sql`${connectors.config} || jsonb_build_object('bigQuery',
        coalesce(${connectors.config} -> 'bigQuery', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
    })
    .where(eq(connectors.id, connectorId));
}

async function readState(ctx: BigQueryCtx): Promise<BigQueryState | null> {
  const [row] = await ctx.db
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId));
  return row ? bigQueryState(row.config) : null;
}

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 24 * HOUR_MS).toISOString().slice(0, 10);

/**
 * A copied day is raw: the Data API's totals for it go (its hours too), in the same
 * transaction as its last raw rows (a day is raw or totals, never both).
 * GA4's own users of the ISO week and month it is in stay: visitors cannot be
 * added up, so a week or month with raw days is exact only from GA4's own
 * number (the Data API counts every day, raw or not). Before 2026-12-02 they
 * were deleted here; the daily job reads such weeks and months again.
 */
async function dropTotalsDay(tx: Tx, connectorId: string, day: string) {
  const [row] = await tx.execute<{ n: number }>(sql`
    with d as (delete from totals_days where connector_id = ${connectorId} and date = ${day} returning 1),
    b as (delete from totals_breakdowns where connector_id = ${connectorId} and date = ${day} returning 1),
    s as (delete from totals_day_state where connector_id = ${connectorId}
      and period = 'day' and start = ${day} returning 1),
    h as (delete from totals_hours where connector_id = ${connectorId} and date = ${day} returning 1)
    select ((select count(*) from d) + (select count(*) from b) + (select count(*) from s)
      + (select count(*) from h))::int as n`);
  // A raw day read again had no totals left: the counting copy has nothing to rewrite.
  if (!Number(row?.n)) return;
  const months = analyticsMonths(day, day);
  for (const kind of ["totals_days", "totals_breakdowns", "totals_day_state"] as const)
    await markAnalytics(tx, connectorId, kind, months);
  // The counting copy keeps hours per day (layout.ts).
  await markAnalytics(tx, connectorId, "totals_hours", [day]);
}

/**
 * Once-per-session key events: of each such name, only the first event of a
 * visit (by time, then ID) is a key event, over every stored row of the visit.
 * Run after a page's rows are written, for the visits it wrote.
 */
export async function resolveSessionKeyEvents(
  tx: Tx,
  connectorId: string,
  names: string[],
  sourceVisitIds: string[],
) {
  if (!names.length || !sourceVisitIds.length) return;
  const changed = await tx.execute<{ at: string }>(sql`
    with v as (
      select id from visits where connector_id = ${connectorId}
        and source_visit_id in (select jsonb_array_elements_text(${JSON.stringify(sourceVisitIds)}::jsonb))
    ), r as (
      select e.id, e.occurred_at,
        row_number() over (partition by e.visit_id, e.name order by e.occurred_at, e.source_event_id) = 1 as first
      from events e
      where e.visit_id in (select id from v) and not e.engagement_only
        and e.name in (select jsonb_array_elements_text(${JSON.stringify(names)}::jsonb))
    )
    update events e set is_key_event = r.first from r
    where e.id = r.id and e.occurred_at = r.occurred_at and e.is_key_event is distinct from r.first
    returning e.occurred_at::text as at`);
  if (changed.length)
    await markAnalytics(
      tx,
      connectorId,
      "events",
      changed.map((c) => analyticsDay(new Date(c.at))),
    );
}

/** The end of a property day as a UTC time (the `data` cursor: raw rows are complete before it). */
async function dayEnd(tx: Tx, day: string, timeZone: string) {
  const [row] = await tx.execute<{ at: string }>(
    sql`select ((${addDays(day, 1)}::date)::timestamp at time zone ${timeZone}) as at`,
  );
  return new Date(row?.at ?? `${addDays(day, 1)}T00:00:00Z`);
}

/**
 * The `data` cursor for the newest copied day: its end, or, for a day still
 * filling from its intraday table, when its last read started (if earlier).
 */
async function dataCursor(tx: Tx, state: BigQueryState | null, day: string, timeZone: string) {
  const end = await dayEnd(tx, day, timeZone);
  if (!intradayDays(state).includes(day)) return end;
  const at = Date.parse(state?.intradayReads?.find((r) => r.day === day)?.at ?? "");
  return Number.isFinite(at) && at < end.getTime() ? new Date(at) : end;
}

/** Whether a state ever kept an intraday read (else its intraday fields are left out). */
const streamed = (state: BigQueryState | null) =>
  Boolean(state?.intradayDays || state?.intradayReads);

/** The kept intraday reads without one day, plus that day's new read when given. */
function readsWith(state: BigQueryState | null, day: string, read?: Omit<IntradayRead, "day">) {
  const reads = (state?.intradayReads ?? []).filter((r) => r.day !== day);
  if (read) reads.push({ day, ...read });
  return reads.sort((a, b) => a.day.localeCompare(b.day));
}

/**
 * Runs the link check and keeps what it found on the connector config (the
 * key events too, when the link is ready). Used by the sync and by
 * `pnpm cli connector check-ga4`.
 */
export async function saveBigQueryCheck(
  db: Database,
  connectorId: string,
  ga4: Ga4Client,
  bigQuery: BigQueryClient,
  propertyId: string,
  now: Date,
  log: (message: string) => void = () => {},
  signal?: AbortSignal,
): Promise<{ state: BigQueryState; days: string[] }> {
  const [row] = await db
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, connectorId));
  const before = row ? bigQueryState(row.config) : null;
  const { days, ...link } = await checkBigQuery(ga4, bigQuery, propertyId, now, signal);
  let keyEvents = before?.keyEvents;
  if (link.status === "ready")
    try {
      keyEvents = await ga4.keyEvents(propertyId, signal);
    } catch (error) {
      // Without the list, the last one read stays; key events are never guessed.
      if (!(error instanceof HttpError) || error.status === 401) throw error;
      log(`GA4 BigQuery: could not read the key events (${describeError(error)})`);
    }
  // What this check found replaces the last check; the copy's own fields
  // (copied days, last read again, days too big, a failure's wait, intraday
  // days and reads) stay, as
  // stored at the moment of the write.
  const found: BigQueryState = { ...link, keyEvents: keyEvents ?? [] };
  const [saved] = await db
    .update(connectors)
    .set({
      config: sql`${connectors.config} || jsonb_build_object('bigQuery', ${JSON.stringify(found)}::jsonb
        || jsonb_strip_nulls(jsonb_build_object(
          'rawDays', ${connectors.config} -> 'bigQuery' -> 'rawDays',
          'rereadAt', ${connectors.config} -> 'bigQuery' -> 'rereadAt',
          'tooBig', ${connectors.config} -> 'bigQuery' -> 'tooBig',
          'retryAt', ${connectors.config} -> 'bigQuery' -> 'retryAt',
          'lastError', ${connectors.config} -> 'bigQuery' -> 'lastError',
          'intradayDays', ${connectors.config} -> 'bigQuery' -> 'intradayDays',
          'intradayReads', ${connectors.config} -> 'bigQuery' -> 'intradayReads')))`,
    })
    .where(eq(connectors.id, connectorId))
    .returning({ config: connectors.config });
  const state = (saved ? bigQueryState(saved.config) : null) ?? found;
  return { state, days: days ?? [] };
}

/**
 * The link check, then the copy of new day tables (and the last 3 again once
 * a day). Returns false when out of time (the plan is saved). A failure other
 * than a refused key (or the run's time limit) is kept on the state with a
 * time to try again, and the job returns true: the Data API jobs go on.
 */
export async function bigQueryJob(
  ctx: BigQueryCtx,
  timeZone: string,
  /** Check now even if the last check is recent (CLI sync). */
  force = false,
): Promise<boolean> {
  ctx.stats.ga4.bigQuery ??= { days: 0, pageviews: 0, events: 0, bytes: 0 };
  const bq = ctx.stats.ga4.bigQuery;
  const state = await readState(ctx);
  // The copied days as committed, even when nothing is copied this time.
  ctx.onCopied(copiedSpans(state));
  if (bigQueryWaiting(state, ctx.now()) && !force) return true;
  try {
    const done = await copyJob(ctx, timeZone, force, state);
    // A copy that goes through clears an earlier failure.
    if (state?.retryAt || state?.lastError)
      await ctx.db.transaction((tx) => clearState(tx, ctx.connectorId, ["retryAt", "lastError"]));
    return done;
  } catch (error) {
    // BigQuery's share of the run is over: the request in flight stopped,
    // the plan stays, GA4's reports go on.
    if (ctx.allowance?.aborted && !keyRefused(error)) {
      ctx.log("GA4 BigQuery: its share of the run is over; the copy goes on next run");
      return false;
    }
    if (keyRefused(error) || ctx.signal.aborted) throw error;
    const message = describeError(error);
    const retryAt = new Date(ctx.now().getTime() + BIGQUERY_RETRY_MS);
    await ctx.db.transaction((tx) =>
      saveState(tx, ctx.connectorId, { retryAt: retryAt.toISOString(), lastError: message }),
    );
    bq.error = message.slice(0, 500);
    ctx.log(
      `GA4 BigQuery: the copy failed (${message}); GA4's reports go on, BigQuery tries again after ${retryAt.toISOString()}`,
    );
    return true;
  }
}

/** Removes fields from the stored `bigQuery` state. */
async function clearState(tx: Tx, connectorId: string, keys: (keyof BigQueryState)[]) {
  await tx
    .update(connectors)
    .set({
      config: sql`${connectors.config} || jsonb_build_object('bigQuery',
        coalesce(${connectors.config} -> 'bigQuery', '{}'::jsonb) - ${`{${keys.join(",")}}`}::text[])`,
    })
    .where(eq(connectors.id, connectorId));
}

async function copyJob(
  ctx: BigQueryCtx,
  timeZone: string,
  force: boolean,
  stored: BigQueryState | null,
): Promise<boolean> {
  const bq = ctx.stats.ga4.bigQuery as NonNullable<NonNullable<SyncRunStats["ga4"]>["bigQuery"]>;
  const { currency, config } = await propertyConfig(ctx);
  const zoneOf = (day: string) => ga4ZoneOn(config, day, timeZone);
  let plan = await loadPlan(ctx);
  let state = stored;
  if (!plan) {
    if (!force && !bigQueryCheckDue(state, ctx.now())) return true;
    const checked = await saveBigQueryCheck(
      ctx.db,
      ctx.connectorId,
      ctx.ga4,
      ctx.bigQuery,
      ctx.propertyId,
      ctx.now(),
      ctx.log,
      ctx.signal,
    );
    state = checked.state;
    const { days } = checked;
    const link = state;
    bq.status = link.status;
    ctx.log(`GA4 BigQuery: ${link.message}`);
    const tables = link.intraday ?? [];
    const daily = new Set(days);
    // Days too big for the limit wait for a higher one. Days raw retention
    // saved as totals and removed are never copied again.
    const floor = await rawFloor(ctx.db, ctx.connectorId);
    const allowed = (d: string) => !tooBigFor(state, ctx.maxGb, d) && (!floor || d >= floor.day);
    // Days still filling that will not get their daily table read go back
    // to totals or are final (step 10).
    state = await endFilling(
      ctx,
      state,
      (d) => daily.has(d) && allowed(d),
      zoneOf,
      (d) => ga4ZonesOn(config, d, timeZone),
    );
    if (link.status !== "ready" || (!days.length && !tables.length)) return true;
    const copied = copiedSpans(state);
    const filling = new Set(intradayDays(state));
    // A day still filling from its intraday table is read from its daily
    // table as soon as that appears.
    const fresh = days.filter((d) => (!inSpans(copied, d) || filling.has(d)) && allowed(d));
    const rereadDue =
      !state.rereadAt || ctx.now().getTime() - Date.parse(state.rereadAt) >= REREAD_MS;
    const reread = rereadDue
      ? days.filter((d) => inSpans(copied, d)).slice(-BIGQUERY_FRESH_TABLES)
      : [];
    const again = [...new Set([...reread, ...fresh.filter((d) => filling.has(d))])];
    // Intraday tables of days without a daily table, until a read started
    // INTRADAY_SETTLE_MS after the day ended: hourly, or every 3 hours once
    // a full read of the day is big (intradayEvery).
    const intraday: string[] = [];
    const now = ctx.now().getTime();
    for (const d of tables) {
      if (daily.has(d) || !allowed(d)) continue;
      const kept = state.intradayReads?.find((r) => r.day === d);
      const last = Date.parse(kept?.at ?? "");
      const end = (await dayEnd(ctx.db, d, zoneOf(d))).getTime();
      if (Number.isFinite(last) && last >= end + INTRADAY_SETTLE_MS) continue;
      // Past the give-up time the day is settled or totals (endFilling).
      if (now >= end + INTRADAY_GIVE_UP_MS) continue;
      if (Number.isFinite(last) && now - last + INTRADAY_SLACK_MS < intradayEvery(kept)) continue;
      intraday.push(d);
    }
    // The newest tables are read again later: their reads keep which rows they wrote.
    const keepFrom = days.at(-KEEP_TABLES) ?? days[0];
    if (!fresh.length && !again.length && !intraday.length) {
      await dropExportRows(ctx.db, ctx.connectorId, keepFrom);
      return true;
    }
    plan = {
      project: link.project as string,
      location: link.location as string,
      dataset: link.dataset as string,
      // Intraday tables first: a long plan (a first copy of many days) must
      // not hold today's hourly read back. Then daily tables, oldest first.
      days: [...intraday.sort(), ...[...new Set([...again, ...fresh])].sort()],
      index: 0,
      reread: reread.length > 0,
      again,
      ...(intraday.length ? { intraday } : {}),
      ...(keepFrom ? { keepFrom } : {}),
    };
    await savePlan(ctx.db, ctx, plan);
    const dailyDays = plan.days.filter((d) => !intraday.includes(d));
    ctx.log(
      `GA4 BigQuery: ${plan.days.length} day table(s) to read${intraday.length ? ` (intraday ${intraday.join(", ")} first)` : ""}${dailyDays.length ? ` (${dailyDays[0]} to ${dailyDays.at(-1)})` : ""}`,
    );
  }
  const keyEvents = state?.keyEvents ?? [];
  const zoneOn = zoneOf;
  const zonesOn = (day: string) => ga4ZonesOn(config, day, timeZone);
  const floor = await rawFloor(ctx.db, ctx.connectorId);
  try {
    while (plan.index < plan.days.length) {
      if (!ctx.timeLeft()) return false;
      // A plan made before raw retention saved its days: skip them.
      if (floor && (plan.days[plan.index] as string) < floor.day) {
        plan.index++;
        delete plan.job;
        await savePlan(ctx.db, ctx, plan);
        continue;
      }
      const done = await copyDay(
        ctx,
        plan,
        plan.days[plan.index] as string,
        keyEvents,
        currency,
        zoneOn,
        zonesOn,
      );
      if (!done) return false;
    }
  } catch (error) {
    if (!(error instanceof BigQueryAccessError)) throw error;
    // The key signed in but lost a role (or the table went): say so, try again at the next check.
    const message = `The key (${ctx.bigQuery.auth.email}) cannot read ${plan.project}.${plan.dataset}: ${error.message}. Give it BigQuery Data Viewer and BigQuery Job User on that Google Cloud project.`;
    await ctx.db.transaction(async (tx) => {
      await saveState(tx, ctx.connectorId, { status: "no_access", message });
      await tx.delete(syncWindowWork).where(lane(ctx));
    });
    bq.status = "no_access";
    ctx.log(`GA4 BigQuery: ${message}`);
    return true;
  }
  const finished = plan;
  await ctx.db.transaction(async (tx) => {
    if (finished.reread)
      await saveState(tx, ctx.connectorId, { rereadAt: ctx.now().toISOString() });
    await tx.delete(syncWindowWork).where(lane(ctx));
    await dropExportRows(tx, ctx.connectorId, finished.keepFrom);
  });
  ctx.log("GA4 BigQuery: copy done");
  return true;
}

/** Drops the kept rows of reads of days before `from` (they are not read again). */
async function dropExportRows(tx: Tx, connectorId: string, from: string | undefined) {
  if (!from) return;
  await tx.execute(sql`
    delete from ga4_export_rows where connector_id = ${connectorId} and day < ${from}`);
}

/** The connector config, and the property's currency in it. */
async function propertyConfig(ctx: BigQueryCtx) {
  const [row] = await ctx.db
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId));
  const config = row?.config ?? {};
  const currency = config.currency;
  return { config, currency: typeof currency === "string" && currency ? currency : undefined };
}

/** Whether a read of the day other than `read` is kept (ga4_export_rows). */
async function earlierRead(tx: Tx, ctx: BigQueryCtx, day: string, read: string) {
  const [row] = await tx.execute<{ found: boolean }>(sql`
    select exists (select 1 from ga4_export_rows where connector_id = ${ctx.connectorId}
      and day = ${day} and read <> ${read}) as found`);
  return Boolean(row?.found);
}

/** The connector's BigQuery copy state, as stored now. */
async function stateOf(tx: Tx, ctx: BigQueryCtx) {
  const [row] = await tx
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId));
  return bigQueryState(row?.config ?? {});
}

/** Keeps which raw rows a read of a day wrote (ga4_export_rows). */
async function keepExportRows(
  tx: Tx,
  ctx: BigQueryCtx,
  day: string,
  read: string,
  records: RawBatch,
) {
  const rows = [
    ...records.pageviews.map((p) => ({
      connectorId: ctx.connectorId,
      day,
      read,
      kind: "pageview" as const,
      sourceId: p.sourcePageviewId,
      at: p.viewedAt,
    })),
    ...records.events.map((e) => ({
      connectorId: ctx.connectorId,
      day,
      read,
      kind: "event" as const,
      sourceId: e.sourceEventId,
      at: e.occurredAt,
    })),
  ];
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(ga4ExportRows)
      .values(rows.slice(i, i + 1000))
      .onConflictDoNothing();
}

/** A property day as UTC times [start, end), in the time zone that applied to it. */
interface DayRange {
  start: Date;
  end: Date;
}

/**
 * The hours that are surely the day's and no other day's: inside the day in
 * every zone it may have been in (ga4ZonesOn), and outside every
 * neighbouring day in every zone that day may have been in. Rows no read
 * kept are removed by these hours only, so a row of a neighbouring day (one
 * no read kept) is never taken for one of this day's. Around a time zone
 * change that is less than a whole day; null when no hour is left (then
 * nothing is removed by hours, and the caller leaves a note). Days two away
 * are checked too: zones 26 hours apart can reach them.
 */
async function dayRange(
  tx: Tx,
  day: string,
  zonesOn: (day: string) => string[],
): Promise<DayRange | null> {
  const pairs = [-2, -1, 0, 1, 2].flatMap((n) => {
    const d = addDays(day, n);
    return zonesOn(d).map((z) => ({ d, z }));
  });
  const rows = await tx.execute<{ d: string; s: number; e: number }>(sql`
    select p.d,
      extract(epoch from ((p.d::date)::timestamp at time zone p.z)) * 1000 as s,
      extract(epoch from ((p.d::date + 1)::timestamp at time zone p.z)) * 1000 as e
    from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) as p(d text, z text)`);
  let start = Number.NEGATIVE_INFINITY;
  let end = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    const s = Number(r.s);
    const e = Number(r.e);
    if (r.d === day) {
      start = Math.max(start, s);
      end = Math.min(end, e);
    } else if (r.d < day) start = Math.max(start, e);
    else end = Math.min(end, s);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start: new Date(start), end: new Date(end) };
}

/** The run's note for a day whose rows no read kept could not be told from a neighbour's. */
const noSureHours = (day: string) =>
  `GA4 BigQuery: ${day}'s hours all overlap a neighbouring day's around a time zone change, so its rows copied before Pragnatics kept its reads were not removed by hour`;

/**
 * The raw rows a day owns that `read` did not write: the connector's page
 * views and events in the day's hours, except rows a read of this day
 * (`read`) or of another day kept (ga4_export_rows). With `read` null, every
 * row of the day's hours that no other day kept.
 */
const dayRowsNot = (ctx: BigQueryCtx, day: string, range: DayRange, read: string | null) => sql`
  select 'pageview' as kind, x.source_pageview_id as source_id, x.viewed_at as at from pageviews x
  where x.connector_id = ${ctx.connectorId} and x.viewed_at >= ${range.start.toISOString()}::timestamptz
    and x.viewed_at < ${range.end.toISOString()}::timestamptz
    and not exists (select 1 from ga4_export_rows n where n.connector_id = x.connector_id
      and n.kind = 'pageview' and n.source_id = x.source_pageview_id and n.at = x.viewed_at
      and (n.day <> ${day} or n.read = ${read}))
  union all
  select 'event', x.source_event_id, x.occurred_at from events x
  where x.connector_id = ${ctx.connectorId} and x.occurred_at >= ${range.start.toISOString()}::timestamptz
    and x.occurred_at < ${range.end.toISOString()}::timestamptz
    and not exists (select 1 from ga4_export_rows n where n.connector_id = x.connector_id
      and n.kind = 'event' and n.source_id = x.source_event_id and n.at = x.occurred_at
      and (n.day <> ${day} or n.read = ${read}))`;

/**
 * The read `read` of a day is complete: the raw rows earlier reads of the day
 * wrote that this read does not have are removed (Google corrected the
 * export). A day copied before its reads were kept (ga4_export_rows started
 * empty: copies before it existed) has no earlier read to compare with: then
 * every raw row in the day's hours that this read did not write goes (the
 * day is replaced). Then only this read's rows stay kept. Run in the
 * transaction that writes the read's last page. Returns how many raw rows went.
 */
async function removeVanished(
  tx: Tx,
  ctx: BigQueryCtx,
  day: string,
  read: string,
  sessionNames: string[],
  /**
   * The day's sure hours (dayRange), when the day was raw before this read
   * and no earlier read of it was kept; "none" when no hour is sure: then no
   * row goes.
   */
  replace: DayRange | "none" | null,
): Promise<number> {
  if (replace === "none") {
    await tx.execute(sql`
      delete from ga4_export_rows where connector_id = ${ctx.connectorId} and day = ${day}
        and read <> ${read}`);
    return 0;
  }
  const old = replace
    ? dayRowsNot(ctx, day, replace, read)
    : sql`
      select o.kind, o.source_id, o.at from ga4_export_rows o
      where o.connector_id = ${ctx.connectorId} and o.day = ${day} and o.read <> ${read}
        and not exists (select 1 from ga4_export_rows n where n.connector_id = o.connector_id
          and n.day = o.day and n.read = ${read} and n.kind = o.kind and n.source_id = o.source_id
          and n.at = o.at)`;
  const gone = await removeRows(tx, ctx, old, sessionNames);
  await tx.execute(sql`
    delete from ga4_export_rows where connector_id = ${ctx.connectorId} and day = ${day}
      and read <> ${read}`);
  return gone;
}

/**
 * Removes the raw rows `old` lists (kind, source_id, at), with what depends
 * on them: visits left without activity (and visitors without visits) go;
 * the other visits' times, their visitors' first and last seen, the
 * once-per-session key events and then the visits' summaries are worked out
 * again. Returns how many raw rows went.
 */
async function removeRows(tx: Tx, ctx: BigQueryCtx, old: SQL, sessionNames: string[]) {
  const gone = await tx.execute<{ kind: string; visit_id: number; at: string }>(sql`
    with old as (${old}), p as (
      delete from pageviews x using old
      where old.kind = 'pageview' and x.connector_id = ${ctx.connectorId}
        and x.viewed_at = old.at and x.source_pageview_id = old.source_id
      returning x.visit_id, x.viewed_at as at
    ), e as (
      delete from events x using old
      where old.kind = 'event' and x.connector_id = ${ctx.connectorId}
        and x.occurred_at = old.at and x.source_event_id = old.source_id
      returning x.visit_id, x.occurred_at as at
    )
    select 'pageview' as kind, visit_id::float8 as visit_id, at::text from p
    union all select 'event', visit_id::float8, at::text from e`);
  if (!gone.length) return 0;
  const days = (kind: string) =>
    gone.filter((g) => g.kind === kind).map((g) => analyticsDay(new Date(g.at)));
  await markAnalytics(tx, ctx.connectorId, "pageviews", days("pageview"));
  await markAnalytics(tx, ctx.connectorId, "events", days("event"));
  // Their properties went with them (cascade).
  await markAnalytics(tx, ctx.connectorId, "event_properties", days("event"));
  const visitIds = [...new Set(gone.map((g) => Number(g.visit_id)))];
  const list = JSON.stringify(visitIds);
  // Each touched visit's visitor, and the earliest removed row of each visitor.
  const owners = await tx.execute<{ id: number; visitor_id: number }>(sql`
    select id::float8 as id, visitor_id::float8 as visitor_id from visits
    where id in (select value::bigint from jsonb_array_elements_text(${list}::jsonb))`);
  const ownerOf = new Map(owners.map((o) => [Number(o.id), Number(o.visitor_id)]));
  const firstGone = new Map<number, string>();
  for (const g of gone) {
    const visitor = ownerOf.get(Number(g.visit_id));
    if (visitor === undefined) continue;
    const at = new Date(g.at).toISOString();
    const known = firstGone.get(visitor);
    if (!known || at < known) firstGone.set(visitor, at);
  }
  // Visits without any activity left go, with visitors left without visits.
  const emptied = await tx.execute<{ id: number; visitor_id: number }>(sql`
    delete from visits v
    where v.id in (select value::bigint from jsonb_array_elements_text(${list}::jsonb))
      and not exists (select 1 from pageviews p where p.visit_id = v.id)
      and not exists (select 1 from events e where e.visit_id = v.id)
    returning v.id::float8 as id, v.visitor_id::float8 as visitor_id`);
  const block = (id: number) => String(Math.floor(Number(id) / ANALYTICS_BLOCK));
  await markAnalytics(
    tx,
    ctx.connectorId,
    "visits",
    emptied.map((v) => block(v.id)),
  );
  const visitorList = JSON.stringify([...new Set(emptied.map((v) => Number(v.visitor_id)))]);
  const lonely = await tx.execute<{ id: number }>(sql`
    delete from visitors r
    where r.id in (select value::bigint from jsonb_array_elements_text(${visitorList}::jsonb))
      and not exists (select 1 from visits v where v.visitor_id = r.id)
    returning r.id::float8 as id`);
  await markAnalytics(
    tx,
    ctx.connectorId,
    "visitors",
    lonely.map((v) => block(v.id)),
  );
  // The other visits: first to last activity again.
  const emptiedIds = new Set(emptied.map((v) => Number(v.id)));
  const kept = visitIds.filter((id) => !emptiedIds.has(id));
  let touched: { source: string }[] = [];
  if (kept.length) {
    const keptList = JSON.stringify(kept);
    touched = await tx.execute<{ source: string }>(sql`
      with a as (
        select visit_id, min(at) as first, max(at) as last from (
          select visit_id, viewed_at as at from pageviews
          where visit_id in (select value::bigint from jsonb_array_elements_text(${keptList}::jsonb))
          union all
          select visit_id, occurred_at from events
          where visit_id in (select value::bigint from jsonb_array_elements_text(${keptList}::jsonb))
        ) x group by visit_id
      )
      update visits v set started_at = a.first, ended_at = a.last
      from a where a.visit_id = v.id
      returning v.source_visit_id as source`);
  }
  // The visitors still there: last seen is their last visit's end; first
  // seen moves only when a removed row could have set it (GA4's first touch,
  // earlier than any removed row, stays).
  const lonelyIds = new Set(lonely.map((v) => Number(v.id)));
  const left = [...firstGone].filter(([id]) => !lonelyIds.has(id));
  if (left.length) {
    const seen = await tx.execute<{ id: number }>(sql`
      with g as (
        select (value ->> 0)::bigint as id, (value ->> 1)::timestamptz as gone
        from jsonb_array_elements(${JSON.stringify(left)}::jsonb)
      ), a as (
        select v.visitor_id, min(v.started_at) as first, max(v.ended_at) as last
        from visits v join g on g.id = v.visitor_id group by v.visitor_id
      )
      update visitors r set
        last_seen_at = a.last,
        first_seen_at = case when r.first_seen_at >= g.gone then a.first else r.first_seen_at end
      from g join a on a.visitor_id = g.id
      where r.id = g.id and (r.last_seen_at is distinct from a.last
        or (r.first_seen_at >= g.gone and r.first_seen_at is distinct from a.first))
      returning r.id::float8 as id`);
    await markAnalytics(
      tx,
      ctx.connectorId,
      "visitors",
      seen.map((v) => block(v.id)),
    );
  }
  // Once-per-session key events first (a removed first key event moves the
  // flag to the next one), then the summaries, which count key events.
  await resolveSessionKeyEvents(
    tx,
    ctx.connectorId,
    sessionNames,
    touched.map((t) => t.source),
  );
  if (kept.length) await refreshVisitSummaries(tx as Database, kept);
  return gone.length;
}

/**
 * A day that was raw and is no longer read from BigQuery (its table became
 * bigger than the limit): its raw rows go, in the same transaction it stops
 * being raw, so the day is answered by GA4's daily totals alone.
 */
async function dropRawDay(
  tx: Tx,
  ctx: BigQueryCtx,
  day: string,
  /** The day's sure hours (dayRange); null: none, only kept rows go. */
  range: DayRange | null,
  sessionNames: string[],
): Promise<number> {
  // The rows reads of the day kept, wherever their hours, and the rows no
  // read kept in the day's sure hours (dayRange).
  const kept = sql`
    select kind, source_id, at from ga4_export_rows
    where connector_id = ${ctx.connectorId} and day = ${day}`;
  const gone = await removeRows(
    tx,
    ctx,
    range ? sql`${dayRowsNot(ctx, day, range, null)} union ${kept}` : kept,
    sessionNames,
  );
  await tx.execute(sql`
    delete from ga4_export_rows where connector_id = ${ctx.connectorId} and day = ${day}`);
  return gone;
}

/**
 * Makes a day a totals day, in the caller's transaction (with the connector
 * row locked and `state` read under that lock): its raw rows go when `drop`
 * (dropRawDay), it leaves `intradayDays` and `intradayReads`, and when it was
 * raw it leaves `rawDays`, the `data` cursor follows the newest copied day
 * left, and the Data API reads its totals (onUncopied). Returns how many raw
 * rows went.
 */
async function toTotals(
  tx: Tx,
  ctx: BigQueryCtx,
  state: BigQueryState | null,
  day: string,
  drop: boolean,
  zoneOn: (day: string) => string,
  zonesOn: (day: string) => string[],
  sessionNames: string[],
): Promise<number> {
  let dropped = 0;
  if (drop) {
    const range = await dayRange(tx, day, zonesOn);
    if (!range) ctx.log(noSureHours(day));
    dropped = await dropRawDay(tx, ctx, day, range, sessionNames);
  }
  const intraday = streamed(state)
    ? {
        intradayDays: intradayDays(state).filter((d) => d !== day),
        intradayReads: readsWith(state, day),
      }
    : {};
  if (!inSpans(copiedSpans(state), day)) {
    if (streamed(state)) await saveState(tx, ctx.connectorId, intraday);
    return dropped;
  }
  const rawDays = withoutSpanDay(copiedSpans(state), day);
  await saveState(tx, ctx.connectorId, { rawDays, ...intraday });
  const newest = rawDays.at(-1)?.[1];
  if (newest)
    await setCursor(
      tx,
      ctx.connectorId,
      "data",
      await dataCursor(tx, { ...state, ...intraday } as BigQueryState, newest, zoneOn(newest)),
      true,
    );
  else
    await tx
      .delete(syncState)
      .where(and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "data")));
  await ctx.onUncopied?.(tx, [day]);
  ctx.onCopied(rawDays);
  return dropped;
}

/** The connector's BigQuery state, read with its row locked for the transaction. */
async function lockState(tx: Tx, ctx: BigQueryCtx) {
  const [row] = await tx
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId))
    .for("update");
  return bigQueryState(row?.config ?? {});
}

/**
 * Step 10: days still filling, and days whose intraday read was kept as
 * totals (pageview check), that will not get their daily table read: the
 * link check is not ready, or `readable` has no daily table for the day
 * INTRADAY_GIVE_UP_MS after it ended. A day still filling whose last read
 * started before the day settled (INTRADAY_SETTLE_MS) becomes a totals day
 * again (toTotals, as for a day too big); a day kept as totals loses its
 * uncounted rows. A day still filling whose last read settled keeps its rows
 * (they are everything Google streamed) and stops being "still filling" at
 * the give-up time. Returns the state as stored after.
 */
async function endFilling(
  ctx: BigQueryCtx,
  state: BigQueryState,
  /** Whether the day's daily table is listed and will be read. */
  readable: (day: string) => boolean,
  zoneOn: (day: string) => string,
  zonesOn: (day: string) => string[],
): Promise<BigQueryState> {
  const days = [
    ...new Set([...intradayDays(state), ...(state.intradayReads ?? []).map((r) => r.day)]),
  ].sort();
  if (!days.length) return state;
  const ready = state.status === "ready";
  const now = ctx.now().getTime();
  const sessionNames = (state.keyEvents ?? [])
    .filter((k) => k.once === "session")
    .map((k) => k.name);
  let changed = false;
  const bq = ctx.stats.ga4.bigQuery;
  for (const day of days) {
    if (readable(day)) continue;
    const end = (await dayEnd(ctx.db, day, zoneOn(day))).getTime();
    const late = now >= end + INTRADAY_GIVE_UP_MS;
    if (ready && !late) continue;
    const why = ready
      ? `no daily table ${INTRADAY_GIVE_UP_MS / HOUR_MS} hours after it ended`
      : `a BigQuery link that is not ready (${state.status})`;
    const done = await ctx.db.transaction(async (tx) => {
      const current = await lockState(tx, ctx);
      const read = current?.intradayReads?.find((r) => r.day === day);
      const at = Date.parse(read?.at ?? "");
      const settled = Number.isFinite(at) && at >= end + INTRADAY_SETTLE_MS;
      const filling = intradayDays(current).includes(day);
      if (filling && settled) {
        // Waits for the link to come back, until the give-up time.
        if (!late) return null;
        await saveState(tx, ctx.connectorId, {
          intradayDays: intradayDays(current).filter((d) => d !== day),
          intradayReads: readsWith(current, day),
        });
        return { outcome: "final" as const, dropped: 0 };
      }
      if (!filling && !read) return null;
      const dropped = await toTotals(tx, ctx, current, day, true, zoneOn, zonesOn, sessionNames);
      return { outcome: filling ? ("totals" as const) : ("held" as const), dropped };
    });
    if (!done) continue;
    changed = true;
    if (done.dropped && bq) bq.removed = (bq.removed ?? 0) + done.dropped;
    ctx.log(
      done.outcome === "totals"
        ? `GA4 BigQuery: ${day} was still filling from its intraday table and has ${why}: it is a totals day again (its ${done.dropped} raw rows removed; GA4's daily totals are read for it)`
        : done.outcome === "final"
          ? `GA4 BigQuery: ${day} has ${why}: its last intraday read (started after the day settled) stays as the day's raw rows`
          : `GA4 BigQuery: ${day} stays a totals day and its ${done.dropped} uncounted intraday rows are removed (${why})`,
    );
  }
  return changed ? ((await readState(ctx)) ?? state) : state;
}

/** A day table too big for the limit: kept as such, the day stays totals. */
async function markTooBig(tx: Tx, ctx: BigQueryCtx, day: string, error: BigQueryTooBig) {
  const [row] = await tx
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId))
    .for("update");
  const state = bigQueryState(row?.config ?? {});
  const entry: TooBigDay = {
    day,
    limitGb: ctx.maxGb,
    ...(error.neededBytes ? { neededGb: asGb(error.neededBytes) } : {}),
  };
  const tooBig = [...(state?.tooBig ?? []).filter((d) => d.day !== day), entry].sort((a, b) =>
    a.day.localeCompare(b.day),
  );
  await saveState(tx, ctx.connectorId, { tooBig });
  return state;
}

/**
 * Whether an intraday read is behind GA4's daily totals of the day: the
 * totals' pageviews and the read's, when the totals have more; else null.
 * The read's page views include those it had to skip (`cookieless`: no
 * visitor or visit ID, consent mode's cookieless pings), which GA4's
 * screenPageViews counts: without them such a day would stay totals forever.
 */
async function streamBehind(
  tx: Tx,
  ctx: BigQueryCtx,
  day: string,
  read: string,
  cookieless: number,
) {
  const [row] = await tx.execute<{ read: number; totals: number | null }>(sql`
    select (select count(*)::int from ga4_export_rows where connector_id = ${ctx.connectorId}
        and day = ${day} and read = ${read} and kind = 'pageview') as read,
      (select pageviews from totals_days where connector_id = ${ctx.connectorId}
        and date = ${day}) as totals`);
  const totals = row?.totals ?? null;
  const got = Number(row?.read ?? 0) + cookieless;
  return totals !== null && totals > got ? { read: got, totals } : null;
}

/** Reads one day table, page by page. Returns false when out of time. */
async function copyDay(
  ctx: BigQueryCtx,
  plan: Plan,
  day: string,
  keyEvents: Ga4KeyEvent[],
  currency: string | undefined,
  /** The property's time zone on a day (ga4ZoneOn). */
  zoneOn: (day: string) => string,
  /** Every time zone the day may have been in (ga4ZonesOn). */
  zonesOn: (day: string) => string[],
): Promise<boolean> {
  const sessionNames = keyEvents.filter((k) => k.once === "session").map((k) => k.name);
  const bq = ctx.stats.ga4.bigQuery as NonNullable<SyncRunStats["ga4"]>["bigQuery"] & object;
  let page: BigQueryPage | null = null;
  let carry: Ga4ExportRow[] = [];
  let batch = true;
  let read: string | undefined;
  /** Replace the day whole at the end (plan.job.replace); undefined until decided. */
  let replaceWhole: boolean | undefined;
  /** The day is read from its intraday table (streaming export). */
  const fromIntraday = Boolean(plan.intraday?.includes(day));
  const table = dayTable(day, fromIntraday);
  /** When this read's query started. */
  let startedAt: string | undefined;
  /** What this read's query billed (bytes processed). */
  let readBytes: number | undefined;
  /** Page views this read skipped (cookieless pings): GA4's totals count them. */
  let cookieless = 0;
  /** A read of this day was cut short before: its rows so far are written. */
  const interrupted = plan.job?.day === day;
  // A job saved before `replace` was kept (an older Pragnatics) is read again
  // from the start: whether the day is replaced whole must be decided before
  // its first rows are written, and its rows so far were never kept as a read.
  if (plan.job?.day === day && plan.job.replace === undefined)
    ctx.log(`GA4 BigQuery: ${day} was cut short by an older version; read again from the start`);
  else if (plan.job && plan.job.day === day) {
    const job = plan.job;
    replaceWhole = job.replace;
    try {
      page = await ctx.bigQuery.next(plan.project, job, job.pageToken, ctx.signal);
      carry = job.carry;
      batch = job.batch;
      read = job.read ?? job.jobId;
      startedAt = job.startedAt;
      readBytes = job.bytes;
      cookieless = job.cookieless ?? 0;
    } catch (error) {
      // Results are kept 24 hours: an older job is read again from the start.
      if (!(error instanceof BigQueryAccessError && error.status === 404)) throw error;
      page = null;
    }
  }
  const skipDay = async (tx: Tx) => {
    plan.index++;
    delete plan.job;
    await savePlan(tx, ctx, plan);
  };
  if (!page) {
    const run = (withBatch: boolean) =>
      ctx.bigQuery.query(
        plan.project,
        plan.location,
        dayQuery(plan.project, plan.dataset, day, withBatch, fromIntraday),
        ctx.signal,
        limitBytes(ctx.maxGb),
      );
    startedAt = ctx.now().toISOString();
    try {
      try {
        page = await run(true);
      } catch (error) {
        if (!lacksBatchFields(error)) throw error;
        batch = false;
        page = await run(false);
      }
    } catch (error) {
      if (error instanceof BigQueryTooBig) {
        // Nothing was read or billed: the day stays totals, with a note.
        ctx.log(`GA4 BigQuery: table ${table} skipped: ${error.message}`);
        let dropped = 0;
        await ctx.db.transaction(async (tx) => {
          const state = await markTooBig(tx, ctx, day, error);
          // A day copied before (read again now) is no longer raw: its raw
          // rows go and GA4's daily totals are read for it, so the day is
          // never stale rows without totals. A read cut short (its job's
          // results gone) wrote part of the day, and an intraday read kept
          // as totals wrote all of it: those rows go too, or they would be
          // counted with GA4's totals.
          const drop =
            inSpans(copiedSpans(state), day) ||
            interrupted ||
            (await earlierRead(tx, ctx, day, ""));
          dropped = await toTotals(tx, ctx, state, day, drop, zoneOn, zonesOn, sessionNames);
          await skipDay(tx);
        });
        bq.tooBig = (bq.tooBig ?? 0) + 1;
        if (dropped) bq.removed = (bq.removed ?? 0) + dropped;
        if (dropped)
          ctx.log(
            `GA4 BigQuery: ${day} is a totals day again (its ${dropped} raw rows removed; GA4's daily totals are read for it)`,
          );
        return true;
      }
      if (error instanceof BigQueryAccessError && error.status === 404) {
        // Google deleted the table (60 days without billing) before it was
        // read. An intraday table goes once its daily table is complete: the
        // day stays as it is until the next check reads the daily table.
        ctx.log(
          fromIntraday
            ? `GA4 BigQuery: table ${table} is gone (Google deletes it once the day table is complete); the day table is read when it is listed`
            : `GA4 BigQuery: table ${table} is gone; skipped`,
        );
        await ctx.db.transaction(skipDay);
        return true;
      }
      throw error;
    }
    read = page.jobId;
    readBytes = page.bytes;
    bq.jobs = (bq.jobs ?? 0) + 1;
    bq.bytes = (bq.bytes ?? 0) + page.bytes;
  }
  const thisRead = read as string;
  // Reads of the newest day tables keep which rows they wrote: they are read
  // again. A day read again keeps them while it is read, whatever its age.
  // An intraday read keeps them whatever the day's age: the daily table replaces it.
  const keep = !plan.keepFrom || day >= plan.keepFrom || fromIntraday;
  const record = keep || Boolean(plan.again?.includes(day));
  for (;;) {
    const current: BigQueryPage = page;
    const last = current.pageToken === null;
    let rows = [...carry, ...(current.rows as unknown as Ga4ExportRow[])];
    carry = [];
    // A visit cut by the page end waits for the next page, so each visit is written whole.
    if (!last && rows.length) {
      const key = visitKey(rows.at(-1) as Ga4ExportRow);
      if (key) {
        let cut = rows.length;
        while (cut > 0 && visitKey(rows[cut - 1] as Ga4ExportRow) === key) cut--;
        carry = rows.slice(cut);
        rows = rows.slice(0, cut);
      }
    }
    const { batch: records, skipped } = translateExportRows(rows, { keyEvents, currency });
    // Rows without a visit key are never carried (above): each is counted once.
    for (const r of rows) if (r.event_name === "page_view" && !visitKey(r)) cookieless++;
    let removed = 0;
    let held: { read: number; totals: number } | null = null;
    await ctx.db.transaction(async (tx) => {
      // Before this read writes anything: a day copied before this read with
      // no earlier read kept (copied before ga4_export_rows existed) is
      // replaced whole when the read ends.
      if (replaceWhole === undefined)
        replaceWhole =
          record &&
          inSpans(copiedSpans(await stateOf(tx, ctx)), day) &&
          !(await earlierRead(tx, ctx, day, thisRead));
      await ingestBatch(tx, { connectorId: ctx.connectorId, pageKeys: ctx.pageKeys }, records);
      await resolveSessionKeyEvents(
        tx,
        ctx.connectorId,
        sessionNames,
        records.visits.map((v) => v.sourceVisitId),
      );
      if (record) await keepExportRows(tx, ctx, day, thisRead, records);
      if (last) {
        // The day's table is copied whole: from now on the day is raw, and
        // it holds exactly this read's rows.
        const state = await tx
          .select({ config: connectors.config })
          .from(connectors)
          .where(eq(connectors.id, ctx.connectorId))
          .for("update")
          .then((r) => bigQueryState(r[0]?.config ?? {}));
        const replace = replaceWhole ? await dayRange(tx, day, zonesOn) : null;
        if (replaceWhole && !replace) ctx.log(noSureHours(day));
        removed = await removeVanished(
          tx,
          ctx,
          day,
          thisRead,
          sessionNames,
          replaceWhole ? (replace ?? "none") : null,
        );
        if (!keep)
          await tx.execute(sql`
            delete from ga4_export_rows where connector_id = ${ctx.connectorId} and day = ${day}`);
        const tooBig = (state?.tooBig ?? []).filter((d) => d.day !== day);
        // A day read from its intraday table becomes raw only when GA4's
        // totals of it (still stored: the day was not raw) have no more
        // pageviews than the read: the stream may be behind or have a gap,
        // and a day never loses numbers by becoming raw.
        const behind =
          fromIntraday && !inSpans(copiedSpans(state), day)
            ? await streamBehind(tx, ctx, day, thisRead, cookieless)
            : null;
        const intraday = fromIntraday
          ? {
              intradayDays: behind
                ? intradayDays(state)
                : [...new Set([...intradayDays(state), day])].sort(),
              intradayReads: readsWith(state, day, {
                at: startedAt ?? ctx.now().toISOString(),
                ...(readBytes !== undefined ? { bytes: readBytes } : {}),
              }),
            }
          : streamed(state)
            ? {
                // The daily table replaced what the stream had.
                intradayDays: intradayDays(state).filter((d) => d !== day),
                intradayReads: readsWith(state, day),
              }
            : {};
        held = behind;
        const rawDays = behind ? copiedSpans(state) : withSpanDay(copiedSpans(state), day);
        if (!behind) await dropTotalsDay(tx, ctx.connectorId, day);
        const next = { ...state, rawDays, tooBig, ...intraday } as BigQueryState;
        await saveState(tx, ctx.connectorId, { rawDays, tooBig, ...intraday });
        // Raw rows reach the end of the newest copied day (or, still
        // filling, the start of its last read).
        const newest = rawDays.at(-1)?.[1];
        if (newest)
          await setCursor(
            tx,
            ctx.connectorId,
            "data",
            await dataCursor(tx, next, newest, zoneOn(newest)),
            true,
          );
        ctx.onCopied(rawDays);
        plan.index++;
        delete plan.job;
      } else
        plan.job = {
          day,
          jobId: current.jobId,
          location: current.location,
          pageToken: current.pageToken as string,
          batch,
          carry,
          read: thisRead,
          replace: replaceWhole,
          ...(startedAt ? { startedAt } : {}),
          ...(readBytes !== undefined ? { bytes: readBytes } : {}),
          ...(cookieless ? { cookieless } : {}),
        };
      await savePlan(tx, ctx, plan);
    });
    bq.pageviews = (bq.pageviews ?? 0) + records.pageviews.length;
    bq.events = (bq.events ?? 0) + records.events.filter((e) => !e.engagementOnly).length;
    if (removed) bq.removed = (bq.removed ?? 0) + removed;
    for (const reason of ["noVisitor", "noVisit", "broken"] as const)
      if (skipped[reason]) bq.skipped = (bq.skipped ?? 0) + skipped[reason];
    if (skipped.unknownCountries.length)
      ctx.log(`GA4 BigQuery: no ISO code for ${skipped.unknownCountries.join(", ")}`);
    if (last) {
      const kept = held as { read: number; totals: number } | null;
      if (kept) {
        bq.intradayBehind = (bq.intradayBehind ?? 0) + 1;
        ctx.log(
          `GA4 BigQuery: ${table} has ${kept.read} pageviews, GA4's daily totals ${kept.totals}: ${day} stays a totals day and is read again at the next check`,
        );
        return true;
      }
      bq.days = (bq.days ?? 0) + 1;
      if (fromIntraday) bq.intraday = (bq.intraday ?? 0) + 1;
      ctx.log(
        `GA4 BigQuery: ${day} copied${fromIntraday ? " from its intraday table (still filling)" : ""}${removed ? ` (${removed} rows Google no longer exports removed)` : ""}`,
      );
      return true;
    }
    if (!ctx.timeLeft()) return false;
    page = await ctx.bigQuery.next(
      plan.project,
      { jobId: current.jobId, location: current.location },
      current.pageToken as string,
      ctx.signal,
    );
  }
}
