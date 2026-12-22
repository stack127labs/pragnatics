// The sync engine's own tables: cursors, runs, history copies, checks, saved work and rejected rows.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../auth-schema.ts";
import { oneOf, updatedAt, utc } from "./columns.ts";
import { connectors } from "./projects.ts";

// ---------------------------------------------------------------------------
// Sync engine
// ---------------------------------------------------------------------------

/** The properties stream stores the service's cooldown deadline when rate limited. */
export const SYNC_STREAMS = [
  "data",
  "properties",
  "checks",
  "bing_daily",
  "bing_weekly",
  "github_daily",
  "github_history",
  "gsc_daily",
  "gsc_history",
  "gsc_weekly",
  "ga4_daily",
  "ga4_history",
  "ga4_periods",
  "ga4_hours",
  "ga4_today",
  "ads_daily",
  "ads_history",
  "ads_daily_pages",
] as const;
export type SyncStream = (typeof SYNC_STREAMS)[number];
export const SYNC_RUN_STATUSES = ["running", "success", "partial", "failed"] as const;
export type SyncRunStatus = (typeof SYNC_RUN_STATUSES)[number];
/**
 * `match`: all checked values agree. `mismatch`: differences remain after repair.
 * `source_less` and `source_empty`: the service has fewer pageviews and lacks
 * corresponding activity; Pragnatics keeps its copy.
 */
export const SYNC_CHECK_STATUSES = [
  "match",
  "mismatch",
  "source_less",
  "source_empty",
  "incomplete",
] as const;
export type SyncCheckStatus = (typeof SYNC_CHECK_STATUSES)[number];

/**
 * One cursor per connector and stream: the time up to which that stream's data
 * is confirmed complete. `data` = pageviews and events; `checks` = next UTC day
 * to compare. `properties` uses the cursor as the service's cooldown deadline.
 * Bing: `bing_daily` = when the daily job last finished; `bing_weekly` = the
 * Friday week whose weekly job is done. GitHub: `github_daily` = when the
 * daily job last finished; `github_history` = when the first full copy finished.
 * Search Console: `gsc_daily` = when the daily job last finished;
 * `gsc_history` = when the first copy of 16 months finished; `gsc_weekly` =
 * when the URL inspection of the top pages last finished. GA4: `ga4_daily` =
 * when the daily job last finished; `ga4_history` = when the first copy
 * (from the property's first day) finished; `ga4_periods` = when the copy of
 * GA4's own week and month users per breakdown (`totals_period_visitors`) over the
 * whole history finished. Ad networks (AdSense, Mediavine, Ezoic, Raptive):
 * `ads_daily` = when the daily job last finished; `ads_history` = when the
 * first copy (as far back as the network allows) finished; `ads_daily_pages`
 * = the first day (UTC midnight) of a daily job that is not finished, so the
 * next run goes on with it (null or absent: none); its `updated_at` is when
 * that job started (days whose totals were read since then are not read again).
 */
export const syncState = pgTable(
  "sync_state",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    stream: text("stream", { enum: SYNC_STREAMS }).notNull(),
    cursor: utc("cursor"),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "sync_state_pkey", columns: [t.connectorId, t.stream] }),
    check("sync_state_stream_check", oneOf(t.stream.name, SYNC_STREAMS)),
  ],
);

export interface SyncRunStats {
  windows?: number;
  pageviews?: number;
  events?: number;
  visits?: number;
  visitors?: number;
  properties?: number;
  requests?: number;
  checkedDays?: number;
  mismatchedDays?: number;
  /** Days re-imported because their check did not match. */
  repairedDays?: number;
  /** Rows from the service that could not be read and were set aside (see sync_rejects). */
  rejected?: number;
  /** More work is waiting (for example a history import that hit the time limit). */
  more?: boolean;
  dataCursor?: string | null;
  /** Events still waiting for their properties after this run. */
  pendingProperties?: number;
  propertyEventsProcessed?: number;
  propertyEventsPerSecond?: number;
  propertiesRetryAt?: string;
  /** Milliseconds spent in each part of the run. */
  phaseMs?: Partial<Record<"data" | "checks" | "repairs" | "properties", number>>;
  /** Pageviews imported by the data step (not repairs). */
  importedPageviews?: number;
  /**
   * The data step read everything up to the time it started (regular runs).
   * A connector copied newest first sets it once its whole history is copied.
   */
  dataCaughtUp?: boolean;
  /**
   * A connector copied newest first: every day from this one (YYYY-MM-DD, in
   * the service's days) is copied; older days are still copying.
   */
  completeFrom?: string;
  /** Events waiting for properties when the run started (regular runs). */
  pendingPropertiesAtStart?: number;
  /** Pageviews the service has after the data cursor when the run ended (regular runs). */
  sourcePageviewsLeft?: number;
  /** Seconds until each history stage is ready, saved after the run (see estimateHistory). */
  estimate?: { mainData: number | null; checks: number | null; properties: number | null };
  /** Bing connectors. */
  bing?: {
    /** The daily job ran in this run. */
    daily?: boolean;
    /** Rows written to the Bing tables. */
    rows?: number;
    /** The Friday week the weekly job is working on. */
    week?: string;
    /** Weekly items (pages, terms, pairs, link targets) done in this run, and left after it. */
    weeklyDone?: number;
    weeklyLeft?: number;
    /** The weekly job for `week` finished in this run. */
    weeklyFinished?: boolean;
  };
  /** GitHub connectors. */
  github?: {
    /** The daily job (snapshots, traffic, releases) ran in this run. */
    daily?: boolean;
    /** Rows written to the GitHub tables. */
    rows?: number;
    /** Pages of lists (stars, commits, issues, …) read in this run. */
    pages?: number;
    /** The current pass over the lists: the first full copy, or new items only. */
    pass?: "history" | "new";
    /** The pass finished in this run. */
    passFinished?: boolean;
    /** Lists still waiting in the current pass. */
    listsLeft?: string[];
    /** Calls that returned "not changed" (free with a token). */
    notModified?: number;
    /** Hourly calls left for the token (or this address) after the run. */
    rateRemaining?: number | null;
    /** When the token expires, from GitHub's header. */
    tokenExpiresAt?: string | null;
    /** No key of the repo can read traffic (needs write access). */
    noTrafficAccess?: boolean;
    /** GitHub refused the list of stargazers (organization-owned fine-grained token, or no token). */
    noStarList?: boolean;
    /** UTC day (YYYY-MM-DD) when a full releases + asset check completed. */
    releasesCheckedDay?: string;
    /** Weekly code frequency (/stats/code_frequency) status from this run. */
    codeFrequencyStatus?: "ok" | "computing" | "unavailable";
    /** Things the run skipped, in plain words (for example "discussions: no token"). */
    skipped?: string[];
  };
  /** Search Console connectors. */
  gsc?: {
    /** The daily job ran in this run. */
    daily?: boolean;
    /** Rows written to the Search Console tables. */
    rows?: number;
    /** Days (per search type) read in full in this run. */
    days?: number;
    /** Days of the first copy still waiting after this run (0 when it is done). */
    historyLeft?: number;
    /** The first copy of 16 months finished in this run. */
    historyFinished?: boolean;
    /** Pages inspected in this run, and left in this week's inspection. */
    inspected?: number;
    inspectLeft?: number;
    /** This week's URL inspection finished in this run. */
    weeklyFinished?: boolean;
    /** Answers of a day being read that an earlier run saved, used instead of asking Google again. */
    pagesReused?: number;
  };
  /** Ad network connectors: AdSense, Mediavine, Ezoic, Raptive. */
  ads?: {
    /** The daily job (the last days read again) ran in this run. */
    daily?: boolean;
    /** Days read (totals, and pages where the network has them). */
    days?: number;
    /** Rows written to the ad tables. */
    rows?: number;
    /** Days of the first copy still waiting after this run (0 when it is done). */
    historyLeft?: number;
    /** The first copy finished in this run. */
    historyFinished?: boolean;
    /** Days whose page rows reached the network's row limit. */
    cappedDays?: number;
    /**
     * Days whose page list kept changing while it was read in parts and
     * never passed the end-of-day check: kept, marked incomplete, read again later.
     */
    incompleteDays?: number;
    /** Stored days still to read again for metrics added since they were read (0: done). */
    rereadLeft?: number;
    /** The re-read of stored days for new metrics finished in this run. */
    rereadFinished?: boolean;
  };
  /** Google Analytics 4 connectors. */
  ga4?: {
    /** The daily job ran in this run. */
    daily?: boolean;
    /** Rows written to the GA4 tables. */
    rows?: number;
    /** Report pages read (one runReport call each). */
    pages?: number;
    /** Items (one table and one month) of the first copy still waiting after this run. */
    historyLeft?: number;
    /** The first copy finished in this run. */
    historyFinished?: boolean;
    /** Every table is copied from this day on (the first copy goes newest month first). */
    copiedFrom?: string;
    /** Reports (one breakdown, one week or month part) of GA4's own users per breakdown still waiting after this run. */
    periodsLeft?: number;
    /** GA4's own visitors of preset ranges asked ahead after the daily job, or after the today job those that hold its days (totals_range_visitors). */
    rangesAsked?: number;
    /** Reports asked ahead for page groups' visitors (ga4-group-visitors.ts). */
    groupReportsAsked?: number;
    /** GA4's own users per week and month for every breakdown were copied over the whole history in this run. */
    periodsFinished?: boolean;
    /** Yesterday's and today's hours and day totals were read in this run. */
    today?: boolean;
    /** Kinds of months of GA4's hours of the whole history still waiting after this run. */
    hoursLeft?: number;
    /** GA4's hours of every totals day were read in this run. */
    hoursFinished?: boolean;
    /** The property's time zone or currency changed in this run ("currency USD → EUR"). */
    propertyChanged?: string[];
    /** GA4 tokens this run used, and what GA4 said was left today for the property. */
    tokensUsed?: number;
    tokensLeftToday?: number;
    /** GA4 answered with a server error this many times in this run. */
    serverErrors?: number;
    /** The BigQuery export copy. */
    bigQuery?: {
      /** The link check's status, when it ran in this run. */
      status?: string;
      /** Day tables copied whole in this run. */
      days?: number;
      pageviews?: number;
      events?: number;
      /** Query jobs started, and bytes they read. */
      jobs?: number;
      bytes?: number;
      /** Export rows without a visitor, a visit, a time or a name. */
      skipped?: number;
      /** Day tables skipped in this run: bigger than the connector's limit on bytes billed. */
      tooBig?: number;
      /** Raw rows removed because a day read again no longer has them. */
      removed?: number;
      /** Of `days`: days copied from their intraday table (streaming export, still filling). */
      intraday?: number;
      /** Intraday tables read whole with fewer pageviews than GA4's totals: those days stayed totals. */
      intradayBehind?: number;
      /** The copy failed in this run (GA4's reports went on): why. */
      error?: string;
    };
  };
}

/** One row per sync run, so sync status and failures are always visible. */
export const syncRuns = pgTable(
  "sync_runs",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    trigger: text("trigger").notNull(),
    status: text("status", { enum: SYNC_RUN_STATUSES }).notNull().default("running"),
    startedAt: utc("started_at").notNull().defaultNow(),
    finishedAt: utc("finished_at"),
    stats: jsonb("stats").$type<SyncRunStats>().notNull().default({}),
    error: text("error"),
  },
  (t) => [
    index("sync_runs_connector_started_idx").on(t.connectorId, t.startedAt),
    index("sync_runs_connector_started_desc_idx").on(
      t.connectorId,
      t.startedAt.desc().nullsFirst(),
    ),
    // Finds a connector's last run that brought data in.
    index("sync_runs_connector_finished_ok_idx")
      .on(t.connectorId, t.finishedAt.desc().nullsFirst())
      .where(sql`status in ('success', 'partial')`),
    check("sync_runs_status_check", oneOf(t.status.name, SYNC_RUN_STATUSES)),
  ],
);

/** What a background history copy does: estimate only, copy main data, or everything. */
export const HISTORY_COPY_MODES = ["estimate", "copy", "all"] as const;
export type HistoryCopyMode = (typeof HISTORY_COPY_MODES)[number];
export const HISTORY_COPY_STATUSES = [
  "queued",
  "running",
  "estimated",
  "main-ready",
  "done",
  "stopped",
] as const;
export type HistoryCopyStatus = (typeof HISTORY_COPY_STATUSES)[number];

/**
 * A history copy asked for from the app or the API: the worker runs its turns
 * in the background. One row per connector, the
 * latest request; a new request replaces a finished one.
 */
export const historyCopies = pgTable(
  "history_copies",
  {
    connectorId: uuid("connector_id")
      .primaryKey()
      .references(() => connectors.id, { onDelete: "cascade" }),
    /**
     * New for each request (a finished one is replaced in the same row): the
     * worker changes only the request it runs, never one asked for after it.
     */
    requestId: uuid("request_id").notNull().defaultRandom(),
    mode: text("mode", { enum: HISTORY_COPY_MODES }).notNull(),
    status: text("status", { enum: HISTORY_COPY_STATUSES }).notNull().default("queued"),
    requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
    requestedAt: utc("requested_at").notNull().defaultNow(),
    startedAt: utc("started_at"),
    finishedAt: utc("finished_at"),
    stopRequestedAt: utc("stop_requested_at"),
    /** Sync turns run for this request so far. */
    turns: integer("turns").notNull().default(0),
    /** Pragnatics' own words: why it stopped, or what is left. Never a service's text. */
    message: text("message"),
  },
  (t) => [
    check("history_copies_mode_check", oneOf(t.mode.name, HISTORY_COPY_MODES)),
    check("history_copies_status_check", oneOf(t.status.name, HISTORY_COPY_STATUSES)),
  ],
);

export interface CheckTotals {
  pageviews: number;
  visits: number;
  visitors: number;
  bounces?: number;
  totaltime?: number;
}

/** A Bing connector's check: one week of `bing_daily` against Bing's own answer. Search Console uses the same shape. */
export interface BingCheckTotals {
  clicks: number;
  impressions: number;
}

export interface CheckDifference {
  metric: string;
  value?: string;
  pragnatics: number;
  source: number;
}

/**
 * Daily comparison of Pragnatics' totals with the service's (one UTC day per row).
 * `source` holds the service's totals (stored name).
 */
export const syncChecks = pgTable(
  "sync_checks",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    pragnatics: jsonb("pragnatics").$type<CheckTotals | BingCheckTotals>().notNull(),
    source: jsonb("source").$type<CheckTotals | BingCheckTotals>().notNull(),
    details: jsonb("details").$type<CheckDifference[]>(),
    status: text("status", { enum: SYNC_CHECK_STATUSES }).notNull(),
    differenceCount: bigint("difference_count", { mode: "number" }),
    reason: text("reason"),
    repairCursor: utc("repair_cursor"),
    recoverCampaigns: boolean("recover_campaigns").notNull().default(false),
    comparison: jsonb("comparison").$type<{
      totals?: CheckTotals;
      metric: number;
      scopes: string[][];
      pages: number;
      totalPages?: number;
      interruptions: number;
    }>(),
    /** Automatic re-import attempts started for this day. */
    repairs: integer("repairs").notNull().default(0),
    checkedAt: utc("checked_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "sync_checks_pkey", columns: [t.connectorId, t.day] }),
    check("sync_checks_status_check", oneOf(t.status.name, SYNC_CHECK_STATUSES)),
  ],
);

/** The service's values staged page by page while an exact comparison is in progress. */
export const syncCheckValues = pgTable(
  "sync_check_values",
  {
    connectorId: uuid("connector_id").notNull(),
    day: text("day").notNull(),
    metric: text("metric").notNull(),
    value: text("value").notNull(),
    count: bigint("count", { mode: "number" }).notNull(),
  },
  (t) => [
    // The digest keeps values with long, multibyte text within PostgreSQL's index size limit.
    uniqueIndex("sync_check_values_key").on(t.connectorId, t.day, t.metric, sql`md5(${t.value})`),
    foreignKey({
      columns: [t.connectorId, t.day],
      foreignColumns: [syncChecks.connectorId, syncChecks.day],
    }).onDelete("cascade"),
  ],
);

/** Completed requests and campaign recovery steps for the current window in each import lane. */
export const syncWindowWork = pgTable(
  "sync_window_work",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    key: text("key").notNull(),
    /** `at`: when it was saved, for parts that expire (Search Console answers of a day being read). */
    value: jsonb("value").$type<{ encoded: string; at?: string }>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.connectorId, t.scope, t.key] })],
);

/**
 * The raw rows each read of a recent GA4 BigQuery day table wrote
 * (packages/sync/src/ga4-bigquery.ts). When a day table is read again, the
 * rows the earlier read wrote that the new read no longer has (Google
 * corrected the export) are removed in the transaction that finishes the new
 * read; then only the new read's rows stay here. Kept only for the days that
 * are still read again (the newest day tables); older days' rows are dropped.
 */
export const ga4ExportRows = pgTable(
  "ga4_export_rows",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    /** The day table (the property's day). */
    day: date("day", { mode: "string" }).notNull(),
    /** Which read wrote it: the BigQuery job of that read. */
    read: text("read").notNull(),
    kind: text("kind", { enum: ["pageview", "event"] }).notNull(),
    sourceId: text("source_id").notNull(),
    /** The row's time (viewed_at or occurred_at): with sourceId, the raw row's key. */
    at: utc("at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.connectorId, t.day, t.read, t.kind, t.sourceId] })],
);

export const SYNC_REJECT_KINDS = [
  "pageview",
  "event",
  "properties",
  "bing",
  "github",
  "gsc",
  "ga4",
  "ads",
] as const;
export type SyncRejectKind = (typeof SYNC_REJECT_KINDS)[number];

/**
 * Rows from the service that could not be read (bad or unexpected data). They are set
 * aside here so one bad row never blocks a sync. Re-seen rows update last_seen_at.
 */
export const syncRejects = pgTable(
  "sync_rejects",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: SYNC_REJECT_KINDS }).notNull(),
    sourceId: text("source_id").notNull(),
    reason: text("reason").notNull(),
    raw: jsonb("raw"),
    firstSeenAt: utc("first_seen_at").notNull().defaultNow(),
    lastSeenAt: utc("last_seen_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "sync_rejects_pkey", columns: [t.connectorId, t.kind, t.sourceId] }),
    check("sync_rejects_kind_check", oneOf(t.kind.name, SYNC_REJECT_KINDS)),
  ],
);
