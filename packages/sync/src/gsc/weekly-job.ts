// The weekly job: URL inspection of the pages with the most impressions.

import { type GscReject, HttpError } from "@pragnatics/connectors";
import { sql } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import { describeError } from "../engine.ts";
import {
  addDays,
  type Ctx,
  pacificDay,
  RANK_DAYS,
  syncWindowWork,
  WEEKLY_SCOPE,
} from "./context.ts";
import { snapshotInspection } from "./snapshots.ts";
import { loadWork, saveRejects, saveWork, workLane } from "./writes.ts";

// ---------------------------------------------------------------------------
// Weekly job: URL inspection of the top pages
// ---------------------------------------------------------------------------

interface WeeklyPlan {
  pages: string[];
  index: number;
}

/** The pages with the most impressions over the last 28 days, every search type together. */
async function topPages(ctx: Ctx): Promise<string[]> {
  if (ctx.config.inspectLimit === 0) return [];
  const since = addDays(pacificDay(ctx.now()), -(RANK_DAYS - 1));
  const rows = await ctx.db.execute<{ page: string }>(sql`
    select page from gsc_pages
    where connector_id = ${ctx.connectorId} and date >= ${since}
    group by page order by sum(impressions) desc, sum(clicks) desc, page
    limit ${ctx.config.inspectLimit}`);
  return rows.map((r) => r.page);
}

/** Google refused one page (for example a URL outside the property). Set it aside and go on. */
const itemRefused = (error: unknown) =>
  error instanceof HttpError && (error.status === 400 || error.status === 404);

/** Runs the inspection until done (true) or out of time (false). */
export async function weeklyJob(ctx: Ctx): Promise<boolean> {
  let plan = await loadWork<WeeklyPlan>(ctx, WEEKLY_SCOPE);
  if (!plan) {
    plan = { pages: await topPages(ctx), index: 0 };
    await saveWork(ctx.db, ctx, WEEKLY_SCOPE, plan);
  }
  ctx.stats.gsc.inspected = 0;
  for (let index = plan.index; index < plan.pages.length; index++) {
    ctx.stats.gsc.inspectLeft = plan.pages.length - index;
    if (!ctx.timeLeft()) return false;
    const page = plan.pages[index] as string;
    const rejected: GscReject[] = [];
    const result = await ctx.client.inspect(ctx.config.siteUrl, page, ctx.signal).catch((e) => {
      if (!itemRefused(e)) throw e;
      rejected.push({ sourceId: `urlInspection:${page}`, reason: describeError(e), raw: null });
      return null;
    });
    const next = { ...plan, index: index + 1 };
    await ctx.db.transaction(async (tx) => {
      if (result) await snapshotInspection(tx, ctx, result);
      await saveRejects(tx, ctx, rejected);
      await saveWork(tx, ctx, WEEKLY_SCOPE, next);
    });
    ctx.stats.gsc.inspected = (ctx.stats.gsc.inspected ?? 0) + 1;
  }
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "gsc_weekly", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, WEEKLY_SCOPE));
  });
  ctx.stats.gsc.inspectLeft = 0;
  ctx.log(`Search Console URL inspection: ${plan.pages.length} pages`);
  return true;
}
