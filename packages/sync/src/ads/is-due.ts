// Says whether an ad connector has work now (adsDue) and sums up a finished run in one line (adsSummary).

import { AD_NETWORKS, adSettings, isAdType } from "@pragnatics/connectors";
import type { Database, schema } from "@pragnatics/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { dailyDueAt, dueBy, failedRetryAt } from "../due.ts";
import { connectors, type SyncRunStats, syncRuns, syncState } from "./context.ts";
import { cappedBelow, incompleteDue, metricsOld, retryOk } from "./day-rules.ts";

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface AdsDue {
  daily: boolean;
  /** The first copy is not finished. */
  history: boolean;
  /**
   * Stored days lack metrics of the current catalog (and may be read again
   * now), their pages stopped at a lower page limit than the connector's
   * now, or their pages ended incomplete and may be read again now.
   */
  reread: boolean;
  /** The network asked to slow down: no calls before this time. */
  retryAt: Date | null;
}

export async function adsDue(db: Database, connectorId: string, now: Date): Promise<AdsDue> {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  const cursor = (stream: schema.SyncStream) =>
    rows.find((r) => r.stream === stream)?.cursor ?? null;
  const cooldown = cursor("properties");
  const retryAt = cooldown && cooldown > now ? cooldown : null;
  if (retryAt) return { daily: false, history: false, reread: false, retryAt };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now))
    return { daily: false, history: false, reread: false, retryAt: null };
  const [old] = await db.execute<{ any: boolean }>(sql`
    select exists (select 1 from ad_day_state where connector_id = ${connectorId}::uuid
      and ${metricsOld} and ${retryOk(now)}) as any`);
  // Days capped by a lower page limit than the connector's now: read again.
  const limit = await pageLimitOf(db, connectorId);
  const [capped] = limit
    ? await db.execute<{ any: boolean }>(sql`
        select exists (select 1 from ad_day_state s where s.connector_id = ${connectorId}::uuid
          and (${cappedBelow(limit)} or ${incompleteDue(now)})) as any`)
    : [];
  return {
    // A daily job a run left unfinished (even a forced one, the day after the
    // last one finished) goes on at once.
    daily: cursor("ads_daily_pages") !== null || dueBy(dailyDueAt(cursor("ads_daily")), now),
    history: cursor("ads_history") === null,
    // Days whose totals or pages lack the current catalog's metrics, whose
    // pages stopped at a lower page limit than now, or whose pages ended
    // incomplete and may be read again now.
    reread: old?.any === true || capped?.any === true,
    retryAt: null,
  };
}

/** The connector's page limit, when it reads page rows (else 0). */
async function pageLimitOf(db: Database, connectorId: string): Promise<number> {
  const [c] = await db
    .select({ type: connectors.type, config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, connectorId));
  if (!c || !isAdType(c.type) || !AD_NETWORKS[c.type].pages) return 0;
  try {
    return adSettings(c.type, c.config).pageLimit;
  } catch {
    // Settings it can't read: the run itself says what is wrong.
    return 0;
  }
}

/** One line about an ad connector's run, for the worker log and the CLI. */
export function adsSummary(stats: SyncRunStats): string {
  const a = stats.ads ?? {};
  const parts = [
    a.daily ? "daily job done" : "daily job not done",
    `${a.days ?? 0} days read`,
    `${a.rows ?? 0} rows written`,
  ];
  if (a.historyFinished) parts.push("first copy done");
  else if (a.historyLeft) parts.push(`first copy: ${a.historyLeft} days of pages left`);
  if (a.rereadFinished) parts.push("older days read again for new metrics");
  else if (a.rereadLeft) parts.push(`new metrics: ${a.rereadLeft} older days left to read again`);
  if (a.cappedDays) parts.push(`${a.cappedDays} days at the network's page row limit`);
  if (a.incompleteDays)
    parts.push(
      `${a.incompleteDays} days whose page list kept changing (kept as incomplete, read again later)`,
    );
  parts.push(`${stats.requests ?? 0} requests`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  if (stats.propertiesRetryAt)
    parts.push(`the network asked to slow down: no calls until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}
