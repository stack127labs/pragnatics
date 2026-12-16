// Google Analytics 4 sync.
//
// The worker (every 5 minutes) asks `ga4Due` whether a GA4
// connector has work, then runs `syncGa4`:
//
// - Daily job: new days, the last 3 days again for every table (GA4 changes
//   data for 24 to 48 hours), the last 12 days for the tables with key events
//   (key events can change for 12 days), the current ISO week and month of
//   GA4's own users, and the current and previous ISO week and month of GA4's
//   own users per breakdown value.
// - First copy: from the property's first day, one month per table, newest
//   month first. Each report is paged at 250,000 rows with `offset`; the
//   plan and the place in it are saved after every page, so a stop or the
//   token budget only pauses it.
// - Period users: after the first copy, GA4's own users per ISO week and
//   month for every breakdown (totals_period_visitors) over the whole history, one
//   month at a time, newest first. It has its own stream (ga4_periods), so a
//   connector copied before it existed gets it by itself on the next sync.
// - Page split days GA4 cut short (an "(other)" row: too many rows that day)
//   are asked again in smaller pieces (per device, then channel group, then
//   continent) until no piece is cut or a safety limit is reached; the day
//   keeps its flag only when still cut. Days with more rows than the
//   connector keeps are asked again the same way, each piece with a limit
//   of its own. With a query allowlist, the split is asked in two reports
//   GA4 filters by page view: the page views whose query string holds no
//   kept parameter, without query strings (so campaign tags and click IDs
//   don't multiply its rows), and those whose query string holds one.
// - Tokens: GA4 says after every answer how many are left. At 10% or less,
//   the client stops and the connector waits for the reset (daily at midnight
//   Pacific, hourly at the next hour). One request at a time; after 3 server
//   errors the connector waits an hour; a 429 pauses it.
// - The property's time zone and currency come with every report (GA4's
//   response metadata). A change is kept on the connector (config.timeZone,
//   config.currency, and config.propertyChanges with a note), and the days it
//   affects are read again (ga4-reread): every stored day's revenue for a new
//   currency, the last week for a new time zone (GA4 does not move older days).
// - Days are the property's days (its time zone), stored as GA4 gives them.
//   Users are never added up: totals_period_visitors keeps GA4's own week and
//   month users, for the site and per breakdown value.
//
// This is GA4's clean up step: it turns GA4's
// reports into Pragnatics' totals tables (totals_days, totals_breakdowns,
// totals_period_visitors, totals_day_state) with Pragnatics names, page keys and
// ISO country codes. Nothing after it knows the data came from GA4.

import { randomUUID } from "node:crypto";
import {
  BigQueryClient,
  GA4_REPORTS,
  GA4_ROWS_PER_CALL,
  Ga4Client,
  type Ga4Config,
  type Ga4Period,
  type Ga4PeriodKind,
  type Ga4Reject,
  type Ga4Report,
  type Ga4ReportName,
  type Ga4ReportOptions,
  type Ga4Row,
  ga4Config,
  ga4Key,
  ga4PeriodReport,
  ga4SplitQueryFilter,
  HttpError,
  type ServiceAccountKey,
} from "@pragnatics/connectors";
import { type PageKeySettings, PragnaticsError, pageKeyOf } from "@pragnatics/core";
import {
  type AnalyticsKind,
  analyticsMonths,
  assertDatabaseCurrent,
  type createDb,
  type Database,
  MAINTENANCE_LOCK,
  markAnalytics,
  pageRulesOf,
  schema,
} from "@pragnatics/db";
import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { setCursor, storableRaw, upsert } from "./bing.ts";
import { causeChain, withKeys } from "./credentials.ts";
import { dailyDueAt, dueBy, failedRetryAt } from "./due.ts";
import { describeError, isPermanentFailure, type SyncOptions, type SyncOutcome } from "./engine.ts";
import {
  BIGQUERY_SCOPE,
  bigQueryCheckDue,
  bigQueryJob,
  bigQueryState,
  bigQueryWaiting,
  copiedSpans,
  inSpans,
} from "./ga4-bigquery.ts";
import { GA4_CHANNEL_GROUPS, ga4Channel } from "./ga4-channels.ts";
import { askGroupVisitorsAhead } from "./ga4-group-visitors.ts";
import {
  checkHourKind,
  cutMinutes,
  GA4_HOUR_KINDS,
  type HourItem,
  type HoursCtx,
  hourItems,
  linkedZones,
  midnight,
  runHourItem,
  zonesDiffer,
} from "./ga4-hours.ts";
import { askRangeVisitorsAhead } from "./ga4-range-visitors.ts";
import { ga4ZoneOn as zoneOnDay } from "./ga4-zones.ts";

const {
  connectors,
  syncState,
  syncRuns,
  syncRejects,
  syncWindowWork,
  totalsDays,
  totalsBreakdowns,
  totalsPeriodVisitors,
  totalsDayState,
} = schema;

type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
type SyncRunStats = schema.SyncRunStats;

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;
/** A 429 without a time: wait at least this long. */
const QUOTA_WAIT_MS = 15 * MINUTE;
/** Days every table reads again (GA4 changes data for 24 to 48 hours). */
export const GA4_FRESH_DAYS = 3;
/** Days the tables with key events read again (key events change for up to 12 days). */
export const GA4_KEY_EVENT_DAYS = 12;
const HISTORY_SCOPE = "ga4-history";
const DAILY_SCOPE = "ga4-daily";
const PERIODS_SCOPE = "ga4-periods";
/** Days read again after the property's time zone or currency changed. */
const REREAD_SCOPE = "ga4-reread";
/** The hours of the whole history. */
const HOURS_SCOPE = "ga4-hours";
/** Yesterday's and today's hours and day totals, every GA4_TODAY_MS. */
const TODAY_SCOPE = "ga4-today";
/** How often the today job reads yesterday's and today's hours (the worker runs every 5 minutes). */
export const GA4_TODAY_MS = 15 * 60_000;
/** The tables with revenue: read again for every stored day when the currency changes. */
const REVENUE_TABLES: Ga4Table[] = ["daily", "sources"];

/** A change of the property's time zone or currency, kept on the connector (config.propertyChanges). */
export interface Ga4PropertyChange {
  field: "timeZone" | "currency";
  from: string;
  to: string;
  /** When Pragnatics saw it, and the property's day then (in the new time zone). */
  at: string;
  day: string;
  /**
   * Time zone changes: the property's day (in the old zone) when the last
   * daily read before it finished (ga4_daily), absent when there was none.
   * GA4 made the change at some moment between then and `at`: after a pause
   * in syncing, every day from this one to `day` may be in either zone
   * (ga4ZonesOn).
   */
  since?: string;
  /** The days it affects are read again: [first, last]. */
  reread: [string, string] | null;
  /** That read is done. */
  rereadDone?: boolean;
}

/** The changes kept on a connector's config, oldest first. */
export function propertyChanges(config: Record<string, unknown>): Ga4PropertyChange[] {
  const list = config.propertyChanges;
  return Array.isArray(list) ? (list as Ga4PropertyChange[]) : [];
}

/** One plain note per change, for people (connector settings, CLI). */
export function propertyChangeNotes(config: Record<string, unknown>): string[] {
  return propertyChanges(config).map((c) =>
    c.field === "currency"
      ? `GA4's currency changed from ${c.from} to ${c.to} (seen ${c.day}). ${
          c.rereadDone
            ? `GA4's daily totals' revenue was read again for every stored day, so all of it is in ${c.to}.`
            : `Pragnatics is reading GA4's daily totals' revenue again for every stored day (${c.reread?.[0]} to ${c.reread?.[1]}); until it is done, some days' revenue is still in ${c.from}, so answers give no currency for it.`
        } Raw days copied from BigQuery keep their revenue in US dollars (USD), as GA4's export gives it.`
      : `GA4's time zone changed from ${c.from} to ${c.to} (seen ${c.day}). GA4 does not move older days: days before ${c.day} are ${c.from} days, later days are ${c.to} days, so the day of the change can look short or long.${
          c.rereadDone
            ? ""
            : ` The last days (${c.reread?.[0]} to ${c.reread?.[1]}) are being read again.`
        }`,
  );
}
/** Days back the daily job reads GA4's own users per breakdown: the previous ISO week (and month, early in a month) too. */
export const GA4_PERIOD_DAYS = 7;
const NOTHING_ELSE =
  "GA4 has no re-import or history copy command: the sync copies from the property's first day by itself and reads recent days again";

/** The tables Pragnatics keeps, and the GA4 reports that fill each (in order). */
export const GA4_TABLES = {
  daily: ["daily", "dailyRates"],
  users: ["usersWeek", "usersMonth"],
  pages: ["pages", "titles"],
  landing: ["landing"],
  sources: ["sources"],
  geo: ["geo"],
  tech: ["tech"],
  events: ["events"],
  split: ["split"],
  // GA4's own users per week or month for one breakdown (item.kind, item.period).
  periods: ["period"],
} as const satisfies Record<string, readonly (Ga4ReportName | "period")[]>;
export type Ga4Table = keyof typeof GA4_TABLES;
/** A report a table is read from; the split's rows with kept query parameters too (partsOf). */
type PartName = (typeof GA4_TABLES)[Ga4Table][number] | "splitQuery";

/**
 * The reports a table is read from: GA4_TABLES, and for the page split of a
 * connector that keeps query parameters, the split of the page views whose
 * query string holds no kept parameter (asked without query strings), then
 * the page views whose query string holds one (asked with it). GA4 filters
 * the page views of each, so a session counts on every row it visited: no
 * number is taken from another row.
 */
const partsOf = (ctx: Ctx, table: Ga4Table): readonly PartName[] =>
  table === "split" && keptFilter(ctx) ? ["split", "splitQuery"] : GA4_TABLES[table];

/**
 * The split filter of the page views whose query string holds a kept
 * parameter (ga4SplitQueryFilter); null when the connector keeps none, or
 * when the allowlist is too long for GA4's filters (see splitDropsQuery).
 */
const keptFilter = (ctx: Ctx) =>
  ctx.pageKeys.queryAllowlist.length > 0 ? ga4SplitQueryFilter(ctx.pageKeys.queryAllowlist) : null;

/**
 * The connector keeps query parameters, but the allowlist is too long to
 * filter on in GA4: the split is asked without query strings, so its pages
 * have no kept parameters, and its days say so (SPLIT_NO_QUERY).
 */
const splitDropsQuery = (ctx: Ctx) => ctx.pageKeys.queryAllowlist.length > 0 && !keptFilter(ctx);

/** Day state kind of the page split days read without their kept query parameters. */
export const SPLIT_NO_QUERY = "page_split_no_query";

/**
 * How a page split day that was cut short (GA4's "(other)" row, or more rows
 * than the connector keeps a day) is asked again: in pieces by device, then
 * each piece still cut by channel group, then by continent. Each level also
 * has a piece for every other value, so the pieces cover the whole day. Each
 * piece keeps up to the connector's row limit of its own.
 */
const SPLIT_PIECE_LEVELS: { dim: string; values: string[] }[] = [
  { dim: "deviceCategory", values: ["desktop", "mobile", "tablet", "smart tv"] },
  { dim: "sessionDefaultChannelGroup", values: Object.keys(GA4_CHANNEL_GROUPS) },
  { dim: "continent", values: ["Africa", "Americas", "Asia", "Europe", "Oceania"] },
];
/** At most this many pieces for one day (a safety limit on requests and tokens). */
export const GA4_SPLIT_MAX_PIECES = 120;

/** A piece of a page split day: dimension tests, all of them. */
interface SplitPiece {
  filters: { dim: string; values: string[]; not?: boolean }[];
}

/**
 * A piece's smaller pieces: one per value of the next level, and one for
 * every other value. The values are those of the piece's own rows when the
 * report has the level's dimension (so no request goes to a value the piece
 * doesn't have; its "(other)" row's values are in the last piece), else the
 * level's list.
 */
function smallerPieces(piece: SplitPiece, report?: Ga4Report): SplitPiece[] {
  const level = SPLIT_PIECE_LEVELS[piece.filters.length];
  if (!level) return [];
  const at = (GA4_REPORTS.split.dimensions as readonly string[]).indexOf(level.dim);
  const seen =
    report && at > 0
      ? [...new Set(report.rows.map((r) => r.keys[at] ?? ""))].filter((v) => v && v !== "(other)")
      : [];
  const values = seen.length ? seen : level.values;
  return [
    ...values.map((v) => ({ filters: [...piece.filters, { dim: level.dim, values: [v] }] })),
    { filters: [...piece.filters, { dim: level.dim, values, not: true }] },
  ];
}

/** A piece as GA4's dimension filter (null: the whole day). */
function pieceFilter(piece: SplitPiece | undefined): Record<string, unknown> | null {
  const parts = (piece?.filters ?? []).map((f) => {
    const test = {
      filter: { fieldName: f.dim, inListFilter: { values: f.values, caseSensitive: false } },
    };
    return f.not ? { notExpression: test } : test;
  });
  if (!parts.length) return null;
  return parts.length === 1
    ? (parts[0] as Record<string, unknown>)
    : { andGroup: { expressions: parts } };
}

/** Both filters (either may be null). */
const bothFilters = (a: Record<string, unknown> | null, b: Record<string, unknown> | null) =>
  a && b ? { andGroup: { expressions: [a, b] } } : (a ?? b);

/** GA4 grouped some of the report's rows into "(other)": it is cut short. */
const cutShort = (report: Ga4Report) =>
  report.otherRow || report.rows.some((r) => r.keys.slice(1).includes("(other)"));
/** Every breakdown of GA4's own week and month users, in the order they are read. */
export const GA4_PERIOD_KINDS = [
  "page",
  "landing",
  "channel",
  "source",
  "medium",
  "campaign",
  "source_medium",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
] as const satisfies readonly Ga4PeriodKind[];
/** GA4's breakdowns of week and month users as Pragnatics' period visitor kinds. */
const PERIOD_KIND: Record<Ga4PeriodKind, schema.PeriodVisitorKind> = {
  page: "page",
  landing: "entry_page",
  channel: "channel",
  source: "utm_source",
  medium: "utm_medium",
  campaign: "utm_campaign",
  source_medium: "utm_source_medium",
  country: "country",
  region: "region",
  city: "city",
  device: "device",
  browser: "browser",
  os: "os",
  event: "event",
};
/** Tables with key events, read again for 12 days. */
const KEY_EVENT_TABLES = new Set<Ga4Table>(["daily", "pages", "landing", "sources", "events"]);
/** Order of the first copy within a month: day totals first. */
const MONTH_TABLES: Ga4Table[] = [
  "daily",
  "pages",
  "landing",
  "sources",
  "geo",
  "tech",
  "events",
  "split",
];

/** GA4's breakdown reports as Pragnatics' breakdown kinds (totals_breakdowns). */
const BREAKDOWN_KIND = {
  pages: "page",
  landing: "entry_page",
  sources: "traffic",
  geo: "place",
  tech: "tech",
  events: "event",
  split: "page_split",
} as const satisfies Partial<Record<Ga4Table, schema.TotalsKind>>;
type BreakdownTable = keyof typeof BREAKDOWN_KIND;

/**
 * GA4's automatic events that are not Pragnatics events: page_view is a pageview, the others mark visits and engagement. Pragnatics'
 * events are every other event name, so a day's events come from the events
 * report (per name), and reports without a per-name split have no events.
 */
export const GA4_NOT_EVENTS = ["page_view", "session_start", "first_visit", "user_engagement"];
const notEvent = (name: string | undefined) => GA4_NOT_EVENTS.includes(name ?? "");

export interface Ga4SyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the GA4 client. Tests point it at a local server. */
  createGa4Client?: (key: ServiceAccountKey, config: Ga4Config) => Ga4Client;
  /** Builds the BigQuery client. Tests point it at a local server. */
  createBigQueryClient?: (key: ServiceAccountKey) => BigQueryClient;
  /**
   * Read the hours of totals days. Default
   * true; tests of other parts of the sync turn it off to keep their reports few.
   */
  hours?: boolean;
}

// ---------------------------------------------------------------------------
// Days: the property's own days.
// ---------------------------------------------------------------------------

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/** Today in a time zone (YYYY-MM-DD). */
export const dayIn = (timeZone: string, now: Date) => {
  let fmt = dayFormatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormatters.set(timeZone, fmt);
  }
  return fmt.format(now);
};

export const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
/** The later of some days (YYYY-MM-DD sorts as text). */
const latest = (...days: string[]) => days.sort().at(-1) as string;
const monthStart = (day: string) => `${day.slice(0, 7)}-01`;
const monthEnd = (day: string) => {
  const d = new Date(`${monthStart(day)}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
};
/** The Monday of a day's ISO week. */
export const weekStart = (day: string) =>
  addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
/** The first Monday on or after a day. */
const mondayFrom = (day: string) => (weekStart(day) === day ? day : addDays(weekStart(day), 7));
const earliest = (...days: string[]) => days.sort()[0] as string;
/** The last day of the ISO week or month that starts on `start`. */
const periodEnd = (period: Ga4Period, start: string) =>
  period === "week" ? addDays(start, 6) : monthEnd(start);
/** The starts of the ISO weeks or months that [from, to] reads. */
function periodStarts(period: Ga4Period, from: string, to: string) {
  const out: string[] = [];
  for (
    let d = period === "week" ? weekStart(from) : monthStart(from);
    d <= to;
    d = addDays(periodEnd(period, d), 1)
  )
    out.push(d);
  return out;
}
/** GA4's isoYearIsoWeek (202549) as the Monday of that week. */
export function isoWeekMonday(value: string): string | null {
  const m = /^(\d{4})(\d{2})$/.exec(value);
  if (!m) return null;
  const jan4 = `${m[1]}-01-04`;
  return addDays(weekStart(jan4), (Number(m[2]) - 1) * 7);
}
/** GA4's yearMonth (202511) as the month's first day. */
const yearMonthStart = (value: string) =>
  /^\d{6}$/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-01` : null;

/** [from, to] cut into calendar months, newest first. */
function months(from: string, to: string): [string, string][] {
  const out: [string, string][] = [];
  for (let start = monthStart(to); start >= monthStart(from); ) {
    out.push([start < from ? from : start, monthEnd(start) > to ? to : monthEnd(start)]);
    start = monthStart(addDays(start, -1));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface Ga4Due {
  daily: boolean;
  /** The first copy is not finished. */
  history: boolean;
  /** GA4's own users per week and month for every breakdown are not copied over the whole history yet. */
  periods: boolean;
  /** The BigQuery link check is due (every 6 hours), or a BigQuery copy is in progress. */
  bigQuery: boolean;
  /** Days wait to be read again after the property's time zone or currency changed. */
  reread: boolean;
  /** Yesterday's and today's hours are due (every GA4_TODAY_MS). */
  today: boolean;
  /** The hours of the whole history are not read yet. */
  hours: boolean;
  /** GA4 asked to wait (tokens, 429, server errors): no calls before this time. */
  retryAt: Date | null;
}

/** What a GA4 connector has to do now. */
export async function ga4Due(db: Database, connectorId: string, now: Date): Promise<Ga4Due> {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  const cursor = (stream: schema.SyncStream) =>
    rows.find((r) => r.stream === stream)?.cursor ?? null;
  const cooldown = cursor("properties");
  const retryAt = cooldown && cooldown > now ? cooldown : null;
  if (retryAt)
    return {
      daily: false,
      history: false,
      periods: false,
      bigQuery: false,
      reread: false,
      today: false,
      hours: false,
      retryAt,
    };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now))
    return {
      daily: false,
      history: false,
      periods: false,
      bigQuery: false,
      reread: false,
      today: false,
      hours: false,
      retryAt: null,
    };
  const daily = cursor("ga4_daily");
  const [c] = await db
    .select({
      config: connectors.config,
      copying: sql<boolean>`exists (select 1 from sync_window_work w where w.connector_id = ${connectors.id}
        and w.scope = ${BIGQUERY_SCOPE})`,
      reread: sql<boolean>`exists (select 1 from sync_window_work w where w.connector_id = ${connectors.id}
        and w.scope = ${REREAD_SCOPE})`,
    })
    .from(connectors)
    .where(eq(connectors.id, connectorId));
  return {
    daily: dueBy(dailyDueAt(daily), now),
    history: cursor("ga4_history") === null,
    periods: cursor("ga4_periods") === null,
    // A copy that failed waits (bigQuery.retryAt); GA4's reports do not.
    bigQuery:
      (Boolean(c?.copying) && !bigQueryWaiting(bigQueryState(c?.config ?? {}), now)) ||
      bigQueryCheckDue(bigQueryState(c?.config ?? {}), now),
    reread: Boolean(c?.reread),
    // Only once the property's first day is known (a first sync finds it).
    today: typeof c?.config?.firstDay === "string" && dueBy(todayDueAt(cursor("ga4_today")), now),
    hours: cursor("ga4_hours") === null,
    retryAt: null,
  };
}

/** When the today job is due: GA4_TODAY_MS after the last one finished. */
const todayDueAt = (last: Date | null) => (last ? new Date(last.getTime() + GA4_TODAY_MS) : null);

/** One line about a GA4 run, for the worker log and the CLI. */
export function ga4Summary(stats: SyncRunStats): string {
  const g = stats.ga4 ?? {};
  const parts = [
    g.daily ? "daily job done" : "daily job not done",
    `${g.pages ?? 0} report pages read`,
    `${g.rows ?? 0} rows written`,
  ];
  if (g.historyFinished) parts.push("first copy done");
  else if (g.historyLeft) parts.push(`first copy: ${g.historyLeft} table months left`);
  if (g.copiedFrom && !g.historyFinished) parts.push(`copied from ${g.copiedFrom} on`);
  if (g.periodsFinished) parts.push("week and month users per breakdown done");
  else if (g.periodsLeft) parts.push(`week and month users per breakdown: ${g.periodsLeft} left`);
  const bq = g.bigQuery;
  if (bq?.status && bq.status !== "ready") parts.push(`BigQuery: ${bq.status}`);
  if (bq?.days || bq?.jobs)
    parts.push(
      `BigQuery: ${bq.days ?? 0} day tables copied (${bq.pageviews ?? 0} pageviews, ${bq.events ?? 0} events, ${Math.round((bq.bytes ?? 0) / 1024 ** 2)} MB read)`,
    );
  if (bq?.removed) parts.push(`BigQuery: ${bq.removed} rows Google no longer exports removed`);
  if (bq?.tooBig)
    parts.push(`BigQuery: ${bq.tooBig} day tables over the limit on bytes billed, left as totals`);
  if (bq?.error) parts.push(`BigQuery failed (GA4's reports went on): ${bq.error}`);
  parts.push(`${g.tokensUsed ?? 0} GA4 tokens used`);
  if (g.tokensLeftToday !== undefined) parts.push(`${g.tokensLeftToday} left today`);
  if (g.serverErrors) parts.push(`${g.serverErrors} server errors`);
  parts.push(`${stats.requests ?? 0} requests`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  if (stats.propertiesRetryAt)
    parts.push(`GA4 asked to wait: no calls until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

interface Ctx {
  db: Database;
  connectorId: string;
  config: Ga4Config;
  /** The property's first day with data, once known. */
  firstDay: string | null;
  /**
   * Days copied whole from BigQuery (runs of days): they are raw, and the Data
   * API writes no totals for them. Every other day it writes.
   */
  copied: [string, string][];
  pageKeys: PageKeySettings;
  client: Ga4Client;
  stats: SyncRunStats & { ga4: NonNullable<SyncRunStats["ga4"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
  /** GA4 channel groups not in Pragnatics' table, logged once per run. */
  unknownChannels: Set<string>;
  /** The read again after a property change, while it runs. */
  reread?: Plan;
  /** The minutes each hour is cut at (linked projects' midnights). */
  cuts: number[];
  /**
   * The kinds of hours read: every kind when a linked project's time zone is
   * not the property's (its answers cut days), else only `site` (hourly charts).
   */
  hourKinds: schema.HourKind[];
  /** The hours of the whole history are to be read again (new pieces or kinds, hourPlanOf). */
  hoursAgain?: boolean;
  /** Hours are read (Ga4SyncOptions.hours). */
  hourly: boolean;
  /** The property's time zone on a stored day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string;
  /** The daily job finished in this run: visitors are asked ahead after the today job. */
  askAhead?: boolean;
  /** The today job finished in this run: the first property day it read again. */
  todayFrom?: string;
}

/** The property's time zone on a day: GA4 does not move days before a time zone change. */
export const propertyZoneOn =
  (config: Record<string, unknown>, current: string) =>
  (day: string): string =>
    zoneOnDay(config, day, current);

export async function syncGa4(
  conn: Conn,
  connectorId: string,
  options: Ga4SyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy) return { status: "skipped", reason: NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});

  // One run per connector, and none during a database upgrade (as for Search Console).
  const lockConn = await conn.sql.reserve();
  let maintenanceHeld = false;
  let connectorHeld = false;
  try {
    const [maintenance] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0)) as locked`;
    if (!maintenance?.locked)
      return {
        status: "skipped",
        reason: "database maintenance is in progress; sync will retry after it finishes",
      };
    maintenanceHeld = true;
    await assertDatabaseCurrent(db);
    const [lock] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0)) as locked`;
    if (!lock?.locked)
      return { status: "skipped", reason: "another sync of this connector is running" };
    connectorHeld = true;

    const due = await ga4Due(db, connectorId, now());
    await db
      .update(syncRuns)
      .set({
        status: "failed",
        finishedAt: now(),
        error: "Interrupted: the run stopped before finishing",
      })
      .where(and(eq(syncRuns.connectorId, connectorId), eq(syncRuns.status, "running")));
    const [run] = await db
      .insert(syncRuns)
      .values({ connectorId, trigger: options.trigger })
      .returning({ id: syncRuns.id });
    if (!run) throw new PragnaticsError("Could not create a sync run");
    const stats: Ctx["stats"] = {
      requests: 0,
      rejected: 0,
      more: false,
      ga4: { rows: 0, pages: 0 },
      // The whole history is copied (the copy state reads it).
      ...(due.history ? {} : { dataCaughtUp: true }),
    };
    const finish = async (status: "success" | "partial") => {
      await db
        .update(syncRuns)
        .set({ status, finishedAt: now(), stats })
        .where(eq(syncRuns.id, run.id));
      return { status, runId: run.id, stats };
    };
    if (due.retryAt) {
      stats.propertiesRetryAt = due.retryAt.toISOString();
      stats.more = true;
      return await finish("partial");
    }

    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(new PragnaticsError("Run time limit reached")),
      Math.max(0, options.deadline.getTime() - now().getTime()),
    );
    let client: Ga4Client | undefined;
    let bigQuery: BigQueryClient | undefined;
    let earlier = { requests: 0, tokens: 0, errors: 0 };
    const totals = () => ({
      requests: earlier.requests + (client?.requests ?? 0) + (bigQuery?.requests ?? 0),
      tokens: earlier.tokens + (client?.tokensUsed ?? 0),
      errors: earlier.errors + (client?.serverErrors ?? 0),
    });
    const record = () => {
      const t = totals();
      stats.requests = t.requests;
      stats.ga4.tokensUsed = t.tokens;
      if (t.errors) stats.ga4.serverErrors = t.errors;
      const left = client?.tokensLeftToday;
      if (left !== null && left !== undefined) stats.ga4.tokensLeftToday = left;
    };
    try {
      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      const config = ga4Config(c.config);
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlier = totals();
        client = (
          options.createGa4Client ??
          ((k, cfg) =>
            new Ga4Client({
              key: k,
              serviceLevel: cfg.serviceLevel,
              // Page reports also ask for each page's hostname, and its query
              // string when the connector keeps query parameters.
              pages: { query: c.queryAllowlist.length > 0 },
            }))
        )(ga4Key(secret), config);
        bigQuery = (options.createBigQueryClient ?? ((k) => new BigQueryClient({ key: k })))(
          ga4Key(secret),
        );
        const ctx: Ctx = {
          db,
          connectorId,
          config,
          firstDay: typeof c.config.firstDay === "string" ? c.config.firstDay : null,
          // Read again below: an earlier key's attempt may have copied days.
          copied: [],
          // GA4 page paths get page keys with the connector's own page rules.
          pageKeys: pageRulesOf(c),
          client,
          stats,
          signal: abort.signal,
          timeLeft: () => now() < options.deadline && !abort.signal.aborted,
          now,
          log,
          unknownChannels: new Set(),
          ...(await hourPlanOf(
            db,
            connectorId,
            c.config,
            propertyZoneOn(c.config, config.timeZone),
            now(),
          )),
          hourly: options.hours !== false,
          zoneOn: propertyZoneOn(c.config, config.timeZone),
        };
        await reloadCopied(ctx);
        // BigQuery first: it decides which days are raw. When the daily job
        // is due too, BigQuery gets at most half of the run, so a long copy
        // never keeps GA4's reports from updating; a BigQuery failure stays
        // in its job (bigQueryJob).
        const started = now().getTime();
        const bigQueryUntil =
          due.daily || options.force
            ? started + (options.deadline.getTime() - started) / 2
            : options.deadline.getTime();
        // The share is kept inside a request too: a BigQuery call still
        // waiting when it is over is stopped (its plan stays).
        const allowance = new AbortController();
        const allowanceTimer = setTimeout(
          () => allowance.abort(new PragnaticsError("BigQuery's share of the run is over")),
          Math.max(0, bigQueryUntil - now().getTime()),
        );
        allowanceTimer.unref?.();
        if (due.bigQuery || options.force) {
          const copied = await bigQueryJob(
            {
              db,
              connectorId,
              propertyId: config.propertyId,
              pageKeys: ctx.pageKeys,
              ga4: client,
              bigQuery,
              maxGb: config.bigQueryMaxGb,
              stats,
              signal: AbortSignal.any([abort.signal, allowance.signal]),
              allowance: allowance.signal,
              timeLeft: () =>
                ctx.timeLeft() && now().getTime() < bigQueryUntil && !allowance.signal.aborted,
              now,
              log,
              onCopied: (spans) => {
                ctx.copied = spans;
              },
              // A copied day that is no longer raw: its GA4 totals are read (ga4-reread).
              onUncopied: (tx, days) => planTotalsDays(ctx, tx, days),
            },
            config.timeZone,
            options.force,
          ).finally(() => clearTimeout(allowanceTimer));
          if (!copied) stats.more = true;
        } else clearTimeout(allowanceTimer);
        if ((due.daily || options.force) && ctx.timeLeft()) {
          stats.ga4.daily = await dailyJob(ctx);
          if (!stats.ga4.daily) stats.more = true;
        }
        // Yesterday's and today's hours and day totals, so "Today" has hours.
        if (ctx.hourly && (due.today || options.force) && ctx.timeLeft()) {
          stats.ga4.today = await todayJob(ctx);
          if (!stats.ga4.today) stats.more = true;
        }
        // Visitors asked ahead after a daily job: after the today job. After
        // a today job alone, only the presets that hold the days it read.
        if (ctx.askAhead && ctx.timeLeft()) await askAhead(ctx);
        else if (ctx.todayFrom && ctx.timeLeft()) await askAhead(ctx, ctx.todayFrom);
        // Days read again after a time zone or currency change (also when
        // the change was seen in this run).
        if (ctx.timeLeft() && (due.reread || (await loadPlan(ctx, REREAD_SCOPE)))) {
          const reread = await rereadJob(ctx);
          if (!reread) stats.more = true;
        } else if (due.reread) stats.more = true;
        if (due.history) {
          stats.ga4.historyFinished = ctx.timeLeft() && (await historyJob(ctx));
          if (!stats.ga4.historyFinished) stats.more = true;
        }
        // GA4's own users per breakdown over the whole history: after the first copy.
        if (due.periods && (!due.history || stats.ga4.historyFinished)) {
          stats.ga4.periodsFinished = ctx.timeLeft() && (await periodsJob(ctx));
          if (!stats.ga4.periodsFinished) stats.more = true;
        }
        // GA4's own hours of every totals day, newest first: after the first copy.
        if (
          ctx.hourly &&
          (due.hours || ctx.hoursAgain) &&
          (!due.history || stats.ga4.historyFinished)
        ) {
          stats.ga4.hoursFinished = ctx.timeLeft() && (await hoursJob(ctx));
          if (!stats.ga4.hoursFinished) stats.more = true;
        }
      });
      record();
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      record();
      // GA4 asked to wait (tokens, 429, server errors): what is done is saved, so this is a pause.
      if (await saveCooldown(db, connectorId, error, now(), stats)) {
        stats.more = true;
        return await finish("partial");
      }
      if (abort.signal.aborted && /time limit/i.test(String(abort.signal.reason))) {
        stats.more = true;
        return await finish("partial");
      }
      const message = describeError(error);
      await db
        .update(syncRuns)
        .set({ status: "failed", finishedAt: now(), stats, error: message.slice(0, 1000) })
        .where(eq(syncRuns.id, run.id));
      return {
        status: "failed",
        runId: run.id,
        stats,
        error: message,
        permanent: isPermanentFailure(error),
      };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (connectorHeld)
      await lockConn`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0))`.catch(
        () => {},
      );
    if (maintenanceHeld)
      await lockConn`select pg_advisory_unlock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0))`.catch(
        () => {},
      );
    lockConn.release();
  }
}

/**
 * GA4 asked to wait: a 429 (tokens used up, or Pragnatics' own 10% floor) or 503
 * (Pragnatics' hour after 3 server errors). No calls until then.
 */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  now: Date,
  stats: SyncRunStats,
) {
  const throttle = causeChain(error).find(
    (e): e is HttpError => e instanceof HttpError && (e.status === 429 || e.status === 503),
  );
  if (!throttle) return false;
  const wait = Math.max(QUOTA_WAIT_MS, throttle.retryAfter ?? 0);
  const retryAt = new Date(Math.min(8.64e15, now.getTime() + wait));
  await setCursor(db, connectorId, "properties", retryAt, true);
  stats.propertiesRetryAt = retryAt.toISOString();
  return true;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** Text as PostgreSQL accepts it (no NUL characters). */
const clean = (text: string) => text.replaceAll("\u0000", "");

/** Pragnatics' page key for a stored GA4 page (ga4Page), so its pages match Search Console's and Bing's. */
function pageKey(ctx: Ctx, page: string): string {
  // (not set) and (other) are not paths: kept as they are.
  return pageKeyOf(page, ctx.pageKeys);
}

/**
 * A GA4 page as totals_breakdowns.path and totals_period_visitors.value keep
 * it: `https://hostname/path?query` when GA4 gave the page's hostname, so a
 * re-count can build its key again with other page rules; the path as GA4
 * gave it otherwise (days read before Pragnatics asked for the hostname, and
 * values that aren't paths, such as (not set)).
 */
export function ga4Page(path: string, hostname: string | undefined): string {
  if (hostname && path.startsWith("/") && /^[a-z0-9.-]+(:\d+)?$/i.test(hostname))
    return `https://${hostname.toLowerCase()}${path}`;
  return path;
}

/** A report row's page (ga4Page): its page dimension, and the hostname asked after the report's own dimensions. */
const rowPage = (name: Ga4ReportName, keys: string[], at: number) =>
  ga4Page(keys[at] ?? "", keys[GA4_REPORTS[name].dimensions.length]);

async function saveRejects(tx: Tx, ctx: Ctx, rejected: Ga4Reject[]) {
  if (rejected.length === 0) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + rejected.length;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId: ctx.connectorId,
          kind: "ga4" as const,
          sourceId: clean(r.sourceId).slice(0, 500),
          reason: clean(r.reason).slice(0, 500),
          raw: storableRaw(r.raw),
        })),
      )
      .onConflictDoUpdate({
        target: [syncRejects.connectorId, syncRejects.kind, syncRejects.sourceId],
        set: { reason: sql`excluded.reason`, raw: sql`excluded.raw`, lastSeenAt: sql`now()` },
      });
}

async function insertAll(tx: Tx, table: PgTable, rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(table)
      .values(rows.slice(i, i + 1000) as never)
      .onConflictDoNothing();
  return rows.length;
}

const whole = (n: number | undefined) => Math.round(n ?? 0);

/**
 * GA4's channel group as Pragnatics' channel (ga4-channels.ts). A group the
 * table does not have is counted as Referral and logged once per run.
 */
function channelOf(ctx: Ctx, group: string): string {
  const { channel, known } = ga4Channel(group);
  if (!known && !ctx.unknownChannels.has(group)) {
    ctx.unknownChannels.add(group);
    ctx.log(
      `GA4 channel group "${group}" is not in Pragnatics' channel table: counted as Referral (add it to packages/sync/src/ga4-channels.ts)`,
    );
  }
  return channel;
}

/** The columns of totals_breakdowns' primary key, as row fields. */
const BREAKDOWN_KEY = [
  "connectorId",
  "kind",
  "date",
  "path",
  "channel",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
] as const;
/** The numbers of totals_breakdowns that are added when rows merge. */
const BREAKDOWN_SUMS = [
  "visits",
  "engagedVisits",
  "pageviews",
  "events",
  "visitSeconds",
  "engagementSeconds",
  "newVisitors",
  "keyEvents",
  "revenue",
] as const;

/** A number of two merged rows: their sum, or null when either lacks it. */
const addKnown = (a: unknown, b: unknown) =>
  a === null || b === null || a === undefined || b === undefined
    ? null
    : (a as number) + (b as number);

/**
 * Rows that became the same row once GA4's channel groups are Pragnatics'
 * channels (Paid Search and Paid Social of one page, country and device) are
 * one row: the numbers that can be added are added, and visitors are unknown
 * (null), since a person can be in both.
 */
function mergeBreakdownRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const out = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const id = JSON.stringify(BREAKDOWN_KEY.map((k) => row[k] ?? ""));
    const seen = out.get(id);
    if (!seen) {
      out.set(id, { ...row });
      continue;
    }
    for (const n of BREAKDOWN_SUMS) if (n in seen || n in row) seen[n] = addKnown(seen[n], row[n]);
    seen.visitors = null;
  }
  return [...out.values()];
}

/**
 * Breakdown rows with a channel: a row already stored by an earlier page of
 * the same read is merged into, as mergeBreakdownRows does.
 */
async function insertMerging(tx: Tx, rows: Record<string, unknown>[]) {
  const merged = mergeBreakdownRows(rows);
  const add = Object.fromEntries(
    BREAKDOWN_SUMS.map((n) => {
      const column = totalsBreakdowns[n].name;
      return [n, sql.raw(`totals_breakdowns.${column} + excluded.${column}`)];
    }),
  );
  for (let i = 0; i < merged.length; i += 1000)
    await tx
      .insert(totalsBreakdowns)
      .values(merged.slice(i, i + 1000) as never)
      .onConflictDoUpdate({
        target: BREAKDOWN_KEY.map((k) => totalsBreakdowns[k]),
        set: { ...add, visitors: sql`null` },
      });
  return rows.length;
}

/** One report page as totals_breakdowns rows (Pragnatics' names, page keys, ISO countries). */
function tableRows(ctx: Ctx, name: BreakdownTable, rows: Ga4Row[]): Record<string, unknown>[] {
  const c = ctx.connectorId;
  const kind = BREAKDOWN_KIND[name];
  return rows.map(({ keys, values: v }) => {
    const k = keys.map(clean);
    const base = { connectorId: c, date: k[0] ?? "", kind };
    switch (name) {
      case "pages":
        return {
          ...base,
          path: rowPage(name, k, 1),
          pageKey: pageKey(ctx, rowPage(name, k, 1)),
          pageviews: whole(v[0]),
          visitors: whole(v[1]),
          visits: whole(v[2]),
          engagementSeconds: v[3] ?? 0,
          keyEvents: v[4] ?? 0,
        };
      case "landing":
        return {
          ...base,
          path: rowPage(name, k, 1),
          pageKey: pageKey(ctx, rowPage(name, k, 1)),
          visits: whole(v[0]),
          engagedVisits: whole(v[1]),
          visitors: whole(v[2]),
          keyEvents: v[3] ?? 0,
        };
      case "sources":
        return {
          ...base,
          utmSource: k[1],
          utmMedium: k[2],
          utmCampaign: k[3],
          channel: channelOf(ctx, k[4] ?? ""),
          visits: whole(v[0]),
          engagedVisits: whole(v[1]),
          visitors: whole(v[2]),
          newVisitors: whole(v[3]),
          keyEvents: v[4] ?? 0,
          revenue: v[5] ?? 0,
        };
      case "geo":
        return {
          ...base,
          country: k[1],
          region: k[2],
          city: k[3],
          visits: whole(v[0]),
          visitors: whole(v[1]),
          pageviews: whole(v[2]),
        };
      case "tech":
        return {
          ...base,
          device: k[1],
          browser: k[2],
          os: k[3],
          visits: whole(v[0]),
          visitors: whole(v[1]),
          pageviews: whole(v[2]),
        };
      case "events":
        return {
          ...base,
          event: k[1],
          events: whole(v[0]),
          visitors: whole(v[1]),
          keyEvents: v[2] ?? 0,
        };
      case "split":
        return {
          ...base,
          path: rowPage(name, k, 1),
          pageKey: pageKey(ctx, rowPage(name, k, 1)),
          channel: channelOf(ctx, k[2] ?? ""),
          country: k[3],
          device: k[4],
          pageviews: whole(v[0]),
          visits: whole(v[1]),
          // GA4's event count here includes automatic events, with no split by name.
          events: null,
        };
      default:
        throw new PragnaticsError(`No breakdown rows for GA4 report ${name}`);
    }
  });
}

/** Marks the counting copy's months of [from, to] for the totals tables a page wrote. */
async function markTotals(tx: Tx, ctx: Ctx, kinds: AnalyticsKind[], from: string, to: string) {
  for (const kind of kinds)
    await markAnalytics(tx, ctx.connectorId, kind, analyticsMonths(from, to));
}

/** Day state rows of some days for one kind: a flag set (or every day of a range reset). */
async function dayFlags(
  tx: Tx,
  ctx: Ctx,
  kind: string,
  flag: "rowLimit" | "otherRows" | null,
  days: Iterable<string>,
) {
  const rows = [...new Set(days)].map((start) => ({
    connectorId: ctx.connectorId,
    period: "day" as const,
    start,
    kind,
    ...(flag ? { [flag]: true } : {}),
    readAt: ctx.now(),
  }));
  await upsert(
    tx,
    totalsDayState,
    [totalsDayState.connectorId, totalsDayState.period, totalsDayState.start, totalsDayState.kind],
    rows,
  );
}

/** totals_day_state kind of a day whose page report was copied. */
export const PAGE_READ = "read:page";

/**
 * Marks the days of a finished page report read: when each day's rows hold
 * GA4's numbers up to (`in_until`), and whether that is the whole day
 * (`complete`). GA4 sends numbers late and in order, so a page report read
 * now has what the site's stored numbers have, at most (as answers work it
 * out: packages/stats/src/not-in-yet.ts): a final day, or a day before the
 * newest day with numbers, is whole; that newest day up to the end of its
 * last site hour with numbers (its end without hours); a later day nothing.
 * The site's numbers were read before this report (the day totals first in
 * the daily job, the today job every 15 minutes), so this is never later
 * than what the report holds. Never after now either.
 */
async function markPageRead(tx: Tx, ctx: Ctx, from: string, to: string) {
  const now = ctx.now();
  const [row] = await tx.execute<{ busy: string | null; final: string | null }>(sql`
    select
      (select max(date)::text from totals_days where connector_id = ${ctx.connectorId}
        and (visitors > 0 or visits > 0 or engaged_visits > 0 or pageviews > 0 or events > 0
          or visit_seconds > 0 or engagement_seconds > 0 or new_visitors > 0
          or key_events > 0 or revenue > 0)) as busy,
      (select max(start)::text from totals_day_state where connector_id = ${ctx.connectorId}
        and period = 'day' and kind = 'site' and final) as final`);
  const raw = ctx.copied.at(-1)?.[1];
  const inDay = [row?.busy, row?.final, raw]
    .filter((d): d is string => !!d)
    .sort()
    .at(-1);
  const settled = addDays(dayIn(ctx.config.timeZone, now), -2);
  let lastHour: number | null = null;
  if (inDay && inDay === row?.busy && inDay !== row?.final && inDay !== raw) {
    const [h] = await tx.execute<{ until: number | null }>(sql`
      select (extract(epoch from max(starts_at + minutes * interval '1 minute')) * 1000)::float8
        as until from totals_hours
      where connector_id = ${ctx.connectorId} and kind = 'site' and date = ${inDay}::date`);
    lastHour = h?.until == null ? null : Number(h.until);
  }
  const rows: (typeof totalsDayState.$inferInsert)[] = [];
  for (let d = latest(from, ctx.firstDay ?? from); d <= to; d = addDays(d, 1)) {
    if (inSpans(ctx.copied, d)) continue;
    const start = midnight(d, ctx.zoneOn(d));
    const end = midnight(addDays(d, 1), ctx.zoneOn(addDays(d, 1)));
    let until: number;
    if (d < settled || (inDay && d < inDay)) until = end;
    else if (!inDay || d > inDay) until = start;
    else until = lastHour === null ? end : Math.min(end, lastHour);
    until = Math.max(start, Math.min(until, now.getTime()));
    rows.push({
      connectorId: ctx.connectorId,
      period: "day",
      start: d,
      kind: PAGE_READ,
      final: d < settled,
      complete: until >= end,
      inUntil: new Date(until),
      readAt: now,
    });
  }
  await upsert(
    tx,
    totalsDayState,
    [totalsDayState.connectorId, totalsDayState.period, totalsDayState.start, totalsDayState.kind],
    rows,
  );
}

/** One table over [from, to], paged. `part` is the report of the table being read. */
interface Item {
  table: Ga4Table;
  from: string;
  to: string;
  part: number;
  offset: number;
  /** Page split: rows already kept for the last day of the previous page. */
  carry?: { date: string; rows: number };
  /** Titles: the last page path whose title was set (the first, most viewed, wins). */
  lastTitle?: string;
  /** Period users: the breakdown, and week or month. `from` is the start of a week or month. */
  kind?: Ga4PeriodKind;
  period?: Ga4Period;
  /** Period users: the read's id in totals_day_state, set by its first page. */
  readId?: string;
  /** Site users: the last day weeks are read to (a month's last week ends in the next month). */
  weekTo?: string;
  /**
   * Page split: days cut short (by GA4 or by the row limit), asked again in
   * pieces after the read (days[0] now; the pieces of report `part` still
   * to read: pieces[0] now). `asked`: requests planned for the day, every
   * report; `cut`: a piece read was still cut short by GA4. (`rows`: plans
   * saved by an older version; unused.)
   */
  redo?: { days: string[]; pieces: SplitPiece[]; asked: number; rows?: number[]; cut: boolean };
}

/** The days a report reads: users per week and month need whole weeks and months. */
function reportRange(item: Item, name: PartName): [string, string] {
  if (item.redo?.days[0]) return [item.redo.days[0], item.redo.days[0]];
  if (name === "usersWeek") return [weekStart(item.from), item.weekTo ?? item.to];
  if (name === "usersMonth") return [monthStart(item.from), item.to];
  return [item.from, item.to];
}

const rangeWhere = (ctx: Ctx, from: string, to: string, column = "date") =>
  sql`connector_id = ${ctx.connectorId} and ${sql.raw(column)} between ${from} and ${to}`;

/**
 * Writes one report page of an item in one transaction, with `after` (the
 * plan's next place). The first page of a table's first report replaces what
 * Pragnatics had for those days.
 */
async function writePage(
  ctx: Ctx,
  item: Item,
  name: PartName,
  report: Ga4Report,
  /** The last page of this report for the item. */
  last: boolean,
  after: (tx: Tx) => Promise<void>,
) {
  let rows = 0;
  const next: Partial<Item> = {};
  const [readFrom, readTo] = reportRange(item, name);
  // Copied (raw) days get no totals. Their ISO weeks and months keep GA4's
  // own users: visitors cannot be added up, so a week or month of raw days (or
  // of both kinds) is exact only from GA4's own number.
  const totalsDay = (day: string) => !inSpans(ctx.copied, day);
  await ctx.db.transaction(async (tx) => {
    // The copied days as committed now, read in the write's transaction.
    await reloadCopied(ctx, tx);
    // A day asked again in pieces adds to what its earlier pieces wrote.
    const first = !item.redo && item.part === 0 && item.offset === 0;
    if (name === "daily") {
      // Day totals are replaced row by row. The first page sets every stored
      // day of the read to zero first, so a day GA4 no longer gives keeps no
      // old numbers; days of later pages are written over it.
      if (first)
        await tx
          .update(totalsDays)
          .set({
            visitors: 0,
            visits: 0,
            engagedVisits: 0,
            pageviews: 0,
            visitSeconds: null,
            engagementSeconds: 0,
            newVisitors: 0,
            keyEvents: 0,
            revenue: 0,
            readAt: ctx.now(),
          })
          .where(rangeWhere(ctx, item.from, item.to));
      const values = report.rows
        .filter((r) => totalsDay(r.keys[0] as string))
        .map(({ keys, values: v }) => ({
          connectorId: ctx.connectorId,
          date: keys[0] as string,
          visitors: whole(v[0]),
          newVisitors: whole(v[1]),
          visits: whole(v[3]),
          engagedVisits: whole(v[4]),
          pageviews: whole(v[5]),
          // Not GA4's eventCount (automatic events included): the events report
          // sets the day's events from its custom event names (below).
          engagementSeconds: v[7] ?? 0,
          keyEvents: v[8] ?? 0,
          revenue: v[9] ?? 0,
          readAt: ctx.now(),
        }));
      rows += await upsert(tx, totalsDays, [totalsDays.connectorId, totalsDays.date], values);
      // Days GA4 left out had no data: after the last page the days not stored
      // yet are stored as zero, so every day from the first day is there.
      const firstDay = ctx.firstDay;
      if (last && firstDay) {
        const zero: Record<string, unknown>[] = [];
        const state: Record<string, unknown>[] = [];
        // GA4 changes a day for 24 to 48 hours: older days are final.
        const settled = addDays(dayIn(ctx.config.timeZone, ctx.now()), -2);
        for (let d = latest(item.from, firstDay); d <= item.to; d = addDays(d, 1)) {
          if (!totalsDay(d)) continue;
          zero.push({
            connectorId: ctx.connectorId,
            date: d,
            visitors: 0,
            visits: 0,
            engagedVisits: 0,
            pageviews: 0,
            events: 0,
            engagementSeconds: 0,
            newVisitors: 0,
            keyEvents: 0,
            revenue: 0,
            // When the day was written: kept range answers of it read before are not fresh.
            readAt: ctx.now(),
          });
          state.push({
            connectorId: ctx.connectorId,
            period: "day",
            start: d,
            kind: "site",
            final: d < settled,
            readAt: ctx.now(),
          });
        }
        await insertAll(tx, totalsDays, zero);
        await upsert(
          tx,
          totalsDayState,
          [
            totalsDayState.connectorId,
            totalsDayState.period,
            totalsDayState.start,
            totalsDayState.kind,
          ],
          state as (typeof totalsDayState.$inferInsert)[],
        );
      }
      await markTotals(tx, ctx, ["totals_days", "totals_day_state"], readFrom, readTo);
    } else if (name === "dailyRates") {
      // GA4's average session length × sessions: the day's total visit seconds.
      const rateRows = report.rows
        .filter((x) => totalsDay(x.keys[0] as string))
        .map((r) => ({
          date: r.keys[0] as string,
          rate: r.values[0] === undefined || r.values[0] === null ? null : r.values[0],
        }));
      if (rateRows.length > 0) {
        await tx.execute(sql`
          update ${totalsDays} t
          set visit_seconds = case when u.rate is null then null else u.rate * t.visits end
          from jsonb_to_recordset(${JSON.stringify(rateRows)}::jsonb) as u(date date, rate float8)
          where t.connector_id = ${ctx.connectorId} and t.date = u.date`);
      }
      await markTotals(tx, ctx, ["totals_days"], readFrom, readTo);
    } else if (name === "usersWeek" || name === "usersMonth") {
      const period = name === "usersWeek" ? "week" : "month";
      // Each week or month of the read is read through `through`. A read
      // never replaces one stored from a longer read (totals_day_state, kind
      // site): a month read to its last day reads its last week only part way.
      const reads = periodStarts(period, readFrom, readTo).map((start) => ({
        start,
        through: earliest(periodEnd(period, start), readTo),
      }));
      const stored = new Map(
        (
          await tx
            .select({ start: totalsDayState.start, through: totalsDayState.through })
            .from(totalsDayState)
            .where(
              and(
                eq(totalsDayState.connectorId, ctx.connectorId),
                eq(totalsDayState.kind, "site"),
                eq(totalsDayState.period, period),
                inArray(
                  totalsDayState.start,
                  reads.map((r) => r.start),
                ),
              ),
            )
        ).map((r) => [r.start, r.through]),
      );
      const owned = reads.filter((r) => (stored.get(r.start) ?? "") <= r.through);
      const mine = new Set(owned.map((r) => r.start));
      // The first page replaces the weeks or months of the read it owns.
      if (item.offset === 0 && owned.length) {
        await tx
          .delete(totalsPeriodVisitors)
          .where(
            and(
              eq(totalsPeriodVisitors.connectorId, ctx.connectorId),
              eq(totalsPeriodVisitors.kind, "site"),
              eq(totalsPeriodVisitors.period, period),
              inArray(totalsPeriodVisitors.start, [...mine]),
            ),
          );
        await upsert(
          tx,
          totalsDayState,
          [
            totalsDayState.connectorId,
            totalsDayState.period,
            totalsDayState.start,
            totalsDayState.kind,
          ],
          owned.map((r) => ({
            connectorId: ctx.connectorId,
            kind: "site",
            period,
            start: r.start,
            through: r.through,
            complete: true,
            readAt: ctx.now(),
          })),
        );
      }
      const values = report.rows.flatMap((r) => {
        const start =
          period === "week" ? isoWeekMonday(r.keys[0] ?? "") : yearMonthStart(r.keys[0] ?? "");
        return start && mine.has(start)
          ? [
              {
                connectorId: ctx.connectorId,
                kind: "site" as const,
                period: period as schema.TotalsPeriod,
                start,
                value: "",
                value2: "",
                visitors: whole(r.values[0]),
              },
            ]
          : [];
      });
      rows += await upsert(
        tx,
        totalsPeriodVisitors,
        [
          totalsPeriodVisitors.connectorId,
          totalsPeriodVisitors.kind,
          totalsPeriodVisitors.period,
          totalsPeriodVisitors.start,
          totalsPeriodVisitors.value,
          totalsPeriodVisitors.value2,
        ],
        values,
      );
      await markTotals(tx, ctx, ["totals_period_visitors", "totals_day_state"], readFrom, readTo);
    } else if (name === "period") {
      const ga4Kind = item.kind as Ga4PeriodKind;
      const kind = PERIOD_KIND[ga4Kind];
      const period = item.period as Ga4Period;
      const lane = and(
        eq(totalsDayState.connectorId, ctx.connectorId),
        eq(totalsDayState.kind, kind),
        eq(totalsDayState.period, period),
      );
      // The first page starts a read: it owns each week or month of the read
      // not already read further (a read never replaces a later one), deletes
      // their rows and marks them not complete until its last page.
      if (item.offset === 0) {
        next.readId = randomUUID();
        const reads = periodStarts(period, item.from, item.to).map((start) => ({
          start,
          through: earliest(periodEnd(period, start), item.to),
        }));
        const stored = new Map(
          (
            await tx
              .select({ start: totalsDayState.start, through: totalsDayState.through })
              .from(totalsDayState)
              .where(
                and(
                  lane,
                  inArray(
                    totalsDayState.start,
                    reads.map((r) => r.start),
                  ),
                ),
              )
          ).map((r) => [r.start, r.through]),
        );
        const owned = reads.filter((r) => (stored.get(r.start) ?? "") <= r.through);
        if (owned.length < reads.length)
          ctx.log(
            `GA4 ${ga4Kind} ${period} ${item.from}..${item.to}: kept ${reads.length - owned.length} read further already`,
          );
        if (owned.length) {
          await tx.delete(totalsPeriodVisitors).where(
            and(
              eq(totalsPeriodVisitors.connectorId, ctx.connectorId),
              eq(totalsPeriodVisitors.kind, kind),
              eq(totalsPeriodVisitors.period, period),
              inArray(
                totalsPeriodVisitors.start,
                owned.map((r) => r.start),
              ),
            ),
          );
          await upsert(
            tx,
            totalsDayState,
            [
              totalsDayState.connectorId,
              totalsDayState.period,
              totalsDayState.start,
              totalsDayState.kind,
            ],
            owned.map((r) => ({
              connectorId: ctx.connectorId,
              kind,
              period,
              start: r.start,
              through: r.through,
              complete: false,
              readId: next.readId as string,
              readAt: ctx.now(),
            })),
          );
        }
      }
      // Rows are written only for the periods this read still owns (another
      // read may have replaced some since its last page).
      const readId = next.readId ?? item.readId ?? "";
      const mine = and(lane, eq(totalsDayState.readId, readId));
      const owned = new Set(
        (await tx.select({ start: totalsDayState.start }).from(totalsDayState).where(mine)).map(
          (r) => r.start,
        ),
      );
      const paths = ga4Kind === "page" || ga4Kind === "landing";
      // A page's hostname comes after the report's own dimensions (ga4Dimensions).
      const hostAt = ga4PeriodReport(ga4Kind, period).dimensions.length;
      const values = report.rows.flatMap((r) => {
        const k = r.keys.map(clean);
        const start = period === "week" ? isoWeekMonday(k[0] ?? "") : yearMonthStart(k[0] ?? "");
        if (!start || !owned.has(start)) return [];
        const value =
          ga4Kind === "channel"
            ? channelOf(ctx, k[1] ?? "")
            : paths
              ? ga4Page(k[1] ?? "", k[hostAt])
              : (k[1] ?? "");
        if (ga4Kind === "event" && notEvent(value)) return [];
        return [
          {
            connectorId: ctx.connectorId,
            kind,
            period,
            start,
            value,
            value2: ga4Kind === "source_medium" ? (k[2] ?? "") : "",
            pageKey: paths ? pageKey(ctx, value) : null,
            visitors: whole(r.values[0]) as number | null,
          },
        ];
      });
      if (ga4Kind === "channel" || paths) {
        // Several GA4 groups of one Pragnatics channel (Paid Search and Paid
        // Social): their users cannot be added, so the channel's users are
        // unknown (null) and answers give the range from the days. A channel
        // of one group keeps GA4's exact users. Also across pages of the read.
        // The same for a value that isn't a path, such as (not set), on two
        // hostnames: it is stored once, without its hostname.
        const merged = new Map<string, (typeof values)[number]>();
        for (const v of values) {
          const seen = merged.get(`${v.start}|${v.value}`);
          if (seen) seen.visitors = null;
          else merged.set(`${v.start}|${v.value}`, v);
        }
        rows += values.length;
        // In parts: a big site's report page has more rows than one
        // statement can hold (Postgres takes at most 65,535 values).
        const list = [...merged.values()];
        for (let i = 0; i < list.length; i += 1000)
          await tx
            .insert(totalsPeriodVisitors)
            .values(list.slice(i, i + 1000))
            .onConflictDoUpdate({
              target: [
                totalsPeriodVisitors.connectorId,
                totalsPeriodVisitors.kind,
                totalsPeriodVisitors.period,
                totalsPeriodVisitors.start,
                totalsPeriodVisitors.value,
                totalsPeriodVisitors.value2,
              ],
              set: { visitors: sql`null` },
            });
      } else rows += await insertAll(tx, totalsPeriodVisitors, values);
      if (last) await tx.update(totalsDayState).set({ complete: true }).where(mine);
      await markTotals(
        tx,
        ctx,
        ["totals_period_visitors", "totals_day_state"],
        period === "week" ? weekStart(item.from) : monthStart(item.from),
        item.to,
      );
    } else if (name === "titles") {
      // Rows come most viewed first within each page: the first title of a page wins.
      const best: { date: string; path: string; title: string }[] = [];
      let last = item.lastTitle;
      for (const r of report.rows) {
        const k = r.keys.map(clean);
        const path = rowPage("titles", k, 1);
        const id = `${k[0]}|${path}`;
        if (id === last) continue;
        last = id;
        best.push({ date: k[0] as string, path, title: k[2] ?? "" });
      }
      next.lastTitle = last;
      for (let i = 0; i < best.length; i += 1000)
        await tx.execute(sql`
          update totals_breakdowns p set title = v.title
          from (values ${sql.join(
            best.slice(i, i + 1000).map((b) => sql`(${b.date}::date, ${b.path}, ${b.title})`),
            sql`, `,
          )}) as v(date, path, title)
          where p.connector_id = ${ctx.connectorId} and p.kind = 'page' and p.date = v.date
            and p.path = v.path`);
      await markTotals(tx, ctx, ["totals_breakdowns"], readFrom, readTo);
    } else {
      const table = (name === "splitQuery" ? "split" : name) as BreakdownTable;
      const kind = BREAKDOWN_KIND[table];
      const lane = and(rangeWhere(ctx, item.from, item.to), eq(totalsBreakdowns.kind, kind));
      if (first) {
        await tx.delete(totalsBreakdowns).where(lane);
        // These days' page rows are gone until the report's last page: no
        // longer copied (markPageRead marks them again then).
        if (table === "pages")
          await tx
            .update(totalsDayState)
            .set({ complete: false, inUntil: null })
            .where(
              and(
                rangeWhere(ctx, item.from, item.to, "start"),
                eq(totalsDayState.period, "day"),
                eq(totalsDayState.kind, PAGE_READ),
              ),
            );
        if (table === "split")
          await tx
            .delete(totalsDayState)
            .where(
              and(
                rangeWhere(ctx, item.from, item.to, "start"),
                eq(totalsDayState.period, "day"),
                eq(totalsDayState.kind, SPLIT_NO_QUERY),
              ),
            );
        // The read replaces what Pragnatics knew about these days' rows.
        await tx
          .update(totalsDayState)
          .set({ rowLimit: false, otherRows: false })
          .where(
            and(
              rangeWhere(ctx, item.from, item.to, "start"),
              eq(totalsDayState.period, "day"),
              eq(totalsDayState.kind, kind),
            ),
          );
      }
      let kept = report.rows.filter((r) => totalsDay(r.keys[0] as string));
      if (table === "events") kept = kept.filter((r) => !notEvent(r.keys[1]));
      // splitQuery's rows are page views the split itself left out: every
      // one is kept, also one whose key keeps no parameter after all (an
      // encoded name that isn't kept), as a row of its own path.
      if (table === "split") {
        // Most viewed first within each day: keep the connector's limit per day.
        const cut = new Set<string>();
        let carry = item.carry ?? { date: "", rows: 0 };
        kept = kept.filter((r) => {
          const date = r.keys[0] as string;
          if (date !== carry.date) carry = { date, rows: 0 };
          if (carry.rows >= ctx.config.splitLimit) {
            cut.add(date);
            return false;
          }
          carry.rows++;
          return true;
        });
        next.carry = carry;
        await dayFlags(tx, ctx, kind, "rowLimit", cut);
        // Read without the kept query parameters: these days say so.
        if (splitDropsQuery(ctx))
          await dayFlags(
            tx,
            ctx,
            SPLIT_NO_QUERY,
            null,
            kept.map((r) => r.keys[0] as string),
          );
      }
      // GA4 grouped the rarest values of these days into an (other) row.
      await dayFlags(
        tx,
        ctx,
        kind,
        "otherRows",
        kept.filter((r) => r.keys.slice(1).includes("(other)")).map((r) => r.keys[0] as string),
      );
      const values = tableRows(ctx, table, kept);
      // GA4's channel groups as Pragnatics' channels can make two rows one.
      rows +=
        // A value that isn't a path, such as (not set), on two hostnames is one row too.
        table === "sources" || table === "split" || table === "pages" || table === "landing"
          ? await insertMerging(tx, values)
          : await insertAll(tx, totalsBreakdowns, values);
      // The page report of these days is copied: up to when (markPageRead).
      if (table === "pages" && last) await markPageRead(tx, ctx, readFrom, readTo);
      await markTotals(tx, ctx, ["totals_breakdowns", "totals_day_state"], readFrom, readTo);
      if (table === "events" && last) {
        // Every name of these days is stored: a day's events are its custom
        // events (0 when it had none).
        await tx.execute(sql`
          update totals_days d set events = coalesce((
            select sum(b.events) from totals_breakdowns b
            where b.connector_id = d.connector_id and b.kind = 'event' and b.date = d.date), 0)
          where ${rangeWhere(ctx, item.from, item.to)}`);
        await markTotals(tx, ctx, ["totals_days"], readFrom, readTo);
      }
    }
    await saveRejects(tx, ctx, report.rejected);
    Object.assign(item, next);
    await after(tx);
  });
  ctx.stats.ga4.rows = (ctx.stats.ga4.rows ?? 0) + rows;
  if (report.otherRow) {
    const days = [
      ...new Set(report.rows.filter((r) => r.keys.includes("(other)")).map((r) => r.keys[0])),
    ];
    ctx.log(
      `GA4 ${name} ${item.from}..${item.to}: GA4 grouped rare values into (other)${days.length ? ` on ${days.join(", ")}` : ""}`,
    );
  }
}

/**
 * Reads the days copied whole from BigQuery again, as committed. Every Data
 * API attempt and write plans from them, never from a copy read earlier: a
 * BigQuery copy (by this key or an earlier key's attempt) can add days.
 */
async function reloadCopied(ctx: Ctx, tx: Tx = ctx.db) {
  const [row] = await tx
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId));
  ctx.copied = copiedSpans(row ? bigQueryState(row.config) : null);
}

/**
 * Reads one item to its end, page by page; `save` stores the item's next
 * place (or null when done) in the same transaction as each page. Returns
 * false when out of time.
 */
async function runItem(ctx: Ctx, item: Item, save: (tx: Tx, next: Item | null) => Promise<void>) {
  const reports = partsOf(ctx, item.table);
  await reloadCopied(ctx);
  // Days copied from BigQuery are raw: the Data API writes no totals for them
  // (writePage leaves them out). A
  // read whose days are all copied is skipped, and a new day read leaves out
  // the copied days at its ends. Week and month users are read whole: GA4's
  // own users of a week or month are kept over raw days too.
  const whole = item.table === "users" || item.table === "periods";
  if (item.part === 0 && item.offset === 0 && !item.redo && ctx.copied.length && !whole) {
    let { from, to } = item;
    while (from <= to && inSpans(ctx.copied, from)) from = addDays(from, 1);
    while (to >= from && inSpans(ctx.copied, to)) to = addDays(to, -1);
    if (from > to) {
      await ctx.db.transaction((tx) => save(tx, null));
      return true;
    }
    item.from = from;
    item.to = to;
  }
  if (item.redo?.rows) {
    // A day asked in pieces by an older version (each piece read every
    // report): asked again from its start, the way pieces are asked now.
    delete item.redo.rows;
    item.redo.pieces = [];
  }
  for (;;) {
    if (!ctx.timeLeft()) return false;
    const redo = item.redo;
    if (redo && !redo.pieces.length) {
      // A day GA4 cut short: its rows go, and it is asked again in pieces.
      await startRedoDay(ctx, item, save);
      continue;
    }
    const name = reports[item.part] as PartName;
    const [from, to] = reportRange(item, name);
    const page = { offset: item.offset, limit: GA4_ROWS_PER_CALL };
    const report =
      name === "period"
        ? await ctx.client.periodReport(
            ctx.config.propertyId,
            item.kind as Ga4PeriodKind,
            item.period as Ga4Period,
            from,
            to,
            page,
            ctx.signal,
          )
        : await ctx.client.report(
            ctx.config.propertyId,
            name,
            from,
            to,
            page,
            ctx.signal,
            splitOptions(ctx, name, redo?.pieces[0]),
          );
    ctx.stats.ga4.pages = (ctx.stats.ga4.pages ?? 0) + 1;
    await noticeProperty(ctx, report);
    // A piece still cut short (by GA4, or more rows than the connector keeps
    // a day): asked again in smaller pieces, while the day's safety limit
    // allows (nothing of it is written). Every report of the split, each
    // with its own pieces.
    if (
      redo &&
      item.offset === 0 &&
      (cutShort(report) || report.rowCount > ctx.config.splitLimit)
    ) {
      const smaller = smallerPieces(redo.pieces[0] as SplitPiece, report);
      if (smaller.length && redo.asked + smaller.length <= GA4_SPLIT_MAX_PIECES) {
        redo.pieces = [...smaller, ...redo.pieces.slice(1)];
        redo.asked += smaller.length;
        await ctx.db.transaction((tx) => save(tx, item));
        continue;
      }
    }
    const read = report.rows.length + report.rejected.length;
    const nextOffset = item.offset + read;
    const more = read > 0 && nextOffset < report.rowCount;
    if (redo) {
      if (item.offset === 0 && cutShort(report)) redo.cut = true;
      // Each piece keeps up to the row limit of its own (one day a request).
      if (item.offset === 0) item.carry = { date: redo.days[0] as string, rows: 0 };
    }
    let done = false;
    await writePage(ctx, item, name, report, !more, async (tx) => {
      if (more) item.offset = nextOffset;
      else if (redo) {
        // The piece is read: the next piece of this report, then the next
        // report (from the whole day), then the next day.
        item.offset = 0;
        delete item.carry;
        redo.pieces.shift();
        if (!redo.pieces.length) {
          item.part++;
          if (item.part < reports.length) {
            redo.pieces = [{ filters: [] }];
            redo.asked++;
          } else {
            item.part = 0;
            await endRedoDay(tx, ctx, redo);
            redo.days.shift();
            redo.cut = false;
            if (!redo.days.length) {
              delete item.redo;
              done = true;
            }
          }
        }
      } else {
        item.part++;
        item.offset = 0;
        delete item.carry;
        delete item.lastTitle;
        if (item.part >= reports.length) {
          if (item.table === "split") {
            // Days GA4 cut short in this read: asked again in pieces.
            const days = await cutDays(tx, ctx, item.from, item.to);
            if (days.length) {
              item.part = 0;
              item.redo = { days, pieces: [], asked: 0, cut: false };
              ctx.log(
                `GA4 split ${item.from}..${item.to}: ${days.length} days cut short, asked again in pieces`,
              );
            } else done = true;
          } else done = true;
        }
      }
      await save(tx, done ? null : item);
    });
    if (done) return true;
  }
}

/**
 * How the page split is asked: when the connector keeps query parameters,
 * the split of the page views whose query string holds no kept parameter,
 * without query strings, and splitQuery the page views whose query string
 * holds one, with it (GA4 filters page views by a dimension a request need
 * not ask for); and the piece of a day asked again. Other reports: as the
 * client asks them.
 */
function splitOptions(ctx: Ctx, name: PartName, piece: SplitPiece | undefined): Ga4ReportOptions {
  if (name !== "split" && name !== "splitQuery") return {};
  const keep = ctx.pageKeys.queryAllowlist.length > 0;
  const kept = keptFilter(ctx);
  const query = kept && name === "split" ? { notExpression: kept } : kept;
  return {
    ...(keep ? { pages: { query: name === "splitQuery" } } : {}),
    filter: bothFilters(query, pieceFilter(piece)),
  };
}

/** Days of [from, to] whose page split was cut short: an "(other)" row, or the row limit. */
async function cutDays(tx: Tx, ctx: Ctx, from: string, to: string): Promise<string[]> {
  const rows = await tx
    .select({ day: totalsDayState.start })
    .from(totalsDayState)
    .where(
      and(
        rangeWhere(ctx, from, to, "start"),
        eq(totalsDayState.period, "day"),
        eq(totalsDayState.kind, "page_split"),
        or(eq(totalsDayState.otherRows, true), eq(totalsDayState.rowLimit, true)),
      ),
    )
    .orderBy(totalsDayState.start);
  return rows.map((r) => r.day).filter((d) => !inSpans(ctx.copied, d));
}

/**
 * Starts a page split day asked again: its rows go (the pieces write them
 * again), it is flagged cut short until its last piece is read, and the
 * first report's pieces are the first level's (that report may be the one
 * cut; later reports start from the whole day).
 */
async function startRedoDay(
  ctx: Ctx,
  item: Item,
  save: (tx: Tx, next: Item | null) => Promise<void>,
) {
  const redo = item.redo as NonNullable<Item["redo"]>;
  const day = redo.days[0] as string;
  await ctx.db.transaction(async (tx) => {
    await tx
      .delete(totalsBreakdowns)
      .where(and(rangeWhere(ctx, day, day), eq(totalsBreakdowns.kind, "page_split")));
    await tx
      .update(totalsDayState)
      .set({ rowLimit: false, otherRows: true })
      .where(
        and(
          rangeWhere(ctx, day, day, "start"),
          eq(totalsDayState.period, "day"),
          eq(totalsDayState.kind, "page_split"),
        ),
      );
    await markTotals(tx, ctx, ["totals_breakdowns", "totals_day_state"], day, day);
    redo.pieces = smallerPieces({ filters: [] });
    redo.asked = redo.pieces.length;
    redo.cut = false;
    item.part = 0;
    item.offset = 0;
    delete item.carry;
    await save(tx, item);
  });
}

/**
 * A day asked again in pieces is read: flagged cut short by GA4 only when a
 * piece still was (a piece that still had more rows than the limit flagged
 * the row limit as it was written).
 */
async function endRedoDay(tx: Tx, ctx: Ctx, redo: NonNullable<Item["redo"]>) {
  const day = redo.days[0] as string;
  const [state] = await tx
    .update(totalsDayState)
    .set({ otherRows: redo.cut })
    .where(
      and(
        rangeWhere(ctx, day, day, "start"),
        eq(totalsDayState.period, "day"),
        eq(totalsDayState.kind, "page_split"),
      ),
    )
    .returning({ rowLimit: totalsDayState.rowLimit });
  if (redo.cut || state?.rowLimit)
    ctx.log(
      `GA4 split ${day}: still cut short after ${redo.asked} pieces; the day keeps its note (a BigQuery export has every row)`,
    );
}

// ---------------------------------------------------------------------------
// Plans (saved in sync_window_work, so a stopped run continues)
// ---------------------------------------------------------------------------

interface Plan {
  items: (Item | HourItem)[];
  index: number;
  /** First copy: every table is copied from this day on. */
  copiedFrom?: string;
}

const workLane = (ctx: Ctx, scope: string) =>
  and(eq(syncWindowWork.connectorId, ctx.connectorId), eq(syncWindowWork.scope, scope));

async function loadPlan<T = Plan>(
  ctx: Ctx,
  scope: string,
  tx: Tx = ctx.db,
): Promise<T | undefined> {
  const [row] = await tx
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(and(workLane(ctx, scope), eq(syncWindowWork.key, "plan")));
  return row ? (JSON.parse(row.value.encoded) as T) : undefined;
}

async function savePlan(tx: Tx, ctx: Ctx, scope: string, plan: Plan | PeriodsPlan | HoursPlan) {
  const encoded = { encoded: JSON.stringify(plan) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope, key: "plan", value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}

/** Runs a plan's items in order; returns true when all are done. */
async function runPlan(ctx: Ctx, scope: string, plan: Plan, onItemDone?: (index: number) => void) {
  for (; plan.index < plan.items.length; ) {
    const item = plan.items[plan.index] as Item | HourItem;
    const save = async (tx: Tx, next: Item | HourItem | null) => {
      if (next) plan.items[plan.index] = next;
      else {
        onItemDone?.(plan.index);
        plan.index++;
      }
      await savePlan(tx, ctx, scope, plan);
    };
    const finished =
      item.table === "hours"
        ? await runHourItem(hoursCtx(ctx), item, save)
        : await runItem(ctx, item, save);
    if (!finished) return false;
  }
  return true;
}

const tableItems = (tables: Ga4Table[], from: string, to: string): Item[] =>
  tables.flatMap((table) =>
    months(from, to).map(([f, t]) => ({ table, from: f, to: t, part: 0, offset: 0 })),
  );

/**
 * GA4's own users per breakdown for one month of the history, read up to
 * `today`: the month, and the ISO weeks whose Monday is in it (the week of
 * `first`, the property's first day, from its Monday; the last week to its
 * Sunday, in the next month).
 */
function periodItems(month: string, first: string, today: string): Item[] {
  const from = latest(month, first);
  const to = earliest(monthEnd(month), today);
  const weekFrom = from === first ? weekStart(first) : mondayFrom(month);
  const weekTo = earliest(addDays(weekStart(monthEnd(month)), 6), today);
  return GA4_PERIOD_KINDS.flatMap((kind): Item[] => [
    { table: "periods", kind, period: "month", from: month, to, part: 0, offset: 0 },
    ...(weekFrom <= weekTo
      ? [
          {
            table: "periods" as const,
            kind,
            period: "week" as const,
            from: weekFrom,
            to: weekTo,
            part: 0,
            offset: 0,
          },
        ]
      : []),
  ]);
}

/** The page split is read only when its limit is above 0. */
const wanted = (ctx: Ctx, tables: Ga4Table[]) =>
  tables.filter((t) => t !== "split" || ctx.config.splitLimit > 0);

/** The property's first day, asked once and kept on the connector. */
async function knownFirstDay(ctx: Ctx, today: string): Promise<string | null> {
  if (ctx.firstDay) return ctx.firstDay;
  const first = await ctx.client.firstDay(ctx.config.propertyId, today, ctx.signal);
  if (first) {
    await ctx.db
      .update(connectors)
      .set({ config: sql`${connectors.config} || ${JSON.stringify({ firstDay: first })}::jsonb` })
      .where(eq(connectors.id, ctx.connectorId));
    ctx.firstDay = first;
  }
  return first;
}

// ---------------------------------------------------------------------------
// The property's time zone and currency, from every report's metadata
// ---------------------------------------------------------------------------

/**
 * A report says the property's time zone or currency (GA4's response
 * metadata). When one differs from the connector's, the connector takes the
 * new one, the change is kept (config.propertyChanges), and the days it
 * affects are planned to be read again (ga4-reread), all in one transaction:
 * - currency: GA4 gives every day's revenue in the property's current
 *   currency, and Pragnatics labels stored revenue with the connector's, so
 *   every stored day of the tables with revenue is read again;
 * - time zone: GA4 does not move older days, so only the last week is read
 *   again (the days around the change).
 */
async function noticeProperty(ctx: Ctx, report: Pick<Ga4Report, "timeZone" | "currency">) {
  const seen: Partial<Record<"timeZone" | "currency", string>> = {};
  if (report.timeZone && report.timeZone !== ctx.config.timeZone) seen.timeZone = report.timeZone;
  if (report.currency && report.currency !== ctx.config.currency) seen.currency = report.currency;
  if (!seen.timeZone && !seen.currency) return;
  if (seen.timeZone && !validZone(seen.timeZone)) delete seen.timeZone;
  if (!seen.timeZone && !seen.currency) return;
  const changes: Ga4PropertyChange[] = [];
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ config: connectors.config })
      .from(connectors)
      .where(eq(connectors.id, ctx.connectorId))
      .for("update");
    if (!row) return;
    const stored = ga4Config(row.config);
    const [daily] = await tx
      .select({ cursor: syncState.cursor })
      .from(syncState)
      .where(and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "ga4_daily")));
    const zone = seen.timeZone ?? stored.timeZone;
    const today = dayIn(zone, ctx.now());
    const first = ctx.firstDay ?? today;
    const items: Item[] = [];
    for (const field of ["timeZone", "currency"] as const) {
      const to = seen[field];
      if (!to || to === stored[field]) continue;
      const from =
        field === "currency" ? first : latest(addDays(today, -(GA4_PERIOD_DAYS - 1)), first);
      const tables = field === "currency" ? REVENUE_TABLES : wanted(ctx, MONTH_TABLES);
      changes.push({
        field,
        from: stored[field],
        to,
        at: ctx.now().toISOString(),
        day: today,
        ...(field === "timeZone" && daily?.cursor
          ? { since: dayIn(stored.timeZone, daily.cursor) }
          : {}),
        reread: from <= today ? [from, today] : null,
      });
      if (from <= today) items.push(...tableItems(tables, from, today));
    }
    if (!changes.length) return;
    const patch = {
      ...(seen.timeZone ? { timeZone: seen.timeZone } : {}),
      ...(seen.currency ? { currency: seen.currency } : {}),
      propertyChanges: [...propertyChanges(row.config), ...changes].slice(-20),
    };
    await tx
      .update(connectors)
      .set({ config: sql`${connectors.config} || ${JSON.stringify(patch)}::jsonb` })
      .where(eq(connectors.id, ctx.connectorId));
    // Added to a read again still waiting (the running one, when it is
    // running now), newest month first.
    items.sort((a, b) => b.from.localeCompare(a.from));
    const waiting = ctx.reread ?? (await loadPlan(ctx, REREAD_SCOPE, tx));
    if (waiting) waiting.items.push(...items);
    await savePlan(tx, ctx, REREAD_SCOPE, waiting ?? { items, index: 0 });
  });
  if (!changes.length) return;
  for (const c of changes) {
    ctx.config = { ...ctx.config, [c.field]: c.to };
    ctx.log(
      `GA4: the property's ${c.field === "timeZone" ? "time zone" : "currency"} changed from ${c.from} to ${c.to}; ${c.reread ? `days ${c.reread[0]} to ${c.reread[1]} are read again` : "nothing to read again"}`,
    );
  }
  ctx.stats.ga4.propertyChanged = changes.map((c) => `${c.field} ${c.from} → ${c.to}`);
}

/**
 * Days that were raw and are totals days again (a BigQuery table read again
 * became too big): their GA4 daily totals are read, with the days read
 * again after a property change (ga4-reread). Runs in the caller's transaction.
 */
async function planTotalsDays(ctx: Ctx, tx: Tx, days: string[]) {
  const tables = wanted(ctx, [
    "daily",
    "pages",
    "landing",
    "sources",
    "geo",
    "tech",
    "events",
    "split",
  ]);
  const items: (Item | HourItem)[] = days.flatMap((day) => [
    ...tableItems(tables, day, day),
    ...hoursFor(ctx, day, day),
  ]);
  if (!items.length) return;
  const waiting = ctx.reread ?? (await loadPlan(ctx, REREAD_SCOPE, tx));
  if (waiting) waiting.items.push(...items);
  await savePlan(tx, ctx, REREAD_SCOPE, waiting ?? { items, index: 0 });
}

/** Hour items of [from, to] (the kinds read, or those of `kinds` read), when hours are read. */
const hoursFor = (ctx: Ctx, from: string, to: string, kinds?: schema.HourKind[]) =>
  ctx.hourly
    ? hourItems(
        from,
        to,
        ctx.cuts,
        ctx.hourKinds.filter((k) => !kinds || kinds.includes(k)),
      )
    : [];

/** A time zone name this machine knows (GA4 gives IANA names). */
function validZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Reads the days a time zone or currency change affects; true when done. */
async function rereadJob(ctx: Ctx): Promise<boolean> {
  const plan = await loadPlan(ctx, REREAD_SCOPE);
  if (!plan) return true;
  // A change seen while it runs adds its items to this plan (noticeProperty).
  ctx.reread = plan;
  try {
    if (!(await runPlan(ctx, REREAD_SCOPE, plan))) return false;
  } finally {
    delete ctx.reread;
  }
  await ctx.db.transaction(async (tx) => {
    await tx.delete(syncWindowWork).where(workLane(ctx, REREAD_SCOPE));
    await tx.execute(sql`
      update connectors set config = config || jsonb_build_object('propertyChanges',
        (select coalesce(jsonb_agg(c || '{"rereadDone": true}'::jsonb), '[]'::jsonb)
         from jsonb_array_elements(coalesce(config -> 'propertyChanges', '[]'::jsonb)) c))
      where id = ${ctx.connectorId}`);
  });
  ctx.log("GA4: days read again after the property's change are done");
  return true;
}

// ---------------------------------------------------------------------------
// Daily job
// ---------------------------------------------------------------------------

/**
 * From the day after the newest stored day (so a long stop leaves no gap),
 * or 3 days back (12 for key events), whichever is earlier, to today.
 */
async function dailyJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan(ctx, DAILY_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    if (!first) {
      await setCursor(ctx.db, ctx.connectorId, "ga4_daily", ctx.now());
      ctx.log("GA4 daily: the property has no data yet");
      return true;
    }
    const [known] = await ctx.db.execute<{ newest: string | null }>(sql`
      select max(date)::text as newest from totals_days where connector_id = ${ctx.connectorId}`);
    const periodsSince = (from: string, firstDay: string): Item[] =>
      GA4_PERIOD_KINDS.flatMap((kind): Item[] =>
        (["week", "month"] as const).map((period) => ({
          table: "periods",
          kind,
          period,
          from: latest(
            period === "week" ? weekStart(from) : monthStart(from),
            period === "week" ? weekStart(firstDay) : monthStart(firstDay),
          ),
          to: today,
          part: 0,
          offset: 0,
        })),
      );
    const since = (days: number) => {
      const starts = [addDays(today, -(days - 1))];
      if (known?.newest) starts.push(addDays(known.newest, 1));
      return latest(starts.sort()[0] as string, first);
    };
    // Week and month users are read for the fresh window (the current and
    // previous week, the current month). Older weeks and months come from
    // their stored reads: one read again only when no complete read covers
    // it (missedPeriods), so days after the newest totals day (raw days, or a
    // long stop) never make every daily job read them all again.
    const periodFrom = latest(
      earliest(addDays(today, -(GA4_FRESH_DAYS - 1)), addDays(today, -GA4_PERIOD_DAYS)),
      first,
    );
    const gapFrom = since(GA4_FRESH_DAYS);
    const tables = wanted(ctx, [
      "daily",
      "pages",
      "landing",
      "sources",
      "geo",
      "tech",
      "events",
      "split",
    ]);
    plan = {
      items: [
        ...tables.flatMap((t) =>
          tableItems(
            [t],
            since(KEY_EVENT_TABLES.has(t) ? GA4_KEY_EVENT_DAYS : GA4_FRESH_DAYS),
            today,
          ),
        ),
        // GA4's own hours of the same days:
        // read again with the day rows, so a day's hours and rows agree.
        ...hoursFor(ctx, since(GA4_KEY_EVENT_DAYS), today, [
          "site",
          "page",
          "entry_page",
          "traffic",
        ]),
        ...hoursFor(ctx, since(GA4_FRESH_DAYS), today, ["place", "tech"]),
        ...hoursFor(ctx, since(GA4_KEY_EVENT_DAYS), today, ["event"]),
        // GA4's own users of the site and per breakdown: the current and
        // previous ISO week, and the current month (the previous one too in a
        // month's first 7 days).
        { table: "users", from: periodFrom, to: today, part: 0, offset: 0 },
        ...periodsSince(periodFrom, first),
        // Older weeks and months without a complete read: of the days since
        // the newest totals day, and of raw days a sync before 2026-12-02 left
        // without GA4's own users (it skipped them). Read once, then stored.
        ...(await missedPeriods(
          ctx,
          first,
          today,
          periodFrom,
          gapFrom < periodFrom ? [gapFrom, addDays(periodFrom, -1)] : null,
        )),
      ],
      index: 0,
    };
    await savePlan(ctx.db, ctx, DAILY_SCOPE, plan);
  }
  if (!(await runPlan(ctx, DAILY_SCOPE, plan))) return false;
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_daily", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, DAILY_SCOPE));
  });
  ctx.log("GA4 daily: done");
  // Visitors are asked ahead now that recent days are read again, after the
  // today job (askAhead), so they never delay it.
  ctx.askAhead = true;
  return true;
}

/**
 * GA4's own visitors of the preset ranges, and every page group's visitors
 * per day, week and month and its presets, after a daily job. After a today
 * job alone (`from`: the first day it read again), only the presets of the
 * site and of each page group that hold its days, so a view finds them fresh.
 */
async function askAhead(ctx: Ctx, from?: string) {
  ctx.askAhead = false;
  ctx.todayFrom = undefined;
  await reloadCopied(ctx);
  const c = from ? { ...ctx, from } : ctx;
  ctx.stats.ga4.rangesAsked = (await askRangeVisitorsAhead(c)).asked;
  if (ctx.timeLeft()) ctx.stats.ga4.groupReportsAsked = (await askGroupVisitorsAhead(c)).asked;
}

/**
 * Months whose GA4 week or month users have no complete, final read: of the
 * days since the newest totals day (`gap`: raw days after it, or days of a
 * long stop), and of raw (BigQuery) days, which syncs before 2026-12-02 left
 * without GA4's own users of their weeks and months. Each such month is read
 * again (the site's users and every breakdown, the month and the weeks whose
 * Monday is in it, each week to its Sunday), once: after that its rows are
 * stored and complete (the site's read through its last day: totals_day_state
 * kind site, kept since 2026-12-02, so older site rows are read again once).
 * A read counts once it covers the period's last day and was made after that
 * day became final (older than GA4's 48 hours of changes). Weeks and months
 * the daily job reads anyway (from `skipFrom` on) are left to it.
 */
async function missedPeriods(
  ctx: Ctx,
  first: string,
  today: string,
  skipFrom: string,
  gap: [string, string] | null,
) {
  // Until the whole history of week and month users is read, its own job
  // reads the raw days' weeks and months.
  const [periods] = await ctx.db
    .select({ cursor: syncState.cursor })
    .from(syncState)
    .where(and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "ga4_periods")));
  await reloadCopied(ctx);
  const spans = [...(periods ? ctx.copied : []), ...(gap ? [gap] : [])]
    .map(([a, b]): [string, string] => [latest(a, first), earliest(b, today)])
    .filter(([a, b]) => a <= b);
  if (!spans.length) return [];
  const weeks = new Set<string>();
  const monthsWanted = new Set<string>();
  for (const [a, b] of spans) {
    for (const w of periodStarts("week", a, b)) weeks.add(w);
    for (const m of periodStarts("month", a, b)) monthsWanted.add(m);
  }
  const starts = [...new Set([...weeks, ...monthsWanted])];
  // Complete reads of each kind, the site's users too (kind site), through
  // each period's last day: a read that stopped early is read again.
  const states = await ctx.db
    .select({
      kind: totalsDayState.kind,
      period: totalsDayState.period,
      start: totalsDayState.start,
      through: totalsDayState.through,
      readAt: totalsDayState.readAt,
    })
    .from(totalsDayState)
    .where(
      and(
        eq(totalsDayState.connectorId, ctx.connectorId),
        inArray(totalsDayState.period, ["week", "month"]),
        inArray(totalsDayState.start, starts),
        eq(totalsDayState.complete, true),
      ),
    );
  const have = new Set(
    states
      .filter((r) => {
        const end = periodEnd(r.period as Ga4Period, r.start);
        return (
          r.through !== null &&
          r.through >= earliest(end, today) &&
          // Read after its last day became final.
          end < addDays(dayIn(ctx.config.timeZone, r.readAt), -(GA4_FRESH_DAYS - 1))
        );
      })
      .map((r) => `${r.kind}|${r.period}|${r.start}`),
  );
  const missing = (kinds: string[], period: Ga4Period, start: string) =>
    kinds.some((k) => !have.has(`${k}|${period}|${start}`));
  const breakdowns = GA4_PERIOD_KINDS.map((k) => PERIOD_KIND[k]);
  const users = new Set<string>();
  const parts = new Set<string>();
  const check = (period: Ga4Period, start: string, month: string) => {
    if (missing(["site"], period, start)) users.add(month);
    if (missing(breakdowns, period, start)) parts.add(month);
  };
  for (const m of monthsWanted) if (m < monthStart(skipFrom)) check("month", m, m);
  // A week is read with the month its Monday is in.
  for (const w of weeks) if (w < weekStart(skipFrom)) check("week", w, monthStart(w));
  const months = [...new Set([...users, ...parts])].sort().reverse();
  if (months.length)
    ctx.log(`GA4 daily: reading week and month users again for ${months.join(", ")} (raw days)`);
  return months.flatMap((m): Item[] => [
    ...(users.has(m)
      ? [
          {
            table: "users" as const,
            from: latest(m, first),
            to: earliest(monthEnd(m), today),
            // The month's last week is read to its Sunday, in the next month.
            weekTo: earliest(addDays(weekStart(monthEnd(m)), 6), today),
            part: 0,
            offset: 0,
          },
        ]
      : []),
    ...(parts.has(m) ? periodItems(m, first, today) : []),
  ]);
}

// ---------------------------------------------------------------------------
// First copy: from the property's first day, one month per table, newest first
// ---------------------------------------------------------------------------

async function historyJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan(ctx, HISTORY_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    const items: Item[] = first
      ? [
          { table: "users", from: first, to: today, part: 0, offset: 0 },
          ...months(first, today).flatMap(([from, to]) =>
            wanted(ctx, MONTH_TABLES).map((table) => ({ table, from, to, part: 0, offset: 0 })),
          ),
        ]
      : [];
    plan = { items, index: 0 };
    await savePlan(ctx.db, ctx, HISTORY_SCOPE, plan);
    ctx.log(
      first
        ? `GA4 first copy: from ${first}, ${items.length} table months to read`
        : "GA4 first copy: the property has no data yet",
    );
  }
  const current = plan;
  // A month is copied when its last table is done (the plan goes newest month first).
  const monthDone = (index: number) => {
    const item = current.items[index] as Item;
    const following = current.items[index + 1];
    if (item.table !== "users" && (!following || following.from !== item.from))
      current.copiedFrom = item.from;
  };
  const left = () => current.items.length - current.index;
  ctx.stats.ga4.historyLeft = left();
  const done = await runPlan(ctx, HISTORY_SCOPE, current, monthDone);
  ctx.stats.ga4.historyLeft = left();
  if (current.copiedFrom) {
    ctx.stats.ga4.copiedFrom = current.copiedFrom;
    // Copied newest first: every day from this one on is complete.
    ctx.stats.completeFrom = current.copiedFrom;
  }
  if (!done) return false;
  ctx.stats.dataCaughtUp = true;
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_history", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, HISTORY_SCOPE));
  });
  ctx.log("GA4 first copy: done");
  return true;
}

// ---------------------------------------------------------------------------
// GA4's own users per week and month for every breakdown, over the whole
// history. Its own stream (ga4_periods): a connector copied before it existed
// gets it on its next sync, without copying anything else again.
// ---------------------------------------------------------------------------

/**
 * The place in the period users of the whole history: a month (newest
 * first), the step in that month's reports, and the report being read. Kept
 * small, as it is saved after every report page.
 */
interface PeriodsPlan {
  first: string;
  /** The day the plan was made: the newest month ends here. */
  to: string;
  /** The month being read (its first day). */
  month: string;
  step: number;
  item?: Item;
}

/** Reports of the plan not read yet, for the run stats. */
function periodsLeft(plan: PeriodsPlan) {
  let left = 0;
  for (let m = plan.month; m >= monthStart(plan.first); m = monthStart(addDays(m, -1)))
    left += periodItems(m, plan.first, plan.to).length;
  return left - plan.step;
}

async function periodsJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan<PeriodsPlan>(ctx, PERIODS_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    if (first) {
      plan = { first, to: today, month: monthStart(today), step: 0 };
      await savePlan(ctx.db, ctx, PERIODS_SCOPE, plan);
    }
    ctx.log(
      first
        ? `GA4 week and month users per breakdown: from ${first}, ${periodsLeft(plan as PeriodsPlan)} reports to read`
        : "GA4 week and month users per breakdown: the property has no data yet",
    );
  }
  const current = plan;
  if (current) {
    ctx.stats.ga4.periodsLeft = periodsLeft(current);
    try {
      while (current.month >= monthStart(current.first)) {
        const items = periodItems(current.month, current.first, current.to);
        while (current.step < items.length) {
          const item = current.item ?? (items[current.step] as Item);
          const finished = await runItem(ctx, item, async (tx, next) => {
            if (next) current.item = next;
            else {
              delete current.item;
              current.step++;
              if (current.step >= items.length) {
                current.month = monthStart(addDays(current.month, -1));
                current.step = 0;
              }
            }
            await savePlan(tx, ctx, PERIODS_SCOPE, current);
          });
          if (!finished) return false;
          if (current.step === 0) break;
        }
      }
    } finally {
      ctx.stats.ga4.periodsLeft = Math.max(0, periodsLeft(current));
    }
  }
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_periods", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, PERIODS_SCOPE));
  });
  ctx.log("GA4 week and month users per breakdown: done");
  return true;
}

// ---------------------------------------------------------------------------
// GA4's own hours of totals days (ga4-hours.ts)
// ---------------------------------------------------------------------------

/** What the hours reads need from this sync. */
function hoursCtx(ctx: Ctx): HoursCtx {
  return {
    db: ctx.db,
    connectorId: ctx.connectorId,
    config: ctx.config,
    client: ctx.client,
    get copied() {
      return ctx.copied;
    },
    signal: ctx.signal,
    timeLeft: ctx.timeLeft,
    now: ctx.now,
    log: ctx.log,
    stats: ctx.stats,
    zoneOn: ctx.zoneOn,
    pageKey: (page) => pageKey(ctx, page),
    page: rowPage,
    channel: (group) => channelOf(ctx, group),
    reloadCopied: (tx) => reloadCopied(ctx, tx),
    notice: (report) => noticeProperty(ctx, report),
  };
}

/**
 * What hours are read, kept on the connector:
 *
 * - `hourCuts`: every minute a linked project's midnight falls on in the
 *   property's hour, with those kept (a project unlinked later keeps its
 *   pieces). A new minute is kept, and the hours of the whole history are
 *   read again with it: the back-fill starts over.
 * - `hourKinds`: "all" when a linked project's time zone is not the
 *   property's (its answers cut the property's days, so they need every
 *   kind, back to the first day), else "site" (hourly charts only: a few
 *   rows a day). From "site" to "all" (a project's time zone changed, or a
 *   project in another zone linked), the back-fill starts over for every
 *   kind; from "all" to "site", reads keep to `site` from then on (a
 *   back-fill under way starts over with `site` only), and the hours
 *   already stored stay.
 */
async function hourPlanOf(
  db: Database,
  connectorId: string,
  config: Record<string, unknown>,
  /** The property's time zone on a day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string,
  now: Date,
): Promise<{ cuts: number[]; hourKinds: schema.HourKind[]; hoursAgain?: boolean }> {
  const kept = Array.isArray(config.hourCuts)
    ? (config.hourCuts as unknown[]).filter((m): m is number => typeof m === "number")
    : [];
  const zones = await linkedZones(db, connectorId);
  // Every day of the history and this year: zones that differ only some days count.
  const first = typeof config.firstDay === "string" ? config.firstDay : null;
  const needed = cutMinutes(zoneOn, zones, now, first);
  const all = [...new Set([...kept, ...needed])].sort((a, b) => a - b);
  const kinds = zonesDiffer(zoneOn, zones, now, first) ? "all" : "site";
  const keptKinds = config.hourKinds === "all" ? "all" : "site";
  const hourKinds: schema.HourKind[] = kinds === "all" ? GA4_HOUR_KINDS : ["site"];
  const newCut = all.length !== kept.length;
  const more = kinds === "all" && keptKinds !== "all";
  if (!newCut && kinds === config.hourKinds) return { cuts: kept, hourKinds };
  await db.transaction(async (tx) => {
    await tx
      .update(connectors)
      .set({
        config: sql`${connectors.config} || ${JSON.stringify({ hourCuts: all, hourKinds: kinds })}::jsonb`,
      })
      .where(eq(connectors.id, connectorId));
    const fewer = keptKinds === "all" && kinds === "site";
    if (!newCut && !more && !fewer) return;
    // New pieces or more kinds: the hours of the whole history are read
    // again. Fewer kinds: a back-fill under way goes on with `site` only.
    if (newCut || more)
      await tx
        .delete(syncState)
        .where(and(eq(syncState.connectorId, connectorId), eq(syncState.stream, "ga4_hours")));
    const lane = and(
      eq(syncWindowWork.connectorId, connectorId),
      eq(syncWindowWork.scope, HOURS_SCOPE),
    );
    // The replaced plan's read paused between pages: its staged pages go with it.
    const [saved] = await tx
      .select({ value: syncWindowWork.value })
      .from(syncWindowWork)
      .where(and(lane, eq(syncWindowWork.key, "plan")));
    const read = saved ? (JSON.parse(saved.value.encoded) as HoursPlan).item?.read : undefined;
    if (read)
      await tx
        .delete(schema.totalsHoursStage)
        .where(
          and(
            eq(schema.totalsHoursStage.connectorId, connectorId),
            eq(schema.totalsHoursStage.readId, read),
          ),
        );
    await tx.delete(syncWindowWork).where(lane);
  });
  // The back-fill starts over in this run already.
  return { cuts: all, hourKinds, ...(newCut || more ? { hoursAgain: true } : {}) };
}

/**
 * Yesterday's and today's hours (every kind) and day totals, every
 * GA4_TODAY_MS, so "Today" has hours and its day totals are no older than
 * them. Its plan is saved, so a stop only pauses it.
 */
async function todayJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan(ctx, TODAY_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    if (!first) return true;
    const from = latest(addDays(today, -1), first);
    plan = {
      items: [...tableItems(["daily"], from, today), ...hoursFor(ctx, from, today)],
      index: 0,
    };
    await savePlan(ctx.db, ctx, TODAY_SCOPE, plan);
  }
  if (!(await runPlan(ctx, TODAY_SCOPE, plan))) return false;
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_today", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, TODAY_SCOPE));
  });
  // The first day it read again (a plan made on an earlier day keeps its days).
  ctx.todayFrom = plan.items.map((i) => i.from).sort()[0];
  return true;
}

/**
 * The place in the hours of the whole history: a month (newest first), the
 * kind being read, and its place. Kept small, as it is saved after every page.
 */
interface HoursPlan {
  first: string;
  /** The kinds read (ctx.hourKinds when the plan was made); absent: every kind. */
  kinds?: schema.HourKind[];
  /** The day the plan was made: the newest month ends here. */
  to: string;
  month: string;
  step: number;
  item?: HourItem;
}

/** Kinds of months not read yet, for the run stats. */
function hoursLeft(plan: HoursPlan) {
  let months = 0;
  for (let m = plan.month; m >= monthStart(plan.first); m = monthStart(addDays(m, -1))) months++;
  return months * (plan.kinds ?? GA4_HOUR_KINDS).length - plan.step;
}

/**
 * GA4's own hours of every totals day, after the first copy: newest month
 * first (recent days matter most, and the token budget may end the run),
 * every kind of a month, paged and saved after every page. Its stream
 * (ga4_hours) is set when done; a connector copied before hours existed
 * gets them by itself on its next sync.
 */
async function hoursJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan<HoursPlan>(ctx, HOURS_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    if (first) {
      plan = { first, to: today, month: monthStart(today), step: 0, kinds: ctx.hourKinds };
      await savePlan(ctx.db, ctx, HOURS_SCOPE, plan);
      ctx.log(`GA4 hours: from ${first}, ${hoursLeft(plan)} kind months to read`);
    }
  }
  const current = plan;
  if (current) {
    ctx.stats.ga4.hoursLeft = hoursLeft(current);
    try {
      while (current.month >= monthStart(current.first)) {
        const from = latest(current.month, current.first);
        const to = earliest(monthEnd(current.month), current.to);
        const items = hourItems(from, to, ctx.cuts, current.kinds ?? GA4_HOUR_KINDS);
        const item = current.item ?? (items[current.step] as HourItem);
        checkHourKind(item.kind);
        const finished = await runHourItem(hoursCtx(ctx), item, async (tx, next) => {
          if (next) current.item = next;
          else {
            delete current.item;
            current.step++;
            if (current.step >= items.length) {
              current.month = monthStart(addDays(current.month, -1));
              current.step = 0;
            }
          }
          await savePlan(tx, ctx, HOURS_SCOPE, current);
        });
        if (!finished) return false;
      }
    } finally {
      ctx.stats.ga4.hoursLeft = Math.max(0, hoursLeft(current));
    }
  }
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_hours", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, HOURS_SCOPE));
  });
  ctx.log("GA4 hours: done");
  return true;
}
