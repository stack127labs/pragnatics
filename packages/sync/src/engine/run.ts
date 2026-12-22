// One run of a connector (syncConnector): the lock, the keys, the phases in order with their time shares, and the run's record.

import {
  type AnalyticsConnector,
  createConnector,
  HttpError,
  ServiceFormatError,
  serviceName,
  serviceTitle,
} from "@pragnatics/connectors";
import { countPendingPropertyEvents, type IngestTarget, PragnaticsError } from "@pragnatics/core";
import { assertDatabaseCurrent, MAINTENANCE_LOCK, pageRulesOf } from "@pragnatics/db";
import { and, eq } from "drizzle-orm";
import { causeChain, withKeys } from "../credentials.ts";
import { describeError } from "../errors.ts";
import { rawFloor } from "../retention.ts";
import { getCursor, setCursor } from "./bookkeeping.ts";
import {
  recoverDeferredCampaigns,
  reimportDays,
  resumeChecks,
  syncChecksStream,
} from "./checks.ts";
import {
  addPhaseTime,
  type Conn,
  connectors,
  DAY,
  HOUR,
  iso,
  isPermanentFailure,
  MINUTE,
  type PhaseName,
  type RunCtx,
  type SyncOptions,
  type SyncOutcome,
  type SyncRunStats,
  syncRuns,
} from "./context.ts";
import { syncData } from "./import-range.ts";
import { propertiesSince, syncProperties } from "./properties.ts";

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
