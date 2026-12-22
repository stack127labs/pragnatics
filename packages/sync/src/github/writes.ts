// The small pieces every GitHub write shares: a row's connector and day, the run's row count and skips, rows set aside, saved work (load, save, drop) and what counts as a refusal.

import { type GithubReject, HttpError } from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { storableRaw } from "../bing.ts";
import { type Ctx, syncRejects, syncWindowWork, type Tx, WORK_SCOPE } from "./context.ts";

export const workLane = (connectorId: string) =>
  and(eq(syncWindowWork.connectorId, connectorId), eq(syncWindowWork.scope, WORK_SCOPE));

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export const today = (ctx: Ctx) => ctx.now().toISOString().slice(0, 10);
export const base = (ctx: Ctx) => ({ connectorId: ctx.connectorId });
export const byConnector = <T extends { connectorId: PgColumn }>(ctx: Ctx, t: T) =>
  eq(t.connectorId, ctx.connectorId);
export const counted = (ctx: Ctx, rows: number) => {
  ctx.stats.github.rows = (ctx.stats.github.rows ?? 0) + rows;
};
export const skip = (ctx: Ctx, reason: string) => {
  ctx.stats.github.skipped = [...new Set([...(ctx.stats.github.skipped ?? []), reason])];
};

/** Sets rows GitHub sent that Pragnatics could not read aside (`pnpm cli rejects`). */
export async function saveRejects(tx: Tx, ctx: Ctx, rejected: GithubReject[]) {
  if (rejected.length === 0) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + rejected.length;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId: ctx.connectorId,
          kind: "github" as const,
          sourceId: r.sourceId.replaceAll("\u0000", "").slice(0, 500),
          reason: r.reason.replaceAll("\u0000", "").slice(0, 500),
          raw: storableRaw(r.raw),
        })),
      )
      .onConflictDoUpdate({
        target: [syncRejects.connectorId, syncRejects.kind, syncRejects.sourceId],
        set: { reason: sql`excluded.reason`, raw: sql`excluded.raw`, lastSeenAt: sql`now()` },
      });
}

export async function loadWork<T>(ctx: Ctx, scope: string, key: string): Promise<T | undefined> {
  const [row] = await ctx.db
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(
      and(
        eq(syncWindowWork.connectorId, ctx.connectorId),
        eq(syncWindowWork.scope, scope),
        eq(syncWindowWork.key, key),
      ),
    );
  return row ? (JSON.parse(row.value.encoded) as T) : undefined;
}

export async function saveWork(tx: Tx, ctx: Ctx, scope: string, key: string, value: unknown) {
  const encoded = { encoded: JSON.stringify(value) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope, key, value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}

export async function dropWork(tx: Tx, ctx: Ctx, key: string) {
  await tx
    .delete(syncWindowWork)
    .where(and(workLane(ctx.connectorId), eq(syncWindowWork.key, key)));
}

/** A 403 or 404 that means "you may not read this" (not a rate limit). */
export const isRefusal = (error: unknown) =>
  error instanceof HttpError && (error.status === 403 || error.status === 404);
/** This token may not read it: refused, or the token is revoked (401). */
export const noAccess = (error: unknown) =>
  isRefusal(error) || (error instanceof HttpError && error.status === 401);
