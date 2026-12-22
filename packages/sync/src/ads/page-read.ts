// Reads a day's pages part by part (readPages) and the pages of every day waiting (readWaitingPages).

import { AD_NETWORKS, type AdPage } from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import { upsert } from "../bing.ts";
import {
  type AdPagesCheck,
  type AdPagesPrint,
  adDayState,
  adPagesNext,
  type Ctx,
  PAGE_RESTARTS,
  READ_REJECTS,
  V,
} from "./context.ts";
import { cappedBelow, incompleteDue, inDays, retryOk } from "./day-rules.ts";
import {
  type DayNumbers,
  endOfDayCheck,
  readPrint,
  samePrint,
  storedNumbers,
} from "./page-checks.ts";
import { dropPageReads, finishPages, markIncomplete, markPagesRead } from "./page-store.ts";
import { clean, counted, noteMetrics, numbers, pageKey, storedReject } from "./rows.ts";

/** "paused": the day used its share of the run (DAY_SHARE), the run has time left. */
type PagesRead = "done" | "unavailable" | "stopped" | "paused";

/**
 * Reads a day's pages and replaces the stored ones, one part (one network
 * page) at a time. Each part is written to ad_pages_next with the network's
 * place (`pages_cursor`) and the end-of-day check's count so far
 * (`pages_check`), so a day bigger than one run goes on in the next run from
 * there; the stored rows stay in view until the last part, then the new
 * list replaces them in one transaction. A part whose optional metric
 * groups failed marks the read (`pages_metrics_failed`): the new rows then
 * keep their page's old metrics where they have none, and the day's page
 * metrics are marked old (one more try).
 *
 * A day read in more than one part is complete only when two whole reads
 * in a row give the same list (readPrint): the same pages with the same
 * numbers. Its first whole read is followed by a confirm read from the
 * start (its rows go; only the confirmed read is stored), so such a day
 * costs about twice its page calls. A day read in one part is one answer of
 * the network and needs no confirm read.
 *
 * The read starts again from the first part (the parts read go, the stored
 * rows stay) when the network's list changed under it: the client says so
 * (`restart`), a page comes in two parts, a whole read fails the cheap
 * end-of-day checks (endOfDayCheck), or two whole reads differ (the later
 * one is then the one the next read must match). At most PAGE_RESTARTS
 * times for one read of the day, counted over every run, job and key
 * (`pages_check.restarts`); then the day is kept as incomplete
 * (markIncomplete) and read again later. Rows set aside are kept with the
 * read (`pages_check.rejected`) and saved only with the read that is stored.
 * "stopped": out of time, more to read; "paused": the day used its share of
 * the run (DAY_SHARE), more to read in the next run; "unavailable": the
 * network has no pages here (the read is dropped).
 */
async function readPages(ctx: Ctx, date: string): Promise<PagesRead> {
  const day = and(eq(adDayState.connectorId, ctx.connectorId), eq(adDayState.date, date));
  const nextOfDay = and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date));
  const [state] = await ctx.db
    .select({
      cursor: adDayState.pagesCursor,
      failed: adDayState.pagesMetricsFailed,
      check: adDayState.pagesCheck,
    })
    .from(adDayState)
    .where(day);
  let cursor = state?.cursor ?? null;
  // A place in the network's list without the parts read before it (they
  // went, or were never kept: a read begun before migration 0031) can't go
  // on: finishing would swap in only the later parts. It starts again.
  const kept = cursor ? await ctx.db.$count(adPagesNext, nextOfDay) : 0;
  if (cursor && kept === 0) cursor = null;
  let failed = cursor ? state?.failed === true : false;
  // A read going on keeps its check; one begun before migration 0037 has
  // none: at least one part was read, its rows are the ones kept.
  // A read about to begin that confirms a whole read before it (a run that
  // stopped between the two) keeps that read's digest and totals. Either
  // keeps the restarts of the day's read so far, over every run.
  const pending = state?.check?.first ?? undefined;
  const restarts = state?.check?.restarts ?? 0;
  let check: AdPagesCheck = cursor
    ? (state?.check ?? { parts: 1, listed: kept, kept, before: await storedNumbers(ctx, date) })
    : pending
      ? {
          parts: 0,
          listed: 0,
          kept: 0,
          before: state?.check?.before ?? null,
          first: pending,
          restarts,
        }
      : { parts: 0, listed: 0, kept: 0, before: await storedNumbers(ctx, date), restarts };
  // Rows set aside by this read so far (a sample, and their count).
  let rejects = { rows: check.rejected ?? [], count: check.rejectedCount ?? 0 };
  // A new read of the day: rows of an earlier read that never finished go.
  if (!cursor) await ctx.db.delete(adPagesNext).where(nextOfDay);
  // The day's share of this run: then the run goes on with the rest.
  const until = ctx.now().getTime() + ctx.dayMs;
  const halt = () =>
    !ctx.timeLeft()
      ? ("stopped" as const)
      : ctx.now().getTime() >= until
        ? ("paused" as const)
        : null;
  const network = AD_NETWORKS[ctx.type];
  /**
   * The list changed under the read: read again from the start, or keep the
   * day as incomplete once its read started again PAGE_RESTARTS times.
   * `whole`: the read reached the end of the list. `now`: the day's totals
   * the end-of-day check asked, the next read's `before`. `first`: a whole
   * read the next one must match (two whole reads differed).
   */
  const again = async (
    why: string,
    whole: boolean,
    next: { now?: DayNumbers; first?: AdPagesPrint } = {},
  ) => {
    const restarts = (check.restarts ?? 0) + 1;
    ctx.log(
      `${network.title} ${date}: the network's page list changed while it was read in parts (${why}); read again from the start`,
    );
    if (restarts >= PAGE_RESTARTS) {
      await markIncomplete(ctx, date, whole, failed, rejects);
      ctx.spent.add(date);
      return "done" as const;
    }
    return await begin({ before: next.now ?? check.before, first: next.first, restarts });
  };
  /**
   * A new whole read from the first part: the parts read go, and their
   * rows set aside. One that must match a whole read before it keeps that
   * read's digest (`first`) in `pages_check`, and the restarts so far, so a
   * run that stops here goes on with them.
   */
  const begin = async (from: {
    before: DayNumbers | null;
    first?: AdPagesPrint;
    restarts?: number;
  }) => {
    await dropPageReads(ctx, { date });
    cursor = null;
    failed = false;
    rejects = { rows: [], count: 0 };
    check = {
      parts: 0,
      listed: 0,
      kept: 0,
      before: from.before,
      first: from.first,
      restarts: from.restarts,
    };
    if (from.first || from.restarts)
      await ctx.db.update(adDayState).set({ pagesCheck: check }).where(day);
    return halt();
  };
  /**
   * The day's first whole read in parts passed the cheap checks: its rows go
   * and the list is read once more from the start, to confirm it. Not a
   * restart: a list that stays still costs one more whole read, no more.
   */
  const confirm = (first: AdPagesPrint, now?: DayNumbers) =>
    begin({ before: now ?? check.before, first, restarts: check.restarts });
  for (;;) {
    // Rows already read from this day's earlier parts count toward the limit
    // (the check's count of them: every part's rows are new pages, or the
    // read started again).
    const stored = cursor ? check.kept : 0;
    const wanted = ctx.settings.pageLimit - stored;
    const got =
      wanted > 0
        ? await ctx.client.pages(date, wanted, ctx.signal, cursor)
        : { rows: [], rejected: [], capped: true, next: null, metrics: undefined };
    if (got.unavailable) {
      await dropPageReads(ctx, { date });
      return "unavailable";
    }
    if (got.restart) {
      const r = await again("the network said so", false);
      if (r) return r;
      continue;
    }
    const next = got.next ?? null;
    // Several network URLs can share one page key: their numbers are kept per URL.
    const rows = [...new Map(got.rows.map((r: AdPage) => [clean(r.page), r])).values()].map(
      (r) => ({
        connectorId: ctx.connectorId,
        date,
        page: clean(r.page),
        pageKey: pageKey(ctx, clean(r.page)),
        ...numbers(r),
      }),
    );
    if (got.rejected.length)
      rejects = {
        rows: [...rejects.rows, ...got.rejected.map(storedReject)].slice(0, READ_REJECTS),
        count: rejects.count + got.rejected.length,
      };
    check = {
      ...check,
      // A part the page limit left out (no call) is not a part read.
      parts: check.parts + (wanted > 0 ? 1 : 0),
      // A metrics reject is not a row set aside (metricReject): the row is kept.
      listed:
        check.listed +
        got.rows.length +
        got.rejected.filter((r) => !r.sourceId.endsWith(":metrics")).length,
      kept: check.kept + rows.length,
      ...(rejects.count ? { rejected: rejects.rows, rejectedCount: rejects.count } : {}),
    };
    // The read reached the end of the list (or the page limit) in more than
    // one part: it is checked and confirmed by a second whole read.
    const whole = !next && check.parts > 1;
    let twice = false;
    await ctx.db.transaction(async (tx) => {
      if (await noteMetrics(tx, ctx, got.metrics)) failed = true;
      await upsert(
        tx,
        adPagesNext,
        [adPagesNext.connectorId, adPagesNext.date, adPagesNext.page],
        rows,
      );
      counted(ctx, rows.length);
      // A page that came in an earlier part too: the list moved between parts.
      if ((await tx.$count(adPagesNext, nextOfDay)) < check.kept) {
        twice = true;
        return;
      }
      if (next || whole) {
        await tx
          .update(adDayState)
          .set({ pagesCursor: next, pagesMetricsFailed: failed, pagesCheck: check })
          .where(day);
        return;
      }
      await finishPages(tx, ctx, date, got.capped, failed, rejects);
    });
    if (twice) {
      const r = await again("a page came in two parts", false);
      if (r) return r;
      continue;
    }
    if (whole) {
      // Cheap checks first (a list cut at the page limit is its top pages:
      // no count or totals to match): a read that fails them is read again.
      // Read in page order (not cut at the limit): only the pages must agree.
      const byPage = network.pagesInPageOrder === true && !got.capped;
      const cheap = got.capped ? {} : await endOfDayCheck(ctx, date, check, got.total, byPage);
      if (cheap.reason) {
        const r = await again(cheap.reason, true, { now: cheap.now });
        if (r) return r;
        continue;
      }
      // No network keeps the list still while it is read in parts, and no
      // count or total proves a read whole: the day is complete only when
      // two whole reads in a row give the same list.
      const print = await readPrint(ctx, date, check, failed, got.capped);
      if (!check.first) {
        const r = await confirm(print, cheap.now);
        if (r) return r;
        continue;
      }
      if (!samePrint(check.first, print, network.pagesInPageOrder === true)) {
        const r = await again("two whole reads gave different lists", true, {
          now: cheap.now,
          first: print,
        });
        if (r) return r;
        continue;
      }
      await ctx.db.transaction((tx) => finishPages(tx, ctx, date, got.capped, failed, rejects));
    }
    if (!next) {
      if (got.capped) {
        ctx.stats.ads.cappedDays = (ctx.stats.ads.cappedDays ?? 0) + 1;
        ctx.log(`${AD_NETWORKS[ctx.type].title} ${date}: page rows reached the limit`);
      }
      return "done";
    }
    cursor = next;
    const h = halt();
    if (h) return h;
  }
}

/**
 * Reads the pages of every day waiting, newest first: "unread" days not
 * read yet (from `from` on, else all), "metrics" days whose page rows
 * lack the current catalog's metrics (and may be read again now),
 * "capped" days capped by a lower page limit than the connector's now
 * (cappedBelow), or "incomplete" days whose pages ended incomplete and may
 * be read again now (incompleteDue). Its place is the tables: each day
 * read is marked.
 */
export async function readWaitingPages(
  ctx: Ctx,
  from: string | null,
  which: "unread" | "metrics" | "capped" | "incomplete" = "unread",
  /** The first copy's count of days left goes in the run's stats. */
  history = from === null && which === "unread",
): Promise<Exclude<PagesRead, "paused">> {
  for (;;) {
    // Days kept as incomplete in this run are not read again in it. Days
    // that used their share of the run come last: reached, the job stops
    // (they go on in the next run) and the run goes on with the next job.
    const spent = [...ctx.spent];
    const paused = [...ctx.paused];
    const waiting = await ctx.db.execute<{ date: string; quiet: boolean; left: number }>(sql`
      select s.date::text as date,
        coalesce(d.revenue, 0) = 0 and coalesce(d.pageviews, 0) = 0 as quiet,
        count(*) over ()::int as left
      from ad_day_state s left join ad_daily d on d.connector_id = s.connector_id and d.date = s.date
      where s.connector_id = ${ctx.connectorId}
        ${
          which === "unread"
            ? sql`and not s.pages`
            : which === "metrics"
              ? sql`and s.pages and s.pages_metrics_version < ${V} and ${retryOk(ctx.now())}`
              : which === "capped"
                ? sql`and ${cappedBelow(ctx.settings.pageLimit)}`
                : sql`and ${incompleteDue(ctx.now())}`
        }
        ${from ? sql`and s.date >= ${from}::date` : sql``}
        ${spent.length ? sql`and not ${inDays(sql`s.date`, spent)}` : sql``}
      order by ${paused.length ? sql`${inDays(sql`s.date`, paused)},` : sql``} s.date desc limit 1`);
    const next = waiting[0];
    if (history) ctx.stats.ads.historyLeft = next?.left ?? 0;
    if (!next) return "done";
    if (!ctx.timeLeft() || ctx.paused.has(next.date)) return "stopped";
    if (next.quiet) await markPagesRead(ctx, next.date);
    else {
      const read = await readPages(ctx, next.date);
      if (read === "paused") ctx.paused.add(next.date);
      else if (read !== "done") return read;
    }
  }
}
