// One run of an ad connector (syncAds): locks, keys, the jobs in order, and what happens when the network refuses or asks to slow down.

import {
  type AdClient,
  type AdType,
  adSettings,
  createAdClient,
  HttpError,
  isAdType,
} from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import {
  assertDatabaseCurrent,
  type Database,
  MAINTENANCE_LOCK,
  pageRulesOf,
} from "@pragnatics/db";
import { and, eq } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import { causeChain, KeyRefused, withKeys } from "../credentials.ts";
import { describeError, isPermanentFailure, type SyncOutcome } from "../engine.ts";
import { reportLock } from "../report-lock.ts";
import {
  type AdsSyncOptions,
  adMetricGroups,
  type Conn,
  type Ctx,
  connectors,
  DAY_SHARE,
  QUOTA_WAIT_MS,
  REPORT_WAIT_MS,
  type SyncRunStats,
  syncRuns,
  V,
} from "./context.ts";
import { adsDue } from "./is-due.ts";
import { dailyJob, historyJob, rereadJob } from "./jobs.ts";

const NOTHING_ELSE =
  "Ad connectors have no re-import or history copy command: the sync copies the history by itself, reads the last 3 days again every day, and older days' totals until they are final";

export async function syncAds(
  conn: Conn,
  connectorId: string,
  options: AdsSyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy) return { status: "skipped", reason: NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const runStarted = now().getTime();

  // One run per connector, and none during a database upgrade (as for Search Console).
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

    const due = await adsDue(db, connectorId, now());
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
      ads: { rows: 0, days: 0 },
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
    let client: AdClient | undefined;
    let earlierRequests = 0;
    const requestsSoFar = () => earlierRequests + (client?.requests ?? 0);
    try {
      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      if (!isAdType(c.type)) throw new PragnaticsError(`${c.name} is not an ad network connector`);
      const type = c.type;
      const settings = adSettings(type, c.config);
      // Optional metric groups the network refused for this catalog version: not asked.
      const refused = await db
        .select({ group: adMetricGroups.group })
        .from(adMetricGroups)
        .where(and(eq(adMetricGroups.connectorId, connectorId), eq(adMetricGroups.version, V)));
      // Shared by every key tried: a refused key gives no day more time.
      const dayMs = Math.max(0, options.deadline.getTime() - runStarted) * DAY_SHARE;
      const spent = new Set<string>();
      const paused = new Set<string>();
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlierRequests = requestsSoFar();
        client = (options.createAdClient ?? createAdClient)(type, c.config, secret, {
          // Ad Manager: the connector's own hidden report, used by one caller at a time.
          reportKey: connectorId,
          lockReport: reportLock(db, { waitMs: REPORT_WAIT_MS, signal: abort.signal }),
          skipMetricGroups: refused.map((r) => r.group),
        });
        try {
          const ctx: Ctx = {
            db,
            connectorId,
            type,
            settings,
            // Ad network pages get page keys with the connector's own page rules.
            pageKeys: pageRulesOf(c),
            client,
            stats,
            signal: abort.signal,
            timeLeft: () => now() < options.deadline && !abort.signal.aborted,
            now,
            log,
            dayMs,
            spent,
            paused,
          };
          if (due.daily || options.force) {
            stats.ads.daily = await dailyJob(ctx);
            if (!stats.ads.daily) stats.more = true;
          }
          if (due.history) {
            stats.ads.historyFinished = ctx.timeLeft() && (await historyJob(ctx));
            if (!stats.ads.historyFinished) stats.more = true;
          }
          // After the first copy: its days are read with the current catalog already.
          if (due.reread && (!due.history || stats.ads.historyFinished)) {
            stats.ads.rereadFinished = ctx.timeLeft() && (await rereadJob(ctx));
            if (!stats.ads.rereadFinished) stats.more = true;
          }
        } catch (error) {
          throw siteRefused(type, error) ?? error;
        }
      });
      stats.requests = requestsSoFar();
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      stats.requests = requestsSoFar();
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
 * Raptive answers 404 for a site that is missing or that the key cannot see
 * (its error docs): a refused key, so the next project's key is tried, as
 * GitHub's 404 for a repo a token lost.
 */
function siteRefused(type: AdType, error: unknown): KeyRefused | null {
  if (type !== "raptive") return null;
  const missing = causeChain(error).find(
    (e): e is HttpError => e instanceof HttpError && e.status === 404,
  );
  return missing
    ? new KeyRefused(`${describeError(error)} (this key cannot see the site)`, error)
    : null;
}

/** The network said "too many calls" (429 or 503): a pause, not a failure. */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  client: AdClient | undefined,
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
