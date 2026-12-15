// Sync engine: brings a connector's data into Pragnatics' raw layer.
//
// - Each stream keeps a cursor: the time up to which its data is complete.
// - Every run reads from (cursor - overlap) to now, in time windows. The same
//   code does the first history import (cursor empty) and regular syncs.
// - Each window is written in one transaction together with its cursor, so a
//   run can be killed at any line and the next run carries on, with nothing
//   lost or doubled.
// - One run per connector at a time, enforced by a Postgres advisory lock that
//   the database releases when the process dies.

import {
  type AnalyticsConnector,
  BlockedAddress,
  CAMPAIGN_DAY_REQUESTS,
  CAMPAIGN_ROLLING_REQUESTS,
  CampaignBudgetExceeded,
  type ConnectorContext,
  createConnector,
  HttpError,
  MAX_DAY_METRIC_REQUESTS,
  MAX_METRIC_REQUESTS,
  METRIC_PAGE_SIZE,
  ServiceFormatError,
  scopeContains,
  serviceName,
  serviceTitle,
  splitMetricScope,
  WindowTooLargeError,
} from "@pragnatics/connectors";
import {
  compareDayMetrics,
  countPendingPropertyEvents,
  deferredCampaigns,
  type IngestTarget,
  ingestBatch,
  ingestEventProperties,
  PragnaticsError,
  pendingPropertyEvents,
  type RejectedRecord,
  type Totals,
} from "@pragnatics/core";
import {
  assertDatabaseCurrent,
  type createDb,
  type Database,
  DatabaseOutdatedError,
  MAINTENANCE_LOCK,
  pageRulesOf,
  schema,
} from "@pragnatics/db";
import { and, desc, eq, gte, inArray, isNotNull, isNull, like, lt, ne, or, sql } from "drizzle-orm";
import { causeChain, withKeys } from "./credentials.ts";
import { describeError } from "./errors.ts";
import { rawFloor } from "./retention.ts";

export { describeError };

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** A copied window in words: "Nov 17, 2026, 00:00 to 06:00 UTC" (another day named when it ends on one). */
export function windowText(start: Date, end: Date): string {
  const day = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
  const time = (d: Date) => d.toISOString().slice(11, 16);
  const sameDay = start.toISOString().slice(0, 10) === end.toISOString().slice(0, 10);
  return `${day(start)}, ${time(start)} to ${sameDay ? "" : `${day(end)}, `}${time(end)} UTC`;
}

const {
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
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
type SyncStream = schema.SyncStream;
type SyncRunStats = schema.SyncRunStats;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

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

type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;

/** Adds where it happened to an error, keeping the original as its cause. */
class SyncStepError extends PragnaticsError {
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

async function getCursor(
  db: Database,
  connectorId: string,
  stream: SyncStream,
): Promise<Date | null> {
  const [row] = await db
    .select({ cursor: syncState.cursor })
    .from(syncState)
    .where(and(eq(syncState.connectorId, connectorId), eq(syncState.stream, stream)));
  return row?.cursor ?? null;
}

/** Moves a cursor forward. Never moves it back (overlap re-reads end before it). */
async function setCursor(
  db: Database | Parameters<Parameters<Database["transaction"]>[0]>[0],
  connectorId: string,
  stream: SyncStream,
  cursor: Date,
) {
  await db
    .insert(syncState)
    .values({ connectorId, stream, cursor, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [syncState.connectorId, syncState.stream],
      set: {
        cursor: sql`greatest(${syncState.cursor}, excluded.cursor)`,
        updatedAt: sql`now()`,
      },
    });
}

const floorTo = (d: Date, ms: number) => new Date(Math.floor(d.getTime() / ms) * ms);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

function checkStatus(
  pragnatics: Totals,
  source: Totals,
  differenceCount: number,
  serviceHigher: boolean,
  serviceActivityHigher: boolean,
): schema.SyncCheckStatus {
  if (differenceCount === 0) return "match";
  if (source.pageviews === 0 && pragnatics.pageviews > 0 && !serviceHigher) return "source_empty";
  if (pragnatics.pageviews > source.pageviews && !serviceActivityHigher) return "source_less";
  return "mismatch";
}

export function compareTotals(pragnatics: Totals, source: Totals): schema.SyncCheckStatus {
  const metrics = ["pageviews", "visits", "visitors", "bounces", "totaltime"] as const;
  const differences = metrics.filter((metric) => {
    const a = pragnatics[metric];
    const b = source[metric];
    return a !== undefined && b !== undefined && a !== b;
  });
  const higher = differences.filter((metric) => (source[metric] ?? 0) > (pragnatics[metric] ?? 0));
  return checkStatus(
    pragnatics,
    source,
    differences.length,
    higher.length > 0,
    higher.some((metric) => metric !== "bounces" && metric !== "totaltime"),
  );
}

/** Keeps a rejected row's raw data storable: no NUL characters, at most ~8 KB. */
function storableRaw(raw: unknown): unknown {
  let json: string;
  try {
    json = JSON.stringify(raw ?? null).replaceAll("\\u0000", "");
  } catch {
    return { unreadable: String(raw).slice(0, 2000) };
  }
  return json.length > 8000 ? { truncated: json.slice(0, 8000) } : JSON.parse(json);
}

/** Sets bad rows from the service aside. Re-seen rows update their reason and last_seen_at. */
async function saveRejects(tx: Tx, connectorId: string, rejected: RejectedRecord[] | undefined) {
  if (!rejected || rejected.length === 0) return 0;
  const unique = [...new Map(rejected.map((r) => [`${r.kind}:${r.sourceId}`, r])).values()];
  for (let i = 0; i < unique.length; i += 500) {
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId,
          kind: r.kind,
          sourceId: r.sourceId.replaceAll("\u0000", "").slice(0, 500),
          reason: r.reason.replaceAll("\u0000", "").slice(0, 500),
          raw: storableRaw(r.raw),
        })),
      )
      .onConflictDoUpdate({
        target: [syncRejects.connectorId, syncRejects.kind, syncRejects.sourceId],
        set: {
          reason: sql`excluded.reason`,
          raw: sql`excluded.raw`,
          lastSeenAt: sql`now()`,
        },
      });
  }
  return unique.length;
}

export async function syncConnector(
  conn: Conn,
  connectorId: string,
  options: SyncOptions,
): Promise<SyncOutcome> {
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const overlapMs = options.overlapMs ?? 2 * HOUR;
  const maxWindowMs = options.maxWindowMs ?? DAY;

  // One run per connector. The lock lives on one reserved connection and is
  // released by Postgres if this process dies.
  const lockConn = await conn.sql.reserve();
  let maintenanceHeld = false;
  let connectorHeld = false;
  try {
    const [maintenance] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0)) as locked`;
    if (!maintenance?.locked)
      return {
        status: "skipped",
        reason: "database maintenance is in progress; sync will retry after it finishes",
      };
    maintenanceHeld = true;
    await assertDatabaseCurrent(db);

    const [lock] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0)) as locked`;
    if (!lock?.locked)
      return { status: "skipped", reason: "another sync of this connector is running" };
    connectorHeld = true;

    // Any run still marked "running" was interrupted (we hold the lock now).
    await db
      .update(syncRuns)
      .set({
        status: "failed",
        finishedAt: now(),
        error: "Interrupted: the run stopped before finishing",
      })
      .where(and(eq(syncRuns.connectorId, connectorId), eq(syncRuns.status, "running")));

    const [run] = await db
      .insert(syncRuns)
      .values({ connectorId, trigger: options.trigger })
      .returning({ id: syncRuns.id });
    if (!run) throw new PragnaticsError("Could not create a sync run");

    const stats: SyncRunStats = {
      windows: 0,
      pageviews: 0,
      events: 0,
      visits: 0,
      visitors: 0,
      properties: 0,
      requests: 0,
      checkedDays: 0,
      mismatchedDays: 0,
      repairedDays: 0,
      rejected: 0,
      more: false,
    };
    const runStarted = now().getTime();
    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(new PragnaticsError("Run time limit reached")),
      Math.max(0, options.deadline.getTime() - now().getTime()),
    );
    const timeLeft = () => now() < options.deadline && !abort.signal.aborted;

    let connector: AnalyticsConnector | undefined;
    let service: string | undefined;
    let requestCountAtStart = 0;
    // Requests made with keys tried before the current one.
    let earlierRequests = 0;
    const requestsSoFar = () =>
      earlierRequests +
      (connector?.requestCount === undefined ? 0 : connector.requestCount - requestCountAtStart);
    let retryUntil = 0;
    const onRetry = (wait: number | null) => {
      if (wait !== null) retryUntil = Math.max(retryUntil, performance.now() + wait);
    };
    const saveCooldown = async (error: unknown) => {
      const throttle = causeChain(error).find(
        (e): e is HttpError =>
          e instanceof HttpError && (e.status === 429 || e.status === 503 || e.retryAfter !== null),
      );
      const wait = Math.max(
        retryUntil - performance.now(),
        connector?.cooldownRemainingMs ?? 0,
        throttle ? (throttle.retryAfter ?? MINUTE) : 0,
      );
      if (wait > 0) {
        const retryAt = new Date(Math.min(8.64e15, now().getTime() + Math.max(1000, wait)));
        await setCursor(db, connectorId, "properties", retryAt);
        stats.propertiesRetryAt = retryAt.toISOString();
      }
    };

    try {
      const cooldown = await getCursor(db, connectorId, "properties");
      if (cooldown && cooldown > now()) {
        stats.propertiesRetryAt = cooldown.toISOString();
        stats.more = true;
        await db
          .update(syncRuns)
          .set({ status: "partial", finishedAt: now(), stats })
          .where(eq(syncRuns.id, run.id));
        return { status: "partial", runId: run.id, stats };
      }

      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      service = serviceTitle(c.type);
      // Page keys are made with the connector's own page rules, so every project
      // that uses it sees the same pages.
      const target: IngestTarget = {
        connectorId: c.id,
        pageKeys: pageRulesOf(c),
      };

      const propertiesDays = options.propertiesDays ?? c.config.propertiesDays;
      if (
        propertiesDays !== undefined &&
        (typeof propertiesDays !== "number" ||
          !Number.isSafeInteger(propertiesDays) ||
          propertiesDays < 1 ||
          propertiesDays * DAY >= 8.64e15)
      )
        throw new ServiceFormatError(
          "Invalid connector propertiesDays. Use a positive whole number of days or omit it for all history.",
        );

      // Everything that talks to the service runs with one key; a refused key
      // is marked and the work starts again with the next (credentials.ts).
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlierRequests = requestsSoFar();
        const src = (options.createConnector ?? createConnector)(c.type, c.config, secret);
        connector = src;
        requestCountAtStart = src.requestCount ?? 0;

        const ctx: RunCtx = {
          conn,
          connector: src,
          service: serviceName(c.type),
          target,
          stats,
          overlapMs,
          maxWindowMs,
          now,
          timeLeft,
          deadline: options.deadline,
          signal: abort.signal,
          onRetry,
          log,
          importEvents: (c.config as { importEvents?: boolean }).importEvents !== false,
          propertiesBudget: options.propertiesBudget ?? Number.MAX_SAFE_INTEGER,
          propertiesDays,
          // Read under the sync lock: retention saves a month only while holding it.
          rawFloor: (await rawFloor(db, connectorId)) ?? undefined,
        };

        const verifyConnector = async (phase: RunCtx) => {
          if (!(await getCursor(db, connectorId, "data")))
            await phase.connector.assertSupported?.(phase);
        };
        if (!options.reimport && ctx.importEvents)
          stats.pendingPropertiesAtStart = await countPendingPropertyEvents(
            db,
            connectorId,
            propertiesSince(ctx),
          );
        if (options.reimport) {
          await verifyConnector(ctx);
          await reimportDays(ctx, options.reimport);
        } else {
          const budget = options.deadline.getTime() - runStarted;
          const properties = ctx.importEvents && ctx.propertiesBudget > 0;
          const cutoff = (share: number) => new Date(runStarted + Math.floor(budget * share));
          const pageviewsBefore = stats.pageviews ?? 0;
          await runPhase(ctx, "data", cutoff(0.6), async (phase) => {
            await verifyConnector(phase);
            // A history copy brings everything, so clipped campaign tags are
            // recovered in full. The request gate still protects the service.
            await syncData(options.historyCopy ? { ...phase, recoverCampaigns: true } : phase);
          });
          stats.importedPageviews = (stats.pageviews ?? 0) - pageviewsBefore;
          await runPhase(ctx, "checks", cutoff(properties ? 0.75 : 0.8), async (phase) => {
            if (await resumeChecks(phase, false)) await syncChecksStream(phase);
          });
          await runPhase(ctx, "repairs", properties ? cutoff(0.9) : ctx.deadline, async (phase) => {
            if ((await resumeChecks(phase, true)) && options.historyCopy)
              await recoverDeferredCampaigns(phase);
          });
          if (timeLeft() && ctx.importEvents) {
            const started = performance.now();
            try {
              await syncProperties(ctx);
            } finally {
              addPhaseTime(stats, "properties", performance.now() - started);
            }
          }
          if (!timeLeft()) stats.more = true;
        }

        stats.requests = requestsSoFar();
        // After counting requests, so a turn's request count shows real work only.
        if (!options.reimport)
          stats.sourcePageviewsLeft = stats.dataCaughtUp ? 0 : await servicePageviewsLeft(ctx);
        await saveCooldown(null);
        stats.dataCursor = iso(await getCursor(db, connectorId, "data"));
        if (ctx.importEvents)
          stats.pendingProperties = await countPendingPropertyEvents(
            db,
            connectorId,
            propertiesSince(ctx),
          );
      });
      const status = stats.more ? "partial" : "success";
      await db
        .update(syncRuns)
        .set({ status, finishedAt: now(), stats })
        .where(eq(syncRuns.id, run.id));
      return { status, runId: run.id, stats };
    } catch (error) {
      stats.requests = requestsSoFar();
      await saveCooldown(error);
      const message = describeError(error, service);
      // Hitting the time limit mid-request is not a failure: the cursor keeps the progress.
      if (abort.signal.aborted && /time limit/i.test(String(abort.signal.reason))) {
        stats.more = true;
        await db
          .update(syncRuns)
          .set({ status: "partial", finishedAt: now(), stats })
          .where(eq(syncRuns.id, run.id));
        return { status: "partial", runId: run.id, stats };
      }
      await db
        .update(syncRuns)
        .set({ status: "failed", finishedAt: now(), stats, error: message.slice(0, 1000) })
        .where(eq(syncRuns.id, run.id));
      return {
        status: "failed",
        runId: run.id,
        stats,
        error: message,
        permanent: isPermanentFailure(error),
      };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (connectorHeld)
      await lockConn`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0))`.catch(
        () => {},
      );
    if (maintenanceHeld)
      await lockConn`select pg_advisory_unlock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0))`.catch(
        () => {},
      );
    lockConn.release();
  }
}

interface RunCtx {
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

const add = (stats: SyncRunStats, key: keyof SyncRunStats, n: number) => {
  (stats as Record<string, number>)[key] = ((stats[key] as number | undefined) ?? 0) + n;
};

function windowCheckpoint(db: Database, connectorId: string, scope: string) {
  const lane = and(eq(syncWindowWork.connectorId, connectorId), eq(syncWindowWork.scope, scope));
  const work: NonNullable<ConnectorContext["windowWork"]> = {
    async load<T>(key: string) {
      const [row] = await db
        .select({ value: syncWindowWork.value })
        .from(syncWindowWork)
        .where(and(lane, eq(syncWindowWork.key, key)));
      return row ? (JSON.parse(row.value.encoded) as T) : undefined;
    },
    async save(key, checkpoint, forgetPrefix) {
      // Encoding as text inside JSONB preserves escaped NULs and lone surrogates
      // until the connector can validate and sanitize individual rows.
      const value = { encoded: JSON.stringify(checkpoint) };
      await db.transaction(async (tx) => {
        if (forgetPrefix !== undefined)
          await tx
            .delete(syncWindowWork)
            .where(and(lane, like(syncWindowWork.key, `${forgetPrefix}%`)));
        await tx
          .insert(syncWindowWork)
          .values({ connectorId, scope, key, value })
          .onConflictDoUpdate({
            target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
            set: { value },
          });
      });
    },
  };
  return { lane, work };
}

/** Reserve before calling Umami so a crash cannot reset the automatic limit. */
async function reserveCampaignRequest(ctx: RunCtx, days: readonly string[]) {
  const connectorId = ctx.target.connectorId;
  const scope = "campaign-budget";
  const now = ctx.now().getTime();
  const rollingKey = "rolling";
  await ctx.conn.db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(syncWindowWork)
      .where(
        and(
          eq(syncWindowWork.connectorId, connectorId),
          eq(syncWindowWork.scope, scope),
          inArray(syncWindowWork.key, [rollingKey, ...days]),
        ),
      );
    const values = new Map(rows.map((r) => [r.key, r.value.encoded]));
    const recent = (JSON.parse(values.get(rollingKey) ?? "[]") as number[]).filter(
      (at) => at > now - DAY,
    );
    if (recent.length >= CAMPAIGN_ROLLING_REQUESTS)
      throw new CampaignBudgetExceeded(
        `The connector used its ${CAMPAIGN_ROLLING_REQUESTS} automatic campaign recovery requests in the last 24 hours`,
      );
    const counts = days.map((day) => {
      const count = Number(values.get(day) ?? 0);
      if (count >= CAMPAIGN_DAY_REQUESTS)
        throw new CampaignBudgetExceeded(
          `The connector used its ${CAMPAIGN_DAY_REQUESTS} automatic campaign recovery requests for ${day}`,
        );
      return { key: day, checkpoint: count + 1 };
    });
    for (const { key, checkpoint } of [
      ...counts,
      { key: rollingKey, checkpoint: [...recent, now] },
    ]) {
      await tx
        .insert(syncWindowWork)
        .values({
          connectorId,
          scope,
          key,
          value: { encoded: JSON.stringify(checkpoint) },
        })
        .onConflictDoUpdate({
          target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
          set: { value: sql`excluded.value` },
        });
    }
  });
}

/**
 * Reads [from, to) window by window and stores it. With `moveCursor`, each
 * window is saved together with the data cursor (regular syncs); without it,
 * the range is only re-read (repairs). Returns false if time ran out.
 */
async function importRange(
  ctx: RunCtx,
  from: Date,
  to: Date,
  moveCursor: boolean,
  repairDay?: string,
  scope = moveCursor ? "data" : repairDay ? `repair:${repairDay}` : "overlap",
): Promise<boolean> {
  const { conn, connector, target, stats } = ctx;
  let windowMs = ctx.maxWindowMs;
  const { lane, work } = windowCheckpoint(conn.db, target.connectorId, scope);
  let pinned = await work.load<{ from: string; to: string }>("range");
  // Never bring back rows of days raw retention saved as totals and removed.
  const floor = ctx.rawFloor?.at;
  if (floor) {
    if (pinned && new Date(pinned.from) < floor) {
      await conn.db.delete(syncWindowWork).where(lane);
      pinned = undefined;
    }
    if (from < floor) from = floor;
  }
  // The overlap start and moving range end can change while a window is in progress.
  // Finish the pinned window before scheduling another request for this lane.
  while (pinned || from < to) {
    if (!ctx.timeLeft()) {
      stats.more = true;
      return false;
    }
    const start = pinned ? new Date(pinned.from) : from;
    const end = pinned
      ? new Date(pinned.to)
      : new Date(
          Math.min(from.getTime() + windowMs, to.getTime(), floorTo(from, DAY).getTime() + DAY),
        );
    if (!pinned) await work.save("range", { from: start.toISOString(), to: end.toISOString() });
    let batch: Awaited<ReturnType<AnalyticsConnector["readWindow"]>>;
    try {
      batch = await connector.readWindow(start, end, {
        ...ctx,
        windowWork: work,
        reserveCampaignRequest: (days) => reserveCampaignRequest(ctx, days),
      });
    } catch (error) {
      const span = end.getTime() - start.getTime();
      if (error instanceof WindowTooLargeError && span > error.minimumWindowMs) {
        windowMs = Math.max(error.minimumWindowMs, Math.floor(span / 2));
        pinned = {
          from: start.toISOString(),
          to: new Date(start.getTime() + windowMs).toISOString(),
        };
        // Replace the rejected probe and pin its smaller range in the same transaction.
        await work.save("range", pinned, "");
        continue;
      }
      if (ctx.signal.aborted) throw error;
      if (isPermanentFailure(error)) await conn.db.delete(syncWindowWork).where(lane);
      throw new SyncStepError(`Reading ${windowText(start, end)}`, error);
    }

    let counts: Awaited<ReturnType<typeof ingestBatch>>;
    let rejected = 0;
    try {
      ({ counts, rejected } = await conn.db.transaction(async (tx) => {
        const counts = await ingestBatch(tx, target, batch);
        const rejected = await saveRejects(tx, target.connectorId, batch.rejected);
        await tx.delete(syncWindowWork).where(lane);
        if (moveCursor) await setCursor(tx, target.connectorId, "data", end);
        if (repairDay) {
          await markPropertiesPending(ctx, start, end, tx);
          await tx
            .update(syncChecks)
            .set({ repairCursor: end })
            .where(
              and(eq(syncChecks.connectorId, target.connectorId), eq(syncChecks.day, repairDay)),
            );
        }
        return { counts, rejected };
      }));
    } catch (error) {
      throw new SyncStepError(`Saving ${windowText(start, end)}`, error);
    }

    add(stats, "windows", 1);
    add(stats, "pageviews", counts.pageviews);
    add(stats, "events", counts.events);
    add(stats, "visits", counts.visits);
    add(stats, "visitors", counts.visitors);
    add(stats, "requests", batch.requests);
    add(stats, "rejected", rejected);
    ctx.log(
      `${start.toISOString()} → ${end.toISOString()}: ${counts.pageviews} pageviews, ${counts.events} events${rejected ? `, ${rejected} rows set aside` : ""}`,
    );

    // Grow small windows again, up to the maximum.
    if (pinned) windowMs = Math.min(windowMs, end.getTime() - start.getTime());
    if (batch.pageviews.length + batch.events.length < 10_000)
      windowMs = Math.min(ctx.maxWindowMs, windowMs * 2);
    // A resumed overlap could be wholly before the current range, or overlap it.
    if (start <= from && end > from) from = end;
    else if (!pinned) from = end;
    pinned = undefined;
  }
  return true;
}

/** Pageviews and events, from the cursor (minus overlap) to now. */
async function syncData(ctx: RunCtx) {
  const { db } = ctx.conn;
  const cursor = await getCursor(db, ctx.target.connectorId, "data");
  let from: Date;
  if (cursor) {
    // New data first, so the cursor always moves forward even when a run has
    // little time. Then re-read the overlap before the old cursor for late rows.
    if (!(await importRange(ctx, cursor, ctx.now(), true))) return;
    ctx.stats.dataCaughtUp = true;
    await importRange(ctx, new Date(cursor.getTime() - ctx.overlapMs), cursor, false);
    return;
  } else {
    let start: Date | null;
    try {
      start = await ctx.connector.dataStart(ctx);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      throw new SyncStepError(`Finding where ${ctx.service}'s data starts`, error);
    }
    if (!start) {
      ctx.log(`${ctx.service} has no data yet.`);
      ctx.stats.dataCaughtUp = true;
      return;
    }
    from = floorTo(start, MINUTE);
    await setCursor(db, ctx.target.connectorId, "checks", floorTo(start, DAY));
    ctx.log(`First import: reading history from ${from.toISOString()}.`);
  }
  if (await importRange(ctx, from, ctx.now(), true)) ctx.stats.dataCaughtUp = true;
}

/** Event properties: two requests at once, up to four once the endpoint answers, fewer after failures. */
async function syncProperties(ctx: RunCtx) {
  const { conn, connector, target, stats, signal } = ctx;
  const since = propertiesSince(ctx);
  type PendingEvent = Awaited<ReturnType<typeof pendingPropertyEvents>>[number];
  const failures: { event: PendingEvent; rejected: RejectedRecord[] }[] = [];
  let healthy = false;
  let consecutiveFailures = 0;
  const outage = () =>
    new PragnaticsError(
      "Umami event properties are temporarily unavailable. Failed events remain pending.",
    );
  const saveAside = async (tx: Tx, event: PendingEvent, rejected: RejectedRecord[]) => {
    await tx
      .update(events)
      .set({ propertiesFetchedAt: sql`now()` })
      .where(and(eq(events.id, event.id), eq(events.occurredAt, event.occurredAt)));
    return saveRejects(tx, target.connectorId, rejected);
  };

  let budget = ctx.propertiesBudget;
  const started = performance.now();
  while ((budget > 0 || (!healthy && failures.length > 0)) && ctx.timeLeft()) {
    const diagnosticBudget = !healthy && failures.length > 0 ? 3 - failures.length : 0;
    const pending = await pendingPropertyEvents(
      conn.db,
      target.connectorId,
      since,
      Math.min(Math.max(budget, diagnosticBudget) + failures.length, 300),
    );
    const untried = pending.filter(
      (event) => !failures.some((failure) => failure.event.id === event.id),
    );
    if (untried.length === 0) break;
    for (let offset = 0; offset < untried.length; ) {
      if (!ctx.timeLeft()) {
        stats.more = true;
        return;
      }
      // The connector's client paces all HTTP attempts, including these lookups.
      // Two at once until the endpoint answers in this run, then up to four (the
      // gate's limit). Fewer after a failure, so a down endpoint gets at most
      // three requests in a row before the run stops.
      const size = healthy && consecutiveFailures === 0 ? 4 : Math.min(2, 3 - consecutiveFailures);
      const group = untried.slice(offset, offset + size);
      const settled = await Promise.allSettled(
        group.map((event) => connector.readEventProperties(event.sourceEventId, ctx)),
      );
      add(stats, "requests", group.length);
      const throttle = settled.find(
        (r) =>
          r.status === "rejected" &&
          r.reason instanceof HttpError &&
          (r.reason.status === 429 || r.reason.status === 503 || r.reason.retryAfter !== null),
      );
      const error = throttle?.status === "rejected" ? (throttle.reason as HttpError) : null;
      if (error) throw error;
      const saved = await conn.db.transaction(async (tx) => {
        let properties = 0;
        let rejected = 0;
        let processed = 0;
        for (const [index, event] of group.entries()) {
          const result = settled[index];
          if (!result) throw new PragnaticsError("Missing event properties response");
          if (result.status === "fulfilled") {
            const { properties: values, rejected: invalid } = result.value;
            if (invalid.length > 0 && values.length === 0) {
              consecutiveFailures++;
              failures.push({ event, rejected: invalid });
              if (consecutiveFailures >= 3) break;
              continue;
            }
            consecutiveFailures = 0;
            healthy = true;
            for (const failure of failures.splice(0)) {
              rejected += await saveAside(tx, failure.event, failure.rejected);
              processed++;
            }
            properties += await ingestEventProperties(
              tx,
              target,
              event,
              values,
              invalid.length > 0 ? "merge" : "replace",
            );
            rejected += await saveRejects(tx, target.connectorId, invalid);
            processed++;
            continue;
          }
          const error: unknown = result.reason;
          if (signal.aborted && !(error instanceof HttpError)) continue;
          if (!(error instanceof HttpError) || ![404, 500].includes(error.status)) throw error;
          consecutiveFailures++;
          failures.push({
            event,
            rejected: [
              {
                kind: "properties",
                sourceId: event.sourceEventId,
                reason: describeError(error).slice(0, 300),
                raw: null,
              },
            ],
          });
          if (consecutiveFailures >= 3) break;
        }
        return { properties, rejected, processed };
      });
      add(stats, "properties", saved.properties);
      add(stats, "rejected", saved.rejected);
      add(stats, "propertyEventsProcessed", saved.processed);
      stats.propertyEventsPerSecond =
        (stats.propertyEventsProcessed ?? 0) / Math.max((performance.now() - started) / 1000, 0.5);
      if (consecutiveFailures >= 3) throw outage();
      offset += group.length;
      budget -= group.length;
    }
  }
  if (failures.length > 0 && !healthy && ctx.timeLeft()) {
    // If only failed events remain in the queue, one previously imported event
    // can prove the endpoint is still healthy for a different event.
    const [sample] = await conn.db
      .select({ id: events.sourceEventId })
      .from(events)
      .where(
        and(
          eq(events.connectorId, target.connectorId),
          isNotNull(events.propertiesFetchedAt),
          sql`exists (select 1 from event_properties p where p.event_id = events.id
          and p.occurred_at = events.occurred_at)`,
        ),
      )
      .orderBy(desc(events.occurredAt))
      .limit(1);
    if (sample) {
      add(stats, "requests", 1);
      try {
        const result = await connector.readEventProperties(sample.id, ctx);
        healthy = result.rejected.length === 0 || result.properties.length > 0;
      } catch (error) {
        if (!(error instanceof HttpError) || ![404, 500].includes(error.status)) throw error;
      }
    }
  }
  if (failures.length > 0) {
    if (!healthy) throw outage();
    const rejected = await conn.db.transaction(async (tx) => {
      let count = 0;
      for (const { event, rejected } of failures) count += await saveAside(tx, event, rejected);
      return count;
    });
    add(stats, "rejected", rejected);
    add(stats, "propertyEventsProcessed", failures.length);
  }
  // Budget or time used up: more is waiting if any event still is.
  const left = await pendingPropertyEvents(conn.db, target.connectorId, since, 1);
  if (left.length > 0) stats.more = true;
}

const propertiesSince = (ctx: RunCtx) =>
  ctx.propertiesDays === undefined
    ? null
    : floorTo(new Date(ctx.now().getTime() - ctx.propertiesDays * DAY), HOUR);

/** Most automatic re-imports of one day. After that it stays a mismatch for a person to look at. */
const MAX_AUTO_REPAIRS = 2;
/** Wait before trying a failed repair again (the service may still be catching up). */
const REPAIR_RETRY_MS = 6 * HOUR;
/** Recent complete days that are checked again, for rows that arrive late. */
const RECHECK_DAYS = 3;

const MAX_COMPARISON_INTERRUPTION_STREAK = 3;
const EMPTY_TOTALS: Totals = { pageviews: 0, visits: 0, visitors: 0 };

type PhaseName = keyof NonNullable<SyncRunStats["phaseMs"]>;

function addPhaseTime(stats: SyncRunStats, name: PhaseName, ms: number) {
  stats.phaseMs ??= {};
  stats.phaseMs[name] = Math.round((stats.phaseMs[name] ?? 0) + ms);
}

/**
 * Pageviews the service has after the data cursor, for the history copy's estimate.
 * Runs after the phases, so it gets its own short time limit. Returns
 * undefined when the service cannot answer in time; the estimate then waits
 * for the next turn.
 */
async function servicePageviewsLeft(ctx: RunCtx): Promise<number | undefined> {
  const cursor = await getCursor(ctx.conn.db, ctx.target.connectorId, "data");
  if (!cursor) return undefined;
  const end = ctx.now();
  if (cursor >= end) return 0;
  try {
    const totals = await ctx.connector.readTotals(cursor, end, {
      signal: AbortSignal.timeout(60_000),
      onRetry: ctx.onRetry,
    });
    return totals.pageviews;
  } catch (error) {
    ctx.log(`Could not read ${ctx.service}'s remaining pageviews: ${describeError(error)}`);
    return undefined;
  }
}

/** Unused time flows to the next phase. A phase timer never cancels another phase. */
async function runPhase(
  ctx: RunCtx,
  name: PhaseName,
  deadline: Date,
  work: (ctx: RunCtx) => Promise<void>,
) {
  const budget = deadline.getTime() - ctx.now().getTime();
  if (budget <= 0 || !ctx.timeLeft()) {
    ctx.stats.more = true;
    return;
  }
  const started = performance.now();
  const abort = new AbortController();
  const timer = setTimeout(
    () => abort.abort(new PragnaticsError("Sync phase time limit reached")),
    budget,
  );
  const signal = AbortSignal.any([ctx.signal, abort.signal]);
  try {
    await work({
      ...ctx,
      deadline,
      signal,
      timeLeft: () => !signal.aborted && ctx.now() < deadline,
    });
  } catch (error) {
    if (!abort.signal.aborted || ctx.signal.aborted) throw error;
    ctx.stats.more = true;
  } finally {
    clearTimeout(timer);
    addPhaseTime(ctx.stats, name, performance.now() - started);
  }
}

/** Compare one day, optionally re-importing it before a second, independent comparison. */
async function checkDay(
  ctx: RunCtx,
  day: Date,
  options: {
    advance?: boolean;
    manual?: boolean;
    recoverCampaigns?: boolean;
    repairing?: boolean;
  } = {},
) {
  const { conn, connector, stats } = ctx;
  const { db } = conn;
  const { connectorId } = ctx.target;
  const end = new Date(day.getTime() + DAY);
  const dayText = day.toISOString().slice(0, 10);
  const key = and(eq(syncChecks.connectorId, connectorId), eq(syncChecks.day, dayText));
  const staged = and(
    eq(syncCheckValues.connectorId, connectorId),
    eq(syncCheckValues.day, dayText),
  );
  const [check] = await db.select().from(syncChecks).where(key);
  let repairs = check?.details ? check.repairs : 0;
  let cursor = check?.repairCursor ?? null;
  if (
    !options.manual &&
    (check?.recoverCampaigns || (cursor && options.advance && !options.repairing))
  ) {
    if (options.advance) await setCursor(db, connectorId, "checks", end);
    return true;
  }

  const finish = async (
    result: {
      pragnatics: Totals;
      source: Totals;
      status: schema.SyncCheckStatus;
      details: schema.CheckDifference[];
      differenceCount: number | null;
      reason: string | null;
    },
    repairCursor: Date | null = null,
  ) => {
    await db.transaction(async (tx) => {
      await tx.delete(syncCheckValues).where(staged);
      await tx
        .update(syncChecks)
        .set({
          ...result,
          repairs,
          repairCursor,
          comparison: null,
          recoverCampaigns: false,
          checkedAt: sql`now()`,
        })
        .where(key);
      if (options.advance) await setCursor(tx, connectorId, "checks", end);
    });
    if (!repairCursor) {
      add(stats, "checkedDays", 1);
      if (result.status !== "match") {
        add(stats, "mismatchedDays", 1);
        ctx.log(
          `Check ${dayText}: ${result.reason ?? `${result.status} (${result.differenceCount} differences)`}`,
        );
      }
    }
  };

  if (
    check?.status === "incomplete" &&
    check.differenceCount !== 0 &&
    !check.comparison &&
    !cursor &&
    !options.manual
  ) {
    if (options.advance) await setCursor(db, connectorId, "checks", end);
    return true;
  }

  const incomplete = async (reason: string, totals?: Totals, campaignReason?: string | null) => {
    await finish({
      // An Umami connector's checks always hold Umami totals.
      pragnatics: (check?.pragnatics as Totals | undefined) ?? EMPTY_TOTALS,
      source: totals ?? (check?.source as Totals | undefined) ?? EMPTY_TOTALS,
      status: "incomplete",
      details: [],
      differenceCount: null,
      reason: `${reason} ${campaignReason ?? `Use pnpm cli reimport --connector ${connectorId} --from ${dayText} to retry.`}`,
    });
  };

  const compare = async (saved: typeof syncChecks.$inferSelect.comparison) => {
    const progress = saved ?? {
      metric: 0,
      scopes: [[]],
      pages: 0,
      totalPages: 0,
      interruptions: 0,
    };
    const types = connector.checkBreakdowns ?? [];
    const campaigns = await deferredCampaigns(db, connectorId, day, end);
    const reason = campaigns?.visits
      ? `${campaigns.visits} visits have clipped queries with unverified campaign tags. ${campaigns.reason}. Run pnpm cli reimport --connector ${connectorId} --from ${dayText} --recover-campaigns.`
      : null;
    const comparedTypes = reason ? types.filter((type) => !type.startsWith("utm")) : types;

    const checkpoint = () => db.update(syncChecks).set({ comparison: progress }).where(key);
    try {
      while (ctx.timeLeft()) {
        if (progress.interruptions >= MAX_COMPARISON_INTERRUPTION_STREAK) {
          await incomplete(
            "Day check stopped after three attempts without another completed comparison step.",
            progress.totals,
            reason,
          );
          return "finished";
        }
        progress.interruptions++;
        await checkpoint();

        if (!progress.totals) {
          add(stats, "requests", 1);
          progress.totals = await connector.readTotals(day, end, ctx);
        } else {
          const metric = comparedTypes[progress.metric];
          if (!metric) {
            const local = await db.transaction(async (tx) => {
              const ms = Math.max(1, ctx.deadline.getTime() - ctx.now().getTime());
              await tx.execute(sql`select set_config('statement_timeout', ${String(ms)}, true)`);
              return compareDayMetrics(
                tx,
                connectorId,
                day,
                end,
                comparedTypes,
                progress.totals as Totals,
              );
            });
            const { pragnatics, differenceCount, serviceHigher, serviceActivityHigher, details } =
              local;
            const status = checkStatus(
              pragnatics,
              progress.totals,
              differenceCount,
              serviceHigher,
              serviceActivityHigher,
            );
            return {
              pragnatics,
              source: progress.totals,
              status: reason && status === "match" ? ("incomplete" as const) : status,
              details,
              differenceCount,
              reason,
            };
          }
          const totalPages = progress.totalPages ?? progress.pages;
          if (progress.pages >= MAX_METRIC_REQUESTS || totalPages >= MAX_DAY_METRIC_REQUESTS) {
            await incomplete(
              `Day check reached the ${ctx.service} request limit while reading ${metric} (${MAX_METRIC_REQUESTS} per breakdown, ${MAX_DAY_METRIC_REQUESTS} breakdown requests per comparison).`,
              progress.totals,
              reason,
            );
            return "finished";
          }
          if (!connector.readBreakdown)
            throw new ServiceFormatError("Connector has no breakdown reader");
          const scope = progress.scopes.at(-1);
          if (!scope) throw new PragnaticsError(`Missing comparison scope for ${metric}`);
          add(stats, "requests", 1);
          const rows = await connector.readBreakdown(metric, day, end, scope, ctx);
          const values = rows.filter(({ value }) => value !== "");
          const keys = values.map(({ value }) => value);
          if (
            rows.length > METRIC_PAGE_SIZE + 1 ||
            keys.some((value) => value.includes("\u0000")) ||
            !scopeContains(scope, keys)
          ) {
            await incomplete(
              `Day check received an invalid ${metric} partition from ${ctx.service}.`,
              progress.totals,
              reason,
            );
            return "finished";
          }
          if (new Set(keys).size !== keys.length) throw new RepeatedMetricValue(metric);
          progress.pages++;
          progress.totalPages = totalPages + 1;
          progress.interruptions = 0;
          progress.scopes.pop();
          if (rows.length > METRIC_PAGE_SIZE) {
            const split = splitMetricScope(scope, keys);
            if (!split) {
              await incomplete(
                `Pragnatics could not split the ${metric} breakdown into smaller ${ctx.service} requests.`,
                progress.totals,
                reason,
              );
              return "finished";
            }
            progress.scopes.push(split[1], split[0]);
            await checkpoint();
            continue;
          }
          if (!progress.scopes.length) {
            progress.metric++;
            progress.pages = 0;
            progress.scopes = [[]];
          }
          await db.transaction(async (tx) => {
            if (values.length) {
              const added = await tx
                .insert(syncCheckValues)
                .values(values.map((row) => ({ connectorId, day: dayText, metric, ...row })))
                .onConflictDoNothing()
                .returning({ value: syncCheckValues.value });
              if (added.length !== values.length) throw new RepeatedMetricValue(metric);
            }
            await tx.update(syncChecks).set({ comparison: progress }).where(key);
          });
          continue;
        }

        progress.interruptions = 0;
        await checkpoint();
      }
      stats.more = true;
      return "pending";
    } catch (error) {
      if (error instanceof RepeatedMetricValue) {
        await incomplete(error.message, progress.totals, reason);
        return "finished";
      }
      if (ctx.signal.aborted) throw error;
      if (causeChain(error).some((cause) => (cause as { code?: string }).code === "57014")) {
        stats.more = true;
        return "pending";
      }
      throw new SyncStepError(`Checking ${dayText}`, error);
    }
  };

  if (!check) {
    await db.insert(syncChecks).values({
      connectorId,
      day: dayText,
      pragnatics: EMPTY_TOTALS,
      source: EMPTY_TOTALS,
      status: "incomplete",
      details: [],
      reason: "Day check in progress.",
      comparison: { metric: 0, scopes: [[]], pages: 0, interruptions: 0 },
    });
  }
  const startManual =
    options.manual && (!cursor || (options.recoverCampaigns && !check?.recoverCampaigns));
  if (startManual) {
    repairs++;
    cursor = day;
    await db.transaction(async (tx) => {
      await tx.delete(syncCheckValues).where(staged);
      await tx
        .update(syncChecks)
        .set({
          repairs,
          repairCursor: day,
          comparison: null,
          recoverCampaigns: !!options.recoverCampaigns,
        })
        .where(key);
      // A deliberate recovery must read the whole day with the override.
      if (options.recoverCampaigns)
        await tx
          .delete(syncWindowWork)
          .where(
            and(
              eq(syncWindowWork.connectorId, connectorId),
              eq(syncWindowWork.scope, `repair:${dayText}`),
            ),
          );
    });
  }
  if (!cursor) {
    const result = await compare(check?.comparison ?? null);
    if (result === "finished") return true;
    if (result === "pending") return false;
    if (result.status === "mismatch" && repairs < MAX_AUTO_REPAIRS) {
      repairs++;
      await finish(result, day);
    } else {
      await finish(result);
    }
    return true;
  }
  const recoverCampaigns = options.recoverCampaigns || check?.recoverCampaigns;
  if (recoverCampaigns && !options.recoverCampaigns) {
    throw new PragnaticsError(
      `Campaign recovery is already in progress. Run pnpm cli reimport --connector ${connectorId} --from ${dayText} --recover-campaigns.`,
    );
  }
  if (cursor < end) {
    ctx.log(`Check ${dayText}: re-importing from ${cursor.toISOString()}.`);
    if (!(await importRange({ ...ctx, recoverCampaigns }, cursor, end, false, dayText)))
      return false;
  }
  // Fresh repair comparisons start independently of the pre-repair snapshot.
  const result = await compare(startManual ? null : (check?.comparison ?? null));
  if (result === "finished") return true;
  if (result === "pending") return false;
  await finish(result);
  add(stats, "repairedDays", 1);
  return true;
}

/**
 * The first UTC day whose rows are all kept (checks and repairs are UTC days),
 * or undefined when raw retention removed nothing.
 */
function checkFloor(ctx: RunCtx) {
  const at = ctx.rawFloor?.at;
  return at ? new Date(Math.ceil(at.getTime() / DAY) * DAY) : undefined;
}

/** Check rows of days whose raw rows are kept (all, when retention removed nothing). */
function keptDays(floor: { day: string; at?: Date } | null | undefined) {
  if (!floor) return undefined;
  const at = floor.at ?? new Date(`${floor.day}T00:00:00Z`);
  return gte(
    syncChecks.day,
    new Date(Math.ceil(at.getTime() / DAY) * DAY).toISOString().slice(0, 10),
  );
}

class RepeatedMetricValue extends PragnaticsError {
  constructor(metric: string) {
    super(`Umami repeated a ${metric} value in a partitioned breakdown.`);
  }
}

/**
 * After a re-import: fetch the properties of those events again (the
 * properties step does it, within its budget). Also retries set-aside ones.
 */
/**
 * After a re-import, retry the properties of events that were set aside. New
 * events already wait for theirs, and Umami never changes stored event
 * properties, so events that have them are not fetched again.
 */
async function markPropertiesPending(ctx: RunCtx, from: Date, to: Date, tx: Tx = ctx.conn.db) {
  if (!ctx.importEvents) return;
  const since = propertiesSince(ctx);
  const setAside = tx
    .select({ id: syncRejects.sourceId })
    .from(syncRejects)
    .where(
      and(eq(syncRejects.connectorId, ctx.target.connectorId), eq(syncRejects.kind, "properties")),
    );
  await tx
    .update(events)
    .set({ propertiesFetchedAt: null })
    .where(
      and(
        eq(events.connectorId, ctx.target.connectorId),
        eq(events.hasProperties, true),
        inArray(events.sourceEventId, setAside),
        // Only events inside the properties period: older ones keep what they
        // have, as the setting says (otherwise they would wait forever).
        gte(events.occurredAt, since && since > from ? since : from),
        lt(events.occurredAt, to),
      ),
    );
}

async function resumeChecks(ctx: RunCtx, repairing: boolean) {
  const { db } = ctx.conn;
  const { connectorId } = ctx.target;
  while (ctx.timeLeft()) {
    const repairs = await db
      .select({ day: syncChecks.day })
      .from(syncChecks)
      .where(
        and(
          eq(syncChecks.connectorId, connectorId),
          eq(syncChecks.recoverCampaigns, false),
          keptDays(ctx.rawFloor),
          repairing
            ? isNotNull(syncChecks.repairCursor)
            : and(isNull(syncChecks.repairCursor), isNotNull(syncChecks.comparison)),
        ),
      )
      .orderBy(syncChecks.day)
      .limit(5);
    if (!repairs.length) return true;
    for (const row of repairs) {
      if (!ctx.timeLeft()) break;
      const day = new Date(`${row.day}T00:00:00Z`);
      const cursor = await getCursor(db, connectorId, "checks");
      if (!(await checkDay(ctx, day, { advance: cursor?.getTime() === day.getTime(), repairing })))
        return false;
    }
  }
  ctx.stats.more = true;
  return false;
}

/** Compares each complete UTC day with the service, and retries earlier failed repairs. */
async function syncChecksStream(ctx: RunCtx) {
  const { db } = ctx.conn;
  const { connectorId } = ctx.target;
  const dataCursor = await getCursor(db, connectorId, "data");
  if (!dataCursor) return;
  const lastCompleteDay = floorTo(new Date(dataCursor.getTime() - ctx.overlapMs), DAY);
  let day: Date | null = await getCursor(db, connectorId, "checks");
  if (!day) {
    const [first] = await db.execute<{ at: Date | null }>(sql`
      select least(
        (select min(viewed_at) from ${pageviews} where connector_id = ${connectorId}),
        (select min(occurred_at) from ${events} where connector_id = ${connectorId}),
        (select min(day)::timestamp at time zone 'UTC' from ${syncChecks} where connector_id = ${connectorId})
      ) as at
    `);
    if (!first?.at) return;
    day = floorTo(new Date(first.at), DAY);
    await setCursor(db, connectorId, "checks", day);
  }
  // Days raw retention removed have no rows to check.
  const floor = checkFloor(ctx);
  if (floor && day < floor) {
    day = floor;
    await setCursor(db, connectorId, "checks", day);
  }

  while (day < lastCompleteDay) {
    if (!ctx.timeLeft()) {
      ctx.stats.more = true;
      return;
    }
    if (!(await checkDay(ctx, day, { advance: true }))) return;
    day = new Date(day.getTime() + DAY);
  }

  // Check again, hours apart: the last few days (rows can arrive late, after
  // a day was first checked) and earlier mismatches not yet repaired.
  const recent = new Date(lastCompleteDay.getTime() - RECHECK_DAYS * DAY)
    .toISOString()
    .slice(0, 10);
  const retry = await db
    .select({ day: syncChecks.day, repairs: syncChecks.repairs })
    .from(syncChecks)
    .where(
      and(
        eq(syncChecks.connectorId, connectorId),
        isNotNull(syncChecks.details),
        or(ne(syncChecks.status, "incomplete"), eq(syncChecks.differenceCount, 0)),
        isNull(syncChecks.repairCursor),
        isNull(syncChecks.comparison),
        lt(syncChecks.checkedAt, new Date(ctx.now().getTime() - REPAIR_RETRY_MS)),
        keptDays(ctx.rawFloor),
        or(
          // Every status: a service can lose data and later receive late rows.
          gte(syncChecks.day, recent),
          and(eq(syncChecks.status, "mismatch"), lt(syncChecks.repairs, MAX_AUTO_REPAIRS)),
        ),
      ),
    )
    .orderBy(syncChecks.day)
    .limit(5);
  for (const row of retry) {
    if (!ctx.timeLeft()) {
      ctx.stats.more = true;
      return;
    }
    const day = new Date(`${row.day}T00:00:00Z`);
    if (!(await checkDay(ctx, day))) return;
  }
}

/**
 * Days with check work still open: a comparison or repair in progress, or
 * campaign tags that automatic limits left unverified.
 */
export async function openCheckDays(db: Database, connectorId: string) {
  const floor = await rawFloor(db, connectorId);
  return db.$count(
    syncChecks,
    and(
      eq(syncChecks.connectorId, connectorId),
      keptDays(floor),
      or(
        isNotNull(syncChecks.repairCursor),
        isNotNull(syncChecks.comparison),
        eq(syncChecks.recoverCampaigns, true),
        like(syncChecks.reason, "%unverified campaign tags%"),
      ),
    ),
  );
}

/**
 * Days with campaign tags that automatic limits left unverified, or whose
 * deliberate recovery is in progress. A history copy recovers them.
 */
export function unverifiedCampaignDays(
  db: Database,
  connectorId: string,
  limit?: number,
  floor?: { day: string } | null,
) {
  const query = db
    .select({ day: syncChecks.day })
    .from(syncChecks)
    .where(
      and(
        eq(syncChecks.connectorId, connectorId),
        keptDays(floor),
        or(
          eq(syncChecks.recoverCampaigns, true),
          like(syncChecks.reason, "%unverified campaign tags%"),
        ),
      ),
    )
    .orderBy(syncChecks.day);
  return limit ? query.limit(limit) : query;
}

async function recoverDeferredCampaigns(ctx: RunCtx) {
  while (ctx.timeLeft()) {
    const days = await unverifiedCampaignDays(ctx.conn.db, ctx.target.connectorId, 5, ctx.rawFloor);
    if (!days.length) return;
    for (const { day } of days) {
      if (!ctx.timeLeft()) return;
      ctx.log(`Recovering clipped campaign tags for ${day}.`);
      const done = await checkDay(ctx, new Date(`${day}T00:00:00Z`), {
        manual: true,
        recoverCampaigns: true,
      });
      if (!done) return;
    }
  }
}

/** Manual repair: re-import whole UTC days, then check each one again. */
async function reimportDays(
  ctx: RunCtx,
  { from, to, recoverCampaigns }: NonNullable<SyncOptions["reimport"]>,
) {
  let start = floorTo(from, DAY);
  const end = new Date(Math.min(Math.ceil(to.getTime() / DAY) * DAY, ctx.now().getTime()));
  const floor = checkFloor(ctx);
  if (floor && start < floor) {
    ctx.log(
      `Raw rows before ${floor.toISOString().slice(0, 10)} were saved as daily totals and removed (raw data retention): they are not imported again.`,
    );
    start = floor;
  }
  ctx.log(`Re-importing ${start.toISOString()} → ${end.toISOString()}.`);
  const lastComplete = floorTo(ctx.now(), DAY);
  if (recoverCampaigns && end > lastComplete)
    throw new PragnaticsError(
      "Campaign recovery requires complete UTC days. Retry after the day ends.",
    );
  for (let day = start; day < end; day = new Date(day.getTime() + DAY)) {
    if (!ctx.timeLeft()) {
      ctx.stats.more = true;
      return;
    }
    if (day >= lastComplete) {
      if (await importRange(ctx, day, end, false, undefined, "manual-current"))
        await markPropertiesPending(ctx, day, end);
    } else if (!(await checkDay(ctx, day, { manual: true, recoverCampaigns }))) {
      return;
    }
  }
}
