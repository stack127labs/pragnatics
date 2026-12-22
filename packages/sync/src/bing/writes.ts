// The writes every job shares: moving a cursor, a time series rewritten over its latest days, snapshot upserts, rows set aside, page keys and the run's row count.

import type { BingReject } from "@pragnatics/connectors";
import { buildPageKey } from "@pragnatics/core";
import type { schema } from "@pragnatics/db";
import { and, eq, getTableColumns, gte, inArray, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { type Ctx, DAY, syncRejects, syncState, type Tx } from "./context.ts";

export async function setCursor(
  tx: Tx,
  connectorId: string,
  stream: schema.SyncStream,
  cursor: Date,
  replace = false,
) {
  await tx
    .insert(syncState)
    .values({ connectorId, stream, cursor, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [syncState.connectorId, syncState.stream],
      set: {
        cursor: replace ? cursor : sql`greatest(${syncState.cursor}, excluded.cursor)`,
        updatedAt: sql`now()`,
      },
    });
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

export const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
/** The latest of some YYYY-MM-DD dates. */
export const newestOf = (dates: string[]) => dates.sort().at(-1) ?? "";
export const today = (ctx: Ctx) => ctx.now().toISOString().slice(0, 10);

/** Pragnatics' page key for a Bing URL, so Bing pages match Pragnatics' own pages. */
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

/**
 * Writes one time series from Bing's whole history. For each date the answer
 * has inside the newest `window` days, its rows replace what Pragnatics has for
 * that date (rows Bing no longer lists there are removed). Dates the answer
 * leaves out are never touched, and the window is counted back from the newer
 * of Pragnatics' and the answer's newest date, so a short or stale answer cannot
 * delete history. Older rows are only added, never changed.
 */
export async function writeSeries<T extends PgTable>(
  tx: Tx,
  table: T,
  date: PgColumn,
  scope: SQL | undefined,
  rows: (T["$inferInsert"] & Record<string, unknown>)[],
  dateKey: "day" | "week",
  windowDays: number,
): Promise<number> {
  if (rows.length === 0) return 0;
  const [stored] = (await tx
    .select({ newest: sql<string | null>`max(${date})::text` })
    .from(table as PgTable)
    .where(scope)) as { newest: string | null }[];
  const newest = newestOf([
    ...rows.map((r) => String(r[dateKey])),
    ...(stored?.newest ? [stored.newest.slice(0, 10)] : []),
  ]);
  const from = addDays(newest, -(windowDays - 1));
  const replace = [...new Set(rows.map((r) => String(r[dateKey])))].filter((d) => d >= from);
  if (replace.length > 0)
    await tx.delete(table).where(and(scope, gte(date, from), inArray(date, replace)));
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(table)
      .values(rows.slice(i, i + 1000) as never)
      .onConflictDoNothing();
  return rows.length;
}

/** Insert or, for a second run on the same day, replace snapshot rows. */
export async function upsert<T extends PgTable>(
  tx: Tx,
  table: T,
  target: PgColumn[],
  rows: (T["$inferInsert"] & Record<string, unknown>)[],
) {
  if (rows.length === 0) return 0;
  const columns = getTableColumns(table) as Record<string, PgColumn>;
  // Every column any row sets, so a second run on the same day replaces the whole row.
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const set = Object.fromEntries(
    keys.map((k) => [k, sql.raw(`excluded."${columns[k]?.name ?? k}"`)]),
  );
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(table)
      .values(rows.slice(i, i + 1000) as never)
      .onConflictDoUpdate({ target, set: set as never });
  return rows.length;
}

/** A set-aside row's raw data, storable: no NUL characters, at most about 8 KB. */
export function storableRaw(raw: unknown): unknown {
  const json = (JSON.stringify(raw ?? null) ?? "null").replaceAll("\\u0000", "");
  return json.length > 8000 ? { truncated: json.slice(0, 8000) } : JSON.parse(json);
}

/** Sets rows Bing sent that Pragnatics could not read aside, like Umami's (`pnpm cli rejects`). */
export async function saveRejects(tx: Tx, ctx: Ctx, rejected: BingReject[]) {
  if (rejected.length === 0) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + rejected.length;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId: ctx.connectorId,
          kind: "bing" as const,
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

export const base = (ctx: Ctx) => ({ connectorId: ctx.connectorId });
export const byConnector = <T extends { connectorId: PgColumn }>(ctx: Ctx, t: T) =>
  eq(t.connectorId, ctx.connectorId);
export const counted = (ctx: Ctx, rows: number) => {
  ctx.stats.bing.rows = (ctx.stats.bing.rows ?? 0) + rows;
};
