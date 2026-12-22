// Google Search Console tables.

import { sql } from "drizzle-orm";
import {
  bigint,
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
import { day, oneOf, utc } from "./columns.ts";
import { connectorColumns } from "./projects.ts";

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
