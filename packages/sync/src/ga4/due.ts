// Works out what a GA4 connector has to do now, and the one-line summary of a run.
import type { Database, schema } from "@pragnatics/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { dailyDueAt, dueBy, failedRetryAt } from "../due.ts";
import {
  BIGQUERY_SCOPE,
  bigQueryCheckDue,
  bigQueryState,
  bigQueryWaiting,
} from "../ga4-bigquery.ts";
import type { SyncRunStats } from "./context.ts";
import { connectors, GA4_TODAY_MS, REREAD_SCOPE, syncRuns, syncState } from "./tables.ts";

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface Ga4Due {
  daily: boolean;
  /** The first copy is not finished. */
  history: boolean;
  /** GA4's own users per week and month for every breakdown are not copied over the whole history yet. */
  periods: boolean;
  /** The BigQuery link check is due (every 6 hours), or a BigQuery copy is in progress. */
  bigQuery: boolean;
  /** Days wait to be read again after the property's time zone or currency changed. */
  reread: boolean;
  /** Yesterday's and today's hours are due (every GA4_TODAY_MS). */
  today: boolean;
  /** The hours of the whole history are not read yet. */
  hours: boolean;
  /** GA4 asked to wait (tokens, 429, server errors): no calls before this time. */
  retryAt: Date | null;
}

/** What a GA4 connector has to do now. */
export async function ga4Due(db: Database, connectorId: string, now: Date): Promise<Ga4Due> {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  const cursor = (stream: schema.SyncStream) =>
    rows.find((r) => r.stream === stream)?.cursor ?? null;
  const cooldown = cursor("properties");
  const retryAt = cooldown && cooldown > now ? cooldown : null;
  if (retryAt)
    return {
      daily: false,
      history: false,
      periods: false,
      bigQuery: false,
      reread: false,
      today: false,
      hours: false,
      retryAt,
    };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now))
    return {
      daily: false,
      history: false,
      periods: false,
      bigQuery: false,
      reread: false,
      today: false,
      hours: false,
      retryAt: null,
    };
  const daily = cursor("ga4_daily");
  const [c] = await db
    .select({
      config: connectors.config,
      copying: sql<boolean>`exists (select 1 from sync_window_work w where w.connector_id = ${connectors.id}
        and w.scope = ${BIGQUERY_SCOPE})`,
      reread: sql<boolean>`exists (select 1 from sync_window_work w where w.connector_id = ${connectors.id}
        and w.scope = ${REREAD_SCOPE})`,
    })
    .from(connectors)
    .where(eq(connectors.id, connectorId));
  return {
    daily: dueBy(dailyDueAt(daily), now),
    history: cursor("ga4_history") === null,
    periods: cursor("ga4_periods") === null,
    // A copy that failed waits (bigQuery.retryAt); GA4's reports do not.
    bigQuery:
      (Boolean(c?.copying) && !bigQueryWaiting(bigQueryState(c?.config ?? {}), now)) ||
      bigQueryCheckDue(bigQueryState(c?.config ?? {}), now),
    reread: Boolean(c?.reread),
    // Only once the property's first day is known (a first sync finds it).
    today: typeof c?.config?.firstDay === "string" && dueBy(todayDueAt(cursor("ga4_today")), now),
    hours: cursor("ga4_hours") === null,
    retryAt: null,
  };
}

/** When the today job is due: GA4_TODAY_MS after the last one finished. */
const todayDueAt = (last: Date | null) => (last ? new Date(last.getTime() + GA4_TODAY_MS) : null);

/** One line about a GA4 run, for the worker log and the CLI. */
export function ga4Summary(stats: SyncRunStats): string {
  const g = stats.ga4 ?? {};
  const parts = [
    g.daily ? "daily job done" : "daily job not done",
    `${g.pages ?? 0} report pages read`,
    `${g.rows ?? 0} rows written`,
  ];
  if (g.historyFinished) parts.push("first copy done");
  else if (g.historyLeft) parts.push(`first copy: ${g.historyLeft} table months left`);
  if (g.copiedFrom && !g.historyFinished) parts.push(`copied from ${g.copiedFrom} on`);
  if (g.periodsFinished) parts.push("week and month users per breakdown done");
  else if (g.periodsLeft) parts.push(`week and month users per breakdown: ${g.periodsLeft} left`);
  const bq = g.bigQuery;
  if (bq?.status && bq.status !== "ready") parts.push(`BigQuery: ${bq.status}`);
  if (bq?.days || bq?.jobs)
    parts.push(
      `BigQuery: ${bq.days ?? 0} day tables copied (${bq.pageviews ?? 0} pageviews, ${bq.events ?? 0} events, ${Math.round((bq.bytes ?? 0) / 1024 ** 2)} MB read)`,
    );
  if (bq?.removed) parts.push(`BigQuery: ${bq.removed} rows Google no longer exports removed`);
  if (bq?.tooBig)
    parts.push(`BigQuery: ${bq.tooBig} day tables over the limit on bytes billed, left as totals`);
  if (bq?.error) parts.push(`BigQuery failed (GA4's reports went on): ${bq.error}`);
  parts.push(`${g.tokensUsed ?? 0} GA4 tokens used`);
  if (g.tokensLeftToday !== undefined) parts.push(`${g.tokensLeftToday} left today`);
  if (g.serverErrors) parts.push(`${g.serverErrors} server errors`);
  parts.push(`${stats.requests ?? 0} requests`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  if (stats.propertiesRetryAt)
    parts.push(`GA4 asked to wait: no calls until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}
