// The raw layer: visitors, visits, pageviews, events and event properties, one row each.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  unique,
} from "drizzle-orm/pg-core";
import { oneOf, utc } from "./columns.ts";
import { connectorColumns, PROPERTY_VALUE_TYPES } from "./projects.ts";

// ---------------------------------------------------------------------------
// Raw layer
// ---------------------------------------------------------------------------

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
