// The daily job: site totals, terms, pages, crawl, sitemaps and site issues, then the total check against Bing's own numbers.
import { BING_ISSUE_METHODS, type BingIssueListKind } from "@pragnatics/connectors";
import { saveSearchRead } from "@pragnatics/db";
import { and, gte, lte, sql } from "drizzle-orm";
import {
  bingCrawlDaily,
  bingDaily,
  bingPages,
  bingTerms,
  type Ctx,
  REWRITE_DAYS,
  REWRITE_WEEKS,
  syncChecks,
} from "./context.ts";
import { snapshotIssues, snapshotSitemaps } from "./snapshots.ts";
import {
  addDays,
  base,
  byConnector,
  counted,
  newestOf,
  pageKey,
  saveRejects,
  setCursor,
  writeSeries,
} from "./writes.ts";

// ---------------------------------------------------------------------------
// Daily job
// ---------------------------------------------------------------------------

export async function dailyJob(ctx: Ctx) {
  const { client, signal, db } = ctx;
  const site = ctx.config.siteUrl;

  const days = await client.siteDays(site, signal);
  await db.transaction(async (tx) => {
    counted(
      ctx,
      await writeSeries(
        tx,
        bingDaily,
        bingDaily.day,
        byConnector(ctx, bingDaily),
        days.rows.map((r) => ({ ...base(ctx), ...r })),
        "day",
        REWRITE_DAYS,
      ),
    );
    await saveRejects(tx, ctx, days.rejected);
  });

  const terms = await client.terms(site, signal);
  await db.transaction(async (tx) => {
    counted(
      ctx,
      await writeSeries(
        tx,
        bingTerms,
        bingTerms.week,
        byConnector(ctx, bingTerms),
        terms.rows.map((r) => ({
          ...base(ctx),
          week: r.week,
          term: r.key,
          clicks: r.clicks,
          impressions: r.impressions,
          position: r.position,
        })),
        "week",
        REWRITE_WEEKS * 7,
      ),
    );
    await saveRejects(tx, ctx, terms.rejected);
  });

  const pages = await client.pages(site, signal);
  await db.transaction(async (tx) => {
    counted(
      ctx,
      await writeSeries(
        tx,
        bingPages,
        bingPages.week,
        byConnector(ctx, bingPages),
        pages.rows.map((r) => ({
          ...base(ctx),
          week: r.week,
          page: r.key,
          pageKey: pageKey(ctx, r.key),
          clicks: r.clicks,
          impressions: r.impressions,
          position: r.position,
        })),
        "week",
        REWRITE_WEEKS * 7,
      ),
    );
    await saveRejects(tx, ctx, pages.rejected);
  });

  const crawl = await client.crawl(site, signal);
  await db.transaction(async (tx) => {
    counted(
      ctx,
      await writeSeries(
        tx,
        bingCrawlDaily,
        bingCrawlDaily.day,
        byConnector(ctx, bingCrawlDaily),
        crawl.rows.map((r) => ({ ...base(ctx), ...r })),
        "day",
        REWRITE_DAYS,
      ),
    );
    await saveRejects(tx, ctx, crawl.rejected);
  });

  const sitemaps = await client.sitemaps(site, signal);
  await db.transaction(async (tx) => {
    await snapshotSitemaps(tx, ctx, sitemaps.rows);
    await saveRejects(tx, ctx, sitemaps.rejected);
  });

  for (const kind of Object.keys(BING_ISSUE_METHODS) as BingIssueListKind[]) {
    const issues = await client.issues(kind, site, signal);
    await db.transaction(async (tx) => {
      await snapshotIssues(tx, ctx, kind, issues.rows);
      await saveRejects(tx, ctx, issues.rejected);
    });
  }
  const settings = await client.crawlSettings(site, signal);
  await snapshotIssues(db, ctx, "crawl_settings", [settings]);

  await checkTotals(ctx, days.rows);
  // The run read everything: its newest day, crawl day and week are saved
  // with the cursor (other connectors' combined answers count them as read;
  // a run that failed after writing its days saves neither).
  const [newest] = await db.execute<{
    day: string | null;
    crawl: string | null;
    week: string | null;
  }>(sql`select
    (select max(day)::text from bing_daily where connector_id = ${ctx.connectorId}) as day,
    (select max(day)::text from bing_crawl_daily where connector_id = ${ctx.connectorId}) as crawl,
    greatest((select max(week) from bing_pages where connector_id = ${ctx.connectorId}),
      (select max(week) from bing_terms where connector_id = ${ctx.connectorId}))::text as week`);
  const at = ctx.now();
  await db.transaction(async (tx) => {
    await saveSearchRead(
      tx,
      ctx.connectorId,
      {
        "bing:day": newest?.day ?? null,
        "bing:crawl": newest?.crawl ?? null,
        "bing:week": newest?.week ?? null,
      },
      at,
    );
    await setCursor(tx, ctx.connectorId, "bing_daily", at);
  });
  ctx.log(
    `Bing daily: ${days.rows.length} days, ${terms.rows.length} term rows, ${pages.rows.length} page rows`,
  );
}

/**
 * The total check: `bing_daily` for the 7 days ending on Bing's newest day,
 * against the same days in Bing's answer. A difference means rows were set
 * aside or lost on the way in. Saved in `sync_checks`, like Umami's.
 */
async function checkTotals(ctx: Ctx, days: { day: string; clicks: number; impressions: number }[]) {
  if (days.length === 0) return;
  const last = newestOf(days.map((d) => d.day));
  const first = addDays(last, -6);
  const week = days.filter((d) => d.day >= first && d.day <= last);
  const bing = {
    clicks: week.reduce((n, d) => n + d.clicks, 0),
    impressions: week.reduce((n, d) => n + d.impressions, 0),
  };
  const [row] = await ctx.db
    .select({
      clicks: sql<number>`coalesce(sum(${bingDaily.clicks}), 0)::int`,
      impressions: sql<number>`coalesce(sum(${bingDaily.impressions}), 0)::int`,
    })
    .from(bingDaily)
    .where(and(byConnector(ctx, bingDaily), gte(bingDaily.day, first), lte(bingDaily.day, last)));
  const pragnatics = { clicks: row?.clicks ?? 0, impressions: row?.impressions ?? 0 };
  const details = (["clicks", "impressions"] as const)
    .filter((m) => pragnatics[m] !== bing[m])
    .map((metric) => ({ metric, pragnatics: pragnatics[metric], source: bing[metric] }));
  const values = {
    pragnatics,
    source: bing,
    details,
    status: details.length === 0 ? ("match" as const) : ("mismatch" as const),
    differenceCount: details.length,
    reason: `Bing site totals for ${first} to ${last}`,
    checkedAt: ctx.now(),
  };
  await ctx.db
    .insert(syncChecks)
    .values({ connectorId: ctx.connectorId, day: last, ...values })
    .onConflictDoUpdate({ target: [syncChecks.connectorId, syncChecks.day], set: values });
  if (details.length) ctx.log(`Bing total check for ${first} to ${last} does not match`);
}
