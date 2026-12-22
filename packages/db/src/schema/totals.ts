// The totals layer: days a service gives only as counts, with their breakdowns, period visitors and hours.
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import { day, oneOf, utc, valueColumn } from "./columns.ts";
import { connectorColumns } from "./projects.ts";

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
