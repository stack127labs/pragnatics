// Google Search Console sync.
//
// The worker (every 5 minutes) asks `gscDue` whether a Search
// Console connector has work, then runs `syncGsc`:
//
// - Daily job: for every search type, the site totals of the recent days (one
//   call each); then each day Pragnatics does not have yet, or still has as
//   `fresh`, is read in full (about 10 calls per day and type: queries,
//   pages, query and page pairs, countries, devices, search appearance,
//   branded split). Then hourly totals for the last 10 days, and sitemaps.
// - First copy: 16 months, one day at a time, newest first, for each search
//   type that has data (one call per type over 16 months finds the empty
//   ones). The plan and the position in it are saved after every day, so a
//   stopped run continues where it was.
// - Weekly job: URL inspection of the top pages (default 100).
// - Each answer of a day being read (a breakdown, or one page of it) is saved
//   as it arrives (sync_window_work, scope gsc-day), so a run that stops in
//   the middle of a big day goes on with the answers it has: no answer is
//   asked twice, and a slow property cannot repeat the same day forever. The
//   day itself is still written whole, in one transaction, and its saved
//   answers go with it. Saved answers older than 12 hours are asked again.
// - Days are Pacific Time and stored as Google gives them. Days from
//   Google's `firstIncompleteDate` on are `fresh` and read again until final.
// - A quota answer (HTTP 429, or Google's quota reasons) pauses the connector
//   for 15 minutes, Google's advice. What is done is saved.

import {
  GSC_BREAKDOWNS,
  GSC_ROWS_PER_CALL,
  GSC_ROWS_PER_DAY,
  GSC_TYPES,
  type GscBreakdown,
  GscClient,
  type GscConfig,
  type GscDayRows,
  type GscInspection,
  type GscReject,
  type GscRow,
  type GscSitemap,
  type GscType,
  gscAllows,
  gscConfig,
  gscKey,
  HttpError,
  notGroupable,
  type ServiceAccountKey,
} from "@pragnatics/connectors";
import { buildPageKey, type PageKeySettings, PragnaticsError } from "@pragnatics/core";
import {
  assertDatabaseCurrent,
  type createDb,
  type Database,
  MAINTENANCE_LOCK,
  pageRulesOf,
  saveSearchRead,
  schema,
} from "@pragnatics/db";
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { same, setCursor, storableRaw, upsert } from "./bing.ts";
import { causeChain, withKeys } from "./credentials.ts";
import { dailyDueAt, dueBy, failedRetryAt } from "./due.ts";
import { describeError, isPermanentFailure, type SyncOptions, type SyncOutcome } from "./engine.ts";

const {
  connectors,
  syncState,
  syncRuns,
  syncRejects,
  syncWindowWork,
  gscDaily,
  gscHourly,
  gscQueries,
  gscPages,
  gscQueryPages,
  gscCountries,
  gscDevices,
  gscAppearance,
  gscBranded,
  gscDayState,
  gscSitemaps,
  gscUrlInspection,
} = schema;

type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
type SyncRunStats = schema.SyncRunStats;

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;

/** URL inspection runs once every this long. */
const WEEKLY_EVERY_MS = 7 * DAY_MS;
/** Google's advice after a quota answer: wait 15 minutes. */
const QUOTA_WAIT_MS = 15 * MINUTE;
/** The daily job looks at this many recent days for new and fresh days. */
const RECENT_DAYS = 30;
/** Google gives hourly data for about this many days (checked 2026-11-24). */
const HOURLY_DAYS = 10;
/** Google keeps 16 months: the first copy goes back that far. */
const HISTORY_MONTHS = 16;
/** Pages for URL inspection are ranked by impressions over this many days. */
const RANK_DAYS = 28;
const HISTORY_SCOPE = "gsc-history";
const WEEKLY_SCOPE = "gsc-weekly";
/** Answers of days being read, saved as they arrive (see the top of this file). */
const DAY_SCOPE = "gsc-day";
/** Saved answers are used for this long; older ones are asked again (fresh days change). */
const SAVED_MS = 12 * 60 * MINUTE;
const NOTHING_ELSE =
  "Search Console has no re-import or history copy command: the sync copies 16 months by itself and reads fresh days again until they are final";

export interface GscSyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the Search Console client. Tests point it at a local server. */
  createGscClient?: (key: ServiceAccountKey) => GscClient;
}

// ---------------------------------------------------------------------------
// Dates: Google's days are Pacific Time.
// ---------------------------------------------------------------------------

const PACIFIC = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today in Pacific Time (YYYY-MM-DD), Google's calendar. */
export const pacificDay = (now: Date) => PACIFIC.format(now);

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

const monthsBack = (day: string, months: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - months, d.getUTCDate()))
    .toISOString()
    .slice(0, 10);
};

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface GscDue {
  daily: boolean;
  /** The first copy of 16 months is not finished. */
  history: boolean;
  /** URL inspection of the top pages is due. */
  weekly: boolean;
  /** Google answered with a quota error: no calls before this time. */
  retryAt: Date | null;
}

async function cursors(db: Database, connectorId: string) {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  return (stream: schema.SyncStream) => rows.find((r) => r.stream === stream)?.cursor ?? null;
}

/** What a Search Console connector has to do now. */
export async function gscDue(db: Database, connectorId: string, now: Date): Promise<GscDue> {
  const cursor = await cursors(db, connectorId);
  const cooldown = cursor("properties");
  const retryAt = cooldown && cooldown > now ? cooldown : null;
  const none = { daily: false, history: false, weekly: false };
  if (retryAt) return { ...none, retryAt };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now)) return { ...none, retryAt: null };
  const since = (stream: schema.SyncStream) => {
    const at = cursor(stream);
    return at ? now.getTime() - at.getTime() : Number.POSITIVE_INFINITY;
  };
  return {
    daily: dueBy(dailyDueAt(cursor("gsc_daily")), now),
    history: cursor("gsc_history") === null,
    weekly: since("gsc_weekly") >= WEEKLY_EVERY_MS,
    retryAt: null,
  };
}

/** One line about a Search Console run, for the worker log and the CLI. */
export function gscSummary(stats: SyncRunStats): string {
  const g = stats.gsc ?? {};
  const parts = [
    g.daily ? "daily job done" : "daily job not done",
    `${g.days ?? 0} days read`,
    `${g.rows ?? 0} rows written`,
  ];
  if (g.historyFinished) parts.push("first copy of 16 months done");
  else if (g.historyLeft) parts.push(`first copy: ${g.historyLeft} days left`);
  if (g.weeklyFinished) parts.push(`URL inspection done (${g.inspected ?? 0} pages)`);
  else if (g.inspectLeft) parts.push(`URL inspection: ${g.inspectLeft} pages left`);
  parts.push(`${stats.requests ?? 0} requests`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  if (stats.propertiesRetryAt)
    parts.push(`Google asked to slow down: no calls until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

interface Ctx {
  db: Database;
  connectorId: string;
  config: GscConfig;
  pageKeys: PageKeySettings;
  client: GscClient;
  stats: SyncRunStats & { gsc: NonNullable<SyncRunStats["gsc"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
}

export async function syncGsc(
  conn: Conn,
  connectorId: string,
  options: GscSyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy) return { status: "skipped", reason: NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});

  // One run per connector, and none during a database upgrade (as for Bing).
  const lockConn = await conn.sql.reserve();
  let maintenanceHeld = false;
  let connectorHeld = false;
  try {
    const [maintenance] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0)) as locked`;
    if (!maintenance?.locked)
      return {
        status: "skipped",
        reason: "database maintenance is in progress; sync will retry after it finishes",
      };
    maintenanceHeld = true;
    await assertDatabaseCurrent(db);
    const [lock] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0)) as locked`;
    if (!lock?.locked)
      return { status: "skipped", reason: "another sync of this connector is running" };
    connectorHeld = true;

    // What is due is decided before a run that was stopped is marked failed,
    // so that mark does not count as a failure to wait after.
    const due = await gscDue(db, connectorId, now());
    await db
      .update(syncRuns)
      .set({
        status: "failed",
        finishedAt: now(),
        error: "Interrupted: the run stopped before finishing",
      })
      .where(and(eq(syncRuns.connectorId, connectorId), eq(syncRuns.status, "running")));
    const [run] = await db
      .insert(syncRuns)
      .values({ connectorId, trigger: options.trigger })
      .returning({ id: syncRuns.id });
    if (!run) throw new PragnaticsError("Could not create a sync run");
    const stats: Ctx["stats"] = {
      requests: 0,
      rejected: 0,
      more: false,
      gsc: { rows: 0, days: 0 },
    };
    const finish = async (status: "success" | "partial") => {
      await db
        .update(syncRuns)
        .set({ status, finishedAt: now(), stats })
        .where(eq(syncRuns.id, run.id));
      return { status, runId: run.id, stats };
    };
    if (due.retryAt) {
      stats.propertiesRetryAt = due.retryAt.toISOString();
      stats.more = true;
      return await finish("partial");
    }

    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(new PragnaticsError("Run time limit reached")),
      Math.max(0, options.deadline.getTime() - now().getTime()),
    );
    let client: GscClient | undefined;
    let earlierRequests = 0;
    const requestsSoFar = () => earlierRequests + (client?.requests ?? 0);
    try {
      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      const config = gscConfig(c.config);
      // A refused key is marked and the jobs start again with the next (credentials.ts).
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlierRequests = requestsSoFar();
        const key = gscKey(secret);
        client = (options.createGscClient ?? ((k) => new GscClient({ key: k })))(key);
        const ctx: Ctx = {
          db,
          connectorId,
          config,
          // Search Console pages get page keys with the connector's own page rules.
          pageKeys: pageRulesOf(c),
          client,
          stats,
          signal: abort.signal,
          timeLeft: () => now() < options.deadline && !abort.signal.aborted,
          now,
          log,
        };

        if (due.daily || options.force) {
          stats.gsc.daily = await dailyJob(ctx);
          if (!stats.gsc.daily) stats.more = true;
        }
        if (due.history) {
          stats.gsc.historyFinished = ctx.timeLeft() && (await historyJob(ctx));
          if (!stats.gsc.historyFinished) stats.more = true;
        }
        if (due.weekly) {
          stats.gsc.weeklyFinished = ctx.timeLeft() && (await weeklyJob(ctx));
          if (!stats.gsc.weeklyFinished) stats.more = true;
        }
      });
      stats.requests = requestsSoFar();
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      stats.requests = requestsSoFar();
      // Google asked to slow down: what is done is saved, so this is a pause, not a failure.
      if (await saveCooldown(db, connectorId, error, client, now(), stats)) {
        stats.more = true;
        return await finish("partial");
      }
      if (abort.signal.aborted && /time limit/i.test(String(abort.signal.reason))) {
        stats.more = true;
        return await finish("partial");
      }
      const message = describeError(error);
      await db
        .update(syncRuns)
        .set({ status: "failed", finishedAt: now(), stats, error: message.slice(0, 1000) })
        .where(eq(syncRuns.id, run.id));
      return {
        status: "failed",
        runId: run.id,
        stats,
        error: message,
        permanent: isPermanentFailure(error),
      };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (connectorHeld)
      await lockConn`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0))`.catch(
        () => {},
      );
    if (maintenanceHeld)
      await lockConn`select pg_advisory_unlock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0))`.catch(
        () => {},
      );
    lockConn.release();
  }
}

/**
 * Google said "too many calls" (429 or a quota reason): no calls for 15
 * minutes, or longer when Google asked. Returns whether this was such an answer.
 */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  client: GscClient | undefined,
  now: Date,
  stats: SyncRunStats,
) {
  const throttle = causeChain(error).find(
    (e): e is HttpError => e instanceof HttpError && (e.status === 429 || e.status === 503),
  );
  if (!throttle) return false;
  const wait = Math.max(QUOTA_WAIT_MS, client?.cooldownRemainingMs ?? 0, throttle.retryAfter ?? 0);
  const retryAt = new Date(Math.min(8.64e15, now.getTime() + wait));
  await setCursor(db, connectorId, "properties", retryAt, true);
  stats.propertiesRetryAt = retryAt.toISOString();
  return true;
}

// ---------------------------------------------------------------------------
// Writing one day
// ---------------------------------------------------------------------------

/** Pragnatics' page key for a Search Console URL, so its pages match Pragnatics' own pages. */
function pageKey(ctx: Ctx, page: string): string {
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
const clean = (text: string) => text.replaceAll("\u0000", "");

/** Sets rows Google sent that Pragnatics could not read aside (`pnpm cli rejects`). */
async function saveRejects(tx: Tx, ctx: Ctx, rejected: GscReject[]) {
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

const counted = (ctx: Ctx, rows: number) => {
  ctx.stats.gsc.rows = (ctx.stats.gsc.rows ?? 0) + rows;
};

async function insertAll(tx: Tx, table: PgTable, rows: Record<string, unknown>[]) {
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(table)
      .values(rows.slice(i, i + 1000) as never)
      .onConflictDoNothing();
  return rows.length;
}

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

const numbers = (r: Pick<GscRow, "clicks" | "impressions" | "position">) => ({
  clicks: r.clicks,
  impressions: r.impressions,
  position: r.position,
});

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
async function readDay(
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
async function dropOldAnswers(ctx: Ctx) {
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
async function dayStates(ctx: Ctx, type: GscType, from: string, to: string) {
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

// ---------------------------------------------------------------------------
// Daily job
// ---------------------------------------------------------------------------

/**
 * New days, days still fresh, the last 10 days of hourly data, and sitemaps.
 * Returns false when it ran out of time (the next run continues).
 */
async function dailyJob(ctx: Ctx): Promise<boolean> {
  const { client, signal, db } = ctx;
  const site = ctx.config.siteUrl;
  const today = pacificDay(ctx.now());
  const oldest = monthsBack(today, HISTORY_MONTHS);
  await dropOldAnswers(ctx);

  for (const type of GSC_TYPES) {
    if (!ctx.timeLeft()) return false;
    // From the day after the newest day Pragnatics has (so a long stop leaves no
    // gap), the oldest fresh day, or 30 days back, whichever is earliest.
    const [known] = await db.execute<{ newest: string | null; fresh: string | null }>(sql`
      select max(date)::text as newest,
        min(date) filter (where state = 'fresh')::text as fresh
      from gsc_day_state where connector_id = ${ctx.connectorId} and search_type = ${type}`);
    const starts = [addDays(today, -(RECENT_DAYS - 1))];
    if (known?.newest) starts.push(addDays(known.newest, 1));
    if (known?.fresh) starts.push(known.fresh);
    // Never before Google's 16 months.
    const from = [starts.sort()[0] as string, oldest].sort()[1] as string;
    const totals = await client.dateTotals(site, type, from, today, signal);
    await saveRejects(db, ctx, totals.rejected);
    // A search type without impressions and without stored days has nothing to copy.
    if (!known?.newest && !totals.rows.some((r) => r.impressions > 0)) continue;

    const states = await dayStates(ctx, type, from, today);
    const incomplete = totals.firstIncompleteDate;
    const days = totals.rows
      .filter((r) => states.get(r.keys[0] as string) !== "final")
      .sort((a, b) => (b.keys[0] as string).localeCompare(a.keys[0] as string));
    for (const row of days) {
      if (!ctx.timeLeft()) return false;
      const date = row.keys[0] as string;
      await readDay(ctx, type, date, row, incomplete !== null && date >= incomplete);
    }
    // Google leaves out days without data. A fresh day it no longer gives had
    // its numbers taken back: store it as an empty day, without its hours.
    const given = new Set(totals.rows.map((r) => r.keys[0] as string));
    for (const [date, state] of states) {
      if (state !== "fresh" || given.has(date)) continue;
      if (!ctx.timeLeft()) return false;
      await readDay(
        ctx,
        type,
        date,
        { clicks: 0, impressions: 0, position: 0 },
        incomplete !== null && date >= incomplete,
        (tx) =>
          tx
            .delete(gscHourly)
            .where(
              and(
                eq(gscHourly.connectorId, ctx.connectorId),
                eq(gscHourly.searchType, type),
                eq(gscHourly.date, date),
              ),
            )
            .then(() => undefined),
      );
    }
    if (!(await hourly(ctx, type, today, totals.rows))) return false;
  }

  if (!ctx.timeLeft()) return false;
  const sitemaps = await client.sitemaps(site, signal);
  await db.transaction(async (tx) => {
    await snapshotSitemaps(tx, ctx, sitemaps.rows);
    await saveRejects(tx, ctx, sitemaps.rejected);
  });
  // The run read everything due: its newest day per search type is saved
  // with the cursor (other connectors' combined answers count it as read; a
  // run cut short above saves neither).
  const newest = await db.execute<{ type: string; day: string }>(sql`
    select search_type as type, max(date)::text as day from gsc_day_state
    where connector_id = ${ctx.connectorId} group by search_type`);
  const at = ctx.now();
  await db.transaction(async (tx) => {
    await saveSearchRead(
      tx,
      ctx.connectorId,
      Object.fromEntries(newest.map((r) => [`gsc:${r.type}`, r.day])),
      at,
    );
    await setCursor(tx, ctx.connectorId, "gsc_daily", at);
  });
  ctx.log(`Search Console daily: ${ctx.stats.gsc.days ?? 0} days read`);
  return true;
}

/**
 * Hourly totals for the last 10 days, one day per call, every day with
 * impressions: Google changes hours until the day is final, and the daily job
 * runs once a day, so reading them all again is cheap (at most 10 calls per
 * search type). Each answer replaces the stored hours from its first hour on;
 * earlier hours Google no longer gives (the oldest day is cut) are kept.
 */
async function hourly(ctx: Ctx, type: GscType, today: string, days: GscRow[]) {
  const from = addDays(today, -(HOURLY_DAYS - 1));
  for (const day of days) {
    const date = day.keys[0] as string;
    if (date < from || day.impressions === 0) continue;
    if (!ctx.timeLeft()) return false;
    const answer = await ctx.client.hours(ctx.config.siteUrl, type, date, ctx.signal);
    const rows = answer.rows.map((r) => ({
      connectorId: ctx.connectorId,
      searchType: type,
      hour: new Date(r.keys[0] as string),
      date: (r.keys[0] as string).slice(0, 10),
      ...numbers(r),
    }));
    const first = rows.reduce<Date | null>((min, r) => (!min || r.hour < min ? r.hour : min), null);
    await ctx.db.transaction(async (tx) => {
      // No hours in the answer: keep what Pragnatics has.
      if (first)
        await tx
          .delete(gscHourly)
          .where(
            and(
              eq(gscHourly.connectorId, ctx.connectorId),
              eq(gscHourly.searchType, type),
              eq(gscHourly.date, date),
              gte(gscHourly.hour, first),
            ),
          );
      counted(ctx, await insertAll(tx, gscHourly, rows));
      await saveRejects(tx, ctx, answer.rejected);
    });
  }
  return true;
}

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

const workLane = (ctx: Ctx, scope: string) =>
  and(eq(syncWindowWork.connectorId, ctx.connectorId), eq(syncWindowWork.scope, scope));

async function loadWork<T>(ctx: Ctx, scope: string): Promise<T | undefined> {
  const [row] = await ctx.db
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(and(workLane(ctx, scope), eq(syncWindowWork.key, "plan")));
  return row ? (JSON.parse(row.value.encoded) as T) : undefined;
}

async function saveWork(tx: Tx, ctx: Ctx, scope: string, value: unknown) {
  const encoded = { encoded: JSON.stringify(value) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope, key: "plan", value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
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
async function historyJob(ctx: Ctx): Promise<boolean> {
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
async function weeklyJob(ctx: Ctx): Promise<boolean> {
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

// ---------------------------------------------------------------------------
// Snapshots: a new row only when something changed
// ---------------------------------------------------------------------------

/** The UTC day a snapshot was seen, like Bing's snapshots. */
const seenDay = (ctx: Ctx) => ctx.now().toISOString().slice(0, 10);

const SITEMAP_FIELDS = [
  "type",
  "isIndex",
  "isPending",
  "lastSubmitted",
  "lastDownloaded",
  "warnings",
  "errors",
  "contents",
  "gone",
];

async function snapshotSitemaps(tx: Tx, ctx: Ctx, rows: GscSitemap[]) {
  const latest = await tx
    .selectDistinctOn([gscSitemaps.path])
    .from(gscSitemaps)
    .where(eq(gscSitemaps.connectorId, ctx.connectorId))
    .orderBy(gscSitemaps.path, desc(gscSitemaps.day));
  const before = new Map(latest.map((r) => [r.path, r]));
  const seen = new Set(rows.map((r) => r.path));
  const day = seenDay(ctx);
  const base = { connectorId: ctx.connectorId, day };
  const changed = [
    ...rows
      .map((r) => ({ ...base, ...r, gone: false }))
      .filter((r) => {
        const old = before.get(r.path);
        return !old || !same(old, r, SITEMAP_FIELDS);
      }),
    ...latest
      .filter((r) => !r.gone && !seen.has(r.path))
      .map((r) => ({ ...base, path: r.path, gone: true })),
  ];
  counted(
    ctx,
    await upsert(
      tx,
      gscSitemaps,
      [gscSitemaps.connectorId, gscSitemaps.path, gscSitemaps.day],
      changed,
    ),
  );
}

const INSPECTION_FIELDS = [
  "verdict",
  "coverageState",
  "indexingState",
  "robotsTxtState",
  "pageFetchState",
  "lastCrawlAt",
  "googleCanonical",
  "userCanonical",
  "crawledAs",
  "referringUrls",
  "sitemaps",
];

async function snapshotInspection(tx: Tx, ctx: Ctx, result: GscInspection) {
  const [old] = await tx
    .select()
    .from(gscUrlInspection)
    .where(
      and(
        eq(gscUrlInspection.connectorId, ctx.connectorId),
        eq(gscUrlInspection.page, result.page),
      ),
    )
    .orderBy(desc(gscUrlInspection.day))
    .limit(1);
  if (old && same(old, result, INSPECTION_FIELDS)) return;
  counted(
    ctx,
    await upsert(
      tx,
      gscUrlInspection,
      [gscUrlInspection.connectorId, gscUrlInspection.page, gscUrlInspection.day],
      [
        {
          connectorId: ctx.connectorId,
          day: seenDay(ctx),
          pageKey: pageKey(ctx, result.page),
          ...result,
        },
      ],
    ),
  );
}
