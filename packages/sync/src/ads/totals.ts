// Reads days' totals from the network and writes them with each day's state.
import { AD_NETWORKS, type AdDay, addDay, chunks, eachDay } from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import { upsert } from "../bing.ts";
import {
  adDaily,
  adDayState,
  type Ctx,
  networkDay,
  TOTALS_CHUNK_DAYS,
  type Tx,
  V,
} from "./context.ts";
import { dayFinal, inDays, tried } from "./day-rules.ts";
import { counted, noteMetrics, numbers, saveRejects } from "./rows.ts";

/**
 * Writes days' totals and their state. A day the network gives no row for
 * loses its old row (its numbers were taken back); its page flag is kept.
 * Every row is stored as the network sends it, all-zero ones too (Mediavine
 * sends them for every day before the site joined): the answers start a
 * connector's history at its first day with any number (packages/stats/src/ads.ts).
 * `reread` (new metrics for stored days): a day without a row keeps its old
 * one, and its stored page rows (not read again). `failed` (an optional metric group did not come): each row keeps its
 * old metrics where the new read has none, and the days keep their metrics
 * version (one more try) instead of getting the current one.
 */
async function writeTotals(
  tx: Tx,
  ctx: Ctx,
  days: string[],
  rows: Map<string, AdDay>,
  reread: boolean,
  failed: boolean,
) {
  const today = networkDay(ctx.settings.timeZone, ctx.now());
  const given = days.flatMap((d) => {
    const r = rows.get(d);
    return r ? [{ connectorId: ctx.connectorId, date: d, ...numbers(r) }] : [];
  });
  if (failed && given.length) {
    const old = await tx
      .select({ date: adDaily.date, metrics: adDaily.metrics })
      .from(adDaily)
      .where(
        and(
          eq(adDaily.connectorId, ctx.connectorId),
          inDays(
            adDaily.date,
            given.map((g) => g.date),
          ),
        ),
      );
    const before = new Map(old.map((o) => [o.date, o.metrics]));
    for (const g of given) g.metrics = { ...before.get(g.date), ...g.metrics };
  }
  const missing = reread ? [] : days.filter((d) => !rows.has(d));
  for (let i = 0; i < missing.length; i += 1000)
    await tx
      .delete(adDaily)
      .where(
        and(
          eq(adDaily.connectorId, ctx.connectorId),
          inDays(adDaily.date, missing.slice(i, i + 1000)),
        ),
      );
  counted(ctx, await upsert(tx, adDaily, [adDaily.connectorId, adDaily.date], given));
  await upsert(
    tx,
    adDayState,
    [adDayState.connectorId, adDayState.date],
    days.map((d) => ({
      connectorId: ctx.connectorId,
      date: d,
      state: dayFinal(ctx.type, d, today, rows.get(d)) ? ("final" as const) : ("fresh" as const),
      readAt: ctx.now(),
    })),
  );
  // A day read again that the network no longer gives keeps its old row and
  // its stored page rows: nothing to read for its pages either (an empty new
  // page list would wipe them).
  const kept = reread && !failed ? days.filter((d) => !rows.has(d)) : [];
  for (let i = 0; i < kept.length; i += 1000)
    await tx
      .update(adDayState)
      .set({ pagesMetricsVersion: V })
      .where(
        and(
          eq(adDayState.connectorId, ctx.connectorId),
          inDays(adDayState.date, kept.slice(i, i + 1000)),
        ),
      );
  for (let i = 0; i < days.length; i += 1000)
    await tx
      .update(adDayState)
      .set(failed ? tried(ctx.now(), "totals") : { metricsVersion: V })
      .where(
        and(
          eq(adDayState.connectorId, ctx.connectorId),
          inDays(adDayState.date, days.slice(i, i + 1000)),
        ),
      );
}

/**
 * Totals of from..to (newest chunk first), written as they come. False when
 * it ran out of time: the chunks written so far are kept.
 */
export async function readTotals(
  ctx: Ctx,
  from: string,
  to: string,
  reread = false,
): Promise<boolean> {
  const size = AD_NETWORKS[ctx.type].totalsDaysPerCall ?? TOTALS_CHUNK_DAYS;
  for (const [a, b] of chunks(from, to, size).reverse()) {
    if (!ctx.timeLeft()) return false;
    const got = await ctx.client.days(a, b, ctx.signal);
    const rows = new Map(
      got.rows.filter((r) => r.date >= a && r.date <= b).map((r) => [r.date, r]),
    );
    await ctx.db.transaction(async (tx) => {
      const failed = await noteMetrics(tx, ctx, got.metrics);
      await writeTotals(tx, ctx, eachDay(a, b), rows, reread, failed);
      await saveRejects(tx, ctx, got.rejected);
    });
    ctx.stats.ads.days = (ctx.stats.ads.days ?? 0) + eachDay(a, b).length;
  }
  return true;
}

/**
 * The daily job's totals of from..to: only the days not read since the job
 * started (`since`), newest first. A run that goes on after a stop does not
 * read again the chunks it wrote, so a long job (many 90-day chunks after a
 * long pause) moves forward run by run. False when it ran out of time.
 */
export async function readDailyTotals(ctx: Ctx, from: string, to: string, since: Date) {
  const read = await ctx.db.execute<{ date: string }>(sql`
    select date::text as date from ad_day_state
    where connector_id = ${ctx.connectorId} and date between ${from}::date and ${to}::date
      and read_at >= ${since.toISOString()}::timestamptz`);
  const done = new Set(read.map((r) => r.date));
  // The days left, as runs of days in a row (oldest first).
  const runs: [string, string][] = [];
  for (const d of eachDay(from, to)) {
    if (done.has(d)) continue;
    const last = runs.at(-1);
    if (last && addDay(last[1], 1) === d) last[1] = d;
    else runs.push([d, d]);
  }
  for (const [a, b] of runs.reverse()) if (!(await readTotals(ctx, a, b))) return false;
  return true;
}
