// The weekly job for one Friday week: its plan and saved position, and each item's calls and rows written with the next position.

import { type BingReject, HttpError } from "@pragnatics/connectors";
import { and, eq } from "drizzle-orm";
import { describeError } from "../engine.ts";
import {
  bingPageTerms,
  bingPositions,
  bingTermDaily,
  type Ctx,
  MAX_LINK_PAGES_PER_TARGET,
  REWRITE_DAYS,
  REWRITE_WEEKS,
  syncWindowWork,
  type Tx,
  WORK_SCOPE,
} from "./context.ts";
import { snapshotBacklinks, snapshotUrlInfo } from "./snapshots.ts";
import { linkTargets, rankedPages, topPairs, topTerms } from "./weekly-targets.ts";
import {
  base,
  byConnector,
  counted,
  pageKey,
  saveRejects,
  setCursor,
  writeSeries,
} from "./writes.ts";

// ---------------------------------------------------------------------------
// Weekly job
// ---------------------------------------------------------------------------

// Page info (GetUrlInfo) is last and only for the top pages: Bing allows only
// about 10 of those calls at a time (measured 2026-11-23), while the other
// calls ran 60 in a row at one a second.
const PHASES = ["pages", "terms", "pairs", "links", "info"] as const;
const URL_INFO_PAGES = 100;
type Phase = (typeof PHASES)[number];

/** What the weekly job reads for one Friday week, made once when the week starts. */
interface WeeklyPlan {
  week: string;
  pages: string[];
  terms: string[];
  /** Made when the pairs phase starts, from the terms just read for the pages. */
  pairs?: [page: string, term: string][];
  /** Made when the links phase starts. */
  links?: string[];
}

interface WeeklyStep {
  phase: Phase;
  index: number;
}

const workLane = (ctx: Ctx) =>
  and(eq(syncWindowWork.connectorId, ctx.connectorId), eq(syncWindowWork.scope, WORK_SCOPE));

async function loadWork<T>(ctx: Ctx, key: string): Promise<T | undefined> {
  const [row] = await ctx.db
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(and(workLane(ctx), eq(syncWindowWork.key, key)));
  return row ? (JSON.parse(row.value.encoded) as T) : undefined;
}

async function saveWork(tx: Tx, ctx: Ctx, key: string, value: unknown) {
  const encoded = { encoded: JSON.stringify(value) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope: WORK_SCOPE, key, value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}

/** Bing refused one item (for example a URL it does not accept). Set it aside and go on. */
function isItemRefusal(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    (error.status === 400 || error.status === 404) &&
    !/api ?key|NotAuthorized|UserBlocked|Unauthorized/i.test(error.message)
  );
}

/** Runs the weekly job until done (true) or out of time (false). */
export async function weeklyJob(ctx: Ctx, week: string): Promise<boolean> {
  let plan = await loadWork<WeeklyPlan>(ctx, "plan");
  let step = await loadWork<WeeklyStep>(ctx, "step");
  if (!plan || plan.week !== week || !step) {
    plan = { week, pages: await rankedPages(ctx, week), terms: await topTerms(ctx, week) };
    step = { phase: "pages", index: 0 };
    const fresh = { plan, step };
    await ctx.db.transaction(async (tx) => {
      await saveWork(tx, ctx, "plan", fresh.plan);
      await saveWork(tx, ctx, "step", fresh.step);
    });
    ctx.log(`Bing weekly ${week}: ${plan.pages.length} pages, ${plan.terms.length} terms`);
  }
  ctx.stats.bing.weeklyDone = 0;

  for (const phase of PHASES.slice(PHASES.indexOf(step.phase))) {
    if (phase === "pairs" && !plan.pairs) {
      plan.pairs = await topPairs(ctx, week);
      await saveWork(ctx.db, ctx, "plan", plan);
    }
    if (phase === "links" && !plan.links) {
      if (!ctx.timeLeft()) return left(ctx, plan, step);
      plan.links = await linkTargets(ctx);
      await saveWork(ctx.db, ctx, "plan", plan);
    }
    const items = itemsOf(plan, phase);
    const start = step.phase === phase ? step.index : 0;
    for (let index = start; index < items.length; index++) {
      if (!ctx.timeLeft()) return left(ctx, plan, { phase, index });
      const next: WeeklyStep = { phase, index: index + 1 };
      try {
        await weeklyItem(ctx, phase, items[index] as string | [string, string], next);
      } catch (error) {
        // Stopped by "slow down" or the time limit: still say how much is left.
        left(ctx, plan, { phase, index });
        throw error;
      }
      ctx.stats.bing.weeklyDone = (ctx.stats.bing.weeklyDone ?? 0) + 1;
    }
    step = { phase, index: items.length };
  }

  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "bing_weekly", new Date(`${week}T00:00:00Z`));
    await tx.delete(syncWindowWork).where(workLane(ctx));
  });
  ctx.stats.bing.weeklyLeft = 0;
  ctx.log(`Bing weekly ${week}: done`);
  return true;
}

function itemsOf(plan: WeeklyPlan, phase: Phase): (string | [string, string])[] {
  if (phase === "pages") return plan.pages;
  if (phase === "terms") return plan.terms;
  if (phase === "pairs") return plan.pairs ?? [];
  if (phase === "info") return plan.pages.slice(0, URL_INFO_PAGES);
  return plan.links ?? [];
}

/** Out of time: count what is left (pairs and links not made yet count at their limit). */
function left(ctx: Ctx, plan: WeeklyPlan, step: WeeklyStep): false {
  let n = 0;
  for (const phase of PHASES.slice(PHASES.indexOf(step.phase))) {
    const total =
      phase === "pairs" && !plan.pairs
        ? ctx.config.pairLimit
        : phase === "links" && !plan.links
          ? 0
          : itemsOf(plan, phase).length;
    n += Math.max(0, total - (phase === step.phase ? step.index : 0));
  }
  ctx.stats.bing.weeklyLeft = n;
  return false;
}

/** One item: its calls, then its rows and the next position in one transaction. */
async function weeklyItem(
  ctx: Ctx,
  phase: Phase,
  item: string | [string, string],
  next: WeeklyStep,
) {
  const { client, signal } = ctx;
  const site = ctx.config.siteUrl;
  const rejected: BingReject[] = [];
  const refused = (method: string, id: string, error: unknown) => {
    if (!isItemRefusal(error)) throw error;
    rejected.push({ sourceId: `${method}:${id}`, reason: describeError(error), raw: null });
  };
  let write: (tx: Tx) => Promise<number> = async () => 0;

  if (phase === "pages") {
    const page = item as string;
    const key = pageKey(ctx, page);
    const terms = await client.pageTerms(site, page, signal).catch((e) => {
      refused("GetPageQueryStats", page, e);
      return null;
    });
    if (terms) rejected.push(...terms.rejected);
    write = async (tx) => {
      const n = terms
        ? await writeSeries(
            tx,
            bingPageTerms,
            bingPageTerms.week,
            and(byConnector(ctx, bingPageTerms), eq(bingPageTerms.page, page)),
            terms.rows.map((r) => ({
              ...base(ctx),
              page,
              pageKey: key,
              week: r.week,
              term: r.key,
              clicks: r.clicks,
              impressions: r.impressions,
              position: r.position,
            })),
            "week",
            REWRITE_WEEKS * 7,
          )
        : 0;
      return n;
    };
  } else if (phase === "info") {
    const page = item as string;
    const info = await client.urlInfo(site, page, signal).catch((e) => {
      refused("GetUrlInfo", page, e);
      return null;
    });
    write = async (tx) => {
      if (info) await snapshotUrlInfo(tx, ctx, info);
      return 0;
    };
  } else if (phase === "terms") {
    const term = item as string;
    const days = await client.termDays(site, term, signal).catch((e) => {
      refused("GetQueryTrafficStats", term, e);
      return null;
    });
    if (days) rejected.push(...days.rejected);
    write = async (tx) =>
      days
        ? writeSeries(
            tx,
            bingTermDaily,
            bingTermDaily.day,
            and(byConnector(ctx, bingTermDaily), eq(bingTermDaily.term, term)),
            days.rows.map((r) => ({ ...base(ctx), term, ...r })),
            "day",
            REWRITE_DAYS,
          )
        : 0;
  } else if (phase === "pairs") {
    const [page, term] = item as [string, string];
    const rows = await client.positions(site, term, page, signal).catch((e) => {
      refused("GetQueryPageDetailStats", `${term} ${page}`, e);
      return null;
    });
    if (rows) rejected.push(...rows.rejected);
    write = async (tx) =>
      rows
        ? writeSeries(
            tx,
            bingPositions,
            bingPositions.week,
            and(
              byConnector(ctx, bingPositions),
              eq(bingPositions.page, page),
              eq(bingPositions.term, term),
            ),
            rows.rows.map((r) => ({ ...base(ctx), page, term, pageKey: pageKey(ctx, page), ...r })),
            "week",
            REWRITE_WEEKS * 7,
          )
        : 0;
  } else {
    const page = item as string;
    let links: { sourceUrl: string; anchorText: string | null }[] | null = [];
    let complete = false;
    try {
      for (let p = 0; p < MAX_LINK_PAGES_PER_TARGET; p++) {
        const answer = await client.urlLinks(site, page, p, signal);
        links.push(...answer.links);
        if (p + 1 >= answer.totalPages) {
          complete = true;
          break;
        }
      }
    } catch (error) {
      refused("GetUrlLinks", page, error);
      links = null;
    }
    write = async (tx) => {
      if (links) await snapshotBacklinks(tx, ctx, page, links, complete);
      return 0;
    };
  }

  await ctx.db.transaction(async (tx) => {
    counted(ctx, await write(tx));
    await saveRejects(tx, ctx, rejected);
    await saveWork(tx, ctx, "step", next);
  });
}
