// The copy's context, its plan saved after every page, and the stored `bigQuery` state read and written.
import type { BigQueryClient, Ga4Client, Ga4ExportRow } from "@pragnatics/connectors";
import type { PageKeySettings } from "@pragnatics/core";
import type { Database } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import {
  BIGQUERY_SCOPE,
  type BigQueryState,
  bigQueryState,
  connectors,
  type SyncRunStats,
  syncWindowWork,
  type Tx,
} from "./state.ts";

/** The plan of a copy in progress, saved after every page. */
export interface Plan {
  project: string;
  location: string;
  dataset: string;
  days: string[];
  index: number;
  /** The plan reads the last day tables again: rereadAt is set when it ends. */
  reread: boolean;
  /** The days of the plan that were copied (raw) when it was made: read again. */
  again?: string[];
  /** The days of the plan read from their intraday table (streaming export), not the daily one. */
  intraday?: string[];
  /**
   * Reads of days from this one on keep which raw rows they wrote
   * (ga4_export_rows): these day tables are read again later. Older days'
   * rows are dropped when the plan ends.
   */
  keepFrom?: string;
  /** The job of the day being read, and where in its results. */
  job?: {
    day: string;
    jobId: string;
    location: string;
    pageToken: string;
    /** The table has GA4's batch fields. */
    batch: boolean;
    /** Rows of the visit the previous page ended in. */
    carry: Ga4ExportRow[];
    /** Which read this is (its first job): ga4_export_rows.read. */
    read?: string;
    /** When the read's query started (an intraday read has the rows streamed before it). */
    startedAt?: string;
    /** What the read's query billed (bytes processed). */
    bytes?: number;
    /** Page views the read skipped so far (no visitor or visit ID: cookieless pings). */
    cookieless?: number;
    /**
     * The day is replaced whole when this read ends (see removeVanished),
     * decided before the day's first read wrote anything: a read cut short
     * and started again keeps it, so its own partial rows never count as an
     * earlier read.
     */
    replace?: boolean;
  };
}

export interface BigQueryCtx {
  db: Database;
  connectorId: string;
  propertyId: string;
  pageKeys: PageKeySettings;
  ga4: Ga4Client;
  bigQuery: BigQueryClient;
  /** The connector's limit on what one day table query may bill, in GB (bigQueryMaxGb). */
  maxGb: number;
  stats: SyncRunStats & { ga4: NonNullable<SyncRunStats["ga4"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
  /** Called when a day is copied whole: the Data API jobs write no totals for it. */
  onCopied: (spans: [string, string][]) => void;
  /**
   * Called in the transaction that makes copied days totals days again (a
   * table read again became bigger than the limit): the Data API reads them.
   */
  onUncopied?: (tx: Tx, days: string[]) => Promise<void>;
  /**
   * Aborted when BigQuery's share of the run is over (ctx.signal is aborted
   * then too): the request in flight stops, the plan stays, and GA4's
   * reports go on.
   */
  allowance?: AbortSignal;
}

export const lane = (ctx: BigQueryCtx) =>
  and(eq(syncWindowWork.connectorId, ctx.connectorId), eq(syncWindowWork.scope, BIGQUERY_SCOPE));

export async function loadPlan(ctx: BigQueryCtx): Promise<Plan | undefined> {
  const [row] = await ctx.db
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(and(lane(ctx), eq(syncWindowWork.key, "plan")));
  return row ? (JSON.parse(row.value.encoded) as Plan) : undefined;
}

export async function savePlan(tx: Tx, ctx: BigQueryCtx, plan: Plan) {
  const encoded = { encoded: JSON.stringify(plan) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope: BIGQUERY_SCOPE, key: "plan", value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}

/** Merges fields into the stored `bigQuery` state. */
export async function saveState(tx: Tx, connectorId: string, patch: Partial<BigQueryState>) {
  await tx
    .update(connectors)
    .set({
      config: sql`${connectors.config} || jsonb_build_object('bigQuery',
        coalesce(${connectors.config} -> 'bigQuery', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb)`,
    })
    .where(eq(connectors.id, connectorId));
}

export async function readState(ctx: BigQueryCtx): Promise<BigQueryState | null> {
  const [row] = await ctx.db
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId));
  return row ? bigQueryState(row.config) : null;
}

/** Removes fields from the stored `bigQuery` state. */
export async function clearState(tx: Tx, connectorId: string, keys: (keyof BigQueryState)[]) {
  await tx
    .update(connectors)
    .set({
      config: sql`${connectors.config} || jsonb_build_object('bigQuery',
        coalesce(${connectors.config} -> 'bigQuery', '{}'::jsonb) - ${`{${keys.join(",")}}`}::text[])`,
    })
    .where(eq(connectors.id, connectorId));
}

/** The connector config, and the property's currency in it. */
export async function propertyConfig(ctx: BigQueryCtx) {
  const [row] = await ctx.db
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId));
  const config = row?.config ?? {};
  const currency = config.currency;
  return { config, currency: typeof currency === "string" && currency ? currency : undefined };
}

/** The connector's BigQuery copy state, as stored now. */
export async function stateOf(tx: Tx, ctx: BigQueryCtx) {
  const [row] = await tx
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId));
  return bigQueryState(row?.config ?? {});
}

/** The connector's BigQuery state, read with its row locked for the transaction. */
export async function lockState(tx: Tx, ctx: BigQueryCtx) {
  const [row] = await tx
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId))
    .for("update");
  return bigQueryState(row?.config ?? {});
}
