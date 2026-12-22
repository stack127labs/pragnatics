// The small pieces every job shares: page keys, rows set aside, plain inserts, a row's numbers, the run's row count and saved work (load, save).

import type { GscReject, GscRow } from "@pragnatics/connectors";
import { buildPageKey } from "@pragnatics/core";
import { and, eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { storableRaw } from "../bing.ts";
import { type Ctx, syncRejects, syncWindowWork, type Tx } from "./context.ts";

// ---------------------------------------------------------------------------
// Writing one day
// ---------------------------------------------------------------------------

/** Pragnatics' page key for a Search Console URL, so its pages match Pragnatics' own pages. */
export function pageKey(ctx: Ctx, page: string): string {
  try {
    const url = new URL(page);
    return buildPageKey(
      { hostname: url.hostname, path: url.pathname, query: url.search },
      ctx.pageKeys,
    ).pageKey;
  } catch {
    return page;
  }
}

/** Text as PostgreSQL accepts it (no NUL characters). */
export const clean = (text: string) => text.replaceAll("\u0000", "");

/** Sets rows Google sent that Pragnatics could not read aside (`pnpm cli rejects`). */
export async function saveRejects(tx: Tx, ctx: Ctx, rejected: GscReject[]) {
  if (rejected.length === 0) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + rejected.length;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId: ctx.connectorId,
          kind: "gsc" as const,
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

export const counted = (ctx: Ctx, rows: number) => {
  ctx.stats.gsc.rows = (ctx.stats.gsc.rows ?? 0) + rows;
};

export async function insertAll(tx: Tx, table: PgTable, rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(table)
      .values(rows.slice(i, i + 1000) as never)
      .onConflictDoNothing();
  return rows.length;
}

export const numbers = (r: Pick<GscRow, "clicks" | "impressions" | "position">) => ({
  clicks: r.clicks,
  impressions: r.impressions,
  position: r.position,
});

export const workLane = (ctx: Ctx, scope: string) =>
  and(eq(syncWindowWork.connectorId, ctx.connectorId), eq(syncWindowWork.scope, scope));

export async function loadWork<T>(ctx: Ctx, scope: string): Promise<T | undefined> {
  const [row] = await ctx.db
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(and(workLane(ctx, scope), eq(syncWindowWork.key, "plan")));
  return row ? (JSON.parse(row.value.encoded) as T) : undefined;
}

export async function saveWork(tx: Tx, ctx: Ctx, scope: string, value: unknown) {
  const encoded = { encoded: JSON.stringify(value) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope, key: "plan", value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}
