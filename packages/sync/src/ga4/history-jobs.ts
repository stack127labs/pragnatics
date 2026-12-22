// The first copy of the whole history, and GA4's own week and month users per breakdown over it.
import { setCursor } from "../bing.ts";
import type { Ctx, Item } from "./context.ts";
import { addDays, dayIn, monthStart, months } from "./days.ts";
import {
  knownFirstDay,
  loadPlan,
  type PeriodsPlan,
  periodItems,
  savePlan,
  wanted,
  workLane,
} from "./plans.ts";
import { runItem, runPlan } from "./run-item.ts";
import { HISTORY_SCOPE, MONTH_TABLES, PERIODS_SCOPE, syncWindowWork } from "./tables.ts";

// ---------------------------------------------------------------------------
// First copy: from the property's first day, one month per table, newest first
// ---------------------------------------------------------------------------

export async function historyJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan(ctx, HISTORY_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    const items: Item[] = first
      ? [
          { table: "users", from: first, to: today, part: 0, offset: 0 },
          ...months(first, today).flatMap(([from, to]) =>
            wanted(ctx, MONTH_TABLES).map((table) => ({ table, from, to, part: 0, offset: 0 })),
          ),
        ]
      : [];
    plan = { items, index: 0 };
    await savePlan(ctx.db, ctx, HISTORY_SCOPE, plan);
    ctx.log(
      first
        ? `GA4 first copy: from ${first}, ${items.length} table months to read`
        : "GA4 first copy: the property has no data yet",
    );
  }
  const current = plan;
  // A month is copied when its last table is done (the plan goes newest month first).
  const monthDone = (index: number) => {
    const item = current.items[index] as Item;
    const following = current.items[index + 1];
    if (item.table !== "users" && (!following || following.from !== item.from))
      current.copiedFrom = item.from;
  };
  const left = () => current.items.length - current.index;
  ctx.stats.ga4.historyLeft = left();
  const done = await runPlan(ctx, HISTORY_SCOPE, current, monthDone);
  ctx.stats.ga4.historyLeft = left();
  if (current.copiedFrom) {
    ctx.stats.ga4.copiedFrom = current.copiedFrom;
    // Copied newest first: every day from this one on is complete.
    ctx.stats.completeFrom = current.copiedFrom;
  }
  if (!done) return false;
  ctx.stats.dataCaughtUp = true;
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_history", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, HISTORY_SCOPE));
  });
  ctx.log("GA4 first copy: done");
  return true;
}

/** Reports of the plan not read yet, for the run stats. */
function periodsLeft(plan: PeriodsPlan) {
  let left = 0;
  for (let m = plan.month; m >= monthStart(plan.first); m = monthStart(addDays(m, -1)))
    left += periodItems(m, plan.first, plan.to).length;
  return left - plan.step;
}

export async function periodsJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan<PeriodsPlan>(ctx, PERIODS_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    if (first) {
      plan = { first, to: today, month: monthStart(today), step: 0 };
      await savePlan(ctx.db, ctx, PERIODS_SCOPE, plan);
    }
    ctx.log(
      first
        ? `GA4 week and month users per breakdown: from ${first}, ${periodsLeft(plan as PeriodsPlan)} reports to read`
        : "GA4 week and month users per breakdown: the property has no data yet",
    );
  }
  const current = plan;
  if (current) {
    ctx.stats.ga4.periodsLeft = periodsLeft(current);
    try {
      while (current.month >= monthStart(current.first)) {
        const items = periodItems(current.month, current.first, current.to);
        while (current.step < items.length) {
          const item = current.item ?? (items[current.step] as Item);
          const finished = await runItem(ctx, item, async (tx, next) => {
            if (next) current.item = next;
            else {
              delete current.item;
              current.step++;
              if (current.step >= items.length) {
                current.month = monthStart(addDays(current.month, -1));
                current.step = 0;
              }
            }
            await savePlan(tx, ctx, PERIODS_SCOPE, current);
          });
          if (!finished) return false;
          if (current.step === 0) break;
        }
      }
    } finally {
      ctx.stats.ga4.periodsLeft = Math.max(0, periodsLeft(current));
    }
  }
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_periods", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, PERIODS_SCOPE));
  });
  ctx.log("GA4 week and month users per breakdown: done");
  return true;
}
