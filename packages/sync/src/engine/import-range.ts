// Copies a time range window by window (importRange), each window saved with its cursor, and the regular data sync built on it (syncData).

import {
  type AnalyticsConnector,
  CAMPAIGN_DAY_REQUESTS,
  CAMPAIGN_ROLLING_REQUESTS,
  CampaignBudgetExceeded,
  type ConnectorContext,
  WindowTooLargeError,
} from "@pragnatics/connectors";
import { ingestBatch } from "@pragnatics/core";
import type { Database } from "@pragnatics/db";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { getCursor, saveRejects, setCursor } from "./bookkeeping.ts";
import {
  add,
  DAY,
  floorTo,
  isPermanentFailure,
  MINUTE,
  type RunCtx,
  SyncStepError,
  syncChecks,
  syncWindowWork,
} from "./context.ts";
import { markPropertiesPending } from "./properties.ts";

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** A copied window in words: "Nov 17, 2026, 00:00 to 06:00 UTC" (another day named when it ends on one). */
export function windowText(start: Date, end: Date): string {
  const day = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
  const time = (d: Date) => d.toISOString().slice(11, 16);
  const sameDay = start.toISOString().slice(0, 10) === end.toISOString().slice(0, 10);
  return `${day(start)}, ${time(start)} to ${sameDay ? "" : `${day(end)}, `}${time(end)} UTC`;
}

function windowCheckpoint(db: Database, connectorId: string, scope: string) {
  const lane = and(eq(syncWindowWork.connectorId, connectorId), eq(syncWindowWork.scope, scope));
  const work: NonNullable<ConnectorContext["windowWork"]> = {
    async load<T>(key: string) {
      const [row] = await db
        .select({ value: syncWindowWork.value })
        .from(syncWindowWork)
        .where(and(lane, eq(syncWindowWork.key, key)));
      return row ? (JSON.parse(row.value.encoded) as T) : undefined;
    },
    async save(key, checkpoint, forgetPrefix) {
      // Encoding as text inside JSONB preserves escaped NULs and lone surrogates
      // until the connector can validate and sanitize individual rows.
      const value = { encoded: JSON.stringify(checkpoint) };
      await db.transaction(async (tx) => {
        if (forgetPrefix !== undefined)
          await tx
            .delete(syncWindowWork)
            .where(and(lane, like(syncWindowWork.key, `${forgetPrefix}%`)));
        await tx
          .insert(syncWindowWork)
          .values({ connectorId, scope, key, value })
          .onConflictDoUpdate({
            target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
            set: { value },
          });
      });
    },
  };
  return { lane, work };
}

/** Reserve before calling Umami so a crash cannot reset the automatic limit. */
async function reserveCampaignRequest(ctx: RunCtx, days: readonly string[]) {
  const connectorId = ctx.target.connectorId;
  const scope = "campaign-budget";
  const now = ctx.now().getTime();
  const rollingKey = "rolling";
  await ctx.conn.db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(syncWindowWork)
      .where(
        and(
          eq(syncWindowWork.connectorId, connectorId),
          eq(syncWindowWork.scope, scope),
          inArray(syncWindowWork.key, [rollingKey, ...days]),
        ),
      );
    const values = new Map(rows.map((r) => [r.key, r.value.encoded]));
    const recent = (JSON.parse(values.get(rollingKey) ?? "[]") as number[]).filter(
      (at) => at > now - DAY,
    );
    if (recent.length >= CAMPAIGN_ROLLING_REQUESTS)
      throw new CampaignBudgetExceeded(
        `The connector used its ${CAMPAIGN_ROLLING_REQUESTS} automatic campaign recovery requests in the last 24 hours`,
      );
    const counts = days.map((day) => {
      const count = Number(values.get(day) ?? 0);
      if (count >= CAMPAIGN_DAY_REQUESTS)
        throw new CampaignBudgetExceeded(
          `The connector used its ${CAMPAIGN_DAY_REQUESTS} automatic campaign recovery requests for ${day}`,
        );
      return { key: day, checkpoint: count + 1 };
    });
    for (const { key, checkpoint } of [
      ...counts,
      { key: rollingKey, checkpoint: [...recent, now] },
    ]) {
      await tx
        .insert(syncWindowWork)
        .values({
          connectorId,
          scope,
          key,
          value: { encoded: JSON.stringify(checkpoint) },
        })
        .onConflictDoUpdate({
          target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
          set: { value: sql`excluded.value` },
        });
    }
  });
}

/**
 * Reads [from, to) window by window and stores it. With `moveCursor`, each
 * window is saved together with the data cursor (regular syncs); without it,
 * the range is only re-read (repairs). Returns false if time ran out.
 */
export async function importRange(
  ctx: RunCtx,
  from: Date,
  to: Date,
  moveCursor: boolean,
  repairDay?: string,
  scope = moveCursor ? "data" : repairDay ? `repair:${repairDay}` : "overlap",
): Promise<boolean> {
  const { conn, connector, target, stats } = ctx;
  let windowMs = ctx.maxWindowMs;
  const { lane, work } = windowCheckpoint(conn.db, target.connectorId, scope);
  let pinned = await work.load<{ from: string; to: string }>("range");
  // Never bring back rows of days raw retention saved as totals and removed.
  const floor = ctx.rawFloor?.at;
  if (floor) {
    if (pinned && new Date(pinned.from) < floor) {
      await conn.db.delete(syncWindowWork).where(lane);
      pinned = undefined;
    }
    if (from < floor) from = floor;
  }
  // The overlap start and moving range end can change while a window is in progress.
  // Finish the pinned window before scheduling another request for this lane.
  while (pinned || from < to) {
    if (!ctx.timeLeft()) {
      stats.more = true;
      return false;
    }
    const start = pinned ? new Date(pinned.from) : from;
    const end = pinned
      ? new Date(pinned.to)
      : new Date(
          Math.min(from.getTime() + windowMs, to.getTime(), floorTo(from, DAY).getTime() + DAY),
        );
    if (!pinned) await work.save("range", { from: start.toISOString(), to: end.toISOString() });
    let batch: Awaited<ReturnType<AnalyticsConnector["readWindow"]>>;
    try {
      batch = await connector.readWindow(start, end, {
        ...ctx,
        windowWork: work,
        reserveCampaignRequest: (days) => reserveCampaignRequest(ctx, days),
      });
    } catch (error) {
      const span = end.getTime() - start.getTime();
      if (error instanceof WindowTooLargeError && span > error.minimumWindowMs) {
        windowMs = Math.max(error.minimumWindowMs, Math.floor(span / 2));
        pinned = {
          from: start.toISOString(),
          to: new Date(start.getTime() + windowMs).toISOString(),
        };
        // Replace the rejected probe and pin its smaller range in the same transaction.
        await work.save("range", pinned, "");
        continue;
      }
      if (ctx.signal.aborted) throw error;
      if (isPermanentFailure(error)) await conn.db.delete(syncWindowWork).where(lane);
      throw new SyncStepError(`Reading ${windowText(start, end)}`, error);
    }

    let counts: Awaited<ReturnType<typeof ingestBatch>>;
    let rejected = 0;
    try {
      ({ counts, rejected } = await conn.db.transaction(async (tx) => {
        const counts = await ingestBatch(tx, target, batch);
        const rejected = await saveRejects(tx, target.connectorId, batch.rejected);
        await tx.delete(syncWindowWork).where(lane);
        if (moveCursor) await setCursor(tx, target.connectorId, "data", end);
        if (repairDay) {
          await markPropertiesPending(ctx, start, end, tx);
          await tx
            .update(syncChecks)
            .set({ repairCursor: end })
            .where(
              and(eq(syncChecks.connectorId, target.connectorId), eq(syncChecks.day, repairDay)),
            );
        }
        return { counts, rejected };
      }));
    } catch (error) {
      throw new SyncStepError(`Saving ${windowText(start, end)}`, error);
    }

    add(stats, "windows", 1);
    add(stats, "pageviews", counts.pageviews);
    add(stats, "events", counts.events);
    add(stats, "visits", counts.visits);
    add(stats, "visitors", counts.visitors);
    add(stats, "requests", batch.requests);
    add(stats, "rejected", rejected);
    ctx.log(
      `${start.toISOString()} → ${end.toISOString()}: ${counts.pageviews} pageviews, ${counts.events} events${rejected ? `, ${rejected} rows set aside` : ""}`,
    );

    // Grow small windows again, up to the maximum.
    if (pinned) windowMs = Math.min(windowMs, end.getTime() - start.getTime());
    if (batch.pageviews.length + batch.events.length < 10_000)
      windowMs = Math.min(ctx.maxWindowMs, windowMs * 2);
    // A resumed overlap could be wholly before the current range, or overlap it.
    if (start <= from && end > from) from = end;
    else if (!pinned) from = end;
    pinned = undefined;
  }
  return true;
}

/** Pageviews and events, from the cursor (minus overlap) to now. */
export async function syncData(ctx: RunCtx) {
  const { db } = ctx.conn;
  const cursor = await getCursor(db, ctx.target.connectorId, "data");
  let from: Date;
  if (cursor) {
    // New data first, so the cursor always moves forward even when a run has
    // little time. Then re-read the overlap before the old cursor for late rows.
    if (!(await importRange(ctx, cursor, ctx.now(), true))) return;
    ctx.stats.dataCaughtUp = true;
    await importRange(ctx, new Date(cursor.getTime() - ctx.overlapMs), cursor, false);
    return;
  } else {
    let start: Date | null;
    try {
      start = await ctx.connector.dataStart(ctx);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      throw new SyncStepError(`Finding where ${ctx.service}'s data starts`, error);
    }
    if (!start) {
      ctx.log(`${ctx.service} has no data yet.`);
      ctx.stats.dataCaughtUp = true;
      return;
    }
    from = floorTo(start, MINUTE);
    await setCursor(db, ctx.target.connectorId, "checks", floorTo(start, DAY));
    ctx.log(`First import: reading history from ${from.toISOString()}.`);
  }
  if (await importRange(ctx, from, ctx.now(), true)) ctx.stats.dataCaughtUp = true;
}
