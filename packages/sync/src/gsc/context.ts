// What every part of the Search Console sync shares: the tables, the limits and waits, the saved-work scopes, the sync options, Google's Pacific days and one run's context.

import type { GscClient, GscConfig, ServiceAccountKey } from "@pragnatics/connectors";
import type { PageKeySettings } from "@pragnatics/core";
import { type createDb, type Database, schema } from "@pragnatics/db";
import type { SyncOptions } from "../engine.ts";

export const {
  connectors,
  syncState,
  syncRuns,
  syncRejects,
  syncWindowWork,
  gscDaily,
  gscHourly,
  gscQueries,
  gscPages,
  gscQueryPages,
  gscCountries,
  gscDevices,
  gscAppearance,
  gscBranded,
  gscDayState,
  gscSitemaps,
  gscUrlInspection,
} = schema;

export type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
export type SyncRunStats = schema.SyncRunStats;

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;

/** URL inspection runs once every this long. */
export const WEEKLY_EVERY_MS = 7 * DAY_MS;
/** Google's advice after a quota answer: wait 15 minutes. */
export const QUOTA_WAIT_MS = 15 * MINUTE;
/** The daily job looks at this many recent days for new and fresh days. */
export const RECENT_DAYS = 30;
/** Google gives hourly data for about this many days (checked 2026-11-24). */
export const HOURLY_DAYS = 10;
/** Google keeps 16 months: the first copy goes back that far. */
export const HISTORY_MONTHS = 16;
/** Pages for URL inspection are ranked by impressions over this many days. */
export const RANK_DAYS = 28;
export const HISTORY_SCOPE = "gsc-history";
export const WEEKLY_SCOPE = "gsc-weekly";
/** Answers of days being read, saved as they arrive (see the top of this file). */
export const DAY_SCOPE = "gsc-day";
/** Saved answers are used for this long; older ones are asked again (fresh days change). */
export const SAVED_MS = 12 * 60 * MINUTE;

export interface GscSyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the Search Console client. Tests point it at a local server. */
  createGscClient?: (key: ServiceAccountKey) => GscClient;
}

// ---------------------------------------------------------------------------
// Dates: Google's days are Pacific Time.
// ---------------------------------------------------------------------------

const PACIFIC = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today in Pacific Time (YYYY-MM-DD), Google's calendar. */
export const pacificDay = (now: Date) => PACIFIC.format(now);

export const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

export const monthsBack = (day: string, months: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, d.getUTCDate()))
    .toISOString()
    .slice(0, 10);
};

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

export interface Ctx {
  db: Database;
  connectorId: string;
  config: GscConfig;
  pageKeys: PageKeySettings;
  client: GscClient;
  stats: SyncRunStats & { gsc: NonNullable<SyncRunStats["gsc"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
}
