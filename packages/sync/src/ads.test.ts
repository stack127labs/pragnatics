// The shared ad network sync: the daily job
// reads the last 3 days again, the first copy goes back to the network's
// first day, pages are read per day, a "slow down" pauses, a refused key is
// marked. The network is a fake client in memory; the clients themselves are
// tested on saved answers in packages/connectors/src/ads/clients.test.ts.

import { randomBytes } from "node:crypto";
import {
  type AdClient,
  type AdClientOptions,
  type AdDay,
  type AdMetricsOutcome,
  type AdPage,
  type AdType,
  addDay,
  eachDay,
  HttpError,
} from "@pragnatics/connectors";
import { AD_METRICS_VERSION, encryptSecret } from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  type Database,
  linkConnector,
  resetDatabase,
  saveCredential,
  schema,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adsDue, dayFinal, networkDay, PAGE_RESTARTS, PAGE_TRIES, syncAds } from "./ads.ts";
import { ReportBusy, reportLock } from "./report-lock.ts";

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");

/** A network in memory: revenue per day, two pages per day with revenue. */
class FakeNetwork implements AdClient {
  type: AdType = "mediavine";
  requests = 0;
  cooldownRemainingMs = 0;
  revenue = new Map<string, string>();
  first: string | null = null;
  /** Throw this on the next call. */
  fail: unknown = null;
  pageCalls: string[] = [];
  /** Each page call: the day and the cursor it was asked with. */
  partCalls: [string, string | null][] = [];
  pageRows = 2;
  /** Rows per part of a day's pages (0: the whole day in one call). */
  partSize = 0;
  /** Runs on every page call (tests move the clock). */
  onPages = () => {};
  /** Each totals call: from and to. */
  dayCalls: [string, string][] = [];
  /** Runs on every totals call (tests move the clock). */
  onDays = () => {};
  /** Days the network lists only its top page for (as Mediavine does, has_more false). */
  topOnly = new Set<string>();
  /** Days whose pageviews have not arrived yet (Mediavine's are about two days late). */
  lateViews = new Set<string>();
  /** Catalog metrics on every day and page row (as a client that reads them gives). */
  metrics = false;
  /** What became of the optional metric groups, per totals and page call. */
  dayOutcome: AdMetricsOutcome | undefined = undefined;
  pageOutcome: AdMetricsOutcome | undefined = undefined;
  /** The options the sync built the client with. */
  options: AdClientOptions | undefined = undefined;
  /** The network gives no page rows (any more) for this account. */
  noPages = false;
  /** More small pages after the two (a big site's long tail). */
  extraPages = 0;
  /** Per day: times a part after the first answers that the list changed (`restart`). */
  restarts = new Map<string, number>();
  /** The network's count of a day's rows (`total`) is this many more than it lists. */
  countExtra: number | null = null;
  /** Days the network marks final (Mediavine's `finalized`). */
  final = new Set<string>();

  async sites() {
    return [{ id: "9367", name: "example.com", domain: "example.com" }];
  }
  async firstDay() {
    return this.first;
  }
  private call() {
    this.requests++;
    if (this.fail) {
      const error = this.fail;
      this.fail = null;
      throw error;
    }
  }
  async days(from: string, to: string) {
    this.call();
    this.dayCalls.push([from, to]);
    this.onDays();
    const rows: AdDay[] = eachDay(from, to).flatMap((date) => {
      const revenue = this.revenue.get(date);
      return revenue === undefined
        ? []
        : [
            {
              date,
              currency: "USD",
              revenue,
              impressions: revenue === "0" ? 0 : 100,
              clicks: null,
              pageviews: revenue === "0" || this.lateViews.has(date) ? 0 : 50,
              ...(this.metrics ? { metrics: { sessions: 40, adjustments: "-0.10" } } : {}),
              ...(this.final.has(date) ? { final: true } : {}),
            },
          ];
    });
    return { rows, rejected: [], metrics: this.dayOutcome };
  }
  async pages(date: string, maxRows: number, _signal?: AbortSignal, cursor?: string | null) {
    this.call();
    this.pageCalls.push(date);
    const restarts = this.restarts.get(date) ?? 0;
    if (cursor && restarts > 0) {
      this.restarts.set(date, restarts - 1);
      this.partCalls.push([date, cursor]);
      return { rows: [], rejected: [], capped: false, restart: true };
    }
    this.partCalls.push([date, cursor ?? null]);
    this.onPages();
    if (this.noPages)
      return { rows: [], rejected: [], capped: false, next: null, unavailable: true };
    const all: AdPage[] = [
      {
        date,
        page: "/a/",
        currency: "USD",
        revenue: "0.75",
        impressions: 60,
        clicks: null,
        pageviews: 30,
      },
      {
        date,
        page: "https://www.example.com/B?utm_source=x",
        currency: "USD",
        revenue: "0.5",
        impressions: 40,
        clicks: null,
        pageviews: 20,
      },
    ]
      .slice(0, this.topOnly.has(date) ? 1 : this.pageRows)
      .map((p) => (this.lateViews.has(date) ? { ...p, pageviews: 0 } : p))
      .map((p) => (this.metrics ? { ...p, metrics: { filled_impressions: 70 } } : p))
      .concat(
        Array.from({ length: this.extraPages }, (_, i) => ({
          date,
          page: `/tail/${i}`,
          currency: "USD",
          revenue: "0.001",
          impressions: 1,
          clicks: null,
          pageviews: 1,
        })),
      );
    const start = cursor ? Number(cursor) : 0;
    const end = this.partSize ? start + this.partSize : all.length;
    const part = all.slice(start, Math.min(end, start + maxRows));
    const more = end < all.length;
    return {
      rows: part,
      rejected: [{ sourceId: `fake:${date}`, reason: "test row", raw: { date } }].slice(
        0,
        date === "2026-11-30" && !cursor ? 1 : 0,
      ),
      capped: all.length - start > maxRows && part.length === maxRows,
      next: more && part.length < maxRows ? String(end) : null,
      ...(this.countExtra === null ? {} : { total: all.length + this.countExtra }),
      metrics: this.pageOutcome,
    };
  }
}

describe.skipIf(!url)("ad network sync", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";
  let connectorId = "";
  let network: FakeNetwork;
  // 2026-12-04 15:00 UTC is 10:00 in New York: Mediavine's today is 2026-12-04.
  let now = new Date("2026-12-04T15:00:00Z");
  const run = (extra: Partial<Parameters<typeof syncAds>[2]> = {}) =>
    syncAds(conn, connectorId, {
      trigger: "manual",
      deadline: new Date(now.getTime() + 3_600_000),
      secretKey,
      now: () => now,
      createAdClient: (_type, _config, _secret, options) => {
        network.options = options;
        return network;
      },
      ...extra,
    });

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
    now = new Date("2026-12-04T15:00:00Z");
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    projectId = project?.id as string;
    const made = await addTestConnector(
      db,
      projectId,
      {
        type: "mediavine",
        name: "Site Mediavine",
        config: { siteId: "9367", domain: "example.com", pageLimit: 5000 },
        hostnames: ["example.com"],
      },
      encryptSecret(JSON.stringify({ token: "mv_pat_test" }), secretKey),
    );
    connectorId = made.id;
    network = new FakeNetwork();
    // Revenue from 2026-09-01 to 2026-12-03; the network's first day is 2026-08-20.
    for (const d of eachDay("2026-09-01", "2026-12-03")) network.revenue.set(d, "1.25");
    network.revenue.set("2026-10-15", "0");
    network.first = "2026-08-20";
  });

  it("gives the client the connector's own report and a database lock for it", async () => {
    let given: AdClientOptions | undefined;
    const outcome = await run({
      createAdClient: (_type, _config, _secret, options) => {
        given = options;
        return network;
      },
    });
    expect(outcome.status).toBe("success");
    expect(given?.reportKey).toBe(connectorId);
    // The lock is the database's: taken by the run's client, refused to another caller meanwhile.
    const lock = given?.lockReport as NonNullable<AdClientOptions["lockReport"]>;
    const other = reportLock(db, { waitMs: 0 });
    await lock("Pragnatics: revenue per day test", async () => {
      await expect(
        other("Pragnatics: revenue per day test", async () => "never"),
      ).rejects.toBeInstanceOf(ReportBusy);
    });
    expect(await other("Pragnatics: revenue per day test", async () => "free")).toBe("free");
  });

  it("knows the network's today in its own time zone", () => {
    expect(networkDay("America/New_York", new Date("2026-12-04T03:00:00Z"))).toBe("2026-12-03");
    expect(networkDay(null, new Date("2026-12-04T03:00:00Z"))).toBe("2026-12-04");
  });

  it("copies the history to the network's first day, then reads only recent days", async () => {
    expect(await adsDue(db, connectorId, now)).toEqual({
      daily: true,
      history: true,
      reread: false,
      retryAt: null,
    });
    const first = await run();
    expect(first.status).toBe("success");
    if (first.status !== "success") return;
    expect(first.stats.ads).toMatchObject({ daily: true, historyFinished: true, historyLeft: 0 });
    // Every day from the network's first day to yesterday is read.
    const [state] = await db.execute<{
      n: number;
      first: string;
      last: string;
      fresh: string[];
    }>(sql`
      select count(*)::int as n, min(date)::text as first, max(date)::text as last,
        array_agg(date::text order by date) filter (where state = 'fresh') as fresh
      from ad_day_state where connector_id = ${connectorId}`);
    expect(state).toMatchObject({
      n: eachDay("2026-08-20", "2026-12-03").length,
      first: "2026-08-20",
      last: "2026-12-03",
    });
    // Mediavine without its final flag (AD_FINAL): every day until 45 days
    // after its month's end is fresh, its totals read again tomorrow. 30
    // September's margin ended on 14 November, so October is the oldest.
    expect(state?.fresh).toEqual(eachDay("2026-10-01", "2026-12-03"));
    // Days the network has no row for keep no row, and revenue is exact.
    const [sum] = await db.execute<{ revenue: string; days: number }>(sql`
      select sum(revenue)::text as revenue, count(*)::int as days from ad_daily where connector_id = ${connectorId}`);
    const daysWithRevenue = eachDay("2026-09-01", "2026-12-03").length;
    expect(sum?.days).toBe(daysWithRevenue);
    expect(sum?.revenue).toBe(String(1.25 * (daysWithRevenue - 1)));
    // Pages are read for days with revenue, not for empty days, and get page keys.
    expect(network.pageCalls).not.toContain("2026-10-15");
    expect(network.pageCalls).not.toContain("2026-08-25");
    const keys = await db.execute<{ key: string }>(sql`
      select distinct page_key as key from ad_pages where connector_id = ${connectorId} order by 1`);
    expect(keys.map((k) => k.key)).toEqual(["/a", "/b"]);
    const [pending] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state where connector_id = ${connectorId} and not pages`);
    expect(pending?.n).toBe(0);
    // A row the network sent that could not be read is set aside.
    const rejects = await db
      .select()
      .from(schema.syncRejects)
      .where(eq(schema.syncRejects.connectorId, connectorId));
    expect(rejects.map((r) => [r.kind, r.sourceId])).toEqual([["ads", "fake:2026-11-30"]]);

    // The next day: the pages of the last fresh 3 days and the new day are read
    // again; the totals of every day not final yet too, nothing older.
    now = new Date("2026-12-05T15:00:00Z");
    network.revenue.set("2026-12-02", "2.5");
    network.revenue.set("2026-12-04", "3");
    // Month-close changes: an October day still changes, a September day is final.
    network.revenue.set("2026-10-20", "1.10");
    network.revenue.set("2026-09-20", "9");
    network.pageCalls = [];
    network.dayCalls = [];
    expect(await adsDue(db, connectorId, now)).toMatchObject({ daily: true, history: false });
    const second = await run();
    expect(second.status).toBe("success");
    expect(network.pageCalls.sort()).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
      "2026-12-04",
    ]);
    const [changed] = await db.execute<{ revenue: string }>(sql`
      select revenue::text from ad_daily where connector_id = ${connectorId} and date = '2026-12-02'`);
    expect(changed?.revenue).toBe("2.5");
    expect(network.dayCalls).toEqual([["2026-10-01", "2026-12-04"]]);
    const kept = await db.execute<{ date: string; revenue: string }>(sql`
      select date::text, revenue::text from ad_daily where connector_id = ${connectorId}
        and date in ('2026-09-20', '2026-10-20') order by date`);
    expect(kept).toEqual([
      { date: "2026-09-20", revenue: "1.25" },
      { date: "2026-10-20", revenue: "1.10" },
    ]);
    const fresh = await db.execute<{ date: string }>(sql`
      select date::text from ad_day_state where connector_id = ${connectorId} and state = 'fresh' order by date`);
    expect(fresh.map((f) => f.date)).toEqual(eachDay("2026-10-01", "2026-12-04"));
    // Not due again the same day.
    expect((await adsDue(db, connectorId, now)).daily).toBe(false);
  });

  it("reads a day's totals again until the network marks it final or its month closes", async () => {
    // Mediavine marks every day up to 2026-11-25 final; later days are not yet.
    for (const d of eachDay("2026-08-20", "2026-11-25")) network.final.add(d);
    expect((await run()).status).toBe("success");
    const fresh = async () =>
      (
        await db.execute<{ date: string }>(sql`
          select date::text from ad_day_state where connector_id = ${connectorId} and state = 'fresh' order by date`)
      ).map((f) => f.date);
    expect(await fresh()).toEqual(eachDay("2026-11-26", "2026-12-03"));
    // The next day reads totals from the oldest day not final, pages for the last days only.
    now = new Date("2026-12-05T15:00:00Z");
    network.revenue.set("2026-11-27", "4");
    network.revenue.set("2026-11-20", "4");
    network.final.add("2026-11-26");
    network.dayCalls = [];
    network.pageCalls = [];
    expect((await run()).status).toBe("success");
    expect(network.dayCalls).toEqual([["2026-11-26", "2026-12-04"]]);
    // (2026-12-04 has no revenue: no page call.)
    expect(network.pageCalls.sort()).toEqual(["2026-12-01", "2026-12-02", "2026-12-03"]);
    const [late] = await db.execute<{ revenue: string }>(sql`
      select revenue::text from ad_daily where connector_id = ${connectorId} and date = '2026-11-27'`);
    expect(late?.revenue).toBe("4");
    expect(await fresh()).toEqual(eachDay("2026-11-27", "2026-12-04"));
    // A day the network never marks final stops 45 days after its month's end.
    expect(dayFinal("mediavine", "2026-11-27", "2027-01-14", undefined)).toBe(false);
    expect(dayFinal("mediavine", "2026-11-27", "2027-01-15", undefined)).toBe(true);
    expect(dayFinal("adsense", "2026-11-27", "2026-12-20", { final: true })).toBe(false);
    expect(dayFinal("adsense", "2026-11-30", "2027-01-15", undefined)).toBe(true);
    // The last 3 days are never final, even when the network says so.
    expect(dayFinal("mediavine", "2026-12-02", "2026-12-05", { final: true })).toBe(false);
    expect(dayFinal("mediavine", "2026-12-01", "2026-12-05", { final: true })).toBe(true);
  });

  it("removes a day's row when the network takes it back", async () => {
    await run();
    now = new Date("2026-12-05T15:00:00Z");
    network.revenue.delete("2026-12-03");
    await run();
    const rows = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_daily where connector_id = ${connectorId} and date = '2026-12-03'`);
    expect(rows[0]?.n).toBe(0);
  });

  it("marks days whose pages hit the page limit", async () => {
    await db
      .update(schema.connectors)
      .set({ config: { siteId: "9367", pageLimit: 1 } })
      .where(eq(schema.connectors.id, connectorId));
    const result = await run();
    expect(result.status).toBe("success");
    const [capped] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state where connector_id = ${connectorId} and pages_capped`);
    expect(capped?.n).toBeGreaterThan(0);
    // A capped day is said by its own flag, not as partial.
    const [partial] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state where connector_id = ${connectorId} and pages_partial`);
    expect(partial?.n).toBe(0);
  });

  it("reads every page of a big day to the end with the default page limit", async () => {
    // No pageLimit set: the default, only a safety limit.
    await db
      .update(schema.connectors)
      .set({ config: { siteId: "9367", domain: "example.com" } })
      .where(eq(schema.connectors.id, connectorId));
    // Two days of 6,002 pages (past the old default of 5,000), 1,000 a part.
    network.revenue = new Map([
      ["2026-12-02", "7.25"],
      ["2026-12-03", "7.25"],
    ]);
    network.first = "2026-12-02";
    network.extraPages = 6000;
    network.partSize = 1000;
    const result = await run();
    expect(result.status).toBe("success");
    const days = await db.execute<{
      date: string;
      pages: number;
      revenue: string;
      capped: boolean;
      partial: boolean;
    }>(sql`
      select s.date::text, (select count(*)::int from ad_pages p
          where p.connector_id = s.connector_id and p.date = s.date) as pages,
        (select sum(p.revenue)::text from ad_pages p
          where p.connector_id = s.connector_id and p.date = s.date) as revenue,
        s.pages_capped as capped, s.pages_partial as partial
      from ad_day_state s where s.connector_id = ${connectorId} and s.date >= '2026-12-02'
      order by s.date`);
    expect(days).toEqual(
      ["2026-12-02", "2026-12-03"].map((date) => ({
        date,
        pages: 6002,
        revenue: "7.250",
        capped: false,
        partial: false,
      })),
    );
    // 7 parts a day, each asked from the place the one before ended; read
    // twice (the confirm read: two whole reads gave the same list).
    const parts = network.partCalls.filter(([d]) => d === "2026-12-03").map(([, c]) => c);
    const once = [null, ...Array.from({ length: 6 }, (_, i) => String((i + 1) * 1000))];
    expect(parts).toEqual([...once, ...once]);
    // The site's totals are the network's day totals, whatever the pages.
    const [total] = await db.execute<{ revenue: string }>(sql`
      select sum(revenue)::text as revenue from ad_daily where connector_id = ${connectorId}`);
    expect(total?.revenue).toBe("14.50");
  }, 60_000);

  /** Two days of 32 pages, 10 a part. */
  const bigDays = () => {
    network.revenue = new Map([
      ["2026-12-02", "1.28"],
      ["2026-12-03", "1.28"],
    ]);
    network.first = "2026-12-02";
    network.extraPages = 30;
    network.partSize = 10;
  };
  const dayPages = async () =>
    await db.execute<{
      date: string;
      pages: boolean;
      rows: number;
      capped: boolean;
      limit: number | null;
      cursor: string | null;
      next: number;
    }>(sql`
      select s.date::text, s.pages, (select count(*)::int from ad_pages p
          where p.connector_id = s.connector_id and p.date = s.date) as rows,
        s.pages_capped as capped, s.pages_limit as limit, s.pages_cursor as cursor,
        (select count(*)::int from ad_pages_next n
          where n.connector_id = s.connector_id and n.date = s.date) as next
      from ad_day_state s where s.connector_id = ${connectorId} and s.date >= '2026-12-02'
      order by s.date`);

  it("reads a day's pages again from the start when the network's list changed between parts", async () => {
    bigDays();
    network.restarts.set("2026-12-03", 1);
    const result = await run();
    expect(result.status).toBe("success");
    // The second part found the list changed: the day started again, went on
    // to the end, and was read once more to confirm it.
    expect(network.partCalls.filter(([d]) => d === "2026-12-03").map(([, c]) => c)).toEqual([
      null,
      "10",
      null,
      "10",
      "20",
      "30",
      null,
      "10",
      "20",
      "30",
    ]);
    expect((await dayPages()).map((d) => [d.date, d.pages, d.rows, d.capped, d.next])).toEqual([
      ["2026-12-02", true, 32, false, 0],
      ["2026-12-03", true, 32, false, 0],
    ]);
  });

  it("keeps a day as incomplete when its list keeps changing, and reads it again later", async () => {
    bigDays();
    network.restarts.set("2026-12-03", 1000);
    const first = await run();
    // The run finishes: the day is kept, marked incomplete, never complete.
    expect(first).toMatchObject({ status: "success", stats: { ads: { incompleteDays: 1 } } });
    // PAGE_RESTARTS reads in the whole run (the daily job's), not again by the first copy.
    expect(network.partCalls.filter(([d, c]) => d === "2026-12-03" && c !== null)).toHaveLength(
      PAGE_RESTARTS,
    );
    const incomplete = async () =>
      await db.execute<{ date: string; incomplete: boolean; tries: number }>(sql`
        select date::text, pages_incomplete as incomplete, pages_tries as tries
        from ad_day_state where connector_id = ${connectorId} and date >= '2026-12-02' order by date`);
    // No page rows stored before: the part read is kept.
    expect((await dayPages()).map((d) => [d.date, d.pages, d.rows, d.cursor, d.next])).toEqual([
      ["2026-12-02", true, 32, null, 0],
      ["2026-12-03", true, 10, null, 0],
    ]);
    expect(await incomplete()).toEqual([
      { date: "2026-12-02", incomplete: false, tries: 0 },
      { date: "2026-12-03", incomplete: true, tries: 1 },
    ]);
    // Not again at once: an hour later.
    expect(await adsDue(db, connectorId, now)).toMatchObject({ daily: false, reread: false });
    now = new Date(now.getTime() + 61 * 60_000);
    expect((await adsDue(db, connectorId, now)).reread).toBe(true);
    // Still changing: one more try, and the wait doubles.
    network.partCalls = [];
    expect((await run()).status).toBe("success");
    expect(network.partCalls.filter(([, c]) => c !== null)).toHaveLength(PAGE_RESTARTS);
    expect((await incomplete())[1]).toMatchObject({ incomplete: true, tries: 2 });
    // The stored rows (a read's whole first part) stay: the new parts were no more whole.
    expect((await dayPages())[1]).toMatchObject({ rows: 10 });
    now = new Date(now.getTime() + 61 * 60_000);
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
    now = new Date(now.getTime() + 60 * 60_000);
    expect((await adsDue(db, connectorId, now)).reread).toBe(true);
    // The list settles: read whole, complete again.
    network.restarts.clear();
    expect((await run()).status).toBe("success");
    expect((await dayPages()).map((d) => [d.date, d.pages, d.rows, d.capped])).toEqual([
      ["2026-12-02", true, 32, false],
      ["2026-12-03", true, 32, false],
    ]);
    expect((await incomplete())[1]).toMatchObject({ incomplete: false, tries: 0 });
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
  });

  it("gives a day up after PAGE_TRIES incomplete reads, and never marks it complete", async () => {
    bigDays();
    network.restarts.set("2026-12-03", 100_000);
    for (let i = 0; i < PAGE_TRIES; i++) {
      expect((await run()).status).toBe("success");
      now = new Date(now.getTime() + 25 * 3_600_000);
    }
    const [day] = await db.execute<{ incomplete: boolean; tries: number }>(sql`
      select pages_incomplete as incomplete, pages_tries as tries from ad_day_state
      where connector_id = ${connectorId} and date = '2026-12-03'`);
    expect(day).toEqual({ incomplete: true, tries: PAGE_TRIES });
    // No more tries of its own (the daily job, new metrics or a raised limit still read it).
    network.partCalls = [];
    const due = await adsDue(db, connectorId, now);
    expect(due.reread).toBe(false);
  });

  it("reads a day again when it read fewer pages than the network counts, then keeps it incomplete", async () => {
    bigDays();
    network.countExtra = 1;
    expect((await run()).status).toBe("success");
    // Each read of 4 parts failed the end-of-day check: PAGE_RESTARTS reads, then incomplete.
    expect(network.partCalls.filter(([d, c]) => d === "2026-12-03" && c === null)).toHaveLength(
      PAGE_RESTARTS,
    );
    const [day] = await db.execute<{ incomplete: boolean; rows: number }>(sql`
      select pages_incomplete as incomplete, (select count(*)::int from ad_pages p
        where p.connector_id = s.connector_id and p.date = s.date) as rows
      from ad_day_state s where connector_id = ${connectorId} and date = '2026-12-03'`);
    // The whole list read is kept, marked incomplete.
    expect(day).toEqual({ incomplete: true, rows: 32 });
    // As many as it counts (rows set aside count too): complete.
    network.countExtra = 0;
    now = new Date(now.getTime() + 61 * 60_000);
    expect((await run()).status).toBe("success");
    const [after] = await db.execute<{ incomplete: boolean }>(sql`
      select pages_incomplete as incomplete from ad_day_state
      where connector_id = ${connectorId} and date = '2026-12-03'`);
    expect(after?.incomplete).toBe(false);
  });

  it("reads days capped by a lower page limit again once the limit is raised, once", async () => {
    bigDays();
    const setLimit = (pageLimit: number) =>
      db
        .update(schema.connectors)
        .set({ config: { siteId: "9367", domain: "example.com", pageLimit } })
        .where(eq(schema.connectors.id, connectorId));
    await setLimit(10);
    expect((await run()).status).toBe("success");
    expect((await dayPages()).map((d) => [d.rows, d.capped, d.limit])).toEqual([
      [10, true, 10],
      [10, true, 10],
    ]);
    // The same limit: nothing to read again.
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
    // Raised: the capped days are read again (the daily job is not due), to the end.
    await setLimit(1000);
    expect((await adsDue(db, connectorId, now)).reread).toBe(true);
    network.partCalls = [];
    const again = await run();
    expect(again).toMatchObject({ status: "success", stats: { ads: { rereadFinished: true } } });
    // Only the capped days were read: the daily job was not due.
    expect(again.status !== "skipped" && again.stats.ads?.daily).toBeUndefined();
    // 4 parts a day, read twice (the confirm read).
    expect(network.partCalls.map(([d]) => d)).toEqual([
      ...Array(8).fill("2026-12-03"),
      ...Array(8).fill("2026-12-02"),
    ]);
    expect((await dayPages()).map((d) => [d.rows, d.capped, d.limit])).toEqual([
      [32, false, null],
      [32, false, null],
    ]);
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
  });

  const partialDays = async () =>
    (
      await db.execute<{ date: string }>(sql`
        select date::text from ad_day_state
        where connector_id = ${connectorId} and pages_partial order by date`)
    ).map((r) => r.date);

  it("marks a day partial when its pages add up to less than its revenue, by revenue only", async () => {
    // As Mediavine on 2026-12-01 (live): only its top pages, has_more false,
    // pages $12.41 of the day's $19.67. Here: the top page, 0.75 of 1.25.
    network.topOnly = new Set(["2026-11-20", "2026-12-02"]);
    // The newest days have no pageviews yet (day and pages): revenue decides.
    network.lateViews = new Set(["2026-12-02", "2026-12-03"]);
    // Pages 1.25 of 1.255: rounding, not partial.
    network.revenue.set("2026-11-21", "1.255");
    expect((await run()).status).toBe("success");
    expect(await partialDays()).toEqual(["2026-11-20", "2026-12-02"]);
    // The next day the network lists all of 2026-12-02's pages: no longer partial.
    now = new Date("2026-12-05T15:00:00Z");
    network.topOnly.delete("2026-12-02");
    expect((await run()).status).toBe("success");
    expect(await partialDays()).toEqual(["2026-11-20"]);
  });

  it("stores every row as the network sends it: leading all-zero days kept, missing days not made up", async () => {
    // Mediavine sends all-zero rows for every day before the site joined
    // (live: 821 days); here 2026-08-20 to 2026-08-31, but no row for 2026-08-25.
    for (const d of eachDay("2026-08-20", "2026-08-31")) network.revenue.set(d, "0");
    network.revenue.delete("2026-08-25");
    expect((await run()).status).toBe("success");
    const rows = await db.execute<{ date: string; revenue: string }>(sql`
      select date::text as date, revenue::text from ad_daily
      where connector_id = ${connectorId} and date < '2026-09-01' order by date`);
    expect(rows.map((r) => r.date)).toEqual(
      eachDay("2026-08-20", "2026-08-31").filter((d) => d !== "2026-08-25"),
    );
    expect(new Set(rows.map((r) => r.revenue))).toEqual(new Set(["0"]));
    // Every day is read; no pages asked for days without revenue.
    const [state] = await db.execute<{ n: number; waiting: number }>(sql`
      select count(*)::int as n,
        count(*) filter (where not pages or pages_cursor is not null)::int as waiting
      from ad_day_state where connector_id = ${connectorId}`);
    expect(state).toEqual({ n: eachDay("2026-08-20", "2026-12-03").length, waiting: 0 });
    expect(network.pageCalls.filter((d) => d < "2026-09-01")).toEqual([]);
  });

  it("pauses for 15 minutes when the network says slow down, keeping what is done", async () => {
    network.fail = new HttpError("Mediavine failed: HTTP 429", 429, null);
    const result = await run();
    expect(result.status).toBe("partial");
    if (result.status !== "partial") return;
    expect(result.stats.propertiesRetryAt).toBe(
      new Date(now.getTime() + 15 * 60_000).toISOString(),
    );
    const due = await adsDue(db, connectorId, now);
    expect(due.retryAt?.toISOString()).toBe(result.stats.propertiesRetryAt);
  });

  it("marks a refused key and fails for good when no key works", async () => {
    network.fail = new HttpError("Mediavine /v1/me failed: HTTP 401", 401, null);
    const result = await run();
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.permanent).toBe(true);
    expect(result.error).toContain("No key works");
    const [key] = await db
      .select()
      .from(schema.connectorCredentials)
      .where(eq(schema.connectorCredentials.connectorId, connectorId));
    expect(key?.lastError).toMatch(/401/);
  });

  it("stops at the time limit and goes on in the next run", async () => {
    const result = await run({ deadline: new Date(now.getTime() - 1) });
    expect(result.status).toBe("partial");
    const done = await run();
    expect(done.status).toBe("success");
    const [state] = await db.execute<{ first: string }>(sql`
      select min(date)::text as first from ad_day_state where connector_id = ${connectorId}`);
    expect(state?.first).toBe("2026-08-20");
    expect(addDay("2026-08-20", 1)).toBe("2026-08-21");
  });

  /** The first copy done, then the next day with each page call taking a minute. */
  const nextDaySlowPages = async () => {
    expect((await run()).status).toBe("success");
    now = new Date("2026-12-05T15:00:00Z");
    network.revenue.set("2026-12-04", "3");
    network.pageCalls = [];
    network.partCalls = [];
    network.onPages = () => {
      now = new Date(now.getTime() + 60_000);
    };
  };
  const cursorOf = async (stream: string) =>
    (
      await db.execute<{ cursor: string | null }>(sql`
        select cursor::text from sync_state where connector_id = ${connectorId} and stream = ${stream}`)
    )[0]?.cursor ?? null;

  it("goes on with the daily job where the last run stopped", async () => {
    await nextDaySlowPages();
    // 2 minutes a run, 1 minute a day of pages: two days a run, newest first.
    const budget = () => ({ deadline: new Date(now.getTime() + 120_000) });
    const first = await run(budget());
    expect(first.status).toBe("partial");
    expect(network.pageCalls).toEqual(["2026-12-04", "2026-12-03"]);
    expect(await cursorOf("ads_daily_pages")).not.toBeNull();
    expect((await adsDue(db, connectorId, now)).daily).toBe(true);
    network.pageCalls = [];
    const second = await run(budget());
    expect(second.status).toBe("success");
    // The days read before are not read again; the job ends with the rest.
    expect(network.pageCalls).toEqual(["2026-12-02", "2026-12-01"]);
    expect(await cursorOf("ads_daily_pages")).toBeNull();
    expect((await adsDue(db, connectorId, now)).daily).toBe(false);
    const [waiting] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state where connector_id = ${connectorId} and not pages`);
    expect(waiting?.n).toBe(0);
  });

  it("reads a day bigger than a run in parts, over several runs", async () => {
    await nextDaySlowPages();
    network.partSize = 1;
    // One part a run: each run ends after a minute, inside the newest day.
    const budget = () => ({ deadline: new Date(now.getTime() + 60_000) });
    expect((await run(budget())).status).toBe("partial");
    expect(network.partCalls).toEqual([["2026-12-04", null]]);
    const [state] = await db.execute<{ pages: boolean; cursor: string | null }>(sql`
      select pages, pages_cursor as cursor from ad_day_state
      where connector_id = ${connectorId} and date = '2026-12-04'`);
    expect(state).toEqual({ pages: false, cursor: "1" });
    expect((await run(budget())).status).toBe("partial");
    // The second run goes on inside the day, from the network's place.
    expect(network.partCalls).toEqual([
      ["2026-12-04", null],
      ["2026-12-04", "1"],
    ]);
    const rows = async () =>
      (
        await db.execute<{ page: string }>(sql`
          select page from ad_pages where connector_id = ${connectorId} and date = '2026-12-04' order by page`)
      ).map((r) => r.page);
    // A whole read in parts is not stored before a second whole read
    // confirms it: the third run begins the confirm read, which keeps the
    // first read's digest though the run stopped between the two.
    expect(await rows()).toEqual([]);
    expect((await run(budget())).status).toBe("partial");
    expect(await rows()).toEqual([]);
    expect((await run(budget())).status).toBe("partial");
    expect(network.partCalls).toEqual([
      ["2026-12-04", null],
      ["2026-12-04", "1"],
      ["2026-12-04", null],
      ["2026-12-04", "1"],
    ]);
    expect(await rows()).toEqual(["/a/", "https://www.example.com/B?utm_source=x"]);
    // Each day left: two parts, read twice (the confirm read), a part a run.
    for (let i = 0; i < 20 && (await run(budget())).status === "partial"; i++);
    expect(await cursorOf("ads_daily_pages")).toBeNull();
    const [left] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state
      where connector_id = ${connectorId} and (not pages or pages_cursor is not null)`);
    expect(left?.n).toBe(0);
  });

  it("goes on through the totals of a long daily job, a 90-day call a run", async () => {
    expect((await run()).status).toBe("success");
    // Half a year later: the daily job runs from 2026-10-01 (the oldest fresh
    // day: October was not past its month-close margin) to 2027-05-31, three
    // totals calls. Each totals call takes a
    // minute and a run has 30 seconds: one call a run.
    now = new Date("2027-06-01T15:00:00Z");
    network.dayCalls = [];
    network.onDays = () => {
      now = new Date(now.getTime() + 60_000);
    };
    const budget = () => ({ deadline: new Date(now.getTime() + 30_000) });
    const calls: [string, string][][] = [];
    for (let i = 0; i < 4; i++) {
      network.dayCalls = [];
      const result = await run(budget());
      calls.push(network.dayCalls);
      if (i < 3) {
        expect(result.status).toBe("partial");
        expect(await cursorOf("ads_daily_pages")).not.toBeNull();
      } else expect(result.status).toBe("success");
    }
    // Newest first, each 90 days read once, never the same call again; the
    // last run only reads pages.
    expect(calls).toEqual([
      [["2027-03-30", "2027-05-31"]],
      [["2026-12-30", "2027-03-29"]],
      [["2026-10-01", "2026-12-29"]],
      [],
    ]);
    expect(await cursorOf("ads_daily_pages")).toBeNull();
    const [state] = await db.execute<{ n: number; waiting: number }>(sql`
      select count(*)::int as n, count(*) filter (where not pages)::int as waiting
      from ad_day_state where connector_id = ${connectorId} and date >= '2026-12-01'`);
    expect(state).toEqual({ n: eachDay("2026-12-01", "2027-05-31").length, waiting: 0 });
  });

  it("is due at once with a forced daily job a run left unfinished", async () => {
    expect((await run()).status).toBe("success");
    // An hour later, a forced run (CLI) stops inside its pages.
    now = new Date(now.getTime() + 3_600_000);
    network.onPages = () => {
      now = new Date(now.getTime() + 60_000);
    };
    network.partSize = 1;
    const forced = await run({ force: true, deadline: new Date(now.getTime() + 60_000) });
    expect(forced.status).toBe("partial");
    expect(await cursorOf("ads_daily_pages")).not.toBeNull();
    const [cut] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state
      where connector_id = ${connectorId} and pages_cursor is not null`);
    expect(cut?.n).toBe(1);
    // The last daily job finished an hour ago, but this one is not done.
    expect(await adsDue(db, connectorId, now)).toEqual({
      daily: true,
      history: false,
      reread: false,
      retryAt: null,
    });
    // A failed run's wait still comes first.
    network.fail = new HttpError("Mediavine failed: HTTP 500", 500, null);
    expect((await run()).status).toBe("failed");
    expect((await adsDue(db, connectorId, now)).daily).toBe(false);
    now = new Date(now.getTime() + 16 * 60_000);
    expect((await adsDue(db, connectorId, now)).daily).toBe(true);
    // And the network's "slow down" wait.
    network.fail = new HttpError("Mediavine failed: HTTP 429", 429, null);
    expect((await run()).status).toBe("partial");
    expect(await adsDue(db, connectorId, now)).toMatchObject({ daily: false, history: false });
    now = new Date(now.getTime() + 16 * 60_000);
    expect((await adsDue(db, connectorId, now)).daily).toBe(true);
    // The worker's run then finishes the job.
    network.onPages = () => {};
    expect((await run()).status).toBe("success");
    expect(await cursorOf("ads_daily_pages")).toBeNull();
    expect((await adsDue(db, connectorId, now)).daily).toBe(false);
  });

  it("treats Raptive's 404 for the site as a refused key and tries the next key", async () => {
    await db
      .update(schema.connectors)
      .set({ type: "raptive", config: { siteId: "site_123" } })
      .where(eq(schema.connectors.id, connectorId));
    network.type = "raptive";
    const [other] = await db.insert(schema.projects).values({ name: "Other" }).returning();
    await linkConnector(db, other?.id as string, connectorId);
    await saveCredential(
      db,
      connectorId,
      other?.id as string,
      encryptSecret(JSON.stringify({ clientId: "b", clientSecret: "b" }), secretKey),
    );
    network.fail = new HttpError(
      "Raptive /creator-api/v1/sites/site_123/earnings failed: HTTP 404",
      404,
    );
    const result = await run();
    expect(result.status).toBe("success");
    const keys = await db
      .select({ lastError: schema.connectorCredentials.lastError })
      .from(schema.connectorCredentials)
      .where(eq(schema.connectorCredentials.connectorId, connectorId));
    expect(keys.map((k) => k.lastError).filter(Boolean)).toEqual([
      expect.stringMatching(/404.*cannot see the site/),
    ]);
    expect(keys).toHaveLength(2);
  });

  it("does not treat another network's 404 as a refused key", async () => {
    network.fail = new HttpError("Mediavine /v1/site-reports/9367/earnings failed: HTTP 404", 404);
    const result = await run();
    expect(result.status).toBe("failed");
    if (result.status !== "failed") return;
    expect(result.error).not.toContain("No key works");
  });

  it("copies totals only for a network without page rows, a week per call for Sovrn", async () => {
    await db
      .update(schema.connectors)
      .set({ type: "sovrn", config: { siteId: "example.com", pageLimit: 5000 } })
      .where(eq(schema.connectors.id, connectorId));
    network.type = "sovrn";
    network.first = null;
    now = new Date("2026-12-04T15:00:00Z");
    const result = await run();
    expect(result.status).toBe("success");
    if (result.status !== "success") return;
    expect(result.stats.ads).toMatchObject({ daily: true, historyFinished: true });
    // No page call at all, and no day waits for pages that never come.
    expect(network.pageCalls).toEqual([]);
    // Totals in calls of at most 7 days (Sovrn answers one day per request).
    expect(network.dayCalls.length).toBeGreaterThan(0);
    for (const [a, b] of network.dayCalls) expect(eachDay(a, b).length).toBeLessThanOrEqual(7);
    // Sovrn's first copy goes back 2 years (730 days), in UTC days.
    const [state] = await db.execute<{ n: number; last: string }>(sql`
      select count(*)::int as n, max(date)::text as last from ad_day_state where connector_id = ${connectorId}`);
    expect(state).toMatchObject({ n: 730, last: "2026-12-03" });
    const [sum] = await db.execute<{ days: number }>(sql`
      select count(*)::int as days from ad_daily where connector_id = ${connectorId}`);
    expect(sum?.days).toBe(eachDay("2026-09-01", "2026-12-03").length);
    expect((await adsDue(db, connectorId, now)).history).toBe(false);
  });

  it("stores every catalog metric a network gives with its day and page rows", async () => {
    network.metrics = true;
    expect((await run()).status).toBe("success");
    const [day] = await db.execute<{ metrics: Record<string, unknown> }>(sql`
      select metrics from ad_daily where connector_id = ${connectorId} and date = '2026-12-01'`);
    expect(day?.metrics).toEqual({ sessions: 40, adjustments: "-0.10" });
    const [page] = await db.execute<{ metrics: Record<string, unknown> }>(sql`
      select metrics from ad_pages where connector_id = ${connectorId} and date = '2026-12-01'
      and page = '/a/'`);
    expect(page?.metrics).toEqual({ filled_impressions: 70 });
    // Every day read is marked with the catalog version: nothing to read again.
    const [old] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state
      where connector_id = ${connectorId} and metrics_version < ${AD_METRICS_VERSION}`);
    expect(old?.n).toBe(0);
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
  });

  it("reads days stored before new metrics again once, totals then pages, and never loops", async () => {
    // A connector whose history was copied before the catalog's metrics.
    expect((await run()).status).toBe("success");
    await db.execute(sql`update ad_day_state set metrics_version = 0, pages_metrics_version = 0
      where connector_id = ${connectorId} and date between '2026-11-01' and '2026-11-20'`);
    // A day the network no longer gives keeps its stored row (never removed).
    network.revenue.delete("2026-11-05");
    // A day past the network's 3 years: marked, never asked.
    await db.execute(sql`insert into ad_day_state (connector_id, date, state, pages)
      values (${connectorId}, '2023-01-02', 'final', true)`);
    network.metrics = true;
    network.dayCalls = [];
    network.pageCalls = [];
    now = new Date("2026-12-04T16:00:00Z");
    expect(await adsDue(db, connectorId, now)).toMatchObject({ daily: false, reread: true });
    const result = await run();
    expect(result.status).toBe("success");
    if (result.status !== "success") return;
    expect(result.stats.ads).toMatchObject({ rereadFinished: true, rereadLeft: 0 });
    // Only the old days, in one call (they are in a row), and their pages.
    expect(network.dayCalls).toEqual([["2026-11-01", "2026-11-20"]]);
    const [past] = await db.execute<{ v: number; p: number }>(sql`
      select metrics_version as v, pages_metrics_version as p from ad_day_state
      where connector_id = ${connectorId} and date = '2023-01-02'`);
    expect(past).toEqual({ v: AD_METRICS_VERSION, p: AD_METRICS_VERSION });
    expect([...new Set(network.pageCalls)].sort()).toEqual(
      eachDay("2026-11-01", "2026-11-20").filter((d) => d !== "2026-11-05"),
    );
    const [kept] = await db.execute<{ revenue: string; metrics: Record<string, unknown> }>(sql`
      select revenue::text, metrics from ad_daily where connector_id = ${connectorId} and date = '2026-11-05'`);
    expect(kept).toEqual({ revenue: "1.25", metrics: {} });
    const [got] = await db.execute<{ metrics: Record<string, unknown> }>(sql`
      select metrics from ad_daily where connector_id = ${connectorId} and date = '2026-11-06'`);
    expect(got?.metrics).toEqual({ sessions: 40, adjustments: "-0.10" });
    const [page] = await db.execute<{ metrics: Record<string, unknown> }>(sql`
      select metrics from ad_pages where connector_id = ${connectorId} and date = '2026-11-06'
      and page = '/a/'`);
    expect(page?.metrics).toEqual({ filled_impressions: 70 });
    // Done: no day is read again, also the one the network gave no row for.
    expect(await adsDue(db, connectorId, now)).toMatchObject({ reread: false });
    network.dayCalls = [];
    network.pageCalls = [];
    now = new Date("2026-12-04T17:00:00Z");
    await run();
    expect(network.dayCalls).toEqual([]);
    expect(network.pageCalls).toEqual([]);
  });

  it("goes on with a re-read's pages in the next run", async () => {
    expect((await run()).status).toBe("success");
    await db.execute(sql`update ad_day_state set metrics_version = 0, pages_metrics_version = 0
      where connector_id = ${connectorId} and date between '2026-11-01' and '2026-11-10'`);
    network.metrics = true;
    network.pageCalls = [];
    now = new Date("2026-12-04T16:00:00Z");
    // Out of time after the totals and two days of pages.
    let calls = 0;
    network.onPages = () => {
      if (++calls === 2) now = new Date("2026-12-04T17:30:00Z");
    };
    const first = await run({ deadline: new Date("2026-12-04T17:00:00Z") });
    expect(first.status).toBe("partial");
    // The totals are read; the page rows keep their own (old) version until they are read too.
    expect(await adsDue(db, connectorId, now)).toMatchObject({ reread: true });
    const [pendingPages] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state where connector_id = ${connectorId}
        and metrics_version = ${AD_METRICS_VERSION} and pages_metrics_version < ${AD_METRICS_VERSION}`);
    expect(pendingPages?.n).toBeGreaterThan(0);
    network.onPages = () => {};
    const second = await run();
    expect(second.status).toBe("success");
    expect([...new Set(network.pageCalls)].length).toBe(10);
    expect(await adsDue(db, connectorId, now)).toMatchObject({ reread: false });
  });

  it("marks old days without a call for a network with no catalog metrics", async () => {
    await db
      .update(schema.connectors)
      .set({ type: "sovrn", config: { siteId: "example.com", pageLimit: 5000 } })
      .where(eq(schema.connectors.id, connectorId));
    network.type = "sovrn";
    network.first = null;
    expect((await run()).status).toBe("success");
    await db.execute(
      sql`update ad_day_state set metrics_version = 0, pages_metrics_version = 0
        where connector_id = ${connectorId}`,
    );
    network.dayCalls = [];
    now = new Date("2026-12-04T16:00:00Z");
    const result = await run();
    expect(result.status).toBe("success");
    expect(network.dayCalls).toEqual([]);
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
  });
  /** Revenue and metrics of one stored day, and its state. */
  const dayOf = async (date: string) => {
    const [row] = await db.execute<{
      metrics: Record<string, unknown>;
      v: number;
      pv: number;
      tries: number;
    }>(sql`
      select d.metrics, s.metrics_version as v, s.pages_metrics_version as pv,
        s.metrics_tries as tries
      from ad_day_state s left join ad_daily d on d.connector_id = s.connector_id and d.date = s.date
      where s.connector_id = ${connectorId} and s.date = ${date}::date`);
    return row;
  };

  it("keeps a day's metrics pending when a group fails, reads it again an hour later, at most 5 times", async () => {
    network.metrics = true;
    expect((await run()).status).toBe("success");
    await db.execute(sql`update ad_day_state set metrics_version = 0
      where connector_id = ${connectorId} and date between '2026-11-01' and '2026-11-02'`);
    // The network now gives a new metric, but one group fails (a server error).
    network.metrics = false;
    network.dayOutcome = { failed: ["days:video"] };
    network.dayCalls = [];
    now = new Date("2026-12-04T16:00:00Z");
    const first = await run();
    expect(first.status).toBe("success");
    expect(network.dayCalls).toEqual([["2026-11-01", "2026-11-02"]]);
    // Not marked read: one try counted; the old metrics stay where the new read has none.
    expect(await dayOf("2026-11-02")).toMatchObject({
      v: 0,
      tries: 1,
      metrics: { sessions: 40, adjustments: "-0.10" },
    });
    // Not read again within the hour, so a run can't loop on it.
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
    for (let i = 2; i <= 6; i++) {
      now = new Date(now.getTime() + 61 * 60_000);
      network.dayCalls = [];
      await run();
      expect(network.dayCalls.length > 0).toBe(i <= 5);
    }
    // After 5 tries the day is left as it is: never read again for this catalog.
    expect(await dayOf("2026-11-02")).toMatchObject({ v: 0, tries: 5 });
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
    // When the group comes, the day is read in full: marked.
    await db.execute(sql`update ad_day_state set metrics_tries = 0
      where connector_id = ${connectorId} and date between '2026-11-01' and '2026-11-02'`);
    network.dayOutcome = undefined;
    now = new Date(now.getTime() + 61 * 60_000);
    await run();
    expect(await dayOf("2026-11-02")).toMatchObject({ v: AD_METRICS_VERSION });
  });

  it("records a group the network refused and never asks it again for this catalog", async () => {
    network.dayOutcome = { unsupported: ["days:spam"] };
    expect((await run()).status).toBe("success");
    // A refusal is not a failure: the days are read in full.
    expect(await dayOf("2026-12-01")).toMatchObject({ v: AD_METRICS_VERSION, tries: 0 });
    const groups = await db.execute<{ group: string; version: number }>(sql`
      select "group", version from ad_metric_groups where connector_id = ${connectorId}`);
    expect(groups).toEqual([{ group: "days:spam", version: AD_METRICS_VERSION }]);
    network.dayOutcome = undefined;
    now = new Date("2026-12-05T15:00:00Z");
    await run();
    expect(network.options?.skipMetricGroups).toEqual(["days:spam"]);
    // A group refused for an older catalog is asked again.
    await db.execute(sql`update ad_metric_groups set version = ${AD_METRICS_VERSION - 1}`);
    now = new Date("2026-12-06T15:00:00Z");
    await run();
    expect(network.options?.skipMetricGroups).toEqual([]);
  });

  it("keeps a day's stored page rows until its new page list is read in full", async () => {
    network.metrics = true;
    expect((await run()).status).toBe("success");
    const pagesOf = async (date: string) =>
      db.execute<{ page: string; revenue: string; metrics: Record<string, unknown> }>(sql`
        select page, revenue::text, metrics from ad_pages
        where connector_id = ${connectorId} and date = ${date}::date order by page`);
    const before = await pagesOf("2026-11-06");
    expect(before).toHaveLength(2);
    await db.execute(sql`update ad_day_state set pages_metrics_version = 0
      where connector_id = ${connectorId} and date = '2026-11-06'`);
    // The re-read stops after the first part (one row a part).
    network.partSize = 1;
    network.metrics = false;
    network.pageOutcome = { failed: ["pages:video"] };
    now = new Date("2026-12-04T16:00:00Z");
    network.onPages = () => {
      now = new Date("2026-12-04T17:30:00Z");
    };
    expect((await run({ deadline: new Date("2026-12-04T17:00:00Z") })).status).toBe("partial");
    // Mid-read: the stored rows are all still there, revenue and metrics.
    expect(await pagesOf("2026-11-06")).toEqual(before);
    // The network fails on the next part: still all there.
    network.onPages = () => {};
    network.fail = new HttpError("GET /pages failed: HTTP 500", 500);
    now = new Date("2026-12-04T19:00:00Z");
    await run();
    expect(await pagesOf("2026-11-06")).toEqual(before);
    // The read finishes: the new list replaces the stored one; a failed group
    // keeps each page's old metrics, and the day's page metrics stay pending.
    now = new Date("2026-12-04T21:00:00Z");
    await run();
    const after = await pagesOf("2026-11-06");
    expect(after.map((r) => [r.page, r.revenue])).toEqual(before.map((r) => [r.page, r.revenue]));
    expect(after[0]?.metrics).toEqual({ filled_impressions: 70 });
    expect(await dayOf("2026-11-06")).toMatchObject({ pv: 0, tries: 1 });
    const [next] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_pages_next where connector_id = ${connectorId}`);
    expect(next?.n).toBe(0);
  });

  /** The page rows staged for a re-read of one day (or all), and the days with a place kept. */
  const staged = async (date?: string) => {
    const [next] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_pages_next where connector_id = ${connectorId}
        ${date ? sql`and date = ${date}::date` : sql``}`);
    const [cursors] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_day_state where connector_id = ${connectorId}
        and (pages_cursor is not null or pages_metrics_failed)
        ${date ? sql`and date = ${date}::date` : sql``}`);
    return { next: next?.n ?? 0, cursors: cursors?.n ?? 0 };
  };
  /** A page read stopped after its first part: one row staged, the network's place kept. */
  const stagedRead = async (date: string) => {
    await db.execute(sql`
      update ad_day_state set pages_cursor = '1', pages_metrics_failed = true
      where connector_id = ${connectorId} and date = ${date}::date`);
    await db.execute(sql`
      insert into ad_pages_next (connector_id, date, page, page_key, currency, revenue)
      values (${connectorId}, ${date}::date, '/staged', '/staged', 'USD', 9)`);
  };

  it("reads a day's pages again from the first part when its place has no parts read before it", async () => {
    // A read begun before migration 0031 wrote its first part straight to
    // ad_pages (/a/ $2 here) and kept the network's place; ad_pages_next is empty.
    expect((await run()).status).toBe("success");
    await db.execute(sql`
      update ad_day_state set pages_metrics_version = 0, pages_cursor = '1'
      where connector_id = ${connectorId} and date = '2026-11-06'`);
    await db.execute(sql`
      update ad_pages set revenue = 2 where connector_id = ${connectorId} and date = '2026-11-06'
        and page = '/a/'`);
    network.partSize = 1;
    network.partCalls = [];
    now = new Date("2026-12-04T16:00:00Z");
    expect((await run()).status).toBe("success");
    // Read from the first part, not from the stored place: no page is lost
    // (twice: the confirm read).
    expect(network.partCalls).toEqual([
      ["2026-11-06", null],
      ["2026-11-06", "1"],
      ["2026-11-06", null],
      ["2026-11-06", "1"],
    ]);
    const rows = await db.execute<{ page: string; revenue: string }>(sql`
      select page, revenue::text from ad_pages
      where connector_id = ${connectorId} and date = '2026-11-06' order by page`);
    expect(rows).toEqual([
      { page: "/a/", revenue: "0.75" },
      { page: "https://www.example.com/B?utm_source=x", revenue: "0.5" },
    ]);
    expect(await staged()).toEqual({ next: 0, cursors: 0 });
  });

  it("reads a recent day again an hour after its nightly re-read came without some metrics", async () => {
    network.metrics = true;
    expect((await run()).status).toBe("success");
    expect(await dayOf("2026-12-03")).toMatchObject({
      v: AD_METRICS_VERSION,
      pv: AD_METRICS_VERSION,
    });
    // The next night's re-read of the last 3 days: a group fails, totals and pages.
    network.metrics = false;
    network.dayOutcome = { failed: ["days:video"] };
    network.pageOutcome = { failed: ["pages:video"] };
    now = new Date("2026-12-05T15:00:00Z");
    expect((await run()).status).toBe("success");
    // Marked as not read in full (also counted as pending in answers), the old metrics kept.
    const day = await dayOf("2026-12-03");
    expect(day?.v).toBeLessThan(AD_METRICS_VERSION);
    expect(day?.pv).toBeLessThan(AD_METRICS_VERSION);
    expect(day).toMatchObject({ tries: 2, metrics: { sessions: 40, adjustments: "-0.10" } });
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
    // An hour later it is read again; with the groups back, in full.
    now = new Date(now.getTime() + 61 * 60_000);
    expect((await adsDue(db, connectorId, now)).reread).toBe(true);
    network.metrics = true;
    network.dayOutcome = undefined;
    network.pageOutcome = undefined;
    network.dayCalls = [];
    network.partCalls = [];
    expect((await run()).status).toBe("success");
    // The days of the night's re-read: totals of every day not final yet, pages
    // of the last fresh days (2026-12-04 has no revenue: no page call).
    expect(network.dayCalls).toEqual([["2026-10-01", "2026-12-04"]]);
    expect(network.partCalls.map(([d]) => d).sort()).toEqual([
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
    ]);
    expect(await dayOf("2026-12-03")).toMatchObject({
      v: AD_METRICS_VERSION,
      pv: AD_METRICS_VERSION,
    });
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
  });

  it("reads a recent day whose metrics keep failing at most 5 times, an hour apart", async () => {
    expect((await run()).status).toBe("success");
    network.dayOutcome = { failed: ["days:video"] };
    now = new Date("2026-12-05T15:00:00Z");
    expect((await run()).status).toBe("success");
    let reads = 1;
    for (let i = 0; i < 10; i++) {
      now = new Date(now.getTime() + 30 * 60_000);
      // Never twice within the hour.
      expect((await adsDue(db, connectorId, now)).reread).toBe(false);
      now = new Date(now.getTime() + 31 * 60_000);
      network.dayCalls = [];
      await run();
      if (network.dayCalls.some(([a, b]) => a <= "2026-12-03" && b >= "2026-12-03")) reads++;
    }
    expect(reads).toBe(5);
    expect(await dayOf("2026-12-03")).toMatchObject({ tries: 5 });
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
  });

  it("drops an unfinished page read when the network gives no page rows", async () => {
    expect((await run()).status).toBe("success");
    await stagedRead("2026-12-03");
    await db.execute(sql`update ad_day_state set pages = false
      where connector_id = ${connectorId} and date = '2026-12-03'`);
    network.noPages = true;
    now = new Date("2026-12-05T15:00:00Z");
    expect((await run()).status).toBe("success");
    expect(await staged()).toEqual({ next: 0, cursors: 0 });
    // The stored page rows stay.
    const [kept] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_pages where connector_id = ${connectorId} and date = '2026-12-03'`);
    expect(kept?.n).toBe(2);
  });

  it("drops a re-read's unfinished page read when the network gives no page rows", async () => {
    expect((await run()).status).toBe("success");
    await db.execute(sql`update ad_day_state set pages_metrics_version = 0
      where connector_id = ${connectorId} and date in ('2026-11-06', '2026-11-07')`);
    await stagedRead("2026-11-06");
    await stagedRead("2026-11-07");
    network.noPages = true;
    now = new Date("2026-12-04T16:00:00Z");
    expect((await run()).status).toBe("success");
    expect(await staged()).toEqual({ next: 0, cursors: 0 });
    expect((await adsDue(db, connectorId, now)).reread).toBe(false);
  });

  it("drops an unfinished page read when pages are turned off", async () => {
    expect((await run()).status).toBe("success");
    await stagedRead("2026-12-02");
    await db
      .update(schema.connectors)
      .set({ config: { siteId: "9367", domain: "example.com", pageLimit: 0 } })
      .where(eq(schema.connectors.id, connectorId));
    now = new Date("2026-12-05T15:00:00Z");
    expect((await run()).status).toBe("success");
    expect(await staged()).toEqual({ next: 0, cursors: 0 });
  });

  it("drops an unfinished page read of a day past the network's history", async () => {
    expect((await run()).status).toBe("success");
    await db.execute(sql`insert into ad_day_state (connector_id, date, state, pages)
      values (${connectorId}, '2023-01-02', 'final', true)`);
    await stagedRead("2023-01-02");
    // A recent read in progress stays.
    await stagedRead("2026-11-06");
    now = new Date("2026-12-04T16:00:00Z");
    expect((await run()).status).toBe("success");
    expect(await staged("2023-01-02")).toEqual({ next: 0, cursors: 0 });
    expect(await staged("2026-11-06")).toEqual({ next: 1, cursors: 1 });
  });
});
