// What one GA4 run carries around: its options, its context, and the items and plan it works through.

import type {
  BigQueryClient,
  Ga4Client,
  Ga4Config,
  Ga4Period,
  Ga4PeriodKind,
  ServiceAccountKey,
} from "@pragnatics/connectors";
import type { PageKeySettings } from "@pragnatics/core";
import type { createDb, Database, schema } from "@pragnatics/db";
import { eq } from "drizzle-orm";
import type { SyncOptions } from "../engine.ts";
import { bigQueryState, copiedSpans } from "../ga4-bigquery.ts";
import type { HourItem } from "../ga4-hours.ts";
import type { SplitPiece } from "./split-pieces.ts";
import { connectors, type Ga4Table } from "./tables.ts";

export type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
export type SyncRunStats = schema.SyncRunStats;

export interface Ga4SyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the GA4 client. Tests point it at a local server. */
  createGa4Client?: (key: ServiceAccountKey, config: Ga4Config) => Ga4Client;
  /** Builds the BigQuery client. Tests point it at a local server. */
  createBigQueryClient?: (key: ServiceAccountKey) => BigQueryClient;
  /**
   * Read the hours of totals days. Default
   * true; tests of other parts of the sync turn it off to keep their reports few.
   */
  hours?: boolean;
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

export interface Ctx {
  db: Database;
  connectorId: string;
  config: Ga4Config;
  /** The property's first day with data, once known. */
  firstDay: string | null;
  /**
   * Days copied whole from BigQuery (runs of days): they are raw, and the Data
   * API writes no totals for them. Every other day it writes.
   */
  copied: [string, string][];
  pageKeys: PageKeySettings;
  client: Ga4Client;
  stats: SyncRunStats & { ga4: NonNullable<SyncRunStats["ga4"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
  /** GA4 channel groups not in Pragnatics' table, logged once per run. */
  unknownChannels: Set<string>;
  /** The read again after a property change, while it runs. */
  reread?: Plan;
  /** The minutes each hour is cut at (linked projects' midnights). */
  cuts: number[];
  /**
   * The kinds of hours read: every kind when a linked project's time zone is
   * not the property's (its answers cut days), else only `site` (hourly charts).
   */
  hourKinds: schema.HourKind[];
  /** The hours of the whole history are to be read again (new pieces or kinds, hourPlanOf). */
  hoursAgain?: boolean;
  /** Hours are read (Ga4SyncOptions.hours). */
  hourly: boolean;
  /** The property's time zone on a stored day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string;
  /** The daily job finished in this run: visitors are asked ahead after the today job. */
  askAhead?: boolean;
  /** The today job finished in this run: the first property day it read again. */
  todayFrom?: string;
}

/** One table over [from, to], paged. `part` is the report of the table being read. */
export interface Item {
  table: Ga4Table;
  from: string;
  to: string;
  part: number;
  offset: number;
  /** Page split: rows already kept for the last day of the previous page. */
  carry?: { date: string; rows: number };
  /** Titles: the last page path whose title was set (the first, most viewed, wins). */
  lastTitle?: string;
  /** Period users: the breakdown, and week or month. `from` is the start of a week or month. */
  kind?: Ga4PeriodKind;
  period?: Ga4Period;
  /** Period users: the read's id in totals_day_state, set by its first page. */
  readId?: string;
  /** Site users: the last day weeks are read to (a month's last week ends in the next month). */
  weekTo?: string;
  /**
   * Page split: days cut short (by GA4 or by the row limit), asked again in
   * pieces after the read (days[0] now; the pieces of report `part` still
   * to read: pieces[0] now). `asked`: requests planned for the day, every
   * report; `cut`: a piece read was still cut short by GA4. (`rows`: plans
   * saved by an older version; unused.)
   */
  redo?: { days: string[]; pieces: SplitPiece[]; asked: number; rows?: number[]; cut: boolean };
}

/**
 * Reads the days copied whole from BigQuery again, as committed. Every Data
 * API attempt and write plans from them, never from a copy read earlier: a
 * BigQuery copy (by this key or an earlier key's attempt) can add days.
 */
export async function reloadCopied(ctx: Ctx, tx: Tx = ctx.db) {
  const [row] = await tx
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId));
  ctx.copied = copiedSpans(row ? bigQueryState(row.config) : null);
}

export interface Plan {
  items: (Item | HourItem)[];
  index: number;
  /** First copy: every table is copied from this day on. */
  copiedFrom?: string;
}
