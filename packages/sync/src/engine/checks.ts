// Which days get checked and when: the daily checks, checks a run left open, campaign days left unverified, and manual re-imports.

import { PragnaticsError } from "@pragnatics/core";
import type { Database } from "@pragnatics/db";
import { and, eq, gte, isNotNull, isNull, like, lt, ne, or, sql } from "drizzle-orm";
import { rawFloor } from "../retention.ts";
import { getCursor, setCursor } from "./bookkeeping.ts";
import { checkDay, MAX_AUTO_REPAIRS } from "./check-day.ts";
import {
  DAY,
  events,
  floorTo,
  HOUR,
  pageviews,
  type RunCtx,
  type SyncOptions,
  syncChecks,
} from "./context.ts";
import { importRange } from "./import-range.ts";
import { markPropertiesPending } from "./properties.ts";

/** Wait before trying a failed repair again (the service may still be catching up). */
const REPAIR_RETRY_MS = 6 * HOUR;
/** Recent complete days that are checked again, for rows that arrive late. */
const RECHECK_DAYS = 3;

/**
 * The first UTC day whose rows are all kept (checks and repairs are UTC days),
 * or undefined when raw retention removed nothing.
 */
function checkFloor(ctx: RunCtx) {
  const at = ctx.rawFloor?.at;
  return at ? new Date(Math.ceil(at.getTime() / DAY) * DAY) : undefined;
}

/** Check rows of days whose raw rows are kept (all, when retention removed nothing). */
function keptDays(floor: { day: string; at?: Date } | null | undefined) {
  if (!floor) return undefined;
  const at = floor.at ?? new Date(`${floor.day}T00:00:00Z`);
  return gte(
    syncChecks.day,
    new Date(Math.ceil(at.getTime() / DAY) * DAY).toISOString().slice(0, 10),
  );
}

export async function resumeChecks(ctx: RunCtx, repairing: boolean) {
  const { db } = ctx.conn;
  const { connectorId } = ctx.target;
  while (ctx.timeLeft()) {
    const repairs = await db
      .select({ day: syncChecks.day })
      .from(syncChecks)
      .where(
        and(
          eq(syncChecks.connectorId, connectorId),
          eq(syncChecks.recoverCampaigns, false),
          keptDays(ctx.rawFloor),
          repairing
            ? isNotNull(syncChecks.repairCursor)
            : and(isNull(syncChecks.repairCursor), isNotNull(syncChecks.comparison)),
        ),
      )
      .orderBy(syncChecks.day)
      .limit(5);
    if (!repairs.length) return true;
    for (const row of repairs) {
      if (!ctx.timeLeft()) break;
      const day = new Date(`${row.day}T00:00:00Z`);
      const cursor = await getCursor(db, connectorId, "checks");
      if (!(await checkDay(ctx, day, { advance: cursor?.getTime() === day.getTime(), repairing })))
        return false;
    }
  }
  ctx.stats.more = true;
  return false;
}

/** Compares each complete UTC day with the service, and retries earlier failed repairs. */
export async function syncChecksStream(ctx: RunCtx) {
  const { db } = ctx.conn;
  const { connectorId } = ctx.target;
  const dataCursor = await getCursor(db, connectorId, "data");
  if (!dataCursor) return;
  const lastCompleteDay = floorTo(new Date(dataCursor.getTime() - ctx.overlapMs), DAY);
  let day: Date | null = await getCursor(db, connectorId, "checks");
  if (!day) {
    const [first] = await db.execute<{ at: Date | null }>(sql`
      select least(
        (select min(viewed_at) from ${pageviews} where connector_id = ${connectorId}),
        (select min(occurred_at) from ${events} where connector_id = ${connectorId}),
        (select min(day)::timestamp at time zone 'UTC' from ${syncChecks} where connector_id = ${connectorId})
      ) as at
    `);
    if (!first?.at) return;
    day = floorTo(new Date(first.at), DAY);
    await setCursor(db, connectorId, "checks", day);
  }
  // Days raw retention removed have no rows to check.
  const floor = checkFloor(ctx);
  if (floor && day < floor) {
    day = floor;
    await setCursor(db, connectorId, "checks", day);
  }

  while (day < lastCompleteDay) {
    if (!ctx.timeLeft()) {
      ctx.stats.more = true;
      return;
    }
    if (!(await checkDay(ctx, day, { advance: true }))) return;
    day = new Date(day.getTime() + DAY);
  }

  // Check again, hours apart: the last few days (rows can arrive late, after
  // a day was first checked) and earlier mismatches not yet repaired.
  const recent = new Date(lastCompleteDay.getTime() - RECHECK_DAYS * DAY)
    .toISOString()
    .slice(0, 10);
  const retry = await db
    .select({ day: syncChecks.day, repairs: syncChecks.repairs })
    .from(syncChecks)
    .where(
      and(
        eq(syncChecks.connectorId, connectorId),
        isNotNull(syncChecks.details),
        or(ne(syncChecks.status, "incomplete"), eq(syncChecks.differenceCount, 0)),
        isNull(syncChecks.repairCursor),
        isNull(syncChecks.comparison),
        lt(syncChecks.checkedAt, new Date(ctx.now().getTime() - REPAIR_RETRY_MS)),
        keptDays(ctx.rawFloor),
        or(
          // Every status: a service can lose data and later receive late rows.
          gte(syncChecks.day, recent),
          and(eq(syncChecks.status, "mismatch"), lt(syncChecks.repairs, MAX_AUTO_REPAIRS)),
        ),
      ),
    )
    .orderBy(syncChecks.day)
    .limit(5);
  for (const row of retry) {
    if (!ctx.timeLeft()) {
      ctx.stats.more = true;
      return;
    }
    const day = new Date(`${row.day}T00:00:00Z`);
    if (!(await checkDay(ctx, day))) return;
  }
}

/**
 * Days with check work still open: a comparison or repair in progress, or
 * campaign tags that automatic limits left unverified.
 */
export async function openCheckDays(db: Database, connectorId: string) {
  const floor = await rawFloor(db, connectorId);
  return db.$count(
    syncChecks,
    and(
      eq(syncChecks.connectorId, connectorId),
      keptDays(floor),
      or(
        isNotNull(syncChecks.repairCursor),
        isNotNull(syncChecks.comparison),
        eq(syncChecks.recoverCampaigns, true),
        like(syncChecks.reason, "%unverified campaign tags%"),
      ),
    ),
  );
}

/**
 * Days with campaign tags that automatic limits left unverified, or whose
 * deliberate recovery is in progress. A history copy recovers them.
 */
export function unverifiedCampaignDays(
  db: Database,
  connectorId: string,
  limit?: number,
  floor?: { day: string } | null,
) {
  const query = db
    .select({ day: syncChecks.day })
    .from(syncChecks)
    .where(
      and(
        eq(syncChecks.connectorId, connectorId),
        keptDays(floor),
        or(
          eq(syncChecks.recoverCampaigns, true),
          like(syncChecks.reason, "%unverified campaign tags%"),
        ),
      ),
    )
    .orderBy(syncChecks.day);
  return limit ? query.limit(limit) : query;
}

export async function recoverDeferredCampaigns(ctx: RunCtx) {
  while (ctx.timeLeft()) {
    const days = await unverifiedCampaignDays(ctx.conn.db, ctx.target.connectorId, 5, ctx.rawFloor);
    if (!days.length) return;
    for (const { day } of days) {
      if (!ctx.timeLeft()) return;
      ctx.log(`Recovering clipped campaign tags for ${day}.`);
      const done = await checkDay(ctx, new Date(`${day}T00:00:00Z`), {
        manual: true,
        recoverCampaigns: true,
      });
      if (!done) return;
    }
  }
}

/** Manual repair: re-import whole UTC days, then check each one again. */
export async function reimportDays(
  ctx: RunCtx,
  { from, to, recoverCampaigns }: NonNullable<SyncOptions["reimport"]>,
) {
  let start = floorTo(from, DAY);
  const end = new Date(Math.min(Math.ceil(to.getTime() / DAY) * DAY, ctx.now().getTime()));
  const floor = checkFloor(ctx);
  if (floor && start < floor) {
    ctx.log(
      `Raw rows before ${floor.toISOString().slice(0, 10)} were saved as daily totals and removed (raw data retention): they are not imported again.`,
    );
    start = floor;
  }
  ctx.log(`Re-importing ${start.toISOString()} → ${end.toISOString()}.`);
  const lastComplete = floorTo(ctx.now(), DAY);
  if (recoverCampaigns && end > lastComplete)
    throw new PragnaticsError(
      "Campaign recovery requires complete UTC days. Retry after the day ends.",
    );
  for (let day = start; day < end; day = new Date(day.getTime() + DAY)) {
    if (!ctx.timeLeft()) {
      ctx.stats.more = true;
      return;
    }
    if (day >= lastComplete) {
      if (await importRange(ctx, day, end, false, undefined, "manual-current"))
        await markPropertiesPending(ctx, day, end);
    } else if (!(await checkDay(ctx, day, { manual: true, recoverCampaigns }))) {
      return;
    }
  }
}
