// Turns GA4 report rows into Pragnatics rows: page keys, channels, merged breakdown rows and rejects.

import {
  GA4_REPORTS,
  type Ga4Reject,
  type Ga4ReportName,
  type Ga4Row,
} from "@pragnatics/connectors";
import { PragnaticsError, pageKeyOf } from "@pragnatics/core";
import { sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { storableRaw } from "../bing.ts";
import { ga4Channel } from "../ga4-channels.ts";
import type { Ctx, Tx } from "./context.ts";
import { BREAKDOWN_KIND, type BreakdownTable, syncRejects, totalsBreakdowns } from "./tables.ts";

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** Text as PostgreSQL accepts it (no NUL characters). */
export const clean = (text: string) => text.replaceAll("\u0000", "");

/** Pragnatics' page key for a stored GA4 page (ga4Page), so its pages match Search Console's and Bing's. */
export function pageKey(ctx: Ctx, page: string): string {
  // (not set) and (other) are not paths: kept as they are.
  return pageKeyOf(page, ctx.pageKeys);
}

/**
 * A GA4 page as totals_breakdowns.path and totals_period_visitors.value keep
 * it: `https://hostname/path?query` when GA4 gave the page's hostname, so a
 * re-count can build its key again with other page rules; the path as GA4
 * gave it otherwise (days read before Pragnatics asked for the hostname, and
 * values that aren't paths, such as (not set)).
 */
export function ga4Page(path: string, hostname: string | undefined): string {
  if (hostname && path.startsWith("/") && /^[a-z0-9.-]+(:\d+)?$/i.test(hostname))
    return `https://${hostname.toLowerCase()}${path}`;
  return path;
}

/** A report row's page (ga4Page): its page dimension, and the hostname asked after the report's own dimensions. */
export const rowPage = (name: Ga4ReportName, keys: string[], at: number) =>
  ga4Page(keys[at] ?? "", keys[GA4_REPORTS[name].dimensions.length]);

export async function saveRejects(tx: Tx, ctx: Ctx, rejected: Ga4Reject[]) {
  if (rejected.length === 0) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + rejected.length;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId: ctx.connectorId,
          kind: "ga4" as const,
          sourceId: clean(r.sourceId).slice(0, 500),
          reason: clean(r.reason).slice(0, 500),
          raw: storableRaw(r.raw),
        })),
      )
      .onConflictDoUpdate({
        target: [syncRejects.connectorId, syncRejects.kind, syncRejects.sourceId],
        set: { reason: sql`excluded.reason`, raw: sql`excluded.raw`, lastSeenAt: sql`now()` },
      });
}

export async function insertAll(tx: Tx, table: PgTable, rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(table)
      .values(rows.slice(i, i + 1000) as never)
      .onConflictDoNothing();
  return rows.length;
}

export const whole = (n: number | undefined) => Math.round(n ?? 0);

/**
 * GA4's channel group as Pragnatics' channel (ga4-channels.ts). A group the
 * table does not have is counted as Referral and logged once per run.
 */
export function channelOf(ctx: Ctx, group: string): string {
  const { channel, known } = ga4Channel(group);
  if (!known && !ctx.unknownChannels.has(group)) {
    ctx.unknownChannels.add(group);
    ctx.log(
      `GA4 channel group "${group}" is not in Pragnatics' channel table: counted as Referral (add it to packages/sync/src/ga4-channels.ts)`,
    );
  }
  return channel;
}

/** The columns of totals_breakdowns' primary key, as row fields. */
const BREAKDOWN_KEY = [
  "connectorId",
  "kind",
  "date",
  "path",
  "channel",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
] as const;
/** The numbers of totals_breakdowns that are added when rows merge. */
const BREAKDOWN_SUMS = [
  "visits",
  "engagedVisits",
  "pageviews",
  "events",
  "visitSeconds",
  "engagementSeconds",
  "newVisitors",
  "keyEvents",
  "revenue",
] as const;

/** A number of two merged rows: their sum, or null when either lacks it. */
const addKnown = (a: unknown, b: unknown) =>
  a === null || b === null || a === undefined || b === undefined
    ? null
    : (a as number) + (b as number);

/**
 * Rows that became the same row once GA4's channel groups are Pragnatics'
 * channels (Paid Search and Paid Social of one page, country and device) are
 * one row: the numbers that can be added are added, and visitors are unknown
 * (null), since a person can be in both.
 */
function mergeBreakdownRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const out = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const id = JSON.stringify(BREAKDOWN_KEY.map((k) => row[k] ?? ""));
    const seen = out.get(id);
    if (!seen) {
      out.set(id, { ...row });
      continue;
    }
    for (const n of BREAKDOWN_SUMS) if (n in seen || n in row) seen[n] = addKnown(seen[n], row[n]);
    seen.visitors = null;
  }
  return [...out.values()];
}

/**
 * Breakdown rows with a channel: a row already stored by an earlier page of
 * the same read is merged into, as mergeBreakdownRows does.
 */
export async function insertMerging(tx: Tx, rows: Record<string, unknown>[]) {
  const merged = mergeBreakdownRows(rows);
  const add = Object.fromEntries(
    BREAKDOWN_SUMS.map((n) => {
      const column = totalsBreakdowns[n].name;
      return [n, sql.raw(`totals_breakdowns.${column} + excluded.${column}`)];
    }),
  );
  for (let i = 0; i < merged.length; i += 1000)
    await tx
      .insert(totalsBreakdowns)
      .values(merged.slice(i, i + 1000) as never)
      .onConflictDoUpdate({
        target: BREAKDOWN_KEY.map((k) => totalsBreakdowns[k]),
        set: { ...add, visitors: sql`null` },
      });
  return rows.length;
}

/** One report page as totals_breakdowns rows (Pragnatics' names, page keys, ISO countries). */
export function tableRows(
  ctx: Ctx,
  name: BreakdownTable,
  rows: Ga4Row[],
): Record<string, unknown>[] {
  const c = ctx.connectorId;
  const kind = BREAKDOWN_KIND[name];
  return rows.map(({ keys, values: v }) => {
    const k = keys.map(clean);
    const base = { connectorId: c, date: k[0] ?? "", kind };
    switch (name) {
      case "pages":
        return {
          ...base,
          path: rowPage(name, k, 1),
          pageKey: pageKey(ctx, rowPage(name, k, 1)),
          pageviews: whole(v[0]),
          visitors: whole(v[1]),
          visits: whole(v[2]),
          engagementSeconds: v[3] ?? 0,
          keyEvents: v[4] ?? 0,
        };
      case "landing":
        return {
          ...base,
          path: rowPage(name, k, 1),
          pageKey: pageKey(ctx, rowPage(name, k, 1)),
          visits: whole(v[0]),
          engagedVisits: whole(v[1]),
          visitors: whole(v[2]),
          keyEvents: v[3] ?? 0,
        };
      case "sources":
        return {
          ...base,
          utmSource: k[1],
          utmMedium: k[2],
          utmCampaign: k[3],
          channel: channelOf(ctx, k[4] ?? ""),
          visits: whole(v[0]),
          engagedVisits: whole(v[1]),
          visitors: whole(v[2]),
          newVisitors: whole(v[3]),
          keyEvents: v[4] ?? 0,
          revenue: v[5] ?? 0,
        };
      case "geo":
        return {
          ...base,
          country: k[1],
          region: k[2],
          city: k[3],
          visits: whole(v[0]),
          visitors: whole(v[1]),
          pageviews: whole(v[2]),
        };
      case "tech":
        return {
          ...base,
          device: k[1],
          browser: k[2],
          os: k[3],
          visits: whole(v[0]),
          visitors: whole(v[1]),
          pageviews: whole(v[2]),
        };
      case "events":
        return {
          ...base,
          event: k[1],
          events: whole(v[0]),
          visitors: whole(v[1]),
          keyEvents: v[2] ?? 0,
        };
      case "split":
        return {
          ...base,
          path: rowPage(name, k, 1),
          pageKey: pageKey(ctx, rowPage(name, k, 1)),
          channel: channelOf(ctx, k[2] ?? ""),
          country: k[3],
          device: k[4],
          pageviews: whole(v[0]),
          visits: whole(v[1]),
          // GA4's event count here includes automatic events, with no split by name.
          events: null,
        };
      default:
        throw new PragnaticsError(`No breakdown rows for GA4 report ${name}`);
    }
  });
}
