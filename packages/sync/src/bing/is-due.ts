// Says whether a Bing connector has work now (bingDue: the daily job, a new Friday week) and sums up a finished run in one line (bingSummary).
import type { Database, schema } from "@pragnatics/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { dailyDueAt, dueBy, failedRetryAt } from "../due.ts";
import { bingPages, type SyncRunStats, syncRuns, syncState } from "./context.ts";

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface BingDue {
  daily: boolean;
  /** The Friday week (YYYY-MM-DD) waiting for its weekly job, or null. */
  weekly: string | null;
  /** Bing asked to slow down: no calls before this time. */
  retryAt: Date | null;
}

async function cursors(db: Database, connectorId: string) {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  return (stream: schema.SyncStream) => rows.find((r) => r.stream === stream)?.cursor ?? null;
}

/** The newest Friday week Pragnatics has and whose weekly job is not done, or null. */
export async function weekWaiting(db: Database, connectorId: string): Promise<string | null> {
  const cursor = await cursors(db, connectorId);
  const [row] = await db
    .select({ week: sql<string | null>`max(${bingPages.week})` })
    .from(bingPages)
    .where(eq(bingPages.connectorId, connectorId));
  const latest = row?.week ?? null;
  const done = cursor("bing_weekly")?.toISOString().slice(0, 10) ?? null;
  return latest && (!done || latest > done) ? latest : null;
}

/** What a Bing connector has to do now. */
export async function bingDue(db: Database, connectorId: string, now: Date): Promise<BingDue> {
  const cursor = await cursors(db, connectorId);
  const cooldown = cursor("properties");
  const retryAt = cooldown && cooldown > now ? cooldown : null;
  if (retryAt) return { daily: false, weekly: null, retryAt };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now)) return { daily: false, weekly: null, retryAt: null };
  const daily = cursor("bing_daily");
  return {
    daily: dueBy(dailyDueAt(daily), now),
    weekly: await weekWaiting(db, connectorId),
    retryAt: null,
  };
}

/** One line about a Bing run, for the worker log and the CLI. */
export function bingSummary(stats: SyncRunStats): string {
  const b = stats.bing ?? {};
  const parts = [b.daily ? "daily job done" : "daily job not due", `${b.rows ?? 0} rows written`];
  if (b.week)
    parts.push(
      b.weeklyFinished
        ? `weekly job for ${b.week} done`
        : `weekly job for ${b.week}: ${b.weeklyDone ?? 0} items done, ${b.weeklyLeft ?? "?"} left`,
    );
  parts.push(`${stats.requests ?? 0} requests`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  if (stats.propertiesRetryAt) parts.push(`Bing asked to wait until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}
