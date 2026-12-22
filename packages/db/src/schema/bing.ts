// Bing Webmaster Tools tables.
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
} from "drizzle-orm/pg-core";
import { day, oneOf, utc } from "./columns.ts";
import { connectorColumns } from "./projects.ts";

// ---------------------------------------------------------------------------
// Bing Webmaster Tools. Kept apart from Umami's tables:
// Bing's grain (weekly, top 100 per week) differs. `week` is the Friday date
// Bing gives. `page` is the URL as Bing gives it and `page_key` is Pragnatics' key
// for it, to match Pragnatics' own pages. Snapshot tables (`day` = the UTC day
// seen) get a new row only when something changed; `gone` marks the day Bing
// stopped listing an item.
// ---------------------------------------------------------------------------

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
