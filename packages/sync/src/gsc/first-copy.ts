// The first copy: a plan of every day of the last 16 months with impressions, read one day at a time, newest first.
import { GSC_TYPES, type GscRow, type GscType, gscAllows } from "@pragnatics/connectors";
import { setCursor } from "../bing.ts";
import {
  type Ctx,
  gscDaily,
  gscDayState,
  HISTORY_MONTHS,
  HISTORY_SCOPE,
  monthsBack,
  pacificDay,
  syncWindowWork,
} from "./context.ts";
import { dayStates, dropOldAnswers, readDay } from "./read-day.ts";
import {
  counted,
  insertAll,
  loadWork,
  numbers,
  saveRejects,
  saveWork,
  workLane,
} from "./writes.ts";

// ---------------------------------------------------------------------------
// First copy: 16 months, one day at a time, newest first
// ---------------------------------------------------------------------------

/** One day to read: search type, date, and Google's site total for it. */
type HistoryItem = [
  type: GscType,
  date: string,
  clicks: number,
  impressions: number,
  position: number | null,
];

interface HistoryPlan {
  items: HistoryItem[];
  index: number;
}

/**
 * The plan: one call per search type over 16 months gives every day's site
 * total. Types without impressions are left out. Days without impressions
 * are written at once (no more calls needed); the others wait in the plan,
 * newest first. Days Google still processes are left to the daily job.
 */
async function makeHistoryPlan(ctx: Ctx): Promise<HistoryPlan> {
  const today = pacificDay(ctx.now());
  const from = monthsBack(today, HISTORY_MONTHS);
  const items: HistoryItem[] = [];
  for (const type of GSC_TYPES) {
    const totals = await ctx.client.dateTotals(ctx.config.siteUrl, type, from, today, ctx.signal);
    await saveRejects(ctx.db, ctx, totals.rejected);
    if (!totals.rows.some((r) => r.impressions > 0)) continue;
    const states = await dayStates(ctx, type, from, today);
    const incomplete = totals.firstIncompleteDate;
    const open = totals.rows.filter((r) => {
      const date = r.keys[0] as string;
      return !states.has(date) && (incomplete === null || date < incomplete);
    });
    const empty = open.filter((r) => r.impressions === 0);
    await ctx.db.transaction(async (tx) => {
      const base = (r: GscRow) => ({
        connectorId: ctx.connectorId,
        searchType: type,
        date: r.keys[0] as string,
      });
      counted(
        ctx,
        await insertAll(
          tx,
          gscDaily,
          empty.map((r) => ({ ...base(r), ...numbers(r) })),
        ),
      );
      await insertAll(
        tx,
        gscDayState,
        empty.map((r) => ({
          ...base(r),
          state: "final",
          ...(gscAllows(type, "query") ? { hiddenClicks: 0, hiddenImpressions: 0 } : {}),
        })),
      );
    });
    for (const r of open)
      if (r.impressions > 0)
        items.push([type, r.keys[0] as string, r.clicks, r.impressions, r.position]);
  }
  // Newest day first; on one day, the search types in Google's order.
  items.sort(
    (a, b) => b[1].localeCompare(a[1]) || GSC_TYPES.indexOf(a[0]) - GSC_TYPES.indexOf(b[0]),
  );
  return { items, index: 0 };
}

/** Runs the first copy until done (true) or out of time (false). */
export async function historyJob(ctx: Ctx): Promise<boolean> {
  await dropOldAnswers(ctx);
  let plan = await loadWork<HistoryPlan>(ctx, HISTORY_SCOPE);
  if (!plan) {
    plan = await makeHistoryPlan(ctx);
    await saveWork(ctx.db, ctx, HISTORY_SCOPE, plan);
    ctx.log(`Search Console first copy: ${plan.items.length} days with impressions to read`);
  }
  for (let index = plan.index; index < plan.items.length; index++) {
    ctx.stats.gsc.historyLeft = plan.items.length - index;
    if (!ctx.timeLeft()) return false;
    const [type, date, clicks, impressions, position] = plan.items[index] as HistoryItem;
    const next = { ...plan, index: index + 1 };
    const states = await dayStates(ctx, type, date, date);
    // The daily job may have read this day already.
    if (states.get(date) === "final") {
      await saveWork(ctx.db, ctx, HISTORY_SCOPE, next);
      continue;
    }
    await readDay(ctx, type, date, { clicks, impressions, position }, false, (tx) =>
      saveWork(tx, ctx, HISTORY_SCOPE, next),
    );
  }
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "gsc_history", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, HISTORY_SCOPE));
  });
  ctx.stats.gsc.historyLeft = 0;
  ctx.log("Search Console first copy: done");
  return true;
}
