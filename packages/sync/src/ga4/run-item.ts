// Reads one item, or a whole plan of items, to its end page by page, saving its place.

import { GA4_ROWS_PER_CALL, type Ga4Period, type Ga4PeriodKind } from "@pragnatics/connectors";
import { inSpans } from "../ga4-bigquery.ts";
import { type HourItem, type HoursCtx, runHourItem } from "../ga4-hours.ts";
import { channelOf, pageKey, rowPage } from "./breakdown-rows.ts";
import { type Ctx, type Item, type Plan, reloadCopied, type Tx } from "./context.ts";
import { cutDays, endRedoDay, startRedoDay } from "./day-state.ts";
import { addDays } from "./days.ts";
import { savePlan } from "./plans.ts";
import { noticeProperty } from "./property-changes.ts";
import {
  cutShort,
  GA4_SPLIT_MAX_PIECES,
  partsOf,
  type SplitPiece,
  smallerPieces,
  splitOptions,
} from "./split-pieces.ts";
import type { PartName } from "./tables.ts";
import { reportRange, writePage } from "./write-page.ts";

/**
 * Reads one item to its end, page by page; `save` stores the item's next
 * place (or null when done) in the same transaction as each page. Returns
 * false when out of time.
 */
export async function runItem(
  ctx: Ctx,
  item: Item,
  save: (tx: Tx, next: Item | null) => Promise<void>,
) {
  const reports = partsOf(ctx, item.table);
  await reloadCopied(ctx);
  // Days copied from BigQuery are raw: the Data API writes no totals for them
  // (writePage leaves them out). A
  // read whose days are all copied is skipped, and a new day read leaves out
  // the copied days at its ends. Week and month users are read whole: GA4's
  // own users of a week or month are kept over raw days too.
  const whole = item.table === "users" || item.table === "periods";
  if (item.part === 0 && item.offset === 0 && !item.redo && ctx.copied.length && !whole) {
    let { from, to } = item;
    while (from <= to && inSpans(ctx.copied, from)) from = addDays(from, 1);
    while (to >= from && inSpans(ctx.copied, to)) to = addDays(to, -1);
    if (from > to) {
      await ctx.db.transaction((tx) => save(tx, null));
      return true;
    }
    item.from = from;
    item.to = to;
  }
  if (item.redo?.rows) {
    // A day asked in pieces by an older version (each piece read every
    // report): asked again from its start, the way pieces are asked now.
    delete item.redo.rows;
    item.redo.pieces = [];
  }
  for (;;) {
    if (!ctx.timeLeft()) return false;
    const redo = item.redo;
    if (redo && !redo.pieces.length) {
      // A day GA4 cut short: its rows go, and it is asked again in pieces.
      await startRedoDay(ctx, item, save);
      continue;
    }
    const name = reports[item.part] as PartName;
    const [from, to] = reportRange(item, name);
    const page = { offset: item.offset, limit: GA4_ROWS_PER_CALL };
    const report =
      name === "period"
        ? await ctx.client.periodReport(
            ctx.config.propertyId,
            item.kind as Ga4PeriodKind,
            item.period as Ga4Period,
            from,
            to,
            page,
            ctx.signal,
          )
        : await ctx.client.report(
            ctx.config.propertyId,
            name,
            from,
            to,
            page,
            ctx.signal,
            splitOptions(ctx, name, redo?.pieces[0]),
          );
    ctx.stats.ga4.pages = (ctx.stats.ga4.pages ?? 0) + 1;
    await noticeProperty(ctx, report);
    // A piece still cut short (by GA4, or more rows than the connector keeps
    // a day): asked again in smaller pieces, while the day's safety limit
    // allows (nothing of it is written). Every report of the split, each
    // with its own pieces.
    if (
      redo &&
      item.offset === 0 &&
      (cutShort(report) || report.rowCount > ctx.config.splitLimit)
    ) {
      const smaller = smallerPieces(redo.pieces[0] as SplitPiece, report);
      if (smaller.length && redo.asked + smaller.length <= GA4_SPLIT_MAX_PIECES) {
        redo.pieces = [...smaller, ...redo.pieces.slice(1)];
        redo.asked += smaller.length;
        await ctx.db.transaction((tx) => save(tx, item));
        continue;
      }
    }
    const read = report.rows.length + report.rejected.length;
    const nextOffset = item.offset + read;
    const more = read > 0 && nextOffset < report.rowCount;
    if (redo) {
      if (item.offset === 0 && cutShort(report)) redo.cut = true;
      // Each piece keeps up to the row limit of its own (one day a request).
      if (item.offset === 0) item.carry = { date: redo.days[0] as string, rows: 0 };
    }
    let done = false;
    await writePage(ctx, item, name, report, !more, async (tx) => {
      if (more) item.offset = nextOffset;
      else if (redo) {
        // The piece is read: the next piece of this report, then the next
        // report (from the whole day), then the next day.
        item.offset = 0;
        delete item.carry;
        redo.pieces.shift();
        if (!redo.pieces.length) {
          item.part++;
          if (item.part < reports.length) {
            redo.pieces = [{ filters: [] }];
            redo.asked++;
          } else {
            item.part = 0;
            await endRedoDay(tx, ctx, redo);
            redo.days.shift();
            redo.cut = false;
            if (!redo.days.length) {
              delete item.redo;
              done = true;
            }
          }
        }
      } else {
        item.part++;
        item.offset = 0;
        delete item.carry;
        delete item.lastTitle;
        if (item.part >= reports.length) {
          if (item.table === "split") {
            // Days GA4 cut short in this read: asked again in pieces.
            const days = await cutDays(tx, ctx, item.from, item.to);
            if (days.length) {
              item.part = 0;
              item.redo = { days, pieces: [], asked: 0, cut: false };
              ctx.log(
                `GA4 split ${item.from}..${item.to}: ${days.length} days cut short, asked again in pieces`,
              );
            } else done = true;
          } else done = true;
        }
      }
      await save(tx, done ? null : item);
    });
    if (done) return true;
  }
}

/** Runs a plan's items in order; returns true when all are done. */
export async function runPlan(
  ctx: Ctx,
  scope: string,
  plan: Plan,
  onItemDone?: (index: number) => void,
) {
  for (; plan.index < plan.items.length; ) {
    const item = plan.items[plan.index] as Item | HourItem;
    const save = async (tx: Tx, next: Item | HourItem | null) => {
      if (next) plan.items[plan.index] = next;
      else {
        onItemDone?.(plan.index);
        plan.index++;
      }
      await savePlan(tx, ctx, scope, plan);
    };
    const finished =
      item.table === "hours"
        ? await runHourItem(hoursCtx(ctx), item, save)
        : await runItem(ctx, item, save);
    if (!finished) return false;
  }
  return true;
}

/** What the hours reads need from this sync. */
export function hoursCtx(ctx: Ctx): HoursCtx {
  return {
    db: ctx.db,
    connectorId: ctx.connectorId,
    config: ctx.config,
    client: ctx.client,
    get copied() {
      return ctx.copied;
    },
    signal: ctx.signal,
    timeLeft: ctx.timeLeft,
    now: ctx.now,
    log: ctx.log,
    stats: ctx.stats,
    zoneOn: ctx.zoneOn,
    pageKey: (page) => pageKey(ctx, page),
    page: rowPage,
    channel: (group) => channelOf(ctx, group),
    reloadCopied: (tx) => reloadCopied(ctx, tx),
    notice: (report) => noticeProperty(ctx, report),
  };
}
