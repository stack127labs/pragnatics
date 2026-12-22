// Reads one day of one search type in full and writes it in one transaction, saving each answer as it arrives so a stopped run never asks twice.
import {
  GSC_BREAKDOWNS,
  GSC_ROWS_PER_CALL,
  GSC_ROWS_PER_DAY,
  type GscBreakdown,
  type GscDayRows,
  type GscReject,
  type GscRow,
  type GscType,
  gscAllows,
  notGroupable,
} from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { upsert } from "../bing.ts";
import {
  type Ctx,
  DAY_SCOPE,
  gscAppearance,
  gscBranded,
  gscCountries,
  gscDaily,
  gscDayState,
  gscDevices,
  gscPages,
  gscQueries,
  gscQueryPages,
  SAVED_MS,
  syncWindowWork,
  type Tx,
} from "./context.ts";
import { clean, counted, insertAll, numbers, pageKey, saveRejects, workLane } from "./writes.ts";

/** The table each breakdown is kept in. */
const BREAKDOWN_TABLES = {
  query: gscQueries,
  page: gscPages,
  query_page: gscQueryPages,
  country: gscCountries,
  device: gscDevices,
  appearance: gscAppearance,
  branded: gscBranded,
} as const satisfies Record<GscBreakdown, PgTable>;

/** A breakdown's rows as table rows. */
function breakdownRows(ctx: Ctx, b: GscBreakdown, base: object, rows: GscRow[]) {
  return rows.map((r) => {
    const [first = "", second = ""] = r.keys.map(clean);
    if (b === "query") return { ...base, query: first, ...numbers(r) };
    if (b === "page") return { ...base, page: first, pageKey: pageKey(ctx, first), ...numbers(r) };
    if (b === "query_page")
      return { ...base, query: first, page: second, pageKey: pageKey(ctx, second), ...numbers(r) };
    return { ...base, value: first, ...numbers(r) };
  });
}

/**
 * Reads one day of one search type in full and writes it in one transaction:
 * every breakdown's rows replace what Pragnatics had for that day, with the site
 * total and the day's state. `total` is Google's site total for the day
 * (aggregated by property, hidden queries included). A day without
 * impressions needs no more calls. `after` runs in the same transaction (the
 * first copy saves its place there).
 */
export async function readDay(
  ctx: Ctx,
  type: GscType,
  date: string,
  total: Pick<GscRow, "clicks" | "impressions" | "position">,
  fresh: boolean,
  after?: (tx: Tx) => Promise<void>,
) {
  // The breakdowns of a day are asked for side by side: each call takes about
  // a second at Google, and the client still starts them 100 ms apart.
  const results: Partial<Record<GscBreakdown, GscDayRows>> = {};
  const wanted = (Object.keys(GSC_BREAKDOWNS) as GscBreakdown[]).filter(
    (b) =>
      total.impressions > 0 &&
      gscAllows(type, b) &&
      (b !== "query_page" || ctx.config.queryPageLimit > 0),
  );
  const saved = wanted.length ? await savedAnswers(ctx, type, date) : new Map();
  // Every breakdown goes on until it is done or fails, so each answer that
  // arrives is saved; then the first failure stops the day.
  const settled = await Promise.allSettled(
    wanted.map(async (b) => {
      const max = b === "query_page" ? ctx.config.queryPageLimit : GSC_ROWS_PER_DAY;
      try {
        results[b] = await readBreakdown(ctx, type, date, b, max, saved);
      } catch (error) {
        // A breakdown Google does not offer for this search type: nothing to keep.
        if (!notGroupable(error)) throw error;
      }
    }),
  );
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;

  // Rare searches are hidden from query rows but counted in the site total.
  const queryRows = results.query?.rows ?? [];
  const hasQueries = gscAllows(type, "query");
  const hidden = hasQueries
    ? {
        hiddenClicks: Math.max(0, total.clicks - queryRows.reduce((n, r) => n + r.clicks, 0)),
        hiddenImpressions: Math.max(
          0,
          total.impressions - queryRows.reduce((n, r) => n + r.impressions, 0),
        ),
      }
    : { hiddenClicks: null, hiddenImpressions: null };
  const rowCap = (Object.keys(results) as GscBreakdown[]).filter((b) => results[b]?.capped);
  const base = { connectorId: ctx.connectorId, searchType: type, date };
  // Every breakdown table has these three columns.
  const thisDay = sql`connector_id = ${ctx.connectorId} and search_type = ${type} and date = ${date}`;

  await ctx.db.transaction(async (tx) => {
    for (const b of Object.keys(BREAKDOWN_TABLES) as GscBreakdown[]) {
      const table = BREAKDOWN_TABLES[b];
      await tx.delete(table).where(thisDay);
      const got = results[b];
      if (!got) continue;
      counted(ctx, await insertAll(tx, table, breakdownRows(ctx, b, base, got.rows)));
      await saveRejects(tx, ctx, got.rejected);
    }
    counted(
      ctx,
      await upsert(
        tx,
        gscDaily,
        [gscDaily.connectorId, gscDaily.searchType, gscDaily.date],
        [{ ...base, ...numbers(total) }],
      ),
    );
    await upsert(
      tx,
      gscDayState,
      [gscDayState.connectorId, gscDayState.searchType, gscDayState.date],
      [{ ...base, state: fresh ? "fresh" : "final", rowCap, ...hidden, readAt: ctx.now() }],
    );
    // The day is written: its saved answers go.
    await tx
      .delete(syncWindowWork)
      .where(
        and(
          workLane(ctx, DAY_SCOPE),
          sql`starts_with(${syncWindowWork.key}, ${dayPrefix(type, date)})`,
        ),
      );
    await after?.(tx);
  });
  ctx.stats.gsc.days = (ctx.stats.gsc.days ?? 0) + 1;
  if (rowCap.length)
    ctx.log(`Search Console ${type} ${date}: Google's row limit reached for ${rowCap.join(", ")}`);
}

/** One answer of a day being read, saved as it arrived. */
interface SavedAnswer {
  rowLimit: number;
  rows: GscRow[];
  rejected: GscReject[];
}

const dayPrefix = (type: GscType, date: string) => `${type}|${date}|`;
const answerKey = (type: GscType, date: string, b: GscBreakdown, startRow: number) =>
  `${dayPrefix(type, date)}${b}|${startRow}`;

/** The saved answers of a day (newer than 12 hours), by key. */
async function savedAnswers(ctx: Ctx, type: GscType, date: string) {
  const since = new Date(ctx.now().getTime() - SAVED_MS).toISOString();
  const rows = await ctx.db
    .select({ key: syncWindowWork.key, value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(
      and(
        workLane(ctx, DAY_SCOPE),
        sql`starts_with(${syncWindowWork.key}, ${dayPrefix(type, date)})`,
        sql`${syncWindowWork.value} ->> 'at' >= ${since}`,
      ),
    );
  return new Map(rows.map((r) => [r.key, JSON.parse(r.value.encoded) as SavedAnswer]));
}

/** Saved answers older than 12 hours go (their day is asked again in full). */
export async function dropOldAnswers(ctx: Ctx) {
  const since = new Date(ctx.now().getTime() - SAVED_MS).toISOString();
  await ctx.db
    .delete(syncWindowWork)
    .where(
      and(workLane(ctx, DAY_SCOPE), sql`coalesce(${syncWindowWork.value} ->> 'at', '') < ${since}`),
    );
}

/**
 * Every row of one breakdown for one day, 25,000 a call, up to `max` rows
 * (at most 50,000: Google's cap per day and search type), as GscClient.dayRows
 * reads them; but each answer is saved as it arrives, and an answer saved by
 * an earlier run is used instead of asking Google again.
 */
async function readBreakdown(
  ctx: Ctx,
  type: GscType,
  date: string,
  b: GscBreakdown,
  max: number,
  saved: Map<string, SavedAnswer>,
): Promise<GscDayRows> {
  const out: GscDayRows = { rows: [], rejected: [], capped: false };
  const limit = Math.min(max, GSC_ROWS_PER_DAY);
  for (;;) {
    const read = out.rows.length + out.rejected.length;
    if (read >= limit) {
      out.capped = true;
      return out;
    }
    const rowLimit = Math.min(GSC_ROWS_PER_CALL, limit - read);
    const key = answerKey(type, date, b, read);
    let answer = saved.get(key);
    if (answer && answer.rowLimit === rowLimit) {
      ctx.stats.gsc.pagesReused = (ctx.stats.gsc.pagesReused ?? 0) + 1;
    } else {
      const got = await ctx.client.query(
        ctx.config.siteUrl,
        {
          type,
          startDate: date,
          endDate: date,
          dimensions: GSC_BREAKDOWNS[b],
          rowLimit,
          startRow: read,
        },
        ctx.signal,
      );
      answer = { rowLimit, rows: got.rows, rejected: got.rejected };
      const value = { encoded: JSON.stringify(answer), at: ctx.now().toISOString() };
      await ctx.db
        .insert(syncWindowWork)
        .values({ connectorId: ctx.connectorId, scope: DAY_SCOPE, key, value })
        .onConflictDoUpdate({
          target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
          set: { value },
        });
    }
    out.rows.push(...answer.rows);
    out.rejected.push(...answer.rejected);
    if (answer.rows.length + answer.rejected.length < rowLimit) return out;
  }
}

/** Pragnatics' state of each day of a search type in a range: fresh or final. */
export async function dayStates(ctx: Ctx, type: GscType, from: string, to: string) {
  const rows = await ctx.db
    .select({ date: gscDayState.date, state: gscDayState.state })
    .from(gscDayState)
    .where(
      and(
        eq(gscDayState.connectorId, ctx.connectorId),
        eq(gscDayState.searchType, type),
        sql`${gscDayState.date} between ${from} and ${to}`,
      ),
    );
  return new Map(rows.map((r) => [r.date, r.state]));
}
