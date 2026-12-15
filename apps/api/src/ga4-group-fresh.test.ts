// Page groups kept fresh after a today job (packages/sync,
// ga4-group-visitors.ts): within GA4's token budget every preset that holds
// the today job's days and the day steps of those days are asked ahead, so
// the group page and the groups list read GA4's exact visitors without asking
// live; a run never spends more than its share of the budget; and a groups
// list waits for GA4 at most GROUP_CARDS_GA4_MS in all, what it could not
// wait for being kept in the background for the next view.

import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { type Ga4Client, ga4Config } from "@pragnatics/connectors";
import { encryptSecret } from "@pragnatics/core";
import { addDays, type Preset } from "@pragnatics/core/range";
import {
  addTestConnector,
  createDb,
  type Database,
  resetDatabase,
  saveCredential,
  schema,
} from "@pragnatics/db";
import {
  addRule,
  createGroup,
  groupCards,
  overview,
  type RangeVisitors,
  type RangeVisitorsAsk,
  type StepVisitorsAsk,
} from "@pragnatics/stats";
import {
  askGroupVisitorsAhead,
  GROUP_TODAY_MAX,
  ga4RangeVisitors,
  todayTokens,
} from "@pragnatics/sync";
import { and, eq, gte, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.TEST_DATABASE_URL;
/** 17:30 on 26 November in Kolkata (the project's), 07:00 in New York (the property's). */
const NOW = new Date("2026-11-26T12:00:00Z");
const FIRST = "2026-09-01";
const ZERO = {
  engagedVisits: 0,
  events: 0,
  visitSeconds: 0,
  engagementSeconds: 0,
  newVisitors: 0,
  keyEvents: 0,
  revenue: 0,
};
const secretKey = randomBytes(32).toString("base64");
/** A throwaway key made for the test; never a real one. */
const KEY = {
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
};
const days = (start: string, end: string) =>
  Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;

/**
 * A GA4 that counts tokens as a live property does for a large group (about
 * 5 a report and 0.65 a day of its range), answers 777 users for a range and
 * no rows for steps (0 each), after `ms`.
 */
function fakeGa4(ms = 0) {
  const asked: string[] = [];
  const wait = (signal?: AbortSignal) =>
    ms
      ? new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, ms);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(signal.reason);
          });
        })
      : Promise.resolve();
  const client = {
    quota: null,
    tokensUsed: 0,
    async batchRangeUsers(
      _p: string,
      asks: { startDate: string; endDate: string }[],
      signal?: AbortSignal,
    ) {
      await wait(signal);
      for (const a of asks) {
        client.tokensUsed += Math.round(5 + 0.65 * days(a.startDate, a.endDate));
        asked.push(`${a.startDate}..${a.endDate}`);
      }
      return Object.assign(
        asks.map(() => ({ users: 777, sessions: 900, incomplete: null })),
        { quota: null },
      );
    },
    async rangeUsers(
      _p: string,
      start: string,
      lastDay: string,
      _m: string,
      _f: unknown,
      signal?: AbortSignal,
    ) {
      await wait(signal);
      client.tokensUsed += Math.round(5 + 0.65 * days(start, lastDay));
      asked.push(`${start}..${lastDay}`);
      return { users: 777, sessions: 900, incomplete: null, quota: null };
    },
    async stepUsers(
      _p: string,
      start: string,
      lastDay: string,
      dimension: string,
      _m: string,
      _f: unknown,
      signal?: AbortSignal,
    ) {
      await wait(signal);
      client.tokensUsed += Math.round(5 + 0.65 * days(start, lastDay));
      asked.push(`${dimension} ${start}..${lastDay}`);
      return {
        users: new Map(),
        sessions: new Map(),
        incomplete: null,
        thresholded: false,
        quota: null,
      };
    },
  };
  return { client: client as unknown as Ga4Client & { tokensUsed: number }, asked };
}

describe.skipIf(!url)("GA4 page groups kept fresh after a today job", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const names = Array.from({ length: 8 }, (_, i) => `g${i}`);
  /** Asks the stats layer could not answer from a kept answer (asked live). */
  const live: string[] = [];
  /**
   * The stats layer's GA4 (a local fake), noting every page group ask not
   * answered from a kept answer (the whole site's are the site's own asks
   * ahead, not run here).
   */
  const counted = (): RangeVisitors => {
    const rv = ga4RangeVisitors({
      db,
      secretKey,
      now: () => NOW,
      createClient: () => fakeGa4().client,
    });
    return Object.assign(
      async (a: RangeVisitorsAsk) => {
        const r = await rv(a);
        if (a.filters.length && !("saved" in r && r.saved)) live.push(`${a.start}..${a.end}`);
        return r;
      },
      {
        steps: async (a: StepVisitorsAsk) => {
          const r = await (rv.steps as NonNullable<RangeVisitors["steps"]>)(a);
          if (a.filters.length && !("saved" in r && r.saved))
            live.push(`${a.step} ${a.start}..${a.end}`);
          return r;
        },
      },
    );
  };
  const ahead = (client: Ga4Client, at: Date, from?: string, serviceLevel?: string) =>
    askGroupVisitorsAhead({
      db,
      connectorId,
      config: ga4Config({
        propertyId: "1",
        timeZone: "America/New_York",
        ...(serviceLevel ? { serviceLevel } : {}),
      }),
      client,
      firstDay: FIRST,
      copied: [],
      now: () => at,
      timeLeft: () => true,
      log: () => {},
      ...(from ? { from } : { max: 5000 }),
    });
  /** A today job read New York's 25th and 26th again at `at`. */
  const todayJob = (at: Date) =>
    db
      .update(schema.totalsDays)
      .set({ readAt: at })
      .where(
        and(
          eq(schema.totalsDays.connectorId, connectorId),
          gte(schema.totalsDays.date, "2026-11-25"),
        ),
      );

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-group-fresh-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "Asia/Kolkata" })
      .returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "GA4",
      config: { propertyId: "1", timeZone: "America/New_York", currency: "USD", splitLimit: 0 },
      hostnames: ["site.com"],
    });
    connectorId = connector.id;
    const readAt = new Date(NOW.getTime() - 2 * 3_600_000);
    for (let date = FIRST; date <= "2026-11-26"; date = addDays(date, 1)) {
      await db
        .insert(schema.totalsDays)
        .values({ connectorId, date, visitors: 400, visits: 960, pageviews: 960, readAt, ...ZERO });
      // Two pages a group: its visitors on GA4's totals days are a range.
      await db.insert(schema.totalsBreakdowns).values(
        names.flatMap((n) =>
          ["a", "b"].map((p) => ({
            connectorId,
            date,
            kind: "page" as const,
            path: `/${n}/${p}`,
            pageKey: `/${n}/${p}`,
            title: p,
            visitors: 10,
            visits: 32,
            pageviews: 32,
            ...ZERO,
          })),
        ),
      );
      await db.insert(schema.totalsDayState).values(
        ["site", "page"].map((kind) => ({
          connectorId,
          period: "day" as const,
          start: date,
          kind,
          final: date < "2026-11-24",
        })),
      );
    }
    await db.insert(schema.syncState).values({
      connectorId,
      stream: "ga4_daily",
      cursor: new Date(NOW.getTime() - 40 * 60_000),
    });
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
    for (const n of names) {
      const { id } = await createGroup(db, projectId, n);
      await addRule(db, projectId, id, "starts_with", `/${n}`);
    }
  });
  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("refreshes every stale preset and day step of 8 groups after a today job: read exact, nothing asked live", async () => {
    // The daily job's run, then a today job reads New York's 25th and 26th again.
    const { client } = fakeGa4();
    await ahead(client, new Date(NOW.getTime() - 30 * 60_000));
    await todayJob(new Date(NOW.getTime() - 15 * 60_000));
    const presets: Preset[] = [
      "today",
      "yesterday",
      "last_7_days",
      "last_30_days",
      "this_month",
      "last_90_days",
      "all_time",
    ];
    const groups = await db.select().from(schema.pageGroups);
    const read = async () => {
      const notExact: string[] = [];
      for (const g of groups)
        for (const range of presets) {
          const o = await overview(
            { db, analytics, rangeVisitors: counted() },
            {
              projectId,
              range,
              compare: "previous",
              filters: [{ field: "group", values: [g.id] }],
              now: NOW,
            },
          );
          if (o.current.visitors === null || o.current.visitorsAtLeast !== undefined)
            notExact.push(`${g.name} ${range}`);
          if (o.previous && o.previous.visitorsAtLeast !== undefined)
            notExact.push(`${g.name} ${range} previous`);
        }
      return notExact;
    };
    // Before the today run's asks: the presets that hold those days are not exact.
    live.length = 0;
    expect((await read()).length).toBeGreaterThan(0);
    expect(live.length).toBeGreaterThan(0);

    // A 360 property (ten times the tokens): every one fits.
    const out = await ahead(client, NOW, "2026-11-25", "GOOGLE_ANALYTICS_360");
    expect(out.asked).toBeGreaterThanOrEqual(8 * 5);
    expect(out.asked).toBeLessThanOrEqual(GROUP_TODAY_MAX);
    live.length = 0;
    expect(await read()).toEqual([]);
    expect(live).toEqual([]);
    // The groups list too: every card exact, its chart's steps too, nothing asked live.
    for (const range of ["last_7_days", "last_30_days", "this_month"] as const) {
      const list = await groupCards(
        { db, analytics, rangeVisitors: counted() },
        { projectId, range, compare: "previous", now: NOW },
      );
      expect(list.groups).toHaveLength(8);
      for (const c of list.groups) {
        expect(c.visitors.value).not.toBeNull();
        expect(c.visitors.atLeast).toBeUndefined();
        expect(c.visitors.previousAtLeast).toBeUndefined();
        expect(c.series.every((p) => p.visitors !== null)).toBe(true);
      }
    }
    expect(live).toEqual([]);
  }, 60_000);

  it("keeps a today run within its share of GA4's tokens, and within GROUP_TODAY_MAX reports", async () => {
    // 50 groups: 42 more.
    for (let i = 8; i < 50; i++) {
      const { id } = await createGroup(db, projectId, `g${i}`);
      await addRule(db, projectId, id, "starts_with", `/g${i}`);
    }
    // A standard property, no quota answer yet: about 520 tokens a run.
    const budget = todayTokens(null, "GOOGLE_ANALYTICS_STANDARD", NOW);
    expect(budget).toBe(520);
    let at = new Date(NOW.getTime() + 15 * 60_000);
    await todayJob(new Date(at.getTime() - 60_000));
    const { client, asked } = fakeGa4();
    const out = await ahead(client, at, "2026-11-25");
    // Within the run's tokens (as GA4 counted them), most of them used.
    expect(client.tokensUsed).toBeLessThanOrEqual(budget);
    expect(client.tokensUsed).toBeGreaterThan(budget * 0.8);
    expect(out.asked).toBe(asked.length);
    // Every group's last 30 days (and the 30 before, for new groups) first,
    // as many as fit in two thirds of the tokens.
    const tier0 = (a: string) => a === "2026-10-28..2026-11-26" || a === "2026-09-28..2026-10-27";
    expect(asked.findIndex((a) => !tier0(a))).toBeGreaterThan(5);

    // A 360 property with cheap reports: the report cap, not the tokens.
    at = new Date(at.getTime() + 15 * 60_000);
    await todayJob(new Date(at.getTime() - 60_000));
    const cheap = fakeGa4();
    const many = await ahead(cheap.client, at, "2026-11-25", "GOOGLE_ANALYTICS_360");
    expect(many.asked).toBe(GROUP_TODAY_MAX);
    expect(cheap.asked).toHaveLength(GROUP_TODAY_MAX);
    // Back to 8 groups for the next test.
    await db.delete(schema.pageGroups).where(sql`name ~ '^g([89]|[1-4][0-9])$'`);
  });

  it("waits for a slow GA4 at most the list's time in all, and keeps the rest for the next view", async () => {
    await saveCredential(db, connectorId, projectId, encryptSecret(JSON.stringify(KEY), secretKey));
    await db.delete(schema.totalsRangeVisitors);
    await todayJob(new Date(NOW.getTime() - 15 * 60_000));
    // GA4 answers each request after 250 ms; the property's asks go one at a time.
    const slow = fakeGa4(250);
    const rangeVisitors = ga4RangeVisitors({
      db,
      secretKey,
      now: () => NOW,
      createClient: () => slow.client,
    });
    const started = Date.now();
    const first = await groupCards(
      { db, analytics, rangeVisitors },
      { projectId, compare: "previous", now: NOW, ga4Ms: 600 },
    );
    const took = Date.now() - started;
    expect(first.groups).toHaveLength(8);
    // Each group's visitors, compared period and chart steps: about 24
    // asks of 250 ms one after another (6 s); the list waited 600 ms for them.
    expect(took).toBeLessThan(2500);
    expect(first.groups.some((g) => g.visitors.atLeast)).toBe(true);
    // The asks went on and were kept: the next view reads them all.
    await rangeVisitors.settle();
    live.length = 0;
    const next = await groupCards(
      { db, analytics, rangeVisitors: counted() },
      { projectId, compare: "previous", now: NOW },
    );
    for (const c of next.groups) {
      expect(c.visitors.atLeast).toBeUndefined();
      expect(c.visitors.value).not.toBeNull();
    }
    expect(live).toEqual([]);
  }, 60_000);
});
