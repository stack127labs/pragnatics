// Ad network tables, shared by every ad network.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "../auth-schema.ts";
import { createdAt, day, oneOf, utc } from "./columns.ts";
import { connectorColumns, projects } from "./projects.ts";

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
