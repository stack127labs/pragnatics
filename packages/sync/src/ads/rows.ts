// What every write of ad rows shares: a row's numbers and page key, the rows set aside (rejects), the run's row count and the metric groups the network refused.

import {
  AD_NETWORKS,
  type AdDay,
  type AdMetricsOutcome,
  type AdReject,
} from "@pragnatics/connectors";
import { adPageKey } from "@pragnatics/core";
import { sql } from "drizzle-orm";
import { storableRaw } from "../bing.ts";
import { type AdPagesCheck, adMetricGroups, type Ctx, syncRejects, type Tx, V } from "./context.ts";

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export const clean = (text: string) => text.replaceAll("\u0000", "");

/** Pragnatics' page key for a network's page (a full URL, or a path): adPageKey, as the re-count builds it. */
export const pageKey = (ctx: Ctx, page: string) => adPageKey(page, ctx.pageKeys);

/** A reject as stored (sync_rejects): text cleaned and cut, raw made storable. */
export type StoredReject = NonNullable<AdPagesCheck["rejected"]>[number];
export const storedReject = (r: AdReject): StoredReject => ({
  sourceId: clean(r.sourceId).slice(0, 500),
  reason: clean(r.reason).slice(0, 500),
  raw: storableRaw(r.raw),
});

export async function saveRejects(tx: Tx, ctx: Ctx, rejected: AdReject[]) {
  await saveStored(tx, ctx, rejected.map(storedReject), rejected.length);
}

/** Rejects ready to store; `count`: all of them (`rejected` may be a sample). */
export async function saveStored(tx: Tx, ctx: Ctx, rejected: StoredReject[], count: number) {
  if (!count) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + count;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique
          .slice(i, i + 500)
          .map((r) => ({ connectorId: ctx.connectorId, kind: "ads" as const, ...r })),
      )
      .onConflictDoUpdate({
        target: [syncRejects.connectorId, syncRejects.kind, syncRejects.sourceId],
        set: { reason: sql`excluded.reason`, raw: sql`excluded.raw`, lastSeenAt: sql`now()` },
      });
}

export const counted = (ctx: Ctx, rows: number) => {
  ctx.stats.ads.rows = (ctx.stats.ads.rows ?? 0) + rows;
};

export const numbers = (r: AdDay) => ({
  currency: r.currency,
  revenue: r.revenue,
  impressions: r.impressions,
  clicks: r.clicks,
  pageviews: r.pageviews,
  // Always set: a day read again replaces the metrics it had (see writeTotals for a failed group).
  metrics: r.metrics ?? {},
});

/**
 * Records the optional metric groups the network refused (not asked again
 * for this catalog version) and says whether any failed (the read's metrics
 * are incomplete).
 */
export async function noteMetrics(tx: Tx, ctx: Ctx, outcome: AdMetricsOutcome | undefined) {
  const refused = outcome?.unsupported ?? [];
  if (refused.length) {
    await tx
      .insert(adMetricGroups)
      .values(refused.map((group) => ({ connectorId: ctx.connectorId, group, version: V })))
      .onConflictDoUpdate({
        target: [adMetricGroups.connectorId, adMetricGroups.group],
        set: { version: V, refusedAt: ctx.now() },
      });
    ctx.log(
      `${AD_NETWORKS[ctx.type].title}: the network refused these metrics for this account, left out: ${refused.join(", ")}`,
    );
  }
  const failed = outcome?.failed ?? [];
  if (failed.length)
    ctx.log(
      `${AD_NETWORKS[ctx.type].title}: these metrics did not come (read again later): ${failed.join(", ")}`,
    );
  return failed.length > 0;
}
