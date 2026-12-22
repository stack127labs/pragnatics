// The daily job, the visitors asked ahead after it, periods it missed, and the read again after a property change.

import type { Ga4Period } from "@pragnatics/connectors";
import { and, eq, inArray, sql } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import { askGroupVisitorsAhead } from "../ga4-group-visitors.ts";
import { askRangeVisitorsAhead } from "../ga4-range-visitors.ts";
import { type Ctx, type Item, reloadCopied } from "./context.ts";
import {
  addDays,
  dayIn,
  earliest,
  latest,
  monthEnd,
  monthStart,
  periodEnd,
  periodStarts,
  weekStart,
} from "./days.ts";
import {
  hoursFor,
  knownFirstDay,
  loadPlan,
  periodItems,
  savePlan,
  tableItems,
  wanted,
  workLane,
} from "./plans.ts";
import { runPlan } from "./run-item.ts";
import {
  DAILY_SCOPE,
  GA4_FRESH_DAYS,
  GA4_KEY_EVENT_DAYS,
  GA4_PERIOD_DAYS,
  GA4_PERIOD_KINDS,
  KEY_EVENT_TABLES,
  PERIOD_KIND,
  REREAD_SCOPE,
  syncState,
  syncWindowWork,
  totalsDayState,
} from "./tables.ts";

/** Reads the days a time zone or currency change affects; true when done. */
export async function rereadJob(ctx: Ctx): Promise<boolean> {
  const plan = await loadPlan(ctx, REREAD_SCOPE);
  if (!plan) return true;
  // A change seen while it runs adds its items to this plan (noticeProperty).
  ctx.reread = plan;
  try {
    if (!(await runPlan(ctx, REREAD_SCOPE, plan))) return false;
  } finally {
    delete ctx.reread;
  }
  await ctx.db.transaction(async (tx) => {
    await tx.delete(syncWindowWork).where(workLane(ctx, REREAD_SCOPE));
    await tx.execute(sql`
      update connectors set config = config || jsonb_build_object('propertyChanges',
        (select coalesce(jsonb_agg(c || '{"rereadDone": true}'::jsonb), '[]'::jsonb)
         from jsonb_array_elements(coalesce(config -> 'propertyChanges', '[]'::jsonb)) c))
      where id = ${ctx.connectorId}`);
  });
  ctx.log("GA4: days read again after the property's change are done");
  return true;
}

// ---------------------------------------------------------------------------
// Daily job
// ---------------------------------------------------------------------------

/**
 * From the day after the newest stored day (so a long stop leaves no gap),
 * or 3 days back (12 for key events), whichever is earlier, to today.
 */
export async function dailyJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan(ctx, DAILY_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    if (!first) {
      await setCursor(ctx.db, ctx.connectorId, "ga4_daily", ctx.now());
      ctx.log("GA4 daily: the property has no data yet");
      return true;
    }
    const [known] = await ctx.db.execute<{ newest: string | null }>(sql`
      select max(date)::text as newest from totals_days where connector_id = ${ctx.connectorId}`);
    const periodsSince = (from: string, firstDay: string): Item[] =>
      GA4_PERIOD_KINDS.flatMap((kind): Item[] =>
        (["week", "month"] as const).map((period) => ({
          table: "periods",
          kind,
          period,
          from: latest(
            period === "week" ? weekStart(from) : monthStart(from),
            period === "week" ? weekStart(firstDay) : monthStart(firstDay),
          ),
          to: today,
          part: 0,
          offset: 0,
        })),
      );
    const since = (days: number) => {
      const starts = [addDays(today, -(days - 1))];
      if (known?.newest) starts.push(addDays(known.newest, 1));
      return latest(starts.sort()[0] as string, first);
    };
    // Week and month users are read for the fresh window (the current and
    // previous week, the current month). Older weeks and months come from
    // their stored reads: one read again only when no complete read covers
    // it (missedPeriods), so days after the newest totals day (raw days, or a
    // long stop) never make every daily job read them all again.
    const periodFrom = latest(
      earliest(addDays(today, -(GA4_FRESH_DAYS - 1)), addDays(today, -GA4_PERIOD_DAYS)),
      first,
    );
    const gapFrom = since(GA4_FRESH_DAYS);
    const tables = wanted(ctx, [
      "daily",
      "pages",
      "landing",
      "sources",
      "geo",
      "tech",
      "events",
      "split",
    ]);
    plan = {
      items: [
        ...tables.flatMap((t) =>
          tableItems(
            [t],
            since(KEY_EVENT_TABLES.has(t) ? GA4_KEY_EVENT_DAYS : GA4_FRESH_DAYS),
            today,
          ),
        ),
        // GA4's own hours of the same days:
        // read again with the day rows, so a day's hours and rows agree.
        ...hoursFor(ctx, since(GA4_KEY_EVENT_DAYS), today, [
          "site",
          "page",
          "entry_page",
          "traffic",
        ]),
        ...hoursFor(ctx, since(GA4_FRESH_DAYS), today, ["place", "tech"]),
        ...hoursFor(ctx, since(GA4_KEY_EVENT_DAYS), today, ["event"]),
        // GA4's own users of the site and per breakdown: the current and
        // previous ISO week, and the current month (the previous one too in a
        // month's first 7 days).
        { table: "users", from: periodFrom, to: today, part: 0, offset: 0 },
        ...periodsSince(periodFrom, first),
        // Older weeks and months without a complete read: of the days since
        // the newest totals day, and of raw days a sync before 2026-12-02 left
        // without GA4's own users (it skipped them). Read once, then stored.
        ...(await missedPeriods(
          ctx,
          first,
          today,
          periodFrom,
          gapFrom < periodFrom ? [gapFrom, addDays(periodFrom, -1)] : null,
        )),
      ],
      index: 0,
    };
    await savePlan(ctx.db, ctx, DAILY_SCOPE, plan);
  }
  if (!(await runPlan(ctx, DAILY_SCOPE, plan))) return false;
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_daily", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, DAILY_SCOPE));
  });
  ctx.log("GA4 daily: done");
  // Visitors are asked ahead now that recent days are read again, after the
  // today job (askAhead), so they never delay it.
  ctx.askAhead = true;
  return true;
}

/**
 * GA4's own visitors of the preset ranges, and every page group's visitors
 * per day, week and month and its presets, after a daily job. After a today
 * job alone (`from`: the first day it read again), only the presets of the
 * site and of each page group that hold its days, so a view finds them fresh.
 */
export async function askAhead(ctx: Ctx, from?: string) {
  ctx.askAhead = false;
  ctx.todayFrom = undefined;
  await reloadCopied(ctx);
  const c = from ? { ...ctx, from } : ctx;
  ctx.stats.ga4.rangesAsked = (await askRangeVisitorsAhead(c)).asked;
  if (ctx.timeLeft()) ctx.stats.ga4.groupReportsAsked = (await askGroupVisitorsAhead(c)).asked;
}

/**
 * Months whose GA4 week or month users have no complete, final read: of the
 * days since the newest totals day (`gap`: raw days after it, or days of a
 * long stop), and of raw (BigQuery) days, which syncs before 2026-12-02 left
 * without GA4's own users of their weeks and months. Each such month is read
 * again (the site's users and every breakdown, the month and the weeks whose
 * Monday is in it, each week to its Sunday), once: after that its rows are
 * stored and complete (the site's read through its last day: totals_day_state
 * kind site, kept since 2026-12-02, so older site rows are read again once).
 * A read counts once it covers the period's last day and was made after that
 * day became final (older than GA4's 48 hours of changes). Weeks and months
 * the daily job reads anyway (from `skipFrom` on) are left to it.
 */
async function missedPeriods(
  ctx: Ctx,
  first: string,
  today: string,
  skipFrom: string,
  gap: [string, string] | null,
) {
  // Until the whole history of week and month users is read, its own job
  // reads the raw days' weeks and months.
  const [periods] = await ctx.db
    .select({ cursor: syncState.cursor })
    .from(syncState)
    .where(and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "ga4_periods")));
  await reloadCopied(ctx);
  const spans = [...(periods ? ctx.copied : []), ...(gap ? [gap] : [])]
    .map(([a, b]): [string, string] => [latest(a, first), earliest(b, today)])
    .filter(([a, b]) => a <= b);
  if (!spans.length) return [];
  const weeks = new Set<string>();
  const monthsWanted = new Set<string>();
  for (const [a, b] of spans) {
    for (const w of periodStarts("week", a, b)) weeks.add(w);
    for (const m of periodStarts("month", a, b)) monthsWanted.add(m);
  }
  const starts = [...new Set([...weeks, ...monthsWanted])];
  // Complete reads of each kind, the site's users too (kind site), through
  // each period's last day: a read that stopped early is read again.
  const states = await ctx.db
    .select({
      kind: totalsDayState.kind,
      period: totalsDayState.period,
      start: totalsDayState.start,
      through: totalsDayState.through,
      readAt: totalsDayState.readAt,
    })
    .from(totalsDayState)
    .where(
      and(
        eq(totalsDayState.connectorId, ctx.connectorId),
        inArray(totalsDayState.period, ["week", "month"]),
        inArray(totalsDayState.start, starts),
        eq(totalsDayState.complete, true),
      ),
    );
  const have = new Set(
    states
      .filter((r) => {
        const end = periodEnd(r.period as Ga4Period, r.start);
        return (
          r.through !== null &&
          r.through >= earliest(end, today) &&
          // Read after its last day became final.
          end < addDays(dayIn(ctx.config.timeZone, r.readAt), -(GA4_FRESH_DAYS - 1))
        );
      })
      .map((r) => `${r.kind}|${r.period}|${r.start}`),
  );
  const missing = (kinds: string[], period: Ga4Period, start: string) =>
    kinds.some((k) => !have.has(`${k}|${period}|${start}`));
  const breakdowns = GA4_PERIOD_KINDS.map((k) => PERIOD_KIND[k]);
  const users = new Set<string>();
  const parts = new Set<string>();
  const check = (period: Ga4Period, start: string, month: string) => {
    if (missing(["site"], period, start)) users.add(month);
    if (missing(breakdowns, period, start)) parts.add(month);
  };
  for (const m of monthsWanted) if (m < monthStart(skipFrom)) check("month", m, m);
  // A week is read with the month its Monday is in.
  for (const w of weeks) if (w < weekStart(skipFrom)) check("week", w, monthStart(w));
  const months = [...new Set([...users, ...parts])].sort().reverse();
  if (months.length)
    ctx.log(`GA4 daily: reading week and month users again for ${months.join(", ")} (raw days)`);
  return months.flatMap((m): Item[] => [
    ...(users.has(m)
      ? [
          {
            table: "users" as const,
            from: latest(m, first),
            to: earliest(monthEnd(m), today),
            // The month's last week is read to its Sunday, in the next month.
            weekTo: earliest(addDays(weekStart(monthEnd(m)), 6), today),
            part: 0,
            offset: 0,
          },
        ]
      : []),
    ...(parts.has(m) ? periodItems(m, first, today) : []),
  ]);
}
