// One-button history copy: a short test run, an estimate, then sync turns
// until the whole history is copied, checked and has its event properties.
// The regular worker would get there too; this runs turns back to back and
// shows progress and the time left. The CLI runs it in the foreground; a copy
// asked for from the API is a row in history_copies that the worker runs with
// the same function, in its share of each run, until it is finished.

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { serviceName } from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import { type createDb, schema } from "@pragnatics/db";
import { and, desc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { openCheckDays, type SyncOptions, type SyncOutcome, syncConnector } from "./engine.ts";

const { historyCopies, syncChecks, syncRuns, syncState } = schema;
type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
/** Reads only need the query builder. */
type Reader = Pick<Conn, "db">;
type SyncRunStats = schema.SyncRunStats;
type PhaseName = keyof NonNullable<SyncRunStats["phaseMs"]>;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const HISTORY_COPY_TRIGGER = "history-copy";

/** Rates come from the latest turns, so the estimate follows the service's current speed. */
const RATE_TURNS = 3;
/** A speed is trusted only after this much work, so a tiny sample gives no estimate. */
const MIN_SAMPLE_MS = 5000;
const MIN_SAMPLE_ITEMS = 20;
/** Turns in a row that move nothing forward before the copy stops. */
const MAX_IDLE_TURNS = 3;
/** Temporary failures in a row before the copy stops. */
const MAX_FAILED_TURNS = 3;
/** Longest wait for a service cooldown (Umami, GA4) before the copy stops and says when to retry. */
const MAX_COOLDOWN_WAIT_MS = 15 * MINUTE;
/** With a deadline, no turn starts with less time than this left. */
const MIN_TURN_MS = 30_000;

export interface CopyTurn {
  stats: SyncRunStats;
  /** Wall time of the run, including work outside the timed phases. */
  ms: number;
}

/**
 * Seconds from now until each stage is ready. Stages finish in this order
 * because each sync turn does them in this order, so each time counts the
 * work of the stages before it. Null: that stage's speed is not measured yet.
 */
export interface HistoryEstimate {
  /** Pageviews, visits, visitors and events (names, counts, times). */
  mainData: number | null;
  /** Every complete day compared with the service the connector reads. */
  checks: number | null;
  /** Event properties: everything. */
  properties: number | null;
  /** Per stage: some work up to it has not been measured yet, so its time is a lower bound. */
  atLeast: { mainData: boolean; checks: boolean; properties: boolean };
  pageviewsLeft: number | null;
  propertyEventsLeft: number;
  checkDaysLeft: number;
}

export type HistoryCopyResult =
  | { status: "done"; turns: number; ms: number; unresolvedDays: number }
  | {
      status: "main-ready";
      turns: number;
      ms: number;
      estimate: HistoryEstimate | null;
      unresolvedDays: number;
    }
  | { status: "estimated"; estimate: HistoryEstimate }
  | { status: "stopped"; reason: string; turns: number; ms: number }
  /** The deadline came first: progress is saved, and the next call goes on. */
  | { status: "continues"; turns: number; ms: number };

export interface HistoryCopyOptions {
  secretKey: string;
  /** Length of the first, short turn that measures speed. Default 2 minutes. */
  testMinutes?: number;
  /** Length of each later turn. Default 10 minutes. */
  turnMinutes?: number;
  /** Stop after the test run and its estimate. */
  estimateOnly?: boolean;
  /**
   * Keep going until event properties are done too. By default the copy
   * returns once the main data is copied and checked, and the regular worker
   * fills in event properties in the background.
   */
  all?: boolean;
  /**
   * Stop starting turns (and waits) past this time, and answer "continues".
   * The worker gives a background copy its share of each run this way.
   */
  deadline?: Date;
  /** Checked before each turn: true stops the copy (a person asked to stop it). */
  shouldStop?: () => Promise<boolean>;
  /** Awaited after every turn that stored data, before the next one (the CLI refreshes the counting copy here). */
  afterTurn?: () => Promise<void>;
  /** Called after every turn with that turn's result and the updated estimate. */
  onTurn?: (turn: number, outcome: SyncOutcome, estimate: HistoryEstimate | null) => void;
  log?: (message: string) => void;
  now?: () => Date;
  wait?: (ms: number) => Promise<void>;
  sync?: (conn: Conn, connectorId: string, options: SyncOptions) => Promise<SyncOutcome>;
}

const sum = (turns: CopyTurn[], pick: (t: CopyTurn) => number | undefined) =>
  turns.reduce((total, t) => total + (pick(t) ?? 0), 0);

/** Events with properties that each turn's import added to the queue. */
const addedPropertyEvents = (s: SyncRunStats) =>
  s.pendingPropertiesAtStart === undefined || s.pendingProperties === undefined
    ? undefined
    : Math.max(
        0,
        s.pendingProperties - s.pendingPropertiesAtStart + (s.propertyEventsProcessed ?? 0),
      );

/**
 * Time until each stage is ready: the work left for it and every earlier
 * stage, divided by each part's measured speed, then divided by the share of
 * wall time those parts got (turns also spend time on later stages, setup and,
 * for the worker, waiting between runs). Uses the latest turns, so a service
 * that slows down or speeds up changes the estimate on the next turn.
 */
export function estimateHistory(
  turns: CopyTurn[],
  left: {
    checkDaysLeft: number;
    /**
     * Event properties are copied only for events from this time on (the
     * connector's propertiesDays). Left out or null: all history.
     */
    propertiesSince?: Date | null;
    now?: Date;
  },
): HistoryEstimate | null {
  const last = turns.at(-1)?.stats;
  if (!last) return null;
  const recent = turns.slice(-RATE_TURNS);
  const wall = sum(recent, (t) => t.ms);
  const phase = (t: CopyTurn, names: PhaseName[]) =>
    names.reduce((total, name) => total + (t.stats.phaseMs?.[name] ?? 0), 0);

  // Future property work: events still to be imported, at the rate seen so far.
  // A service behind the cursor with no pageviews left still has work (for
  // example a site that tracks only custom events), so it is unknown, not ready.
  const pageviewsLeft = last.dataCaughtUp
    ? 0
    : last.sourcePageviewsLeft
      ? last.sourcePageviewsLeft
      : null;
  // With a properties window, only the pageviews still to copy inside it
  // bring property work: the share of the time left to copy that is inside
  // the window (traffic assumed even over time). The rate counts only turns
  // that copied inside the window, so the estimate reaches zero once the
  // window's events have their properties, and history outside it adds none.
  const since = left.propertiesSince?.getTime() ?? null;
  const nowMs = (left.now ?? new Date()).getTime();
  const cursorAt = (s: SyncRunStats) => (s.dataCursor ? Date.parse(s.dataCursor) : null);
  const cursor = cursorAt(last);
  const windowShare =
    since === null || cursor === null || cursor >= since
      ? 1
      : nowMs > cursor
        ? Math.max(0, Math.min(1, (nowMs - since) / (nowMs - cursor)))
        : 0;
  const inWindow = (t: CopyTurn) =>
    since === null || (cursorAt(t.stats) ?? Number.POSITIVE_INFINITY) > since;
  const windowTurns = turns.filter(inWindow);
  const windowImported = sum(windowTurns, (t) => t.stats.importedPageviews);
  const windowAdded = sum(windowTurns, (t) => addedPropertyEvents(t.stats));
  const futureEvents =
    pageviewsLeft && windowImported > 0
      ? (pageviewsLeft * windowShare * windowAdded) / windowImported
      : 0;
  // Pageviews inside the window are still to copy, but no turn has copied
  // inside it yet: their property work is not known.
  const unknownFuture = !!pageviewsLeft && windowShare > 0 && windowImported === 0;
  const propertyEventsLeft = Math.round((last.pendingProperties ?? 0) + futureEvents);

  const parts: { work: number | null; done: number; names: PhaseName[]; minDone: number }[] = [
    {
      work: pageviewsLeft,
      done: sum(recent, (t) => t.stats.importedPageviews),
      names: ["data"],
      minDone: MIN_SAMPLE_ITEMS,
    },
    {
      work: left.checkDaysLeft,
      done: sum(recent, (t) => (t.stats.checkedDays ?? 0) + (t.stats.repairedDays ?? 0)),
      names: ["checks", "repairs"],
      // Days differ a lot (repairs, busy days), so one day is not enough.
      minDone: 3,
    },
    {
      work: propertyEventsLeft,
      done: sum(recent, (t) => t.stats.propertyEventsProcessed),
      names: ["properties"],
      minDone: MIN_SAMPLE_ITEMS,
    },
  ];

  let atLeast = false;
  const lowerBound: boolean[] = [];
  let workMs = 0;
  let shareMs = 0;
  const ready = parts.map(({ work, done, names, minDone }, index) => {
    const ms = sum(recent, (t) => phase(t, names));
    shareMs += ms;
    if (index === 2 && unknownFuture) atLeast = true;
    if (work === null || (work > 0 && (done < minDone || ms < MIN_SAMPLE_MS))) atLeast = true;
    else if (work > 0) workMs += (work * ms) / done;
    lowerBound.push(atLeast);
    if (workMs === 0) return atLeast ? null : 0;
    return shareMs > 0 ? (workMs * (wall / shareMs)) / 1000 : null;
  });
  return {
    mainData: ready[0] ?? null,
    checks: ready[1] ?? null,
    properties: ready[2] ?? null,
    atLeast: {
      mainData: lowerBound[0] ?? true,
      checks: lowerBound[1] ?? true,
      properties: lowerBound[2] ?? true,
    },
    pageviewsLeft,
    propertyEventsLeft,
    checkDaysLeft: left.checkDaysLeft,
  };
}

/** Complete UTC days not yet checked, plus days with check, repair or campaign recovery work open. */
export async function checkDaysLeft(
  conn: Reader,
  connectorId: string,
  now: Date,
  overlapMs = 2 * 60 * MINUTE,
) {
  const rows = await conn.db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  const checks = rows.find((r) => r.stream === "checks")?.cursor;
  if (!checks) return 0;
  const lastComplete = Math.floor((now.getTime() - overlapMs) / DAY) * DAY;
  const unchecked = Math.max(0, Math.round((lastComplete - checks.getTime()) / DAY));
  return unchecked + (await openCheckDays(conn.db, connectorId));
}

/**
 * What is left besides the runs' own numbers: days to check, and from when
 * event properties are copied (the connector's propertiesDays, as the sync
 * reads it).
 */
export async function workLeft(conn: Reader, connectorId: string, now: Date) {
  const [row] = await conn.db
    .select({ config: schema.connectors.config })
    .from(schema.connectors)
    .where(eq(schema.connectors.id, connectorId));
  const days = row?.config.propertiesDays;
  const propertiesSince =
    typeof days === "number" && Number.isSafeInteger(days) && days > 0
      ? new Date(Math.floor((now.getTime() - days * DAY) / (60 * MINUTE)) * 60 * MINUTE)
      : null;
  return { checkDaysLeft: await checkDaysLeft(conn, connectorId, now), propertiesSince, now };
}

/**
 * The latest finished regular runs (history copy turns and worker runs) as
 * turns, oldest first. Each turn's time includes the wait since the run
 * before it, so the estimate for background work counts worker pauses.
 */
export async function recentTurns(conn: Reader, connectorId: string): Promise<CopyTurn[]> {
  const rows = await conn.db
    .select()
    .from(syncRuns)
    .where(
      and(
        eq(syncRuns.connectorId, connectorId),
        ne(syncRuns.trigger, "reimport"),
        isNotNull(syncRuns.finishedAt),
      ),
    )
    .orderBy(desc(syncRuns.startedAt))
    .limit(RATE_TURNS + 1);
  rows.reverse();
  return rows.slice(-RATE_TURNS).map((run) => {
    // Count up to 5 minutes of waiting (the worker's interval), not a long pause
    // such as a sleeping computer, which says nothing about the time left.
    const before = rows[rows.indexOf(run) - 1]?.finishedAt?.getTime() ?? run.startedAt.getTime();
    const from = Math.max(
      Math.min(before, run.startedAt.getTime()),
      run.startedAt.getTime() - 5 * MINUTE,
    );
    return { stats: run.stats, ms: (run.finishedAt?.getTime() ?? 0) - from };
  });
}

/** Saves an estimate on its run, so stats answers can say how long copying has left. */
export async function storeEstimate(conn: Reader, runId: number, estimate: HistoryEstimate | null) {
  if (!estimate) return;
  const { mainData, checks, properties } = estimate;
  await conn.db.execute(sql`
    update sync_runs set stats = stats || ${JSON.stringify({ estimate: { mainData, checks, properties } })}::jsonb
    where id = ${runId}`);
}

/** Works out the time left after a worker run and saves it on that run. */
export async function saveEstimate(conn: Reader, connectorId: string, runId: number, now: Date) {
  const estimate = estimateHistory(
    await recentTurns(conn, connectorId),
    await workLeft(conn, connectorId, now),
  );
  await storeEstimate(conn, runId, estimate);
}

/**
 * Days that finished checking without an exact match: set aside as incomplete
 * (for example at a comparison limit) or still different after repairs. The
 * copy reports them instead of calling the history fully checked.
 */
export async function unresolvedDays(conn: Reader, connectorId: string) {
  return conn.db.$count(
    syncChecks,
    and(
      eq(syncChecks.connectorId, connectorId),
      inArray(syncChecks.status, ["incomplete", "mismatch"]),
    ),
  );
}

// Any request to the service counts: a large window saves its responses before it
// finishes. The engine's own limits stop work that repeats without progress.
const moved = (s: SyncRunStats) =>
  (s.requests ?? 0) > 0 ||
  (s.importedPageviews ?? 0) > 0 ||
  (s.pageviews ?? 0) > 0 ||
  (s.events ?? 0) > 0 ||
  (s.propertyEventsProcessed ?? 0) > 0 ||
  (s.checkedDays ?? 0) > 0 ||
  (s.repairedDays ?? 0) > 0;

/**
 * Copies a connector's whole history: a short test run first, then turns back
 * to back until a turn finishes with nothing left to do. Stops with a reason
 * on a permanent failure, repeated temporary failures, a long service cooldown,
 * or turns that move nothing forward.
 */
export async function copyHistory(
  conn: Conn,
  connectorId: string,
  options: HistoryCopyOptions,
): Promise<HistoryCopyResult> {
  const now = options.now ?? (() => new Date());
  const wait = options.wait ?? ((ms: number) => sleep(ms));
  const sync = options.sync ?? syncConnector;
  const testMinutes = options.testMinutes ?? 2;
  const turnMinutes = options.turnMinutes ?? 10;
  const started = now().getTime();
  const turns: CopyTurn[] = [];
  let idle = 0;
  let failed = 0;
  let skipped = 0;
  let service: string | undefined;
  const serviceOf = async () => {
    if (service === undefined) {
      const [row] = await conn.db
        .select({ type: schema.connectors.type })
        .from(schema.connectors)
        .where(eq(schema.connectors.id, connectorId));
      service = serviceName(row?.type ?? "");
    }
    return service;
  };
  const elapsed = () => now().getTime() - started;
  const stop = (reason: string): HistoryCopyResult => ({
    status: "stopped",
    reason,
    turns: turns.length,
    ms: elapsed(),
  });
  const continues = (): HistoryCopyResult => ({
    status: "continues",
    turns: turns.length,
    ms: elapsed(),
  });
  const end = options.deadline?.getTime() ?? Number.POSITIVE_INFINITY;
  /** Waits, unless the wait would pass the deadline: then false. */
  const pause = async (ms: number) => {
    if (now().getTime() + ms > end - MIN_TURN_MS) return false;
    await wait(ms);
    return true;
  };

  for (;;) {
    if (await options.shouldStop?.()) return stop("Stopped on request. Progress is saved.");
    if (end - now().getTime() < MIN_TURN_MS) return continues();
    const minutes = turns.length === 0 ? testMinutes : turnMinutes;
    const runStart = now().getTime();
    const outcome = await sync(conn, connectorId, {
      trigger: HISTORY_COPY_TRIGGER,
      historyCopy: true,
      deadline: new Date(Math.min(runStart + minutes * MINUTE, end)),
      secretKey: options.secretKey,
      log: options.log,
    });

    if (outcome.status === "skipped") {
      // Another sync of this connector, or a database upgrade. Both end on their own.
      if (++skipped > 40)
        return stop(`Waited 10 minutes and the copy could not start: ${outcome.reason}`);
      options.log?.(`Waiting: ${outcome.reason}`);
      if (!(await pause(15_000))) return continues();
      continue;
    }
    skipped = 0;
    const turn: CopyTurn = { stats: outcome.stats, ms: now().getTime() - runStart };
    turns.push(turn);
    const estimate = estimateHistory(turns, await workLeft(conn, connectorId, now()));
    await storeEstimate(conn, outcome.runId, estimate);
    options.onTurn?.(turns.length, outcome, estimate);
    if (outcome.status !== "failed") await options.afterTurn?.();

    if (outcome.status === "failed") {
      if (outcome.permanent) return stop(outcome.error);
      if (++failed >= MAX_FAILED_TURNS)
        return stop(
          `${MAX_FAILED_TURNS} turns in a row failed. Last error: ${outcome.error}. Progress is saved; run the copy again later.`,
        );
      if (!(await pause(30_000))) return continues();
      continue;
    }
    failed = 0;
    if (outcome.status === "success")
      return {
        status: "done",
        turns: turns.length,
        ms: elapsed(),
        unresolvedDays: await unresolvedDays(conn, connectorId),
      };
    if (!options.all && outcome.stats.dataCaughtUp && estimate?.checkDaysLeft === 0)
      return {
        status: "main-ready",
        turns: turns.length,
        ms: elapsed(),
        estimate,
        unresolvedDays: await unresolvedDays(conn, connectorId),
      };
    if (options.estimateOnly && turns.length === 1 && estimate)
      return { status: "estimated", estimate };

    const retryAt = outcome.stats.propertiesRetryAt;
    if (moved(outcome.stats)) idle = 0;
    else if (!retryAt && ++idle >= MAX_IDLE_TURNS)
      return stop(
        `${MAX_IDLE_TURNS} turns in a row moved nothing forward. Progress is saved. See pnpm cli status and pnpm cli checks for the reason.`,
      );

    if (retryAt) {
      const ms = new Date(retryAt).getTime() - now().getTime();
      if (ms > MAX_COOLDOWN_WAIT_MS)
        return stop(
          `${await serviceOf()} asked Pragnatics to wait until ${retryAt}. Progress is saved; run the copy again after that.`,
        );
      if (ms > 0) {
        options.log?.(`${await serviceOf()} asked to slow down; waiting until ${retryAt}`);
        if (!(await pause(ms))) return continues();
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Background copies (the API asks, the worker runs them)
// ---------------------------------------------------------------------------

type HistoryCopyRow = typeof historyCopies.$inferSelect;
type Db = Conn["db"];

/** Only Umami has a history copy; the others copy their history with the regular sync. */
const NO_COPY: Record<string, string> = {
  ga4: "GA4 copies from the property's first day by itself with the regular sync, so it has no history copy to start.",
  gsc: "Search Console copies its last 16 months by itself with the regular sync, so it has no history copy to start.",
  bing: "Bing gives its whole history in every sync, so it has no history copy to start.",
  github:
    "GitHub copies its lists by itself with the regular sync, so it has no history copy to start.",
};

/** The connector type has no history copy, or the connector can't sync now: answered with 400. */
export class HistoryCopyUnavailable extends PragnaticsError {}

/** A history copy is queued or running for this connector, so another can't start. */
export class HistoryCopyBusy extends PragnaticsError {
  readonly code = "history_copy_running";
}

const DONE_STATES: HistoryCopyRow["status"][] = ["estimated", "main-ready", "done", "stopped"];

/**
 * Asks the worker to copy a connector's history in the background: `estimate`
 * runs only the test turn, `copy` until the main data is copied and checked
 * (event properties go on with the regular sync), `all` until everything is
 * done. A finished request is replaced; a queued or running one is refused.
 */
export async function requestHistoryCopy(
  db: Db,
  connector: { id: string; type: string; name: string; status: string },
  mode: schema.HistoryCopyMode,
  requestedBy: string | null,
): Promise<HistoryCopyRow> {
  const why = NO_COPY[connector.type];
  if (why || connector.type !== "umami") throw new HistoryCopyUnavailable(why ?? "No history copy");
  if (connector.status !== "active")
    throw new HistoryCopyUnavailable(
      `${connector.name} is paused (no key, or no project uses it), so nothing can be copied. Save a key first.`,
    );
  // A new request ID each time: a worker still running the old request
  // changes nothing of this one (runHistoryCopy).
  const fresh = {
    requestId: randomUUID(),
    mode,
    status: "queued" as const,
    requestedBy,
    requestedAt: new Date(),
  };
  const [row] = await db
    .insert(historyCopies)
    .values({ connectorId: connector.id, ...fresh })
    .onConflictDoUpdate({
      target: historyCopies.connectorId,
      set: {
        ...fresh,
        startedAt: null,
        finishedAt: null,
        stopRequestedAt: null,
        turns: 0,
        message: null,
      },
      setWhere: inArray(historyCopies.status, DONE_STATES),
    })
    .returning();
  if (!row)
    throw new HistoryCopyBusy(
      `A history copy of ${connector.name} is already queued or running. Stop it first, or wait until it is finished.`,
    );
  return row;
}

/**
 * Stops a background copy. A queued one stops at once; a running one stops
 * before its next turn (a turn already going finishes first, at most 10
 * minutes). Answers the row, or null when nothing was queued or running.
 */
export async function stopHistoryCopy(db: Db, connectorId: string, now = new Date()) {
  // The worker runs only active connectors: a paused one's copy stops at once too.
  const [connector] = await db
    .select({ status: schema.connectors.status })
    .from(schema.connectors)
    .where(eq(schema.connectors.id, connectorId));
  const atOnce: HistoryCopyRow["status"][] =
    connector?.status === "active" ? ["queued"] : ["queued", "running"];
  const [stopped] = await db
    .update(historyCopies)
    .set({
      status: "stopped",
      stopRequestedAt: now,
      finishedAt: now,
      message: "Stopped on request. Progress is saved.",
    })
    .where(and(eq(historyCopies.connectorId, connectorId), inArray(historyCopies.status, atOnce)))
    .returning();
  if (stopped) return stopped;
  const [running] = await db
    .update(historyCopies)
    .set({
      stopRequestedAt: sql`coalesce(${historyCopies.stopRequestedAt}, ${now.toISOString()}::timestamptz)`,
    })
    .where(and(eq(historyCopies.connectorId, connectorId), eq(historyCopies.status, "running")))
    .returning();
  return running ?? null;
}

/** The connector's queued or running background copy, if any. */
export async function activeHistoryCopy(db: Db, connectorId: string) {
  const [row] = await db
    .select()
    .from(historyCopies)
    .where(
      and(
        eq(historyCopies.connectorId, connectorId),
        inArray(historyCopies.status, ["queued", "running"]),
      ),
    );
  return row;
}

const plainDuration = (ms: number) => {
  const m = Math.round(ms / MINUTE);
  return m < 60 ? `${Math.max(1, m)} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

/** What a finished copy says, in Pragnatics' words. */
function finishedMessage(result: HistoryCopyResult): string {
  const unresolved = (days: number) =>
    days > 0
      ? ` ${days} days could not be fully checked or still differ from Umami (pnpm cli checks shows why).`
      : "";
  switch (result.status) {
    case "done":
      return `The whole history is copied and checked, after ${result.turns} turns this run and ${plainDuration(result.ms)}.${unresolved(result.unresolvedDays)}`;
    case "main-ready":
      return `Main data is copied and checked. Event properties go on in the background with the regular sync.${unresolved(result.unresolvedDays)}`;
    case "estimated":
      return "The test run is done and the estimate is ready.";
    case "stopped":
      return result.reason;
    case "continues":
      return "";
  }
}

/**
 * Runs the connector's background copy for the worker, until `deadline`:
 * the same copyHistory as the CLI, with a 2-minute test turn the first time.
 * The row says how far it got; a copy that isn't finished goes on in the
 * next worker run. Answers the last turn's outcome (null when no turn ran).
 *
 * `copy` may be out of date (the worker reads it before its turn comes):
 * the request is read again under a lock, so two workers never run one
 * connector's copy at once, and every change names the request it is for.
 * A request stopped or replaced meanwhile is never changed.
 */
export async function runHistoryCopy(
  conn: Conn,
  copy: Pick<HistoryCopyRow, "connectorId">,
  options: Pick<HistoryCopyOptions, "secretKey" | "log" | "now" | "wait" | "sync"> & {
    deadline: Date;
  },
): Promise<SyncOutcome | null> {
  const lockConn = await conn.sql.reserve();
  const lockKey = `pragnatics-history-copy:${copy.connectorId}`;
  try {
    const [lock] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) as locked`;
    if (!lock?.locked) return null; // Another worker runs it.
    try {
      const current = await activeHistoryCopy(conn.db, copy.connectorId);
      return current ? await runRequest(conn, current, options) : null;
    } finally {
      await lockConn`select pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.catch(() => {});
    }
  } finally {
    lockConn.release();
  }
}

/** One request's share of turns. Every change is for this request only. */
async function runRequest(
  conn: Conn,
  copy: HistoryCopyRow,
  options: Parameters<typeof runHistoryCopy>[2],
): Promise<SyncOutcome | null> {
  const now = options.now ?? (() => new Date());
  const thisRequest = and(
    eq(historyCopies.connectorId, copy.connectorId),
    eq(historyCopies.requestId, copy.requestId),
  );
  // Only while it is still queued or running: a stop that already ended it stays.
  const stillOn = and(thisRequest, inArray(historyCopies.status, ["queued", "running"]));
  if (copy.stopRequestedAt) {
    await conn.db
      .update(historyCopies)
      .set({
        status: "stopped",
        finishedAt: now(),
        message: "Stopped on request. Progress is saved.",
      })
      .where(stillOn);
    return null;
  }
  const [started] = await conn.db
    .update(historyCopies)
    .set({ status: "running", startedAt: copy.startedAt ?? now() })
    .where(stillOn)
    .returning({ id: historyCopies.requestId });
  if (!started) return null;
  let last: SyncOutcome | null = null;
  let turns = 0;
  const result = await copyHistory(conn, copy.connectorId, {
    ...options,
    testMinutes: copy.startedAt ? 10 : 2,
    estimateOnly: copy.mode === "estimate",
    all: copy.mode === "all",
    async shouldStop() {
      const [row] = await conn.db
        .select({ stop: historyCopies.stopRequestedAt, status: historyCopies.status })
        .from(historyCopies)
        .where(thisRequest);
      return !row || row.stop !== null || row.status !== "running";
    },
    onTurn(_, outcome) {
      last = outcome;
      turns++;
    },
  });
  const turnsSoFar = sql`${historyCopies.turns} + ${turns}`;
  await conn.db
    .update(historyCopies)
    .set(
      result.status === "continues"
        ? { turns: turnsSoFar }
        : {
            status: result.status,
            finishedAt: now(),
            turns: turnsSoFar,
            message: finishedMessage(result),
          },
    )
    .where(and(thisRequest, eq(historyCopies.status, "running")));
  return last;
}

/** A background copy as the API answers it. */
export interface HistoryCopyState {
  mode: schema.HistoryCopyMode;
  status: schema.HistoryCopyStatus;
  requestedAt: string;
  /** Who asked (null once that account is deleted). */
  requestedBy: { id: string; email: string } | null;
  startedAt: string | null;
  finishedAt: string | null;
  stopRequestedAt: string | null;
  turns: number;
  message: string | null;
}

/** How far a connector's history is copied, from its latest runs. */
export interface HistoryProgress {
  /** Everything is copied, checked and has its event properties. */
  complete: boolean;
  /** Pageviews, visits, visitors and events are copied up to this time (the data cursor). */
  copiedUpTo: string | null;
  /** Seconds from `measuredAt` until each stage is ready: 0 ready, null not measured yet. */
  secondsLeft: { mainData: number | null; checks: number | null; properties: number | null };
  /** Per stage: true when its time is a lower bound (some work is not measured yet). */
  atLeast: HistoryEstimate["atLeast"];
  /** Work left: Umami pageviews after the cursor (null: unknown), days to check, events waiting for properties. */
  left: { pageviews: number | null; checkDays: number; propertyEvents: number };
  /** Days checked without an exact match (set aside, or still different after repairs). */
  unresolvedDays: number;
  /** When the latest run these numbers come from finished. */
  measuredAt: string | null;
}

export interface HistoryCopyStatusAnswer {
  /** False for connector types whose regular sync copies their history (note says how). */
  available: boolean;
  note: string | null;
  copy: HistoryCopyState | null;
  /** Null until a sync has run. */
  progress: HistoryProgress | null;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** A connector's background copy and how far its history is copied, for the API and the CLI. */
export async function historyCopyStatus(
  conn: Reader,
  connector: { id: string; type: string },
  now = new Date(),
): Promise<HistoryCopyStatusAnswer> {
  const note = NO_COPY[connector.type] ?? null;
  if (connector.type !== "umami")
    return {
      available: false,
      note: note ?? "No history copy for this connector",
      copy: null,
      progress: null,
    };
  const [found] = await conn.db
    .select({ row: historyCopies, email: schema.users.email })
    .from(historyCopies)
    .leftJoin(schema.users, eq(schema.users.id, historyCopies.requestedBy))
    .where(eq(historyCopies.connectorId, connector.id));
  const row = found?.row;
  const copy: HistoryCopyState | null = row
    ? {
        mode: row.mode,
        status: row.status,
        requestedAt: row.requestedAt.toISOString(),
        requestedBy:
          row.requestedBy && found?.email ? { id: row.requestedBy, email: found.email } : null,
        startedAt: iso(row.startedAt),
        finishedAt: iso(row.finishedAt),
        stopRequestedAt: iso(row.stopRequestedAt),
        turns: row.turns,
        message: row.message,
      }
    : null;
  const turns = await recentTurns(conn, connector.id);
  if (!turns.length) return { available: true, note: null, copy, progress: null };
  const estimate = estimateHistory(turns, await workLeft(conn, connector.id, now));
  const [last] = await conn.db
    .select({ stats: syncRuns.stats, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(
      and(
        eq(syncRuns.connectorId, connector.id),
        ne(syncRuns.trigger, "reimport"),
        isNotNull(syncRuns.finishedAt),
      ),
    )
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  return {
    available: true,
    note: null,
    copy,
    progress: {
      complete: estimate?.properties === 0,
      copiedUpTo: last?.stats.dataCursor ?? null,
      secondsLeft: {
        mainData: estimate?.mainData ?? null,
        checks: estimate?.checks ?? null,
        properties: estimate?.properties ?? null,
      },
      atLeast: estimate?.atLeast ?? { mainData: true, checks: true, properties: true },
      left: {
        pageviews: estimate?.pageviewsLeft ?? null,
        checkDays: estimate?.checkDaysLeft ?? 0,
        propertyEvents: estimate?.propertyEventsLeft ?? 0,
      },
      unresolvedDays: await unresolvedDays(conn, connector.id),
      measuredAt: iso(last?.finishedAt ?? null),
    },
  };
}
