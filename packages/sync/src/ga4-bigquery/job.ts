// The link check, then the copy of new day tables and the newest ones again (bigQueryJob).

import {
  BigQueryAccessError,
  type BigQueryClient,
  checkBigQuery,
  type Ga4Client,
  HttpError,
} from "@pragnatics/connectors";
import type { Database } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { keyRefused } from "../credentials.ts";
import { describeError } from "../errors.ts";
import { ga4ZoneOn, ga4ZonesOn } from "../ga4-zones.ts";
import { rawFloor } from "../retention.ts";
import {
  type BigQueryCtx,
  clearState,
  lane,
  loadPlan,
  propertyConfig,
  readState,
  savePlan,
  saveState,
} from "./context.ts";
import { copyDay } from "./copy-day.ts";
import { dayEnd } from "./day-range.ts";
import { dropExportRows } from "./raw-rows.ts";
import {
  BIGQUERY_FRESH_TABLES,
  BIGQUERY_RETRY_MS,
  type BigQueryState,
  bigQueryCheckDue,
  bigQueryState,
  bigQueryWaiting,
  connectors,
  copiedSpans,
  INTRADAY_GIVE_UP_MS,
  INTRADAY_SETTLE_MS,
  INTRADAY_SLACK_MS,
  inSpans,
  intradayDays,
  intradayEvery,
  KEEP_TABLES,
  REREAD_MS,
  type SyncRunStats,
  syncWindowWork,
  tooBigFor,
} from "./state.ts";
import { endFilling } from "./totals-days.ts";

/**
 * Runs the link check and keeps what it found on the connector config (the
 * key events too, when the link is ready). Used by the sync and by
 * `pnpm cli connector check-ga4`.
 */
export async function saveBigQueryCheck(
  db: Database,
  connectorId: string,
  ga4: Ga4Client,
  bigQuery: BigQueryClient,
  propertyId: string,
  now: Date,
  log: (message: string) => void = () => {},
  signal?: AbortSignal,
): Promise<{ state: BigQueryState; days: string[] }> {
  const [row] = await db
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, connectorId));
  const before = row ? bigQueryState(row.config) : null;
  const { days, ...link } = await checkBigQuery(ga4, bigQuery, propertyId, now, signal);
  let keyEvents = before?.keyEvents;
  if (link.status === "ready")
    try {
      keyEvents = await ga4.keyEvents(propertyId, signal);
    } catch (error) {
      // Without the list, the last one read stays; key events are never guessed.
      if (!(error instanceof HttpError) || error.status === 401) throw error;
      log(`GA4 BigQuery: could not read the key events (${describeError(error)})`);
    }
  // What this check found replaces the last check; the copy's own fields
  // (copied days, last read again, days too big, a failure's wait, intraday
  // days and reads) stay, as
  // stored at the moment of the write.
  const found: BigQueryState = { ...link, keyEvents: keyEvents ?? [] };
  const [saved] = await db
    .update(connectors)
    .set({
      config: sql`${connectors.config} || jsonb_build_object('bigQuery', ${JSON.stringify(found)}::jsonb
        || jsonb_strip_nulls(jsonb_build_object(
          'rawDays', ${connectors.config} -> 'bigQuery' -> 'rawDays',
          'rereadAt', ${connectors.config} -> 'bigQuery' -> 'rereadAt',
          'tooBig', ${connectors.config} -> 'bigQuery' -> 'tooBig',
          'retryAt', ${connectors.config} -> 'bigQuery' -> 'retryAt',
          'lastError', ${connectors.config} -> 'bigQuery' -> 'lastError',
          'intradayDays', ${connectors.config} -> 'bigQuery' -> 'intradayDays',
          'intradayReads', ${connectors.config} -> 'bigQuery' -> 'intradayReads')))`,
    })
    .where(eq(connectors.id, connectorId))
    .returning({ config: connectors.config });
  const state = (saved ? bigQueryState(saved.config) : null) ?? found;
  return { state, days: days ?? [] };
}

/**
 * The link check, then the copy of new day tables (and the last 3 again once
 * a day). Returns false when out of time (the plan is saved). A failure other
 * than a refused key (or the run's time limit) is kept on the state with a
 * time to try again, and the job returns true: the Data API jobs go on.
 */
export async function bigQueryJob(
  ctx: BigQueryCtx,
  timeZone: string,
  /** Check now even if the last check is recent (CLI sync). */
  force = false,
): Promise<boolean> {
  ctx.stats.ga4.bigQuery ??= { days: 0, pageviews: 0, events: 0, bytes: 0 };
  const bq = ctx.stats.ga4.bigQuery;
  const state = await readState(ctx);
  // The copied days as committed, even when nothing is copied this time.
  ctx.onCopied(copiedSpans(state));
  if (bigQueryWaiting(state, ctx.now()) && !force) return true;
  try {
    const done = await copyJob(ctx, timeZone, force, state);
    // A copy that goes through clears an earlier failure.
    if (state?.retryAt || state?.lastError)
      await ctx.db.transaction((tx) => clearState(tx, ctx.connectorId, ["retryAt", "lastError"]));
    return done;
  } catch (error) {
    // BigQuery's share of the run is over: the request in flight stopped,
    // the plan stays, GA4's reports go on.
    if (ctx.allowance?.aborted && !keyRefused(error)) {
      ctx.log("GA4 BigQuery: its share of the run is over; the copy goes on next run");
      return false;
    }
    if (keyRefused(error) || ctx.signal.aborted) throw error;
    const message = describeError(error);
    const retryAt = new Date(ctx.now().getTime() + BIGQUERY_RETRY_MS);
    await ctx.db.transaction((tx) =>
      saveState(tx, ctx.connectorId, { retryAt: retryAt.toISOString(), lastError: message }),
    );
    bq.error = message.slice(0, 500);
    ctx.log(
      `GA4 BigQuery: the copy failed (${message}); GA4's reports go on, BigQuery tries again after ${retryAt.toISOString()}`,
    );
    return true;
  }
}

async function copyJob(
  ctx: BigQueryCtx,
  timeZone: string,
  force: boolean,
  stored: BigQueryState | null,
): Promise<boolean> {
  const bq = ctx.stats.ga4.bigQuery as NonNullable<NonNullable<SyncRunStats["ga4"]>["bigQuery"]>;
  const { currency, config } = await propertyConfig(ctx);
  const zoneOf = (day: string) => ga4ZoneOn(config, day, timeZone);
  let plan = await loadPlan(ctx);
  let state = stored;
  if (!plan) {
    if (!force && !bigQueryCheckDue(state, ctx.now())) return true;
    const checked = await saveBigQueryCheck(
      ctx.db,
      ctx.connectorId,
      ctx.ga4,
      ctx.bigQuery,
      ctx.propertyId,
      ctx.now(),
      ctx.log,
      ctx.signal,
    );
    state = checked.state;
    const { days } = checked;
    const link = state;
    bq.status = link.status;
    ctx.log(`GA4 BigQuery: ${link.message}`);
    const tables = link.intraday ?? [];
    const daily = new Set(days);
    // Days too big for the limit wait for a higher one. Days raw retention
    // saved as totals and removed are never copied again.
    const floor = await rawFloor(ctx.db, ctx.connectorId);
    const allowed = (d: string) => !tooBigFor(state, ctx.maxGb, d) && (!floor || d >= floor.day);
    // Days still filling that will not get their daily table read go back
    // to totals or are final (step 10).
    state = await endFilling(
      ctx,
      state,
      (d) => daily.has(d) && allowed(d),
      zoneOf,
      (d) => ga4ZonesOn(config, d, timeZone),
    );
    if (link.status !== "ready" || (!days.length && !tables.length)) return true;
    const copied = copiedSpans(state);
    const filling = new Set(intradayDays(state));
    // A day still filling from its intraday table is read from its daily
    // table as soon as that appears.
    const fresh = days.filter((d) => (!inSpans(copied, d) || filling.has(d)) && allowed(d));
    const rereadDue =
      !state.rereadAt || ctx.now().getTime() - Date.parse(state.rereadAt) >= REREAD_MS;
    const reread = rereadDue
      ? days.filter((d) => inSpans(copied, d)).slice(-BIGQUERY_FRESH_TABLES)
      : [];
    const again = [...new Set([...reread, ...fresh.filter((d) => filling.has(d))])];
    // Intraday tables of days without a daily table, until a read started
    // INTRADAY_SETTLE_MS after the day ended: hourly, or every 3 hours once
    // a full read of the day is big (intradayEvery).
    const intraday: string[] = [];
    const now = ctx.now().getTime();
    for (const d of tables) {
      if (daily.has(d) || !allowed(d)) continue;
      const kept = state.intradayReads?.find((r) => r.day === d);
      const last = Date.parse(kept?.at ?? "");
      const end = (await dayEnd(ctx.db, d, zoneOf(d))).getTime();
      if (Number.isFinite(last) && last >= end + INTRADAY_SETTLE_MS) continue;
      // Past the give-up time the day is settled or totals (endFilling).
      if (now >= end + INTRADAY_GIVE_UP_MS) continue;
      if (Number.isFinite(last) && now - last + INTRADAY_SLACK_MS < intradayEvery(kept)) continue;
      intraday.push(d);
    }
    // The newest tables are read again later: their reads keep which rows they wrote.
    const keepFrom = days.at(-KEEP_TABLES) ?? days[0];
    if (!fresh.length && !again.length && !intraday.length) {
      await dropExportRows(ctx.db, ctx.connectorId, keepFrom);
      return true;
    }
    plan = {
      project: link.project as string,
      location: link.location as string,
      dataset: link.dataset as string,
      // Intraday tables first: a long plan (a first copy of many days) must
      // not hold today's hourly read back. Then daily tables, oldest first.
      days: [...intraday.sort(), ...[...new Set([...again, ...fresh])].sort()],
      index: 0,
      reread: reread.length > 0,
      again,
      ...(intraday.length ? { intraday } : {}),
      ...(keepFrom ? { keepFrom } : {}),
    };
    await savePlan(ctx.db, ctx, plan);
    const dailyDays = plan.days.filter((d) => !intraday.includes(d));
    ctx.log(
      `GA4 BigQuery: ${plan.days.length} day table(s) to read${intraday.length ? ` (intraday ${intraday.join(", ")} first)` : ""}${dailyDays.length ? ` (${dailyDays[0]} to ${dailyDays.at(-1)})` : ""}`,
    );
  }
  const keyEvents = state?.keyEvents ?? [];
  const zoneOn = zoneOf;
  const zonesOn = (day: string) => ga4ZonesOn(config, day, timeZone);
  const floor = await rawFloor(ctx.db, ctx.connectorId);
  try {
    while (plan.index < plan.days.length) {
      if (!ctx.timeLeft()) return false;
      // A plan made before raw retention saved its days: skip them.
      if (floor && (plan.days[plan.index] as string) < floor.day) {
        plan.index++;
        delete plan.job;
        await savePlan(ctx.db, ctx, plan);
        continue;
      }
      const done = await copyDay(
        ctx,
        plan,
        plan.days[plan.index] as string,
        keyEvents,
        currency,
        zoneOn,
        zonesOn,
      );
      if (!done) return false;
    }
  } catch (error) {
    if (!(error instanceof BigQueryAccessError)) throw error;
    // The key signed in but lost a role (or the table went): say so, try again at the next check.
    const message = `The key (${ctx.bigQuery.auth.email}) cannot read ${plan.project}.${plan.dataset}: ${error.message}. Give it BigQuery Data Viewer and BigQuery Job User on that Google Cloud project.`;
    await ctx.db.transaction(async (tx) => {
      await saveState(tx, ctx.connectorId, { status: "no_access", message });
      await tx.delete(syncWindowWork).where(lane(ctx));
    });
    bq.status = "no_access";
    ctx.log(`GA4 BigQuery: ${message}`);
    return true;
  }
  const finished = plan;
  await ctx.db.transaction(async (tx) => {
    if (finished.reread)
      await saveState(tx, ctx.connectorId, { rereadAt: ctx.now().toISOString() });
    await tx.delete(syncWindowWork).where(lane(ctx));
    await dropExportRows(tx, ctx.connectorId, finished.keepFrom);
  });
  ctx.log("GA4 BigQuery: copy done");
  return true;
}
