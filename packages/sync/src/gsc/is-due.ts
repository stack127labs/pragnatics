// Says whether a Search Console connector has work now (gscDue) and sums up a finished run in one line (gscSummary).
import type { Database, schema } from "@pragnatics/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { dailyDueAt, dueBy, failedRetryAt } from "../due.ts";
import { type SyncRunStats, syncRuns, syncState, WEEKLY_EVERY_MS } from "./context.ts";

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface GscDue {
  daily: boolean;
  /** The first copy of 16 months is not finished. */
  history: boolean;
  /** URL inspection of the top pages is due. */
  weekly: boolean;
  /** Google answered with a quota error: no calls before this time. */
  retryAt: Date | null;
}

async function cursors(db: Database, connectorId: string) {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  return (stream: schema.SyncStream) => rows.find((r) => r.stream === stream)?.cursor ?? null;
}

/** What a Search Console connector has to do now. */
export async function gscDue(db: Database, connectorId: string, now: Date): Promise<GscDue> {
  const cursor = await cursors(db, connectorId);
  const cooldown = cursor("properties");
  const retryAt = cooldown && cooldown > now ? cooldown : null;
  const none = { daily: false, history: false, weekly: false };
  if (retryAt) return { ...none, retryAt };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now)) return { ...none, retryAt: null };
  const since = (stream: schema.SyncStream) => {
    const at = cursor(stream);
    return at ? now.getTime() - at.getTime() : Number.POSITIVE_INFINITY;
  };
  return {
    daily: dueBy(dailyDueAt(cursor("gsc_daily")), now),
    history: cursor("gsc_history") === null,
    weekly: since("gsc_weekly") >= WEEKLY_EVERY_MS,
    retryAt: null,
  };
}

/** One line about a Search Console run, for the worker log and the CLI. */
export function gscSummary(stats: SyncRunStats): string {
  const g = stats.gsc ?? {};
  const parts = [
    g.daily ? "daily job done" : "daily job not done",
    `${g.days ?? 0} days read`,
    `${g.rows ?? 0} rows written`,
  ];
  if (g.historyFinished) parts.push("first copy of 16 months done");
  else if (g.historyLeft) parts.push(`first copy: ${g.historyLeft} days left`);
  if (g.weeklyFinished) parts.push(`URL inspection done (${g.inspected ?? 0} pages)`);
  else if (g.inspectLeft) parts.push(`URL inspection: ${g.inspectLeft} pages left`);
  parts.push(`${stats.requests ?? 0} requests`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  if (stats.propertiesRetryAt)
    parts.push(`Google asked to slow down: no calls until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}
