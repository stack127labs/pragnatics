// A day's page list that changes while the sync reads it in parts (the
// end-of-day check). No network keeps
// a snapshot, so the real clients of Ezoic, Freestar, Raptive and Mediavine
// read a list in memory that tests change between parts, and the sync must
// end every read either complete and right (the stored rows are the list as
// it is now) or marked incomplete: never complete with rows missing. Each
// network's transport is replaced; nothing goes over the network.

import { randomBytes } from "node:crypto";
import {
  type AdClient,
  type AdType,
  EzoicClient,
  FreestarClient,
  HttpError,
  MediavineClient,
  RaptiveClient,
} from "@pragnatics/connectors";
import { encryptSecret } from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  type Database,
  linkConnector,
  resetDatabase,
  saveCredential,
  schema,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DAY_SHARE, minorDigits, PAGE_RESTARTS, syncAds, tolerance } from "./ads.ts";

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const DAY = "2026-12-03";

/** One page of the day: revenue as exact decimal text, impressions a count. */
type Row = { revenue: string; impressions: number };

/** The day's page list, as the network has it right now. */
class DayList {
  rows = new Map<string, Row>();
  /** Page calls so far (the first is 1). */
  calls = 0;
  /** Runs before each page call is answered, with its number: tests change the list here. */
  before: (call: number) => void = () => {};
  /** Revenue the day has beyond its pages (a network whose pages don't add up to the site's). */
  extra = 0;
  /** At most this many rows in one answer of Mediavine (it pages by its own cursor). */
  cap = 50;

  constructor(n: number, revenue: (i: number) => number = (i) => 1000 - i) {
    for (let i = 0; i < n; i++)
      this.rows.set(`/p${String(i).padStart(6, "0")}`, {
        revenue: String(revenue(i)),
        impressions: 10,
      });
  }
  pageCall() {
    this.calls++;
    this.before(this.calls);
  }
  /** Most revenue first, then page. */
  byRevenue() {
    return [...this.rows].sort(
      ([a, x], [b, y]) => Number(y.revenue) - Number(x.revenue) || (a < b ? -1 : a > b ? 1 : 0),
    );
  }
  byPage() {
    return [...this.rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
  total() {
    let revenue = this.extra;
    let impressions = 0;
    for (const r of this.rows.values()) {
      revenue += Number(r.revenue);
      impressions += r.impressions;
    }
    return { revenue: String(revenue), impressions };
  }
}

type Patched = Record<string, unknown>;

/**
 * Ezoic's /columns and /query, answered from the list (pages by page, or by
 * revenue when capped): `limit` rows from `offset`, with `total_rows`, as
 * Ezoic answers (the client's own rules read them).
 */
function ezoic(list: DayList): AdClient {
  const c = new EzoicClient({ apiKey: "test-key-not-real", domainId: "1" });
  const p = c as unknown as Patched;
  p.columns = async () => ({
    day: "report_day",
    revenue: "revenue",
    pageviews: null,
    impressions: "impressions",
    sessions: null,
    page: "page",
    currency: "USD",
  });
  p.call = async (
    _method: string,
    _path: string,
    body: {
      dimensions: string[];
      date_range: { start_date: string; end_date: string };
      limit: number;
      offset: number;
      sort: { column: string }[];
    },
  ) => {
    if (body.dimensions[0] === "report_day") {
      const { start_date: from, end_date: to } = body.date_range;
      const rows = from <= DAY && DAY <= to ? [{ report_day: DAY, ...list.total() }] : [];
      return { rows, total_rows: rows.length };
    }
    list.pageCall();
    const sorted = body.sort[0]?.column === "page" ? list.byPage() : list.byRevenue();
    const rows = sorted
      .slice(body.offset, body.offset + body.limit)
      .map(([page, r]) => ({ page, ...r }));
    return { rows, total_rows: sorted.length };
  };
  return c;
}

/** Freestar's /load, answered from the list (pages by URL, or by revenue when capped), `limit` rows from `offset`. */
function freestar(list: DayList): AdClient {
  const c = new FreestarClient({
    token: "test-token-not-real",
    siteId: "example.com",
    currency: "USD",
  });
  const U = "NdrUrl";
  const D = "NdrWebCombinedWithPageviews";
  (c as unknown as Patched).query = async (q: {
    dimensions?: string[];
    measures?: string[];
    order?: Record<string, string>;
    limit: number;
    offset?: number;
  }) => {
    if (q.dimensions?.includes(`${U}.clean_url`)) {
      list.pageCall();
      const byUrl = Object.keys(q.order ?? {})[0] === `${U}.clean_url`;
      const sorted = byUrl ? list.byPage() : list.byRevenue();
      const from = q.offset ?? 0;
      const rows = sorted.slice(from, from + q.limit).map(([page, r]) => ({
        [`${U}.clean_url`]: page,
        [`${U}.record_date`]: DAY,
        [`${U}.net_revenue`]: r.revenue,
        [`${U}.impressions`]: r.impressions,
      }));
      return { rows, total: sorted.length };
    }
    if (q.dimensions?.length === 1 && q.dimensions[0] === `${U}.record_date`)
      return { rows: [{ [`${U}.record_date`]: DAY }], total: 1 };
    if (q.measures?.includes(`${D}.net_revenue`)) {
      const t = list.total();
      return {
        rows: [
          {
            [`${D}.record_date`]: DAY,
            [`${D}.net_revenue`]: t.revenue,
            [`${D}.impressions`]: t.impressions,
            [`${D}.pageviews`]: 0,
          },
        ],
        total: 1,
      };
    }
    // Optional metric groups: no rows.
    return { rows: [], total: 0 };
  };
  return c;
}

/** Raptive's earnings and its page list (most revenue first, page[number] and page[size]). */
function raptive(list: DayList): AdClient {
  const c = new RaptiveClient({
    clientId: "test-client",
    clientSecret: "test-secret-not-real",
    siteId: "site_1",
  });
  (c as unknown as Patched).get = async (path: string, q: URLSearchParams) => {
    if (path.endsWith("/earnings") && !path.includes("/video/")) {
      const t = list.total();
      const inRange = (q.get("startDate") ?? "") <= DAY && DAY <= (q.get("endDate") ?? "");
      return { data: inRange ? [{ date: DAY, earnings: t.revenue, pageviews: 0 }] : [] };
    }
    if (path.includes("/video/")) return { data: [] };
    if (path.endsWith("/date-bounds")) return { data: {} };
    list.pageCall();
    const size = Number(q.get("page[size]"));
    const number = Number(q.get("page[number]"));
    const sorted = list.byRevenue();
    const from = (number - 1) * size;
    return {
      data: sorted.slice(from, from + size).map(([pageUrl, r]) => ({
        pageUrl,
        earnings: r.revenue,
        impressions: r.impressions,
        pageviews: 0,
      })),
      meta: { page: { next: from + size < sorted.length ? number + 1 : null } },
    };
  };
  return c;
}

/** Mediavine's earnings and its page list (an opaque cursor: here an offset into the revenue order). */
function mediavine(list: DayList): AdClient {
  const c = new MediavineClient({ token: "test-token-not-real", siteId: "9367" });
  (c as unknown as Patched).get = async (path: string, q: URLSearchParams) => {
    if (path.endsWith("/earnings")) {
      const t = list.total();
      const inRange = (q.get("start_date") ?? "") <= DAY && DAY <= (q.get("end_date") ?? "");
      return {
        data: inRange
          ? [
              {
                date_et: DAY,
                net_revenue: t.revenue,
                paid_impressions: t.impressions,
                pageviews: 0,
              },
            ]
          : [],
      };
    }
    list.pageCall();
    const sorted = list.byRevenue();
    const from = Number(q.get("cursor") ?? 0);
    const to = from + Math.min(Number(q.get("limit")), list.cap);
    return {
      data: sorted.slice(from, to).map(([path, r]) => ({
        path,
        net_revenue: r.revenue,
        paid_impressions: r.impressions,
        pageviews: 0,
      })),
      pagination: {
        has_more: to < sorted.length,
        next_cursor: to < sorted.length ? String(to) : null,
      },
    };
  };
  return c;
}

const NETWORKS = {
  ezoic: { make: ezoic, config: { domainId: "1" } },
  freestar: { make: freestar, config: { siteId: "example.com", currency: "USD" } },
  raptive: { make: raptive, config: { siteId: "site_1" } },
  mediavine: { make: mediavine, config: { siteId: "9367" } },
} satisfies Partial<Record<AdType, { make: (l: DayList) => AdClient; config: object }>>;

describe.skipIf(!url)("ad page reads while the network's list changes", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";
  let connectorId = "";
  let client: AdClient;
  const now = new Date("2026-12-04T15:00:00Z");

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
    projectId = project?.id as string;
  });

  /** A connector of this network reading `list`; its first copy is marked done, so a run is its daily job. */
  async function connect(type: keyof typeof NETWORKS, list: DayList) {
    const n = NETWORKS[type];
    const made = await addTestConnector(
      db,
      projectId,
      { type, name: type, config: n.config, hostnames: ["example.com"] },
      encryptSecret(
        JSON.stringify({ token: "x", apiKey: "x", clientId: "x", clientSecret: "x" }),
        secretKey,
      ),
    );
    connectorId = made.id;
    client = n.make(list);
    await db
      .insert(schema.syncState)
      .values({ connectorId, stream: "ads_history", cursor: now, updatedAt: now });
  }
  const run = () =>
    syncAds(conn, connectorId, {
      trigger: "manual",
      deadline: new Date(now.getTime() + 3_600_000),
      secretKey,
      now: () => now,
      createAdClient: () => client,
    });
  /** A run of one hour on a clock the test moves (`clock.at`), from `clock.at` now. */
  const clock = { at: now };
  const runTimed = () =>
    syncAds(conn, connectorId, {
      trigger: "manual",
      deadline: new Date(clock.at.getTime() + 3_600_000),
      secretKey,
      now: () => clock.at,
      force: true,
      createAdClient: () => client,
    });
  const later = (ms: number) => {
    clock.at = new Date(clock.at.getTime() + ms);
  };
  const MIN = 60_000;
  /** A run's stats (none for a skipped run). */
  const statsOf = (out: Awaited<ReturnType<typeof run>>) =>
    out.status === "skipped" ? undefined : out.stats;

  /** The day's stored page rows, page → revenue. */
  async function stored() {
    const rows = await db.execute<{ page: string; revenue: string }>(sql`
      select page, revenue::text from ad_pages
      where connector_id = ${connectorId} and date = ${DAY}::date order by page`);
    return new Map(rows.map((r) => [r.page, String(Number(r.revenue))]));
  }
  async function dayState() {
    const [s] = await db.execute<{ pages: boolean; incomplete: boolean; partial: boolean }>(sql`
      select pages, pages_incomplete as incomplete, pages_partial as partial from ad_day_state
      where connector_id = ${connectorId} and date = ${DAY}::date`);
    return s;
  }
  /** Complete and right: the stored rows are the list as it is now. */
  async function expectRight(list: DayList) {
    expect(await dayState()).toMatchObject({ pages: true, incomplete: false });
    const want = new Map([...list.rows].map(([p, r]) => [p, String(Number(r.revenue))]));
    expect(await stored()).toEqual(want);
  }

  /** The list's page number `n` (as DayList names them). */
  const pageOf = (n: number) => `/p${String(n).padStart(6, "0")}`;

  it("Raptive: two pages trade places across a part's end (the row at the end stays): read again, right", async () => {
    const list = new DayList(501);
    // After the first part: /p0000 (read) and /p0500 (not read) swap revenue.
    list.before = (call) => {
      if (call !== 2) return;
      const a = list.rows.get(pageOf(0)) as Row;
      const b = list.rows.get(pageOf(500)) as Row;
      list.rows.set(pageOf(0), b);
      list.rows.set(pageOf(500), a);
    };
    await connect("raptive", list);
    expect((await run()).status).toBe("success");
    await expectRight(list);
    // Read three times: the second part brought /p0000 again, then a whole
    // read and its confirm read.
    expect(list.calls).toBe(6);
  });

  it("Raptive: the page after the last read moves to the top between parts: read again, right", async () => {
    const list = new DayList(501);
    list.before = (call) => {
      if (call === 2) list.rows.set(pageOf(500), { revenue: "5000", impressions: 10 });
    };
    await connect("raptive", list);
    expect((await run()).status).toBe("success");
    await expectRight(list);
  });

  it("Raptive: a page read is removed between parts (nothing comes twice): the totals catch it", async () => {
    const list = new DayList(501);
    list.before = (call) => {
      if (call === 2) list.rows.delete(pageOf(10));
    };
    await connect("raptive", list);
    expect((await run()).status).toBe("success");
    await expectRight(list);
    expect((await stored()).has(pageOf(10))).toBe(false);
  });

  for (const type of ["raptive", "mediavine"] as const) {
    it(`${type}: pages that never add up to the site's revenue pass when nothing moved, a read and its confirm read`, async () => {
      const list = new DayList(type === "raptive" ? 1201 : 120);
      // Raptive says its pages can differ from the site total by about 1%;
      // Mediavine lists only its top pages.
      list.extra = Number(list.total().revenue) / 100;
      await connect(type, list);
      expect((await run()).status).toBe("success");
      await expectRight(list);
      // 3 parts (Raptive 500 rows, Mediavine 50), read twice: the confirm read.
      expect(list.calls).toBe(6);
    });
  }

  it("a page rule change between a read and its confirm read is no change of the list", async () => {
    // Raptive, 2 parts; the first run ends after its first whole read, then
    // the page rules change: the confirm read builds other page keys.
    const list = new DayList(501);
    list.rows.set("/About-Us", { revenue: "5000", impressions: 10 });
    list.before = (call) => {
      if (call === 2) later(3_600_000);
    };
    await connect("raptive", list);
    clock.at = now;
    await runTimed();
    expect(list.calls).toBe(2);
    // The read's digest is saved for its confirm read; then the rules change.
    const [check] = await db.execute<{ first: unknown }>(sql`
      select pages_check -> 'first' as first from ad_day_state
      where connector_id = ${connectorId} and date = ${DAY}::date`);
    expect(check?.first).toMatchObject({ rows: 502 });
    await db.execute(sql`update connectors set lowercase_paths = false where id = ${connectorId}`);
    clock.at = now;
    expect((await runTimed()).status).toBe("success");
    await expectRight(list);
    // The confirm read agrees: no third whole read.
    expect(list.calls).toBe(4);
    const [row] = await db.execute<{ k: string }>(sql`
      select page_key as k from ad_pages where connector_id = ${connectorId} and page = '/About-Us'`);
    expect(row?.k).toBe("/About-Us");
  });

  it("a day read in one part has no confirm read: one page call", async () => {
    const list = new DayList(40);
    await connect("raptive", list);
    expect((await run()).status).toBe("success");
    await expectRight(list);
    expect(list.calls).toBe(1);
  });

  // The review's four silent misses: the day's totals stay fixed while the
  // list changes (as a network whose site totals come from elsewhere), so
  // no total can tell. The confirm read must.
  const SIZES = { raptive: 501, mediavine: 120, ezoic: 100_001, freestar: 50_001 } as const;
  for (const type of ["raptive", "mediavine", "ezoic", "freestar"] as const) {
    it(`${type}: a page read removed (and for ${type === "ezoic" || type === "freestar" ? "this network one added" : "this network none added"}) while the site's totals stay fixed: never complete and wrong`, async () => {
      const list = new DayList(SIZES[type], () => 1);
      const fixed = list.total();
      list.total = () => fixed;
      list.before = (call) => {
        if (call !== 2) return;
        list.rows.delete(pageOf(0));
        // Ezoic and Freestar: the place stays where it was; the new page earns more.
        if (type === "ezoic" || type === "freestar")
          list.rows.set("/a-new", { revenue: "3", impressions: 10 });
      };
      await connect(type, list);
      expect((await run()).status).toBe("success");
      // The list is still after the change: a whole read and its confirm
      // read agree, and the stored rows are the list as it is now.
      await expectRight(list);
      expect((await stored()).has(pageOf(0))).toBe(false);
    }, 240_000);
  }

  it("a list that changes between every two whole reads is kept as incomplete, never complete", async () => {
    // Raptive, 501 rows in 2 parts; the totals stay fixed, so only the
    // confirm read can see it: each whole read gets one more page at the end.
    const list = new DayList(501, () => 2);
    const fixed = list.total();
    list.total = () => fixed;
    let n = 0;
    list.before = (call) => {
      if (call % 2 === 1 && call > 1)
        list.rows.set(`/z-new${n++}`, { revenue: "1", impressions: 1 });
    };
    await connect("raptive", list);
    const result = await run();
    expect(result).toMatchObject({ status: "success", stats: { ads: { incompleteDays: 1 } } });
    expect(await dayState()).toMatchObject({ pages: true, incomplete: true });
    // A first whole read, then PAGE_RESTARTS reads that each differ from the one before.
    expect(list.calls).toBe(2 * (PAGE_RESTARTS + 1));
  });

  it("Raptive: a list that changes on every part is kept as incomplete, never complete", async () => {
    const list = new DayList(501);
    let n = 0;
    list.before = (call) => {
      if (call % 2 === 0) list.rows.set(`/new${n++}`, { revenue: "9999", impressions: 10 });
    };
    await connect("raptive", list);
    const result = await run();
    expect(result).toMatchObject({ status: "success", stats: { ads: { incompleteDays: 1 } } });
    expect(await dayState()).toMatchObject({ pages: true, incomplete: true });
    // PAGE_RESTARTS reads of 2 parts each, in this run.
    expect(list.calls).toBe(2 * PAGE_RESTARTS);
  });

  // One more page than one query gives (Ezoic 100,000, Freestar 50,000): two parts.
  const ROWS = { ezoic: 100_001, freestar: 50_001 } as const;
  for (const type of ["ezoic", "freestar"] as const) {
    it(`${type}: a page read is removed and another added before the place reached: the totals catch it`, async () => {
      const list = new DayList(ROWS[type], () => 1);
      list.before = (call) => {
        if (call !== 2) return;
        // As the review's case, but the new page earns what any new page
        // does, its own amount: the place's row is the same, so is the count.
        list.rows.delete(pageOf(0));
        list.rows.set("/a-new", { revenue: "3", impressions: 10 });
      };
      await connect(type, list);
      expect((await run()).status).toBe("success");
      await expectRight(list);
      expect((await stored()).has("/a-new")).toBe(true);
    }, 120_000);

    it(`${type}: revenue changing on a page already read: read again, right`, async () => {
      const list = new DayList(ROWS[type], () => 1);
      list.before = (call) => {
        if (call === 2) list.rows.set(pageOf(3), { revenue: "2", impressions: 10 });
      };
      await connect(type, list);
      expect((await run()).status).toBe("success");
      await expectRight(list);
    }, 120_000);
  }

  it("a page read renamed with exactly its numbers changes no count and no total: the confirm read catches it", async () => {
    // The review's case to the cent: /p000000 (read) goes and /a-new comes
    // with the same revenue and impressions, before the place reached. No
    // fact apart from the rows moves (count, revenue, impressions, the place's
    // row): the first whole read keeps the old name, the confirm read differs
    // from it, and the next whole read agrees with the confirm read.
    const list = new DayList(ROWS.ezoic, () => 1);
    list.before = (call) => {
      if (call !== 2) return;
      list.rows.delete(pageOf(0));
      list.rows.set("/a-new", { revenue: "1", impressions: 10 });
    };
    await connect("ezoic", list);
    expect((await run()).status).toBe("success");
    await expectRight(list);
    const rows = await stored();
    expect(rows.has(pageOf(0))).toBe(false);
    expect(rows.has("/a-new")).toBe(true);
    expect(list.calls).toBe(6);
  }, 240_000);

  it("a refused key does not give a day a new restart budget: PAGE_RESTARTS restarts per run in all", async () => {
    const list = new DayList(501);
    await connect("raptive", list);
    // A second project with its own key: tried when the first is refused.
    const [other] = await db.insert(schema.projects).values({ name: "Other" }).returning();
    await linkConnector(db, other?.id as string, connectorId);
    await saveCredential(
      db,
      connectorId,
      other?.id as string,
      encryptSecret(JSON.stringify({ clientId: "second", clientSecret: "second" }), secretKey),
    );
    let calls = 0;
    let restarts = 0;
    client.pages = async (_date, _limit, _signal, cursor) => {
      calls++;
      // The fifth page call: the first key is refused (after two restarts).
      if (calls === 5) throw new HttpError("key refused", 401);
      if (cursor) {
        restarts++;
        return { rows: [], rejected: [], capped: false, next: null, restart: true };
      }
      return {
        rows: [
          {
            date: DAY,
            page: "/a",
            currency: "USD",
            revenue: "1",
            impressions: 1,
            clicks: null,
            pageviews: 1,
          },
        ],
        rejected: [],
        capped: false,
        next: "{}",
      };
    };
    expect((await run()).status).toBe("success");
    expect(restarts).toBe(PAGE_RESTARTS);
    expect(await dayState()).toMatchObject({ incomplete: true });
  });

  it("a day longer than one run whose list changes on every call is kept as incomplete within a few runs: its restarts add up over runs", async () => {
    // The review's case: Raptive, 1,201 rows (3 parts), one page's revenue
    // changes on every call, and each run is cut after 2 page calls. Once
    // the restarts were counted per run only, the day never ended (30 runs,
    // neither complete nor incomplete) and the daily job never finished.
    const list = new DayList(1201);
    let inRun = 0;
    list.before = (call) => {
      list.rows.set(pageOf(1100), { revenue: String(50 + call / 1000), impressions: 10 });
      inRun++;
      // The second page call of a run ends it (its time is up).
      if (inRun >= 2) later(3_600_000);
    };
    await connect("raptive", list);
    const runs: { daily?: boolean; state?: Awaited<ReturnType<typeof dayState>> }[] = [];
    for (let i = 0; i < 30; i++) {
      inRun = 0;
      clock.at = now;
      const out = await runTimed();
      runs.push({ daily: statsOf(out)?.ads?.daily, state: await dayState() });
      if (statsOf(out)?.ads?.daily) break;
    }
    const last = runs.at(-1);
    expect(last?.daily).toBe(true);
    expect(last?.state).toMatchObject({ pages: true, incomplete: true });
    // Never complete on the way.
    expect(runs.some((r) => r.state?.pages && !r.state.incomplete)).toBe(false);
    // Each whole read is 3 calls: a first read and at most PAGE_RESTARTS
    // more (here its confirm read and two that differ), 2 calls a run.
    expect(list.calls).toBeLessThanOrEqual(3 * (PAGE_RESTARTS + 1));
    expect(runs.length).toBeLessThanOrEqual(Math.ceil((3 * (PAGE_RESTARTS + 1)) / 2) + 1);
    const [st] = await db.execute<{ check: unknown }>(sql`
      select pages_check as check from ad_day_state
      where connector_id = ${connectorId} and date = ${DAY}::date`);
    expect(st?.check).toBeNull();
  }, 60_000);

  it(`a day that keeps changing takes at most ${DAY_SHARE * 100}% of a run: the other days and jobs go on, it ends in a later run`, async () => {
    // Two days of Raptive pages: DAY keeps changing on every call, OTHER
    // (the day before) is still. Each page call takes 5 minutes of a
    // 60-minute run: DAY's share is 30 minutes (6 calls), then OTHER is read
    // (4 calls: 2 parts and the confirm read) in the same run.
    const OTHER = "2026-12-02";
    const busy = new DayList(1201);
    const still = new DayList(501);
    busy.before = (call) => {
      busy.rows.set(pageOf(1100), { revenue: String(50 + call / 1000), impressions: 10 });
      later(5 * MIN);
    };
    still.before = () => later(5 * MIN);
    await connect("raptive", busy);
    const other = raptive(still);
    const busyDays = client.days.bind(client);
    const busyPages = client.pages.bind(client);
    const order: string[] = [];
    client.days = async (from, to, signal) => {
      const a = await busyDays(from, to, signal);
      if (from > OTHER || OTHER > to) return a;
      const b = await other.days(DAY, DAY, signal);
      return { ...a, rows: [...a.rows, ...b.rows.map((r) => ({ ...r, date: OTHER }))] };
    };
    client.pages = async (date, limit, signal, cursor) => {
      order.push(date);
      return date === OTHER
        ? other.pages(DAY, limit, signal, cursor)
        : busyPages(date, limit, signal, cursor);
    };
    clock.at = now;
    const first = await runTimed();
    // The run had time left after DAY's share: OTHER was read, complete.
    expect(order.filter((d) => d === DAY)).toHaveLength(6);
    expect(order.filter((d) => d === OTHER)).toHaveLength(4);
    const [o] = await db.execute<{ pages: boolean; incomplete: boolean }>(sql`
      select pages, pages_incomplete as incomplete from ad_day_state
      where connector_id = ${connectorId} and date = ${OTHER}::date`);
    expect(o).toEqual({ pages: true, incomplete: false });
    // DAY goes on in the next run: not done, not flagged yet.
    expect(first).toMatchObject({ status: "partial", stats: { ads: { daily: false } } });
    expect(await dayState()).toMatchObject({ pages: false, incomplete: false });
    // Next run: its restarts so far count, so it ends kept as incomplete.
    clock.at = now;
    const second = await runTimed();
    expect(statsOf(second)?.ads?.daily).toBe(true);
    expect(await dayState()).toMatchObject({ pages: true, incomplete: true });
    expect(order.filter((d) => d === DAY).length).toBeLessThanOrEqual(3 * (PAGE_RESTARTS + 1));
  }, 60_000);

  // Ezoic and Freestar read a whole day by page: a number that changes
  // moves no row, so two whole reads need the same pages, not the same
  // numbers, and a recent day whose numbers still move ends complete with
  // the later read's numbers. Raptive (most revenue first) and Mediavine
  // still need the same numbers.
  for (const type of ["ezoic", "freestar"] as const) {
    it(`${type}: numbers that move while the day is read (same pages): complete, with the later read's numbers`, async () => {
      const list = new DayList(ROWS[type], () => 1);
      list.before = (call) => {
        // During the first read and between the two reads; the totals move too.
        if (call <= 3) list.rows.set(pageOf(3), { revenue: String(2 + call), impressions: 10 });
      };
      await connect(type, list);
      expect((await run()).status).toBe("success");
      await expectRight(list);
      expect((await stored()).get(pageOf(3))).toBe("5");
      // A read and its confirm read, 2 parts each: no restart.
      expect(list.calls).toBe(4);
    }, 240_000);

    it(`${type}: a page added between the two whole reads (same count before): read again, right`, async () => {
      const list = new DayList(ROWS[type], () => 1);
      list.before = (call) => {
        if (call !== 3) return;
        list.rows.delete(pageOf(ROWS[type] - 1));
        list.rows.set("/zz-new", { revenue: "1", impressions: 10 });
      };
      await connect(type, list);
      expect((await run()).status).toBe("success");
      await expectRight(list);
      // The confirm read differs (other pages): one more whole read.
      expect(list.calls).toBe(6);
    }, 240_000);
  }

  it("Raptive: a number that moves between the two whole reads (order kept) is read again: its reads need the same numbers", async () => {
    const list = new DayList(501);
    list.before = (call) => {
      if (call === 3) list.rows.set(pageOf(3), { revenue: "996.5", impressions: 10 });
    };
    await connect("raptive", list);
    expect((await run()).status).toBe("success");
    await expectRight(list);
    // The confirm read differs in numbers: one more whole read.
    expect(list.calls).toBe(6);
  });

  it("rows set aside are saved only from the read that is stored, not from a read thrown away", async () => {
    const list = new DayList(1);
    await connect("raptive", list);
    // Read 1: part 1 sets "old" aside, part 2 says the list moved. Reads 2
    // and 3 (the confirm read) set "new" aside and agree.
    let reads = 0;
    const row = (page: string) => ({
      date: DAY,
      page,
      currency: "USD",
      revenue: "1",
      impressions: 1,
      clicks: null,
      pageviews: 1,
    });
    client.days = async () => ({
      rows: [
        {
          date: DAY,
          currency: "USD",
          revenue: "2",
          impressions: 2,
          clicks: null,
          pageviews: 2,
        },
      ],
      rejected: [],
    });
    client.pages = async (_date, _limit, _signal, cursor) => {
      if (!cursor) {
        reads++;
        return {
          rows: [row("/a")],
          rejected: [
            { sourceId: `raptive:page:${reads === 1 ? "old" : "new"}`, reason: "x", raw: {} },
          ],
          capped: false,
          next: "2",
        };
      }
      if (reads === 1) return { rows: [], rejected: [], capped: false, next: null, restart: true };
      return { rows: [row("/b")], rejected: [], capped: false, next: null };
    };
    const out = await run();
    expect(out.status).toBe("success");
    expect(reads).toBe(3);
    expect(await dayState()).toMatchObject({ pages: true, incomplete: false });
    const rejects = await db.execute<{ source: string }>(sql`
      select source_id as source from sync_rejects where connector_id = ${connectorId}`);
    expect(rejects.map((r) => r.source)).toEqual(["raptive:page:new"]);
    expect(statsOf(out)?.rejected).toBe(1);
  });

  it("Mediavine: a page added at the top between parts (an opaque cursor): read again, right", async () => {
    const list = new DayList(120);
    list.before = (call) => {
      if (call === 2) list.rows.set("/top", { revenue: "5000", impressions: 10 });
    };
    await connect("mediavine", list);
    expect((await run()).status).toBe("success");
    await expectRight(list);
  });

  it("Mediavine: a page removed between parts: the totals catch it", async () => {
    const list = new DayList(120);
    list.before = (call) => {
      if (call === 2) list.rows.delete(pageOf(5));
    };
    await connect("mediavine", list);
    expect((await run()).status).toBe("success");
    await expectRight(list);
  });
});

describe("currency minor units (ISO 4217, not Intl's display precision)", () => {
  it("gives each currency its smallest unit", () => {
    const want: Record<string, string> = {
      USD: "0.01",
      EUR: "0.01",
      JPY: "1",
      KRW: "1",
      CLP: "1",
      ISK: "1",
      VND: "1",
      UGX: "1",
      VUV: "1",
      XAF: "1",
      IQD: "0.001",
      KWD: "0.001",
      BHD: "0.001",
      JOD: "0.001",
      OMR: "0.001",
      TND: "0.001",
      LYD: "0.001",
      CLF: "0.0001",
      UYW: "0.0001",
      // Intl shows these with no digits; ISO gives them two.
      MGA: "0.01",
      AFN: "0.01",
      ALL: "0.01",
      // Unknown: a hundredth.
      ZZZ: "0.01",
    };
    for (const [currency, unit] of Object.entries(want))
      expect(tolerance(currency), currency).toBe(unit);
  });
  it("IQD has three digits, any case", () => {
    expect(minorDigits("IQD")).toBe(3);
    expect(minorDigits("iqd")).toBe(3);
  });
});
