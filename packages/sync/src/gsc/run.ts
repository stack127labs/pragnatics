// One run of a Search Console connector (syncGsc): the lock, the keys, the daily job, the first copy and the weekly job, and the pause after a quota answer.

import { GscClient, gscConfig, gscKey, HttpError } from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import {
  assertDatabaseCurrent,
  type Database,
  MAINTENANCE_LOCK,
  pageRulesOf,
} from "@pragnatics/db";
import { and, eq } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import { causeChain, withKeys } from "../credentials.ts";
import { describeError, isPermanentFailure, type SyncOutcome } from "../engine.ts";
import {
  type Conn,
  type Ctx,
  connectors,
  type GscSyncOptions,
  QUOTA_WAIT_MS,
  type SyncRunStats,
  syncRuns,
} from "./context.ts";
import { dailyJob } from "./daily-job.ts";
import { historyJob } from "./first-copy.ts";
import { gscDue } from "./is-due.ts";
import { weeklyJob } from "./weekly-job.ts";

const NOTHING_ELSE =
  "Search Console has no re-import or history copy command: the sync copies 16 months by itself and reads fresh days again until they are final";

export async function syncGsc(
  conn: Conn,
  connectorId: string,
  options: GscSyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy) return { status: "skipped", reason: NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});

  // One run per connector, and none during a database upgrade (as for Bing).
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

    // What is due is decided before a run that was stopped is marked failed,
    // so that mark does not count as a failure to wait after.
    const due = await gscDue(db, connectorId, now());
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
    const stats: Ctx["stats"] = {
      requests: 0,
      rejected: 0,
      more: false,
      gsc: { rows: 0, days: 0 },
    };
    const finish = async (status: "success" | "partial") => {
      await db
        .update(syncRuns)
        .set({ status, finishedAt: now(), stats })
        .where(eq(syncRuns.id, run.id));
      return { status, runId: run.id, stats };
    };
    if (due.retryAt) {
      stats.propertiesRetryAt = due.retryAt.toISOString();
      stats.more = true;
      return await finish("partial");
    }

    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(new PragnaticsError("Run time limit reached")),
      Math.max(0, options.deadline.getTime() - now().getTime()),
    );
    let client: GscClient | undefined;
    let earlierRequests = 0;
    const requestsSoFar = () => earlierRequests + (client?.requests ?? 0);
    try {
      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      const config = gscConfig(c.config);
      // A refused key is marked and the jobs start again with the next (credentials.ts).
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlierRequests = requestsSoFar();
        const key = gscKey(secret);
        client = (options.createGscClient ?? ((k) => new GscClient({ key: k })))(key);
        const ctx: Ctx = {
          db,
          connectorId,
          config,
          // Search Console pages get page keys with the connector's own page rules.
          pageKeys: pageRulesOf(c),
          client,
          stats,
          signal: abort.signal,
          timeLeft: () => now() < options.deadline && !abort.signal.aborted,
          now,
          log,
        };

        if (due.daily || options.force) {
          stats.gsc.daily = await dailyJob(ctx);
          if (!stats.gsc.daily) stats.more = true;
        }
        if (due.history) {
          stats.gsc.historyFinished = ctx.timeLeft() && (await historyJob(ctx));
          if (!stats.gsc.historyFinished) stats.more = true;
        }
        if (due.weekly) {
          stats.gsc.weeklyFinished = ctx.timeLeft() && (await weeklyJob(ctx));
          if (!stats.gsc.weeklyFinished) stats.more = true;
        }
      });
      stats.requests = requestsSoFar();
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      stats.requests = requestsSoFar();
      // Google asked to slow down: what is done is saved, so this is a pause, not a failure.
      if (await saveCooldown(db, connectorId, error, client, now(), stats)) {
        stats.more = true;
        return await finish("partial");
      }
      if (abort.signal.aborted && /time limit/i.test(String(abort.signal.reason))) {
        stats.more = true;
        return await finish("partial");
      }
      const message = describeError(error);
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
 * Google said "too many calls" (429 or a quota reason): no calls for 15
 * minutes, or longer when Google asked. Returns whether this was such an answer.
 */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  client: GscClient | undefined,
  now: Date,
  stats: SyncRunStats,
) {
  const throttle = causeChain(error).find(
    (e): e is HttpError => e instanceof HttpError && (e.status === 429 || e.status === 503),
  );
  if (!throttle) return false;
  const wait = Math.max(QUOTA_WAIT_MS, client?.cooldownRemainingMs ?? 0, throttle.retryAfter ?? 0);
  const retryAt = new Date(Math.min(8.64e15, now.getTime() + wait));
  await setCursor(db, connectorId, "properties", retryAt, true);
  stats.propertiesRetryAt = retryAt.toISOString();
  return true;
}
