import { type Ga4Client, ga4Config } from "@pragnatics/connectors";
import {
  addTestConnector,
  analyticsConnector,
  createDb,
  type Database,
  resetDatabase,
  schema,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { askGroupVisitorsAhead, todayTokens } from "./ga4-group-visitors.ts";

const url = process.env.TEST_DATABASE_URL;

describe("GA4 tokens a today job's page group asks may use", () => {
  const quota = (day: number, hour: number, projectHour: number) => ({
    tokensPerDay: { consumed: 0, remaining: day },
    tokensPerHour: { consumed: 0, remaining: hour },
    tokensPerProjectPerHour: { consumed: 0, remaining: projectHour },
    serverErrorsPerProjectPerHour: null,
  });
  /** Midnight Pacific Time (08:00 UTC in November): 96 today jobs left in GA4's day. */
  const midnight = new Date("2026-11-24T08:00:00Z");

  it("is half of each budget's room above the guard, spread over the today jobs left before it resets", () => {
    // No quota answer yet: every budget whole (200,000 / 2 / 96 / 2 a day).
    expect(todayTokens(null, "GOOGLE_ANALYTICS_STANDARD", midnight)).toBe(520);
    expect(todayTokens(null, "GOOGLE_ANALYTICS_360", midnight)).toBe(5208);
    // A whole day left: the same.
    expect(todayTokens(quota(200_000, 40_000, 14_000), "GOOGLE_ANALYTICS_STANDARD", midnight)).toBe(
      520,
    );
    // 40% of the day's tokens already used by evening: 20,000 above the
    // guard for the 24 jobs left.
    const evening = new Date("2026-11-25T02:00:00Z"); // 18:00 Pacific
    expect(todayTokens(quota(120_000, 40_000, 14_000), "GOOGLE_ANALYTICS_STANDARD", evening)).toBe(
      Math.floor((20_000 / 24) * 0.5),
    );
    // The hours then bind: the Google project's 7,000 above its guard for the hour's 4 jobs.
    expect(todayTokens(quota(200_000, 40_000, 14_000), "GOOGLE_ANALYTICS_STANDARD", evening)).toBe(
      875,
    );
    // The Google project's hour nearly used, its last job of the hour: that budget's room.
    const late = new Date("2026-11-24T08:50:00Z");
    expect(todayTokens(quota(200_000, 40_000, 7_400), "GOOGLE_ANALYTICS_STANDARD", late)).toBe(200);
    // At the guard or below: nothing.
    expect(todayTokens(quota(100_000, 40_000, 14_000), "GOOGLE_ANALYTICS_STANDARD", midnight)).toBe(
      0,
    );
    expect(todayTokens(quota(90_000, 40_000, 14_000), "GOOGLE_ANALYTICS_STANDARD", midnight)).toBe(
      0,
    );
  });
});

describe.skipIf(!url)("GA4 group visitors asked ahead: the run's time", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  it("cuts off a slow report at the end of the run's time, not after it", async () => {
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    const projectId = project?.id as string;
    await addTestConnector(db, projectId, {
      type: "ga4",
      name: "Site GA4",
      config: { propertyId: "1", timeZone: "UTC" },
      hostnames: ["example.com"],
    });
    const connector = await analyticsConnector(db, projectId);
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Blog" }).returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/blog" });

    // A report that never answers until its signal stops it.
    let asked = 0;
    let sawSignal = false;
    const hang = (signal?: AbortSignal) => {
      asked++;
      sawSignal = !!signal;
      return new Promise<never>((_, reject) => {
        if (!signal) return;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };
    const client = {
      quota: null,
      rangeUsers: (...a: unknown[]) => hang(a[5] as AbortSignal | undefined),
      stepUsers: (...a: unknown[]) => hang(a[6] as AbortSignal | undefined),
      batchRangeUsers: (...a: unknown[]) => hang(a[2] as AbortSignal | undefined),
    } as unknown as Ga4Client;
    const logs: string[] = [];
    const started = Date.now();
    const out = await askGroupVisitorsAhead({
      db,
      connectorId: connector.id,
      config: ga4Config(connector.config),
      client,
      firstDay: "2026-10-01",
      copied: [],
      now: () => new Date("2026-11-24T15:00:00Z"),
      timeLeft: () => true,
      log: (m) => logs.push(m),
      askMs: 200,
    });
    const took = Date.now() - started;
    expect(sawSignal).toBe(true);
    expect(asked).toBe(1);
    expect(out.asked).toBe(0);
    // Ends at the deadline (plus a little for the database), never waits for the report.
    expect(took).toBeGreaterThanOrEqual(150);
    expect(took).toBeLessThan(2_000);
    expect(logs).toContain(
      "GA4 group visitors: this run's time for asking ahead is used; the rest are asked later",
    );
  });
});
