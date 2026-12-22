// The re-count's plan: the tables in order, each step's ID, the batch sizes and the months to go through.

import { adPageKey } from "@pragnatics/core";
import { type AnalyticsKind, analyticsMonths, type PageRules } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import type { Tx } from "./rules.ts";

// ---------------------------------------------------------------------------
// The re-count
// ---------------------------------------------------------------------------

export interface Table {
  name: string;
  /** The column steps are cut by (one step a month). */
  time: string;
  timestamp?: boolean;
  /** `raw`: hostname, url_path and url_query. Otherwise one column with a URL or path. */
  source: "raw" | string;
  /** Which rows have page keys. */
  where?: string;
  /** The counting copy's part this table's rows are in (packages/analytics). */
  copy?: AnalyticsKind;
  /** The copy's parts are days (totals_hours: one file per day), not months. */
  dayParts?: boolean;
  /** How the source column becomes a key, as its sync builds it: pageKeyOf unless said. */
  keyOf?: (page: string, rules: PageRules) => string;
}

/** Every table whose rows keep a page key, in the order they are re-counted. */
export const TABLES: Table[] = [
  { name: "pageviews", time: "viewed_at", timestamp: true, source: "raw", copy: "pageviews" },
  {
    name: "events",
    time: "occurred_at",
    timestamp: true,
    source: "raw",
    where: "url_path is not null",
    copy: "events",
  },
  // visits: entry and exit pages, from the pageviews just re-counted (see visitsStep).
  { name: "visits", time: "started_at", timestamp: true, source: "visits", copy: "visits" },
  {
    name: "totals_breakdowns",
    time: "date",
    source: "path",
    // Month rows too (raw data retention's page_month and entry_page_month):
    // two paths that become one key are both counted for it (their numbers
    // add up; their visitors are at least the larger and at most the sum).
    where: "kind in ('page', 'entry_page', 'page_split', 'page_month', 'entry_page_month')",
    copy: "totals_breakdowns",
  },
  {
    name: "totals_period_visitors",
    time: "start",
    source: "value",
    where: "kind in ('page', 'entry_page')",
    copy: "totals_period_visitors",
  },
  { name: "gsc_pages", time: "date", source: "page" },
  { name: "gsc_query_pages", time: "date", source: "page" },
  { name: "gsc_url_inspection", time: "day", source: "page" },
  { name: "bing_pages", time: "week", source: "page" },
  { name: "bing_page_terms", time: "week", source: "page" },
  { name: "bing_positions", time: "week", source: "page" },
  { name: "bing_url_info", time: "day", source: "page" },
  { name: "bing_backlinks", time: "day", source: "page" },
  // Ad networks' pages: built as the ad sync builds them (adPageKey).
  { name: "ad_pages", time: "date", source: "page", keyOf: adPageKey },
  { name: "ad_pages_next", time: "date", source: "page", keyOf: adPageKey },
  // GA4's hours of totals days: built from
  // the path as the daily rows are. Last, so a re-count saved before these
  // were added keeps its place (steps are numbered by this list).
  // Pages of hour reads not finished yet first: a read swaps its staged rows
  // in with the keys they have, so a re-count stopped between these two steps
  // can only bring in rows already re-keyed.
  {
    name: "totals_hours_stage",
    time: "date",
    source: "path",
    where: "kind in ('page', 'entry_page')",
  },
  {
    name: "totals_hours",
    time: "date",
    source: "path",
    where: "kind in ('page', 'entry_page')",
    copy: "totals_hours",
    dayParts: true,
  },
];

/**
 * Distinct sources (or visits) done in one transaction: a month of a big
 * site is many batches, so the re-count's memory stays small and it can
 * stop at the deadline within a month.
 */
export const RECOUNT_BATCH = 5000;

/** The smallest batch: one that ran out of time is halved down to this. */
export const RECOUNT_MIN_BATCH = 100;
/** How far past the re-count's deadline one statement may run before it is stopped. */
export const RECOUNT_GRACE_MS = 30_000;

/**
 * Sources in the next batch: as many as fit in half the time left at the
 * last batch's pace (`msPerSource`), at least RECOUNT_MIN_BATCH and at most
 * `full`. Without a pace yet: `hint` (the size left by a batch that ran out
 * of time), else `full`.
 */
export function recountBatchSize(a: {
  full: number;
  hint?: number;
  left: number | null;
  msPerSource: number | null;
}): number {
  const min = Math.min(RECOUNT_MIN_BATCH, a.full);
  if (a.left === null || a.msPerSource === null)
    return Math.max(min, Math.min(a.full, a.hint ?? a.full));
  const fit = Math.floor(a.left / 2 / Math.max(a.msPerSource, 1e-6));
  return Math.max(min, Math.min(a.full, fit));
}

/** Postgres stopped a statement at statement_timeout (57014), anywhere in the error's causes. */
export const isStatementTimeout = (error: unknown) => {
  for (let e = error; e; e = (e as { cause?: unknown }).cause)
    if ((e as { code?: unknown }).code === "57014") return true;
  return false;
};

/** A step's place: the table's index and the month, comparable as text. */
export const stepId = (table: number, month: string) =>
  `${String(table).padStart(2, "0")}:${month}`;
/**
 * The last steps: page group lists and rules, and site pages, of each of
 * the connector's projects (in project ID order), then the note on events
 * stored without their query string.
 */
export const referencesStep = (projectId: string) =>
  stepId(TABLES.length, `references:${projectId}`);
/** A project's group rules, after its keys (rebuildProjectRules). */
export const rulesStep = (projectId: string) => `${referencesStep(projectId)}:rules`;
export const EVENTS_NOTE_STEP = stepId(TABLES.length + 1, "events");

/** Months (YYYY-MM-01) with rows of this connector in the table, first to last. */
export async function monthsOf(db: Tx, t: Table, connectorId: string): Promise<string[]> {
  const [range] = await db.execute<{ first: string | null; last: string | null }>(sql`
    select (min(${sql.raw(t.time)}) ${t.timestamp ? sql.raw("at time zone 'UTC'") : sql``})::date::text as first,
      (max(${sql.raw(t.time)}) ${t.timestamp ? sql.raw("at time zone 'UTC'") : sql``})::date::text as last
    from ${sql.raw(t.name)} where connector_id = ${connectorId}`);
  if (!range?.first || !range.last) return [];
  return analyticsMonths(range.first, range.last).map((m) => `${m}-01`);
}

export const nextMonth = (month: string) => {
  const d = new Date(`${month}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
};

/** One batch: how many rows changed, and the last source done (null: the month is done). */
export interface BatchResult {
  rows: number;
  next: string[] | null;
}
