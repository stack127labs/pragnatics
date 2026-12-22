// What every part of the Bing sync shares: the tables, the time units, the limits, the sync options and one run's context.

import type { BingClient, BingConfig } from "@pragnatics/connectors";
import type { PageKeySettings } from "@pragnatics/core";
import { type createDb, type Database, schema } from "@pragnatics/db";
import type { SyncOptions } from "../engine.ts";

export const {
  connectors,
  syncState,
  syncRuns,
  syncChecks,
  syncRejects,
  syncWindowWork,
  bingDaily,
  bingTerms,
  bingPages,
  bingTermDaily,
  bingPageTerms,
  bingPositions,
  bingUrlInfo,
  bingSitemaps,
  bingSiteIssues,
  bingBacklinks,
  bingCrawlDaily,
} = schema;

export type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
export type SyncRunStats = schema.SyncRunStats;

export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Bing's "slow down" has no Retry-After; its limit window looked like a few minutes. */
export const THROTTLE_WAIT_MS = 10 * MINUTE;
/** Bing changes recent numbers: each sync rewrites this many latest days or weeks. */
export const REWRITE_DAYS = 14;
export const REWRITE_WEEKS = 14;
/** Pages and pairs are ranked by Bing impressions over this many weeks. */
export const RANK_WEEKS = 12;
/** Then by Pragnatics' own pageviews over this many days. */
export const PAGEVIEW_DAYS = 28;
/** Search terms per week whose daily numbers the weekly job reads (Bing's top 100). */
export const TOP_TERMS = 100;
/** Bounds on the paged backlink calls. */
export const MAX_LINK_COUNT_CALLS = 100;
export const MAX_LINK_PAGES_PER_TARGET = 10;
export const WORK_SCOPE = "bing-weekly";

export interface BingSyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the Bing client. Tests point it at a local server. */
  createBingClient?: (apiKey: string) => BingClient;
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

export interface Ctx {
  db: Database;
  connectorId: string;
  config: BingConfig;
  pageKeys: PageKeySettings;
  client: BingClient;
  stats: SyncRunStats & { bing: NonNullable<SyncRunStats["bing"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
}
