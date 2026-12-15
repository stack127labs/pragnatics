import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Ga4Client, type ServiceAccountKey } from "@pragnatics/connectors";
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
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, ga4Due, isoWeekMonday, PAGE_READ, syncGa4 } from "./ga4.ts";
import { runDueConnectors } from "./schedule.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const PROPERTY = "412345678";

/** A throwaway key made for the test; never a real one. */
const KEY = {
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
};

// ---------------------------------------------------------------------------
// A local GA4. The property starts on 2026-09-29 (New York days). Each day:
// 5 users, 7 sessions, 2 pages, 3 page split rows (5, 3 and 1 views), and
// answers of at most PAGE_CAP rows, so every table is paged with offset.
// ---------------------------------------------------------------------------

const FIRST = "2026-09-29";
let today = "2026-11-24";
let pageCap = 7;
let remaining = 150_000;
/** Users per day; a test changes it to see a day read again. */
let users = (_date: string) => 5;
/** Days GA4 no longer gives (a test removes them to see old rows go). */
let gone = new Set<string>();
/** GA4's own users of a breakdown value in a week or month of `n` days; a test changes it. */
let periodUsers = (_label: string, _value: string, n: number) => n * 2 + 1;
/** GA4's traffic sources and page split rows of a day; a test changes them (channels). */
let sourceRows: ((g: string) => [string[], number[]][]) | null = null;
let splitRows: ((g: string) => [string[], number[]][]) | null = null;
/** Values of each breakdown in GA4's own week and month users. */
const PERIOD_VALUES: Record<string, string[][]> = {
  pagePath: [["/B/"], ["/a"]],
  landingPage: [["/a"]],
  sessionDefaultChannelGroup: [["Organic Search"]],
  sessionSource: [["google"]],
  sessionMedium: [["organic"]],
  sessionCampaignName: [["(organic)"]],
  "sessionSource,sessionMedium": [["google", "organic"]],
  countryId: [["IN"]],
  region: [["Delhi"]],
  city: [["New Delhi"]],
  deviceCategory: [["mobile"]],
  browser: [["Chrome"]],
  operatingSystem: [["Android"]],
  eventName: [["ad_click"], ["page_view"]],
};

type Body = {
  dateRanges: { startDate: string; endDate: string }[];
  dimensions?: { name: string }[];
  metrics: { name: string }[];
  limit: number;
  offset?: number;
  dimensionFilter?: Filter;
};
/** GA4's filter expression, as far as the sync uses it. */
type Filter = {
  andGroup?: { expressions: Filter[] };
  orGroup?: { expressions: Filter[] };
  notExpression?: Filter;
  filter?: {
    fieldName: string;
    inListFilter?: { values: string[]; caseSensitive?: boolean };
    stringFilter?: { matchType: string; value: string; caseSensitive?: boolean };
  };
};
type Reply = { status: number; body: unknown };
let server: Server;
let base = "";
let calls: Body[] = [];
let override: (body: Body) => Reply | undefined | Promise<Reply | undefined> = () => undefined;

const days = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from < FIRST ? FIRST : from; d <= to && d <= today; d = addDays(d, 1))
    if (!gone.has(d)) out.push(d);
  return out;
};
const ga4Day = (d: string) => d.replaceAll("-", "");

function rowsFor(dims: string[], from: string, to: string): [string[], number[]][] {
  const key = dims.join(",");
  const period = dims[0];
  if (period === "isoYearIsoWeek" || period === "yearMonth") {
    const seen = new Map<string, number>();
    for (const d of days(from, to)) {
      const date = new Date(`${d}T00:00:00Z`);
      let label: string;
      if (period === "yearMonth") label = d.slice(0, 7).replace("-", "");
      else {
        // ISO week of the day.
        const thursday = new Date(date.getTime() + (3 - ((date.getUTCDay() + 6) % 7)) * 86_400_000);
        const jan1 = Date.UTC(thursday.getUTCFullYear(), 0, 1);
        const week = Math.floor((thursday.getTime() - jan1) / 86_400_000 / 7) + 1;
        label = `${thursday.getUTCFullYear()}${String(week).padStart(2, "0")}`;
      }
      seen.set(label, (seen.get(label) ?? 0) + 1);
    }
    // GA4's own users per week or month of each breakdown value.
    if (dims.length > 1) {
      const values = PERIOD_VALUES[dims.slice(1).join(",")];
      if (!values) throw new Error(`unknown report ${key}`);
      return [...seen].flatMap(([label, n]) =>
        values.map((v): [string[], number[]] => [
          [label, ...v],
          [periodUsers(label, v.join("|"), n)],
        ]),
      );
    }
    // GA4's own users: fewer than adding up the days.
    return [...seen].map(([label, n]) => [[label], [n * 3, n * 3 + 1]]);
  }
  return days(from, to).flatMap((d): [string[], number[]][] => {
    const g = ga4Day(d);
    switch (key) {
      case "date":
        return [
          [[g], dims.length ? [users(d), 4, 6, 7, 3, 9, 30, 120, d === today ? 1 : 0, 2.5] : []],
        ];
      default:
        break;
    }
    if (key === "date,pagePath")
      return [
        [
          [g, "/B/"],
          [3, 2, 2, 40, 0],
        ],
        [
          [g, "/a"],
          [6, 4, 5, 80, 1],
        ],
      ];
    if (key === "date,pagePath,pageTitle")
      return [
        [[g, "/B/", "B"], [3]],
        [[g, "/a", "A title"], [5]],
        [[g, "/a", "A old"], [1]],
      ];
    if (key === "date,landingPage")
      return [
        [
          [g, "/a"],
          [7, 4, 5, 1],
        ],
      ];
    if (key === "date,sessionSource,sessionMedium,sessionCampaignName,sessionDefaultChannelGroup")
      return sourceRows
        ? sourceRows(g)
        : [
            [
              [g, "google", "organic", "(organic)", "Organic Search"],
              [7, 4, 5, 4, 1, 2.5],
            ],
          ];
    if (key === "date,countryId,region,city")
      return [
        [
          [g, "IN", "Delhi", "New Delhi"],
          [7, 5, 9],
        ],
      ];
    if (key === "date,deviceCategory,browser,operatingSystem")
      return [
        [
          [g, "mobile", "Chrome", "Android"],
          [7, 5, 9],
        ],
      ];
    if (key === "date,eventName")
      return [
        [
          [g, "page_view"],
          [9, 5, 0],
        ],
        [
          [g, "ad_click"],
          [2, 1, 2],
        ],
      ];
    if (key === "date,pagePath,sessionDefaultChannelGroup,countryId,deviceCategory")
      return splitRows
        ? splitRows(g)
        : [
            [
              [g, "/a", "Organic Search", "IN", "mobile"],
              [5, 4, 15],
            ],
            [
              [g, "/B/", "Direct", "US", "desktop"],
              [3, 2, 9],
            ],
            [
              [g, "/a", "Direct", "US", "mobile"],
              [1, 1, 3],
            ],
          ];
    throw new Error(`unknown report ${key}`);
  });
}

/** GA4's dateHour rows: 24 hours of each day, with the day's values of the other dimensions. */
function hourRows(dims: string[], metrics: number, from: string, to: string) {
  const rest = dims.slice(1);
  const values = rest.length
    ? rowsFor(["date", ...rest], from, from).map(([k]) => k.slice(1))
    : [[]];
  return days(from, to).flatMap((d) =>
    Array.from({ length: 24 }, (_, h) => `${ga4Day(d)}${String(h).padStart(2, "0")}`).flatMap(
      (hour) =>
        values.map((v): [string[], number[]] => [[hour, ...v], Array(metrics).fill(1) as number[]]),
    ),
  );
}

function report(b: Body): Reply {
  const dims = (b.dimensions ?? []).map((d) => d.name);
  const metrics = b.metrics.map((m) => m.name);
  const range = b.dateRanges[0] as { startDate: string; endDate: string };
  if (b.limit === 1 && dims.join() === "date" && metrics.join() === "sessions")
    return {
      status: 200,
      body: {
        dimensionHeaders: [{ name: "date" }],
        metricHeaders: [{ name: "sessions" }],
        rows: [{ dimensionValues: [{ value: ga4Day(FIRST) }], metricValues: [{ value: "7" }] }],
        rowCount: 57,
      },
    };
  // GA4's own users and sessions of a whole range (no dimension): asked ahead for the presets.
  if (
    !dims.length &&
    (metrics.join() === "activeUsers,sessions" || metrics.join() === "totalUsers,sessions")
  )
    return {
      status: 200,
      body: {
        metricHeaders: metrics.map((name) => ({ name, type: "TYPE_INTEGER" })),
        rows: [
          {
            metricValues: [
              { value: String(days(range.startDate, range.endDate).length * 4 + 1) },
              { value: String(days(range.startDate, range.endDate).length * 6) },
            ],
          },
        ],
        rowCount: 1,
        propertyQuota: {
          tokensPerDay: { consumed: 1, remaining },
          tokensPerHour: { consumed: 1, remaining: 39_000 },
          tokensPerProjectPerHour: { consumed: 1, remaining: 13_000 },
        },
      },
    };
  // Hours: each hour of each day, the day's
  // breakdown values, 1 of every number.
  let all =
    dims[0] === "dateHour"
      ? hourRows(dims, metrics.length, range.startDate, range.endDate)
      : rowsFor(dims, range.startDate, range.endDate);
  if (dims.join() === "date" && metrics.length === 2)
    all = all.map(([k]) => [k, [100, 0.25]] as [string[], number[]]);
  const offset = b.offset ?? 0;
  const rows = all.slice(offset, offset + Math.min(b.limit, pageCap));
  return {
    status: 200,
    body: {
      ...(rows.length
        ? {
            dimensionHeaders: dims.map((name) => ({ name })),
            metricHeaders: metrics.map((name) => ({ name, type: "TYPE_INTEGER" })),
          }
        : {}),
      rows: rows.map(([k, v]) => ({
        dimensionValues: k.map((value) => ({ value })),
        metricValues: v.map((value) => ({ value: String(value) })),
      })),
      rowCount: all.length,
      metadata: { timeZone: "America/New_York", currencyCode: "USD" },
      propertyQuota: {
        tokensPerDay: { consumed: 1, remaining },
        tokensPerHour: { consumed: 1, remaining: 39_000 },
        tokensPerProjectPerHour: { consumed: 1, remaining: 13_000 },
      },
    },
  };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", async () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const send = (reply: Reply) => {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      };
      if (path === "/token")
        return send({ status: 200, body: { access_token: "test-token", expires_in: 3599 } });
      const body = JSON.parse(text || "{}") as Body;
      calls.push(body);
      const special = await override(body);
      if (special) return send(special);
      if (path === `/v1beta/properties/${PROPERTY}:runReport`) return send(report(body));
      send({ status: 404, body: {} });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe.skipIf(!url)("GA4 sync", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let connectorId: string;
  let clock: number;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });

  afterAll(async () => {
    await conn?.close();
  });

  // 2026-11-24, 10:00 in New York.
  const START = Date.parse("2026-11-24T15:00:00Z");

  beforeEach(async () => {
    calls = [];
    override = () => undefined;
    pageCap = 7;
    remaining = 150_000;
    users = () => 5;
    gone = new Set();
    periodUsers = (_label, _value, n) => n * 2 + 1;
    sourceRows = null;
    splitRows = null;
    PERIOD_VALUES.sessionDefaultChannelGroup = [["Organic Search"]];
    clock = START;
    today = "2026-11-24";
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Example" }).returning();
    const connector = await addTestConnector(
      db,
      project?.id as string,
      {
        type: "ga4",
        name: "Example GA4",
        sourceKey: PROPERTY,
        // Every row of the page split (3 a day): a day over the limit is asked
        // again in pieces, which this fake doesn't filter ("GA4 page split
        // days GA4 cuts short" tests those).
        config: { propertyId: PROPERTY, timeZone: "America/New_York", splitLimit: 3 },
        hostnames: ["example.com"],
      },
      encryptSecret(JSON.stringify(KEY), secretKey),
    );
    connectorId = connector.id;
  });

  const options = (over: { deadlineMs?: number; force?: boolean } = {}) => ({
    hours: false,
    trigger: "manual",
    secretKey,
    force: over.force,
    deadline: new Date(clock + (over.deadlineMs ?? 3_600_000)),
    now: () => new Date(clock),
    createGa4Client: (key: ServiceAccountKey) =>
      new Ga4Client({
        key,
        dataUrl: base,
        adminUrl: base,
        tokenUrl: `${base}/token`,
        spacingMs: 0,
        retryMs: 0,
        now: () => new Date(clock),
      }),
  });
  const run = (over?: Parameters<typeof options>[0]) => syncGa4(conn, connectorId, options(over));
  const daily = () =>
    db
      .select()
      .from(schema.totalsDays)
      .where(eq(schema.totalsDays.connectorId, connectorId))
      .orderBy(schema.totalsDays.date);
  /** Breakdown rows of one kind (Pragnatics' totals_breakdowns). */
  const kindCount = async (kind: string, from = "2000-01-01") =>
    (
      await db.execute<{ n: number }>(sql`
        select count(*)::int as n from totals_breakdowns
        where connector_id = ${connectorId} and kind = ${kind} and date >= ${from}::date`)
    )[0]?.n;

  it("reads GA4's ISO weeks", () => {
    expect(isoWeekMonday("202549")).toBe("2025-12-01");
    expect(isoWeekMonday("202601")).toBe("2025-12-29");
  });

  it("copies every table from the first day, paged, and the daily job's days", async () => {
    const results = await runDueConnectors(conn, options());
    const outcome = results[0]?.outcome;
    expect(outcome?.status).toBe("success");
    if (outcome?.status !== "success") return;
    expect(outcome.stats.ga4?.daily).toBe(true);
    expect(outcome.stats.ga4?.historyFinished).toBe(true);
    expect(outcome.stats.ga4?.tokensUsed).toBeGreaterThan(0);
    expect(outcome.stats.ga4?.tokensLeftToday).toBe(150_000);

    const rows = await daily();
    // Every day from the first day to today, with the rates of the second report.
    expect(rows).toHaveLength(57);
    // GA4's names become Pragnatics': users are visitors, sessions visits; the
    // average session length × sessions is the day's visit seconds.
    expect(rows[0]).toMatchObject({
      date: FIRST,
      visitors: 5,
      visits: 7,
      engagedVisits: 3,
      pageviews: 9,
      // Custom events only, from the events report: ad_click, not page_view
      // (GA4's eventCount of 30 includes automatic events).
      events: 2,
      visitSeconds: 700,
      revenue: 2.5,
    });
    // The page split: every row of every day.
    const split = await db.execute<{ n: number; views: number }>(sql`
      select count(*)::int as n, sum(pageviews)::int as views from totals_breakdowns
      where connector_id = ${connectorId} and kind = 'page_split'`);
    expect(split[0]).toEqual({ n: 57 * 3, views: 57 * 9 });
    // The page split's event count includes automatic events, with no split by name.
    const splitEvents = await db.execute<{ n: number }>(sql`
      select count(events)::int as n from totals_breakdowns
      where connector_id = ${connectorId} and kind = 'page_split'`);
    expect(splitEvents[0]?.n).toBe(0);
    const cut = await db.execute<{ start: string }>(sql`
      select start::text from totals_day_state where connector_id = ${connectorId}
        and period = 'day' and kind = 'page_split' and row_limit order by start limit 1`);
    expect(cut).toHaveLength(0);
    // Every stored day says whether GA4 may still change it (the last 2 days).
    const fresh = await db.execute<{ start: string }>(sql`
      select start::text from totals_day_state where connector_id = ${connectorId}
        and period = 'day' and kind = 'site' and not final order by start`);
    expect(fresh.map((r) => r.start)).toEqual(["2026-11-22", "2026-11-23", "2026-11-24"]);
    // Page keys with the connector's rules; the most viewed title of each day.
    const pages = await db.execute<{ path: string; page_key: string; title: string }>(sql`
      select path, page_key, title from totals_breakdowns
      where kind = 'page' and date = '2026-11-01' order by page_key`);
    expect(pages.map((p) => [p.path, p.page_key, p.title])).toEqual([
      ["/a", "/a", "A title"],
      ["/B/", "/b", "B"],
    ]);
    // GA4's automatic events (page_view here) are not Pragnatics events.
    expect(await kindCount("event")).toBe(57);
    expect(await kindCount("place")).toBe(57);
    // The counting copy is told which months changed.
    const marks = await db.execute<{ kind: string }>(sql`
      select kind from analytics_dirty where connector_id = ${connectorId}
      group by kind order by kind collate "C"`);
    expect(marks.map((m) => m.kind)).toEqual([
      "totals_breakdowns",
      "totals_day_state",
      "totals_days",
      "totals_period_visitors",
    ]);
    // GA4's own users per week and month, never added up from days.
    const site = (where: ReturnType<typeof sql>) =>
      db.execute<{ period: string; start: string; visitors: number }>(sql`
        select period, start::text, visitors from totals_period_visitors
        where connector_id = ${connectorId} and kind = 'site' and ${where} order by start`);
    const months = await site(sql`period = 'month'`);
    expect(months.map((m) => [m.start, m.visitors])).toEqual([
      ["2026-09-01", 6],
      ["2026-10-01", 93],
      ["2026-11-01", 72],
    ]);
    const week = await site(sql`start = '2026-09-28'`);
    expect(week[0]).toMatchObject({ period: "week", visitors: 18 });
    // The whole history is copied: the copy state reads it.
    expect(outcome.stats.dataCaughtUp).toBe(true);
    // The first day is kept on the connector; the plans are gone.
    const [c] = await db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(c?.config.firstDay).toBe(FIRST);
    expect(await db.$count(schema.syncWindowWork)).toBe(0);
    const due = await ga4Due(db, connectorId, new Date(clock));
    expect(due).toEqual({
      daily: false,
      history: false,
      periods: false,
      bigQuery: false,
      reread: false,
      // Hours are off in these tests (hours: false): never read, so still due.
      today: true,
      hours: true,
      retryAt: null,
    });
  });

  it("stops at 10% of the daily tokens and goes on from its place after midnight Pacific", async () => {
    let n = 0;
    override = () => {
      n++;
      remaining = n >= 20 ? 15_000 : 150_000;
      return undefined;
    };
    const first = await run();
    expect(first.status).toBe("partial");
    if (first.status !== "partial") return;
    expect(first.stats.propertiesRetryAt).toBe("2026-11-25T08:00:00.000Z");
    expect(calls).toHaveLength(20);
    // Before the reset nothing is asked.
    clock = Date.parse("2026-11-25T07:00:00Z");
    expect((await ga4Due(db, connectorId, new Date(clock))).retryAt?.toISOString()).toBe(
      "2026-11-25T08:00:00.000Z",
    );
    const waiting = await run();
    expect(waiting.status).toBe("partial");
    expect(calls).toHaveLength(20);
    // After it, the copy goes on where it stopped and finishes.
    override = () => undefined;
    remaining = 150_000;
    clock = Date.parse("2026-11-25T08:05:00Z");
    today = "2026-11-25";
    const done = await run();
    expect(done.status).toBe("success");
    const rows = await daily();
    expect(rows).toHaveLength(58);
    expect(await kindCount("page_split")).toBe(58 * 3);
  });

  it("waits an hour after 3 server errors", async () => {
    override = () => ({ status: 500, body: { error: { code: 500, message: "Internal error" } } });
    const result = await run();
    expect(result.status).toBe("partial");
    if (result.status !== "partial") return;
    expect(result.stats.ga4?.serverErrors).toBe(3);
    expect(result.stats.propertiesRetryAt).toBe(new Date(START + 3_600_000).toISOString());
    expect(calls).toHaveLength(3);
  });

  it("marks each day's page report copied, and up to when it holds the day", async () => {
    await run();
    const marks = async () =>
      new Map(
        (
          await db.execute<{ day: string; complete: boolean; final: boolean; until: string }>(sql`
            select start::text as day, complete, final, in_until::text as until
            from totals_day_state where connector_id = ${connectorId} and period = 'day'
              and kind = ${PAGE_READ} order by start`)
        ).map((r) => [r.day, r]),
      );
    const first = await marks();
    // Earlier days whole; today (GA4 has sent numbers of it, no hours read)
    // up to the read, 10:00 in New York.
    expect(first.get("2026-11-21")).toMatchObject({ complete: true, final: true });
    expect(first.get("2026-11-23")).toMatchObject({
      complete: true,
      final: false,
      until: "2026-11-24 05:00:00+00",
    });
    expect(first.get("2026-11-24")).toMatchObject({
      complete: false,
      until: "2026-11-24 15:00:00+00",
    });
    expect(first.has("2026-11-25")).toBe(false);
    // The next day's daily job: yesterday whole now, today up to its read.
    clock += 86_400_000;
    today = "2026-11-25";
    await run();
    const next = await marks();
    expect(next.get("2026-11-24")).toMatchObject({
      complete: true,
      until: "2026-11-25 05:00:00+00",
    });
    expect(next.get("2026-11-25")).toMatchObject({
      complete: false,
      until: "2026-11-25 15:00:00+00",
    });
  });

  it("marks no day of a page report copied while its replacement is paused", async () => {
    await run();
    // The next day's daily job reads the pages again, 2 rows a page, and
    // stops for the day's tokens after the report's first page.
    clock += 86_400_000;
    today = "2026-11-25";
    pageCap = 2;
    let pausedAt: string | undefined;
    override = (b) => {
      const dims = (b.dimensions ?? []).map((d) => d.name).join();
      if (dims === "date,pagePath" && !pausedAt) {
        pausedAt = b.dateRanges[0]?.startDate;
        remaining = 15_000;
      }
      return undefined;
    };
    expect((await run()).status).toBe("partial");
    expect(pausedAt).toBeDefined();
    const days = await db.execute<{ day: string; complete: boolean; rows: number }>(sql`
      select s.start::text as day, s.complete, (select count(*)::int from totals_breakdowns b
        where b.connector_id = s.connector_id and b.kind = 'page' and b.date = s.start) as rows
      from totals_day_state s
      where s.connector_id = ${connectorId} and s.period = 'day' and s.kind = ${PAGE_READ}
        and s.start >= ${pausedAt as string}::date order by 1`);
    expect(days.length).toBeGreaterThan(0);
    // Each day of the report: its rows were removed and only some written
    // again, so none is marked copied (no 0 for a page still to come).
    for (const d of days) expect(d).toMatchObject({ complete: false });
    expect(days.some((d) => d.rows < 2)).toBe(true);
    // Once the report is copied (after GA4's tokens reset), its days are
    // marked again.
    override = () => undefined;
    remaining = 150_000;
    clock = Date.parse("2026-11-26T08:05:00Z");
    today = "2026-11-26";
    expect((await run()).status).toBe("success");
    const after = await db.execute<{ day: string; complete: boolean }>(sql`
      select start::text as day, complete from totals_day_state
      where connector_id = ${connectorId} and period = 'day' and kind = ${PAGE_READ}
        and start >= ${pausedAt as string}::date and start < '2026-11-25' order by 1`);
    expect(after.length).toBeGreaterThan(0);
    for (const d of after) expect(d).toMatchObject({ complete: true });
  });

  it("reads the last 3 days again, and 12 days for key events", async () => {
    await run();
    clock += 86_400_000;
    today = "2026-11-25";
    users = (d) => (d >= "2026-11-14" ? 8 : 5);
    calls = [];
    const result = await run();
    expect(result.status).toBe("success");
    const rows = await daily();
    const by = new Map(rows.map((r) => [r.date, r.visitors]));
    expect(by.get("2026-11-25")).toBe(8);
    expect(by.get("2026-11-14")).toBe(8);
    expect(by.get("2026-11-13")).toBe(5);
    const starts = (dims: string) =>
      calls
        .filter((c) => (c.dimensions ?? []).map((d) => d.name).join() === dims)
        .map((c) => c.dateRanges[0]?.startDate);
    // Key event tables: 12 days back; the page split and countries: 3 days.
    expect(starts("date,eventName")).toContain("2026-11-14");
    expect(starts("date,countryId,region,city")).toEqual(["2026-11-23"]);
    // Users of the current and previous week (from Monday 16 November) and the month.
    expect(starts("isoYearIsoWeek")).toEqual(["2026-11-16"]);
    expect(starts("yearMonth")).toEqual(["2026-11-01"]);
  });

  it("writes totals for every day not copied from BigQuery, also after the link is removed", async () => {
    // BigQuery copied 20 to 22 November whole; then the link was removed
    // (23 November on were never copied). The check is not due.
    await db
      .update(schema.connectors)
      .set({
        config: sql`${schema.connectors.config} || ${JSON.stringify({
          bigQuery: {
            status: "no_link",
            message: "",
            checkedAt: new Date(clock).toISOString(),
            rawDays: [["2026-11-20", "2026-11-22"]],
          },
        })}::jsonb`,
      })
      .where(eq(schema.connectors.id, connectorId));
    expect(await run()).toMatchObject({ status: "success" });
    const dates = async () => (await daily()).map((r) => r.date);
    const days = await dates();
    expect(days).toContain("2026-11-19");
    expect(days.filter((d) => d >= "2026-11-20" && d <= "2026-11-22")).toEqual([]);
    // The days after the copied ones, today too, are totals.
    expect(days.filter((d) => d >= "2026-11-23")).toEqual(["2026-11-23", "2026-11-24"]);
    expect(await kindCount("page", "2026-11-20")).toBe(await kindCount("page", "2026-11-23"));
    expect(await kindCount("page", "2026-11-23")).toBeGreaterThan(0);
    // GA4's own users of every week and month are stored, also of those with
    // copied (raw) days: the week of 16 November and November.
    const periods = await db.execute<{ period: string; start: string }>(sql`
      select period, start::text from totals_period_visitors
      where connector_id = ${connectorId} and kind = 'site' and start >= '2026-11-01' order by 1, 2`);
    expect(periods.map((p) => `${p.period} ${p.start}`)).toEqual([
      "month 2026-11-01",
      "week 2026-11-02",
      "week 2026-11-09",
      "week 2026-11-16",
      "week 2026-11-23",
    ]);
    const pages = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from totals_period_visitors
      where connector_id = ${connectorId} and kind = 'page' and period = 'week' and start = '2026-11-16'`);
    expect(pages[0]?.n).toBeGreaterThan(0);
    // The next day's daily job writes the new day, never the copied ones.
    clock += 86_400_000;
    today = "2026-11-25";
    calls = [];
    expect(await run()).toMatchObject({ status: "success" });
    const later = await dates();
    expect(later.filter((d) => d >= "2026-11-20" && d <= "2026-11-22")).toEqual([]);
    expect(later.at(-1)).toBe("2026-11-25");
  });

  it("reads again, once, weeks and months over raw days that an older sync left without GA4's users", async () => {
    // BigQuery copied 20 to 22 October whole.
    await db
      .update(schema.connectors)
      .set({
        config: sql`${schema.connectors.config} || ${JSON.stringify({
          bigQuery: {
            status: "no_link",
            message: "",
            checkedAt: new Date(clock).toISOString(),
            rawDays: [["2026-10-20", "2026-10-22"]],
          },
        })}::jsonb`,
      })
      .where(eq(schema.connectors.id, connectorId));
    expect(await run()).toMatchObject({ status: "success" });
    // As a sync before the fix left it: no GA4 users for October and the week of 19 October.
    const missing = sql`connector_id = ${connectorId} and period <> 'day'
      and ((period = 'month' and start = '2026-10-01') or (period = 'week' and start = '2026-10-19'))`;
    await db.execute(sql`delete from totals_period_visitors where ${missing}`);
    await db.execute(sql`delete from totals_day_state where ${missing}`);
    clock += 86_400_000;
    today = "2026-11-25";
    calls = [];
    expect(await run()).toMatchObject({ status: "success" });
    const asked = (dims: string) =>
      calls
        .filter((c) => (c.dimensions ?? []).map((d) => d.name).join() === dims)
        .map((c) => c.dateRanges[0]?.startDate);
    // October is read again: the site's users and every breakdown, month and weeks.
    expect(asked("yearMonth")).toContain("2026-10-01");
    expect(asked("isoYearIsoWeek,pagePath")).toContain("2026-10-05");
    const back = await db.execute<{ kind: string; period: string; start: string }>(sql`
      select kind, period, start::text from totals_period_visitors where ${missing}
      and kind in ('site', 'page') group by 1, 2, 3 order by 1, 2, 3`);
    expect(back.map((r) => `${r.kind} ${r.period} ${r.start}`)).toEqual([
      "page month 2026-10-01",
      "page week 2026-10-19",
      "site month 2026-10-01",
      "site week 2026-10-19",
    ]);
    // The next daily job has nothing to repair.
    clock += 86_400_000;
    today = "2026-11-26";
    calls = [];
    expect(await run()).toMatchObject({ status: "success" });
    expect(asked("yearMonth")).toEqual(["2026-11-01"]);
  });

  it("reads settled weeks and months of raw days once, not again in each daily job", async () => {
    // BigQuery copied every day from 1 October on: the newest totals day is
    // 30 September, while raw days run through today.
    await db
      .update(schema.connectors)
      .set({
        config: sql`${schema.connectors.config} || ${JSON.stringify({
          bigQuery: {
            status: "no_link",
            message: "",
            checkedAt: new Date(clock).toISOString(),
            rawDays: [["2026-10-01", "2026-11-30"]],
          },
        })}::jsonb`,
      })
      .where(eq(schema.connectors.id, connectorId));
    expect(await run()).toMatchObject({ status: "success" });
    const periodReads = () =>
      calls
        .filter((c) =>
          (c.dimensions ?? []).some((d) => d.name === "isoYearIsoWeek" || d.name === "yearMonth"),
        )
        .map(
          (c) => `${(c.dimensions ?? []).map((d) => d.name).join()} ${c.dateRanges[0]?.startDate}`,
        );
    for (const day of ["2026-11-25", "2026-11-26"]) {
      clock += 86_400_000;
      today = day;
      calls = [];
      expect(await run()).toMatchObject({ status: "success" });
      const reads = periodReads();
      // Only the fresh window: the current and previous ISO week, and November.
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.filter((r) => (r.split(" ")[1] ?? "") < "2026-11-01")).toEqual([]);
      expect(
        reads.filter(
          (r) => r.startsWith("isoYearIsoWeek") && (r.split(" ")[1] ?? "") < "2026-11-16",
        ),
      ).toEqual([]);
    }
    // A week of the raw days is stored once, from its whole read.
    const weeks = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from totals_period_visitors
      where connector_id = ${connectorId} and kind = 'site' and period = 'week' and start = '2026-10-19'`);
    expect(weeks[0]?.n).toBe(1);
  });

  it("reads a repaired month's last week to its Sunday, never cutting a complete week short", async () => {
    // BigQuery copied 27 to 29 October: the ISO week of Monday 26 October ends
    // on Sunday 1 November, in the next month.
    await db
      .update(schema.connectors)
      .set({
        config: sql`${schema.connectors.config} || ${JSON.stringify({
          bigQuery: {
            status: "no_link",
            message: "",
            checkedAt: new Date(clock).toISOString(),
            rawDays: [["2026-10-27", "2026-10-29"]],
          },
        })}::jsonb`,
      })
      .where(eq(schema.connectors.id, connectorId));
    expect(await run()).toMatchObject({ status: "success" });
    const week = async () =>
      (
        await db.execute<{ visitors: number }>(sql`
          select visitors from totals_period_visitors where connector_id = ${connectorId}
          and kind = 'site' and period = 'week' and start = '2026-10-26'`)
      )[0]?.visitors;
    // GA4's own users of the whole week: 7 days, 3 a day in the local GA4.
    expect(await week()).toBe(21);
    // As a sync before the fix left it: no GA4 users for October.
    await db.execute(sql`delete from totals_period_visitors where connector_id = ${connectorId}
      and period = 'month' and start = '2026-10-01'`);
    await db.execute(sql`delete from totals_day_state where connector_id = ${connectorId}
      and period = 'month' and start = '2026-10-01'`);
    clock += 86_400_000;
    today = "2026-11-25";
    calls = [];
    expect(await run()).toMatchObject({ status: "success" });
    // Still the whole week, not 18 (26 to 31 October only).
    expect(await week()).toBe(21);
    const weeks = calls
      .filter((c) => (c.dimensions ?? []).map((d) => d.name).join() === "isoYearIsoWeek")
      .map((c) => `${c.dateRanges[0]?.startDate}..${c.dateRanges[0]?.endDate}`);
    expect(weeks).toContain("2026-09-28..2026-11-01");
  });

  it("asks GA4 ahead for the whole site's visitors of the presets after the daily job", async () => {
    const result = await run();
    expect(result.status).toBe("success");
    if (result.status !== "success") return;
    const ranges = () =>
      db
        .select()
        .from(schema.totalsRangeVisitors)
        .where(eq(schema.totalsRangeVisitors.connectorId, connectorId));
    const first = await ranges();
    expect(result.stats.ga4?.rangesAsked).toBe(first.length);
    const by = new Map(first.map((r) => [`${r.start} ${r.lastDay}`, r]));
    // Last 30 days in New York (the connector's and the project's days):
    // GA4's own number for the range (the local GA4 gives 4 a day + 1), and
    // its sessions from the same question (6 a day).
    expect(by.get("2026-10-26 2026-11-24")).toMatchObject({
      question: "site",
      visitors: 30 * 4 + 1,
      visits: 30 * 6,
      settled: false,
    });
    // Its previous period is settled (every day older than GA4's 48 hours).
    expect(by.get("2026-09-26 2026-10-25")).toMatchObject({ settled: true });
    // A stored day, ISO week or month answers itself: not asked.
    expect(by.has("2026-11-24 2026-11-24")).toBe(false);
    expect(by.has("2026-11-16 2026-11-22")).toBe(false);
    expect(by.has("2026-10-01 2026-10-31")).toBe(false);
    // An hour later a forced daily job reads recent days again.
    clock += 3_600_000;
    calls = [];
    expect(await run({ force: true })).toMatchObject({ status: "success" });
    const asked = calls.filter((c) => !(c.dimensions ?? []).length && c.metrics);
    // Only ranges that were not settled are asked again; settled ones are kept.
    expect(asked.length).toBe(first.filter((r) => !r.settled).length);
  });

  it("plans a second key's totals from the days copied during the first key's attempt", async () => {
    // A second project's key, tried first (the newest).
    const [other] = await db.insert(schema.projects).values({ name: "Other" }).returning();
    await linkConnector(db, other?.id as string, connectorId);
    await saveCredential(
      db,
      connectorId,
      other?.id as string,
      encryptSecret(JSON.stringify(KEY), secretKey),
    );
    // The first key's attempt: BigQuery copies 20 to 22 November whole (as
    // committed on the connector), then the Data API refuses that key.
    let refused = false;
    override = async (body) => {
      if (refused || !body.dateRanges) return undefined;
      refused = true;
      await db
        .update(schema.connectors)
        .set({
          config: sql`${schema.connectors.config} || ${JSON.stringify({
            bigQuery: {
              status: "no_link",
              message: "",
              checkedAt: new Date(clock).toISOString(),
              rawDays: [["2026-11-20", "2026-11-22"]],
            },
          })}::jsonb`,
        })
        .where(eq(schema.connectors.id, connectorId));
      return { status: 403, body: { error: { code: 403, message: "PERMISSION_DENIED" } } };
    };
    expect(await run()).toMatchObject({ status: "success" });
    expect(refused).toBe(true);
    const days = (await daily()).map((r) => r.date);
    expect(days).toContain("2026-11-19");
    // The second key never writes totals for the copied days.
    expect(days.filter((d) => d >= "2026-11-20" && d <= "2026-11-22")).toEqual([]);
    expect(days.filter((d) => d >= "2026-11-23")).toEqual(["2026-11-23", "2026-11-24"]);
  });

  it("sets days GA4 no longer gives to zero when reading them again, keeping earlier pages", async () => {
    await run();
    clock += 86_400_000;
    today = "2026-11-25";
    // GA4 now has nothing for 23 to 25 November (a whole ISO week so far), and
    // new numbers for the other days read again (12 days: two report pages).
    gone = new Set(["2026-11-23", "2026-11-24", "2026-11-25"]);
    users = () => 6;
    const result = await run();
    expect(result.status).toBe("success");
    const rows = new Map((await daily()).map((r) => [r.date, r]));
    for (const d of ["2026-11-23", "2026-11-24"])
      expect(rows.get(d)).toMatchObject({
        visitors: 0,
        visits: 0,
        pageviews: 0,
        keyEvents: 0,
        visitSeconds: null,
      });
    expect(rows.get("2026-11-25")).toMatchObject({ visitors: 0, visits: 0 });
    // Days of the first and the second page of the same read keep GA4's new numbers.
    expect(rows.get("2026-11-14")).toMatchObject({ visitors: 6, visits: 7 });
    expect(rows.get("2026-11-22")).toMatchObject({ visitors: 6, visits: 7 });
    // Older days, not read again, are unchanged.
    expect(rows.get("2026-11-13")?.visitors).toBe(5);
    // The other breakdowns are replaced per day too.
    expect([
      await kindCount("event", "2026-11-23"),
      await kindCount("page", "2026-11-23"),
      await kindCount("page_split", "2026-11-23"),
    ]).toEqual([0, 0, 0]);
    // GA4's users of the week GA4 no longer has are gone, not kept old.
    const week = await db.execute(sql`
      select * from totals_period_visitors
      where connector_id = ${connectorId} and kind = 'site' and start = '2026-11-23'`);
    expect([...week]).toEqual([]);
  });

  /** GA4's breakdowns of week and month users as Pragnatics' period visitor kinds. */
  const KIND: Record<string, string> = {
    landing: "entry_page",
    source_medium: "utm_source_medium",
  };
  const periodRows = (kind: string, period: string) =>
    db.execute<{
      start: string;
      value: string;
      medium: string;
      page_key: string | null;
      users: number;
    }>(sql`
      select start::text, value, value2 as medium, page_key, visitors as users
      from totals_period_visitors
      where connector_id = ${connectorId} and kind = ${KIND[kind] ?? kind} and period = ${period}
      order by start, value collate "C"`);
  const isPeriodCall = (c: Body) => {
    const dims = (c.dimensions ?? []).map((d) => d.name);
    return (dims[0] === "isoYearIsoWeek" || dims[0] === "yearMonth") && dims.length > 1;
  };
  /** A connector copied before period users per breakdown existed: its rows and stream are not there. */
  const copiedBefore = async () => {
    await db.execute(
      sql`delete from totals_period_visitors where connector_id = ${connectorId} and kind <> 'site'`,
    );
    await db.execute(
      sql`delete from totals_day_state where connector_id = ${connectorId} and period <> 'day'`,
    );
    await db.execute(
      sql`delete from sync_state where connector_id = ${connectorId} and stream = 'ga4_periods'`,
    );
  };
  const periodState = (kind: string, period: string) =>
    db.execute<{ start: string; through: string; complete: boolean }>(sql`
      select start::text, through::text, complete from totals_day_state
      where connector_id = ${connectorId} and kind = ${KIND[kind] ?? kind} and period = ${period}
      order by start`);

  it("copies GA4's own week and month users per breakdown, and back-fills a connector copied before", async () => {
    const first = await run();
    expect(first.status).toBe("success");
    if (first.status !== "success") return;
    expect(first.stats.ga4?.periodsFinished).toBe(true);
    // GA4's own numbers, per value: never added up from days.
    expect(
      (await periodRows("page", "month")).map((r) => [r.start, r.value, r.page_key, r.users]),
    ).toEqual([
      ["2026-09-01", "/B/", "/b", 5],
      ["2026-09-01", "/a", "/a", 5],
      ["2026-10-01", "/B/", "/b", 63],
      ["2026-10-01", "/a", "/a", 63],
      ["2026-11-01", "/B/", "/b", 49],
      ["2026-11-01", "/a", "/a", 49],
    ]);
    // The first week starts on its Monday (28 September), before the first day.
    const weeks = await periodRows("source_medium", "week");
    expect(weeks[0]).toMatchObject({
      start: "2026-09-28",
      value: "google",
      medium: "organic",
      users: 13,
    });
    expect(weeks.at(-1)).toMatchObject({ start: "2026-11-23", users: 5 });
    expect(weeks).toHaveLength(9);
    expect((await periodRows("country", "month")).map((r) => r.value)).toEqual(["IN", "IN", "IN"]);
    // page_view is not a Pragnatics event: only ad_click's users are kept.
    expect(
      (await periodRows("event", "week"))
        .filter((r) => r.start === "2026-10-05")
        .map((r) => r.value),
    ).toEqual(["ad_click"]);

    // Before this table existed: the next sync copies only the period users,
    // nothing else again, then the stream is done.
    await copiedBefore();
    clock += 60_000;
    expect(await ga4Due(db, connectorId, new Date(clock))).toEqual({
      daily: false,
      history: false,
      periods: true,
      bigQuery: false,
      reread: false,
      // Hours are off in these tests (hours: false): never read, so still due.
      today: true,
      hours: true,
      retryAt: null,
    });
    calls = [];
    const results = await runDueConnectors(conn, options());
    expect(results[0]?.outcome.status).toBe("success");
    // 14 breakdowns × 3 months × (the month and its weeks), 4 of them two pages.
    expect(calls).toHaveLength(14 * 3 * 2 + 4);
    expect(calls.every(isPeriodCall)).toBe(true);
    expect((await periodRows("page", "month")).map((r) => r.users)).toEqual([5, 5, 63, 63, 49, 49]);
    expect(await periodRows("source_medium", "week")).toEqual(weeks);
    expect((await ga4Due(db, connectorId, new Date(clock))).periods).toBe(false);
  });

  it("stores a week or month report page with more pages than one insert can hold", async () => {
    // A big site: one report page of 9,000 page paths a week, more rows than
    // Postgres takes in one statement (8 values a row, 65,535 at most).
    const PAGES = 9_000;
    pageCap = 250_000;
    PERIOD_VALUES.pagePath = Array.from({ length: PAGES }, (_, i) => [`/p${i}`]);
    try {
      const result = await run();
      expect(result.status).toBe("success");
      const weeks = await db.execute<{ start: string; n: number }>(sql`
        select start::text, count(*)::int as n from totals_period_visitors
        where connector_id = ${connectorId} and kind = 'page' and period = 'week'
        group by start order by start`);
      expect(weeks).toHaveLength(9);
      expect(weeks.every((w) => w.n === PAGES)).toBe(true);
      const months = await periodRows("page", "month");
      expect(months).toHaveLength(3 * PAGES);
      expect(months.find((m) => m.start === "2026-10-01" && m.value === "/p8999")).toMatchObject({
        page_key: "/p8999",
        users: 63,
      });
    } finally {
      PERIOD_VALUES.pagePath = [["/B/"], ["/a"]];
    }
  }, 60_000);

  it("reads the current and previous week and month of every breakdown again each day", async () => {
    await run();
    clock += 86_400_000;
    today = "2026-11-25";
    // GA4's new numbers, and /B/ no longer in them.
    periodUsers = () => 99;
    PERIOD_VALUES.pagePath = [["/a"]];
    try {
      calls = [];
      const result = await run();
      expect(result.status).toBe("success");
      const starts = calls
        .filter((c) => (c.dimensions ?? []).map((d) => d.name).join() === "isoYearIsoWeek,pagePath")
        .map((c) => [c.dateRanges[0]?.startDate, c.dateRanges[0]?.endDate]);
      expect(starts).toEqual([["2026-11-16", "2026-11-25"]]);
      const weeks = await periodRows("page", "week");
      expect(
        weeks.filter((w) => w.start >= "2026-11-16").map((w) => [w.start, w.value, w.users]),
      ).toEqual([
        ["2026-11-16", "/a", 99],
        ["2026-11-23", "/a", 99],
      ]);
      // Older weeks are kept as they were.
      expect(weeks.filter((w) => w.start === "2026-11-09").map((w) => w.users)).toEqual([15, 15]);
      const months = await periodRows("page", "month");
      expect(months.filter((m) => m.start === "2026-11-01").map((m) => [m.value, m.users])).toEqual(
        [["/a", 99]],
      );
      expect(months.filter((m) => m.start === "2026-10-01").map((m) => m.users)).toEqual([63, 63]);
    } finally {
      PERIOD_VALUES.pagePath = [["/B/"], ["/a"]];
    }
  });

  it("goes on with the period users from its place after a token stop", async () => {
    await run();
    const wanted = await db.execute(
      sql`select kind, period, start::text, value, value2, visitors from totals_period_visitors
        where connector_id = ${connectorId} and kind <> 'site' order by 1, 2, 3, 4, 5`,
    );
    await copiedBefore();
    calls = [];
    let n = 0;
    override = (b) => {
      if (isPeriodCall(b) && ++n >= 10) remaining = 15_000;
      return undefined;
    };
    const stopped = await run();
    expect(stopped.status).toBe("partial");
    if (stopped.status !== "partial") return;
    expect(stopped.stats.ga4?.periodsLeft).toBeGreaterThan(0);
    expect(calls).toHaveLength(10);
    // After the reset it reads only what is left: no report page twice.
    override = () => undefined;
    remaining = 150_000;
    clock = Date.parse("2026-11-25T08:05:00Z");
    const done = await run();
    expect(done.status).toBe("success");
    expect(calls.filter(isPeriodCall).length).toBe(14 * 3 * 2 + 4);
    const got = await db.execute(
      sql`select kind, period, start::text, value, value2, visitors from totals_period_visitors
        where connector_id = ${connectorId} and kind <> 'site' and start < '2026-11-01'
        order by 1, 2, 3, 4, 5`,
    );
    expect(got).toEqual(wanted.filter((r) => String(r.start) < "2026-11-01"));
  });

  it("marks a stopped period read not complete, and a resumed back-fill keeps periods read further", async () => {
    await run();
    await copiedBefore();
    // The back-fill (made on 24 November) stops after the page month and the
    // first of the two pages of the page weeks of November.
    let n = 0;
    override = (b) => {
      if (isPeriodCall(b) && ++n >= 2) remaining = 15_000;
      return undefined;
    };
    calls = [];
    const stopped = await run();
    expect(stopped.status).toBe("partial");
    expect(calls).toHaveLength(2);
    expect(await periodState("page", "month")).toEqual([
      { start: "2026-11-01", through: "2026-11-24", complete: true },
    ]);
    // Pages of a report are written one at a time: not complete until its last page.
    const weeks = await periodState("page", "week");
    expect(weeks.map((w) => [w.start, w.through, w.complete])).toEqual([
      ["2026-11-02", "2026-11-08", false],
      ["2026-11-09", "2026-11-15", false],
      ["2026-11-16", "2026-11-22", false],
      ["2026-11-23", "2026-11-24", false],
    ]);

    // Resumed on 8 December: the daily job first reads the whole of November
    // again (from the day after the newest stored day); the back-fill then
    // reads November only to 24 November, so it keeps what the daily job read.
    override = () => undefined;
    remaining = 150_000;
    clock = Date.parse("2026-12-08T15:00:00Z");
    today = "2026-12-08";
    const done = await run();
    expect(done.status).toBe("success");
    if (done.status !== "success") return;
    expect(done.stats.ga4?.periodsFinished).toBe(true);
    // 30 days of November: GA4's own 2 × 30 + 1, not the 49 of 24 days.
    for (const kind of ["page", "landing", "event"]) {
      expect(
        (await periodRows(kind, "month"))
          .filter((r) => r.start === "2026-11-01")
          .map((r) => r.users),
      ).toEqual(kind === "page" ? [61, 61] : [61]);
      expect((await periodState(kind, "month")).filter((r) => r.start === "2026-11-01")).toEqual([
        { start: "2026-11-01", through: "2026-11-30", complete: true },
      ]);
    }
    // The week of 23 November is the daily job's whole week; older weeks are the back-fill's.
    expect(
      (await periodRows("page", "week"))
        .filter((r) => r.start >= "2026-11-16" && r.start <= "2026-11-23")
        .map((r) => [r.start, r.value, r.users]),
    ).toEqual([
      ["2026-11-16", "/B/", 15],
      ["2026-11-16", "/a", 15],
      ["2026-11-23", "/B/", 15],
      ["2026-11-23", "/a", 15],
    ]);
    expect((await periodState("page", "week")).every((w) => w.complete)).toBe(true);
  });

  it("writes Pragnatics' channels, merging GA4 groups that become one channel", async () => {
    // Pages of 7 rows: a day's Paid Search and Paid Shopping rows can be on
    // different pages, so merging also works across pages.
    sourceRows = (g) => [
      [
        [g, "google", "cpc", "brand", "Paid Search"],
        [4, 2, 3, 1, 0, 0],
      ],
      [
        [g, "google", "cpc", "brand", "Paid Shopping"],
        [2, 1, 2, 1, 1, 1.5],
      ],
      [
        [g, "chatgpt.com", "referral", "(referral)", "AI Assistant"],
        [1, 1, 1, 0, 0, 0],
      ],
      [
        [g, "x", "y", "z", "Brand New Group"],
        [1, 0, 1, 0, 0, 0],
      ],
      [
        [g, "google", "organic", "(organic)", "ORGANIC SEARCH"],
        [7, 4, 5, 4, 1, 2.5],
      ],
    ];
    splitRows = (g) => [
      [
        [g, "/a", "Organic Search", "IN", "mobile"],
        [6, 5, 15],
      ],
      [
        [g, "/a", "Paid Search", "IN", "mobile"],
        [5, 4, 15],
      ],
      [
        [g, "/a", "Paid Social", "IN", "mobile"],
        [3, 2, 9],
      ],
    ];
    PERIOD_VALUES.sessionDefaultChannelGroup = [
      ["Organic Search"],
      ["Paid Search"],
      ["Paid Social"],
      ["AI Assistant"],
    ];
    await db
      .update(schema.connectors)
      .set({ config: sql`${schema.connectors.config} || '{"splitLimit": 10}'::jsonb` })
      .where(eq(schema.connectors.id, connectorId));
    const logs: string[] = [];
    const result = await syncGa4(conn, connectorId, { ...options(), log: (m) => logs.push(m) });
    expect(result.status).toBe("success");

    const traffic = await db.execute<Record<string, unknown>>(sql`
      select channel, utm_source, visits, engaged_visits, visitors, new_visitors, key_events, revenue
      from totals_breakdowns where connector_id = ${connectorId} and kind = 'traffic'
        and date = '2026-11-01' order by channel`);
    expect([...traffic]).toEqual([
      expect.objectContaining({ channel: "AI assistants", visits: 1, visitors: 1 }),
      expect.objectContaining({ channel: "Organic search", visits: 7, visitors: 5 }),
      // Paid Search and Paid Shopping: numbers added, visitors unknown.
      {
        channel: "Paid",
        utm_source: "google",
        visits: 6,
        engaged_visits: 3,
        visitors: null,
        new_visitors: 2,
        key_events: 1,
        revenue: 1.5,
      },
      // A group not in the table is a referral, and the run says so once.
      expect.objectContaining({ channel: "Referral", utm_source: "x", visits: 1 }),
    ]);
    expect(logs.filter((l) => l.includes('"Brand New Group"'))).toHaveLength(1);
    // Every day merged the same way, wherever its rows were cut into pages.
    const split = await db.execute<{
      channel: string;
      days: number;
      views: number;
      visits: number;
    }>(
      sql`select channel, count(*)::int as days, sum(pageviews)::int as views, sum(visits)::int as visits
      from totals_breakdowns where connector_id = ${connectorId} and kind = 'page_split'
      group by 1 order by 1`,
    );
    expect([...split]).toEqual([
      { channel: "Organic search", days: 57, views: 57 * 6, visits: 57 * 5 },
      { channel: "Paid", days: 57, views: 57 * 8, visits: 57 * 6 },
    ]);
    const paidSources = await db.execute<{ days: number; visits: number }>(sql`
      select count(*)::int as days, sum(visits)::int as visits from totals_breakdowns
      where connector_id = ${connectorId} and kind = 'traffic' and channel = 'Paid'`);
    expect(paidSources[0]).toEqual({ days: 57, visits: 57 * 6 });

    // GA4's own users per month: exact for a channel of one GA4 group,
    // unknown for Paid (Paid Search and Paid Social cannot be added).
    expect((await periodRows("channel", "month")).map((r) => [r.start, r.value, r.users])).toEqual([
      ["2026-09-01", "AI assistants", 5],
      ["2026-09-01", "Organic search", 5],
      ["2026-09-01", "Paid", null],
      ["2026-10-01", "AI assistants", 63],
      ["2026-10-01", "Organic search", 63],
      ["2026-10-01", "Paid", null],
      ["2026-11-01", "AI assistants", 49],
      ["2026-11-01", "Organic search", 49],
      ["2026-11-01", "Paid", null],
    ]);
    const weeks = await periodRows("channel", "week");
    expect(weeks.filter((w) => w.value === "Paid").every((w) => w.users === null)).toBe(true);
    expect(weeks.filter((w) => w.value === "Organic search").every((w) => w.users > 0)).toBe(true);
    expect((await periodState("channel", "week")).every((w) => w.complete)).toBe(true);
  });

  it("asks GA4 for each page's hostname and query string, so ?id= pages and other hostnames are their own pages", async () => {
    // A GA4-only shop that keeps ?id=, with a docs hostname.
    await db
      .update(schema.connectors)
      .set({
        queryAllowlist: ["id"],
        hostnames: ["example.com", "docs.example.com"],
        config: { propertyId: PROPERTY, timeZone: "America/New_York", splitLimit: 1000 },
      })
      .where(eq(schema.connectors.id, connectorId));
    const asked = new Set<string>();
    override = (b) => {
      const dims = (b.dimensions ?? []).map((d) => d.name);
      if (dims.at(-1) !== "hostName") return undefined;
      asked.add(dims.join());
      const plain = dims
        .slice(0, -1)
        .map((d) =>
          d === "pagePathPlusQueryString"
            ? "pagePath"
            : d === "landingPagePlusQueryString"
              ? "landingPage"
              : d,
        );
      const reply = report({ ...b, dimensions: plain.map((name) => ({ name })) });
      const body = reply.body as {
        dimensionHeaders?: { name: string }[];
        rows: { dimensionValues: { value: string }[]; metricValues: unknown[] }[];
      };
      if (body.dimensionHeaders) body.dimensionHeaders = dims.map((name) => ({ name }));
      const at = plain.findIndex((d) => d === "pagePath" || d === "landingPage");
      const put = (v: { value: string }[], path: string, host: string) => [
        ...v.slice(0, at),
        { value: path },
        ...v.slice(at + 1),
        { value: host },
      ];
      // /a is a product with two ids on the main hostname (with and without
      // www.); /B/ is on the docs hostname.
      body.rows = body.rows.flatMap((r) => {
        const v = r.dimensionValues;
        return v[at]?.value === "/a"
          ? [
              { ...r, dimensionValues: put(v, "/a?id=1&utm_source=mail", "www.example.com") },
              { ...r, dimensionValues: put(v, "/a?id=2", "example.com") },
            ]
          : [{ ...r, dimensionValues: put(v, v[at]?.value ?? "", "docs.example.com") }];
      });
      return reply;
    };
    const outcome = await syncGa4(conn, connectorId, {
      ...options(),
      createGa4Client: (key: ServiceAccountKey) =>
        new Ga4Client({
          key,
          dataUrl: base,
          adminUrl: base,
          tokenUrl: `${base}/token`,
          spacingMs: 0,
          retryMs: 0,
          now: () => new Date(clock),
          pages: { query: true },
        }),
    });
    expect(outcome.status).not.toBe("failed");
    expect([...asked]).toEqual(
      expect.arrayContaining([
        "date,pagePathPlusQueryString,hostName",
        "date,landingPagePlusQueryString,hostName",
        "date,pagePathPlusQueryString,pageTitle,hostName",
        "date,pagePathPlusQueryString,sessionDefaultChannelGroup,countryId,deviceCategory,hostName",
      ]),
    );
    const rows = await db.execute<{ kind: string; path: string; page_key: string; title: string }>(
      sql`select distinct kind, path, page_key, title from totals_breakdowns
        where connector_id = ${connectorId} and kind in ('page', 'page_split') order by 1, 2`,
    );
    const pages = rows.filter((r) => r.kind === "page");
    expect(
      [...new Set(pages.map((r) => JSON.stringify([r.path, r.page_key])))].map((x) =>
        JSON.parse(x),
      ),
    ).toEqual([
      ["https://docs.example.com/B/", "docs.example.com/b"],
      ["https://example.com/a?id=2", "/a?id=2"],
      ["https://www.example.com/a?id=1&utm_source=mail", "/a?id=1"],
    ]);
    // Titles found their pages by hostname and query string too.
    const titled = await db.execute<{ path: string; title: string }>(sql`
      select path, title from totals_breakdowns
      where connector_id = ${connectorId} and kind = 'page' and date = '2026-11-01' order by path`);
    expect(titled.map((r) => [r.path, r.title])).toEqual([
      ["https://docs.example.com/B/", "B"],
      ["https://example.com/a?id=2", "A title"],
      ["https://www.example.com/a?id=1&utm_source=mail", "A title"],
    ]);
    expect(
      [...new Set(rows.filter((r) => r.kind === "page_split").map((r) => r.page_key))].sort(),
    ).toEqual(["/a?id=1", "/a?id=2", "docs.example.com/b"]);
    // Period users of pages are stored the same way.
    const periods = await db.execute<{ value: string; page_key: string }>(
      sql`select distinct value, page_key from totals_period_visitors
        where connector_id = ${connectorId} and kind = 'page'`,
    );
    for (const p of periods) expect(p.value.startsWith("https://")).toBe(true);
  });
});

describe.skipIf(!url)("GA4 page split days GA4 cuts short", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let connectorId: string;
  let clock: number;
  const START = Date.parse("2026-11-24T15:00:00Z");
  const DAY = "2026-11-20";

  /** One kind of visit on DAY: its page (with any query string) and where it came from. */
  interface Visit {
    path: string;
    channel: string;
    country: string;
    continent: string;
    device: string;
    views: number;
    visits: number;
    /** The session: GA4 counts a session once per row, however many page views it has there. */
    sid?: string;
  }
  /** Whether a row of these values passes a GA4 filter. */
  const meets = (f: Filter | undefined, row: Record<string, string>): boolean => {
    if (!f) return true;
    if (f.andGroup) return f.andGroup.expressions.every((e) => meets(e, row));
    if (f.orGroup) return f.orGroup.expressions.some((e) => meets(e, row));
    if (f.notExpression) return !meets(f.notExpression, row);
    const t = f.filter;
    if (!t) throw new Error("unknown filter");
    const value = row[t.fieldName];
    if (value === undefined) throw new Error(`no ${t.fieldName} in the fake`);
    if (t.inListFilter)
      return t.inListFilter.values.some((v) => v.toLowerCase() === value.toLowerCase());
    if (t.stringFilter?.matchType === "FULL_REGEXP")
      return new RegExp(`^(?:${t.stringFilter.value})$`).test(value);
    throw new Error("unknown filter");
  };
  /**
   * The page split of DAY as GA4 answers it: at most `cap` rows a day, the
   * rest grouped into one "(other)" row (dataLossFromOtherRow).
   */
  const splitOf = (visits: Visit[], cap: number) => (b: Body) => {
    const dims = (b.dimensions ?? []).map((d) => d.name);
    if (dims[1] !== "pagePath" && dims[1] !== "pagePathPlusQueryString") return undefined;
    if (dims[2] !== "sessionDefaultChannelGroup") return undefined;
    const range = b.dateRanges[0] as { startDate: string; endDate: string };
    if (DAY < range.startDate || DAY > range.endDate)
      return { status: 200, body: { rows: [], rowCount: 0, metadata: {} } };
    const grouped = new Map<string, { keys: string[]; values: number[]; sessions: Set<string> }>();
    for (const [i, v] of visits.entries()) {
      const row: Record<string, string> = {
        date: DAY.replaceAll("-", ""),
        pagePath: v.path.split("?")[0] as string,
        pagePathPlusQueryString: v.path,
        sessionDefaultChannelGroup: v.channel,
        countryId: v.country,
        continent: v.continent,
        deviceCategory: v.device,
        hostName: "example.com",
      };
      if (!meets(b.dimensionFilter, row)) continue;
      const keys = dims.map((d) => row[d] as string);
      const id = keys.join("|");
      const seen = grouped.get(id) ?? { keys, values: [0, 0, 0], sessions: new Set<string>() };
      const fresh = v.sid === undefined || !seen.sessions.has(v.sid);
      seen.sessions.add(v.sid ?? `visit ${i}`);
      const visits = (seen.values[1] ?? 0) + (fresh ? v.visits : 0);
      seen.values = [(seen.values[0] ?? 0) + v.views, visits, 0];
      grouped.set(id, seen);
    }
    let all: { keys: string[]; values: number[] }[] = [...grouped.values()].sort(
      (x, y) => (y.values[0] ?? 0) - (x.values[0] ?? 0),
    );
    const cut = all.length > cap;
    if (cut) {
      const rest = all.slice(cap - 1);
      all = [
        ...all.slice(0, cap - 1),
        {
          keys: [DAY.replaceAll("-", ""), ...dims.slice(1).map(() => "(other)")],
          values: [0, 1].map((i) => rest.reduce((n, r) => n + (r.values[i] ?? 0), 0)).concat(0),
        },
      ];
    }
    const offset = b.offset ?? 0;
    const rows = all.slice(offset, offset + Math.min(b.limit, pageCap));
    return {
      status: 200,
      body: {
        dimensionHeaders: dims.map((name) => ({ name })),
        metricHeaders: b.metrics.map((m) => ({ name: m.name, type: "TYPE_INTEGER" })),
        rows: rows.map((r) => ({
          dimensionValues: r.keys.map((value) => ({ value })),
          metricValues: r.values.map((value) => ({ value: String(value) })),
        })),
        rowCount: all.length,
        metadata: {
          timeZone: "America/New_York",
          currencyCode: "USD",
          ...(cut ? { dataLossFromOtherRow: true } : {}),
        },
        propertyQuota: {
          tokensPerDay: { consumed: 1, remaining },
          tokensPerHour: { consumed: 1, remaining: 39_000 },
          tokensPerProjectPerHour: { consumed: 1, remaining: 13_000 },
        },
      },
    };
  };
  /** Visits of every device, channel and country: 3 x 3 x 3 x paths. */
  const spread = (paths: string[], devices = ["desktop", "mobile", "tablet"]) =>
    devices.flatMap((device) =>
      ["Organic Search", "Direct", "Paid Search"].flatMap((channel) =>
        [
          ["IN", "Asia"],
          ["US", "Americas"],
          ["DE", "Europe"],
        ].flatMap(([country, continent]) =>
          paths.map(
            (path, i): Visit => ({
              path,
              channel,
              country: country as string,
              continent: continent as string,
              device,
              views: 2 + i,
              visits: 1,
            }),
          ),
        ),
      ),
    );

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  beforeEach(async () => {
    calls = [];
    override = () => undefined;
    pageCap = 7;
    remaining = 150_000;
    users = () => 5;
    gone = new Set();
    sourceRows = null;
    splitRows = null;
    clock = START;
    today = "2026-11-24";
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Shop" }).returning();
    const connector = await addTestConnector(
      db,
      project?.id as string,
      {
        type: "ga4",
        name: "Shop GA4",
        sourceKey: PROPERTY,
        config: { propertyId: PROPERTY, timeZone: "America/New_York", splitLimit: 1000 },
        hostnames: ["example.com"],
      },
      encryptSecret(JSON.stringify(KEY), secretKey),
    );
    connectorId = connector.id;
  });

  const options = (pages?: { query: boolean }) => ({
    hours: false,
    trigger: "manual",
    secretKey,
    deadline: new Date(clock + 3_600_000),
    now: () => new Date(clock),
    log: (m: string) => logs.push(m),
    createGa4Client: (key: ServiceAccountKey) =>
      new Ga4Client({
        key,
        dataUrl: base,
        adminUrl: base,
        tokenUrl: `${base}/token`,
        spacingMs: 0,
        retryMs: 0,
        now: () => new Date(clock),
        ...(pages ? { pages } : {}),
      }),
  });
  let logs: string[] = [];
  /** DAY's page split as stored, and its day state. */
  const stored = async () => {
    const rows = await db.execute<{
      path: string;
      page_key: string;
      views: number;
      visits: number;
    }>(
      sql`select path, page_key, pageviews::int as views, visits::int as visits from totals_breakdowns
        where connector_id = ${connectorId} and kind = 'page_split' and date = ${DAY}`,
    );
    const [state] = await db
      .select()
      .from(schema.totalsDayState)
      .where(
        sql`connector_id = ${connectorId} and period = 'day' and kind = 'page_split' and start = ${DAY}`,
      );
    return { rows: [...rows], state };
  };
  const pieceAsks = () =>
    calls.filter(
      (c) =>
        (c.dimensions ?? []).some((d) => d.name === "deviceCategory") &&
        JSON.stringify(c.dimensionFilter ?? {}).includes("deviceCategory"),
    );

  it("asks a cut day again in pieces until no piece is cut, and keeps no flag", async () => {
    // 54 rows over all devices; mobile has 3 more pages, so even its piece is cut.
    const visits = [...spread(["/a", "/b"]), ...spread(["/c", "/d", "/e"], ["mobile"])];
    override = splitOf(visits, 20);
    logs = [];
    const outcome = await syncGa4(conn, connectorId, options());
    expect(outcome.status).toBe("success");
    const { rows, state } = await stored();
    // Every row, none grouped: the pieces cover the day exactly once.
    expect(rows.some((r) => r.path === "(other)")).toBe(false);
    expect(rows).toHaveLength(visits.length);
    expect(rows.reduce((n, r) => n + r.views, 0)).toBe(visits.reduce((n, v) => n + v.views, 0));
    expect(state).toMatchObject({ otherRows: false, rowLimit: false });
    // Per device (4 and the rest), then mobile per channel group its rows
    // have (3 and the rest). (Each piece once, whatever its pages.)
    const asked = [...new Set(pieceAsks().map((c) => JSON.stringify(c.dimensionFilter)))];
    expect(asked.filter((f) => !f.includes("sessionDefaultChannelGroup"))).toHaveLength(5);
    expect(asked.filter((f) => f.includes("sessionDefaultChannelGroup"))).toHaveLength(4);
    expect(asked.every((f) => !f.includes("continent"))).toBe(true);
    expect(logs.some((l) => /1 days cut short, asked again in pieces/.test(l))).toBe(true);
  });

  it("keeps the flag for a day still cut at the last level, and stops for the token budget then goes on", async () => {
    // Mobile organic visitors from India on 40 pages: cut even per continent.
    const many = Array.from({ length: 40 }, (_, i) => `/p${i}`).map(
      (path): Visit => ({
        path,
        channel: "Organic Search",
        country: "IN",
        continent: "Asia",
        device: "mobile",
        views: 1,
        visits: 1,
      }),
    );
    const visits = [...spread(["/a", "/b"]), ...many];
    const fake = splitOf(visits, 20);
    // The token budget runs low after the third piece.
    let pieces = 0;
    override = (b) => {
      const answer = fake(b);
      if (answer && JSON.stringify(b.dimensionFilter ?? {}).includes("deviceCategory"))
        if (++pieces === 3) remaining = 1000;
      return answer;
    };
    logs = [];
    const first = await syncGa4(conn, connectorId, options());
    expect(first.status).toBe("partial");
    const paused = await stored();
    expect(paused.state?.otherRows).toBe(true);
    // After the reset: it goes on from the piece it stopped at.
    remaining = 150_000;
    clock = Date.parse("2026-11-25T09:00:00Z");
    const before = pieceAsks().length;
    const second = await syncGa4(conn, connectorId, options());
    expect(second.status).not.toBe("failed");
    expect(pieceAsks().length - before).toBeGreaterThan(0);
    const { rows, state } = await stored();
    // Still cut at the last level: its (other) row is kept, and the day keeps its flag.
    expect(state).toMatchObject({ otherRows: true });
    expect(rows.filter((r) => r.path === "(other)")).toHaveLength(1);
    // Every view is there once.
    expect(rows.reduce((n, r) => n + r.views, 0)).toBe(visits.reduce((n, v) => n + v.views, 0));
    expect(logs.some((l) => /still cut short after \d+ pieces/.test(l))).toBe(true);
  });

  /** A split fake, and other page reports as the usual fake with each page on the main hostname. */
  const withPages = (split: (b: Body) => ReturnType<typeof report> | undefined) => (b: Body) => {
    const answer = split(b);
    if (answer) return answer;
    const dims = (b.dimensions ?? []).map((d) => d.name);
    if (dims.at(-1) !== "hostName") return undefined;
    const plain = dims
      .slice(0, -1)
      .map((d) => d.replace("PlusQueryString", "").replace("pagePathQuery", "pagePath"));
    const reply = report({ ...b, dimensions: plain.map((name) => ({ name })) });
    const body = reply.body as {
      dimensionHeaders?: { name: string }[];
      rows: { dimensionValues: { value: string }[] }[];
    };
    if (body.dimensionHeaders) body.dimensionHeaders = dims.map((name) => ({ name }));
    for (const r of body.rows) r.dimensionValues.push({ value: "example.com" });
    return reply;
  };

  it("asks the split without query strings, and the rows with a kept parameter apart", async () => {
    await db
      .update(schema.connectors)
      .set({ queryAllowlist: ["id"] })
      .where(eq(schema.connectors.id, connectorId));
    const visit = (path: string, views: number): Visit => ({
      path,
      channel: "Direct",
      country: "US",
      continent: "Americas",
      device: "desktop",
      views,
      visits: 1,
    });
    const split = splitOf(
      [
        visit("/p?id=1&utm_source=a", 4),
        visit("/p?id=1&utm_source=b", 3),
        visit("/p?%69d=2", 2),
        visit("/p?utm_source=c", 2),
        visit("/p", 1),
        visit("/q?ref=x", 5),
      ],
      20,
    );
    override = withPages(split);
    const outcome = await syncGa4(conn, connectorId, options({ query: true }));
    expect(outcome.status).toBe("success");
    const splitAsks = calls.filter((c) =>
      (c.dimensions ?? []).some((d) => d.name === "sessionDefaultChannelGroup"),
    );
    // The split itself never asks for query strings, and leaves out the page
    // views with a kept parameter; the second report asks only those.
    const plain = splitAsks.filter((c) => c.dimensions?.[1]?.name === "pagePath");
    expect(plain.length).toBeGreaterThan(0);
    for (const c of plain)
      expect(c.dimensionFilter).toMatchObject({
        notExpression: { filter: { fieldName: "pagePathPlusQueryString" } },
      });
    const withQuery = splitAsks.filter(
      (c) => c.dimensions?.[1]?.name === "pagePathPlusQueryString",
    );
    expect(withQuery.length).toBeGreaterThan(0);
    for (const c of withQuery)
      expect(JSON.stringify(c.dimensionFilter)).toContain("pagePathPlusQueryString");
    const { rows } = await stored();
    const byKey = new Map<string, number>();
    for (const r of rows) byKey.set(r.page_key, (byKey.get(r.page_key) ?? 0) + r.views);
    expect(Object.fromEntries(byKey)).toEqual({ "/p": 3, "/p?id=1": 7, "/p?id=2": 2, "/q": 5 });
  });

  const splitVisit = (path: string, views: number): Visit => ({
    path,
    channel: "Direct",
    country: "US",
    continent: "Americas",
    device: "desktop",
    views,
    visits: 1,
  });

  it("splits a long allowlist into several filter expressions, with the same rows", async () => {
    // Nine names of 60 characters: each one's expression is too long to share.
    const long = Array.from({ length: 8 }, (_, i) => `k${i}${"x".repeat(58)}`);
    await db
      .update(schema.connectors)
      .set({ queryAllowlist: ["id", ...long] })
      .where(eq(schema.connectors.id, connectorId));
    override = withPages(
      splitOf(
        [
          splitVisit("/p?id=1&utm_source=a", 4),
          splitVisit(`/p?${long[7]}=2`, 3),
          splitVisit("/p?utm_source=c", 2),
          splitVisit("/p", 1),
        ],
        20,
      ),
    );
    expect((await syncGa4(conn, connectorId, options({ query: true }))).status).toBe("success");
    const withQuery = calls.filter(
      (c) =>
        (c.dimensions ?? []).some((d) => d.name === "sessionDefaultChannelGroup") &&
        c.dimensions?.[1]?.name === "pagePathPlusQueryString",
    );
    expect(withQuery.length).toBeGreaterThan(0);
    for (const c of withQuery) {
      const group = c.dimensionFilter?.orGroup?.expressions ?? [];
      expect(group.length).toBeGreaterThan(1);
      for (const e of group)
        expect((e.filter?.stringFilter?.value ?? "").length).toBeLessThanOrEqual(1_000);
    }
    const { rows } = await stored();
    const byKey = new Map<string, number>();
    for (const r of rows) byKey.set(r.page_key, (byKey.get(r.page_key) ?? 0) + r.views);
    expect(Object.fromEntries(byKey)).toEqual({
      "/p": 3,
      "/p?id=1": 4,
      [`/p?${long[7]}=2`]: 3,
    });
  });

  it("asks the split without query strings when the allowlist is too long to filter on, and says so", async () => {
    // One name whose expression alone is over the limit.
    await db
      .update(schema.connectors)
      .set({ queryAllowlist: ["id", "n".repeat(100)] })
      .where(eq(schema.connectors.id, connectorId));
    override = withPages(splitOf([splitVisit("/p?id=1", 4), splitVisit("/p", 1)], 20));
    expect((await syncGa4(conn, connectorId, options({ query: true }))).status).toBe("success");
    // The split: day, page, channel group…
    const splitAsks = calls.filter((c) => c.dimensions?.[2]?.name === "sessionDefaultChannelGroup");
    expect(splitAsks.length).toBeGreaterThan(0);
    for (const c of splitAsks) {
      expect(c.dimensions?.[1]?.name).toBe("pagePath");
      expect(JSON.stringify(c.dimensionFilter ?? null)).not.toContain("pagePathPlusQueryString");
    }
    const { rows } = await stored();
    const byKey = new Map<string, number>();
    for (const r of rows) byKey.set(r.page_key, (byKey.get(r.page_key) ?? 0) + r.views);
    expect(Object.fromEntries(byKey)).toEqual({ "/p": 5 });
    const marked = await db
      .select({ start: schema.totalsDayState.start })
      .from(schema.totalsDayState)
      .where(eq(schema.totalsDayState.kind, "page_split_no_query"));
    expect(marked.map((r) => r.start)).toEqual([DAY]);
  });

  it("counts a session on each page it saw, with and without a kept parameter", async () => {
    // One session saw /p, /p?id=1 and /p?id=2: one visit on each page.
    await db
      .update(schema.connectors)
      .set({ queryAllowlist: ["id"] })
      .where(eq(schema.connectors.id, connectorId));
    const visits = ["/p", "/p?id=1", "/p?id=2"].map(
      (path): Visit => ({
        path,
        channel: "Direct",
        country: "US",
        continent: "Americas",
        device: "desktop",
        views: 1,
        visits: 1,
        sid: "one session",
      }),
    );
    override = withPages(splitOf(visits, 20));
    expect((await syncGa4(conn, connectorId, options({ query: true }))).status).toBe("success");
    const { rows } = await stored();
    const byKey = Object.fromEntries(rows.map((r) => [r.page_key, [r.views, r.visits]]));
    expect(byKey).toEqual({ "/p": [1, 1], "/p?id=1": [1, 1], "/p?id=2": [1, 1] });
  });

  it("counts a session once on a page seen with only an encoded parameter that isn't kept", async () => {
    // %75tm_source is utm_source: the page key drops it, so both views are /p.
    await db
      .update(schema.connectors)
      .set({ queryAllowlist: ["id"] })
      .where(eq(schema.connectors.id, connectorId));
    const visits = ["/p", "/p?%75tm_source=ad"].map(
      (path): Visit => ({
        path,
        channel: "Direct",
        country: "US",
        continent: "Americas",
        device: "desktop",
        views: 1,
        visits: 1,
        sid: "one session",
      }),
    );
    override = withPages(splitOf(visits, 20));
    expect((await syncGa4(conn, connectorId, options({ query: true }))).status).toBe("success");
    const { rows } = await stored();
    const byKey = Object.fromEntries(rows.map((r) => [r.page_key, [r.views, r.visits]]));
    expect(byKey).toEqual({ "/p": [2, 1] });
  });

  it("asks a day with more rows than the split limit again in pieces, each with its own limit", async () => {
    // 27 combinations, 2 kept a day: GA4 itself never cuts the day short.
    await db
      .update(schema.connectors)
      .set({ config: { propertyId: PROPERTY, timeZone: "America/New_York", splitLimit: 2 } })
      .where(eq(schema.connectors.id, connectorId));
    const visits = spread(["/a"]);
    override = splitOf(visits, 1000);
    logs = [];
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    const { rows, state } = await stored();
    expect(pieceAsks().length).toBeGreaterThan(0);
    expect(pieceAsks().length).toBeLessThanOrEqual(120);
    expect(rows).toHaveLength(27);
    expect(rows.reduce((n, r) => n + r.views, 0)).toBe(visits.reduce((n, v) => n + v.views, 0));
    expect(state).toMatchObject({ otherRows: false, rowLimit: false });
  });

  it("keeps every row of a day GA4 cut short when its pieces exceed the first read's limit", async () => {
    // GA4 keeps 5 rows a request, Pragnatics 6 a day: the pieces keep 6 each.
    await db
      .update(schema.connectors)
      .set({ config: { propertyId: PROPERTY, timeZone: "America/New_York", splitLimit: 6 } })
      .where(eq(schema.connectors.id, connectorId));
    const visits = spread(["/a"]);
    override = splitOf(visits, 5);
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    const { rows, state } = await stored();
    expect(rows).toHaveLength(27);
    expect(rows.some((r) => r.path === "(other)")).toBe(false);
    expect(state).toMatchObject({ otherRows: false, rowLimit: false });
  });

  it("asks the kept-parameter report in pieces of its own when GA4 cuts it short", async () => {
    // Only the page views with a kept parameter are too many for one request.
    await db
      .update(schema.connectors)
      .set({ queryAllowlist: ["id"] })
      .where(eq(schema.connectors.id, connectorId));
    const visits = [
      ...spread(["/p?id=1", "/p?id=2"]),
      {
        path: "/q",
        channel: "Direct",
        country: "US",
        continent: "Americas",
        device: "desktop",
        views: 9,
        visits: 1,
      },
    ];
    override = withPages(splitOf(visits, 20));
    expect((await syncGa4(conn, connectorId, options({ query: true }))).status).toBe("success");
    const { rows, state } = await stored();
    expect(rows.some((r) => r.path === "(other)")).toBe(false);
    expect(rows).toHaveLength(visits.length);
    expect(rows.reduce((n, r) => n + r.views, 0)).toBe(visits.reduce((n, v) => n + v.views, 0));
    expect(state).toMatchObject({ otherRows: false, rowLimit: false });
    // The second report was asked in pieces (with its query filter).
    expect(pieceAsks().some((c) => c.dimensions?.[1]?.name === "pagePathPlusQueryString")).toBe(
      true,
    );
  });
});
