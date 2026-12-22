// Reads one day table page by page into the raw layer and makes the day raw (copyDay).

import {
  BigQueryAccessError,
  type BigQueryPage,
  BigQueryTooBig,
  dayQuery,
  dayTable,
  type Ga4ExportRow,
  type Ga4KeyEvent,
  lacksBatchFields,
  translateExportRows,
  visitKey,
} from "@pragnatics/connectors";
import { ingestBatch } from "@pragnatics/core";
import { analyticsMonths, markAnalytics } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import { type BigQueryCtx, type Plan, savePlan, saveState, stateOf } from "./context.ts";
import { dataCursor, dayRange, noSureHours } from "./day-range.ts";
import {
  earlierRead,
  keepExportRows,
  removeVanished,
  resolveSessionKeyEvents,
} from "./raw-rows.ts";
import {
  type BigQueryState,
  bigQueryState,
  connectors,
  copiedSpans,
  inSpans,
  intradayDays,
  limitBytes,
  readsWith,
  type SyncRunStats,
  streamed,
  type Tx,
  withSpanDay,
} from "./state.ts";
import { markTooBig, streamBehind, toTotals } from "./totals-days.ts";

/**
 * A copied day is raw: the Data API's totals for it go (its hours too), in the same
 * transaction as its last raw rows (a day is raw or totals, never both).
 * GA4's own users of the ISO week and month it is in stay: visitors cannot be
 * added up, so a week or month with raw days is exact only from GA4's own
 * number (the Data API counts every day, raw or not). Before 2026-12-02 they
 * were deleted here; the daily job reads such weeks and months again.
 */
async function dropTotalsDay(tx: Tx, connectorId: string, day: string) {
  const [row] = await tx.execute<{ n: number }>(sql`
    with d as (delete from totals_days where connector_id = ${connectorId} and date = ${day} returning 1),
    b as (delete from totals_breakdowns where connector_id = ${connectorId} and date = ${day} returning 1),
    s as (delete from totals_day_state where connector_id = ${connectorId}
      and period = 'day' and start = ${day} returning 1),
    h as (delete from totals_hours where connector_id = ${connectorId} and date = ${day} returning 1)
    select ((select count(*) from d) + (select count(*) from b) + (select count(*) from s)
      + (select count(*) from h))::int as n`);
  // A raw day read again had no totals left: the counting copy has nothing to rewrite.
  if (!Number(row?.n)) return;
  const months = analyticsMonths(day, day);
  for (const kind of ["totals_days", "totals_breakdowns", "totals_day_state"] as const)
    await markAnalytics(tx, connectorId, kind, months);
  // The counting copy keeps hours per day (layout.ts).
  await markAnalytics(tx, connectorId, "totals_hours", [day]);
}

/** Reads one day table, page by page. Returns false when out of time. */
export async function copyDay(
  ctx: BigQueryCtx,
  plan: Plan,
  day: string,
  keyEvents: Ga4KeyEvent[],
  currency: string | undefined,
  /** The property's time zone on a day (ga4ZoneOn). */
  zoneOn: (day: string) => string,
  /** Every time zone the day may have been in (ga4ZonesOn). */
  zonesOn: (day: string) => string[],
): Promise<boolean> {
  const sessionNames = keyEvents.filter((k) => k.once === "session").map((k) => k.name);
  const bq = ctx.stats.ga4.bigQuery as NonNullable<SyncRunStats["ga4"]>["bigQuery"] & object;
  let page: BigQueryPage | null = null;
  let carry: Ga4ExportRow[] = [];
  let batch = true;
  let read: string | undefined;
  /** Replace the day whole at the end (plan.job.replace); undefined until decided. */
  let replaceWhole: boolean | undefined;
  /** The day is read from its intraday table (streaming export). */
  const fromIntraday = Boolean(plan.intraday?.includes(day));
  const table = dayTable(day, fromIntraday);
  /** When this read's query started. */
  let startedAt: string | undefined;
  /** What this read's query billed (bytes processed). */
  let readBytes: number | undefined;
  /** Page views this read skipped (cookieless pings): GA4's totals count them. */
  let cookieless = 0;
  /** A read of this day was cut short before: its rows so far are written. */
  const interrupted = plan.job?.day === day;
  // A job saved before `replace` was kept (an older Pragnatics) is read again
  // from the start: whether the day is replaced whole must be decided before
  // its first rows are written, and its rows so far were never kept as a read.
  if (plan.job?.day === day && plan.job.replace === undefined)
    ctx.log(`GA4 BigQuery: ${day} was cut short by an older version; read again from the start`);
  else if (plan.job && plan.job.day === day) {
    const job = plan.job;
    replaceWhole = job.replace;
    try {
      page = await ctx.bigQuery.next(plan.project, job, job.pageToken, ctx.signal);
      carry = job.carry;
      batch = job.batch;
      read = job.read ?? job.jobId;
      startedAt = job.startedAt;
      readBytes = job.bytes;
      cookieless = job.cookieless ?? 0;
    } catch (error) {
      // Results are kept 24 hours: an older job is read again from the start.
      if (!(error instanceof BigQueryAccessError && error.status === 404)) throw error;
      page = null;
    }
  }
  const skipDay = async (tx: Tx) => {
    plan.index++;
    delete plan.job;
    await savePlan(tx, ctx, plan);
  };
  if (!page) {
    const run = (withBatch: boolean) =>
      ctx.bigQuery.query(
        plan.project,
        plan.location,
        dayQuery(plan.project, plan.dataset, day, withBatch, fromIntraday),
        ctx.signal,
        limitBytes(ctx.maxGb),
      );
    startedAt = ctx.now().toISOString();
    try {
      try {
        page = await run(true);
      } catch (error) {
        if (!lacksBatchFields(error)) throw error;
        batch = false;
        page = await run(false);
      }
    } catch (error) {
      if (error instanceof BigQueryTooBig) {
        // Nothing was read or billed: the day stays totals, with a note.
        ctx.log(`GA4 BigQuery: table ${table} skipped: ${error.message}`);
        let dropped = 0;
        await ctx.db.transaction(async (tx) => {
          const state = await markTooBig(tx, ctx, day, error);
          // A day copied before (read again now) is no longer raw: its raw
          // rows go and GA4's daily totals are read for it, so the day is
          // never stale rows without totals. A read cut short (its job's
          // results gone) wrote part of the day, and an intraday read kept
          // as totals wrote all of it: those rows go too, or they would be
          // counted with GA4's totals.
          const drop =
            inSpans(copiedSpans(state), day) ||
            interrupted ||
            (await earlierRead(tx, ctx, day, ""));
          dropped = await toTotals(tx, ctx, state, day, drop, zoneOn, zonesOn, sessionNames);
          await skipDay(tx);
        });
        bq.tooBig = (bq.tooBig ?? 0) + 1;
        if (dropped) bq.removed = (bq.removed ?? 0) + dropped;
        if (dropped)
          ctx.log(
            `GA4 BigQuery: ${day} is a totals day again (its ${dropped} raw rows removed; GA4's daily totals are read for it)`,
          );
        return true;
      }
      if (error instanceof BigQueryAccessError && error.status === 404) {
        // Google deleted the table (60 days without billing) before it was
        // read. An intraday table goes once its daily table is complete: the
        // day stays as it is until the next check reads the daily table.
        ctx.log(
          fromIntraday
            ? `GA4 BigQuery: table ${table} is gone (Google deletes it once the day table is complete); the day table is read when it is listed`
            : `GA4 BigQuery: table ${table} is gone; skipped`,
        );
        await ctx.db.transaction(skipDay);
        return true;
      }
      throw error;
    }
    read = page.jobId;
    readBytes = page.bytes;
    bq.jobs = (bq.jobs ?? 0) + 1;
    bq.bytes = (bq.bytes ?? 0) + page.bytes;
  }
  const thisRead = read as string;
  // Reads of the newest day tables keep which rows they wrote: they are read
  // again. A day read again keeps them while it is read, whatever its age.
  // An intraday read keeps them whatever the day's age: the daily table replaces it.
  const keep = !plan.keepFrom || day >= plan.keepFrom || fromIntraday;
  const record = keep || Boolean(plan.again?.includes(day));
  for (;;) {
    const current: BigQueryPage = page;
    const last = current.pageToken === null;
    let rows = [...carry, ...(current.rows as unknown as Ga4ExportRow[])];
    carry = [];
    // A visit cut by the page end waits for the next page, so each visit is written whole.
    if (!last && rows.length) {
      const key = visitKey(rows.at(-1) as Ga4ExportRow);
      if (key) {
        let cut = rows.length;
        while (cut > 0 && visitKey(rows[cut - 1] as Ga4ExportRow) === key) cut--;
        carry = rows.slice(cut);
        rows = rows.slice(0, cut);
      }
    }
    const { batch: records, skipped } = translateExportRows(rows, { keyEvents, currency });
    // Rows without a visit key are never carried (above): each is counted once.
    for (const r of rows) if (r.event_name === "page_view" && !visitKey(r)) cookieless++;
    let removed = 0;
    let held: { read: number; totals: number } | null = null;
    await ctx.db.transaction(async (tx) => {
      // Before this read writes anything: a day copied before this read with
      // no earlier read kept (copied before ga4_export_rows existed) is
      // replaced whole when the read ends.
      if (replaceWhole === undefined)
        replaceWhole =
          record &&
          inSpans(copiedSpans(await stateOf(tx, ctx)), day) &&
          !(await earlierRead(tx, ctx, day, thisRead));
      await ingestBatch(tx, { connectorId: ctx.connectorId, pageKeys: ctx.pageKeys }, records);
      await resolveSessionKeyEvents(
        tx,
        ctx.connectorId,
        sessionNames,
        records.visits.map((v) => v.sourceVisitId),
      );
      if (record) await keepExportRows(tx, ctx, day, thisRead, records);
      if (last) {
        // The day's table is copied whole: from now on the day is raw, and
        // it holds exactly this read's rows.
        const state = await tx
          .select({ config: connectors.config })
          .from(connectors)
          .where(eq(connectors.id, ctx.connectorId))
          .for("update")
          .then((r) => bigQueryState(r[0]?.config ?? {}));
        const replace = replaceWhole ? await dayRange(tx, day, zonesOn) : null;
        if (replaceWhole && !replace) ctx.log(noSureHours(day));
        removed = await removeVanished(
          tx,
          ctx,
          day,
          thisRead,
          sessionNames,
          replaceWhole ? (replace ?? "none") : null,
        );
        if (!keep)
          await tx.execute(sql`
            delete from ga4_export_rows where connector_id = ${ctx.connectorId} and day = ${day}`);
        const tooBig = (state?.tooBig ?? []).filter((d) => d.day !== day);
        // A day read from its intraday table becomes raw only when GA4's
        // totals of it (still stored: the day was not raw) have no more
        // pageviews than the read: the stream may be behind or have a gap,
        // and a day never loses numbers by becoming raw.
        const behind =
          fromIntraday && !inSpans(copiedSpans(state), day)
            ? await streamBehind(tx, ctx, day, thisRead, cookieless)
            : null;
        const intraday = fromIntraday
          ? {
              intradayDays: behind
                ? intradayDays(state)
                : [...new Set([...intradayDays(state), day])].sort(),
              intradayReads: readsWith(state, day, {
                at: startedAt ?? ctx.now().toISOString(),
                ...(readBytes !== undefined ? { bytes: readBytes } : {}),
              }),
            }
          : streamed(state)
            ? {
                // The daily table replaced what the stream had.
                intradayDays: intradayDays(state).filter((d) => d !== day),
                intradayReads: readsWith(state, day),
              }
            : {};
        held = behind;
        const rawDays = behind ? copiedSpans(state) : withSpanDay(copiedSpans(state), day);
        if (!behind) await dropTotalsDay(tx, ctx.connectorId, day);
        const next = { ...state, rawDays, tooBig, ...intraday } as BigQueryState;
        await saveState(tx, ctx.connectorId, { rawDays, tooBig, ...intraday });
        // Raw rows reach the end of the newest copied day (or, still
        // filling, the start of its last read).
        const newest = rawDays.at(-1)?.[1];
        if (newest)
          await setCursor(
            tx,
            ctx.connectorId,
            "data",
            await dataCursor(tx, next, newest, zoneOn(newest)),
            true,
          );
        ctx.onCopied(rawDays);
        plan.index++;
        delete plan.job;
      } else
        plan.job = {
          day,
          jobId: current.jobId,
          location: current.location,
          pageToken: current.pageToken as string,
          batch,
          carry,
          read: thisRead,
          replace: replaceWhole,
          ...(startedAt ? { startedAt } : {}),
          ...(readBytes !== undefined ? { bytes: readBytes } : {}),
          ...(cookieless ? { cookieless } : {}),
        };
      await savePlan(tx, ctx, plan);
    });
    bq.pageviews = (bq.pageviews ?? 0) + records.pageviews.length;
    bq.events = (bq.events ?? 0) + records.events.filter((e) => !e.engagementOnly).length;
    if (removed) bq.removed = (bq.removed ?? 0) + removed;
    for (const reason of ["noVisitor", "noVisit", "broken"] as const)
      if (skipped[reason]) bq.skipped = (bq.skipped ?? 0) + skipped[reason];
    if (skipped.unknownCountries.length)
      ctx.log(`GA4 BigQuery: no ISO code for ${skipped.unknownCountries.join(", ")}`);
    if (last) {
      const kept = held as { read: number; totals: number } | null;
      if (kept) {
        bq.intradayBehind = (bq.intradayBehind ?? 0) + 1;
        ctx.log(
          `GA4 BigQuery: ${table} has ${kept.read} pageviews, GA4's daily totals ${kept.totals}: ${day} stays a totals day and is read again at the next check`,
        );
        return true;
      }
      bq.days = (bq.days ?? 0) + 1;
      if (fromIntraday) bq.intraday = (bq.intraday ?? 0) + 1;
      ctx.log(
        `GA4 BigQuery: ${day} copied${fromIntraday ? " from its intraday table (still filling)" : ""}${removed ? ` (${removed} rows Google no longer exports removed)` : ""}`,
      );
      return true;
    }
    if (!ctx.timeLeft()) return false;
    page = await ctx.bigQuery.next(
      plan.project,
      { jobId: current.jobId, location: current.location },
      current.pageToken as string,
      ctx.signal,
    );
  }
}
