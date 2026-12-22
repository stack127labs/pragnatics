// What every part of the sync engine shares: the tables, the time units, the sync options and outcome, one run's context, and which failures are permanent.

import {
  type AnalyticsConnector,
  BlockedAddress,
  type ConnectorContext,
  type createConnector,
  HttpError,
  ServiceFormatError,
} from "@pragnatics/connectors";
import { type IngestTarget, PragnaticsError } from "@pragnatics/core";
import { type createDb, type Database, DatabaseOutdatedError, schema } from "@pragnatics/db";
import { causeChain } from "../credentials.ts";
import { describeError } from "../errors.ts";

export const {
  connectors,
  syncState,
  syncRuns,
  syncChecks,
  syncCheckValues,
  syncWindowWork,
  syncRejects,
  pageviews,
  events,
} = schema;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
export type SyncStream = schema.SyncStream;
export type SyncRunStats = schema.SyncRunStats;

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface SyncOptions {
  /** Who started the run: "schedule" (worker), "manual" (CLI sync) or "reimport". */
  trigger: string;
  /** Stop starting new work after this time. In-flight requests are aborted. */
  deadline: Date;
  /** Key for connector secrets (PRAGNATICS_SECRET_KEY). */
  secretKey: string;
  /** Re-read this much before the cursor, for late data. Default 2 hours. */
  overlapMs?: number;
  /** Largest data window. Default 1 day. */
  maxWindowMs?: number;
  /** Most event-property requests per run. Default: no count limit; the run's time share bounds them. */
  propertiesBudget?: number;
  /** Optional limit on how many recent days of properties to import. Default is all history. */
  propertiesDays?: number;
  now?: () => Date;
  log?: (message: string) => void;
  /** Builds the connector. Tests pass a fake; default is the real one. */
  createConnector?: typeof createConnector;
  /**
   * Re-import this time range (whole UTC days) instead of a regular sync, then
   * check those days again. Used to repair days that do not match.
   */
  reimport?: { from: Date; to: Date; recoverCampaigns?: boolean };
  /**
   * A history copy turn: clipped campaign tags are recovered in full, including
   * days that regular syncs left unverified.
   */
  historyCopy?: boolean;
}

export type SyncOutcome =
  | { status: "skipped"; reason: string }
  | { status: "success" | "partial"; runId: number; stats: SyncRunStats }
  | { status: "failed"; runId: number; stats: SyncRunStats; error: string; permanent: boolean };

export type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;

/** Adds where it happened to an error, keeping the original as its cause. */
export class SyncStepError extends PragnaticsError {
  constructor(step: string, cause: unknown) {
    super(`${step}: ${describeError(cause)}`, { cause });
    this.name = "SyncStepError";
  }
}

/**
 * A failure that will not fix itself (bad credentials, wrong settings, a
 * changed service format, an outdated database, an address that now points
 * somewhere private). These fail at once; others (network, server errors)
 * get a grace period first.
 */
export function isPermanentFailure(error: unknown): boolean {
  return causeChain(error).some((e) => {
    if (e instanceof BlockedAddress) return true;
    if (e instanceof HttpError) return [400, 401, 403, 404, 422].includes(e.status);
    if (e instanceof ServiceFormatError || e instanceof DatabaseOutdatedError) return true;
    // PostgreSQL class 42: the database schema is not what this code expects.
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("42")) return true;
    const message = e instanceof Error ? e.message : String(e);
    return /credentials|needs baseUrl|Unknown connector|no saved credentials|PRAGNATICS_SECRET_KEY|Unknown secret format/i.test(
      message,
    );
  });
}

export const floorTo = (d: Date, ms: number) => new Date(Math.floor(d.getTime() / ms) * ms);
export const iso = (d: Date | null) => (d ? d.toISOString() : null);

export interface RunCtx {
  conn: Conn;
  connector: AnalyticsConnector;
  /** Name of the service the connector reads (Umami, GA4), for messages. */
  service: string;
  target: IngestTarget;
  stats: SyncRunStats;
  overlapMs: number;
  maxWindowMs: number;
  now: () => Date;
  timeLeft: () => boolean;
  deadline: Date;
  signal: AbortSignal;
  onRetry: NonNullable<ConnectorContext["onRetry"]>;
  log: (message: string) => void;
  importEvents: boolean;
  propertiesBudget: number;
  propertiesDays?: number;
  recoverCampaigns?: boolean;
  /**
   * Raw retention saved the days before this as totals days and removed their
   * raw rows (retention.ts): nothing before it is imported, checked or
   * repaired again. Undefined: nothing removed.
   */
  rawFloor?: { day: string; at: Date };
}

export const add = (stats: SyncRunStats, key: keyof SyncRunStats, n: number) => {
  (stats as Record<string, number>)[key] = ((stats[key] as number | undefined) ?? 0) + n;
};

export type PhaseName = keyof NonNullable<SyncRunStats["phaseMs"]>;

export function addPhaseTime(stats: SyncRunStats, name: PhaseName, ms: number) {
  stats.phaseMs ??= {};
  stats.phaseMs[name] = Math.round((stats.phaseMs[name] ?? 0) + ms);
}
