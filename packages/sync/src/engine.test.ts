import { randomBytes } from "node:crypto";
import {
  type AnalyticsConnector,
  type ConnectorContext,
  HttpError,
  type MetricScope,
  ServiceFormatError,
  scopeContains,
  WindowTooLargeError,
} from "@pragnatics/connectors";
import {
  CHECK_BREAKDOWNS,
  type EventPropertyRecord,
  encryptSecret,
  ingestBatch,
  PragnaticsError,
  type RawBatch,
  type RejectedRecord,
  type Totals,
} from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  type Database,
  linkConnector,
  resetDatabase,
  saveCredential,
  schema,
  withDatabaseMaintenance,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { compareTotals, isPermanentFailure, type SyncOutcome, syncConnector } from "./engine.ts";
import {
  copyHistory,
  estimateHistory,
  HistoryCopyBusy,
  HistoryCopyUnavailable,
  historyCopyStatus,
  requestHistoryCopy,
  runHistoryCopy,
  stopHistoryCopy,
} from "./history-copy.ts";
import { isDue, runDueConnectors } from "./schedule.ts";

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const HOUR = 3_600_000;

/**
 * A fake connector: one visit per hour with 2 pageviews and 1 event (with
 * properties), starting at `start`. Counts requests and can refuse big windows.
 */
class FakeConnector implements AnalyticsConnector {
  readonly type = "fake";
  checkBreakdowns?: AnalyticsConnector["checkBreakdowns"];
  readBreakdown?: AnalyticsConnector["readBreakdown"];
  propertyOrder: string[] = [];
  windows: [Date, Date][] = [];
  propertyRequests = 0;
  /** Hours (ms) left out of the first read that covers them, like a service that lagged. */
  dropOnce = new Set<number>();
  /** Bad rows to report with every window. */
  rejectedRows: RejectedRecord[] = [];
  /** Hours (ms) the service does not have yet (rows that arrive late). */
  hidden = new Set<number>();
  /** Event IDs whose properties always fail with this HTTP status. */
  brokenEvents = new Map<string, number>();
  constructor(
    private start: Date,
    private end: Date,
    private maxHoursPerWindow = Number.POSITIVE_INFINITY,
    private totalsOffset = 0,
  ) {}

  private hours(from: Date, to: Date) {
    const out: Date[] = [];
    for (let t = this.start.getTime(); t < this.end.getTime(); t += HOUR) {
      if (t >= from.getTime() && t < to.getTime() && !this.hidden.has(t)) out.push(new Date(t));
    }
    return out;
  }

  async dataStart() {
    return this.start;
  }

  async readWindow(
    from: Date,
    to: Date,
    _ctx?: ConnectorContext,
  ): Promise<RawBatch & { requests: number }> {
    const hours = this.hours(from, to);
    if (hours.length > this.maxHoursPerWindow) throw new WindowTooLargeError(hours.length * 3);
    this.windows.push([from, to]);
    const batch: RawBatch = {
      visitors: [],
      visits: [],
      pageviews: [],
      events: [],
      rejected: this.rejectedRows,
    };
    for (const at of hours) {
      if (this.dropOnce.delete(at.getTime())) continue;
      const id = String(at.getTime());
      const later = new Date(at.getTime() + 60_000);
      batch.visitors.push({
        sourceVisitorId: `visitor-${at.getUTCDate()}`,
        firstSeenAt: at,
        lastSeenAt: later,
        country: "IN",
      });
      batch.visits.push({
        sourceVisitId: `visit-${id}`,
        sourceVisitorId: `visitor-${at.getUTCDate()}`,
        startedAt: at,
        endedAt: later,
      });
      for (const [n, when] of [at, later].entries()) {
        batch.pageviews.push({
          sourcePageviewId: `pv-${id}-${n}`,
          sourceVisitId: `visit-${id}`,
          sourceVisitorId: `visitor-${at.getUTCDate()}`,
          viewedAt: when,
          hostname: "site.com",
          urlPath: n === 0 ? "/" : "/Blog/Post/",
        });
      }
      batch.events.push({
        sourceEventId: `ev-${id}`,
        sourceVisitId: `visit-${id}`,
        sourceVisitorId: `visitor-${at.getUTCDate()}`,
        occurredAt: later,
        name: "signup",
        hostname: "site.com",
        urlPath: "/blog/post",
        hasProperties: true,
      });
    }
    return { ...batch, requests: 1 };
  }

  async readEventProperties(
    sourceEventId: string,
    _ctx?: ConnectorContext,
  ): Promise<{
    properties: EventPropertyRecord[];
    rejected: RejectedRecord[];
  }> {
    this.propertyRequests++;
    this.propertyOrder.push(sourceEventId);
    const status = this.brokenEvents.get(sourceEventId);
    if (status) throw new HttpError(`GET /event-data failed: HTTP ${status}`, status);
    return {
      properties: [
        { key: "plan", value: { type: "text", value: "pro" } },
        { key: "seconds", value: { type: "number", value: "30" } },
      ],
      rejected: [],
    };
  }

  async readTotals(from: Date, to: Date): Promise<Totals> {
    const hours = this.hours(from, to);
    const days = new Set(hours.map((h) => h.getUTCDate()));
    return {
      pageviews: hours.length * 2 + this.totalsOffset,
      visits: hours.length,
      visitors: days.size,
    };
  }
}

describe.skipIf(!url)("sync engine", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let connectorId: string;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });

  afterAll(async () => {
    await conn?.close();
  });

  beforeEach(async () => {
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    // An Umami connector replaced by a fake (createConnector).
    const connector = await addTestConnector(
      db,
      project?.id as string,
      { type: "umami", name: "Fake", config: {}, hostnames: ["site.com"] },
      encryptSecret("{}", secretKey),
    );
    connectorId = connector.id;
  });

  const NOW = new Date("2026-11-20T12:00:00Z");
  const START = new Date("2026-11-17T00:00:00Z"); // 3.5 days of data
  const options = (
    fake: FakeConnector,
    over: Partial<Parameters<typeof syncConnector>[2]> = {},
  ) => ({
    trigger: "manual",
    secretKey,
    // Use the same clock for both ends of the timer, even for historical imports.
    deadline: over.deadline ?? new Date((over.now?.() ?? NOW).getTime() + 60_000),
    now: () => NOW,
    createConnector: () => fake,
    log: process.env.PRAGNATICS_TEST_LOG
      ? (m: string) => console.log(`${(performance.now() / 1000).toFixed(2)}s ${m}`)
      : undefined,
    ...over,
  });

  const count = async (table: Parameters<Database["$count"]>[0]) => db.$count(table);
  const cursor = async (stream: string) => {
    const rows = await db.execute<{ cursor: Date }>(
      sql`select cursor from sync_state where connector_id = ${connectorId} and stream = ${stream}`,
    );
    return rows[0]?.cursor ? new Date(rows[0].cursor) : null;
  };

  it("imports all history on the first run, with page keys, properties and daily checks", async () => {
    const fake = new FakeConnector(START, NOW);
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome.status).toBe("success");

    const hours = (NOW.getTime() - START.getTime()) / HOUR; // 84
    expect(await count(schema.visits)).toBe(hours);
    expect(await count(schema.pageviews)).toBe(hours * 2);
    expect(await count(schema.events)).toBe(hours);
    expect(await cursor("data")).toEqual(NOW);

    const keys = await db.execute<{ page_key: string }>(
      sql`select distinct page_key from pageviews order by 1`,
    );
    expect(keys.map((k) => k.page_key)).toEqual(["/", "/blog/post"]);

    // Properties: every event, once, and each event is marked done.
    expect(fake.propertyRequests).toBe(hours);
    expect(await count(schema.eventProperties)).toBe(hours * 2);
    if (outcome.status === "success") expect(outcome.stats.pendingProperties).toBe(0);

    // Complete UTC days are checked against Umami: Nov 17, 18, 19.
    const checks = await db.select().from(schema.syncChecks).orderBy(schema.syncChecks.day);
    expect(checks.map((c) => [c.day, c.status])).toEqual([
      ["2026-11-17", "match"],
      ["2026-11-18", "match"],
      ["2026-11-19", "match"],
    ]);
  });

  it("never imports, checks or repairs days raw retention saved as totals and removed", async () => {
    // Retention saved the days before 18 November as totals and removed their raw rows.
    await db.execute(
      sql`update connectors set raw_kept_from = '2026-11-18' where id = ${connectorId}`,
    );
    const fake = new FakeConnector(START, NOW);
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome.status).toBe("success");
    const floor = new Date("2026-11-18T00:00:00Z");
    expect(fake.windows.every(([from]) => from >= floor)).toBe(true);
    const [first] = await db.execute<{ at: string }>(
      sql`select min(viewed_at)::text as at from pageviews where connector_id = ${connectorId}`,
    );
    expect(new Date(first?.at as string) >= floor).toBe(true);
    const days = async () =>
      (await db.select().from(schema.syncChecks).orderBy(schema.syncChecks.day)).map((c) => c.day);
    expect(await days()).toEqual(["2026-11-18", "2026-11-19"]);
    // A manual re-import from before it reads only the kept days.
    const again = new FakeConnector(START, NOW);
    await syncConnector(
      conn,
      connectorId,
      options(again, {
        trigger: "reimport",
        reimport: { from: START, to: new Date("2026-11-19T00:00:00Z") },
      }),
    );
    expect(again.windows.every(([from]) => from >= floor)).toBe(true);
    expect(await count(schema.pageviews)).toBe(((NOW.getTime() - floor.getTime()) / HOUR) * 2);
    expect(await days()).toEqual(["2026-11-18", "2026-11-19"]);
  });

  it("re-reading the overlap never creates duplicates", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake));
    const before = await count(schema.pageviews);
    const second = await syncConnector(conn, connectorId, options(fake));
    expect(second.status).toBe("success");
    expect(await count(schema.pageviews)).toBe(before);
    // The second run started from cursor minus the 2-hour overlap.
    expect(fake.windows.at(-1)?.[0]).toEqual(new Date(NOW.getTime() - 2 * HOUR));
  });

  it("catches up from the cursor after a long gap (for example the Mac slept)", async () => {
    const early = new FakeConnector(START, NOW);
    await syncConnector(
      conn,
      connectorId,
      options(early, { now: () => new Date("2026-11-18T00:00:00Z") }),
    );
    expect(await cursor("data")).toEqual(new Date("2026-11-18T00:00:00Z"));

    // 2.5 days later: new data from the cursor first, then the overlap before it.
    const later = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(later));
    expect(later.windows[0]?.[0]).toEqual(new Date("2026-11-18T00:00:00Z"));
    expect(later.windows.at(-1)).toEqual([
      new Date("2026-11-17T22:00:00Z"),
      new Date("2026-11-18T00:00:00Z"),
    ]);
    expect(await count(schema.visits)).toBe(84);
  });

  it("splits windows that are too large", async () => {
    const fake = new FakeConnector(START, NOW, 6);
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome.status).toBe("success");
    expect(await count(schema.visits)).toBe(84);
    for (const [from, to] of fake.windows)
      expect(to.getTime() - from.getTime()).toBeLessThanOrEqual(6 * HOUR);
  });

  it("stops at the deadline as partial, and the next run continues", async () => {
    const fake = new FakeConnector(START, NOW);
    let expired = false;
    const deadline = new Date("2026-11-20T12:00:00Z");
    const first = await syncConnector(
      conn,
      connectorId,
      options(fake, {
        maxWindowMs: 12 * HOUR,
        deadline,
        now: () => new Date(expired ? "2026-11-20T13:00:00Z" : "2026-11-20T11:00:00Z"),
        log: (message) => {
          if (message.includes(" pageviews,")) expired = true;
        },
      }),
    );
    expect(first.status).toBe("partial");
    const partialVisits = await count(schema.visits);
    expect(partialVisits).toBeGreaterThan(0);
    expect(partialVisits).toBeLessThan(84);

    const second = await syncConnector(conn, connectorId, options(fake));
    expect(second.status).toBe("success");
    expect(await count(schema.visits)).toBe(84);
  });

  it("history copy turns time each part and report the Umami pageviews left", async () => {
    const fake = new FakeConnector(START, NOW);
    let expired = false;
    const first = await syncConnector(
      conn,
      connectorId,
      options(fake, {
        historyCopy: true,
        maxWindowMs: 12 * HOUR,
        deadline: new Date("2026-11-20T12:00:00Z"),
        now: () => new Date(expired ? "2026-11-20T13:00:00Z" : "2026-11-20T11:00:00Z"),
        log: (message) => {
          if (message.includes(" pageviews,")) expired = true;
        },
      }),
    );
    expect(first.status).toBe("partial");
    if (first.status !== "partial") return;
    const copied = await count(schema.pageviews);
    expect(first.stats.importedPageviews).toBe(copied);
    expect(first.stats.sourcePageviewsLeft).toBe(84 * 2 - copied);
    expect(first.stats.pendingPropertiesAtStart).toBe(0);
    expect(first.stats.phaseMs?.data).toBeGreaterThanOrEqual(0);

    // No per-run property limit in a history copy turn.
    const second = await syncConnector(
      conn,
      connectorId,
      options(fake, { historyCopy: true, propertiesBudget: undefined }),
    );
    expect(second.status).toBe("success");
    if (second.status !== "success") return;
    expect(second.stats.sourcePageviewsLeft).toBe(0);
    expect(second.stats.pendingProperties).toBe(0);
    expect(Object.keys(second.stats.phaseMs ?? {}).sort()).toEqual([
      "checks",
      "data",
      "properties",
      "repairs",
    ]);
  });

  describe("history copy", () => {
    const stats = (over: Record<string, unknown> = {}) => ({
      pageviews: 10,
      importedPageviews: 10,
      events: 0,
      checkedDays: 0,
      ...over,
    });
    const scripted = (outcomes: SyncOutcome[]) => {
      const calls: { historyCopy?: boolean; trigger: string; minutes: number }[] = [];
      return {
        calls,
        sync: async (_conn: unknown, _id: string, o: Parameters<typeof syncConnector>[2]) => {
          calls.push({
            historyCopy: o.historyCopy,
            trigger: o.trigger,
            minutes: Math.round((o.deadline.getTime() - Date.now()) / 60_000),
          });
          const next = outcomes.shift();
          if (!next) throw new Error("no more scripted turns");
          return next;
        },
      };
    };
    const run = (s: ReturnType<typeof scripted>, over = {}) =>
      copyHistory(conn, connectorId, { secretKey, sync: s.sync, wait: async () => {}, ...over });

    it("starts with a short test run, then copies until a turn finishes everything", async () => {
      const s = scripted([
        { status: "partial", runId: 1, stats: stats() },
        { status: "partial", runId: 2, stats: stats() },
        { status: "success", runId: 3, stats: stats() },
      ]);
      const result = await run(s);
      expect(result.status).toBe("done");
      expect(s.calls.map((c) => [c.trigger, c.historyCopy, c.minutes])).toEqual([
        ["history-copy", true, 2],
        ["history-copy", true, 10],
        ["history-copy", true, 10],
      ]);
    });

    it("returns once the main data is copied and checked, unless asked for everything", async () => {
      const caughtUp = (): SyncOutcome => ({
        status: "partial",
        runId: 1,
        stats: stats({ dataCaughtUp: true, pendingProperties: 500 }),
      });
      const main = await run(scripted([caughtUp()]));
      expect(main).toMatchObject({ status: "main-ready", unresolvedDays: 0 });

      // Behind Umami: keep going even when every copied day is checked.
      const behind = await run(
        scripted([
          { status: "partial", runId: 1, stats: stats({ dataCaughtUp: false }) },
          caughtUp(),
        ]),
      );
      expect(behind).toMatchObject({ status: "main-ready", turns: 2 });
      const all = await run(
        scripted([caughtUp(), { status: "success", runId: 2, stats: stats() }]),
        {
          all: true,
        },
      );
      expect(all.status).toBe("done");
    });

    it("stops after the test run when only an estimate is asked for", async () => {
      const s = scripted([
        {
          status: "partial",
          runId: 1,
          stats: stats({ sourcePageviewsLeft: 90, phaseMs: { data: 1000 } }),
        },
      ]);
      const result = await run(s, { estimateOnly: true });
      expect(result.status).toBe("estimated");
      if (result.status === "estimated") expect(result.estimate.pageviewsLeft).toBe(90);
    });

    it("stops with the reason on a permanent failure or three temporary ones", async () => {
      const failed = (permanent: boolean): SyncOutcome => ({
        status: "failed",
        runId: 1,
        stats: stats(),
        error: "boom",
        permanent,
      });
      expect(await run(scripted([failed(true)]))).toMatchObject({
        status: "stopped",
        reason: "boom",
      });
      const temporary = await run(scripted([failed(false), failed(false), failed(false)]));
      expect(temporary.status).toBe("stopped");
      if (temporary.status === "stopped")
        expect(temporary.reason).toMatch(/3 turns in a row failed/);
    });

    it("stops when three turns in a row move nothing forward", async () => {
      const idle = (): SyncOutcome => ({
        status: "partial",
        runId: 1,
        stats: stats({ pageviews: 0, importedPageviews: 0 }),
      });
      const result = await run(scripted([idle(), idle(), idle()]));
      expect(result.status).toBe("stopped");
      if (result.status === "stopped") expect(result.reason).toMatch(/moved nothing forward/);
    });

    it("waits for a short Umami cooldown and stops on a long one", async () => {
      const cooling = (ms: number): SyncOutcome => ({
        status: "partial",
        runId: 1,
        stats: stats({
          pageviews: 0,
          importedPageviews: 0,
          propertiesRetryAt: new Date(Date.now() + ms).toISOString(),
        }),
      });
      const waits: number[] = [];
      const short = await run(
        scripted([
          cooling(60_000),
          cooling(60_000),
          cooling(60_000),
          { status: "success", runId: 2, stats: stats() },
        ]),
        { wait: async (ms: number) => void waits.push(ms) },
      );
      expect(short.status).toBe("done");
      expect(waits.length).toBe(3);
      const long = await run(scripted([cooling(60 * 60_000)]));
      expect(long.status).toBe("stopped");
    });

    /** Turns that each take a minute of a fake clock. */
    const minuteTurns = () => {
      let t = Date.now();
      const deadlines: number[] = [];
      return {
        now: () => new Date(t),
        at: () => t,
        deadlines,
        sync: async (_c: unknown, _id: string, o: Parameters<typeof syncConnector>[2]) => {
          deadlines.push(o.deadline.getTime() - t);
          t += 60_000;
          return { status: "partial", runId: 1, stats: stats() } as SyncOutcome;
        },
      };
    };

    it("gives way at a deadline, and stops before a turn when asked", async () => {
      const clock = minuteTurns();
      const result = await copyHistory(conn, connectorId, {
        secretKey,
        sync: clock.sync,
        now: clock.now,
        wait: async () => {},
        deadline: new Date(clock.at() + 90_000),
      });
      // Two turns fit (the second starts with 30 s left), each ending by the deadline.
      expect(result).toMatchObject({ status: "continues", turns: 2 });
      expect(clock.deadlines).toEqual([90_000, 30_000]);
      const stopped = await run(scripted([]), { shouldStop: async () => true });
      expect(stopped).toMatchObject({ status: "stopped", turns: 0 });
    });

    it("runs a copy asked for from the API in the worker's share, until it is stopped", async () => {
      const [row] = await db
        .select()
        .from(schema.connectors)
        .where(eq(schema.connectors.id, connectorId));
      if (!row) throw new Error("no connector");
      expect((await historyCopyStatus(conn, row)).copy).toBeNull();
      const copy = await requestHistoryCopy(db, row, "copy", null);
      expect(copy).toMatchObject({ status: "queued", mode: "copy", turns: 0 });
      await expect(requestHistoryCopy(db, row, "all", null)).rejects.toThrow(HistoryCopyBusy);
      await expect(requestHistoryCopy(db, { ...row, type: "gsc" }, "copy", null)).rejects.toThrow(
        HistoryCopyUnavailable,
      );

      // One worker share: the 2-minute test turn, then turns until the share ends.
      const clock = minuteTurns();
      const share = { secretKey, sync: clock.sync, now: clock.now, wait: async () => {} };
      const last = await runHistoryCopy(conn, copy, {
        ...share,
        deadline: new Date(clock.at() + 150_000),
      });
      expect(last?.status).toBe("partial");
      expect(clock.deadlines[0]).toBe(120_000);
      let [state] = await db.select().from(schema.historyCopies);
      expect(state).toMatchObject({ status: "running", turns: 3, finishedAt: null });
      expect(state?.startedAt).not.toBeNull();
      const status = await historyCopyStatus(conn, row);
      expect(status).toMatchObject({ available: true, copy: { status: "running", turns: 3 } });

      // The next share goes on with 10-minute turns; a stop ends it before its next turn.
      if (!state) throw new Error("no copy");
      const next = await runHistoryCopy(conn, state, {
        ...share,
        deadline: new Date(clock.at() + 60 * 60_000),
        sync: async (c, id, o) => {
          await stopHistoryCopy(db, connectorId);
          return clock.sync(c, id, o);
        },
      });
      expect(next?.status).toBe("partial");
      expect(clock.deadlines.at(-1)).toBe(10 * 60_000);
      [state] = await db.select().from(schema.historyCopies);
      expect(state).toMatchObject({ status: "stopped", turns: 4 });
      expect(state?.message).toMatch(/Stopped on request/);
      expect(state?.finishedAt).not.toBeNull();

      // A finished copy can be asked for again; a queued one stops at once.
      const again = await requestHistoryCopy(db, row, "estimate", null);
      expect(again).toMatchObject({ status: "queued", mode: "estimate", turns: 0 });
      expect(await stopHistoryCopy(db, connectorId)).toMatchObject({ status: "stopped" });
      expect(await stopHistoryCopy(db, connectorId)).toBeNull();
      // A running copy of a paused connector (the worker skips it) stops at once.
      await requestHistoryCopy(db, row, "copy", null);
      await db.update(schema.historyCopies).set({ status: "running" });
      await db.update(schema.connectors).set({ status: "paused" });
      expect(await stopHistoryCopy(db, connectorId)).toMatchObject({ status: "stopped" });
    });

    const connectorRow = async () => {
      const [row] = await db
        .select()
        .from(schema.connectors)
        .where(eq(schema.connectors.id, connectorId));
      if (!row) throw new Error("no connector");
      return row;
    };

    it("runs the request that is current, never an old one the worker read before", async () => {
      const row = await connectorRow();
      // The worker reads the queued estimate; before its turn comes, it is stopped and "all" asked for.
      const old = await requestHistoryCopy(db, row, "estimate", null);
      await stopHistoryCopy(db, connectorId);
      const replacement = await requestHistoryCopy(db, row, "all", null);
      expect(replacement.requestId).not.toBe(old.requestId);
      const clock = minuteTurns();
      await runHistoryCopy(conn, old, {
        secretKey,
        sync: clock.sync,
        now: clock.now,
        wait: async () => {},
        deadline: new Date(clock.at() + 150_000),
      });
      const [state] = await db.select().from(schema.historyCopies);
      // The "all" request ran (several turns), not the stopped estimate's single test turn.
      expect(state).toMatchObject({
        requestId: replacement.requestId,
        mode: "all",
        status: "running",
        turns: 3,
      });
    });

    it("never changes a request asked for while an older one's turn was still going", async () => {
      const row = await connectorRow();
      const first = await requestHistoryCopy(db, row, "copy", null);
      let second: Awaited<ReturnType<typeof requestHistoryCopy>> | undefined;
      const clock = minuteTurns();
      const last = await runHistoryCopy(conn, first, {
        secretKey,
        now: clock.now,
        wait: async () => {},
        deadline: new Date(clock.at() + 60 * 60_000),
        sync: async (c, id, o) => {
          if (!second) {
            // During the turn: the connector is paused, so the stop ends the request at once,
            // and a new one is asked for once it is active again.
            await db.update(schema.connectors).set({ status: "paused" });
            await stopHistoryCopy(db, connectorId);
            await db.update(schema.connectors).set({ status: "active" });
            second = await requestHistoryCopy(db, row, "estimate", null);
          }
          return clock.sync(c, id, o);
        },
      });
      expect(last?.status).toBe("partial");
      // The old request's worker stopped after its turn and left the new request as asked.
      expect(clock.deadlines).toHaveLength(1);
      const [state] = await db.select().from(schema.historyCopies);
      expect(state).toMatchObject({
        requestId: second?.requestId,
        mode: "estimate",
        status: "queued",
        turns: 0,
        startedAt: null,
        message: null,
      });
    });

    it("runs one connector's copy in one worker at a time", async () => {
      const row = await connectorRow();
      const copy = await requestHistoryCopy(db, row, "copy", null);
      // Another worker holds the copy's lock.
      const other = await conn.sql.reserve();
      try {
        await other`select pg_advisory_lock(hashtextextended(${`pragnatics-history-copy:${connectorId}`}, 0))`;
        const clock = minuteTurns();
        const outcome = await runHistoryCopy(conn, copy, {
          secretKey,
          sync: clock.sync,
          now: clock.now,
          wait: async () => {},
          deadline: new Date(clock.at() + 150_000),
        });
        expect(outcome).toBeNull();
        expect(clock.deadlines).toHaveLength(0);
        const [state] = await db.select().from(schema.historyCopies);
        expect(state).toMatchObject({ status: "queued", turns: 0, startedAt: null });
      } finally {
        await other`select pg_advisory_unlock_all()`;
        other.release();
      }
    });
  });

  it("estimates time left from the measured speed of each part", () => {
    const turn = {
      ms: 140_000,
      stats: {
        importedPageviews: 1000,
        propertyEventsProcessed: 100,
        checkedDays: 4,
        pendingPropertiesAtStart: 0,
        pendingProperties: 100, // 200 added per 1,000 pageviews, 100 done
        sourcePageviewsLeft: 5000,
        phaseMs: { data: 50_000, checks: 40_000, repairs: 0, properties: 30_000 },
      },
    };
    const e = estimateHistory([turn], { checkDaysLeft: 10 });
    // Work: data 5,000 / (1,000 per 50 s) = 250 s; checks 10 / (4 per 40 s) = 100 s;
    // properties (100 + 1,000 future) / (100 per 30 s) = 330 s. Each stage is ready
    // after its work and the earlier stages', at the share of the 140 s turn those got.
    expect(e?.atLeast).toEqual({ mainData: false, checks: false, properties: false });
    expect(e?.propertyEventsLeft).toBe(1100);
    expect(e?.mainData).toBeCloseTo(250 * (140 / 50), 5);
    expect(e?.checks).toBeCloseTo((250 + 100) * (140 / 90), 5);
    expect(e?.properties).toBeCloseTo((250 + 100 + 330) * (140 / 120), 5);

    // A stage that has work but no measurement yet makes later times lower bounds.
    const unmeasured = estimateHistory([{ ...turn, stats: { ...turn.stats, checkedDays: 0 } }], {
      checkDaysLeft: 10,
    });
    expect(unmeasured?.atLeast).toEqual({ mainData: false, checks: true, properties: true });
    expect(unmeasured?.mainData).toBeCloseTo(250 * (140 / 50), 5);

    // Behind the cursor with no pageviews left (an events-only site): unknown, not ready.
    const eventsOnly = estimateHistory(
      [{ ...turn, stats: { ...turn.stats, sourcePageviewsLeft: 0, dataCaughtUp: false } }],
      { checkDaysLeft: 0 },
    );
    expect(eventsOnly?.mainData).toBeNull();
    expect(eventsOnly?.atLeast.mainData).toBe(true);

    // Six events is too small a sample to estimate from.
    const tiny = estimateHistory(
      [{ ...turn, stats: { ...turn.stats, propertyEventsProcessed: 6 } }],
      { checkDaysLeft: 10 },
    );
    // Stages up to checks stay exact; the properties time becomes a lower bound.
    expect(tiny?.checks).toBeCloseTo((250 + 100) * (140 / 90), 5);
    expect(tiny?.atLeast).toEqual({ mainData: false, checks: false, properties: true });
  });

  it("reserves time for checks, pending repairs and properties on every long history run", async () => {
    const start = new Date(START.getTime() - 10 * 24 * HOUR);
    const fake = new FakeConnector(start, NOW);
    fake.dropOnce.add(start.getTime());
    const readWindow = fake.readWindow.bind(fake);
    let clock = NOW.getTime();
    fake.readWindow = async (from, to, ctx) => {
      clock += 1000;
      return readWindow(from, to, ctx);
    };

    const comparisons = vi.spyOn(fake, "readTotals");
    for (let run = 0; run < 3; run++) {
      comparisons.mockClear();
      const deadline = new Date(clock + 10_000);
      const outcome = await syncConnector(
        conn,
        connectorId,
        options(fake, {
          now: () => new Date(clock),
          deadline,
          maxWindowMs: 6 * HOUR,
          propertiesBudget: 1,
        }),
      );
      expect(outcome).toMatchObject({
        status: "partial",
        stats: { checkedDays: expect.any(Number), propertyEventsProcessed: 1 },
      });
      // The first comparison queues the repair. Subsequent runs finish more days.
      expect(comparisons).toHaveBeenCalled();
      if (run > 0 && outcome.status === "partial")
        expect(outcome.stats.checkedDays ?? 0).toBeGreaterThan(0);
      const [repair] = await db
        .select()
        .from(schema.syncChecks)
        .orderBy(schema.syncChecks.day)
        .limit(1);
      expect(repair?.repairs).toBe(1);
      if (run === 0) expect(repair?.repairCursor?.getTime()).toBeGreaterThan(start.getTime());
      else expect(repair?.status).toBe("match");
      expect(await cursor("data")).toEqual(new Date(start.getTime() + (run + 1) * 36 * HOUR));
      clock = deadline.getTime();
    }
  });

  it("persists campaign budgets across restarts, Umami days and import lanes", async () => {
    const read = async (days: string[], expected: number, limit: RegExp) => {
      const fake = new FakeConnector(START, NOW);
      const original = fake.readWindow.bind(fake);
      fake.readWindow = async (from, to, ctx) => {
        for (let n = 0; n < expected; n++) await ctx?.reserveCampaignRequest?.(days);
        await expect(ctx?.reserveCampaignRequest?.(days)).rejects.toThrow(limit);
        fake.readWindow = original;
        return original(from, to, ctx);
      };
      return syncConnector(
        conn,
        connectorId,
        options(fake, { now: () => NOW, propertiesBudget: 0 }),
      );
    };
    expect(await read(["2026-11-17"], 80, /80 automatic campaign/)).toMatchObject({
      status: "partial",
    });
    expect(await read(["2026-11-17"], 0, /80 automatic campaign/)).toMatchObject({
      status: "partial",
    });
    expect(await read(["2026-11-18"], 40, /120 automatic campaign/)).toMatchObject({
      status: "partial",
    });
    expect(await read(["2026-11-19"], 0, /120 automatic campaign/)).toMatchObject({
      status: "partial",
    });
  });

  it("sets a day aside at its saved total comparison request limit", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake));
    const day = "2026-11-17";
    await db
      .update(schema.syncChecks)
      .set({
        comparison: {
          metric: 0,
          scopes: [[]],
          pages: 0,
          totalPages: 128,
          interruptions: 0,
          totals: { pageviews: 48, visits: 24, visitors: 1 },
        },
      })
      .where(eq(schema.syncChecks.day, day));
    fake.checkBreakdowns = ["country"];
    fake.readBreakdown = vi.fn(async () => []);
    await syncConnector(conn, connectorId, options(fake));
    const [check] = await db.select().from(schema.syncChecks).where(eq(schema.syncChecks.day, day));
    expect(check).toMatchObject({
      status: "incomplete",
      comparison: null,
      repairs: 0,
      reason: expect.stringContaining("128 breakdown requests per comparison"),
    });
    expect(fake.readBreakdown).not.toHaveBeenCalled();
  });

  it("a history copy recovers clipped campaign tags, during import and for days left unverified", async () => {
    const clippedConnector = () => {
      const fake = new FakeConnector(START, NOW);
      const readWindow = fake.readWindow.bind(fake);
      fake.readWindow = async (from, to, ctx) => {
        const batch = await readWindow(from, to, ctx);
        const row = batch.pageviews.find((page) => page.viewedAt.getTime() === START.getTime());
        if (row) {
          row.urlQuery = "q=".padEnd(500, "x");
          row.sourceCampaign = {
            utmSource: ctx?.recoverCampaigns ? "real" : null,
            utmMedium: null,
            utmCampaign: null,
            utmContent: null,
            utmTerm: null,
            ...(!ctx?.recoverCampaigns
              ? { recoveryDeferred: "Campaign recovery needs at least 1002 requests" }
              : {}),
          };
        }
        return batch;
      };
      fake.checkBreakdowns = ["path", "utmSource"];
      fake.readBreakdown = async (metric, from) =>
        metric === "path"
          ? [
              { value: "/", count: 1 },
              { value: "/Blog/Post/", count: 1 },
            ]
          : from.getTime() === START.getTime()
            ? [{ value: "real", count: 1 }]
            : [];
      return fake;
    };
    const firstDay = async () =>
      (await db.select().from(schema.syncChecks).where(eq(schema.syncChecks.day, "2026-11-17")))[0];

    // A regular sync leaves the clipped tags unverified; a history copy turn recovers them.
    const fake = clippedConnector();
    await syncConnector(conn, connectorId, options(fake));
    expect(await firstDay()).toMatchObject({ status: "incomplete" });
    const propertyRequests = fake.propertyRequests;
    const turn = await syncConnector(conn, connectorId, options(fake, { historyCopy: true }));
    expect(turn.status).toBe("success");
    expect(await firstDay()).toMatchObject({
      status: "match",
      reason: null,
      recoverCampaigns: false,
    });
    // The recovery re-reads pageview tags only; stored properties are not fetched again.
    expect(fake.propertyRequests).toBe(propertyRequests);

    // A fresh history copy recovers them while importing.
    await db.execute(
      sql`truncate sync_state, sync_checks, pageviews, visits, visitors, events cascade`,
    );
    const fresh = await syncConnector(
      conn,
      connectorId,
      options(clippedConnector(), { historyCopy: true }),
    );
    expect(fresh.status).toBe("success");
    expect(await firstDay()).toMatchObject({ status: "match", reason: null, repairs: 0 });
  });

  it("shows deferred campaigns without entering automatic repair and clears them after deliberate recovery", async () => {
    const fake = new FakeConnector(START, NOW);
    const readWindow = fake.readWindow.bind(fake);
    fake.readWindow = async (from, to, ctx) => {
      const batch = await readWindow(from, to, ctx);
      const row = batch.pageviews.find((page) => page.viewedAt.getTime() === START.getTime());
      if (row) {
        row.urlQuery = "q=".padEnd(500, "x");
        row.sourceCampaign = {
          utmSource: ctx?.recoverCampaigns ? "real" : null,
          utmMedium: null,
          utmCampaign: null,
          utmContent: null,
          utmTerm: null,
          ...(!ctx?.recoverCampaigns
            ? { recoveryDeferred: "Campaign recovery needs at least 1002 requests" }
            : {}),
        };
      }
      return batch;
    };
    fake.checkBreakdowns = ["path", "utmSource"];
    const breakdown = vi.fn<NonNullable<AnalyticsConnector["readBreakdown"]>>(
      async (metric, from) =>
        metric === "path"
          ? [
              { value: "/", count: 1 },
              { value: "/Blog/Post/", count: 1 },
            ]
          : from.getTime() === START.getTime()
            ? [{ value: "real", count: 1 }]
            : [],
    );
    fake.readBreakdown = breakdown;
    const firstDay = () =>
      db.select().from(schema.syncChecks).where(eq(schema.syncChecks.day, "2026-11-17"));
    await syncConnector(conn, connectorId, options(fake));
    expect((await firstDay())[0]).toMatchObject({
      status: "incomplete",
      differenceCount: 0,
      repairs: 0,
      reason: expect.stringContaining("1 visits have clipped queries"),
    });
    expect(
      breakdown.mock.calls.some(
        ([metric, from]) => metric === "utmSource" && from.getTime() === START.getTime(),
      ),
    ).toBe(false);
    const deliberate = options(fake, {
      reimport: { from: START, to: new Date(START.getTime() + 24 * HOUR), recoverCampaigns: true },
    });
    const readClipped = fake.readWindow.bind(fake);
    fake.readWindow = async (from, to, ctx) => {
      if (ctx?.recoverCampaigns) throw new PragnaticsError("Interrupted campaign import");
      return readClipped(from, to, ctx);
    };
    expect(await syncConnector(conn, connectorId, deliberate)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Interrupted campaign import"),
    });
    await syncConnector(conn, connectorId, options(fake));
    expect((await firstDay())[0]).toMatchObject({ recoverCampaigns: true, repairCursor: START });
    fake.readWindow = readClipped;
    expect(await syncConnector(conn, connectorId, deliberate)).toMatchObject({ status: "success" });
    expect((await firstDay())[0]).toMatchObject({
      status: "match",
      reason: null,
      repairs: 1,
      recoverCampaigns: false,
    });
    // A later ordinary re-import must leave an exact campaign intact.
    await syncConnector(
      conn,
      connectorId,
      options(fake, {
        reimport: { from: START, to: new Date(START.getTime() + 24 * HOUR) },
      }),
    );
    expect((await firstDay())[0]).toMatchObject({ status: "match" });
  });

  it("pins a partially read import window and preserves its checkpoint across runs", async () => {
    const fake = new FakeConnector(START, NOW);
    const original = fake.readWindow.bind(fake);
    const requests: [Date, Date][] = [];
    const oddServiceValue = "with\u0000null and a lone surrogate \ud800";
    fake.readWindow = async (from, to, ctx) => {
      requests.push([from, to]);
      if (requests.length === 1) {
        await ctx?.windowWork?.save("first-page", { oddServiceValue });
        throw new PragnaticsError("connection lost before the second page");
      }
      if (requests.length === 2) {
        expect(await ctx?.windowWork?.load("first-page")).toEqual({ oddServiceValue });
      }
      return original(from, to, ctx);
    };
    const earlier = new Date(START.getTime() + HOUR);
    const later = new Date(START.getTime() + 2 * HOUR);
    const first = await syncConnector(
      conn,
      connectorId,
      options(fake, {
        now: () => earlier,
        propertiesBudget: 0,
      }),
    );
    expect(first).toMatchObject({
      status: "failed",
      error: expect.stringContaining("connection lost"),
    });
    expect(await cursor("data")).toBeNull();
    const resumed = await syncConnector(
      conn,
      connectorId,
      options(fake, {
        now: () => later,
        propertiesBudget: 0,
      }),
    );
    expect(resumed).toMatchObject({ status: "partial" }); // Properties still await their own requests.
    expect(requests.slice(0, 3)).toEqual([
      [START, earlier],
      [START, earlier],
      [earlier, later],
    ]);
    expect(await cursor("data")).toEqual(later);
    expect(await count(schema.syncWindowWork)).toBe(0);
  });

  it("flags days where Pragnatics and Umami disagree", async () => {
    const fake = new FakeConnector(START, NOW, Number.POSITIVE_INFINITY, 100);
    await syncConnector(conn, connectorId, options(fake));
    const rows = await db
      .select({ s: schema.syncChecks.status, repairs: schema.syncChecks.repairs })
      .from(schema.syncChecks);
    expect(rows.every((r) => r.s === "mismatch")).toBe(true);
    // Each day was re-imported once before it was called a mismatch.
    expect(rows.every((r) => r.repairs === 1)).toBe(true);
  });

  it("re-imports a day that does not match, and it then matches", async () => {
    const fake = new FakeConnector(START, NOW);
    // The first read of Nov 18, 05:00 misses that hour (a service that lagged).
    fake.dropOnce.add(new Date("2026-11-18T05:00:00Z").getTime());
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome.status).toBe("success");
    if (outcome.status === "success") expect(outcome.stats.repairedDays).toBe(1);
    const checks = await db.select().from(schema.syncChecks).orderBy(schema.syncChecks.day);
    expect(checks.map((c) => [c.day, c.status, c.repairs])).toEqual([
      ["2026-11-17", "match", 0],
      ["2026-11-18", "match", 1],
      ["2026-11-19", "match", 0],
    ]);
    expect(await count(schema.visits)).toBe(84);
  });

  it("resumes a day across several runs and does not spend more than two attempts", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 0 }));
    await db.execute(sql`delete from sync_checks; delete from sync_state where stream = 'checks'`);
    fake.readTotals = async (from, to) => {
      const totals = await FakeConnector.prototype.readTotals.call(fake, from, to);
      return from.getTime() === START.getTime()
        ? { ...totals, pageviews: totals.pageviews + 1 }
        : totals;
    };
    const starts: number[] = [];
    for (let i = 0; i < 4; i++) {
      let expired = false;
      const end = new Date(NOW.getTime() + 10_000);
      const result = await syncConnector(
        conn,
        connectorId,
        options(fake, {
          maxWindowMs: 6 * HOUR,
          deadline: end,
          now: () => (expired ? end : NOW),
          propertiesBudget: 0,
          log: (message) => {
            if (!message.startsWith("2026-11-17T") || expired) return;
            starts.push(Date.parse(message.split(" → ")[0] ?? ""));
            expired = true;
          },
        }),
      );
      expect(result.status).toBe("partial");
      const [check] = await db
        .select()
        .from(schema.syncChecks)
        .where(eq(schema.syncChecks.day, "2026-11-17"));
      expect(check?.repairs).toBe(1);
      expect(check?.repairCursor?.getTime()).toBe(START.getTime() + (i + 1) * 6 * HOUR);
    }
    expect(starts).toEqual([0, 6, 12, 18].map((hour) => START.getTime() + hour * HOUR));
    await syncConnector(conn, connectorId, options(fake));
    expect(await cursor("checks")).toEqual(new Date("2026-11-20T00:00:00Z"));
    expect(await db.$count(schema.syncChecks)).toBe(3);
    expect(await count(schema.eventProperties)).toBe(168);
    for (const hours of [7, 14]) {
      await db.execute(sql`update sync_checks set checked_at = '2026-11-20T00:00:00Z'`);
      await syncConnector(
        conn,
        connectorId,
        options(fake, {
          now: () => new Date(NOW.getTime() + hours * HOUR),
        }),
      );
    }
    const [check] = await db
      .select()
      .from(schema.syncChecks)
      .where(eq(schema.syncChecks.day, "2026-11-17"));
    expect(check).toMatchObject({ status: "mismatch", repairs: 2, repairCursor: null });
  });

  it("saves each slow final comparison request while the data cursor keeps advancing", async () => {
    const fake = new FakeConnector(START, NOW);
    fake.dropOnce.add(START.getTime());
    fake.checkBreakdowns = CHECK_BREAKDOWNS;
    const requests: string[] = [];
    let clock = NOW.getTime();
    let final = false;
    const totals = fake.readTotals.bind(fake);
    fake.readTotals = async (from, to) => {
      if (final && from.getTime() === START.getTime()) {
        requests.push("totals");
        clock += 50_000;
      }
      return totals(from, to);
    };
    fake.readBreakdown = async (metric, from) => {
      if (final && from.getTime() === START.getTime()) {
        requests.push(metric);
        clock += 50_000;
      }
      if (metric === "path")
        return [
          { value: "/", count: 1 },
          { value: "/Blog/Post/", count: 1 },
        ];
      if (metric === "event") return [{ value: "signup", count: 24 }];
      if (metric === "country") return [{ value: "IN", count: 1 }];
      return [];
    };

    for (let run = 0; run < 4; run++) {
      const started = NOW.getTime() + run * 600_000;
      clock = started;
      await syncConnector(
        conn,
        connectorId,
        options(fake, {
          deadline: new Date(started + 600_000),
          now: () => new Date(clock),
          propertiesBudget: 0,
          log: (message) => {
            if (message.startsWith("Check 2026-11-17: re-importing")) final = true;
          },
        }),
      );
      expect(await cursor("data")).toEqual(new Date(started));
    }
    expect(requests).toEqual(["totals", ...CHECK_BREAKDOWNS]);
    const [row] = await db
      .select()
      .from(schema.syncChecks)
      .where(eq(schema.syncChecks.day, "2026-11-17"));
    expect(row).toMatchObject({
      status: "match",
      repairs: 1,
      repairCursor: null,
      comparison: null,
    });
  });

  it("sets a final comparison aside after three requests fail at the same step", async () => {
    const fake = new FakeConnector(START, NOW);
    fake.dropOnce.add(START.getTime());
    fake.checkBreakdowns = ["country"];
    let final = false;
    let failures = 0;
    fake.readBreakdown = async (_metric, from) => {
      if (final && from.getTime() === START.getTime()) {
        failures++;
        throw new Error("metrics connection dropped");
      }
      return [{ value: "IN", count: 1 }];
    };
    for (let run = 0; run < 4; run++) {
      const started = new Date(NOW.getTime() + run * 180_000);
      await syncConnector(
        conn,
        connectorId,
        options(fake, {
          now: () => started,
          propertiesBudget: 0,
          log: (message) => {
            if (message.startsWith("Check 2026-11-17: re-importing")) final = true;
          },
        }),
      );
      expect(await cursor("data")).toEqual(started);
    }
    expect(failures).toBe(3);
    const [row] = await db
      .select()
      .from(schema.syncChecks)
      .where(eq(schema.syncChecks.day, "2026-11-17"));
    expect(row).toMatchObject({
      status: "incomplete",
      repairs: 1,
      repairCursor: null,
      comparison: null,
    });
    expect(row?.reason).toContain("three attempts");
    expect(await cursor("checks")).toEqual(new Date("2026-11-20T00:00:00Z"));
  });

  it("pages Umami breakdowns and counts every difference while keeping only the top 100", async () => {
    const fake = new FakeConnector(START, NOW, undefined, 2000);
    fake.checkBreakdowns = ["path"];
    const scopes: MetricScope[] = [];
    const rowsFromService = Array.from({ length: 1001 }, (_, i) => ({
      value: `/missing/${i}`,
      count: i + 1,
    }));
    fake.readBreakdown = async (_metric, _from, _to, scope) => {
      scopes.push(scope);
      return rowsFromService.filter(({ value }) => scopeContains(scope, [value]));
    };
    await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 0 }));
    const rows = await db.select().from(schema.syncChecks);
    expect(scopes.filter((scope) => !scope.length)).toHaveLength(6);
    expect(scopes.filter((scope) => scope.length === 1)).toHaveLength(12);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.differenceCount).toBe(1004);
      expect(row.details).toHaveLength(100);
      expect(row.details?.slice(0, 2)).toEqual([
        { metric: "pageviews", pragnatics: 48, source: 2048 },
        { metric: "path", value: "/missing/1000", pragnatics: 0, source: 1001 },
      ]);
    }
    expect(await count(schema.syncCheckValues)).toBe(0);
  });

  it("sets aside a breakdown whose service repeats an identical group", async () => {
    const fake = new FakeConnector(START, NOW);
    fake.checkBreakdowns = ["path"];
    fake.readBreakdown = async () => [
      { value: "/repeat", count: 1 },
      { value: "/repeat", count: 1 },
    ];
    await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 0 }));
    const rows = await db.select().from(schema.syncChecks);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.status).toBe("incomplete");
      expect(row.reason).toContain("repeated a path value");
    }
    expect(await count(schema.syncCheckValues)).toBe(0);
  });

  it("labels days the service no longer has, and keeps Pragnatics' copy", () => {
    const pragnatics = { pageviews: 100, visits: 50, visitors: 40 };
    expect(compareTotals(pragnatics, { pageviews: 0, visits: 0, visitors: 0 })).toBe(
      "source_empty",
    );
    expect(compareTotals(pragnatics, { pageviews: 60, visits: 30, visitors: 20 })).toBe(
      "source_less",
    );
    expect(compareTotals(pragnatics, { pageviews: 150, visits: 70, visitors: 60 })).toBe(
      "mismatch",
    );
    expect(compareTotals(pragnatics, { pageviews: 100, visits: 50, visitors: 40 })).toBe("match");
  });

  it("sets bad rows from the service aside without blocking the sync, and never doubles them", async () => {
    const fake = new FakeConnector(START, NOW);
    fake.rejectedRows = [
      {
        kind: "pageview",
        sourceId: "bad-1",
        reason: "createdAt: not a valid date",
        raw: { id: "bad-1", x: "a\u0000b" },
      },
    ];
    const first = await syncConnector(conn, connectorId, options(fake));
    expect(first.status).toBe("success");
    await syncConnector(conn, connectorId, options(fake));
    const rejects = await db.select().from(schema.syncRejects);
    expect(rejects).toHaveLength(1);
    expect(rejects[0]?.reason).toMatch(/createdAt/);
    expect(await count(schema.visits)).toBe(84);
  });

  it("sets aside one event whose properties always fail, and carries on", async () => {
    const fake = new FakeConnector(START, NOW);
    const broken = `ev-${new Date("2026-11-18T03:00:00Z").getTime()}`;
    fake.brokenEvents.set(broken, 500);
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome.status).toBe("success");
    if (outcome.status === "success") expect(outcome.stats.pendingProperties).toBe(0);
    const rejects = await db.select().from(schema.syncRejects);
    expect(rejects.map((r) => [r.kind, r.sourceId])).toEqual([["properties", broken]]);

    // Re-importing the day retries only the set-aside event; stored properties are kept.
    fake.brokenEvents.delete(broken);
    const requests = fake.propertyRequests;
    await syncConnector(
      conn,
      connectorId,
      options(fake, {
        reimport: { from: new Date("2026-11-18T00:00:00Z"), to: new Date("2026-11-19T00:00:00Z") },
      }),
    );
    await syncConnector(conn, connectorId, options(fake));
    expect(fake.propertyRequests - requests).toBe(1);
    const [fixed] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from event_properties p join events e on e.id = p.event_id and e.occurred_at = p.occurred_at where e.source_event_id = ${broken}`,
    );
    expect(fixed?.n).toBeGreaterThan(0);
  });

  it("retains stored properties when a refresh fails on an otherwise healthy endpoint", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake));
    const broken = fake.propertyOrder[0] as string;
    fake.brokenEvents.set(broken, 500);
    await db.execute(sql`update events set properties_fetched_at = null`);
    expect((await syncConnector(conn, connectorId, options(fake))).status).toBe("success");
    expect(await count(schema.eventProperties)).toBe(168);
    expect(await count(schema.syncRejects)).toBe(1);
  });

  it("saves valid new properties and retains old keys from a partial response", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake));
    const id = fake.propertyOrder[0] as string;
    await db.execute(
      sql`update events set properties_fetched_at = null where source_event_id = ${id}`,
    );
    fake.readEventProperties = async () => ({
      properties: [{ key: "extra", value: { type: "text", value: "value" } }],
      rejected: [{ kind: "properties", sourceId: `${id}#1`, reason: "bad data type", raw: null }],
    });
    expect((await syncConnector(conn, connectorId, options(fake))).status).toBe("success");
    expect(await count(schema.eventProperties)).toBe(169);
    expect(await count(schema.syncRejects)).toBe(1);
  });

  it("checks an earlier event when only one failed event remains", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake));
    const id = fake.propertyOrder[0] as string;
    await db.execute(
      sql`update events set properties_fetched_at = null where source_event_id = ${id}`,
    );
    fake.brokenEvents.set(id, 500);
    expect((await syncConnector(conn, connectorId, options(fake))).status).toBe("success");
    expect(await count(schema.eventProperties)).toBe(168);
    expect(await count(schema.syncRejects)).toBe(1);
  });

  it("stops at three consecutive failures on a properties endpoint that was healthy", async () => {
    const fake = new FakeConnector(START, NOW);
    const read = fake.readEventProperties.bind(fake);
    const failed = new Set<string>();
    let calls = 0;
    fake.readEventProperties = async (id) => {
      calls++;
      if (calls >= 11 && calls <= 13) {
        failed.add(id);
        throw new HttpError("properties returned HTTP 500", 500);
      }
      return read(id);
    };
    const outcome = await syncConnector(
      conn,
      connectorId,
      options(fake, { propertiesBudget: 100 }),
    );
    expect(outcome).toMatchObject({
      status: "failed",
      error: expect.stringContaining("temporarily unavailable"),
    });
    // Groups of 2, 4, 4, then 4: the fourth request of the last group was already
    // in flight when the third failure stopped the run, and it stays pending.
    expect(calls).toBe(14);
    const rows = await db.select().from(schema.events);
    expect(
      rows.filter((row) => failed.has(row.sourceEventId) && row.propertiesFetchedAt === null),
    ).toHaveLength(3);
    expect(await count(schema.syncRejects)).toBe(0);
  });

  it("keeps the failed streak pending when the properties endpoint alone is down", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 0 }));
    const downtime = vi
      .spyOn(fake, "readEventProperties")
      .mockRejectedValue(new HttpError("GET /event-data failed: HTTP 500", 500));
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome).toMatchObject({
      status: "failed",
      permanent: false,
      error: expect.stringContaining("temporarily unavailable"),
    });
    expect(downtime).toHaveBeenCalledTimes(3);
    expect(await count(schema.syncRejects)).toBe(0);
    expect(await count(schema.eventProperties)).toBe(0);
    downtime.mockRestore();
    expect((await syncConnector(conn, connectorId, options(fake))).status).toBe("success");
    expect(await count(schema.eventProperties)).toBe(168);
  });

  it("keeps property progress across runs when the budget runs out", async () => {
    const fake = new FakeConnector(START, NOW);
    const first = await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 50 }));
    expect(first.status).toBe("partial");
    expect(fake.propertyRequests).toBe(50);
    const second = await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 50 }));
    expect(second.status).toBe("success");
    expect(fake.propertyRequests).toBe(84); // Each event fetched once.
  });

  it("treats a rate limit on properties as temporary and sets nothing aside", async () => {
    const fake = new FakeConnector(START, NOW);
    fake.brokenEvents.set(`ev-${START.getTime()}`, 429);
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome).toMatchObject({ status: "failed", permanent: false });
    expect(await db.$count(schema.syncRejects)).toBe(0);
    fake.brokenEvents.clear();
    const start = vi.spyOn(fake, "dataStart");
    const totals = vi.spyOn(fake, "readTotals");
    const windows = fake.windows.length;
    const requests = fake.propertyRequests;
    const duringCooldown = await syncConnector(conn, connectorId, options(fake));
    expect(start).not.toHaveBeenCalled();
    expect(totals).not.toHaveBeenCalled();
    expect(fake.windows).toHaveLength(windows);
    expect(fake.propertyRequests).toBe(requests);
    expect(duringCooldown).toMatchObject({
      status: "partial",
      stats: { propertiesRetryAt: "2026-11-20T12:01:00.000Z" },
    });
    const retry = await syncConnector(
      conn,
      connectorId,
      options(fake, { now: () => new Date(NOW.getTime() + 60_000) }),
    );
    expect(retry.status).toBe("success");
    if (retry.status === "success") expect(retry.stats.pendingProperties).toBe(0);
  });

  it("keeps exact per-value differences and repairs a day even when basic totals match", async () => {
    const fake = new FakeConnector(START, NOW);
    const totals = fake.readTotals.bind(fake);
    fake.readTotals = async (from, to) => ({
      ...(await totals(from, to)),
      bounces: 0,
      totaltime: 24 * 60,
    });
    fake.checkBreakdowns = ["country"];
    fake.readBreakdown = async () => [{ value: "CA", count: 1 }];
    const outcome = await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 0 }));
    expect(outcome).toMatchObject({ stats: { repairedDays: 3, mismatchedDays: 3 } });
    const rows = await db.select().from(schema.syncChecks);
    expect(rows[0]).toMatchObject({
      status: "mismatch",
      repairs: 1,
      details: [
        { metric: "country", value: "CA", pragnatics: 0, source: 1 },
        { metric: "country", value: "IN", pragnatics: 1, source: 0 },
      ],
    });
    expect(
      compareTotals(
        { pageviews: 1, visits: 1, visitors: 1 },
        { pageviews: 1, visits: 1, visitors: 2 },
      ),
    ).toBe("mismatch");
  });

  it("tries the next key when Umami refuses one, and fails only when none works", async () => {
    const [other] = await db.insert(schema.projects).values({ name: "Other" }).returning();
    const otherId = other?.id as string;
    await linkConnector(db, otherId, connectorId);
    // The newest key is tried first while no key has worked yet.
    await saveCredential(db, connectorId, otherId, encryptSecret('{"bad":true}', secretKey));
    const good = new FakeConnector(START, NOW);
    const refusing = new FakeConnector(START, NOW);
    const refused = new HttpError("Umami GET failed: HTTP 401 Unauthorized", 401);
    refusing.dataStart = async () => {
      throw refused;
    };
    refusing.readWindow = async () => {
      throw refused;
    };
    const secrets: (string | null)[] = [];
    const outcome = await syncConnector(
      conn,
      connectorId,
      options(good, {
        createConnector: (_type, _config, secret) => {
          secrets.push(secret);
          return secret?.includes("bad") ? refusing : good;
        },
      }),
    );
    expect(outcome.status).toBe("success");
    expect(secrets).toEqual(['{"bad":true}', "{}"]);
    const keys = await db.execute<{ name: string; ok: boolean; error: string | null }>(sql`
      select p.name, k.last_ok_at is not null as ok, k.last_error as error
      from connector_credentials k join projects p on p.id = k.project_id order by p.name`);
    expect(keys).toEqual([
      {
        name: "Other",
        ok: false,
        // Pragnatics' own words, not Umami's answer ("Unauthorized").
        error: expect.stringMatching(
          /Umami GET failed: HTTP 401, the service didn't accept the key\. /,
        ),
      },
      { name: "Site", ok: true, error: null },
    ]);

    // The key that worked is tried first from now on.
    secrets.length = 0;
    await syncConnector(
      conn,
      connectorId,
      options(good, {
        createConnector: (_t, _c, secret) => {
          secrets.push(secret);
          return good;
        },
      }),
    );
    expect(secrets).toEqual(["{}"]);

    const failed = await syncConnector(
      conn,
      connectorId,
      options(refusing, { createConnector: () => refusing }),
    );
    expect(failed).toMatchObject({ status: "failed", permanent: true });
    if (failed.status === "failed")
      expect(failed.error).toMatch(
        /^No key works for Fake: the key from "Site" \(.*401.*\); the key from "Other" \(.*401.*\)$/,
      );
  });

  it("fetches old properties by default after newer pending events", async () => {
    const old = new Date("2025-01-01T00:00:00Z");
    const fake = new FakeConnector(START, NOW);
    const { id } =
      (await db.select().from(schema.connectors))[0] ??
      (() => {
        throw new Error("Missing connector");
      })();
    await db.insert(schema.syncState).values({ connectorId, stream: "checks", cursor: START });
    const oldConnector = new FakeConnector(old, new Date(old.getTime() + HOUR));
    const batch = await oldConnector.readWindow(old, NOW);
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: id,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        batch,
      ),
    );
    await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 100 }));
    expect(fake.propertyOrder[0]).toBe(`ev-${NOW.getTime() - HOUR}`);
    expect(fake.propertyOrder.at(-1)).toBe(`ev-${old.getTime()}`);
  });

  it("passes properties to the connector two at a time, then four, and respects the event budget", async () => {
    const fake = new FakeConnector(START, NOW);
    const fetchProperties = fake.readEventProperties.bind(fake);
    const groups: number[] = [];
    let inFlight = 0;
    fake.readEventProperties = async (id) => {
      if (inFlight++ === 0) groups.push(0);
      const index = groups.length - 1;
      groups[index] = (groups[index] ?? 0) + 1;
      try {
        await Promise.resolve();
        return await fetchProperties(id);
      } finally {
        inFlight--;
      }
    };
    const outcome = await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 25 }));
    expect(outcome).toMatchObject({
      stats: { propertyEventsProcessed: 25, pendingProperties: 59 },
    });
    expect(groups[0]).toBe(2);
    expect(Math.max(...groups)).toBe(4);
    expect(groups.reduce((a, b) => a + b, 0)).toBe(25);
  });

  it("finds rows that arrive after a day was checked, and re-imports the day", async () => {
    const fake = new FakeConnector(START, NOW);
    const late = new Date("2026-11-19T05:00:00Z").getTime();
    fake.hidden.add(late);
    await syncConnector(conn, connectorId, options(fake));
    expect(await count(schema.visits)).toBe(83);
    // The row arrives much later; the day was checked over 6 hours ago.
    fake.hidden.delete(late);
    const dayBefore = new Date(NOW.getTime() - 24 * HOUR).toISOString();
    await db.execute(sql`update sync_checks set checked_at = ${dayBefore}::timestamptz`);
    await syncConnector(conn, connectorId, options(fake));
    expect(await count(schema.visits)).toBe(84);
    const [day] = await db
      .select()
      .from(schema.syncChecks)
      .where(eq(schema.syncChecks.day, "2026-11-19"));
    expect([day?.status, day?.repairs]).toEqual(["match", 1]);
  });

  it("keeps stored event properties when re-importing", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake)); // All properties fetched.
    const requests = fake.propertyRequests;
    const outcome = await syncConnector(
      conn,
      connectorId,
      options(fake, { reimport: { from: START, to: new Date("2026-11-20T00:00:00Z") } }),
    );
    expect(outcome.status).toBe("success");
    const [pending] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from events where has_properties and properties_fetched_at is null`,
    );
    expect(pending?.n).toBe(0);
    expect(fake.propertyRequests).toBe(requests);
  });

  it("counts wrapped database schema errors as permanent", () => {
    const pg = Object.assign(new Error('column "x" does not exist'), { code: "42703" });
    const wrapped = Object.assign(new Error("Failed query: select x"), {
      name: "DrizzleQueryError",
      cause: pg,
    });
    expect(isPermanentFailure(wrapped)).toBe(true);
    expect(isPermanentFailure(new Error("connect ECONNREFUSED"))).toBe(false);
  });

  it("stops (and retries next run) when the whole service is down while reading properties", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake, { propertiesBudget: 0 }));
    fake.readEventProperties = async () => {
      throw new Error("GET umami.test/api/... could not connect: ECONNREFUSED");
    };
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome).toMatchObject({ status: "failed", permanent: false });
    expect(await db.$count(schema.syncRejects)).toBe(0);
  });

  it("re-imports chosen days on request and checks them again", async () => {
    const fake = new FakeConnector(START, NOW);
    await syncConnector(conn, connectorId, options(fake));
    await db.execute(
      sql`delete from pageviews where viewed_at >= '2026-11-18' and viewed_at < '2026-11-19'`,
    );
    const outcome = await syncConnector(
      conn,
      connectorId,
      options(fake, {
        reimport: { from: new Date("2026-11-18T00:00:00Z"), to: new Date("2026-11-19T00:00:00Z") },
      }),
    );
    expect(outcome.status).toBe("success");
    expect(await count(schema.pageviews)).toBe(168);
    const [day] = await db
      .select()
      .from(schema.syncChecks)
      .where(eq(schema.syncChecks.day, "2026-11-18"));
    expect([day?.status, day?.repairs]).toEqual(["match", 1]);
  });

  it("fails at once, saying where, when the service's format changed", async () => {
    const fake = new FakeConnector(START, NOW);
    fake.readWindow = async () => {
      throw new ServiceFormatError("Umami's answer to /events is not in the expected format");
    };
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome).toMatchObject({ status: "failed", permanent: true });
    if (outcome.status === "failed") expect(outcome.error).toMatch(/^Reading Nov 17, 2026, /);
  });

  it("refuses to run on an outdated database, with what to do", async () => {
    const [last] = await db.execute<{ id: number; hash: string; created_at: string }>(
      sql`select id, hash, created_at from drizzle.__drizzle_migrations order by id desc limit 1`,
    );
    await db.execute(sql`delete from drizzle.__drizzle_migrations where id = ${last?.id}`);
    try {
      const error = await syncConnector(
        conn,
        connectorId,
        options(new FakeConnector(START, NOW)),
      ).catch((e) => e);
      expect(error).toBeInstanceOf(Error);
      expect(String(error.message)).toMatch(/pnpm db:migrate/);
      expect(isPermanentFailure(error)).toBe(true);
    } finally {
      await db.execute(
        sql`insert into drizzle.__drizzle_migrations (id, hash, created_at) values (${last?.id}, ${last?.hash}, ${last?.created_at})`,
      );
    }
  });

  it("records failures with a reason, and keeps earlier progress", async () => {
    const fake = new FakeConnector(START, NOW);
    fake.readWindow = async () => {
      throw new PragnaticsError(
        "GET umami.test/api/websites/x/events could not connect: ECONNREFUSED",
      );
    };
    const outcome = await syncConnector(conn, connectorId, options(fake));
    expect(outcome).toMatchObject({ status: "failed", permanent: false });
    const [run] = await db
      .select()
      .from(schema.syncRuns)
      .where(eq(schema.syncRuns.connectorId, connectorId));
    expect(run?.status).toBe("failed");
    expect(run?.error).toContain("ECONNREFUSED");
  });

  it("skips without any service request while a database upgrade holds the global lock", async () => {
    const fake = new FakeConnector(START, NOW);
    const start = vi.spyOn(fake, "dataStart");
    await withDatabaseMaintenance(conn, async () => {
      expect(await syncConnector(conn, connectorId, options(fake))).toMatchObject({
        status: "skipped",
        reason: expect.stringContaining("database maintenance"),
      });
      expect(start).not.toHaveBeenCalled();
    });
    expect((await syncConnector(conn, connectorId, options(fake))).status).toBe("success");
  });

  it("runs only one sync per connector at a time", async () => {
    const fake = new FakeConnector(START, NOW);
    const [a, b] = await Promise.all([
      syncConnector(conn, connectorId, options(fake)),
      syncConnector(conn, connectorId, options(fake)),
    ]);
    expect([a.status, b.status].sort()).toEqual(["skipped", "success"]);
  });

  it("marks a run left 'running' by a crash as interrupted", async () => {
    await db
      .insert(schema.syncRuns)
      .values({ connectorId, trigger: "schedule", status: "running" });
    await syncConnector(conn, connectorId, options(new FakeConnector(START, NOW)));
    const runs = await db.select().from(schema.syncRuns).orderBy(schema.syncRuns.id);
    expect(runs[0]?.status).toBe("failed");
    expect(runs[0]?.error).toMatch(/Interrupted/);
    expect(runs[1]?.status).toBe("success");
  });

  it("schedules connectors that are due", async () => {
    const now = new Date("2026-11-20T12:00:00Z");
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
    expect(isDue(undefined, now, 15 * 60_000)).toBe(true);
    expect(isDue({ status: "success", finishedAt: minutesAgo(5) }, now, 15 * 60_000)).toBe(false);
    expect(isDue({ status: "success", finishedAt: minutesAgo(16) }, now, 15 * 60_000)).toBe(true);
    expect(isDue({ status: "partial", finishedAt: minutesAgo(1) }, now, 15 * 60_000)).toBe(true);

    const fake = new FakeConnector(START, NOW);
    const first = await runDueConnectors(conn, options(fake));
    expect(first[0]?.outcome.status).toBe("success");
    const second = await runDueConnectors(conn, options(fake));
    expect(second[0]?.outcome.status).toBe("not-due");
  });
});
