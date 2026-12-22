// Says whether a GitHub connector has work now (githubDue), sums up a finished run in one line (githubSummary) and warns about a token that expires soon.
import type { Database, schema } from "@pragnatics/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { dailyDueAt, dueBy, failedRetryAt } from "../due.ts";
import {
  type SyncRunStats,
  syncRuns,
  syncState,
  syncWindowWork,
  TOKEN_WARNING_MS,
} from "./context.ts";
import { workLane } from "./writes.ts";

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface GithubDue {
  daily: boolean;
  /** A pass over the lists is waiting to continue. */
  lists: boolean;
  /** GitHub asked to wait (or the hourly limit is reached): no calls before this time. */
  retryAt: Date | null;
}

export async function cursors(db: Database, connectorId: string) {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  return (stream: schema.SyncStream) => rows.find((r) => r.stream === stream)?.cursor ?? null;
}

export async function passWaiting(db: Database, connectorId: string) {
  return (await db.$count(syncWindowWork, workLane(connectorId))) > 0;
}

/** What a GitHub connector has to do now. */
export async function githubDue(db: Database, connectorId: string, now: Date): Promise<GithubDue> {
  const cursor = await cursors(db, connectorId);
  const cooldown = cursor("properties");
  if (cooldown && cooldown > now) return { daily: false, lists: false, retryAt: cooldown };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now)) return { daily: false, lists: false, retryAt: null };
  const daily = cursor("github_daily");
  return {
    daily: dueBy(dailyDueAt(daily), now),
    lists: await passWaiting(db, connectorId),
    retryAt: null,
  };
}

/** One line about a GitHub run, for the worker log and the CLI. */
export function githubSummary(stats: SyncRunStats, now = new Date()): string {
  const g = stats.github ?? {};
  const parts = [g.daily ? "daily job done" : "daily job not due", `${g.rows ?? 0} rows written`];
  if (g.pass)
    parts.push(
      g.passFinished
        ? `${g.pass === "history" ? "full history copied" : "new items read"}`
        : `${g.pass === "history" ? "history copy" : "new items"}: ${g.pages ?? 0} pages read, waiting: ${(g.listsLeft ?? []).join(", ") || "-"}`,
    );
  parts.push(`${stats.requests ?? 0} requests`);
  if (g.notModified) parts.push(`${g.notModified} not changed`);
  if (g.rateRemaining !== undefined && g.rateRemaining !== null)
    parts.push(`${g.rateRemaining} calls left this hour`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  for (const s of g.skipped ?? []) parts.push(s);
  const warning = tokenWarning(g.tokenExpiresAt ?? null, now);
  if (warning) parts.push(warning);
  if (stats.propertiesRetryAt) parts.push(`GitHub asked to wait until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}

/** "token expires on …" from a week before, "token expired on …" after. */
export function tokenWarning(expiresAt: string | null, now: Date): string | null {
  if (!expiresAt) return null;
  const at = new Date(expiresAt);
  const left = at.getTime() - now.getTime();
  if (left > TOKEN_WARNING_MS) return null;
  const day = at.toISOString().slice(0, 10);
  return left <= 0
    ? `token expired on ${day}: make a new one and run pnpm cli connector set-github`
    : `token expires on ${day}: make a new one and run pnpm cli connector set-github`;
}
