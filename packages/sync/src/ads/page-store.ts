// How a day's page read ends: its rows replace the stored ones, are kept as incomplete, are marked read without a call, or are dropped.

import { AD_NETWORKS } from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import { adDayState, adPages, adPagesNext, type Ctx, type Tx, V } from "./context.ts";
import { partialPages, tried } from "./day-rules.ts";
import { type StoredReject, saveStored } from "./rows.ts";

/**
 * The read's rows (ad_pages_next) replace the day's stored page rows, in
 * one transaction. A read whose metrics failed keeps each page's old metrics
 * where the new rows have none.
 */
async function swapIn(tx: Tx, ctx: Ctx, date: string, failed: boolean) {
  if (failed)
    await tx.execute(sql`
      update ad_pages_next n set metrics = o.metrics || n.metrics
      from ad_pages o
      where n.connector_id = ${ctx.connectorId} and n.date = ${date}::date
        and o.connector_id = n.connector_id and o.date = n.date and o.page = n.page`);
  await tx
    .delete(adPages)
    .where(and(eq(adPages.connectorId, ctx.connectorId), eq(adPages.date, date)));
  await tx.execute(sql`
    insert into ad_pages (connector_id, date, page, page_key, currency, revenue,
      impressions, clicks, pageviews, metrics)
    select connector_id, date, page, page_key, currency, revenue, impressions, clicks,
      pageviews, metrics
    from ad_pages_next where connector_id = ${ctx.connectorId} and date = ${date}::date`);
  await tx
    .delete(adPagesNext)
    .where(and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date)));
}

/**
 * A day whose page list kept changing for PAGE_RESTARTS reads (over every run):
 * what was read is kept and marked incomplete (`pages_incomplete`; answers
 * say its page revenue may be wrong or incomplete), never complete, and the day is
 * read again later (readWaitingPages "incomplete", paced by `pages_tries`).
 * `whole`: the read reached the end of the list (it failed the end-of-day
 * check), so its rows replace the stored ones. A read that stopped in the
 * middle replaces them only when the day has none; else the stored rows
 * (a whole list read before) stay.
 */
export async function markIncomplete(
  ctx: Ctx,
  date: string,
  whole: boolean,
  failed: boolean,
  rejects: { rows: StoredReject[]; count: number },
) {
  const day = and(eq(adDayState.connectorId, ctx.connectorId), eq(adDayState.date, date));
  await ctx.db.transaction(async (tx) => {
    const swap =
      whole ||
      (await tx.$count(
        adPages,
        and(eq(adPages.connectorId, ctx.connectorId), eq(adPages.date, date)),
      )) === 0;
    // The rows set aside are saved only with the read that is kept.
    if (swap) {
      await swapIn(tx, ctx, date, failed);
      await saveStored(tx, ctx, rejects.rows, rejects.count);
    } else
      await tx
        .delete(adPagesNext)
        .where(and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date)));
    await tx
      .update(adDayState)
      .set({
        pages: true,
        pagesCapped: false,
        pagesLimit: null,
        pagesPartial: false,
        pagesCursor: null,
        pagesCheck: null,
        pagesMetricsFailed: false,
        pagesIncomplete: true,
        pagesTries: sql`${adDayState.pagesTries} + 1`,
        pagesTriedAt: ctx.now(),
        ...(swap ? (failed ? tried(ctx.now(), "pages") : { pagesMetricsVersion: V }) : {}),
      })
      .where(day);
  });
  ctx.stats.ads.incompleteDays = (ctx.stats.ads.incompleteDays ?? 0) + 1;
  ctx.log(
    `${AD_NETWORKS[ctx.type].title} ${date}: the page list kept changing while it was read; its page rows are kept as incomplete and read again later`,
  );
}

/** The whole list is read (and, read in parts, confirmed by a second whole read): it replaces the stored one. */
export async function finishPages(
  tx: Tx,
  ctx: Ctx,
  date: string,
  capped: boolean,
  failed: boolean,
  rejects: { rows: StoredReject[]; count: number },
) {
  await swapIn(tx, ctx, date, failed);
  await saveStored(tx, ctx, rejects.rows, rejects.count);
  await tx
    .update(adDayState)
    .set({
      pages: true,
      pagesCapped: capped,
      pagesLimit: capped ? ctx.settings.pageLimit : null,
      pagesPartial: capped ? false : partialPages(ctx.connectorId, date),
      pagesCursor: null,
      pagesCheck: null,
      pagesMetricsFailed: false,
      pagesIncomplete: false,
      pagesTries: 0,
      pagesTriedAt: null,
      ...(failed ? tried(ctx.now(), "pages") : { pagesMetricsVersion: V }),
    })
    .where(and(eq(adDayState.connectorId, ctx.connectorId), eq(adDayState.date, date)));
}

/** A day without revenue or pageviews has no pages to read: an empty page list. */
export async function markPagesRead(ctx: Ctx, date: string) {
  await ctx.db.transaction(async (tx) => {
    await tx
      .delete(adPages)
      .where(and(eq(adPages.connectorId, ctx.connectorId), eq(adPages.date, date)));
    await tx
      .delete(adPagesNext)
      .where(and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date)));
    await tx
      .update(adDayState)
      .set({
        pages: true,
        pagesCapped: false,
        pagesLimit: null,
        pagesPartial: false,
        pagesCursor: null,
        pagesCheck: null,
        pagesMetricsFailed: false,
        pagesIncomplete: false,
        pagesTries: 0,
        pagesTriedAt: null,
        pagesMetricsVersion: V,
      })
      .where(and(eq(adDayState.connectorId, ctx.connectorId), eq(adDayState.date, date)));
  });
}

/**
 * Page reads given up for good (days past the network's history, pages off,
 * a network that gives no page rows): the parts read so far and the
 * network's place go. The stored page rows stay. All days, or one day, or
 * the days before `before`.
 */
export async function dropPageReads(ctx: Ctx, which: { date?: string; before?: string } = {}) {
  const of = (column: typeof adPagesNext.date | typeof adDayState.date) =>
    which.date
      ? sql`${column} = ${which.date}::date`
      : which.before
        ? sql`${column} < ${which.before}::date`
        : sql`true`;
  await ctx.db.transaction(async (tx) => {
    await tx
      .delete(adPagesNext)
      .where(and(eq(adPagesNext.connectorId, ctx.connectorId), of(adPagesNext.date)));
    await tx
      .update(adDayState)
      .set({ pagesCursor: null, pagesCheck: null, pagesMetricsFailed: false })
      .where(
        and(
          eq(adDayState.connectorId, ctx.connectorId),
          of(adDayState.date),
          sql`(${adDayState.pagesCursor} is not null or ${adDayState.pagesMetricsFailed}
            or ${adDayState.pagesCheck} is not null)`,
        ),
      );
  });
}
