// Many Umami history copies at once (X9): each that runs gets a turn long
// enough to do something, and the ones that wait go first next run, so none
// is starved.

import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SyncOptions, SyncOutcome } from "./engine.ts";
import { requestHistoryCopy } from "./history-copy.ts";
import { MIN_COPY_TURN_MS, planCopies, runDueConnectors, turnEnd } from "./schedule.ts";

const MINUTE = 60_000;

describe("History copy turns", () => {
  const item = (copy: boolean) => ({ copy: copy ? {} : undefined });

  it("runs as many copies as get a useful turn, at least one", () => {
    const due = [item(true), item(true), item(false), item(true), item(true), item(true)];
    // Five of six due are copies: 5/6 of 6 minutes = 5 minutes, two 2-minute turns.
    const six = planCopies(due, 6 * MINUTE);
    expect(six.perRun).toBe(2);
    expect(six.run).toEqual([due[0], due[1], due[2]]);
    expect(six.waiting).toEqual([due[3], due[4], due[5]]);
    // A window shorter than one turn still runs the first copy.
    expect(planCopies(due, 30_000).run).toEqual([due[0], due[2]]);
    // Few copies: all run.
    const two = [item(true), item(false), item(true)];
    expect(planCopies(two, 10 * MINUTE)).toMatchObject({ run: two, waiting: [] });
  });

  it("gives a copy at least the minimum turn, but never more than is left", () => {
    const now = 1_000_000;
    expect(turnEnd(now, 4 * MINUTE, 8, false)).toBe(now + 30_000);
    expect(turnEnd(now, 4 * MINUTE, 8, true)).toBe(now + MIN_COPY_TURN_MS);
    expect(turnEnd(now, 6 * MINUTE, 2, true)).toBe(now + 3 * MINUTE);
    expect(turnEnd(now, 45_000, 3, true)).toBe(now + 45_000);
  });

  it("keeps a chosen copy's turn back while regular syncs share the rest", () => {
    // 80 regular syncs waiting longer than 20 copies, in a 10-minute window:
    // one copy is chosen, and it still gets its 2 minutes after all 80.
    const due = [
      ...Array.from({ length: 80 }, () => item(false)),
      ...Array.from({ length: 20 }, () => item(true)),
    ];
    const windowMs = 10 * MINUTE;
    const { run, perRun } = planCopies(due, windowMs);
    expect(perRun).toBe(1);
    let t = 0;
    let copyTurn = 0;
    for (const [i, d] of run.entries()) {
      const copies = run.slice(i).filter((x) => x.copy).length;
      const end = turnEnd(t, windowMs - t, run.length - i, !!d.copy, copies);
      if (d.copy) copyTurn = end - t;
      t = end; // Each item uses all its time.
    }
    expect(copyTurn).toBe(MIN_COPY_TURN_MS);
    expect(t).toBe(windowMs);
    // Each regular sync shared the other 8 minutes.
    expect(turnEnd(0, windowMs, 81, false, 1)).toBe((8 * MINUTE) / 80);
    // A window too short for every copy: the copies take what is left, in turn.
    expect(turnEnd(0, 3 * MINUTE, 4, false, 2)).toBe(0);
    expect(turnEnd(0, 3 * MINUTE, 2, true, 2)).toBe(MIN_COPY_TURN_MS);
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("History copy turns in the worker", () => {
  let conn: ReturnType<typeof createDb>;
  const ids: string[] = [];

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    const [p] = await conn.db.insert(schema.projects).values({ name: "Sites" }).returning();
    for (let i = 0; i < 5; i++) {
      const c = await addTestConnector(conn.db, p?.id ?? "", { type: "umami", name: `Site ${i}` });
      ids.push(c.id);
      const [row] = await conn.db
        .select()
        .from(schema.connectors)
        .where(eq(schema.connectors.id, c.id));
      if (!row) throw new Error("no connector");
      await requestHistoryCopy(conn.db, row, "all", null);
    }
  });
  afterAll(async () => {
    await conn?.close();
  });

  it("rotates five copies through runs, each turn at least two minutes", async () => {
    let t = Date.now();
    /** Per connector: the length of each turn it was given. */
    const turns = new Map<string, number[]>();
    const sync = async (_c: unknown, id: string, o: SyncOptions): Promise<SyncOutcome> => {
      const length = o.deadline.getTime() - t;
      turns.set(id, [...(turns.get(id) ?? []), length]);
      const startedAt = new Date(t);
      t = o.deadline.getTime(); // Each turn uses all its time.
      const [run] = await conn.db
        .insert(schema.syncRuns)
        .values({
          connectorId: id,
          trigger: "history-copy",
          status: "partial",
          startedAt,
          finishedAt: new Date(t),
        })
        .returning({ id: schema.syncRuns.id });
      const stats = {
        windows: 1,
        pageviews: 10,
        events: 0,
        visits: 1,
        visitors: 1,
        properties: 0,
        requests: 1,
        checkedDays: 0,
        mismatchedDays: 0,
        repairedDays: 0,
        rejected: 0,
        more: true,
      };
      return { status: "partial", runId: run?.id ?? 0, stats };
    };
    const runOnce = () =>
      runDueConnectors(conn, {
        trigger: "schedule",
        secretKey: "k".repeat(44),
        now: () => new Date(t),
        deadline: new Date(t + 5 * MINUTE),
        // Passed on to each copy's turns (copyHistory's `sync`).
        ...({ sync, wait: async () => {} } as object),
      } as Parameters<typeof runDueConnectors>[1]);

    const ran: string[][] = [];
    for (let i = 0; i < 3; i++) {
      const results = await runOnce();
      const waited = results.filter((r) => r.outcome.status === "skipped");
      expect(
        waited.every((r) =>
          /waits for its turn \(5 copies share the worker, 2 per run/.test(
            r.outcome.status === "skipped" ? r.outcome.reason : "",
          ),
        ),
      ).toBe(true);
      ran.push(results.filter((r) => r.outcome.status !== "skipped").map((r) => r.connectorId));
      t += 5 * MINUTE;
    }
    // Two copies per 5-minute run; after three runs every copy had a turn.
    expect(ran.map((r) => r.length)).toEqual([2, 2, 2]);
    expect(new Set(ran.flat())).toEqual(new Set(ids));
    // The ones that waited went first in the next run.
    expect(ran[1]?.some((id) => ran[0]?.includes(id))).toBe(false);
    // Every copy's first turn was at least the minimum useful turn.
    for (const id of ids) expect(turns.get(id)?.[0]).toBeGreaterThanOrEqual(MIN_COPY_TURN_MS);
  });
});
