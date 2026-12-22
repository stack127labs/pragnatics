// The daily job: new days and days still fresh, hourly totals for the last 10 days, and sitemaps.
import { GSC_TYPES, type GscRow, type GscType } from "@pragnatics/connectors";
import { saveSearchRead } from "@pragnatics/db";
import { and, eq, gte, sql } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import {
  addDays,
  type Ctx,
  gscHourly,
  HISTORY_MONTHS,
  HOURLY_DAYS,
  monthsBack,
  pacificDay,
  RECENT_DAYS,
} from "./context.ts";
import { dayStates, dropOldAnswers, readDay } from "./read-day.ts";
import { snapshotSitemaps } from "./snapshots.ts";
import { counted, insertAll, numbers, saveRejects } from "./writes.ts";

// ---------------------------------------------------------------------------
// Daily job
// ---------------------------------------------------------------------------

/**
 * New days, days still fresh, the last 10 days of hourly data, and sitemaps.
 * Returns false when it ran out of time (the next run continues).
 */
export async function dailyJob(ctx: Ctx): Promise<boolean> {
  const { client, signal, db } = ctx;
  const site = ctx.config.siteUrl;
  const today = pacificDay(ctx.now());
  const oldest = monthsBack(today, HISTORY_MONTHS);
  await dropOldAnswers(ctx);

  for (const type of GSC_TYPES) {
    if (!ctx.timeLeft()) return false;
    // From the day after the newest day Pragnatics has (so a long stop leaves no
    // gap), the oldest fresh day, or 30 days back, whichever is earliest.
    const [known] = await db.execute<{ newest: string | null; fresh: string | null }>(sql`
      select max(date)::text as newest,
        min(date) filter (where state = 'fresh')::text as fresh
      from gsc_day_state where connector_id = ${ctx.connectorId} and search_type = ${type}`);
    const starts = [addDays(today, -(RECENT_DAYS - 1))];
    if (known?.newest) starts.push(addDays(known.newest, 1));
    if (known?.fresh) starts.push(known.fresh);
    // Never before Google's 16 months.
    const from = [starts.sort()[0] as string, oldest].sort()[1] as string;
    const totals = await client.dateTotals(site, type, from, today, signal);
    await saveRejects(db, ctx, totals.rejected);
    // A search type without impressions and without stored days has nothing to copy.
    if (!known?.newest && !totals.rows.some((r) => r.impressions > 0)) continue;

    const states = await dayStates(ctx, type, from, today);
    const incomplete = totals.firstIncompleteDate;
    const days = totals.rows
      .filter((r) => states.get(r.keys[0] as string) !== "final")
      .sort((a, b) => (b.keys[0] as string).localeCompare(a.keys[0] as string));
    for (const row of days) {
      if (!ctx.timeLeft()) return false;
      const date = row.keys[0] as string;
      await readDay(ctx, type, date, row, incomplete !== null && date >= incomplete);
    }
    // Google leaves out days without data. A fresh day it no longer gives had
    // its numbers taken back: store it as an empty day, without its hours.
    const given = new Set(totals.rows.map((r) => r.keys[0] as string));
    for (const [date, state] of states) {
      if (state !== "fresh" || given.has(date)) continue;
      if (!ctx.timeLeft()) return false;
      await readDay(
        ctx,
        type,
        date,
        { clicks: 0, impressions: 0, position: 0 },
        incomplete !== null && date >= incomplete,
        (tx) =>
          tx
            .delete(gscHourly)
            .where(
              and(
                eq(gscHourly.connectorId, ctx.connectorId),
                eq(gscHourly.searchType, type),
                eq(gscHourly.date, date),
              ),
            )
            .then(() => undefined),
      );
    }
    if (!(await hourly(ctx, type, today, totals.rows))) return false;
  }

  if (!ctx.timeLeft()) return false;
  const sitemaps = await client.sitemaps(site, signal);
  await db.transaction(async (tx) => {
    await snapshotSitemaps(tx, ctx, sitemaps.rows);
    await saveRejects(tx, ctx, sitemaps.rejected);
  });
  // The run read everything due: its newest day per search type is saved
  // with the cursor (other connectors' combined answers count it as read; a
  // run cut short above saves neither).
  const newest = await db.execute<{ type: string; day: string }>(sql`
    select search_type as type, max(date)::text as day from gsc_day_state
    where connector_id = ${ctx.connectorId} group by search_type`);
  const at = ctx.now();
  await db.transaction(async (tx) => {
    await saveSearchRead(
      tx,
      ctx.connectorId,
      Object.fromEntries(newest.map((r) => [`gsc:${r.type}`, r.day])),
      at,
    );
    await setCursor(tx, ctx.connectorId, "gsc_daily", at);
  });
  ctx.log(`Search Console daily: ${ctx.stats.gsc.days ?? 0} days read`);
  return true;
}

/**
 * Hourly totals for the last 10 days, one day per call, every day with
 * impressions: Google changes hours until the day is final, and the daily job
 * runs once a day, so reading them all again is cheap (at most 10 calls per
 * search type). Each answer replaces the stored hours from its first hour on;
 * earlier hours Google no longer gives (the oldest day is cut) are kept.
 */
async function hourly(ctx: Ctx, type: GscType, today: string, days: GscRow[]) {
  const from = addDays(today, -(HOURLY_DAYS - 1));
  for (const day of days) {
    const date = day.keys[0] as string;
    if (date < from || day.impressions === 0) continue;
    if (!ctx.timeLeft()) return false;
    const answer = await ctx.client.hours(ctx.config.siteUrl, type, date, ctx.signal);
    const rows = answer.rows.map((r) => ({
      connectorId: ctx.connectorId,
      searchType: type,
      hour: new Date(r.keys[0] as string),
      date: (r.keys[0] as string).slice(0, 10),
      ...numbers(r),
    }));
    const first = rows.reduce<Date | null>((min, r) => (!min || r.hour < min ? r.hour : min), null);
    await ctx.db.transaction(async (tx) => {
      // No hours in the answer: keep what Pragnatics has.
      if (first)
        await tx
          .delete(gscHourly)
          .where(
            and(
              eq(gscHourly.connectorId, ctx.connectorId),
              eq(gscHourly.searchType, type),
              eq(gscHourly.date, date),
              gte(gscHourly.hour, first),
            ),
          );
      counted(ctx, await insertAll(tx, gscHourly, rows));
      await saveRejects(tx, ctx, answer.rejected);
    });
  }
  return true;
}
