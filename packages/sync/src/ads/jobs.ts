// The jobs of a run: the daily job, the first copy, and reading stored days again for new metrics or a raised page limit.
import { AD_NETWORKS, addDay } from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import {
  ADS_REREAD_DAYS,
  adDayState,
  type Ctx,
  FIRST_DAILY_DAYS,
  METRIC_TRIES,
  networkDay,
  pagesWanted,
  syncState,
  V,
} from "./context.ts";
import { cappedBelow, metricsOld, retryOk } from "./day-rules.ts";
import { readWaitingPages } from "./page-read.ts";
import { dropPageReads } from "./page-store.ts";
import { readDailyTotals, readTotals } from "./totals.ts";

// ---------------------------------------------------------------------------
// Daily job
// ---------------------------------------------------------------------------

/**
 * New days and the last 3 days again, totals and pages. False when it ran out
 * of time: the next run goes on with the same days (stream `ads_daily_pages`
 * holds the job's first day), skipping the days whose pages it has read.
 */
export async function dailyJob(ctx: Ctx): Promise<boolean> {
  const last = addDay(networkDay(ctx.settings.timeZone, ctx.now()), -1);
  const [started] = await ctx.db
    .select({ cursor: syncState.cursor, since: syncState.updatedAt })
    .from(syncState)
    .where(
      and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "ads_daily_pages")),
    );
  let from: string;
  // When the job started: days whose totals were read since then are done.
  let since: Date;
  if (started?.cursor) {
    from = started.cursor.toISOString().slice(0, 10);
    since = started.since;
  } else {
    const [known] = await ctx.db.execute<{ newest: string | null; fresh: string | null }>(sql`
      select max(date)::text as newest, min(date) filter (where state = 'fresh')::text as fresh
      from ad_day_state where connector_id = ${ctx.connectorId}`);
    // Totals and pages: the last 3 days, every new day, and the days that were
    // the last 3 at the newest read (a worker that was off misses none).
    const starts = [addDay(last, -(ADS_REREAD_DAYS - 1))];
    if (known?.newest) starts.push(addDay(known.newest, -(ADS_REREAD_DAYS - 1)));
    else starts.push(addDay(last, -(FIRST_DAILY_DAYS - 1)));
    const pagesFrom = starts.sort()[0] as string;
    // Older days not final yet (AD_FINAL, dayFinal): their totals only.
    if (known?.fresh) starts.push(known.fresh);
    from = starts.sort()[0] as string;
    since = ctx.now();
    // A new daily job: its days' totals and pages are read again, and its first
    // day (and when it started, `updated_at`) is kept until it is done.
    await ctx.db.transaction(async (tx) => {
      const cursor = new Date(`${from}T00:00:00Z`);
      await tx
        .insert(syncState)
        .values({
          connectorId: ctx.connectorId,
          stream: "ads_daily_pages",
          cursor,
          updatedAt: since,
        })
        .onConflictDoUpdate({
          target: [syncState.connectorId, syncState.stream],
          set: { cursor, updatedAt: since },
        });
      if (pagesWanted(ctx))
        await tx
          .update(adDayState)
          .set({ pages: false, pagesCursor: null, pagesCheck: null })
          .where(
            and(
              eq(adDayState.connectorId, ctx.connectorId),
              sql`${adDayState.date} >= ${pagesFrom}::date`,
            ),
          );
    });
  }
  // Totals (one call per 90 days). A run that goes on reads only the days a
  // stopped run did not reach (and a new day, the day after), so none is
  // left out and none is read twice.
  if (from <= last && !(await readDailyTotals(ctx, from, last, since))) return false;
  if (pagesWanted(ctx)) {
    const read = await readWaitingPages(ctx, from);
    if (read === "stopped") return false;
    if (read === "unavailable") {
      await dropPageReads(ctx);
      ctx.log(`${AD_NETWORKS[ctx.type].title}: the network gives no page rows for this account`);
    }
    // Pages off: a page read left unfinished is not taken up again.
  } else await dropPageReads(ctx);
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ads_daily", ctx.now());
    await tx
      .delete(syncState)
      .where(
        and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "ads_daily_pages")),
      );
  });
  ctx.log(`${AD_NETWORKS[ctx.type].title} daily: ${from} to ${last} read`);
  return true;
}

// ---------------------------------------------------------------------------
// First copy
// ---------------------------------------------------------------------------

/**
 * Totals back to the network's first day (at most 3 years), then the pages of
 * every day with revenue, newest first. Its place is in the tables, so it
 * picks up where it stopped. True when done.
 */
export async function historyJob(ctx: Ctx): Promise<boolean> {
  const last = addDay(networkDay(ctx.settings.timeZone, ctx.now()), -1);
  let start = addDay(last, -(AD_NETWORKS[ctx.type].historyDays - 1));
  const first = (await ctx.client.firstDay?.(ctx.signal)) ?? null;
  if (first && first > start) start = first;
  const [known] = await ctx.db.execute<{ oldest: string | null }>(sql`
    select min(date)::text as oldest from ad_day_state where connector_id = ${ctx.connectorId}`);
  const end = known?.oldest ? addDay(known.oldest, -1) : last;
  if (start <= end && !(await readTotals(ctx, start, end))) return false;
  if (pagesWanted(ctx)) {
    const read = await readWaitingPages(ctx, null);
    if (read === "stopped") return false;
    if (read === "unavailable") {
      await dropPageReads(ctx);
      ctx.log(`${AD_NETWORKS[ctx.type].title}: the network gives no page rows for this account`);
    }
  }
  await setCursor(ctx.db, ctx.connectorId, "ads_history", ctx.now());
  ctx.stats.ads.historyLeft = 0;
  ctx.log(`${AD_NETWORKS[ctx.type].title} first copy: done`);
  return true;
}

// ---------------------------------------------------------------------------
// New metrics: stored days read again once
// ---------------------------------------------------------------------------

/**
 * Days whose totals (or, `pages`, page rows) lack the current catalog's
 * metrics are marked as having them, without a call: what can't be asked
 * (before `before`, past the network's history), or what has nothing more
 * to give (a network without catalog metrics, or pages not read).
 */
async function markRead(ctx: Ctx, what: { before?: string; totals: boolean; pages: boolean }) {
  const where = (
    column: typeof adDayState.metricsVersion | typeof adDayState.pagesMetricsVersion,
  ) =>
    and(
      eq(adDayState.connectorId, ctx.connectorId),
      sql`${column} < ${V}`,
      what.before ? sql`${adDayState.date} < ${what.before}::date` : sql`true`,
    );
  if (what.totals)
    await ctx.db
      .update(adDayState)
      .set({ metricsVersion: V })
      .where(where(adDayState.metricsVersion));
  if (what.pages)
    await ctx.db
      .update(adDayState)
      .set({ pagesMetricsVersion: V })
      .where(where(adDayState.pagesMetricsVersion));
}

/** Days whose totals or page rows still lack the current catalog's metrics (with tries left). */
async function metricsLeft(ctx: Ctx) {
  const [n] = await ctx.db.execute<{ n: number }>(sql`
    select count(*)::int as n from ad_day_state
    where connector_id = ${ctx.connectorId} and ${metricsOld}
      and (metrics_tries_version < ${V} or metrics_tries < ${METRIC_TRIES})`);
  return n?.n ?? 0;
}

/**
 * Reads stored days again whose totals or page rows lack the current
 * catalog's metrics (newest first, totals then pages), so they get the
 * metrics added since. A day read in full gets the current version, so each
 * day is read once; a day whose metrics came incomplete waits an hour and is
 * read at most METRIC_TRIES times. True when nothing is left to read now;
 * its place is the tables, so a stop only pauses it.
 */
export async function rereadJob(ctx: Ctx): Promise<boolean> {
  if (!AD_NETWORKS[ctx.type].metrics) await markRead(ctx, { totals: true, pages: true });
  else {
    // Days past the network's history can't be asked: marked, never read.
    const last = addDay(networkDay(ctx.settings.timeZone, ctx.now()), -1);
    const before = addDay(last, -(AD_NETWORKS[ctx.type].historyDays - 1));
    await markRead(ctx, { before, totals: true, pages: true });
    await dropPageReads(ctx, { before });
    // Page rows not read (pages off, or a network without them): nothing to read.
    if (!pagesWanted(ctx)) {
      await markRead(ctx, { totals: false, pages: true });
      await dropPageReads(ctx);
    }
    for (;;) {
      ctx.stats.ads.rereadLeft = await metricsLeft(ctx);
      const old = await ctx.db.execute<{ date: string }>(sql`
        select date::text as date from ad_day_state
        where connector_id = ${ctx.connectorId} and metrics_version < ${V} and ${retryOk(ctx.now())}
        order by date desc limit 1000`);
      if (!old.length) break;
      if (!ctx.timeLeft()) return false;
      // The newest run of days in a row.
      let from = old[0]?.date as string;
      for (const r of old.slice(1)) {
        if (r.date !== addDay(from, -1)) break;
        from = r.date;
      }
      if (!(await readTotals(ctx, from, old[0]?.date as string, true))) return false;
    }
    if (pagesWanted(ctx)) {
      const read = await readWaitingPages(ctx, null, "metrics");
      if (read === "stopped") return false;
      if (read === "unavailable") {
        // The network gives no page rows now: the stored ones stay as they are.
        await markRead(ctx, { totals: false, pages: true });
        await dropPageReads(ctx);
        ctx.log(`${AD_NETWORKS[ctx.type].title}: the network gives no page rows for this account`);
      }
    }
  }
  if (pagesWanted(ctx) && !(await rereadCapped(ctx))) return false;
  if (pagesWanted(ctx) && (await readWaitingPages(ctx, null, "incomplete", false)) === "stopped")
    return false;
  ctx.stats.ads.rereadLeft = await metricsLeft(ctx);
  if (!ctx.stats.ads.rereadLeft)
    ctx.log(`${AD_NETWORKS[ctx.type].title}: older days read again for new metrics`);
  return true;
}

/**
 * Days whose pages stopped at a lower page limit than the connector's now
 * (the limit was raised, or the default was) are read again, newest first,
 * paced like any read, so they keep the pages the new limit allows. Each
 * read records the limit it was read with, so a day is read again only when
 * the limit rises again. Days past the network's history can't be asked:
 * they are marked as read with the new limit. True when none is left.
 */
async function rereadCapped(ctx: Ctx): Promise<boolean> {
  const limit = ctx.settings.pageLimit;
  const last = addDay(networkDay(ctx.settings.timeZone, ctx.now()), -1);
  const before = addDay(last, -(AD_NETWORKS[ctx.type].historyDays - 1));
  await ctx.db.execute(sql`
    update ad_day_state s set pages_limit = ${limit}
    where s.connector_id = ${ctx.connectorId} and s.date < ${before}::date and ${cappedBelow(limit)}`);
  const read = await readWaitingPages(ctx, null, "capped", false);
  if (read === "stopped") return false;
  if (read === "unavailable") {
    // The network gives no page rows now: the stored ones stay as they are.
    await ctx.db.execute(sql`
      update ad_day_state s set pages_limit = ${limit}
      where s.connector_id = ${ctx.connectorId} and ${cappedBelow(limit)}`);
    await dropPageReads(ctx);
    ctx.log(`${AD_NETWORKS[ctx.type].title}: the network gives no page rows for this account`);
  }
  return true;
}
