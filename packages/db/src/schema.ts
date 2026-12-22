// Pragnatics' database tables for website analytics.
//
// The large raw tables (`pageviews`, `events`, `event_properties`) are
// partitioned by UTC month. Drizzle cannot express partitioning, so the
// migration that creates them is edited by hand (see migrations/0000_*.sql and
// src/partitions.ts). On a partitioned table, the primary key and every unique
// key must include the partition column.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { oauthClient, users } from "./auth-schema.ts";

export * from "./auth-schema.ts";

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
const utc = (name: string) => timestamp(name, { withTimezone: true });

/** SQL `col in ('a', 'b')` for check constraints. */
const oneOf = (column: string, values: readonly string[]) =>
  sql.raw(`${column} in (${values.map((v) => `'${v}'`).join(", ")})`);

/** What a project is about. Chosen when it is made and never changed. */
export const PROJECT_TYPES = ["website", "github"] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];
export const CONNECTOR_STATUSES = ["active", "paused", "error"] as const;
export const VISIT_DEFINITIONS = ["source", "inactivity_30m"] as const;
export const SALT_PERIODS = ["day", "week", "month", "fixed"] as const;
export const PROPERTY_VALUE_TYPES = ["text", "number", "boolean", "date", "list"] as const;

// ---------------------------------------------------------------------------
// Projects and connectors
// ---------------------------------------------------------------------------

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /**
     * The project's short name in the app's addresses (/p/SLUG/...). Made from
     * the name when the project is made, by the projects_slug trigger (migration
     * 0023), and kept when it is renamed. Left out of an insert, the trigger
     * fills it in.
     */
    slug: text("slug")
      .notNull()
      .unique("projects_slug_unique")
      .$defaultFn(() => sql`default`),
    type: text("type", { enum: PROJECT_TYPES }).notNull().default("website"),
    /** Canonical IANA name (packages/core/src/time-zone.ts); owners and managers can change it. */
    timeZone: text("time_zone").notNull().default("UTC"),
    /** The day weeks start on: 1 Monday (default), 0 Sunday, 6 Saturday (migration 0039). */
    weekStart: smallint("week_start").notNull().default(1),
    /**
     * Months of raw rows (pageviews, events, event properties) the project's
     * website analytics connectors keep; null keeps everything (migration 0039).
     */
    rawKeepMonths: integer("raw_keep_months"),
    /** Breadcrumb levels the site reader turns into page groups (for example {2, 3}). Empty: off. */
    breadcrumbLevels: integer("breadcrumb_levels").array().notNull().default(sql`'{}'::integer[]`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("projects_type_check", oneOf(t.type.name, PROJECT_TYPES)),
    check("projects_week_start_check", sql`${t.weekStart} in (0, 1, 6)`),
    check(
      "projects_raw_keep_months_check",
      sql`${t.rawKeepMonths} is null or ${t.rawKeepMonths} between 3 and 120`,
    ),
  ],
);

/** A re-count of a connector's stored page keys (connectors.page_keys_recount). */
export interface PageKeysRecount {
  /** When the page rules changed: a newer change starts the re-count again. */
  requestedAt: string;
  /** The last step done (`table:month`), so a stopped re-count continues. */
  done?: string;
  /**
   * Within the step after `done`: the last source done (a month is done in
   * batches of distinct sources, in order), so a big month continues too.
   */
  cursor?: { step: string; after: string[] };
  /** Also fill empty hostnames from the service first (once, for connectors made before setup did). */
  fillHostnames?: boolean;
  /**
   * The service could not be asked for the hostnames: tried this many times,
   * and tried again from this time (later each time). The re-count itself
   * goes on meanwhile.
   */
  hostnameTries?: number;
  hostnamesRetryAt?: string;
  /** Every stored key is re-counted; only the hostnames are still to be asked. */
  counted?: boolean;
  /** The last problem, shown until the re-count finishes. */
  error?: string;
  /** A batch ran out of time: the next run starts with batches this big. */
  batchSize?: number;
}

/**
 * One exact place whose data Pragnatics copies: one Umami website, one Bing site,
 * one GitHub repo. Projects use it through project_connectors, so a connector is
 * copied once however many projects use it.
 */
export const connectors = pgTable(
  "connectors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type").notNull(),
    /** What makes the connector unique for its type (see packages/db/src/connectors.ts). */
    sourceKey: text("source_key").notNull(),
    name: text("name").notNull(),
    status: text("status", { enum: CONNECTOR_STATUSES }).notNull().default("active"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    // Page rules: how the connector's URLs become page keys when rows are saved.
    hostnames: text("hostnames").array().notNull().default(sql`'{}'::text[]`),
    lowercasePaths: boolean("lowercase_paths").notNull().default(true),
    queryAllowlist: text("query_allowlist").array().notNull().default(sql`'{}'::text[]`),
    /** Page rule: /page and /page/ (and /index.html) are one page. */
    mergeSlashes: boolean("merge_slashes").notNull().default(true),
    /**
     * Page rule: every hostname in `hostnames` is one site (keys are paths
     * only). Off: pages on a hostname after the first keep it in their key
     * (`docs.example.com/help`). `www.` is always the same site.
     */
    mergeHostnames: boolean("merge_hostnames").notNull().default(false),
    /**
     * A re-count of the stored page keys with the current page rules, waiting
     * or under way (packages/sync/src/page-rules.ts). Null: none.
     */
    pageKeysRecount: jsonb("page_keys_recount").$type<PageKeysRecount>(),
    visitDefinition: text("visit_definition", { enum: VISIT_DEFINITIONS }),
    saltPeriod: text("salt_period", { enum: SALT_PERIODS }),
    /**
     * Website analytics: the first of the connector's days (in its time zone)
     * still kept as raw rows. Raw retention saved the days before it as
     * totals (totals_days, totals_breakdowns, totals_period_visitors) and
     * removed their raw rows; no import brings rows before it back
     * (packages/sync/src/retention.ts). Null: nothing removed.
     */
    rawKeptFrom: date("raw_kept_from", { mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("connectors_source_unique").on(t.type, t.sourceKey),
    check("connectors_status_check", oneOf(t.status.name, CONNECTOR_STATUSES)),
    check(
      "connectors_visit_definition_check",
      sql`${sql.raw(t.visitDefinition.name)} is null or ${oneOf(t.visitDefinition.name, VISIT_DEFINITIONS)}`,
    ),
    check(
      "connectors_salt_period_check",
      sql`${sql.raw(t.saltPeriod.name)} is null or ${oneOf(t.saltPeriod.name, SALT_PERIODS)}`,
    ),
  ],
);

/**
 * Which projects use which connectors. A website project has exactly one
 * primary analytics connector while it has any: the default connector of its
 * website analytics answers.
 */
export const projectConnectors = pgTable(
  "project_connectors",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    isPrimary: boolean("is_primary").notNull().default(false),
    /**
     * GitHub: this project's own token can read the repo's traffic (views,
     * clones, referrers, pages), which needs write access. Checked when the
     * repo is linked and in each daily sync. Traffic answers show only repos
     * whose link has it, so another project's token never opens traffic to
     * this project. Unused for other connector types.
     */
    trafficAccess: boolean("traffic_access").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "project_connectors_pkey", columns: [t.projectId, t.connectorId] }),
    index("project_connectors_connector_idx").on(t.connectorId),
    uniqueIndex("project_connectors_one_primary").on(t.projectId).where(sql`is_primary`),
  ],
);

/**
 * Keys for a connector, one per project that added it. Removing the
 * project's link removes its key. The sync uses the newest key that last
 * worked and tries the next one when a key is refused.
 */
export const connectorCredentials = pgTable(
  "connector_credentials",
  {
    connectorId: uuid("connector_id").notNull(),
    projectId: uuid("project_id").notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    lastOkAt: utc("last_ok_at"),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "connector_credentials_pkey", columns: [t.connectorId, t.projectId] }),
    foreignKey({
      name: "connector_credentials_link_fk",
      columns: [t.projectId, t.connectorId],
      foreignColumns: [projectConnectors.projectId, projectConnectors.connectorId],
    }).onDelete("cascade"),
  ],
);

// ---------------------------------------------------------------------------
// Raw layer
// ---------------------------------------------------------------------------

/** Shared column: which connector a row came from. */
const connectorColumns = () => ({
  connectorId: uuid("connector_id")
    .notNull()
    .references(() => connectors.id, { onDelete: "cascade" }),
});

export const visitors = pgTable(
  "visitors",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    ...connectorColumns(),
    sourceVisitorId: text("source_visitor_id").notNull(),
    firstSeenAt: utc("first_seen_at").notNull(),
    lastSeenAt: utc("last_seen_at").notNull(),

    // Technology and location of this visitor as the service gives it (an Umami session).
    legacyAttributesPending: boolean("legacy_attributes_pending").notNull().default(false),
    device: text("device"),
    browser: text("browser"),
    os: text("os"),
    screen: text("screen"),
    language: text("language"),
    country: text("country"),
    region: text("region"),
    city: text("city"),
    /** True when the hit came from a known bot or crawler (Pragnatics' tag). */
    isBot: boolean("is_bot").notNull().default(false),
  },
  (t) => [
    unique("visitors_source_unique").on(t.connectorId, t.sourceVisitorId),
    index("visitors_connector_id_idx").on(t.connectorId, t.id),
  ],
);

export const visits = pgTable(
  "visits",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    ...connectorColumns(),
    visitorId: bigint("visitor_id", { mode: "number" })
      .notNull()
      .references(() => visitors.id, { onDelete: "cascade" }),
    sourceVisitId: text("source_visit_id").notNull(),
    startedAt: utc("started_at").notNull(),
    endedAt: utc("ended_at").notNull(),

    // Traffic source, taken from the visit's first pageview.
    referrerDomain: text("referrer_domain"),
    referrerPath: text("referrer_path"),
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    utmContent: text("utm_content"),
    utmTerm: text("utm_term"),
    /** Which kind of ad click (for example `gclid`). Never the click ID itself. */
    clickIdType: text("click_id_type"),
    campaignQueryAtSourceLimit: boolean("campaign_query_at_source_limit").notNull().default(false),

    // Summary: recalculated after every sync that touches the visit.
    entryPageKey: text("entry_page_key"),
    exitPageKey: text("exit_page_key"),
    pageviewCount: integer("pageview_count").notNull().default(0),
    eventCount: integer("event_count").notNull().default(0),
    durationSeconds: integer("duration_seconds").notNull().default(0),
    /**
     * Engaged visit (Pragnatics' rule): 10
     * seconds or more, 2 pageviews or more, or a key event. A bounce is a
     * visit that is not engaged.
     */
    engaged: boolean("engaged").notNull().default(false),
    /** True when the visit came from a known bot or crawler (Pragnatics' tag). */
    isBot: boolean("is_bot").notNull().default(false),
    channel: text("channel"),
    summaryUpdatedAt: utc("summary_updated_at"),
  },
  (t) => [
    unique("visits_source_unique").on(t.connectorId, t.sourceVisitId),
    index("visits_connector_started_idx").on(t.connectorId, t.startedAt),
    index("visits_visitor_idx").on(t.visitorId),
    index("visits_connector_id_idx").on(t.connectorId, t.id),
    index("visits_visitor_ended_idx").on(t.visitorId, t.endedAt.desc().nullsFirst()),
  ],
);

export interface SourceCampaign {
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
  recoveryDeferred?: string;
  /**
   * Kinds of ad click ID the service reported apart from the page URL (GA4's
   * collected_traffic_source: `gclid`, `dclid`). Never the IDs themselves.
   */
  clickIds?: string[];
}

/**
 * One row per page opened. Partitioned by month on `viewed_at`, so the
 * primary key and unique key must include `viewed_at`.
 */
export const pageviews = pgTable(
  "pageviews",
  {
    id: bigint("id", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    viewedAt: utc("viewed_at").notNull(),
    ...connectorColumns(),
    visitId: bigint("visit_id", { mode: "number" })
      .notNull()
      .references(() => visits.id, { onDelete: "cascade" }),
    visitorId: bigint("visitor_id", { mode: "number" })
      .notNull()
      .references(() => visitors.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["pageview", "link", "pixel"] })
      .notNull()
      .default("pageview"),
    sourceCampaign: jsonb("source_campaign").$type<SourceCampaign>(),
    sourcePageviewId: text("source_pageview_id").notNull(),
    hostname: text("hostname"),
    urlPath: text("url_path").notNull(),
    urlQuery: text("url_query"),
    pageKey: text("page_key").notNull(),
    pageTitle: text("page_title"),
    referrerDomain: text("referrer_domain"),
    referrerPath: text("referrer_path"),
    /** True when the pageview came from a known bot or crawler (Pragnatics' tag). */
    isBot: boolean("is_bot").notNull().default(false),
  },
  (t) => [
    primaryKey({ name: "pageviews_pkey", columns: [t.id, t.viewedAt] }),
    // Time first: rows arrive in time order, so the index grows at its end.
    // With the service's ID first, inserts landed all over an index larger than
    // memory and a month's copy got about 7 times slower by its last days.
    unique("pageviews_source_unique").on(t.connectorId, t.viewedAt, t.sourcePageviewId),
    index("pageviews_connector_time_idx").on(t.connectorId, t.viewedAt),
    index("pageviews_visit_idx").on(t.visitId),
    // Newest first, people only: what the dashboard reads by default.
    index("pageviews_connector_time_human_idx")
      .on(t.connectorId, t.viewedAt.desc().nullsFirst())
      .where(sql`not is_bot`),
  ],
);

/**
 * One row per custom action. Pageviews are never events. Partitioned by month
 * on `occurred_at`: some sites send several events per pageview.
 */
export const events = pgTable(
  "events",
  {
    id: bigint("id", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    occurredAt: utc("occurred_at").notNull(),
    ...connectorColumns(),
    visitId: bigint("visit_id", { mode: "number" })
      .notNull()
      .references(() => visits.id, { onDelete: "cascade" }),
    visitorId: bigint("visitor_id", { mode: "number" })
      .notNull()
      .references(() => visitors.id, { onDelete: "cascade" }),
    sourceEventId: text("source_event_id").notNull(),
    name: text("name").notNull(),
    /** Minimal record for bounce calculations when custom event import is disabled. */
    engagementOnly: boolean("engagement_only").notNull().default(false),
    hostname: text("hostname"),
    urlPath: text("url_path"),
    /** The query string, as for pageviews: allowlisted parameters go into the page key. */
    urlQuery: text("url_query"),
    pageKey: text("page_key"),
    /** A key event (a conversion). Null when the service has no key events. */
    isKeyEvent: boolean("is_key_event"),
    /** Revenue of the event, in `currency`. Null when the service has none. */
    revenue: doublePrecision("revenue"),
    /**
     * The currency of `revenue` (ISO 4217, for example `USD`). Null when the
     * event has no revenue or the service does not say (then the service's currency).
     */
    currency: text("currency"),
    /** The service says this event has properties (fetched by a separate, slower step). */
    hasProperties: boolean("has_properties").notNull().default(false),
    /**
     * Visible time on the event's page, in ms: Pragnatics' tag's engagement
     * pings (engagement-only rows). Null for every other event. Visit time
     * counts it (visit-summary.ts, the stats layer, retention).
     */
    engagementMs: integer("engagement_ms"),
    /** True when the event came from a known bot or crawler (Pragnatics' tag). */
    isBot: boolean("is_bot").notNull().default(false),
    /**
     * When this event's properties were fetched (or set aside). Null with
     * has_properties = true means still waiting. Re-importing a day clears it.
     */
    propertiesFetchedAt: utc("properties_fetched_at"),
  },
  (t) => [
    primaryKey({ name: "events_pkey", columns: [t.id, t.occurredAt] }),
    // Time first, like pageviews_source_unique.
    unique("events_source_unique").on(t.connectorId, t.occurredAt, t.sourceEventId),
    index("events_connector_name_idx").on(t.connectorId, t.name, t.occurredAt),
    index("events_connector_time_idx").on(t.connectorId, t.occurredAt),
    index("events_visit_idx").on(t.visitId),
    // DB upper bound is 24 h; the tag server caps each ping at 30 min (TAG_LIMITS.engagedMs).
    check(
      "events_engagement_ms_check",
      sql`${t.engagementMs} is null or (${t.engagementMs} > 0 and ${t.engagementMs} <= 86400000)`,
    ),
    // Finds events still waiting for their properties.
    index("events_pending_properties_idx")
      .on(t.connectorId, t.occurredAt, t.id)
      .where(sql`has_properties and properties_fetched_at is null`),
    // Newest first, people only, like pageviews_connector_time_human_idx.
    index("events_connector_time_human_idx")
      .on(t.connectorId, t.occurredAt.desc().nullsFirst())
      .where(sql`not is_bot`),
  ],
);

/**
 * One row per event detail. Partitioned by month on `occurred_at`, which is a
 * copy of its event's time, so a property always sits in its event's month.
 */
export const eventProperties = pgTable(
  "event_properties",
  {
    id: bigint("id", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
    eventId: bigint("event_id", { mode: "number" }).notNull(),
    occurredAt: utc("occurred_at").notNull(),
    key: text("key").notNull(),
    valueType: text("value_type", { enum: PROPERTY_VALUE_TYPES }).notNull(),
    textValue: text("text_value"),
    numberValue: numeric("number_value"),
    booleanValue: boolean("boolean_value"),
    dateValue: utc("date_value"),
  },
  (t) => [
    primaryKey({ name: "event_properties_pkey", columns: [t.id, t.occurredAt] }),
    unique("event_properties_event_key_unique").on(t.eventId, t.occurredAt, t.key),
    foreignKey({
      name: "event_properties_event_fk",
      columns: [t.eventId, t.occurredAt],
      foreignColumns: [events.id, events.occurredAt],
    }).onDelete("cascade"),
    check("event_properties_value_type_check", oneOf(t.valueType.name, PROPERTY_VALUE_TYPES)),
    // Exactly the value column matching value_type is filled ("list" is JSON text).
    check(
      "event_properties_value_check",
      sql.raw(`(
        (value_type in ('text', 'list') and text_value is not null and number_value is null and boolean_value is null and date_value is null)
        or (value_type = 'number' and number_value is not null and text_value is null and boolean_value is null and date_value is null)
        or (value_type = 'boolean' and boolean_value is not null and text_value is null and number_value is null and date_value is null)
        or (value_type = 'date' and date_value is not null and text_value is null and number_value is null and boolean_value is null)
      )`),
    ),
  ],
);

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

// ---------------------------------------------------------------------------
// Page groups
// ---------------------------------------------------------------------------

/**
 * Rules that match pages when counting (path rules), that the site reader
 * fills (sitemap), or that remove pages from the group (exclude_*, which win
 * over everything; exclude_exact is one page key). Matching: page-groups.ts.
 */
export const PAGE_GROUP_RULE_KINDS = [
  "starts_with",
  "ends_with",
  "contains",
  "sitemap",
  "exclude_starts_with",
  "exclude_ends_with",
  "exclude_contains",
  "exclude_exact",
] as const;
/** How a page got into a group. */
export const PAGE_GROUP_SOURCES = [
  "manual",
  "import",
  "sitemap",
  "breadcrumb",
  "redirect",
] as const;

/** A named set of pages, like "Blog". One page can be in several groups. */
export const pageGroups = pgTable(
  "page_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Made by the site reader from breadcrumbs at this level (for example 2 for "Home > Docs"). */
    breadcrumbLevel: integer("breadcrumb_level"),
    createdAt: createdAt(),
  },
  (t) => [unique("page_groups_project_name_unique").on(t.projectId, t.name)],
);

export const pageGroupRules = pgTable(
  "page_group_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => pageGroups.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: PAGE_GROUP_RULE_KINDS }).notNull(),
    value: text("value").notNull(),
    /**
     * `exclude_exact` only: the rule's page, its page key as written. One
     * rule is one row per spelling of that key (value), all with this page;
     * the rule is shown, previewed and removed by it. Null for other kinds.
     */
    page: text("page"),
    /**
     * `sitemap` only: how often the site reader re-reads this sitemap file, in
     * hours (1 to 720, i.e. 1 hour to 30 days). Null means the default (24 hours).
     * Always null for other rule kinds.
     */
    refreshHours: integer("refresh_hours"),
    createdAt: createdAt(),
  },
  (t) => [
    // Two exclude_exact rules may share a spelling: each keeps its own rows.
    // Hashed, as a page and its spelling can be up to 2,000 characters each:
    // too long for a btree key. A null page (other kinds) counts as one value.
    uniqueIndex("page_group_rules_unique").on(
      t.groupId,
      t.kind,
      sql`md5(coalesce(${t.page}, ''))`,
      sql`md5(${t.value})`,
    ),
    check("page_group_rules_kind_check", oneOf(t.kind.name, PAGE_GROUP_RULE_KINDS)),
    check(
      "page_group_rules_refresh_hours_check",
      sql`${t.refreshHours} is null or (${t.kind} = 'sitemap' and ${t.refreshHours} >= 1 and ${t.refreshHours} <= 720)`,
    ),
  ],
);

/**
 * Pages listed in a group, and how each joined (`source`). A `sitemap` page
 * leaves the group once a full read of the group's sitemap files no longer
 * lists it (and a `redirect` page whose new page left with it); pages added
 * by hand, an import or a breadcrumb stay.
 */
export const pageGroupPages = pgTable(
  "page_group_pages",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => pageGroups.id, { onDelete: "cascade" }),
    pageKey: text("page_key").notNull(),
    source: text("source", { enum: PAGE_GROUP_SOURCES }).notNull(),
    addedAt: utc("added_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "page_group_pages_pkey", columns: [t.groupId, t.pageKey, t.source] }),
    check("page_group_pages_source_check", oneOf(t.source.name, PAGE_GROUP_SOURCES)),
  ],
);

/** What the site reader learned about each page. */
export const sitePages = pgTable(
  "site_pages",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    pageKey: text("page_key").notNull(),
    url: text("url").notNull(),
    /** The sitemap files that list this page. Empty: not in any sitemap (an old URL with traffic). */
    sitemaps: text("sitemaps").array().notNull().default(sql`'{}'::text[]`),
    /** The sitemap read that last listed this page (site_reader_state.sitemap_progress.started). */
    sitemapSeenAt: utc("sitemap_seen_at"),
    /** Last-changed date from the sitemap. */
    lastmod: utc("lastmod"),
    inSitemap: boolean("in_sitemap").notNull().default(false),
    /** When the page itself was last read, and its HTTP status. */
    readAt: utc("read_at"),
    status: integer("status"),
    /** Breadcrumb names by level: [Home, Docs, Setup]. */
    breadcrumbs: text("breadcrumbs").array(),
    /** The page key an old URL redirects to. */
    redirectTo: text("redirect_to"),
    /**
     * Reads in a row that failed (no answer, a server error, 429). The page is
     * tried again a day, 3 days, then a week after the last try; 0 once read.
     */
    readFailures: integer("read_failures").notNull().default(0),
    /**
     * When the page's links to the site's own pages (site_links) were last
     * saved: a read that answered. Null: read before links were kept, or
     * never read; such a page is read again (the first full pass).
     */
    linksReadAt: utc("links_read_at"),
    /**
     * Links to the site's own pages its last read found but didn't save: an
     * address too long to keep, or past the most kept for one page. 0: every
     * link saved. Above 0, internal links are not complete (cards/links).
     */
    linksLeftOut: integer("links_left_out").notNull().default(0),
  },
  (t) => [
    primaryKey({ name: "site_pages_pkey", columns: [t.projectId, t.pageKey] }),
    index("site_pages_redirect_idx").on(t.projectId, t.redirectTo),
    index("site_pages_sitemap_idx").on(t.projectId, t.pageKey).where(sql`in_sitemap`),
    index("site_pages_due_read_idx").on(t.projectId, t.inSitemap, t.readAt),
    index("site_pages_sitemaps_gin_idx").using("gin", t.sitemaps),
  ],
);

/**
 * Links between a project's own pages, as the site reader found them on each
 * page it read: one row per linking page and linked
 * page, both page keys built with the project's page rules. A page's rows are
 * replaced each time it is read; a page that now answers with a redirect or
 * an error has none. Links to other sites are not kept.
 */
export const siteLinks = pgTable(
  "site_links",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The page the link is on. */
    fromKey: text("from_key").notNull(),
    /** The page it links to. */
    toKey: text("to_key").notNull(),
  },
  (t) => [
    primaryKey({ name: "site_links_pkey", columns: [t.projectId, t.fromKey, t.toKey] }),
    index("site_links_to_idx").on(t.projectId, t.toKey),
  ],
);

/** One row per project: when sitemaps were last read, a run's claim, and the last problem. */
export const siteReaderState = pgTable("site_reader_state", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  sitemapsReadAt: utc("sitemaps_read_at"),
  /** A sitemap read still in progress, carried over between runs. Null: none. */
  sitemapProgress: jsonb("sitemap_progress").$type<{
    /**
     * How the progress is written (SITEMAP_PROGRESS_VERSION in the site
     * reader). Progress without it, or another version, is from an older
     * reader that didn't keep what was left unread, so the read starts over.
     */
    version?: number;
    started: string;
    /**
     * The page rules the read started with (pageRulesKey). Progress made
     * with other rules is dropped: the read starts over with the new ones.
     */
    rules?: string;
    /**
     * `parents`: the index files that led to this file. `guess`: not listed
     * anywhere (`/sitemap.xml` of a hostname whose robots.txt names no
     * sitemap, or a bare-name rule's file at the site's root when the
     * reader read that name elsewhere before: `rule`), so a 404, a page that
     * isn't a sitemap or an empty one means there is none, not a failed
     * read. `offset`:
     * entries of this file handled already (it stopped part way, out of time
     * or with a full queue), so it is read on from there.
     */
    queue: {
      url: string;
      depth: number;
      parents?: string[];
      guess?: boolean | "rule";
      offset?: number;
    }[];
    seen: string[];
    failed: boolean;
    /** Files to read after the queue: sitemap rules' files robots.txt doesn't lead to. */
    later?: string[];
    /** Sitemap rule URLs deferred this daily read because their refresh_hours > 24 hasn't elapsed. */
    deferred?: string[];
    /**
     * Something was left unread on purpose (a limit, a file too deep, a file
     * on another site), so this read doesn't take pages off the list.
     */
    incomplete?: boolean;
    /** How each file read so far went, so an index read in an earlier run is finished once its files are. */
    files?: Record<
      string,
      {
        status: "ok" | "partial" | "failed";
        pages: number;
        error: string | null;
        /**
         * The file answered 404 or 410, or listed no pages after listing
         * some: full daily reads in a row that found it so, this one included.
         */
        gone?: number;
        /** A bare-name rule's guess at the root that failed: holds back only its own groups. */
        guess?: boolean;
      }
    >;
    /** Sitemap files read since `dayStarted`, for the daily limit. */
    dayStarted?: string;
    dayFiles?: number;
    /**
     * The daily limit of sitemap files is reached: the read goes on from the
     * queue after this time (a big site's sitemaps are read over several days).
     */
    pausedUntil?: string;
    /**
     * Places elsewhere (scheme, hostname and port) the site's robots.txt
     * files or search connectors point to for sitemap files, so files queued
     * from there are still read when the read goes on.
     */
    sources?: string[];
  }>(),
  /** A run holds the project until this time, so two runs never read at once. Expires by itself. */
  claimedUntil: utc("claimed_until"),
  lastError: text("last_error"),
  /** Seconds between requests the site asks for (robots.txt Crawl-delay, the longest of its hostnames). Null: none. */
  crawlDelay: doublePrecision("crawl_delay"),
  /** When the reader last sent a request, so the site's wait holds across runs. */
  lastRequestAt: utc("last_request_at"),
  /** Each hostname's robots.txt as last read (kept a day), by hostname. */
  robots:
    jsonb("robots").$type<
      Record<
        string,
        {
          /** `http:` when the hostname answers only over plain http. */
          scheme: "https:" | "http:";
          rules: { allow: boolean; pattern: string; length: number }[];
          sitemaps: string[];
          crawlDelay: number | null;
          readAt: string;
        }
      >
    >(),
  updatedAt: updatedAt(),
});

/** How a sitemap file's last read went: `partial` when part of it (or of the files below it) wasn't read. */
export const SITEMAP_FILE_STATUSES = ["ok", "partial", "failed"] as const;

/**
 * Each sitemap file the site reader tried to read, by the daily read or a
 * read on demand. A file is fresh when it
 * was read in full in the last day (last_ok_at), whatever other files list
 * the same pages.
 */
export const siteSitemapFiles = pgTable(
  "site_sitemap_files",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The file's address, one spelling (no fragment, host in lower case). */
    url: text("url").notNull(),
    /** How the last read went. For an index: `ok` only when every file below it was read too. */
    status: text("status", { enum: SITEMAP_FILE_STATUSES }).notNull(),
    /** Pages its last read recorded (for an index, from the files below it: a page two of them list counts twice). */
    pages: integer("pages").notNull().default(0),
    /** Why the last read failed or was partial. */
    error: text("error"),
    lastAttemptAt: utc("last_attempt_at").notNull(),
    /** The last read in full. */
    lastOkAt: utc("last_ok_at"),
    /**
     * Full daily reads in a row (each read to the end) in which the file
     * answered 404 or 410, or listed no pages after listing some. At 3 it
     * counts as gone: its pages leave their sitemap groups. Any other answer
     * in a daily read (read fine, a 5xx, no answer), or a read on demand
     * that works, sets it back to 0. It goes up at most once in 20 hours.
     */
    goneReads: integer("gone_reads").notNull().default(0),
    /** When gone_reads last went up (null at 0). */
    goneAt: utc("gone_at"),
  },
  (t) => [
    primaryKey({ name: "site_sitemap_files_pkey", columns: [t.projectId, t.url] }),
    check("site_sitemap_files_status_check", oneOf(t.status.name, SITEMAP_FILE_STATUSES)),
  ],
);

/**
 * Parts of the counting copy (packages/analytics) that need rewriting because
 * their rows changed in Postgres: a UTC day of pageviews, events or event
 * properties, or a block of visit or visitor IDs. Written in the same
 * transaction as the change; removed once the part is rewritten.
 */
export const analyticsDirty = pgTable(
  "analytics_dirty",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    /** pageviews, events, event_properties, visits or visitors. */
    kind: text("kind").notNull(),
    /** `YYYY-MM-DD` for days, the block number for visits and visitors, `*` for all. */
    part: text("part").notNull(),
    markedAt: utc("marked_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "analytics_dirty_pkey", columns: [t.connectorId, t.kind, t.part] })],
);

/**
 * Raw data retention's change counter (migration 0040): one row per
 * (connector, month) being saved as totals, with the window of raw rows its
 * totals read. Triggers on pageviews, events, visits and visitors add one to
 * `changes` for every statement that changes a value retention saves in the
 * window, in the same transaction. `seen`: `changes` when the month's
 * current try started; the month's raw rows go only while both are equal.
 */
export const rawChanges = pgTable(
  "raw_changes",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    month: date("month", { mode: "string" }).notNull(),
    timeZone: text("time_zone").notNull(),
    fromAt: utc("from_at").notNull(),
    toAt: utc("to_at").notNull(),
    changes: bigint("changes", { mode: "number" }).notNull().default(0),
    seen: bigint("seen", { mode: "number" }).notNull().default(0),
    tries: integer("tries").notNull().default(0),
  },
  (t) => [primaryKey({ name: "raw_changes_pkey", columns: [t.connectorId, t.month] })],
);

// ---------------------------------------------------------------------------
// Bing Webmaster Tools. Kept apart from Umami's tables:
// Bing's grain (weekly, top 100 per week) differs. `week` is the Friday date
// Bing gives. `page` is the URL as Bing gives it and `page_key` is Pragnatics' key
// for it, to match Pragnatics' own pages. Snapshot tables (`day` = the UTC day
// seen) get a new row only when something changed; `gone` marks the day Bing
// stopped listing an item.
// ---------------------------------------------------------------------------

const day = (name: string) => date(name, { mode: "string" });

/** Site clicks and impressions per UTC day (GetRankAndTrafficStats). */
export const bingDaily = pgTable(
  "bing_daily",
  {
    ...connectorColumns(),
    day: day("day").notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
  },
  (t) => [primaryKey({ name: "bing_daily_pkey", columns: [t.connectorId, t.day] })],
);

/** Search terms per week: Bing's top 100 only (GetQueryStats). */
export const bingTerms = pgTable(
  "bing_terms",
  {
    ...connectorColumns(),
    week: day("week").notNull(),
    term: text("term").notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
    /** Bing's average impression position. Its click position is always -1 and is not kept. */
    position: real("position"),
  },
  (t) => [primaryKey({ name: "bing_terms_pkey", columns: [t.connectorId, t.week, t.term] })],
);

/** Pages per week: Bing's top 100 only (GetPageStats). */
export const bingPages = pgTable(
  "bing_pages",
  {
    ...connectorColumns(),
    week: day("week").notNull(),
    page: text("page").notNull(),
    pageKey: text("page_key").notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
    position: real("position"),
  },
  (t) => [
    primaryKey({ name: "bing_pages_pkey", columns: [t.connectorId, t.week, t.page] }),
    index("bing_pages_page_key_idx").on(t.connectorId, t.pageKey),
    index("bing_pages_page_key_week_idx").on(t.connectorId, t.pageKey, t.week),
  ],
);

/** Daily numbers for one search term; days without data are left out (GetQueryTrafficStats). */
export const bingTermDaily = pgTable(
  "bing_term_daily",
  {
    ...connectorColumns(),
    term: text("term").notNull(),
    day: day("day").notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
  },
  (t) => [primaryKey({ name: "bing_term_daily_pkey", columns: [t.connectorId, t.term, t.day] })],
);

/** Search terms for one page per week (GetPageQueryStats). */
export const bingPageTerms = pgTable(
  "bing_page_terms",
  {
    ...connectorColumns(),
    page: text("page").notNull(),
    week: day("week").notNull(),
    term: text("term").notNull(),
    pageKey: text("page_key").notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
    position: real("position"),
  },
  (t) => [
    primaryKey({
      name: "bing_page_terms_pkey",
      columns: [t.connectorId, t.page, t.week, t.term],
    }),
    index("bing_page_terms_page_key_idx").on(t.connectorId, t.pageKey, t.week),
    index("bing_page_terms_term_idx").on(t.connectorId, t.term, t.week),
  ],
);

/** Clicks and impressions per result position for one term on one page (GetQueryPageDetailStats). */
export const bingPositions = pgTable(
  "bing_positions",
  {
    ...connectorColumns(),
    page: text("page").notNull(),
    term: text("term").notNull(),
    week: day("week").notNull(),
    position: integer("position").notNull(),
    pageKey: text("page_key").notNull(),
    clicks: integer("clicks").notNull(),
    impressions: integer("impressions").notNull(),
  },
  (t) => [
    primaryKey({
      name: "bing_positions_pkey",
      columns: [t.connectorId, t.page, t.term, t.week, t.position],
    }),
    index("bing_positions_page_key_idx").on(t.connectorId, t.pageKey, t.term, t.week),
  ],
);

/** What Bing knows about one page, a new row only when it changed (GetUrlInfo). */
export const bingUrlInfo = pgTable(
  "bing_url_info",
  {
    ...connectorColumns(),
    page: text("page").notNull(),
    day: day("day").notNull(),
    pageKey: text("page_key").notNull(),
    discoveredAt: utc("discovered_at"),
    lastCrawledAt: utc("last_crawled_at"),
    httpStatus: integer("http_status"),
    documentSize: bigint("document_size", { mode: "number" }),
    linksIn: integer("links_in"),
  },
  (t) => [
    primaryKey({ name: "bing_url_info_pkey", columns: [t.connectorId, t.page, t.day] }),
    index("bing_url_info_page_key_idx").on(t.connectorId, t.pageKey),
    index("bing_url_info_latest_idx").on(t.connectorId, t.page, t.day.desc().nullsFirst()),
  ],
);

/** Sitemaps and feeds, a new row only when one changed (GetFeeds). */
export const bingSitemaps = pgTable(
  "bing_sitemaps",
  {
    ...connectorColumns(),
    url: text("url").notNull(),
    day: day("day").notNull(),
    type: text("type"),
    status: text("status"),
    urlCount: integer("url_count"),
    submittedAt: utc("submitted_at"),
    lastCrawledAt: utc("last_crawled_at"),
    size: bigint("size", { mode: "number" }),
    compressed: boolean("compressed"),
    gone: boolean("gone").notNull().default(false),
  },
  (t) => [
    primaryKey({ name: "bing_sitemaps_pkey", columns: [t.connectorId, t.url, t.day] }),
    index("bing_sitemaps_day_idx").on(t.connectorId, t.day),
  ],
);

export const BING_ISSUE_KINDS = [
  "crawl_issue",
  "blocked_url",
  "deep_link_block",
  "query_parameter",
  "connected_page",
  "crawl_settings",
] as const;
export type BingIssueKind = (typeof BING_ISSUE_KINDS)[number];

/** Crawl problems and site settings as Bing gives them, a new row only when one changed. */
export const bingSiteIssues = pgTable(
  "bing_site_issues",
  {
    ...connectorColumns(),
    kind: text("kind", { enum: BING_ISSUE_KINDS }).notNull(),
    item: text("item").notNull(),
    day: day("day").notNull(),
    /** The row as Bing gives it. Null when gone. */
    data: jsonb("data"),
    gone: boolean("gone").notNull().default(false),
  },
  (t) => [
    primaryKey({
      name: "bing_site_issues_pkey",
      columns: [t.connectorId, t.kind, t.item, t.day],
    }),
    index("bing_site_issues_day_idx").on(t.connectorId, t.day),
    check("bing_site_issues_kind_check", oneOf(t.kind.name, BING_ISSUE_KINDS)),
  ],
);

/** Links from other sites to a page, a new row only when one appeared or went (GetUrlLinks). */
export const bingBacklinks = pgTable(
  "bing_backlinks",
  {
    ...connectorColumns(),
    page: text("page").notNull(),
    sourceUrl: text("source_url").notNull(),
    day: day("day").notNull(),
    pageKey: text("page_key").notNull(),
    anchorText: text("anchor_text"),
    gone: boolean("gone").notNull().default(false),
  },
  (t) => [
    primaryKey({
      name: "bing_backlinks_pkey",
      columns: [t.connectorId, t.page, t.sourceUrl, t.day],
    }),
    index("bing_backlinks_page_key_idx").on(t.connectorId, t.pageKey),
  ],
);

/** Crawl numbers per UTC day. Bing keeps 6 months; Pragnatics keeps every day it saw (GetCrawlStats). */
export const bingCrawlDaily = pgTable(
  "bing_crawl_daily",
  {
    ...connectorColumns(),
    day: day("day").notNull(),
    crawled: integer("crawled").notNull(),
    inIndex: integer("in_index").notNull(),
    linksIn: integer("links_in").notNull(),
    crawlErrors: integer("crawl_errors").notNull(),
    code2xx: integer("code_2xx").notNull(),
    code301: integer("code_301").notNull(),
    code302: integer("code_302").notNull(),
    code4xx: integer("code_4xx").notNull(),
    code5xx: integer("code_5xx").notNull(),
    otherCodes: integer("other_codes").notNull(),
    blockedByRobots: integer("blocked_by_robots").notNull(),
    timeouts: integer("timeouts").notNull(),
    dnsFailures: integer("dns_failures").notNull(),
    malware: integer("malware").notNull(),
  },
  (t) => [primaryKey({ name: "bing_crawl_daily_pkey", columns: [t.connectorId, t.day] })],
);

// ---------------------------------------------------------------------------
// Google Search Console. One connector per
// Search Console property; every table is keyed by connector and search type.
// Dates are Pacific Time, as Google gives them. Numbers are stored as Google
// gives them, with impressions next to every average position, so positions
// are averaged weighted by impressions and never as an average of averages.
// Snapshot tables (`day` = the UTC day seen) get a new row only when
// something changed; `gone` marks the day Google stopped listing an item.
// ---------------------------------------------------------------------------

/** Search types Google reports separately. Never added up. */
export const GSC_SEARCH_TYPES = [
  "web",
  "image",
  "video",
  "news",
  "discover",
  "googleNews",
  "webMultimodal",
] as const;
export type GscSearchType = (typeof GSC_SEARCH_TYPES)[number];

/** Columns every Search Console number row has. */
const gscNumbers = () => ({
  clicks: integer("clicks").notNull(),
  impressions: integer("impressions").notNull(),
  /** Google's average position (1 is the top). Weight by impressions when combining. */
  position: doublePrecision("position"),
});
const gscType = () => text("search_type", { enum: GSC_SEARCH_TYPES }).notNull();
const gscTypeCheck = (table: string, column: { name: string }) =>
  check(`${table}_search_type_check`, oneOf(column.name, GSC_SEARCH_TYPES));

/** Site totals per Pacific day, aggregated by property: hidden queries included. */
export const gscDaily = pgTable(
  "gsc_daily",
  {
    ...connectorColumns(),
    searchType: gscType(),
    date: day("date").notNull(),
    ...gscNumbers(),
  },
  (t) => [
    primaryKey({ name: "gsc_daily_pkey", columns: [t.connectorId, t.searchType, t.date] }),
    gscTypeCheck("gsc_daily", t.searchType),
  ],
);

/** Site totals per hour (Google gives about 10 days); kept after Google drops them. */
export const gscHourly = pgTable(
  "gsc_hourly",
  {
    ...connectorColumns(),
    searchType: gscType(),
    hour: utc("hour").notNull(),
    /** The Pacific day of the hour, as Google gives it. */
    date: day("date").notNull(),
    ...gscNumbers(),
  },
  (t) => [
    primaryKey({ name: "gsc_hourly_pkey", columns: [t.connectorId, t.searchType, t.hour] }),
    index("gsc_hourly_date_idx").on(t.connectorId, t.searchType, t.date),
    gscTypeCheck("gsc_hourly", t.searchType),
  ],
);

/** Search queries per day. Rare (anonymized) queries are not in Google's rows. */
export const gscQueries = pgTable(
  "gsc_queries",
  {
    ...connectorColumns(),
    searchType: gscType(),
    date: day("date").notNull(),
    query: text("query").notNull(),
    ...gscNumbers(),
  },
  (t) => [
    primaryKey({
      name: "gsc_queries_pkey",
      columns: [t.connectorId, t.searchType, t.date, t.query],
    }),
    index("gsc_queries_query_idx").on(t.connectorId, t.searchType, t.query, t.date),
    gscTypeCheck("gsc_queries", t.searchType),
  ],
);

/** Pages per day, aggregated by page: they add up to more than the site total. */
export const gscPages = pgTable(
  "gsc_pages",
  {
    ...connectorColumns(),
    searchType: gscType(),
    date: day("date").notNull(),
    page: text("page").notNull(),
    pageKey: text("page_key").notNull(),
    ...gscNumbers(),
  },
  (t) => [
    primaryKey({ name: "gsc_pages_pkey", columns: [t.connectorId, t.searchType, t.date, t.page] }),
    index("gsc_pages_page_key_idx").on(t.connectorId, t.searchType, t.pageKey, t.date),
    gscTypeCheck("gsc_pages", t.searchType),
  ],
);

/** Query and page pairs per day, up to the connector's limit per day. */
export const gscQueryPages = pgTable(
  "gsc_query_pages",
  {
    ...connectorColumns(),
    searchType: gscType(),
    date: day("date").notNull(),
    query: text("query").notNull(),
    page: text("page").notNull(),
    pageKey: text("page_key").notNull(),
    ...gscNumbers(),
  },
  (t) => [
    primaryKey({
      name: "gsc_query_pages_pkey",
      columns: [t.connectorId, t.searchType, t.date, t.query, t.page],
    }),
    index("gsc_query_pages_page_key_idx").on(t.connectorId, t.searchType, t.pageKey, t.date),
    index("gsc_query_pages_query_idx").on(t.connectorId, t.searchType, t.query, t.date),
    gscTypeCheck("gsc_query_pages", t.searchType),
  ],
);

/** One breakdown table per dimension: date × value, complete (no hidden rows). */
const gscBreakdown = (name: string, column: string) =>
  pgTable(
    name,
    {
      ...connectorColumns(),
      searchType: gscType(),
      date: day("date").notNull(),
      value: text(column).notNull(),
      ...gscNumbers(),
    },
    (t) => [
      primaryKey({
        name: `${name}_pkey`,
        columns: [t.connectorId, t.searchType, t.date, t.value],
      }),
      gscTypeCheck(name, t.searchType),
    ],
  );

/** Countries as Google gives them: ISO 3166-1 alpha-3, lowercase (usa). */
export const gscCountries = gscBreakdown("gsc_countries", "country");
/** DESKTOP, MOBILE or TABLET. */
export const gscDevices = gscBreakdown("gsc_devices", "device");
/** Search result features (search appearance), as Google names them. */
export const gscAppearance = gscBreakdown("gsc_appearance", "appearance");
/** BRANDED or NON_BRANDED, Google's own classification. */
export const gscBranded = gscBreakdown("gsc_branded", "branded");

export const GSC_DAY_STATES = ["fresh", "final"] as const;

/** Per day and search type: what Pragnatics has, and what Google left out. */
export const gscDayState = pgTable(
  "gsc_day_state",
  {
    ...connectorColumns(),
    searchType: gscType(),
    date: day("date").notNull(),
    /** fresh: Google is still processing the day; Pragnatics reads it again until it is final. */
    state: text("state", { enum: GSC_DAY_STATES }).notNull(),
    /** Breakdowns that reached Google's row limit that day (query, page, query_page). */
    rowCap: text("row_cap").array().notNull().default(sql`'{}'::text[]`),
    /** Clicks and impressions of the day missing from query rows (rare, hidden queries). Null when the type has no queries. */
    hiddenClicks: integer("hidden_clicks"),
    hiddenImpressions: integer("hidden_impressions"),
    readAt: utc("read_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "gsc_day_state_pkey", columns: [t.connectorId, t.searchType, t.date] }),
    index("gsc_day_state_fresh_idx").on(t.connectorId).where(sql`state = 'fresh'`),
    gscTypeCheck("gsc_day_state", t.searchType),
    check("gsc_day_state_state_check", oneOf(t.state.name, GSC_DAY_STATES)),
  ],
);

/** Sitemaps Google knows, a new row only when one changed. */
export const gscSitemaps = pgTable(
  "gsc_sitemaps",
  {
    ...connectorColumns(),
    path: text("path").notNull(),
    day: day("day").notNull(),
    type: text("type"),
    isIndex: boolean("is_index"),
    isPending: boolean("is_pending"),
    lastSubmitted: utc("last_submitted"),
    lastDownloaded: utc("last_downloaded"),
    warnings: bigint("warnings", { mode: "number" }),
    errors: bigint("errors", { mode: "number" }),
    /** Submitted URLs per content type: [{type, submitted}]. Google's "indexed" is always 0 and is not kept. */
    contents: jsonb("contents").$type<{ type: string; submitted: number }[]>(),
    gone: boolean("gone").notNull().default(false),
  },
  (t) => [
    primaryKey({ name: "gsc_sitemaps_pkey", columns: [t.connectorId, t.path, t.day] }),
    index("gsc_sitemaps_day_idx").on(t.connectorId, t.day),
  ],
);

/** Google's index status of one page, a new row only when it changed (URL inspection). */
export const gscUrlInspection = pgTable(
  "gsc_url_inspection",
  {
    ...connectorColumns(),
    page: text("page").notNull(),
    day: day("day").notNull(),
    pageKey: text("page_key").notNull(),
    verdict: text("verdict"),
    coverageState: text("coverage_state"),
    indexingState: text("indexing_state"),
    robotsTxtState: text("robots_txt_state"),
    pageFetchState: text("page_fetch_state"),
    lastCrawlAt: utc("last_crawl_at"),
    googleCanonical: text("google_canonical"),
    userCanonical: text("user_canonical"),
    crawledAs: text("crawled_as"),
    referringUrls: text("referring_urls").array(),
    sitemaps: text("sitemaps").array(),
  },
  (t) => [
    primaryKey({ name: "gsc_url_inspection_pkey", columns: [t.connectorId, t.page, t.day] }),
    index("gsc_url_inspection_page_key_idx").on(t.connectorId, t.pageKey),
    index("gsc_url_inspection_latest_idx").on(t.connectorId, t.page, t.day.desc().nullsFirst()),
  ],
);

// ---------------------------------------------------------------------------
// Ad networks: AdSense, Mediavine, Ezoic, Raptive, and
// later networks, in one set of tables. Every table is keyed by connector and
// the network's own day, in the network's own time zone
// (`connectors.config.timeZone`). Revenue is an exact decimal in the
// network's currency, as given: never converted. A number a network lacks is
// null, never 0.
// ---------------------------------------------------------------------------

/** Columns every ad number row has. */
const adNumbers = () => ({
  /** ISO 4217, as the network gives it (USD). */
  currency: text("currency").notNull(),
  revenue: numeric("revenue"),
  impressions: bigint("impressions", { mode: "number" }),
  clicks: bigint("clicks", { mode: "number" }),
  /** The network's own pageview count (not Pragnatics'). */
  pageviews: bigint("pageviews", { mode: "number" }),
  /**
   * Every other number the network gives, keyed by the ad metric catalog
   * (packages/core/src/ad-metrics.ts): counts as numbers, money and decimals
   * as exact decimal text. Absent when the network does not give it.
   */
  metrics: jsonb("metrics").$type<Record<string, number | string>>().notNull().default({}),
});

/** The network's own totals per day for the connector's site or account. */
export const adDaily = pgTable(
  "ad_daily",
  {
    ...connectorColumns(),
    date: day("date").notNull(),
    ...adNumbers(),
  },
  (t) => [primaryKey({ name: "ad_daily_pkey", columns: [t.connectorId, t.date] })],
);

/** Per day and page, as the network names the page, with Pragnatics' page key. */
export const adPages = pgTable(
  "ad_pages",
  {
    ...connectorColumns(),
    date: day("date").notNull(),
    page: text("page").notNull(),
    pageKey: text("page_key").notNull(),
    ...adNumbers(),
  },
  (t) => [
    primaryKey({ name: "ad_pages_pkey", columns: [t.connectorId, t.date, t.page] }),
    index("ad_pages_page_key_idx").on(t.connectorId, t.pageKey, t.date),
  ],
);

/**
 * A day's page rows while they are read again in parts (over several runs):
 * the stored rows in ad_pages stay in view until the new list is complete,
 * then the day's rows are swapped in one transaction.
 */
export const adPagesNext = pgTable(
  "ad_pages_next",
  {
    ...connectorColumns(),
    date: day("date").notNull(),
    page: text("page").notNull(),
    pageKey: text("page_key").notNull(),
    ...adNumbers(),
  },
  (t) => [primaryKey({ name: "ad_pages_next_pkey", columns: [t.connectorId, t.date, t.page] })],
);

/**
 * Optional metric groups a network refused for a connector (AdClient
 * metricGroups names, like `days:spam`): not asked again while the catalog
 * version is `version`.
 */
export const adMetricGroups = pgTable(
  "ad_metric_groups",
  {
    ...connectorColumns(),
    group: text("group").notNull(),
    version: integer("version").notNull(),
    refusedAt: utc("refused_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "ad_metric_groups_pkey", columns: [t.connectorId, t.group] })],
);

export const AD_DAY_STATES = ["fresh", "final"] as const;

/** Per day: when Pragnatics read it, and whether the network may still change it. */
/**
 * The end-of-day check of a day's page read in parts (ad_day_state.pages_check,
 * packages/sync/src/ads.ts): written with each part, cleared when the read ends.
 */
export interface AdPagesCheck {
  /** Parts read so far in this read of the day. */
  parts: number;
  /** Rows the network listed so far, rows set aside included. */
  listed: number;
  /** Rows kept so far (one per page within a part). */
  kept: number;
  /**
   * The day's totals as known before this read began (the stored ones, or
   * those the check read at the end of the read before): null when unknown.
   */
  before: { revenue: string | null; impressions: number | null } | null;
  /**
   * The last whole read of the day's list in parts, while the next whole
   * read confirms it (absent on the first read): the day is complete only
   * when two whole reads in a row give the same list.
   */
  first?: AdPagesPrint | null;
  /**
   * Times this read of the day started again because the list changed
   * under it, over every run (absent: none): at PAGE_RESTARTS the day is
   * kept as incomplete, so a day read over many runs still ends.
   */
  restarts?: number;
  /**
   * Rows this read set aside (or kept without some metrics), ready to store:
   * saved only with the read that is stored, so a read thrown away saves
   * none. At most a sample (the sync's READ_REJECTS); `rejectedCount`
   * counts them all.
   */
  rejected?: { sourceId: string; reason: string; raw: unknown }[];
  rejectedCount?: number;
}

/** What a whole read of a day's list in parts gave, to compare with the next one. */
export interface AdPagesPrint {
  /** Rows kept. */
  rows: number;
  /** Rows the network listed that were set aside. */
  aside: number;
  /** Digest of every row's page, page key, currency and numbers. */
  numbers: string;
  /** Digest of every row's page and metrics. */
  metrics: string;
  /** Digest of every row's page and page key (absent: a read before it was kept). */
  pages?: string;
  /** The read stopped at the page limit (its rows are the top earners). */
  capped?: boolean;
  /** An optional metric group failed in this read: its metrics are not compared. */
  metricsFailed: boolean;
}

export const adDayState = pgTable(
  "ad_day_state",
  {
    ...connectorColumns(),
    date: day("date").notNull(),
    /** fresh: read within the network's change window; read again until final. */
    state: text("state", { enum: AD_DAY_STATES }).notNull(),
    /** Page rows were read for this day (the network gives pages). */
    pages: boolean("pages").notNull().default(false),
    /** The network's page rows hit its row limit that day: the smallest pages are missing. */
    pagesCapped: boolean("pages_capped").notNull().default(false),
    /**
     * The network listed only part of its pages that day by its own choice
     * (not capped): the page rows add up to less than the day's revenue
     * (Mediavine lists only its top pages per day).
     */
    pagesPartial: boolean("pages_partial").notNull().default(false),
    /**
     * The page limit a capped day was read with (null: not capped, or read
     * before migration 0036). A capped day read with a lower limit than the
     * connector's current one is read again, once (the sync's reread job).
     */
    pagesLimit: integer("pages_limit"),
    /**
     * The network's place in the day's page list while its pages are read
     * over several runs (the rows so far are stored); null when not started
     * or done.
     */
    pagesCursor: text("pages_cursor"),
    /**
     * The end-of-day check of a page read in parts (packages/sync/src/ads.ts,
     * `PagesCheck`): the parts read so far, the rows listed and kept, and the
     * day's totals known before the read began. Null when no read is going on.
     */
    pagesCheck: jsonb("pages_check").$type<AdPagesCheck>(),
    /**
     * The day's page rows may be incomplete: its page list kept changing
     * while it was read in parts and never passed the end-of-day check. The
     * rows read are kept, answers say so, and the day is read again later
     * (`pages_tries`, `pages_tried_at`).
     */
    pagesIncomplete: boolean("pages_incomplete").notNull().default(false),
    /** Reads of the day's pages that ended incomplete in a row; reset by a complete read. */
    pagesTries: integer("pages_tries").notNull().default(0),
    /** When the last of those reads was: the next waits longer each time. */
    pagesTriedAt: utc("pages_tried_at"),
    /**
     * The catalog version (AD_METRICS_VERSION) whose metrics the day's
     * totals have in full: days with an older one are read again, so they
     * get the metrics added since (0: before migration 0030). A read whose
     * optional metric groups failed (not refused) leaves it as it was.
     */
    metricsVersion: integer("metrics_version").notNull().default(0),
    /** The same for the day's page rows (counted only when `pages` is set). */
    pagesMetricsVersion: integer("pages_metrics_version").notNull().default(0),
    /** A part of the page rows being read (ad_pages_next) came without some metrics. */
    pagesMetricsFailed: boolean("pages_metrics_failed").notNull().default(false),
    /**
     * Reads of the day that came back without some metrics (a group failed),
     * at catalog version `metrics_tries_version`; after a few the day is left
     * as it is until the catalog changes (never read again forever).
     */
    metricsTries: integer("metrics_tries").notNull().default(0),
    metricsTriesVersion: integer("metrics_tries_version").notNull().default(0),
    /** When the last of those reads was: the next waits a while. */
    metricsTriedAt: utc("metrics_tried_at"),
    readAt: utc("read_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "ad_day_state_pkey", columns: [t.connectorId, t.date] }),
    index("ad_day_state_fresh_idx").on(t.connectorId).where(sql`state = 'fresh'`),
    check("ad_day_state_state_check", oneOf(t.state.name, AD_DAY_STATES)),
  ],
);

/**
 * "Sign in with Google" for AdSense, between the start and the add (at most
 * 15 minutes). `state` is only kept hashed. The PKCE verifier and, after the
 * callback, the refresh token are encrypted with PRAGNATICS_SECRET_KEY. Removed
 * when the connector is added or the sign-in expires.
 */
export const adOauthFlows = pgTable(
  "ad_oauth_flows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** sha256 of the random `state` sent to Google, hex. */
    stateHash: text("state_hash").notNull().unique("ad_oauth_flows_state_unique"),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    verifierEncrypted: text("verifier_encrypted").notNull(),
    /** A path on Pragnatics' own address the browser goes back to after Google. */
    returnTo: text("return_to").notNull(),
    refreshEncrypted: text("refresh_encrypted"),
    /** Google's answer when the callback failed (Pragnatics' own words). */
    error: text("error"),
    createdAt: createdAt(),
    expiresAt: utc("expires_at").notNull(),
  },
  (t) => [index("ad_oauth_flows_project_idx").on(t.projectId)],
);

// ---------------------------------------------------------------------------
// Totals layer: days a service
// gives only as counts, for example the GA4 Data API. One set of tables for
// any totals connector; nothing here is named after a service. Every table is
// keyed by connector and the service's own day (in the service's time zone,
// `connectors.config.timeZone`). A number the service lacks is null, never 0.
// Visitors are never added up across days or rows: exact visitors of an ISO
// week or a month come from `totals_period_visitors`.
// ---------------------------------------------------------------------------

/** Totals per connector and day. */
export const totalsDays = pgTable(
  "totals_days",
  {
    ...connectorColumns(),
    date: day("date").notNull(),
    visitors: integer("visitors"),
    visits: integer("visits"),
    /** Visits that were engaged (10 seconds or more, 2 pages or more, or a key event). */
    engagedVisits: integer("engaged_visits"),
    pageviews: integer("pageviews"),
    events: integer("events"),
    /** Total visit seconds (average visit time × visits). */
    visitSeconds: doublePrecision("visit_seconds"),
    /** Total engagement time in seconds, as the service measures it. */
    engagementSeconds: doublePrecision("engagement_seconds"),
    newVisitors: integer("new_visitors"),
    keyEvents: doublePrecision("key_events"),
    /** In the service's currency (`connectors.config.currency`). */
    revenue: doublePrecision("revenue"),
    readAt: utc("read_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "totals_days_pkey", columns: [t.connectorId, t.date] })],
);

/**
 * The breakdowns a totals connector can give per day. Each kind fills only its
 * own value columns (the rest stay ''):
 * - `page`: path, page_key, title (the day's most viewed title)
 * - `entry_page`: path, page_key (the first page of a visit)
 * - `traffic`: channel, utm_source, utm_medium, utm_campaign
 * - `place`: country (ISO code), region, city
 * - `tech`: device, browser, os
 * - `event`: event
 * - `page_split`: path, page_key, channel, country, device (only numbers that
 *   can be added; up to the service's row limit a day, most viewed first)
 * - `page_month`, `entry_page_month`: path, page_key (and title for pages):
 *   every page of a month raw retention saved, one row per page dated the 1st
 *   of the month (its days keep only the most viewed pages, and an (other)
 *   row; packages/sync/src/retention.ts). Answers read them for whole months.
 */
export const TOTALS_KINDS = [
  "page",
  "entry_page",
  "traffic",
  "place",
  "tech",
  "event",
  "page_split",
  "page_month",
  "entry_page_month",
] as const;
export type TotalsKind = (typeof TOTALS_KINDS)[number];

const valueColumn = (name: string) => text(name).notNull().default("");

/** Totals per connector, day and value set of one breakdown kind. */
export const totalsBreakdowns = pgTable(
  "totals_breakdowns",
  {
    ...connectorColumns(),
    date: day("date").notNull(),
    kind: text("kind", { enum: TOTALS_KINDS }).notNull(),
    /** The page path as the service gives it. */
    path: valueColumn("path"),
    /** Pragnatics' page key of `path`; null for kinds without a page. */
    pageKey: text("page_key"),
    title: text("title"),
    channel: valueColumn("channel"),
    utmSource: valueColumn("utm_source"),
    utmMedium: valueColumn("utm_medium"),
    utmCampaign: valueColumn("utm_campaign"),
    country: valueColumn("country"),
    region: valueColumn("region"),
    city: valueColumn("city"),
    device: valueColumn("device"),
    browser: valueColumn("browser"),
    os: valueColumn("os"),
    event: valueColumn("event"),
    /** Visitors of this row on this day (never added up across days or rows). */
    visitors: integer("visitors"),
    visits: integer("visits"),
    engagedVisits: integer("engaged_visits"),
    pageviews: integer("pageviews"),
    events: integer("events"),
    visitSeconds: doublePrecision("visit_seconds"),
    engagementSeconds: doublePrecision("engagement_seconds"),
    newVisitors: integer("new_visitors"),
    keyEvents: doublePrecision("key_events"),
    revenue: doublePrecision("revenue"),
  },
  (t) => [
    primaryKey({
      name: "totals_breakdowns_pkey",
      columns: [
        t.connectorId,
        t.kind,
        t.date,
        t.path,
        t.channel,
        t.utmSource,
        t.utmMedium,
        t.utmCampaign,
        t.country,
        t.region,
        t.city,
        t.device,
        t.browser,
        t.os,
        t.event,
      ],
    }),
    index("totals_breakdowns_page_key_idx").on(t.connectorId, t.kind, t.pageKey, t.date),
    check("totals_breakdowns_kind_check", oneOf(t.kind.name, TOTALS_KINDS)),
  ],
);

/**
 * `day` rows are saved only by raw retention (packages/sync/src/retention.ts):
 * one value's exact visitors of a saved day, for fields whose breakdowns keep
 * several fields per row (migration 0039).
 */
export const TOTALS_PERIODS = ["day", "week", "month"] as const;
export type TotalsPeriod = (typeof TOTALS_PERIODS)[number];

/**
 * The breakdowns of `totals_period_visitors`: `site` (the whole site), and
 * one value of a field. `utm_source_medium` is a utm_source with a medium
 * (`value` the utm_source, `value2` the medium).
 */
export const PERIOD_VISITOR_KINDS = [
  "site",
  "page",
  "entry_page",
  "channel",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_source_medium",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
] as const;
export type PeriodVisitorKind = (typeof PERIOD_VISITOR_KINDS)[number];

/**
 * Exact visitors per ISO week (Monday start) and calendar month, from the
 * service itself: for the whole site and for one value of a field. Never added
 * up from days. Months raw retention saved keep weeks of the week starts the
 * connector's projects used then (for pages and entry pages only the
 * WEEK_PAGE_ROWS with the most visitors a week), and one value's visitors per
 * day (`day`).
 */
export const totalsPeriodVisitors = pgTable(
  "totals_period_visitors",
  {
    ...connectorColumns(),
    kind: text("kind", { enum: PERIOD_VISITOR_KINDS }).notNull(),
    period: text("period", { enum: TOTALS_PERIODS }).notNull(),
    /** The day, the first day of the week (Monday; Sunday or Saturday for saved raw months), or the 1st of the month. */
    start: day("start").notNull(),
    /** The value as the service gives it ('' for `site`); for `utm_source_medium` the utm_source. */
    value: valueColumn("value"),
    /** For `utm_source_medium` the medium; '' for every other kind. */
    value2: valueColumn("value2"),
    /** For `page` and `entry_page`, Pragnatics' page key of the path; null otherwise. */
    pageKey: text("page_key"),
    /**
     * Null when the value joins several of the service's values whose
     * visitors cannot be added (GA4's Paid Search and Paid Social are both
     * the channel Paid): answers then give the range from the days.
     */
    visitors: integer("visitors"),
    /**
     * Visitors first seen in the period (the raw answers' new visitors), for
     * periods raw data retention saved from a connector whose visitor IDs
     * never reset; null otherwise (answers then add up the days).
     */
    newVisitors: integer("new_visitors"),
  },
  (t) => [
    primaryKey({
      name: "totals_period_visitors_pkey",
      columns: [t.connectorId, t.kind, t.period, t.start, t.value, t.value2],
    }),
    check("totals_period_visitors_kind_check", oneOf(t.kind.name, PERIOD_VISITOR_KINDS)),
    check("totals_period_visitors_period_check", oneOf(t.period.name, TOTALS_PERIODS)),
  ],
);

/**
 * The kinds of `totals_hours`: `site` (the day totals' numbers) and the
 * breakdown kinds a connector gives per hour.
 * The page split and titles are per day only.
 */
export const HOUR_KINDS = [
  "site",
  "page",
  "entry_page",
  "traffic",
  "place",
  "tech",
  "event",
] as const;
export type HourKind = (typeof HOUR_KINDS)[number];

/**
 * Totals per piece of an hour of a connector's day: `starts_at` is the piece's start, `minutes` its length (60 for an hour, less
 * for pieces cut at a project's midnight, 120 for the hour a clock change
 * repeats). Only numbers that can be added up over hours; no visitors (never
 * added up) and no titles. The day's own rows (totals_days,
 * totals_breakdowns) stay: answers use the pieces only for days a range or a
 * chart step cuts. A day has hours of a kind when totals_day_state (period
 * `day`, kind `hours:<kind>`) is complete.
 */
export const totalsHours = pgTable(
  "totals_hours",
  {
    ...connectorColumns(),
    /** The connector's day the piece is in (its time zone). */
    date: day("date").notNull(),
    kind: text("kind", { enum: HOUR_KINDS }).notNull(),
    startsAt: utc("starts_at").notNull(),
    minutes: integer("minutes").notNull(),
    path: valueColumn("path"),
    pageKey: text("page_key"),
    channel: valueColumn("channel"),
    utmSource: valueColumn("utm_source"),
    utmMedium: valueColumn("utm_medium"),
    utmCampaign: valueColumn("utm_campaign"),
    country: valueColumn("country"),
    region: valueColumn("region"),
    city: valueColumn("city"),
    device: valueColumn("device"),
    browser: valueColumn("browser"),
    os: valueColumn("os"),
    event: valueColumn("event"),
    visits: integer("visits"),
    engagedVisits: integer("engaged_visits"),
    pageviews: integer("pageviews"),
    events: integer("events"),
    visitSeconds: doublePrecision("visit_seconds"),
    engagementSeconds: doublePrecision("engagement_seconds"),
    newVisitors: integer("new_visitors"),
    keyEvents: doublePrecision("key_events"),
    revenue: doublePrecision("revenue"),
  },
  (t) => [
    // No primary key on the 16 columns that tell rows apart: its index was
    // about half of each row's bytes. Rows are unique by how they are
    // written (a read's staged rows, unique there, replace its days whole).
    index("totals_hours_day_idx").on(t.connectorId, t.date, t.kind),
    check("totals_hours_kind_check", oneOf(t.kind.name, HOUR_KINDS)),
  ],
);

/**
 * Rows of hour reads not finished yet: each
 * page of a read is staged here under its read, and its last page moves them
 * into `totals_hours` in one transaction (replacing the read's days of its
 * kind). So a read stopped between pages, or another read of the same days
 * meanwhile, never leaves days half read or counted twice. Not in the
 * counting copy.
 */
export const totalsHoursStage = pgTable(
  "totals_hours_stage",
  {
    ...connectorColumns(),
    /** The read these rows belong to (HourItem.read): rows of one read are swapped in together. */
    readId: text("read_id").notNull(),
    /** When the row was staged: rows of a read given up long ago are deleted. */
    stagedAt: utc("staged_at").notNull().defaultNow(),
    /** The connector's day the piece is in (its time zone). */
    date: day("date").notNull(),
    kind: text("kind", { enum: HOUR_KINDS }).notNull(),
    startsAt: utc("starts_at").notNull(),
    minutes: integer("minutes").notNull(),
    path: valueColumn("path"),
    pageKey: text("page_key"),
    channel: valueColumn("channel"),
    utmSource: valueColumn("utm_source"),
    utmMedium: valueColumn("utm_medium"),
    utmCampaign: valueColumn("utm_campaign"),
    country: valueColumn("country"),
    region: valueColumn("region"),
    city: valueColumn("city"),
    device: valueColumn("device"),
    browser: valueColumn("browser"),
    os: valueColumn("os"),
    event: valueColumn("event"),
    visits: integer("visits"),
    engagedVisits: integer("engaged_visits"),
    pageviews: integer("pageviews"),
    events: integer("events"),
    visitSeconds: doublePrecision("visit_seconds"),
    engagementSeconds: doublePrecision("engagement_seconds"),
    newVisitors: integer("new_visitors"),
    keyEvents: doublePrecision("key_events"),
    revenue: doublePrecision("revenue"),
  },
  (t) => [
    primaryKey({
      name: "totals_hours_stage_pkey",
      columns: [
        t.connectorId,
        t.readId,
        t.kind,
        t.date,
        t.startsAt,
        t.path,
        t.channel,
        t.utmSource,
        t.utmMedium,
        t.utmCampaign,
        t.country,
        t.region,
        t.city,
        t.device,
        t.browser,
        t.os,
        t.event,
      ],
    }),
    check("totals_hours_stage_kind_check", oneOf(t.kind.name, HOUR_KINDS)),
  ],
);

export const DAY_STATE_PERIODS = ["day", "week", "month"] as const;

/**
 * What Pragnatics knows about a stored day (or an ISO week or month of period
 * visitors). Day rows: `kind` `site` says whether the day is `final` (the
 * service will not change it anymore); a breakdown kind says whether that
 * day's rows reached the service's row limit (`row_limit`) or the service
 * grouped its rarest values into one row (`other_rows`). Week and month rows
 * (`kind` a period visitor kind) say how far the stored week or month was
 * read (`through`) and whether every page of that read is stored
 * (`complete`); `read_id` is the read that owns its rows. Answers use a
 * week's or month's period visitors only when it is complete and read to its
 * last day (or to the newest stored day for one still running).
 * Day rows of `kind` `read:page` (GA4, since migration 0049) say a day's
 * page report was copied: `in_until` is the instant its rows hold the day's
 * numbers up to (what GA4 had sent when it was read, at most the day's end),
 * and `complete` whether that is the whole day.
 */
export const totalsDayState = pgTable(
  "totals_day_state",
  {
    ...connectorColumns(),
    period: text("period", { enum: DAY_STATE_PERIODS }).notNull(),
    /** The day, the Monday of the ISO week, or the 1st of the month. */
    start: day("start").notNull(),
    kind: text("kind").notNull(),
    final: boolean("final"),
    rowLimit: boolean("row_limit").notNull().default(false),
    otherRows: boolean("other_rows").notNull().default(false),
    through: day("through"),
    complete: boolean("complete"),
    readId: text("read_id"),
    readAt: utc("read_at").notNull().defaultNow(),
    inUntil: utc("in_until"),
  },
  (t) => [
    primaryKey({
      name: "totals_day_state_pkey",
      columns: [t.connectorId, t.period, t.start, t.kind],
    }),
    check("totals_day_state_period_check", oneOf(t.period.name, DAY_STATE_PERIODS)),
  ],
);

/**
 * The connector's own visitors for an exact range of its days (GA4's users
 * for any date range, from its Data API), for the whole site (`question`
 * `site`) or with filters (`question` a hash of the filter and metric asked;
 * `asked` is the question as sent, for checking by hand). Visitors cannot be
 * added up across days, so a range that is not one day, ISO week or month
 * asks the connector itself. The sync asks the presets ahead after each daily
 * job; other ranges are asked when someone reads them. An answer is used while
 * `settled` (every day of the range was final when read) or read after the
 * connector's latest daily job.
 */
export const totalsRangeVisitors = pgTable(
  "totals_range_visitors",
  {
    ...connectorColumns(),
    start: day("start").notNull(),
    /** The last day of the range (inclusive). */
    lastDay: day("last_day").notNull(),
    question: text("question").notNull(),
    asked: jsonb("asked").$type<Record<string, unknown>>().notNull().default({}),
    visitors: integer("visitors").notNull(),
    /**
     * GA4's sessions with the same filter: visits that had a matching page or
     * event, each once. Null for answers kept before it was asked (asked again).
     */
    visits: integer("visits"),
    settled: boolean("settled").notNull(),
    readAt: utc("read_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({
      name: "totals_range_visitors_pkey",
      columns: [t.connectorId, t.start, t.lastDay, t.question],
    }),
  ],
);

// ---------------------------------------------------------------------------
// GitHub. One connector per repo; every table is keyed
// by connector. Snapshot tables (`day` = the UTC day seen) get a new row only
// when something changed. User logins are kept as GitHub shows them; nothing
// else about people is stored.
// ---------------------------------------------------------------------------

/** Repo numbers, a new row only when one changed (GET /repos/{repo}). */
export const githubRepoDaily = pgTable(
  "github_repo_daily",
  {
    ...connectorColumns(),
    day: day("day").notNull(),
    fullName: text("full_name").notNull(),
    stars: integer("stars").notNull(),
    forks: integer("forks").notNull(),
    /** People watching the repo (GitHub's subscribers_count). */
    watchers: integer("watchers").notNull(),
    /** Repo size in KB, as GitHub gives it. */
    size: integer("size").notNull(),
    defaultBranch: text("default_branch").notNull(),
    topics: text("topics").array().notNull().default(sql`'{}'::text[]`),
    archived: boolean("archived").notNull(),
    hasDiscussions: boolean("has_discussions").notNull(),
    pushedAt: utc("pushed_at"),
    /** When the repo was created on GitHub (nullable on snapshots saved before migration 0054). */
    repoCreatedAt: utc("repo_created_at"),
    /** SPDX license identifier (e.g. "MIT") or license name; null when none or not yet synced. */
    license: text("license"),
  },
  (t) => [primaryKey({ name: "github_repo_daily_pkey", columns: [t.connectorId, t.day] })],
);

/** Bytes per language, a new row only when they changed (/languages). */
export const githubLanguages = pgTable(
  "github_languages",
  {
    ...connectorColumns(),
    day: day("day").notNull(),
    bytes: jsonb("bytes").$type<Record<string, number>>().notNull(),
  },
  (t) => [primaryKey({ name: "github_languages_pkey", columns: [t.connectorId, t.day] })],
);

/** Who stars the repo now, and since when (/stargazers). */
export const githubStars = pgTable(
  "github_stars",
  {
    ...connectorColumns(),
    login: text("login").notNull(),
    starredAt: utc("starred_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_stars_pkey", columns: [t.connectorId, t.login] }),
    index("github_stars_time_idx").on(t.connectorId, t.starredAt),
  ],
);

/** Forks that still exist, and when they were made (/forks). */
export const githubForks = pgTable(
  "github_forks",
  {
    ...connectorColumns(),
    forkId: bigint("fork_id", { mode: "number" }).notNull(),
    fullName: text("full_name").notNull(),
    owner: text("owner"),
    createdAt: utc("created_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_forks_pkey", columns: [t.connectorId, t.forkId] }),
    index("github_forks_time_idx").on(t.connectorId, t.createdAt),
  ],
);

/** Releases (/releases). */
export const githubReleases = pgTable(
  "github_releases",
  {
    ...connectorColumns(),
    releaseId: bigint("release_id", { mode: "number" }).notNull(),
    tag: text("tag").notNull(),
    name: text("name"),
    draft: boolean("draft").notNull(),
    prerelease: boolean("prerelease").notNull(),
    author: text("author"),
    createdAt: utc("created_at").notNull(),
    publishedAt: utc("published_at"),
  },
  (t) => [primaryKey({ name: "github_releases_pkey", columns: [t.connectorId, t.releaseId] })],
);

/** Release files and their download counts, a new row only when the count changed. */
export const githubReleaseAssets = pgTable(
  "github_release_assets",
  {
    ...connectorColumns(),
    assetId: bigint("asset_id", { mode: "number" }).notNull(),
    day: day("day").notNull(),
    releaseId: bigint("release_id", { mode: "number" }).notNull(),
    name: text("name").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    downloads: integer("downloads").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_release_assets_pkey", columns: [t.connectorId, t.assetId, t.day] }),
    index("github_release_assets_release_idx").on(
      t.connectorId,
      t.releaseId,
      t.assetId,
      t.day.desc().nullsFirst(),
    ),
  ],
);

/** Views and clones per UTC day. GitHub keeps 14 days; Pragnatics keeps every day it saw. */
export const githubTraffic = pgTable(
  "github_traffic",
  {
    ...connectorColumns(),
    day: day("day").notNull(),
    views: integer("views").notNull().default(0),
    viewUniques: integer("view_uniques").notNull().default(0),
    clones: integer("clones").notNull().default(0),
    cloneUniques: integer("clone_uniques").notNull().default(0),
  },
  (t) => [primaryKey({ name: "github_traffic_pkey", columns: [t.connectorId, t.day] })],
);

export const GITHUB_POPULAR_KINDS = ["referrer", "path"] as const;
export type GithubPopularKind = (typeof GITHUB_POPULAR_KINDS)[number];

/**
 * Top 10 referrers and pages over GitHub's last 14 days. One snapshot per day
 * it changed; snapshots overlap, so they are never added up.
 */
export const githubPopular = pgTable(
  "github_popular",
  {
    ...connectorColumns(),
    kind: text("kind", { enum: GITHUB_POPULAR_KINDS }).notNull(),
    day: day("day").notNull(),
    /** The referring site, or the page path. */
    item: text("item").notNull(),
    title: text("title"),
    count: integer("count").notNull(),
    uniques: integer("uniques").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_popular_pkey", columns: [t.connectorId, t.kind, t.day, t.item] }),
    check("github_popular_kind_check", oneOf(t.kind.name, GITHUB_POPULAR_KINDS)),
  ],
);

/** Commits on the default branch, by sha (/commits). */
export const githubCommits = pgTable(
  "github_commits",
  {
    ...connectorColumns(),
    sha: text("sha").notNull(),
    committedAt: utc("committed_at").notNull(),
    authoredAt: utc("authored_at"),
    /** The author's GitHub login, or null when the commit has none. */
    author: text("author"),
  },
  (t) => [
    primaryKey({ name: "github_commits_pkey", columns: [t.connectorId, t.sha] }),
    index("github_commits_time_idx").on(t.connectorId, t.committedAt),
  ],
);

/** Issues and pull requests; an update replaces the row (/issues?state=all). */
export const githubIssues = pgTable(
  "github_issues",
  {
    ...connectorColumns(),
    number: integer("number").notNull(),
    isPullRequest: boolean("is_pull_request").notNull(),
    title: text("title").notNull(),
    state: text("state").notNull(),
    stateReason: text("state_reason"),
    author: text("author"),
    labels: text("labels").array().notNull().default(sql`'{}'::text[]`),
    createdAt: utc("created_at").notNull(),
    updatedAt: utc("updated_at").notNull(),
    closedAt: utc("closed_at"),
    mergedAt: utc("merged_at"),
    /** Comment count on the issue/PR; null on rows saved before migration 0054. */
    comments: integer("comments"),
    /** Total reaction count on the issue/PR; null on rows saved before migration 0054. */
    reactions: integer("reactions"),
  },
  (t) => [
    primaryKey({ name: "github_issues_pkey", columns: [t.connectorId, t.number] }),
    index("github_issues_updated_idx").on(t.connectorId, t.updatedAt),
    index("github_issues_state_pr_idx").on(t.connectorId, t.state, t.isPullRequest),
    index("github_issues_created_idx").on(t.connectorId, t.createdAt),
    index("github_issues_closed_idx").on(t.connectorId, t.closedAt),
    index("github_issues_merged_idx").on(t.connectorId, t.mergedAt),
  ],
);

/** Contributors and their commit counts, a new row only when a count changed. */
export const githubContributors = pgTable(
  "github_contributors",
  {
    ...connectorColumns(),
    login: text("login").notNull(),
    day: day("day").notNull(),
    commits: integer("commits").notNull(),
    gone: boolean("gone").notNull().default(false),
  },
  (t) => [
    primaryKey({ name: "github_contributors_pkey", columns: [t.connectorId, t.login, t.day] }),
  ],
);

/** GitHub Actions runs (/actions/runs). */
export const githubRuns = pgTable(
  "github_runs",
  {
    ...connectorColumns(),
    runId: bigint("run_id", { mode: "number" }).notNull(),
    workflowId: bigint("workflow_id", { mode: "number" }).notNull(),
    workflow: text("workflow"),
    event: text("event"),
    branch: text("branch"),
    status: text("status"),
    conclusion: text("conclusion"),
    attempt: integer("attempt").notNull().default(1),
    createdAt: utc("created_at").notNull(),
    startedAt: utc("started_at"),
    updatedAt: utc("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_runs_pkey", columns: [t.connectorId, t.runId] }),
    index("github_runs_time_idx").on(t.connectorId, t.createdAt),
  ],
);

/** Discussions (GraphQL; token only). */
export const githubDiscussions = pgTable(
  "github_discussions",
  {
    ...connectorColumns(),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    category: text("category"),
    author: text("author"),
    createdAt: utc("created_at").notNull(),
    updatedAt: utc("updated_at").notNull(),
    answeredAt: utc("answered_at"),
    closed: boolean("closed").notNull().default(false),
  },
  (t) => [
    primaryKey({ name: "github_discussions_pkey", columns: [t.connectorId, t.number] }),
    index("github_discussions_created_idx").on(t.connectorId, t.createdAt),
    index("github_discussions_updated_idx").on(t.connectorId, t.updatedAt),
  ],
);

/** Weekly code churn (/stats/code_frequency): lines added and removed per UTC Sunday week. */
export const githubCodeFrequency = pgTable(
  "github_code_frequency",
  {
    ...connectorColumns(),
    /** UTC Sunday date (YYYY-MM-DD) starting the 7-day GitHub week. */
    week: day("week").notNull(),
    additions: integer("additions").notNull().default(0),
    /** Stored as a non-negative integer (GitHub's API returns deletions as <= 0). */
    deletions: integer("deletions").notNull().default(0),
  },
  (t) => [primaryKey({ name: "github_code_frequency_pkey", columns: [t.connectorId, t.week] })],
);

// ---------------------------------------------------------------------------
// People and access. Better Auth's own tables are in
// auth-schema.ts; these are Pragnatics'.
// ---------------------------------------------------------------------------

/** Roles per project. Admin is not one of them: it is `users.is_admin`, for the whole Pragnatics. */
export const MEMBER_ROLES = ["manager", "viewer"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const projectMembers = pgTable(
  "project_members",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: MEMBER_ROLES }).notNull(),
    addedBy: uuid("added_by").references(() => users.id, { onDelete: "set null" }),
    addedAt: utc("added_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "project_members_pkey", columns: [t.projectId, t.userId] }),
    index("project_members_user_idx").on(t.userId),
    check("project_members_role_check", oneOf(t.role.name, MEMBER_ROLES)),
  ],
);

/**
 * Each person's own order of the projects they can see (PUT
 * /api/projects/order). Its own table, not project_members, because admins see
 * projects they are not members of. A row never gives access: projects the
 * person can no longer see are left out of their list.
 */
export const projectOrder = pgTable(
  "project_order",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [primaryKey({ name: "project_order_pkey", columns: [t.userId, t.projectId] })],
);

/**
 * Which projects an AI app may read for a person, chosen on the OAuth approve
 * page. Checked on every MCP request together with the person's live access.
 */
export const oauthGrants = pgTable(
  "oauth_grants",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    /** Every project the person can see, now and later. */
    allProjects: boolean("all_projects").notNull().default(false),
    projectIds: uuid("project_ids").array().notNull().default(sql`'{}'::uuid[]`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ name: "oauth_grants_pkey", columns: [t.userId, t.clientId] })],
);

/** Who did what to people, roles, passwords, keys, approvals and projects. Kept when people are deleted. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: utc("at").notNull().defaultNow(),
    actorId: uuid("actor_id"),
    /** The actor's email at the time, or "cli" for commands run on the server. */
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    projectId: uuid("project_id"),
    targetUserId: uuid("target_user_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index("audit_log_at_idx").on(t.at)],
);

/**
 * The one-time code that the first account must give. Made when a Pragnatics has
 * no accounts, shown in the API log and by `pnpm cli setup-code`, and removed
 * once the first account exists.
 */
export const setupCode = pgTable(
  "setup_code",
  {
    id: integer("id").primaryKey().default(1),
    code: text("code").notNull(),
    createdAt: createdAt(),
  },
  () => [check("setup_code_one_row", sql`id = 1`)],
);

/**
 * Pragnatics' own tag (connector type `pragnatics`, docs/script-tracker.md):
 * the secret salt of each connector's current salt period. A visitor ID is a
 * one-way hash of the connector, the visitor's IP address and user agent, and
 * this salt. `period` names the period (`day:2026-12-07`, `week:2026-11-30`,
 * `month:2026-12-01`, or `never`, in UTC). Salts of other periods are deleted
 * as soon as a new one is used (and by the worker), so IDs of an old period
 * can never be made again or linked to new ones.
 */
export const tagSalts = pgTable(
  "tag_salts",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    period: text("period").notNull(),
    salt: text("salt").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ name: "tag_salts_pkey", columns: [t.connectorId, t.period] })],
);

/**
 * Pragnatics' own tag: hits per connector and UTC hour, kept and dropped by
 * reason, for the tag's status (GET …/tag-status). Only counts: no address,
 * page or visitor. Rows older than 8 days are deleted.
 */
export const tagHitCounts = pgTable(
  "tag_hit_counts",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    hour: utc("hour").notNull(),
    kept: integer("kept").notNull().default(0),
    bots: integer("bots").notNull().default(0),
    domains: integer("domains").notNull().default(0),
    optOut: integer("opt_out").notNull().default(0),
    rateLimited: integer("rate_limited").notNull().default(0),
    /** Rows the database refused for their data (dropped alone; the rest of the batch was written). */
    invalid: integer("invalid").notNull().default(0),
    /** Hits that could not be kept: the database was down when they needed it, or too much was waiting. */
    lost: integer("lost").notNull().default(0),
  },
  (t) => [primaryKey({ name: "tag_hit_counts_pkey", columns: [t.connectorId, t.hour] })],
);
