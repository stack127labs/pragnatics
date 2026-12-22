// Marks kept per day in totals_day_state: page reports read, days cut short, and days asked again in pieces.
import { type AnalyticsKind, analyticsMonths, markAnalytics } from "@pragnatics/db";
import { and, eq, or, sql } from "drizzle-orm";
import { upsert } from "../bing.ts";
import { inSpans } from "../ga4-bigquery.ts";
import { midnight } from "../ga4-hours.ts";
import type { Ctx, Item, Tx } from "./context.ts";
import { addDays, dayIn, latest } from "./days.ts";
import { smallerPieces } from "./split-pieces.ts";
import { totalsBreakdowns, totalsDayState } from "./tables.ts";

/** Marks the counting copy's months of [from, to] for the totals tables a page wrote. */
export async function markTotals(
  tx: Tx,
  ctx: Ctx,
  kinds: AnalyticsKind[],
  from: string,
  to: string,
) {
  for (const kind of kinds)
    await markAnalytics(tx, ctx.connectorId, kind, analyticsMonths(from, to));
}

/** Day state rows of some days for one kind: a flag set (or every day of a range reset). */
export async function dayFlags(
  tx: Tx,
  ctx: Ctx,
  kind: string,
  flag: "rowLimit" | "otherRows" | null,
  days: Iterable<string>,
) {
  const rows = [...new Set(days)].map((start) => ({
    connectorId: ctx.connectorId,
    period: "day" as const,
    start,
    kind,
    ...(flag ? { [flag]: true } : {}),
    readAt: ctx.now(),
  }));
  await upsert(
    tx,
    totalsDayState,
    [totalsDayState.connectorId, totalsDayState.period, totalsDayState.start, totalsDayState.kind],
    rows,
  );
}

/** totals_day_state kind of a day whose page report was copied. */
export const PAGE_READ = "read:page";

/**
 * Marks the days of a finished page report read: when each day's rows hold
 * GA4's numbers up to (`in_until`), and whether that is the whole day
 * (`complete`). GA4 sends numbers late and in order, so a page report read
 * now has what the site's stored numbers have, at most (as answers work it
 * out: packages/stats/src/not-in-yet.ts): a final day, or a day before the
 * newest day with numbers, is whole; that newest day up to the end of its
 * last site hour with numbers (its end without hours); a later day nothing.
 * The site's numbers were read before this report (the day totals first in
 * the daily job, the today job every 15 minutes), so this is never later
 * than what the report holds. Never after now either.
 */
export async function markPageRead(tx: Tx, ctx: Ctx, from: string, to: string) {
  const now = ctx.now();
  const [row] = await tx.execute<{ busy: string | null; final: string | null }>(sql`
    select
      (select max(date)::text from totals_days where connector_id = ${ctx.connectorId}
        and (visitors > 0 or visits > 0 or engaged_visits > 0 or pageviews > 0 or events > 0
          or visit_seconds > 0 or engagement_seconds > 0 or new_visitors > 0
          or key_events > 0 or revenue > 0)) as busy,
      (select max(start)::text from totals_day_state where connector_id = ${ctx.connectorId}
        and period = 'day' and kind = 'site' and final) as final`);
  const raw = ctx.copied.at(-1)?.[1];
  const inDay = [row?.busy, row?.final, raw]
    .filter((d): d is string => !!d)
    .sort()
    .at(-1);
  const settled = addDays(dayIn(ctx.config.timeZone, now), -2);
  let lastHour: number | null = null;
  if (inDay && inDay === row?.busy && inDay !== row?.final && inDay !== raw) {
    const [h] = await tx.execute<{ until: number | null }>(sql`
      select (extract(epoch from max(starts_at + minutes * interval '1 minute')) * 1000)::float8
        as until from totals_hours
      where connector_id = ${ctx.connectorId} and kind = 'site' and date = ${inDay}::date`);
    lastHour = h?.until == null ? null : Number(h.until);
  }
  const rows: (typeof totalsDayState.$inferInsert)[] = [];
  for (let d = latest(from, ctx.firstDay ?? from); d <= to; d = addDays(d, 1)) {
    if (inSpans(ctx.copied, d)) continue;
    const start = midnight(d, ctx.zoneOn(d));
    const end = midnight(addDays(d, 1), ctx.zoneOn(addDays(d, 1)));
    let until: number;
    if (d < settled || (inDay && d < inDay)) until = end;
    else if (!inDay || d > inDay) until = start;
    else until = lastHour === null ? end : Math.min(end, lastHour);
    until = Math.max(start, Math.min(until, now.getTime()));
    rows.push({
      connectorId: ctx.connectorId,
      period: "day",
      start: d,
      kind: PAGE_READ,
      final: d < settled,
      complete: until >= end,
      inUntil: new Date(until),
      readAt: now,
    });
  }
  await upsert(
    tx,
    totalsDayState,
    [totalsDayState.connectorId, totalsDayState.period, totalsDayState.start, totalsDayState.kind],
    rows,
  );
}

export const rangeWhere = (ctx: Ctx, from: string, to: string, column = "date") =>
  sql`connector_id = ${ctx.connectorId} and ${sql.raw(column)} between ${from} and ${to}`;

/** Days of [from, to] whose page split was cut short: an "(other)" row, or the row limit. */
export async function cutDays(tx: Tx, ctx: Ctx, from: string, to: string): Promise<string[]> {
  const rows = await tx
    .select({ day: totalsDayState.start })
    .from(totalsDayState)
    .where(
      and(
        rangeWhere(ctx, from, to, "start"),
        eq(totalsDayState.period, "day"),
        eq(totalsDayState.kind, "page_split"),
        or(eq(totalsDayState.otherRows, true), eq(totalsDayState.rowLimit, true)),
      ),
    )
    .orderBy(totalsDayState.start);
  return rows.map((r) => r.day).filter((d) => !inSpans(ctx.copied, d));
}

/**
 * Starts a page split day asked again: its rows go (the pieces write them
 * again), it is flagged cut short until its last piece is read, and the
 * first report's pieces are the first level's (that report may be the one
 * cut; later reports start from the whole day).
 */
export async function startRedoDay(
  ctx: Ctx,
  item: Item,
  save: (tx: Tx, next: Item | null) => Promise<void>,
) {
  const redo = item.redo as NonNullable<Item["redo"]>;
  const day = redo.days[0] as string;
  await ctx.db.transaction(async (tx) => {
    await tx
      .delete(totalsBreakdowns)
      .where(and(rangeWhere(ctx, day, day), eq(totalsBreakdowns.kind, "page_split")));
    await tx
      .update(totalsDayState)
      .set({ rowLimit: false, otherRows: true })
      .where(
        and(
          rangeWhere(ctx, day, day, "start"),
          eq(totalsDayState.period, "day"),
          eq(totalsDayState.kind, "page_split"),
        ),
      );
    await markTotals(tx, ctx, ["totals_breakdowns", "totals_day_state"], day, day);
    redo.pieces = smallerPieces({ filters: [] });
    redo.asked = redo.pieces.length;
    redo.cut = false;
    item.part = 0;
    item.offset = 0;
    delete item.carry;
    await save(tx, item);
  });
}

/**
 * A day asked again in pieces is read: flagged cut short by GA4 only when a
 * piece still was (a piece that still had more rows than the limit flagged
 * the row limit as it was written).
 */
export async function endRedoDay(tx: Tx, ctx: Ctx, redo: NonNullable<Item["redo"]>) {
  const day = redo.days[0] as string;
  const [state] = await tx
    .update(totalsDayState)
    .set({ otherRows: redo.cut })
    .where(
      and(
        rangeWhere(ctx, day, day, "start"),
        eq(totalsDayState.period, "day"),
        eq(totalsDayState.kind, "page_split"),
      ),
    )
    .returning({ rowLimit: totalsDayState.rowLimit });
  if (redo.cut || state?.rowLimit)
    ctx.log(
      `GA4 split ${day}: still cut short after ${redo.asked} pieces; the day keeps its note (a BigQuery export has every row)`,
    );
}
