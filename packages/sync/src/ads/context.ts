// What every part of the ad sync shares: the tables, the limits and waits, the sync options, the network's own day and one run's context.

import {
  AD_NETWORKS,
  type AdClient,
  type AdClientOptions,
  type AdSettings,
  type AdType,
} from "@pragnatics/connectors";
import { AD_METRIC_TRIES, AD_METRICS_VERSION, type PageKeySettings } from "@pragnatics/core";
import { type createDb, type Database, schema } from "@pragnatics/db";
import type { SyncOptions } from "../engine.ts";

export const {
  connectors,
  syncState,
  syncRuns,
  syncRejects,
  adDaily,
  adPages,
  adPagesNext,
  adDayState,
  adMetricGroups,
} = schema;

export type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
export type SyncRunStats = schema.SyncRunStats;
export type AdPagesCheck = schema.AdPagesCheck;
export type AdPagesPrint = schema.AdPagesPrint;

const MINUTE = 60_000;
/** After a "slow down" answer: no calls for this long (or longer when the network asks). */
export const QUOTA_WAIT_MS = 15 * MINUTE;
/** Networks change recent revenue: the last this many days are read again every day. */
export const ADS_REREAD_DAYS = 3;
/** A connector's first daily job reads this many days; the first copy reads the rest. */
export const FIRST_DAILY_DAYS = 30;
/** How long a run waits for a setup check using the connector's Ad Manager report. */
export const REPORT_WAIT_MS = 5 * MINUTE;
/** Days of totals per call, unless the network says fewer (`totalsDaysPerCall`, Sovrn). */
export const TOTALS_CHUNK_DAYS = 90;
/** Reads of a day whose metrics came incomplete, per catalog version, before it is left as it is. */
export const METRIC_TRIES = AD_METRIC_TRIES;
/**
 * Times one read of a day's pages starts again because the network's list
 * changed under it, over every run, job and key (`pages_check.restarts`);
 * then the day is kept as incomplete and read again later (PAGE_TRIES).
 */
export const PAGE_RESTARTS = 3;
/**
 * The share of a run's time one day's page read may take; then the run
 * reads the other days and jobs, and the day goes on in the next run.
 */
export const DAY_SHARE = 0.5;
/** Rows set aside kept with a read in parts until it is stored (the rest are counted). */
export const READ_REJECTS = 1000;
/**
 * Later reads of a day whose pages ended incomplete, before it is left as it
 * is (marked incomplete) until something else reads it again (the daily job
 * for a recent day, new metrics, a raised page limit).
 */
export const PAGE_TRIES = 5;
/** The wait before a day whose pages ended incomplete is read again: 1 hour, doubling, at most a day. */
export const PAGE_RETRY_MS = 60 * MINUTE;
export const PAGE_RETRY_MAX_MS = 24 * 60 * MINUTE;
/** The wait before a day whose metrics came incomplete is read again. */
export const METRIC_RETRY_MS = 60 * MINUTE;
export const V = AD_METRICS_VERSION;

export interface AdsSyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the network client. Tests point it at a local server. */
  createAdClient?: (
    type: AdType,
    config: Record<string, unknown>,
    secret: string | null,
    options?: AdClientOptions,
  ) => AdClient;
}

const adDayFormatters = new Map<string, Intl.DateTimeFormat>();

/** The network's today (YYYY-MM-DD) in its time zone, or UTC when the network does not say. */
export function networkDay(timeZone: string | null, now: Date): string {
  const tz = timeZone ?? "UTC";
  let fmt = adDayFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    adDayFormatters.set(tz, fmt);
  }
  return fmt.format(now);
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

export interface Ctx {
  db: Database;
  connectorId: string;
  type: AdType;
  settings: AdSettings;
  pageKeys: PageKeySettings;
  client: AdClient;
  stats: SyncRunStats & { ads: NonNullable<SyncRunStats["ads"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
  /** The most time one day's page read may take in this run (DAY_SHARE). */
  dayMs: number;
  /** Days kept as incomplete in this run: not read again in it. */
  spent: Set<string>;
  /** Days whose read used its share of this run: read again in the next run. */
  paused: Set<string>;
}

export const pagesWanted = (ctx: Ctx) => AD_NETWORKS[ctx.type].pages && ctx.settings.pageLimit > 0;
