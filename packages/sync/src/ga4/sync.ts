// One whole GA4 sync run of a connector (syncGa4), and the wait GA4 asks for.

import { BigQueryClient, Ga4Client, ga4Config, ga4Key, HttpError } from "@pragnatics/connectors";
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
import { bigQueryJob } from "../ga4-bigquery.ts";
import {
  type Conn,
  type Ctx,
  type Ga4SyncOptions,
  reloadCopied,
  type SyncRunStats,
} from "./context.ts";
import { askAhead, dailyJob, rereadJob } from "./daily-job.ts";
import { ga4Due } from "./due.ts";
import { historyJob, periodsJob } from "./history-jobs.ts";
import { hourPlanOf, hoursJob, todayJob } from "./hours-jobs.ts";
import { loadPlan } from "./plans.ts";
import { planTotalsDays, propertyZoneOn } from "./property-changes.ts";
import { connectors, NOTHING_ELSE, QUOTA_WAIT_MS, REREAD_SCOPE, syncRuns } from "./tables.ts";

export async function syncGa4(
  conn: Conn,
  connectorId: string,
  options: Ga4SyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy) return { status: "skipped", reason: NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});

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

    const due = await ga4Due(db, connectorId, now());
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
      ga4: { rows: 0, pages: 0 },
      // The whole history is copied (the copy state reads it).
      ...(due.history ? {} : { dataCaughtUp: true }),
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
    let client: Ga4Client | undefined;
    let bigQuery: BigQueryClient | undefined;
    let earlier = { requests: 0, tokens: 0, errors: 0 };
    const totals = () => ({
      requests: earlier.requests + (client?.requests ?? 0) + (bigQuery?.requests ?? 0),
      tokens: earlier.tokens + (client?.tokensUsed ?? 0),
      errors: earlier.errors + (client?.serverErrors ?? 0),
    });
    const record = () => {
      const t = totals();
      stats.requests = t.requests;
      stats.ga4.tokensUsed = t.tokens;
      if (t.errors) stats.ga4.serverErrors = t.errors;
      const left = client?.tokensLeftToday;
      if (left !== null && left !== undefined) stats.ga4.tokensLeftToday = left;
    };
    try {
      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      const config = ga4Config(c.config);
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlier = totals();
        client = (
          options.createGa4Client ??
          ((k, cfg) =>
            new Ga4Client({
              key: k,
              serviceLevel: cfg.serviceLevel,
              // Page reports also ask for each page's hostname, and its query
              // string when the connector keeps query parameters.
              pages: { query: c.queryAllowlist.length > 0 },
            }))
        )(ga4Key(secret), config);
        bigQuery = (options.createBigQueryClient ?? ((k) => new BigQueryClient({ key: k })))(
          ga4Key(secret),
        );
        const ctx: Ctx = {
          db,
          connectorId,
          config,
          firstDay: typeof c.config.firstDay === "string" ? c.config.firstDay : null,
          // Read again below: an earlier key's attempt may have copied days.
          copied: [],
          // GA4 page paths get page keys with the connector's own page rules.
          pageKeys: pageRulesOf(c),
          client,
          stats,
          signal: abort.signal,
          timeLeft: () => now() < options.deadline && !abort.signal.aborted,
          now,
          log,
          unknownChannels: new Set(),
          ...(await hourPlanOf(
            db,
            connectorId,
            c.config,
            propertyZoneOn(c.config, config.timeZone),
            now(),
          )),
          hourly: options.hours !== false,
          zoneOn: propertyZoneOn(c.config, config.timeZone),
        };
        await reloadCopied(ctx);
        // BigQuery first: it decides which days are raw. When the daily job
        // is due too, BigQuery gets at most half of the run, so a long copy
        // never keeps GA4's reports from updating; a BigQuery failure stays
        // in its job (bigQueryJob).
        const started = now().getTime();
        const bigQueryUntil =
          due.daily || options.force
            ? started + (options.deadline.getTime() - started) / 2
            : options.deadline.getTime();
        // The share is kept inside a request too: a BigQuery call still
        // waiting when it is over is stopped (its plan stays).
        const allowance = new AbortController();
        const allowanceTimer = setTimeout(
          () => allowance.abort(new PragnaticsError("BigQuery's share of the run is over")),
          Math.max(0, bigQueryUntil - now().getTime()),
        );
        allowanceTimer.unref?.();
        if (due.bigQuery || options.force) {
          const copied = await bigQueryJob(
            {
              db,
              connectorId,
              propertyId: config.propertyId,
              pageKeys: ctx.pageKeys,
              ga4: client,
              bigQuery,
              maxGb: config.bigQueryMaxGb,
              stats,
              signal: AbortSignal.any([abort.signal, allowance.signal]),
              allowance: allowance.signal,
              timeLeft: () =>
                ctx.timeLeft() && now().getTime() < bigQueryUntil && !allowance.signal.aborted,
              now,
              log,
              onCopied: (spans) => {
                ctx.copied = spans;
              },
              // A copied day that is no longer raw: its GA4 totals are read (ga4-reread).
              onUncopied: (tx, days) => planTotalsDays(ctx, tx, days),
            },
            config.timeZone,
            options.force,
          ).finally(() => clearTimeout(allowanceTimer));
          if (!copied) stats.more = true;
        } else clearTimeout(allowanceTimer);
        if ((due.daily || options.force) && ctx.timeLeft()) {
          stats.ga4.daily = await dailyJob(ctx);
          if (!stats.ga4.daily) stats.more = true;
        }
        // Yesterday's and today's hours and day totals, so "Today" has hours.
        if (ctx.hourly && (due.today || options.force) && ctx.timeLeft()) {
          stats.ga4.today = await todayJob(ctx);
          if (!stats.ga4.today) stats.more = true;
        }
        // Visitors asked ahead after a daily job: after the today job. After
        // a today job alone, only the presets that hold the days it read.
        if (ctx.askAhead && ctx.timeLeft()) await askAhead(ctx);
        else if (ctx.todayFrom && ctx.timeLeft()) await askAhead(ctx, ctx.todayFrom);
        // Days read again after a time zone or currency change (also when
        // the change was seen in this run).
        if (ctx.timeLeft() && (due.reread || (await loadPlan(ctx, REREAD_SCOPE)))) {
          const reread = await rereadJob(ctx);
          if (!reread) stats.more = true;
        } else if (due.reread) stats.more = true;
        if (due.history) {
          stats.ga4.historyFinished = ctx.timeLeft() && (await historyJob(ctx));
          if (!stats.ga4.historyFinished) stats.more = true;
        }
        // GA4's own users per breakdown over the whole history: after the first copy.
        if (due.periods && (!due.history || stats.ga4.historyFinished)) {
          stats.ga4.periodsFinished = ctx.timeLeft() && (await periodsJob(ctx));
          if (!stats.ga4.periodsFinished) stats.more = true;
        }
        // GA4's own hours of every totals day, newest first: after the first copy.
        if (
          ctx.hourly &&
          (due.hours || ctx.hoursAgain) &&
          (!due.history || stats.ga4.historyFinished)
        ) {
          stats.ga4.hoursFinished = ctx.timeLeft() && (await hoursJob(ctx));
          if (!stats.ga4.hoursFinished) stats.more = true;
        }
      });
      record();
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      record();
      // GA4 asked to wait (tokens, 429, server errors): what is done is saved, so this is a pause.
      if (await saveCooldown(db, connectorId, error, now(), stats)) {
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
 * GA4 asked to wait: a 429 (tokens used up, or Pragnatics' own 10% floor) or 503
 * (Pragnatics' hour after 3 server errors). No calls until then.
 */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  now: Date,
  stats: SyncRunStats,
) {
  const throttle = causeChain(error).find(
    (e): e is HttpError => e instanceof HttpError && (e.status === 429 || e.status === 503),
  );
  if (!throttle) return false;
  const wait = Math.max(QUOTA_WAIT_MS, throttle.retryAfter ?? 0);
  const retryAt = new Date(Math.min(8.64e15, now.getTime() + wait));
  await setCursor(db, connectorId, "properties", retryAt, true);
  stats.propertiesRetryAt = retryAt.toISOString();
  return true;
}
