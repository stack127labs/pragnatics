import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { GscClient, type ServiceAccountKey } from "@pragnatics/connectors";
import { encryptSecret } from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  type Database,
  resetDatabase,
  SEARCH_READ_SCOPE,
  saveCredential,
  schema,
} from "@pragnatics/db";
import { and, eq, ne, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gscDue, pacificDay, syncGsc } from "./gsc.ts";
import { runDueConnectors } from "./schedule.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const SITE = "sc-domain:example.com";
const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../connectors/src/gsc/fixtures/${name}.json`, import.meta.url),
      "utf8",
    ),
  );

/** Throwaway keys made for the test; never real ones. */
const makeKey = (email: string) => ({
  client_email: email,
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
});
const KEY = makeKey("pragnatics@example.iam.gserviceaccount.com");
const OTHER_KEY = makeKey("other@example.iam.gserviceaccount.com");

const DAY = 86_400_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// A local Google. Web has data from 2026-10-01; image on one day; the other
// types have none. Each day: 10 clicks and 50 impressions in total; query
// rows hold 8 clicks and 40 impressions (the rest is hidden).
// ---------------------------------------------------------------------------

let today = "2026-11-24";
const WEB_START = "2026-10-01";
const total = (type: string, date: string) => {
  if (type === "web" && date >= WEB_START && date <= today && date !== "2026-10-10")
    return { clicks: 10, impressions: 50, position: 4.5 };
  if (type === "image" && date === "2026-11-01") return { clicks: 1, impressions: 3, position: 9 };
  return { clicks: 0, impressions: 0, position: 0 };
};
const row = (keys: string[], clicks: number, impressions: number, position = 5) => ({
  keys,
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : 0,
  position,
});

type Body = {
  type: string;
  startDate: string;
  endDate: string;
  dimensions: string[];
  dataState: string;
  rowLimit: number;
  startRow?: number;
};
type Reply = { status: number; body: unknown };
let server: Server;
let base = "";
let calls: { path: string; token: string; body: Body }[] = [];
/** Answers before the normal ones; return undefined to fall through. */
let override: (path: string, body: Body, token: string) => Reply | undefined = () => undefined;
let rowsPerDay = 2;

function analytics(b: Body): Reply {
  const [dim, second] = b.dimensions;
  if (dim === "date") {
    const rows = [];
    for (let d = b.startDate; d <= b.endDate; d = addDays(d, 1)) {
      // Google lists the days of the property from its first day.
      if (d < "2026-09-01" || d > today) continue;
      const t = total(b.type, d);
      rows.push(row([d], t.clicks, t.impressions, t.position));
    }
    const incomplete = addDays(today, -1);
    const meta = b.endDate >= incomplete ? { metadata: { firstIncompleteDate: incomplete } } : {};
    return { status: 200, body: { rows, responseAggregationType: "byProperty", ...meta } };
  }
  const t = total(b.type, b.startDate);
  if (t.impressions === 0) return { status: 200, body: { responseAggregationType: "byProperty" } };
  if (b.type === "webMultimodal" && dim === "query")
    return { status: 400, body: fixture("error-not-groupable") };
  if (dim === "hour")
    return {
      status: 200,
      body: {
        rows: [
          row([`${b.startDate}T03:00:00-08:00`], 4, 20),
          row([`${b.startDate}T04:00:00-08:00`], 6, 30),
        ],
      },
    };
  if (dim === "query" && second === "page")
    return {
      status: 200,
      body: { rows: [row(["running shoes", "https://www.example.com/Blog/"], 6, 30)] },
    };
  if (dim === "query") {
    // rowsPerDay rows a day, paged as Google pages them.
    const all = Array.from({ length: rowsPerDay }, (_, i) =>
      i === 0
        ? row(["running shoes"], 6, 30)
        : i === 1
          ? row(["trail running shoes"], 2, 10)
          : row([`q${i}`], 0, 0),
    );
    const start = b.startRow ?? 0;
    return { status: 200, body: { rows: all.slice(start, start + b.rowLimit) } };
  }
  if (dim === "page")
    return {
      status: 200,
      body: {
        rows: [row(["https://example.com/blog"], 7, 40), row(["https://www.example.com/"], 3, 25)],
        responseAggregationType: "byPage",
      },
    };
  if (dim === "country")
    return { status: 200, body: { rows: [row(["usa"], 6, 30), row(["ind"], 4, 20)] } };
  if (dim === "device")
    return { status: 200, body: { rows: [row(["MOBILE"], 7, 35), row(["DESKTOP"], 3, 15)] } };
  if (dim === "searchAppearance") return { status: 200, body: {} };
  if (dim === "brandedClassification")
    return { status: 200, body: { rows: [row(["NON_BRANDED"], 8, 40)] } };
  return { status: 400, body: { error: { code: 400, message: `unknown dimension ${dim}` } } };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
      const send = (reply: Reply) => {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      };
      if (path === "/token") {
        // The token names the key that asked for it, so tests can tell the keys apart.
        const assertion = new URLSearchParams(text).get("assertion") ?? "";
        const claims = JSON.parse(
          Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString(),
        ) as { iss: string };
        return send({
          status: 200,
          body: { access_token: `token-for-${claims.iss}`, expires_in: 3599 },
        });
      }
      const body = (text ? JSON.parse(text) : {}) as Body;
      const token = (req.headers.authorization ?? "").replace("Bearer token-for-", "");
      calls.push({ path, token, body });
      const special = override(path, body, token);
      if (special) return send(special);
      if (path.endsWith("/searchAnalytics/query")) return send(analytics(body));
      if (path.endsWith("/sitemaps")) return send({ status: 200, body: fixture("sitemaps") });
      if (path === "/v1/urlInspection/index:inspect")
        return send({ status: 200, body: fixture("inspect") });
      send({ status: 404, body: {} });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe.skipIf(!url)("Search Console sync", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let connectorId: string;
  let projectId: string;
  let clock: number;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });

  afterAll(async () => {
    await conn?.close();
  });

  // 2026-11-24, 12:00 in California.
  const START = Date.parse("2026-11-24T20:00:00Z");

  beforeEach(async () => {
    calls = [];
    override = () => undefined;
    rowsPerDay = 2;
    clock = START;
    today = "2026-11-24";
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Example" }).returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(
      db,
      projectId,
      {
        type: "gsc",
        name: "Example Search Console",
        sourceKey: SITE,
        config: { siteUrl: SITE, inspectLimit: 2 },
        hostnames: ["example.com", "www.example.com"],
      },
      encryptSecret(JSON.stringify(KEY), secretKey),
    );
    connectorId = connector.id;
  });

  const options = (over: { deadlineMs?: number; force?: boolean } = {}) => ({
    trigger: "manual",
    secretKey,
    force: over.force,
    deadline: new Date(clock + (over.deadlineMs ?? 3_600_000)),
    now: () => new Date(clock),
    createGscClient: (key: ServiceAccountKey) =>
      new GscClient({ key, baseUrl: base, tokenUrl: `${base}/token`, spacingMs: 0 }),
  });
  const run = (over?: Parameters<typeof options>[0]) => syncGsc(conn, connectorId, options(over));
  const count = (table: Parameters<Database["$count"]>[0]) => db.$count(table);
  const asked = (dimensions: string, type = "web") =>
    calls.filter((c) => c.body.dimensions?.join(",") === dimensions && c.body.type === type);

  it("reads Google's calendar in Pacific Time", () => {
    expect(pacificDay(new Date("2026-11-25T07:59:00Z"))).toBe("2026-11-24");
    expect(pacificDay(new Date("2026-11-25T08:00:00Z"))).toBe("2026-11-25");
  });

  it("copies recent days, the first 16 months, hours, sitemaps and the top pages", async () => {
    const results = await runDueConnectors(conn, options());
    expect(results).toHaveLength(1);
    const outcome = results[0]?.outcome;
    expect(outcome?.status).toBe("success");
    if (outcome?.status !== "success") return;
    expect(outcome.stats.gsc).toMatchObject({
      daily: true,
      historyFinished: true,
      weeklyFinished: true,
      inspected: 2,
    });

    // Every day of web from 2026-10-01 (one day without impressions), and image's one day.
    const daily = await db
      .select()
      .from(schema.gscDaily)
      .where(eq(schema.gscDaily.searchType, "web"));
    const withData = daily.filter((d) => d.impressions > 0);
    expect(withData).toHaveLength(54);
    expect(daily.find((d) => d.date === "2026-10-10")).toMatchObject({
      impressions: 0,
      position: null,
    });
    expect(daily.find((d) => d.date === "2026-09-01")).toMatchObject({ impressions: 0 });
    const image = await db
      .select()
      .from(schema.gscDaily)
      .where(eq(schema.gscDaily.searchType, "image"));
    expect(image.filter((d) => d.impressions > 0)).toEqual([
      expect.objectContaining({ date: "2026-11-01", clicks: 1, impressions: 3 }),
    ]);
    // Search types without impressions are never read in full.
    expect(await db.$count(schema.gscDaily, eq(schema.gscDaily.searchType, "video"))).toBe(0);
    // Days without impressions need no breakdown calls; one call per breakdown for the others.
    expect(asked("query")).toHaveLength(54);
    expect(asked("query", "image")).toHaveLength(1);
    expect(
      calls.filter((c) => c.body.type === "webMultimodal" && c.body.dimensions?.[0] !== "date"),
    ).toHaveLength(0);

    // The newest two days are still fresh; the hidden part of the queries is kept.
    const states = await db
      .select()
      .from(schema.gscDayState)
      .where(eq(schema.gscDayState.searchType, "web"))
      .orderBy(schema.gscDayState.date);
    expect(states.filter((s) => s.state === "fresh").map((s) => s.date)).toEqual([
      "2026-11-23",
      "2026-11-24",
    ]);
    expect(states.find((s) => s.date === "2026-11-20")).toMatchObject({
      state: "final",
      hiddenClicks: 2,
      hiddenImpressions: 10,
      rowCap: [],
    });

    // Pages get Pragnatics page keys with the connector's page rules.
    const pages = await db
      .select()
      .from(schema.gscPages)
      .where(eq(schema.gscPages.date, "2026-11-20"))
      .orderBy(schema.gscPages.page);
    expect(pages.map((p) => [p.page, p.pageKey])).toEqual([
      ["https://example.com/blog", "/blog"],
      ["https://www.example.com/", "/"],
    ]);
    const [pair] = await db
      .select()
      .from(schema.gscQueryPages)
      .where(eq(schema.gscQueryPages.date, "2026-11-20"));
    expect(pair).toMatchObject({ query: "running shoes", pageKey: "/blog" });
    expect(await count(schema.gscCountries)).toBe(55 * 2);
    expect(await count(schema.gscBranded)).toBe(55);

    // Hours for the last 10 days with impressions, one call per day.
    expect(asked("hour")).toHaveLength(10);
    expect(asked("hour")[0]?.body.dataState).toBe("hourly_all");
    const [hour] = await db
      .select()
      .from(schema.gscHourly)
      .where(eq(schema.gscHourly.date, "2026-11-20"))
      .orderBy(schema.gscHourly.hour);
    expect(hour?.hour.toISOString()).toBe("2026-11-20T11:00:00.000Z");

    expect(await count(schema.gscSitemaps)).toBe(3);
    const inspected = await db.select().from(schema.gscUrlInspection);
    expect(inspected.map((r) => r.page).sort()).toEqual([
      "https://example.com/blog",
      "https://www.example.com/",
    ]);
    expect(inspected[0]).toMatchObject({ verdict: "PASS", crawledAs: "MOBILE" });

    // Nothing is due for a day; then only the daily job.
    expect(await gscDue(db, connectorId, new Date(clock + 60_000))).toEqual({
      daily: false,
      history: false,
      weekly: false,
      retryAt: null,
    });
    calls = [];
    const again = await runDueConnectors(conn, { ...options(), force: false });
    expect(again[0]?.outcome.status).toBe("not-due");
    expect(calls).toHaveLength(0);
  });

  it("reads fresh days again until final, and leaves final days alone", async () => {
    expect((await run()).status).toBe("success");
    clock += DAY;
    today = "2026-11-25";
    calls = [];
    const next = await run();
    expect(next.status).toBe("success");
    // New day 25 and the fresh days 23 and 24; 23 is final now.
    expect(asked("query").map((c) => c.body.startDate)).toEqual([
      "2026-11-25",
      "2026-11-24",
      "2026-11-23",
    ]);
    const states = await db
      .select({ date: schema.gscDayState.date, state: schema.gscDayState.state })
      .from(schema.gscDayState)
      .where(and(eq(schema.gscDayState.searchType, "web"), sql`date >= '2026-11-22'`))
      .orderBy(schema.gscDayState.date);
    expect(states).toEqual([
      { date: "2026-11-22", state: "final" },
      { date: "2026-11-23", state: "final" },
      { date: "2026-11-24", state: "fresh" },
      { date: "2026-11-25", state: "fresh" },
    ]);
    // Snapshots: nothing changed, so no new rows.
    expect(await count(schema.gscSitemaps)).toBe(3);
  });

  it("reads the hours of a day again after it became final", async () => {
    expect((await run()).status).toBe("success");
    clock += DAY;
    today = "2026-11-25";
    calls = [];
    expect((await run()).status).toBe("success");
    // Day 23 turned final in this run; its hours are read again too.
    expect(asked("hour").map((c) => c.body.startDate)).toContain("2026-11-23");
  });

  it("empties a fresh day that Google no longer gives", async () => {
    expect((await run()).status).toBe("success");
    const on24 = sql`date = '2026-11-24' and search_type = 'web'`;
    expect(await db.$count(schema.gscQueries, on24)).toBeGreaterThan(0);
    override = (path, body) => {
      if (!path.endsWith("/searchAnalytics/query") || body.dimensions[0] !== "date") return;
      const reply = analytics(body);
      const b = reply.body as { rows: { keys: string[] }[] };
      return { ...reply, body: { ...b, rows: b.rows.filter((r) => r.keys[0] !== "2026-11-24") } };
    };
    clock += 60 * 60_000;
    expect((await run({ force: true })).status).toBe("success");
    const [day] = await db
      .select()
      .from(schema.gscDaily)
      .where(and(eq(schema.gscDaily.searchType, "web"), eq(schema.gscDaily.date, "2026-11-24")));
    expect(day).toMatchObject({ clicks: 0, impressions: 0 });
    expect(await db.$count(schema.gscQueries, on24)).toBe(0);
    expect(await db.$count(schema.gscHourly, on24)).toBe(0);
  });

  it("records the days Google's row limit was reached", async () => {
    rowsPerDay = 50_000;
    await db
      .update(schema.connectors)
      .set({ config: { siteUrl: SITE, inspectLimit: 0, queryPageLimit: 0 } })
      .where(eq(schema.connectors.id, connectorId));
    // Only the daily job, for a short window.
    today = "2026-10-02";
    clock = Date.parse("2026-10-02T20:00:00Z");
    await db.insert(schema.syncState).values([
      { connectorId, stream: "gsc_history", cursor: new Date(clock) },
      { connectorId, stream: "gsc_weekly", cursor: new Date(clock) },
    ]);
    expect((await run()).status).toBe("success");
    const [state] = await db
      .select()
      .from(schema.gscDayState)
      .where(
        and(eq(schema.gscDayState.searchType, "web"), eq(schema.gscDayState.date, "2026-10-01")),
      );
    expect(state?.rowCap).toEqual(["query"]);
    expect(asked("query").filter((c) => c.body.startDate === "2026-10-01")).toHaveLength(2);
    // query_page is off.
    expect(await count(schema.gscQueryPages)).toBe(0);
    // 50,000 rows a day are written: slow on a busy machine.
  }, 30_000);

  it("saves each answer of a day as it arrives, and a day stopped half way asks only what is missing", async () => {
    // Only the daily job, for a short window: 1 and 2 October.
    today = "2026-10-02";
    clock = Date.parse("2026-10-02T20:00:00Z");
    await db.insert(schema.syncState).values([
      { connectorId, stream: "gsc_history", cursor: new Date(clock) },
      { connectorId, stream: "gsc_weekly", cursor: new Date(clock) },
    ]);
    let refuse = true;
    override = (_path, body) => {
      // Google refuses the countries of 1 October (quota) in the first run.
      if (refuse && body.dimensions?.[0] === "country" && body.startDate === "2026-10-01")
        return {
          status: 429,
          body: { error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } },
        };
      return undefined;
    };
    const first = await run();
    expect(first.status).toBe("partial");
    // 1 October is not written; the answers that came are saved.
    const day = (date: string) =>
      db.$count(
        schema.gscDayState,
        and(eq(schema.gscDayState.date, date), eq(schema.gscDayState.searchType, "web")),
      );
    expect(await day("2026-10-01")).toBe(0);
    const saved = await db
      .select({ key: schema.syncWindowWork.key })
      .from(schema.syncWindowWork)
      .where(eq(schema.syncWindowWork.scope, "gsc-day"));
    expect(saved.map((r) => r.key).sort()).toEqual([
      "web|2026-10-01|appearance|0",
      "web|2026-10-01|branded|0",
      "web|2026-10-01|device|0",
      "web|2026-10-01|page|0",
      "web|2026-10-01|query_page|0",
      "web|2026-10-01|query|0",
    ]);

    calls = [];
    refuse = false;
    clock += 16 * 60_000;
    const second = await run();
    expect(second.status).toBe("success");
    // Of 1 October's breakdowns only the countries were asked again.
    const oct1 = calls.filter(
      (c) =>
        c.body.startDate === "2026-10-01" &&
        c.body.dimensions?.[0] !== "date" &&
        c.body.dimensions?.[0] !== "hour",
    );
    expect(oct1.map((c) => c.body.dimensions.join(","))).toEqual(["country"]);
    if (second.status === "success") expect(second.stats.gsc?.pagesReused).toBe(6);
    expect(await day("2026-10-01")).toBe(1);
    // The day is written whole, and its saved answers are gone.
    const [queries] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from gsc_queries where date = '2026-10-01' and search_type = 'web'`);
    expect(queries?.n).toBe(2);
    expect(await db.$count(schema.syncWindowWork, eq(schema.syncWindowWork.scope, "gsc-day"))).toBe(
      0,
    );
  });

  it("asks a day's saved answers again when they are older than 12 hours", async () => {
    today = "2026-10-02";
    clock = Date.parse("2026-10-02T20:00:00Z");
    await db.insert(schema.syncState).values([
      { connectorId, stream: "gsc_history", cursor: new Date(clock) },
      { connectorId, stream: "gsc_weekly", cursor: new Date(clock) },
    ]);
    // An answer saved 13 hours ago, with a query Google no longer gives.
    await db.insert(schema.syncWindowWork).values({
      connectorId,
      scope: "gsc-day",
      key: "web|2026-10-01|query|0",
      value: {
        encoded: JSON.stringify({
          rowLimit: 25_000,
          rows: [row(["old query"], 1, 1)],
          rejected: [],
        }),
        at: new Date(clock - 13 * 3_600_000).toISOString(),
      },
    });
    expect((await run()).status).toBe("success");
    const rows = await db.execute<{ query: string }>(sql`
      select query from gsc_queries where date = '2026-10-01' and search_type = 'web' order by 1`);
    expect(rows.map((r) => r.query)).toEqual(["running shoes", "trail running shoes"]);
    expect(await db.$count(schema.syncWindowWork, eq(schema.syncWindowWork.scope, "gsc-day"))).toBe(
      0,
    );
  });

  it("pauses 15 minutes on a quota answer and continues the first copy where it stopped", async () => {
    let n = 0;
    override = (_path, body) => {
      // Fail after 20 days of the first copy are done.
      if (body.dimensions?.[0] === "query" && body.startDate < "2026-10-26" && ++n > 20)
        return {
          status: 429,
          body: {
            error: {
              code: 429,
              message: "Search Analytics load quota exceeded",
              status: "RESOURCE_EXHAUSTED",
            },
          },
        };
      return undefined;
    };
    const first = await run();
    expect(first.status).toBe("partial");
    if (first.status !== "partial") return;
    expect(first.stats.propertiesRetryAt).toBe(new Date(START + 15 * 60_000).toISOString());
    const due = await gscDue(db, connectorId, new Date(clock + 60_000));
    expect(due.retryAt?.toISOString()).toBe(first.stats.propertiesRetryAt);
    const done = await db.$count(schema.gscDayState, eq(schema.gscDayState.searchType, "web"));

    override = () => undefined;
    clock += 16 * 60_000;
    calls = [];
    const second = await run();
    expect(second.status).toBe("success");
    // Only the days not read yet: no day is read twice.
    const firstCopyDays = asked("query").map((c) => c.body.startDate);
    expect(new Set(firstCopyDays).size).toBe(firstCopyDays.length);
    expect(firstCopyDays.length).toBeLessThan(25);
    expect(
      await db.$count(schema.gscDayState, eq(schema.gscDayState.searchType, "web")),
    ).toBeGreaterThan(done);
    expect(
      await db.$count(schema.syncWindowWork, ne(schema.syncWindowWork.scope, SEARCH_READ_SCOPE)),
    ).toBe(0);
  });

  it("stops at the time limit and goes on in the next run", async () => {
    // Each call moves the clock a second; the run has 2 minutes.
    override = () => {
      clock += 1000;
      return undefined;
    };
    const saved = async () =>
      (
        await db
          .select({ key: schema.syncWindowWork.key, value: schema.syncWindowWork.value })
          .from(schema.syncWindowWork)
          .where(eq(schema.syncWindowWork.scope, SEARCH_READ_SCOPE))
          .orderBy(schema.syncWindowWork.key)
      ).map((r) => [r.key, r.value.encoded, r.value.at]);
    const first = await run({ deadlineMs: 120_000 });
    expect(first.status).toBe("partial");
    if (first.status !== "partial") return;
    expect(first.stats.more).toBe(true);
    // The daily job ran out of time after storing its newest days: it saves
    // no read day (and no cursor) for combined answers.
    expect(first.stats.gsc?.daily).toBe(false);
    expect(await db.$count(schema.gscDayState)).toBeGreaterThan(0);
    expect(await saved()).toEqual([]);
    for (let i = 0; i < 20; i++) {
      const next = await run({ deadlineMs: 120_000 });
      if (next.status === "success") break;
      expect(next.status).toBe("partial");
    }
    expect(await gscDue(db, connectorId, new Date(clock))).toMatchObject({
      daily: false,
      history: false,
      weekly: false,
    });
    expect(
      (await db.select().from(schema.gscDaily).where(eq(schema.gscDaily.searchType, "web"))).filter(
        (d) => d.impressions > 0,
      ),
    ).toHaveLength(54);
    // The full daily run saved each search type's newest day, with its cursor.
    const [cursor] = await db
      .select({ cursor: schema.syncState.cursor })
      .from(schema.syncState)
      .where(
        and(
          eq(schema.syncState.connectorId, connectorId),
          eq(schema.syncState.stream, "gsc_daily"),
        ),
      );
    const newest = await db.execute<{ type: string; day: string }>(sql`
      select search_type as type, max(date)::text as day from gsc_day_state group by 1 order by 1`);
    expect(await saved()).toEqual(
      newest.map((r) => [`gsc:${r.type}`, r.day, cursor?.cursor?.toISOString()]),
    );
    expect(newest.find((r) => r.type === "web")?.day).toBe("2026-11-24");
  });

  it("goes on after a run that was stopped (process killed)", async () => {
    await db.insert(schema.syncRuns).values({ connectorId, trigger: "schedule" });
    const outcome = await run();
    expect(outcome.status).toBe("success");
    if (outcome.status !== "success") return;
    expect(outcome.stats.gsc).toMatchObject({ historyFinished: true, weeklyFinished: true });
  });

  it("tries the next project's key when Google refuses one", async () => {
    const [other] = await db.insert(schema.projects).values({ name: "Second" }).returning();
    await db
      .insert(schema.projectConnectors)
      .values({ projectId: other?.id as string, connectorId });
    await saveCredential(
      db,
      connectorId,
      other?.id as string,
      encryptSecret(JSON.stringify(OTHER_KEY), secretKey),
    );
    // The first key (newest) loses access to the property.
    override = (_, __, token) =>
      token === OTHER_KEY.client_email
        ? { status: 403, body: fixture("error-no-permission") }
        : undefined;
    const outcome = await run();
    expect(outcome.status).toBe("success");
    const keys = await db
      .select({
        project: schema.connectorCredentials.projectId,
        error: schema.connectorCredentials.lastError,
      })
      .from(schema.connectorCredentials);
    // Pragnatics' own words, never Google's answer text.
    expect(keys.find((k) => k.project === other?.id)?.error).toMatch(
      /HTTP 403, the key doesn't have access to this\./,
    );
    expect(keys.find((k) => k.project === other?.id)?.error).not.toMatch(/sufficient permission/);
    expect(keys.find((k) => k.project === projectId)?.error).toBeNull();
  });

  it("fails for good when no key can read the property", async () => {
    override = () => ({ status: 403, body: fixture("error-no-permission") });
    const outcome = await run();
    expect(outcome.status).toBe("failed");
    if (outcome.status !== "failed") return;
    expect(outcome.permanent).toBe(true);
    expect(outcome.error).toMatch(/No key works.*HTTP 403, the key doesn't have access to this/);
    expect(outcome.error).not.toMatch(/sufficient permission/);
  });
});
