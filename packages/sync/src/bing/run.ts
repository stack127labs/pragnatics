// One run of a Bing connector (syncBing): the lock, the keys, the daily and weekly jobs, and the pause when Bing asks to slow down.

import { BingClient, bingApiKey, bingConfig, HttpError } from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import {
  assertDatabaseCurrent,
  type Database,
  MAINTENANCE_LOCK,
  pageRulesOf,
} from "@pragnatics/db";
import { and, eq } from "drizzle-orm";
import { causeChain, withKeys } from "../credentials.ts";
import { describeError, isPermanentFailure, type SyncOutcome } from "../engine.ts";
import {
  type BingSyncOptions,
  type Conn,
  type Ctx,
  connectors,
  MINUTE,
  type SyncRunStats,
  syncRuns,
  THROTTLE_WAIT_MS,
} from "./context.ts";
import { dailyJob } from "./daily-job.ts";
import { bingDue, weekWaiting } from "./is-due.ts";
import { weeklyJob } from "./weekly-job.ts";
import { setCursor } from "./writes.ts";

const BING_NOTHING_ELSE =
  "Bing has no re-import or history copy: every sync takes Bing's whole history again";

export async function syncBing(
  conn: Conn,
  connectorId: string,
  options: BingSyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy)
    return { status: "skipped", reason: BING_NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});

  // One run per connector, and none during a database upgrade (as for Umami).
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

    // Ask first: the interrupted run marked below must not count as a fresh failure.
    const due = await bingDue(db, connectorId, now());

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
    const stats: Ctx["stats"] = { requests: 0, rejected: 0, more: false, bing: { rows: 0 } };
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
    let client: BingClient | undefined;
    // Calls made with keys tried before the current one.
    let earlierRequests = 0;
    const requestsSoFar = () => earlierRequests + (client?.requests ?? 0);
    try {
      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      const config = bingConfig(c.config);
      // A refused key is marked and the jobs start again with the next (credentials.ts).
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlierRequests = requestsSoFar();
        const apiKey = bingApiKey(secret);
        client = (options.createBingClient ?? ((key) => new BingClient({ apiKey: key })))(apiKey);
        const ctx: Ctx = {
          db,
          connectorId,
          config,
          // Bing pages get page keys with the connector's own page rules.
          pageKeys: pageRulesOf(c),
          client,
          stats,
          signal: abort.signal,
          timeLeft: () => now() < options.deadline && !abort.signal.aborted,
          now,
          log,
        };

        if (due.daily || options.force) {
          await dailyJob(ctx);
          stats.bing.daily = true;
        }
        const week = await weekWaiting(db, connectorId);
        if (week && ctx.timeLeft()) {
          stats.bing.week = week;
          stats.bing.weeklyFinished = await weeklyJob(ctx, week);
          if (!stats.bing.weeklyFinished) stats.more = true;
        } else if (week) stats.more = true;
      });
      stats.requests = requestsSoFar();
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      stats.requests = requestsSoFar();
      const throttled = await saveCooldown(db, connectorId, error, client, now(), stats);
      // Bing asked to slow down: what is done is saved, so this is a pause, not a failure.
      if (throttled) {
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
 * Bing asked to slow down: no calls before the time it asked, else for
 * THROTTLE_WAIT_MS. Returns whether this was a "slow down" answer.
 */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  client: BingClient | undefined,
  now: Date,
  stats: SyncRunStats,
) {
  const throttle = causeChain(error).find(
    (e): e is HttpError =>
      e instanceof HttpError && (e.status === 429 || e.status === 503 || e.retryAfter !== null),
  );
  const wait = Math.max(
    client?.cooldownRemainingMs ?? 0,
    throttle ? (throttle.retryAfter ?? MINUTE) : 0,
  );
  // A "slow down" answer always waits, even when it says to wait 0 seconds.
  if (wait <= 0 && !throttle) return false;
  const floor = throttle ? THROTTLE_WAIT_MS : MINUTE;
  const retryAt = new Date(Math.min(8.64e15, now.getTime() + Math.max(floor, wait)));
  await setCursor(db, connectorId, "properties", retryAt, true);
  stats.propertiesRetryAt = retryAt.toISOString();
  return throttle !== undefined;
}
