import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BigQueryClient, Ga4Client, type ServiceAccountKey } from "@pragnatics/connectors";
import { encryptSecret } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DAY_ROWS,
  DAY_SCHEMA,
  type ExportRowValues,
  encodeRows,
  exportRow,
} from "../../connectors/src/ga4/fixtures/bigquery-day.ts";
import { ga4Due, syncGa4 } from "./ga4.ts";
import { ga4ZonesOn, INTRADAY_BIG_BYTES } from "./ga4-bigquery.ts";
import { changeSettings, connectorNotes } from "./settings.ts";

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const PROPERTY = "412345678";
const PROJECT = "123456789012";
const KEY = {
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
};

// ---------------------------------------------------------------------------
// A local GA4 Admin API and BigQuery with two day tables: 2026-11-26 (the
// fixture day) and 2026-11-27 (the same visits a day later, other visitors).
// Query answers are paged at `pageRows` rows.
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
function shifted(rows: ExportRowValues[], days: number, tag: string): ExportRowValues[] {
  const move = (v: string | null) =>
    v === null ? null : String(BigInt(v) + BigInt(days * DAY_MS) * 1000n);
  return rows.map((r) => ({
    ...r,
    event_timestamp: move(r.event_timestamp) as string,
    user_first_touch_timestamp: move(r.user_first_touch_timestamp),
    user_pseudo_id: r.user_pseudo_id ? `${r.user_pseudo_id}${tag}` : null,
  }));
}
let tables: Record<string, ExportRowValues[]> = {};
/** Intraday tables (streaming export), by day. */
let intradayTables: Record<string, ExportRowValues[]> = {};
/** Intraday tables still listed but deleted by the time they are queried. */
let intradayGone = new Set<string>();
/** The link's streamingExportEnabled. */
let streamingLink = false;
/** The BigQuery link: on, removed, or with its daily export turned off. */
let linkState: "on" | "gone" | "daily_off" = "on";
/** What each query job says it processed (billed), in bytes. */
let jobBytes = 1048576;
/** Rows of each intraday job as the query saw them (its pages answer from them). */
let jobRows = new Map<string, ExportRowValues[]>();
let pageRows = 3;
let queryStatus: { status: number; body: unknown } | null = null;
/** A query of one day table answers this (a day too big for the limit). */
let dayStatus: Record<string, { status: number; body: unknown }> = {};
let queries: string[] = [];
/** The limit on bytes billed each query was sent with. */
let limits: string[] = [];
/** GA4's Data API reports: no rows, with this property time zone and currency. */
let reportMeta = { timeZone: "America/New_York", currencyCode: "USD" };
let reports: { dimensions: string[]; from: string; to: string }[] = [];
let keyEventList = [{ eventName: "ad_click", countingMethod: "ONCE_PER_EVENT" }];
let pageReads = 0;
/** Tables written before Google added the batch fields refuse a query that reads them. */
let noBatchFields = false;
/** Called on every query page served (tests move the clock). */
let onPage = () => {};
/** The query call never answers (until the caller stops it). */
let hangQueries = false;
/** Results of jobs up to this query number are gone (BigQuery keeps them 24 hours): their pages answer 404. */
let jobsGoneUpTo = 0;
/** Query jobs started in this test: each job's number (tests empty `queries`, job IDs never repeat). */
let jobCount = 0;

let server: Server;
let base = "";

function answer(jobId: string, rows: ExportRowValues[], from: number) {
  const part = rows.slice(from, from + pageRows);
  onPage();
  return {
    jobComplete: true,
    jobReference: { projectId: PROJECT, jobId, location: "US" },
    schema: { fields: DAY_SCHEMA },
    rows: encodeRows(DAY_SCHEMA, part),
    totalRows: String(rows.length),
    totalBytesProcessed: String(jobBytes),
    ...(from + pageRows < rows.length ? { pageToken: String(from + pageRows) } : {}),
  };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://x");
      const path = u.pathname;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (path === "/token") return send(200, { access_token: "t", expires_in: 3599 });
      if (path === `/v1alpha/properties/${PROPERTY}/bigQueryLinks`)
        return send(200, {
          bigqueryLinks:
            linkState === "gone"
              ? []
              : [
                  {
                    project: `projects/${PROJECT}`,
                    dailyExportEnabled: linkState === "on",
                    streamingExportEnabled: streamingLink,
                    datasetLocation: "US",
                  },
                ],
        });
      if (path === `/v1beta/properties/${PROPERTY}/keyEvents`)
        return send(200, { keyEvents: keyEventList });
      if (path === `/v1beta/properties/${PROPERTY}:runReport`) {
        const body = JSON.parse(text) as {
          dimensions?: { name: string }[];
          dateRanges: { startDate: string; endDate: string }[];
        };
        reports.push({
          dimensions: (body.dimensions ?? []).map((d) => d.name),
          from: body.dateRanges[0]?.startDate as string,
          to: body.dateRanges[0]?.endDate as string,
        });
        return send(200, { rows: [], rowCount: 0, metadata: reportMeta });
      }
      const dataset = `/bigquery/v2/projects/${PROJECT}/datasets/analytics_${PROPERTY}`;
      if (path === dataset) return send(200, { location: "US" });
      if (path === `${dataset}/tables`)
        return send(200, {
          tables: [
            ...Object.keys(tables).map((d) => `events_${d.replaceAll("-", "")}`),
            ...[...Object.keys(intradayTables), ...intradayGone].map(
              (d) => `events_intraday_${d.replaceAll("-", "")}`,
            ),
          ].map((tableId) => ({ tableReference: { tableId } })),
        });
      if (path === `/bigquery/v2/projects/${PROJECT}/queries` && req.method === "POST") {
        if (hangQueries) {
          queries.push(JSON.parse(text).query);
          return;
        }
        if (queryStatus) return send(queryStatus.status, queryStatus.body);
        const sent = JSON.parse(text) as { query: string; maximumBytesBilled: string };
        const query = sent.query;
        queries.push(query);
        limits.push(sent.maximumBytesBilled);
        // A day's status applies to its daily and its intraday table.
        const asked = /events_(?:intraday_)?(\d{4})(\d{2})(\d{2})/
          .exec(query)
          ?.slice(1)
          .join("-") as string;
        const refused = dayStatus[asked];
        if (refused) return send(refused.status, refused.body);
        if (
          noBatchFields &&
          /\bbatch_page_id,/.test(query) &&
          !/null as batch_page_id/.test(query)
        ) {
          const message = "Unrecognized name: batch_page_id at [22:3]";
          return send(400, {
            error: {
              code: 400,
              message,
              errors: [{ reason: "invalidQuery", message }],
              status: "INVALID_ARGUMENT",
            },
          });
        }
        const intraday = /events_intraday_(\d{4})(\d{2})(\d{2})/.exec(query)?.slice(1).join("-");
        if (intraday) {
          const rows = intradayTables[intraday];
          if (!rows)
            return send(404, {
              error: {
                code: 404,
                message: `Not found: Table events_intraday`,
                status: "NOT_FOUND",
              },
            });
          const jobId = `job-${intraday}-${++jobCount}`;
          jobRows.set(jobId, [...rows]);
          return send(200, answer(jobId, rows, 0));
        }
        const day = /events_(\d{4})(\d{2})(\d{2})/.exec(query)?.slice(1).join("-") as string;
        return send(200, answer(`job-${day}-${++jobCount}`, tables[day] ?? [], 0));
      }
      const job = new RegExp(
        `^/bigquery/v2/projects/${PROJECT}/queries/job-(\\d{4}-\\d{2}-\\d{2})-\\d+$`,
      ).exec(path);
      if (job && Number(path.split("-").at(-1)) <= jobsGoneUpTo)
        return send(404, { error: { code: 404, message: `Not found: Job ${path}` } });
      if (job) {
        pageReads++;
        const jobId = path.split("/").at(-1) as string;
        return send(
          200,
          answer(
            jobId,
            jobRows.get(jobId) ?? tables[job[1] as string] ?? [],
            Number(u.searchParams.get("pageToken") ?? 0),
          ),
        );
      }
      send(404, { error: { code: 404, message: `Not found: ${path}` } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(
  () =>
    new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }),
);

describe.skipIf(!url)("GA4 BigQuery copy", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let connectorId = "";
  let clock = 0;
  const START = Date.parse("2026-11-28T15:00:00Z");

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  beforeEach(async () => {
    clock = START;
    pageRows = 3;
    queryStatus = null;
    dayStatus = {};
    queries = [];
    limits = [];
    reportMeta = { timeZone: "America/New_York", currencyCode: "USD" };
    reports = [];
    keyEventList = [{ eventName: "ad_click", countingMethod: "ONCE_PER_EVENT" }];
    pageReads = 0;
    noBatchFields = false;
    hangQueries = false;
    jobsGoneUpTo = 0;
    jobCount = 0;
    onPage = () => {};
    intradayTables = {};
    intradayGone = new Set();
    streamingLink = false;
    linkState = "on";
    jobBytes = 1048576;
    jobRows = new Map();
    tables = {
      "2026-11-26": DAY_ROWS,
      "2026-11-27": shifted(DAY_ROWS, 1, "b"),
    };
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    const connector = await addTestConnector(
      db,
      project?.id as string,
      {
        type: "ga4",
        name: "GA4",
        sourceKey: PROPERTY,
        config: { propertyId: PROPERTY, timeZone: "America/New_York", splitLimit: 0 },
        hostnames: ["example.com"],
      },
      encryptSecret(JSON.stringify(KEY), secretKey),
    );
    connectorId = connector.id;
    // The Data API copy is done and its daily job is not due in these tests: only BigQuery is.
    for (const stream of ["ga4_daily", "ga4_history", "ga4_periods"] as const)
      await db
        .insert(schema.syncState)
        .values({ connectorId, stream, cursor: new Date(clock + 30 * 86_400_000) });
    // The Data API's totals, 20 to 27 November (as before the export existed).
    for (let d = 20; d <= 27; d++) {
      const date = `2026-11-${d}`;
      await db
        .insert(schema.totalsDays)
        .values({ connectorId, date, visitors: 5, visits: 6, pageviews: 9, events: 2 });
      await db
        .insert(schema.totalsBreakdowns)
        .values({ connectorId, date, kind: "page", path: "/a", pageKey: "/a", pageviews: 9 });
      await db
        .insert(schema.totalsDayState)
        .values({ connectorId, period: "day", start: date, kind: "site", final: true });
    }
    // GA4's own users of the week of 23 November and of November.
    await db.insert(schema.totalsPeriodVisitors).values([
      { connectorId, kind: "site", period: "week", start: "2026-11-23", visitors: 30 },
      { connectorId, kind: "site", period: "month", start: "2026-11-01", visitors: 90 },
      { connectorId, kind: "page", period: "week", start: "2026-11-23", value: "/a", visitors: 7 },
    ]);
    await db.insert(schema.totalsDayState).values({
      connectorId,
      period: "week",
      start: "2026-11-23",
      kind: "page",
      through: "2026-11-29",
      complete: true,
    });
  });

  const options = (deadlineMs = 3_600_000) => ({
    hours: false,
    trigger: "manual",
    secretKey,
    deadline: new Date(clock + deadlineMs),
    now: () => new Date(clock),
    createGa4Client: (key: ServiceAccountKey) =>
      new Ga4Client({
        key,
        dataUrl: base,
        adminUrl: base,
        tokenUrl: `${base}/token`,
        spacingMs: 0,
        retryMs: 0,
      }),
    createBigQueryClient: (key: ServiceAccountKey) =>
      new BigQueryClient({ key, apiUrl: base, tokenUrl: `${base}/token`, retryMs: 0 }),
  });

  const counts = async () => {
    const [row] = await db.execute<Record<string, number>>(sql`
      select (select count(*)::int from pageviews) as pageviews,
        (select count(*)::int from events where not engagement_only) as events,
        (select count(*)::int from events where engagement_only) as engagement,
        (select count(*)::int from visits) as visits,
        (select count(*)::int from visitors) as visitors,
        (select count(*)::int from event_properties) as properties`);
    return row;
  };
  const totalsDates = async () =>
    (
      await db.execute<{ date: string }>(
        sql`select date::text from totals_days where connector_id = ${connectorId} order by 1`,
      )
    ).map((r) => r.date);
  const state = async () => {
    const [c] = await db
      .select({ config: schema.connectors.config })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    return c?.config.bigQuery as Record<string, unknown>;
  };

  it("copies each day table into the raw layer and makes those days raw", async () => {
    expect((await ga4Due(db, connectorId, new Date(clock))).bigQuery).toBe(true);
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    if (out.status !== "success") return;
    expect(out.stats.ga4?.bigQuery).toMatchObject({
      status: "ready",
      days: 2,
      pageviews: 8,
      events: 4,
      jobs: 2,
    });
    // Pages of 3 rows cut visits: each visit is still written whole.
    expect(pageReads).toBeGreaterThan(0);
    // first_visit, session_start and user_engagement: engagement-only, 3 a visit of 111.1.
    expect(await counts()).toEqual({
      pageviews: 8,
      events: 4,
      engagement: 6,
      visits: 4,
      visitors: 4,
      properties: 6,
    });

    // The visit summary: Pragnatics' rules on GA4's rows.
    const [visit] = await db.execute<Record<string, unknown>>(sql`
      select v.pageview_count, v.event_count, v.duration_seconds, v.engaged, v.channel,
        v.entry_page_key, v.exit_page_key, v.utm_source, v.utm_medium, v.utm_campaign,
        v.click_id_type, v.referrer_domain
      from visits v where v.source_visit_id = '111.1:1001'`);
    expect(visit).toEqual({
      pageview_count: 2,
      event_count: 2,
      // First to last activity (the final user_engagement), nothing added.
      duration_seconds: 40,
      engaged: true,
      // A gclid is a paid click: Pragnatics' channel rules put it before the email medium.
      channel: "Paid",
      entry_page_key: "/shop/trail-shoe-sizes",
      exit_page_key: "/blog",
      utm_source: "newsletter",
      utm_medium: "email",
      utm_campaign: "nov",
      click_id_type: "gclid",
      referrer_domain: "google.com",
    });
    const [twin] = await db.execute<Record<string, unknown>>(sql`
      select v.pageview_count, v.engaged, v.channel, vr.country, vr.device, vr.browser,
        to_char(vr.first_seen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') as first_seen
      from visits v join visitors vr on vr.id = v.visitor_id where v.source_visit_id = '222.2:2002'`);
    expect(twin).toEqual({
      pageview_count: 2,
      engaged: true,
      channel: "Direct",
      country: "TR",
      device: "mobile",
      browser: "Safari",
      first_seen: "2026-11-26T15:01:40",
    });
    const [click] = await db.execute<Record<string, unknown>>(sql`
      select e.is_key_event, e.revenue::float8 as revenue, e.page_key, e.properties_fetched_at is not null as done
      from events e where e.name = 'ad_click' order by e.occurred_at limit 1`);
    // ad_click's value is not revenue (GA4's totalRevenue counts purchases, ad impressions, refunds).
    expect(click).toEqual({ is_key_event: true, revenue: null, page_key: "/blog", done: true });

    // Copied days are raw: the Data API's totals for them are gone.
    const [totals] = await db.execute<{ last: string; pages: number; states: number }>(sql`
      select (select max(date)::text from totals_days) as last,
        (select count(*)::int from totals_breakdowns where date >= '2026-11-26') as pages,
        (select count(*)::int from totals_day_state where start >= '2026-11-26') as states`);
    expect(totals).toEqual({ last: "2026-11-25", pages: 0, states: 0 });
    // GA4's own users of the week and month with copied days stay: visitors
    // cannot be added up, so only GA4's number makes them exact.
    const periods = await db.execute<{ kind: string; period: string; visitors: number }>(sql`
      select kind, period, visitors from totals_period_visitors order by 1, 2`);
    expect(periods).toEqual([
      { kind: "page", period: "week", visitors: 7 },
      { kind: "site", period: "month", visitors: 90 },
      { kind: "site", period: "week", visitors: 30 },
    ]);
    const [week] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from totals_day_state where period = 'week' and complete`);
    expect(week?.n).toBe(1);
    expect(await state()).toMatchObject({
      status: "ready",
      project: PROJECT,
      location: "US",
      dataset: `analytics_${PROPERTY}`,
      tables: { first: "2026-11-26", last: "2026-11-27", count: 2 },
      rawDays: [["2026-11-26", "2026-11-27"]],
      keyEvents: [{ name: "ad_click", once: "event" }],
    });
    // Raw rows are complete up to the end of 27 November in New York.
    const [cursor] = await db
      .select({ cursor: schema.syncState.cursor })
      .from(schema.syncState)
      .where(sql`connector_id = ${connectorId} and stream = 'data'`);
    expect(cursor?.cursor?.toISOString()).toBe("2026-11-28T05:00:00.000Z");
    const dirty = await db.execute<{ kind: string; part: string }>(
      sql`select kind, part from analytics_dirty where connector_id = ${connectorId} and kind like 'totals%' order by 1`,
    );
    expect(dirty.map((d) => `${d.kind} ${d.part}`)).toContain("totals_days 2026-11");
    expect(await ga4Due(db, connectorId, new Date(clock))).toMatchObject({ bigQuery: false });
  });

  it("reads the last day tables again once a day, without duplicates, and copies new ones", async () => {
    await syncGa4(conn, connectorId, options());
    // A late row for 27 November and a new day table.
    const late = shifted(DAY_ROWS.slice(7, 8), 1, "b").map((r) => ({
      ...r,
      event_timestamp: String(BigInt(r.event_timestamp) + 5_000_000n),
    }));
    tables["2026-11-27"] = [...(tables["2026-11-27"] ?? []), ...late];
    tables["2026-11-28"] = shifted(DAY_ROWS, 2, "c");
    queries = [];
    clock += 25 * 3_600_000;
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    // The last 3 tables: 26 and 27 again, 28 new.
    expect(queries.map((q) => /events_(\d+)/.exec(q)?.[1])).toEqual([
      "20261126",
      "20261127",
      "20261128",
    ]);
    expect(await counts()).toMatchObject({ pageviews: 13, visits: 6, visitors: 6, events: 6 });
    expect(await state()).toMatchObject({ rawDays: [["2026-11-26", "2026-11-28"]] });

    // Six hours later only the link is checked: nothing new, nothing read again.
    queries = [];
    clock += 6 * 3_600_000;
    await syncGa4(conn, connectorId, options());
    expect(queries).toEqual([]);
  });

  it("stops at the time limit in the middle of a day and goes on from the saved page", async () => {
    pageRows = 2;
    // Each page served takes a minute; the run has two.
    onPage = () => {
      clock += 60_000;
    };
    const first = await syncGa4(conn, connectorId, options(2 * 60_000 - 1));
    expect(first.status).toBe("partial");
    // A day read in part is still a totals day: its totals stay until its last page.
    expect(await totalsDates()).toContain("2026-11-26");
    expect((await state()).rawDays).toBeUndefined();
    expect(await ga4Due(db, connectorId, new Date(clock))).toMatchObject({ bigQuery: true });
    const before = queries.length;
    for (let i = 0; i < 20; i++) {
      const out = await syncGa4(conn, connectorId, options(2 * 60_000 - 1));
      if (out.status === "success") break;
    }
    // Each day was queried once; later pages came from the saved job.
    expect(before).toBe(1);
    expect(queries).toHaveLength(2);
    expect(await counts()).toMatchObject({ pageviews: 8, events: 4, visits: 4, properties: 6 });
    expect(await db.$count(schema.syncWindowWork)).toBe(0);
  });

  it("reads an older table without batch fields again without them", async () => {
    noBatchFields = true;
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    expect(await state()).toMatchObject({ rawDays: [["2026-11-26", "2026-11-27"]] });
    // Each day: once with the batch fields (refused), then once without.
    expect(queries).toHaveLength(4);
    expect(queries.filter((q) => q.includes("null as batch_page_id"))).toHaveLength(2);
  });

  it("keeps a day without a table yet as totals, and counts an empty table as copied", async () => {
    // 27 November's table is not there yet (Google writes it the next day).
    delete tables["2026-11-27"];
    await syncGa4(conn, connectorId, options());
    expect(await totalsDates()).toEqual([
      "2026-11-20",
      "2026-11-21",
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
      "2026-11-25",
      "2026-11-27",
    ]);
    expect(await state()).toMatchObject({ rawDays: [["2026-11-26", "2026-11-26"]] });
    // Its table arrives empty (a day without visits): the day is copied, so raw.
    tables["2026-11-27"] = [];
    clock += 7 * 3_600_000;
    await syncGa4(conn, connectorId, options());
    expect((await totalsDates()).at(-1)).toBe("2026-11-25");
    expect(await state()).toMatchObject({ rawDays: [["2026-11-26", "2026-11-27"]] });
  });

  it("counts a once-per-session key event once for a visit across midnight", async () => {
    keyEventList = [{ eventName: "ad_click", countingMethod: "ONCE_PER_SESSION" }];
    // The same visit (visitor and ga_session_id) clicks again after midnight:
    // the click is in the next day table.
    tables = {
      "2026-11-26": DAY_ROWS,
      "2026-11-27": shifted(DAY_ROWS.slice(5, 6), 1, ""),
    };
    const flags = async () =>
      (
        await db.execute<{ day: string; key: boolean }>(sql`
          select (e.occurred_at at time zone 'UTC')::date::text as day, e.is_key_event as key
          from events e join visits v on v.id = e.visit_id
          where v.source_visit_id = '111.1:1001' and e.name = 'ad_click' order by e.occurred_at`)
      ).map((r) => [r.day, r.key]);
    await syncGa4(conn, connectorId, options());
    expect(await flags()).toEqual([
      ["2026-11-26", true],
      ["2026-11-27", false],
    ]);
    // One visit, across both day tables.
    const [one] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from visits where source_visit_id = '111.1:1001'`,
    );
    expect(one?.n).toBe(1);
    // Reading 26 November again (it sets every click of the day as a key
    // event first) still leaves one key event for the visit.
    clock += 25 * 3_600_000;
    await syncGa4(conn, connectorId, options());
    expect(queries.some((q) => q.includes("events_20261126"))).toBe(true);
    expect(await flags()).toEqual([
      ["2026-11-26", true],
      ["2026-11-27", false],
    ]);
  });

  it("classifies a paid click from GA4's click ID when the page URL has none", async () => {
    const plain = (url: string) => url.replace(/\?.*$/, "");
    tables = {
      "2026-11-26": DAY_ROWS.map((r) => ({
        ...r,
        utm_source: null,
        utm_medium: null,
        utm_campaign: null,
        event_params: r.event_params.map((p) =>
          p.key === "page_location" && p.value.string_value
            ? { ...p, value: { ...p.value, string_value: plain(p.value.string_value) } }
            : p,
        ),
      })),
    };
    await syncGa4(conn, connectorId, options());
    const [visit] = await db.execute<Record<string, unknown>>(sql`
      select channel, click_id_type, utm_source from visits where source_visit_id = '111.1:1001'`);
    expect(visit).toEqual({ channel: "Paid", click_id_type: "gclid", utm_source: null });
  });

  it("keeps the run going and says so when the key cannot read the tables", async () => {
    queryStatus = {
      status: 403,
      body: {
        error: {
          code: 403,
          message:
            "Access Denied: User private-12345 does not have bigquery.jobs.create permission",
          errors: [{ message: "private-12345", reason: "accessDenied" }],
          status: "PERMISSION_DENIED",
        },
      },
    };
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    expect(await state()).toMatchObject({
      status: "no_access",
      message: expect.stringMatching(/BigQuery Data Viewer and BigQuery Job User/),
    });
    // Google's fixed codes are kept, its message never.
    const { message } = (await state()) as { message: string };
    expect(message).toMatch(/HTTP 403 (PERMISSION_DENIED )?accessDenied/);
    expect(message).not.toContain("private-12345");
    // The key itself works: it is not marked as refused.
    const [key] = await db.select().from(schema.connectorCredentials);
    expect(key?.lastError).toBeNull();
    expect(await counts()).toMatchObject({ pageviews: 0 });
    // Nothing is raw: the Data API's totals stay.
    const [totals] = await db.execute<{ last: string }>(
      sql`select max(date)::text as last from totals_days`,
    );
    expect(totals?.last).toBe("2026-11-27");
  });
  const statsOf = (o: Awaited<ReturnType<typeof syncGa4>>) => ("stats" in o ? o.stats : undefined);
  const connectorRow = async () => {
    const [c] = await db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    return c as typeof schema.connectors.$inferSelect;
  };
  const TOO_BIG = {
    status: 400,
    body: {
      error: {
        code: 400,
        message:
          "Query exceeded limit for bytes billed: 21474836480. 32212254720 or higher required.",
        errors: [{ reason: "bytesBilledLimitExceeded", message: "Query exceeded limit" }],
        status: "INVALID_ARGUMENT",
      },
    },
  };

  it("skips a day table bigger than the limit on bytes billed, says so, and reads it once the limit is raised", async () => {
    dayStatus = { "2026-11-26": TOO_BIG };
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    expect(statsOf(out)?.ga4?.bigQuery).toMatchObject({ tooBig: 1, days: 1 });
    // Every query was sent with the default limit, 20 GB.
    expect(limits).toEqual([String(20 * 1024 ** 3), String(20 * 1024 ** 3)]);
    // 26 November is not raw: its Data API totals stay; 27 November is raw.
    expect(await state()).toMatchObject({
      rawDays: [["2026-11-27", "2026-11-27"]],
      tooBig: [{ day: "2026-11-26", limitGb: 20, neededGb: 30 }],
    });
    expect(await totalsDates()).toContain("2026-11-26");
    expect(await totalsDates()).not.toContain("2026-11-27");
    const notes = connectorNotes(await connectorRow());
    expect(notes.join(" ")).toMatch(
      /1 day is too big to read from BigQuery within the limit of 20 GB \(26 Nov 2026\); the biggest needs about 30 GB\. Those days use GA4's daily totals\. Raise "Most BigQuery data read per day"/,
    );

    // The next check does not ask for it again with the same limit (27
    // November is read again, as the newest tables are).
    queries = [];
    clock += 7 * 3_600_000;
    await syncGa4(conn, connectorId, options());
    expect(queries.map((q) => /events_(\d+)/.exec(q)?.[1])).toEqual(["20261127"]);

    // A higher limit: the day is read at the next check, and is raw.
    await changeSettings(db, connectorId, { bigQueryMaxGb: 40 });
    await expect(changeSettings(db, connectorId, { bigQueryMaxGb: 0 })).rejects.toThrow(
      /bigQueryMaxGb/,
    );
    dayStatus = {};
    clock += 7 * 3_600_000;
    await syncGa4(conn, connectorId, options());
    expect(limits.at(-1)).toBe(String(40 * 1024 ** 3));
    expect(await state()).toMatchObject({ rawDays: [["2026-11-26", "2026-11-27"]], tooBig: [] });
    expect(connectorNotes(await connectorRow())).toEqual([]);
  });

  it("drops the rows of a first copy cut short when the day turns out too big at its new start", async () => {
    // Short runs (a minute per page) until part of 26 November is written.
    pageRows = 1;
    onPage = () => {
      clock += 60_000;
    };
    const written = async () => (await counts())?.pageviews ?? 0;
    for (let i = 0; i < 20 && !(await written()); i++)
      expect((await syncGa4(conn, connectorId, options(2 * 60_000 - 1))).status).toBe("partial");
    expect(await written()).toBeGreaterThan(0);
    expect((await state()).rawDays).toBeUndefined();
    // A day later the job's results are gone and the table is now too big:
    // the day stays totals, without the rows of the read cut short.
    jobsGoneUpTo = jobCount;
    dayStatus = { "2026-11-26": TOO_BIG };
    onPage = () => {};
    clock += 25 * 3_600_000;
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    expect(statsOf(out)?.ga4?.bigQuery).toMatchObject({ tooBig: 1 });
    expect(await state()).toMatchObject({
      rawDays: [["2026-11-27", "2026-11-27"]],
      tooBig: [{ day: "2026-11-26" }],
    });
    expect(await totalsDates()).toContain("2026-11-26");
    // Only 27 November's rows: 4 page views, none of 26 November.
    expect(await counts()).toMatchObject({ pageviews: 4, events: 2 });
    const [kept] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ga4_export_rows where day = '2026-11-26'`);
    expect(kept?.n).toBe(0);
  });

  it("keeps GA4's daily totals updating when the BigQuery copy fails, and waits before trying again", async () => {
    // The daily job is due too; GA4's reports answer (no rows).
    await db.execute(
      sql`delete from sync_state where connector_id = ${connectorId} and stream = 'ga4_daily'`,
    );
    await db.execute(sql`
      update connectors set config = config || '{"firstDay": "2026-11-20"}'::jsonb
      where id = ${connectorId}`);
    queryStatus = { status: 500, body: { error: { code: 500, status: "INTERNAL" } } };
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    expect(statsOf(out)?.ga4?.daily).toBe(true);
    expect(statsOf(out)?.ga4?.bigQuery?.error).toMatch(/HTTP 500/);
    expect(reports.length).toBeGreaterThan(0);
    const saved = await state();
    expect(saved).toMatchObject({
      lastError: expect.stringMatching(/HTTP 500/),
      retryAt: new Date(clock + 3_600_000).toISOString(),
    });
    expect(connectorNotes(await connectorRow()).join(" ")).toMatch(
      /last BigQuery copy failed .* GA4's daily totals keep updating/,
    );
    // Nothing for BigQuery until the wait is over; then it tries again and the failure clears.
    expect(await ga4Due(db, connectorId, new Date(clock + 60_000))).toMatchObject({
      bigQuery: false,
    });
    queryStatus = null;
    clock += 3_600_000 + 1000;
    expect(await ga4Due(db, connectorId, new Date(clock))).toMatchObject({ bigQuery: true });
    await syncGa4(conn, connectorId, options());
    const after = await state();
    expect(after).toMatchObject({ rawDays: [["2026-11-26", "2026-11-27"]] });
    expect(after.retryAt).toBeUndefined();
    expect(after.lastError).toBeUndefined();
  });

  it("removes rows a day read again no longer has, with their empty visits and visitors", async () => {
    await syncGa4(conn, connectorId, options());
    expect(await counts()).toMatchObject({ pageviews: 8, events: 4, visits: 4, visitors: 4 });
    // Google corrects 27 November: visitor 222.2b's two page views and
    // visitor 111.1b's scroll are gone.
    tables["2026-11-27"] = (tables["2026-11-27"] ?? []).filter(
      (r) =>
        r.user_pseudo_id !== "222.2b" &&
        !(r.user_pseudo_id === "111.1b" && r.event_name === "scroll"),
    );
    clock += 25 * 3_600_000;
    const out = await syncGa4(conn, connectorId, options());
    expect(statsOf(out)?.ga4?.bigQuery?.removed).toBe(3);
    expect(await counts()).toMatchObject({ pageviews: 6, events: 3, visits: 3, visitors: 3 });
    const [visit] = await db.execute<Record<string, unknown>>(sql`
      select pageview_count, event_count from visits where source_visit_id = '111.1b:1001'`);
    expect(visit).toEqual({ pageview_count: 2, event_count: 1 });
    // 26 November did not change: nothing of it went.
    const [day26] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pageviews where viewed_at < '2026-11-27T05:00:00Z'`);
    expect(day26?.n).toBe(4);
    // Only the last read's rows stay kept.
    const reads = await db.execute<{ day: string; n: number }>(sql`
      select day::text, count(distinct read)::int as n from ga4_export_rows group by day order by day`);
    expect(reads).toEqual([
      { day: "2026-11-26", n: 1 },
      { day: "2026-11-27", n: 1 },
    ]);
    const dirty = await db.execute<{ kind: string }>(sql`
      select distinct kind from analytics_dirty where connector_id = ${connectorId}
        and kind in ('pageviews', 'events', 'visits', 'visitors') order by 1`);
    expect(dirty.map((d) => d.kind)).toEqual(["events", "pageviews", "visitors", "visits"]);
  });

  it("follows the property's currency and time zone from GA4's reports, and reads the affected days again", async () => {
    // The last daily read before the change finished on 20 November (New York).
    await db.execute(sql`
      update sync_state set cursor = '2026-11-20T17:00:00Z'
      where connector_id = ${connectorId} and stream = 'ga4_daily'`);
    await db.execute(sql`
      update connectors set config = config || '{"firstDay": "2026-10-01", "currency": "USD"}'::jsonb
      where id = ${connectorId}`);
    reportMeta = { timeZone: "Europe/Berlin", currencyCode: "EUR" };
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    expect(statsOf(out)?.ga4?.propertyChanged).toEqual([
      "timeZone America/New_York → Europe/Berlin",
      "currency USD → EUR",
    ]);
    const row = await connectorRow();
    expect(row.config).toMatchObject({ timeZone: "Europe/Berlin", currency: "EUR" });
    expect(row.config.propertyChanges).toEqual([
      expect.objectContaining({
        field: "timeZone",
        from: "America/New_York",
        to: "Europe/Berlin",
        day: "2026-11-28",
        since: "2026-11-20",
        reread: ["2026-11-22", "2026-11-28"],
        rereadDone: true,
      }),
      expect.objectContaining({
        field: "currency",
        from: "USD",
        to: "EUR",
        reread: ["2026-10-01", "2026-11-28"],
        rereadDone: true,
      }),
    ]);
    // Every stored day's revenue (daily totals and sources) was asked again, month by month.
    const revenue = reports.filter(
      (r) =>
        (r.dimensions.join() === "date" || r.dimensions.includes("sessionSource")) &&
        r.from <= "2026-10-01",
    );
    expect(revenue.length).toBeGreaterThanOrEqual(2);
    const notes = connectorNotes(row).join(" ");
    expect(notes).toMatch(/currency changed from USD to EUR .* all of it is in EUR/);
    expect(notes).toMatch(/Raw days copied from BigQuery keep their revenue in US dollars/);
    expect(notes).toMatch(/time zone changed from America\/New_York to Europe\/Berlin/);
    expect(await db.$count(schema.syncWindowWork)).toBe(0);
    expect(await ga4Due(db, connectorId, new Date(clock))).toMatchObject({ reread: false });
    // The same metadata again changes nothing.
    reports = [];
    clock += 25 * 3_600_000;
    await syncGa4(conn, connectorId, options());
    expect(((await connectorRow()).config.propertyChanges as unknown[]).length).toBe(2);
  });

  it("replaces a day copied before its reads were kept, at its first read again", async () => {
    await syncGa4(conn, connectorId, options());
    expect(await counts()).toMatchObject({ pageviews: 8, events: 4, visits: 4, visitors: 4 });
    // An install upgraded from before ga4_export_rows: nothing of the earlier reads is kept.
    await db.execute(sql`delete from ga4_export_rows`);
    tables["2026-11-27"] = (tables["2026-11-27"] ?? []).filter(
      (r) =>
        r.user_pseudo_id !== "222.2b" &&
        !(r.user_pseudo_id === "111.1b" && r.event_name === "scroll"),
    );
    clock += 25 * 3_600_000;
    const out = await syncGa4(conn, connectorId, options());
    expect(statsOf(out)?.ga4?.bigQuery?.removed).toBe(3);
    expect(await counts()).toMatchObject({ pageviews: 6, events: 3, visits: 3, visitors: 3 });
    // 26 November, read again too, lost nothing.
    const [day26] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pageviews where viewed_at < '2026-11-27T05:00:00Z'`);
    expect(day26?.n).toBe(4);
    // Its reads are kept from now on.
    const reads = await db.execute<{ day: string; n: number }>(sql`
      select day::text, count(distinct read)::int as n from ga4_export_rows group by day order by day`);
    expect(reads).toEqual([
      { day: "2026-11-26", n: 1 },
      { day: "2026-11-27", n: 1 },
    ]);
  });

  it("never removes a neighbouring day's rows when it replaces a day near a time zone change", async () => {
    // Four New York day tables, 25 to 28 November: each day's rows at 15:00 UTC.
    tables["2026-11-25"] = shifted(DAY_ROWS, -1, "z");
    tables["2026-11-28"] = shifted(DAY_ROWS, 2, "c");
    await syncGa4(conn, connectorId, options());
    expect(await counts()).toMatchObject({ pageviews: 16, events: 8 });
    // An install upgraded from before ga4_export_rows (nothing kept), and the
    // property moved to Tokyo, seen on 26 November. Tokyo's 26 November is
    // 15:00 UTC on the 25th to 15:00 UTC on the 26th: it holds 25 November's
    // rows, a day not read again (only the last 3 tables are) and not kept.
    await db.execute(sql`delete from ga4_export_rows`);
    const change = {
      field: "timeZone",
      from: "America/New_York",
      to: "Asia/Tokyo",
      at: "2026-11-26T20:00:00.000Z",
      day: "2026-11-26",
      reread: null,
    };
    await db.execute(sql`
      update connectors set config = config || ${JSON.stringify({ timeZone: "Asia/Tokyo", propertyChanges: [change] })}::jsonb
      where id = ${connectorId}`);
    reportMeta = { timeZone: "Asia/Tokyo", currencyCode: "USD" };
    queries = [];
    clock += 25 * 3_600_000;
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    expect(queries.map((q) => /events_(\d+)/.exec(q)?.[1])).toEqual([
      "20261126",
      "20261127",
      "20261128",
    ]);
    // 26 November may have been a New York or a Tokyo day: only the hours in
    // both are replaced, so 25 November's rows stay.
    expect(statsOf(out)?.ga4?.bigQuery?.removed).toBeUndefined();
    expect(await counts()).toMatchObject({ pageviews: 16, events: 8 });
    const [day25] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pageviews where viewed_at < '2026-11-25T16:00:00Z'`);
    expect(day25?.n).toBe(4);
  });

  for (const path of ["read again", "too big"] as const)
    it(`never removes 25 November's rows when 26 November (${path}) follows a change seen on the 25th`, async () => {
      // New York day tables, 25 to 28 November, copied before reads were
      // kept; the property moved to Tokyo, seen on 25 November. 26 November
      // is then a Tokyo day (15:00 UTC on the 25th to 15:00 UTC on the 26th),
      // whose hours hold 25 November's New York rows (15:00 UTC on the 25th).
      tables["2026-11-25"] = shifted(DAY_ROWS, -1, "z");
      tables["2026-11-28"] = shifted(DAY_ROWS, 2, "c");
      await syncGa4(conn, connectorId, options());
      expect(await counts()).toMatchObject({ pageviews: 16, events: 8 });
      await db.execute(sql`delete from ga4_export_rows`);
      const change = {
        field: "timeZone",
        from: "America/New_York",
        to: "Asia/Tokyo",
        at: "2026-11-25T20:00:00.000Z",
        day: "2026-11-25",
        reread: null,
      };
      await db.execute(sql`
        update connectors set config = config || ${JSON.stringify({ timeZone: "Asia/Tokyo", propertyChanges: [change] })}::jsonb
        where id = ${connectorId}`);
      reportMeta = { timeZone: "Asia/Tokyo", currencyCode: "USD" };
      if (path === "too big") dayStatus = { "2026-11-26": TOO_BIG };
      clock += 25 * 3_600_000;
      const logs: string[] = [];
      const out = await syncGa4(conn, connectorId, { ...options(), log: (m) => logs.push(m) });
      expect(out.status).toBe("success");
      const [day25] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from pageviews
        where viewed_at >= '2026-11-25T05:00:00Z' and viewed_at < '2026-11-26T05:00:00Z'`);
      expect(day25?.n).toBe(4);
      // 26 November's sure hours are 05:00 to 15:00 UTC on the 26th (after
      // 25 November in New York, before 27 November in Tokyo): its own rows
      // at 15:00 are outside them, so nothing is removed by hour.
      if (path === "read again") {
        expect(statsOf(out)?.ga4?.bigQuery?.removed).toBeUndefined();
        expect(await counts()).toMatchObject({ pageviews: 16, events: 8 });
      } else expect(await state()).toMatchObject({ tooBig: [{ day: "2026-11-26" }] });
    });

  it("leaves a note and removes nothing by hour when no hour of the day is surely its own", async () => {
    tables["2026-11-25"] = shifted(DAY_ROWS, -1, "z");
    await syncGa4(conn, connectorId, options());
    await db.execute(sql`delete from ga4_export_rows`);
    // From Kiritimati (UTC+14) to Pago Pago (UTC-11), seen on 27 November,
    // after a pause since the 24th: 26 November in either zone overlaps the
    // 25th and the 27th in the other, so no hour is surely the 26th's.
    const change = {
      field: "timeZone",
      from: "Pacific/Kiritimati",
      to: "Pacific/Pago_Pago",
      at: "2026-11-27T20:00:00.000Z",
      day: "2026-11-27",
      since: "2026-11-24",
      reread: null,
    };
    await db.execute(sql`
      update connectors set config = config || ${JSON.stringify({ timeZone: "Pacific/Pago_Pago", propertyChanges: [change] })}::jsonb
      where id = ${connectorId}`);
    reportMeta = { timeZone: "Pacific/Pago_Pago", currencyCode: "USD" };
    const before = (await counts()) ?? {};
    clock += 25 * 3_600_000;
    const logs: string[] = [];
    const out = await syncGa4(conn, connectorId, { ...options(), log: (m) => logs.push(m) });
    expect(out.status).toBe("success");
    expect(logs.join("\n")).toMatch(/2026-11-26's hours all overlap a neighbouring day's/);
    expect(statsOf(out)?.ga4?.bigQuery?.removed).toBeUndefined();
    expect((await counts())?.pageviews ?? 0).toBeGreaterThanOrEqual(before.pageviews ?? 0);
  });

  it("still replaces such a day when its first read again is cut short and started over", async () => {
    await syncGa4(conn, connectorId, options());
    await db.execute(sql`delete from ga4_export_rows`);
    tables["2026-11-27"] = (tables["2026-11-27"] ?? []).filter(
      (r) =>
        r.user_pseudo_id !== "222.2b" &&
        !(r.user_pseudo_id === "111.1b" && r.event_name === "scroll"),
    );
    clock += 25 * 3_600_000;
    // Short runs (a minute per page) until 27 November's read again wrote
    // part of the day and stopped.
    pageRows = 1;
    onPage = () => {
      clock += 60_000;
    };
    const partOf27 = async () => {
      const [row] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from ga4_export_rows where day = '2026-11-27'`);
      return row?.n ?? 0;
    };
    for (let i = 0; i < 20 && !(await partOf27()); i++)
      expect((await syncGa4(conn, connectorId, options(2 * 60_000 - 1))).status).toBe("partial");
    expect(await partOf27()).toBeGreaterThan(0);
    expect(await counts()).toMatchObject({ pageviews: 8, events: 4 });
    // A day later the saved job's results are gone: the day is read again
    // from the start, and its own rows of the cut read are not an earlier read.
    jobsGoneUpTo = jobCount;
    onPage = () => {};
    clock += 25 * 3_600_000;
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    expect(statsOf(out)?.ga4?.bigQuery?.removed).toBe(3);
    expect(await counts()).toMatchObject({ pageviews: 6, events: 3, visits: 3, visitors: 3 });
    const reads = await db.execute<{ day: string; n: number }>(sql`
      select day::text, count(distinct read)::int as n from ga4_export_rows group by day order by day`);
    expect(reads).toEqual([
      { day: "2026-11-26", n: 1 },
      { day: "2026-11-27", n: 1 },
    ]);
  });

  it("reads a day cut short by an older version (no replace saved) again from the start", async () => {
    await syncGa4(conn, connectorId, options());
    await db.execute(sql`delete from ga4_export_rows`);
    tables["2026-11-27"] = (tables["2026-11-27"] ?? []).filter(
      (r) =>
        r.user_pseudo_id !== "222.2b" &&
        !(r.user_pseudo_id === "111.1b" && r.event_name === "scroll"),
    );
    clock += 25 * 3_600_000;
    pageRows = 1;
    onPage = () => {
      clock += 60_000;
    };
    const plan = async () => {
      const [row] = await db
        .select({ value: schema.syncWindowWork.value })
        .from(schema.syncWindowWork)
        .where(eq(schema.syncWindowWork.scope, "ga4-bigquery"));
      return row ? JSON.parse(row.value.encoded) : null;
    };
    for (let i = 0; i < 20 && (await plan())?.job?.day !== "2026-11-27"; i++)
      expect((await syncGa4(conn, connectorId, options(2 * 60_000 - 1))).status).toBe("partial");
    // An older version saved the job: no `replace`, no `read`, and none of
    // its rows kept as a read.
    const saved = await plan();
    expect(saved.job.day).toBe("2026-11-27");
    delete saved.job.replace;
    delete saved.job.read;
    await db.execute(sql`delete from ga4_export_rows where day = '2026-11-27'`);
    await db
      .update(schema.syncWindowWork)
      .set({ value: { encoded: JSON.stringify(saved) } })
      .where(eq(schema.syncWindowWork.scope, "ga4-bigquery"));
    onPage = () => {};
    const before = queries.length;
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    // 27 November is asked again from the start (not taken up page by page),
    // so it is replaced whole and keeps every row it still has.
    expect(queries.slice(before).some((q) => q.includes("events_20261127"))).toBe(true);
    expect(statsOf(out)?.ga4?.bigQuery?.removed).toBe(3);
    expect(await counts()).toMatchObject({ pageviews: 6, events: 3, visits: 3, visitors: 3 });
  });

  it("works out visitors and once-per-session key events again before the visit summaries", async () => {
    keyEventList = [{ eventName: "ad_click", countingMethod: "ONCE_PER_SESSION" }];
    const T = Date.parse("2026-11-27T16:00:00Z");
    const s = (n: number) => new Date(T + n * 1000).toISOString();
    const row = (n: number, name: string, batch: [number, number, number]) =>
      exportRow({
        at: s(n),
        name,
        user: "333.3",
        session: 3003,
        params: [["page_location", "https://example.com/c"]],
        batch,
      });
    tables["2026-11-27"] = [
      row(0, "page_view", [1, 1, 0]),
      row(1, "ad_click", [1, 2, 0]),
      row(2, "ad_click", [1, 3, 0]),
      row(5, "scroll", [1, 4, 0]),
    ];
    await syncGa4(conn, connectorId, options());
    const look = async () => {
      const [v] = await db.execute<Record<string, unknown>>(sql`
        select v.engaged, v.pageview_count, v.duration_seconds,
          to_char(r.first_seen_at at time zone 'UTC', 'HH24:MI:SS') as first,
          to_char(r.last_seen_at at time zone 'UTC', 'HH24:MI:SS') as last,
          (select array_agg(e.is_key_event order by e.occurred_at) from events e
            where e.visit_id = v.id and e.name = 'ad_click') as keys
        from visits v join visitors r on r.id = v.visitor_id where v.source_visit_id = '333.3:3003'`);
      return v;
    };
    // Engaged by its key event (one page view, 5 seconds).
    expect(await look()).toEqual({
      engaged: true,
      pageview_count: 1,
      duration_seconds: 5,
      first: "16:00:00",
      last: "16:00:05",
      keys: [true, false],
    });
    // Google corrects the day: the page view, the first click and the scroll go.
    tables["2026-11-27"] = [row(2, "ad_click", [1, 3, 0])];
    clock += 25 * 3_600_000;
    await syncGa4(conn, connectorId, options());
    // The click left is the visit's key event (flagged before the summary is
    // worked out), so the visit is still engaged; the visitor was first and
    // last seen at it.
    expect(await look()).toEqual({
      engaged: true,
      pageview_count: 0,
      duration_seconds: 0,
      first: "16:00:02",
      last: "16:00:02",
      keys: [true],
    });
  });

  it("makes a copied day that became too big a totals day again: its raw rows go and GA4's totals are read", async () => {
    await syncGa4(conn, connectorId, options());
    expect(await state()).toMatchObject({ rawDays: [["2026-11-26", "2026-11-27"]] });
    // 26 November, read again a day later, is now bigger than the limit.
    dayStatus = { "2026-11-26": TOO_BIG };
    clock += 25 * 3_600_000;
    const out = await syncGa4(conn, connectorId, options());
    expect(statsOf(out)?.ga4?.bigQuery).toMatchObject({ tooBig: 1, removed: expect.any(Number) });
    expect(await state()).toMatchObject({
      rawDays: [["2026-11-27", "2026-11-27"]],
      tooBig: [{ day: "2026-11-26" }],
    });
    // Nothing of 26 November is left in the raw layer; 27 November is whole.
    const [left] = await db.execute<{ day26: number; day27: number }>(sql`
      select count(*) filter (where viewed_at < '2026-11-27T05:00:00Z')::int as day26,
        count(*) filter (where viewed_at >= '2026-11-27T05:00:00Z')::int as day27 from pageviews`);
    expect(left).toEqual({ day26: 0, day27: 4 });
    expect(await counts()).toMatchObject({ visits: 2, visitors: 2 });
    // GA4's daily reports were asked for 26 November (the read again after it stopped being raw).
    expect(
      reports.some(
        (r) => r.dimensions.join() === "date" && r.from <= "2026-11-26" && r.to >= "2026-11-26",
      ),
    ).toBe(true);
    expect(await db.$count(schema.syncWindowWork)).toBe(0);
    expect(connectorNotes(await connectorRow()).join(" ")).toMatch(
      /Those days use GA4's daily totals/,
    );
  });

  describe("streaming export (intraday tables)", () => {
    const H = 3_600_000;
    const dataCursor = async () => {
      const [row] = await db
        .select({ cursor: schema.syncState.cursor })
        .from(schema.syncState)
        .where(
          sql`${schema.syncState.connectorId} = ${connectorId} and ${schema.syncState.stream} = 'data'`,
        );
      return row?.cursor?.toISOString();
    };
    /** The tables queried, of days from `from` on (the daily re-read of older days left out). */
    const tablesRead = (from = "20261128") =>
      queries
        .map((q) => /events_(intraday_)?(\d+)/.exec(q))
        .filter((m) => m && (m[2] as string) >= from)
        .map((m) => m?.[0]);
    const keptReads = async (day: string) => {
      const [row] = await db.execute<{ n: number }>(sql`
        select count(distinct read)::int as n from ga4_export_rows where day = ${day}`);
      return row?.n;
    };
    const day28 = () => shifted(DAY_ROWS, 2, "c");

    it("makes today raw from its intraday table, reads it hourly, then the daily table replaces it", async () => {
      streamingLink = true;
      intradayTables["2026-11-28"] = day28().filter((r) => r.user_pseudo_id !== "222.2c");
      const out = await syncGa4(conn, connectorId, options());
      expect(out.status).toBe("success");
      // The intraday table first: a long plan never holds today's read back.
      expect(tablesRead("0")).toEqual([
        "events_intraday_20261128",
        "events_20261126",
        "events_20261127",
      ]);
      expect(statsOf(out)?.ga4?.bigQuery).toMatchObject({ days: 3, intraday: 1 });
      expect(await state()).toMatchObject({
        streaming: true,
        intraday: ["2026-11-28"],
        rawDays: [["2026-11-26", "2026-11-28"]],
        intradayDays: ["2026-11-28"],
        intradayReads: [{ day: "2026-11-28", at: new Date(START).toISOString(), bytes: 1048576 }],
      });
      // Raw rows reach the start of the intraday read, not the end of the day.
      expect(await dataCursor()).toBe(new Date(START).toISOString());
      expect(connectorNotes(await connectorRow()).join(" ")).toMatch(
        /28 Nov 2026 is still filling in from GA4's streaming export/,
      );
      const first = await counts();

      // Checked hourly while streaming is on (6 hours without it).
      expect(await ga4Due(db, connectorId, new Date(clock + H / 2))).toMatchObject({
        bigQuery: false,
      });
      expect(await ga4Due(db, connectorId, new Date(clock + H))).toMatchObject({ bigQuery: true });

      // An hour later more has streamed in: only the intraday table is read again.
      intradayTables["2026-11-28"] = day28();
      queries = [];
      clock += H;
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toEqual(["events_intraday_20261128"]);
      const second = await counts();
      expect(second?.pageviews).toBeGreaterThan(first?.pageviews ?? 0);
      expect(second).toMatchObject({ pageviews: 12, visits: 6, visitors: 6 });
      expect(await keptReads("2026-11-28")).toBe(1);

      // The next afternoon Google writes the daily table (with a late page
      // view) and deletes the intraday one.
      const rows = day28();
      const at = rows.findIndex((r) => r.event_name === "page_view");
      const late = {
        ...(rows[at] as ExportRowValues),
        event_timestamp: String(BigInt(rows[at]?.event_timestamp as string) + 7_000_000n),
      };
      // In the query's order: by visit, then time.
      tables["2026-11-28"] = [...rows.slice(0, at + 1), late, ...rows.slice(at + 1)];
      delete intradayTables["2026-11-28"];
      queries = [];
      clock = Date.parse("2026-11-29T19:00:00Z");
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toEqual(["events_20261128"]);
      const after = await state();
      expect(after).toMatchObject({
        rawDays: [["2026-11-26", "2026-11-28"]],
        intradayDays: [],
        intradayReads: [],
        intraday: [],
      });
      expect(await counts()).toMatchObject({ pageviews: 13, visits: 6, visitors: 6 });
      expect(await keptReads("2026-11-28")).toBe(1);
      expect(await totalsDates()).not.toContain("2026-11-28");
      // Raw rows now reach the end of 28 November (New York).
      expect(await dataCursor()).toBe("2026-11-29T05:00:00.000Z");
      expect(connectorNotes(await connectorRow()).join(" ")).not.toMatch(/still filling/);
    });

    it("removes rows an intraday read again no longer has", async () => {
      intradayTables["2026-11-28"] = day28();
      await syncGa4(conn, connectorId, options());
      expect(await counts()).toMatchObject({ pageviews: 12, visits: 6, visitors: 6 });
      // Google's stream drops visitor 222.2c (a duplicate taken out).
      intradayTables["2026-11-28"] = day28().filter((r) => r.user_pseudo_id !== "222.2c");
      clock += H;
      const out = await syncGa4(conn, connectorId, options());
      expect(statsOf(out)?.ga4?.bigQuery?.removed).toBeGreaterThan(0);
      expect(await counts()).toMatchObject({ visits: 5, visitors: 5 });
      const [left] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from visitors where source_visitor_id = '222.2c'`);
      expect(left?.n).toBe(0);
      expect(await keptReads("2026-11-28")).toBe(1);
      expect(await state()).toMatchObject({ intradayDays: ["2026-11-28"] });
    });

    it("keeps the day raw when its intraday table goes before the daily table is read", async () => {
      intradayTables["2026-11-28"] = day28();
      await syncGa4(conn, connectorId, options());
      const before = await counts();
      // Listed, but deleted by the time it is queried.
      delete intradayTables["2026-11-28"];
      intradayGone.add("2026-11-28");
      queries = [];
      clock += H;
      const gone = await syncGa4(conn, connectorId, options());
      expect(gone.status).toBe("success");
      expect(tablesRead()).toEqual(["events_intraday_20261128"]);
      // Not listed any more, the daily table not yet: nothing is read, nothing changes.
      intradayGone.clear();
      queries = [];
      clock += H;
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toEqual([]);
      expect(await counts()).toEqual(before);
      expect(await state()).toMatchObject({
        rawDays: [["2026-11-26", "2026-11-28"]],
        intradayDays: ["2026-11-28"],
      });
      expect((await state()).lastError).toBeUndefined();
      // The daily table arrives: it is read and replaces the day.
      tables["2026-11-28"] = day28().filter((r) => r.user_pseudo_id !== "222.2c");
      queries = [];
      clock += H;
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toEqual(["events_20261128"]);
      expect(await counts()).toMatchObject({ visits: 5, visitors: 5 });
      expect(await state()).toMatchObject({ intradayDays: [] });
    });

    it("keeps a day totals while its intraday read has fewer pageviews than GA4's totals", async () => {
      // 27 November's daily table is not written yet; its intraday table has
      // 4 pageviews, GA4's totals of the day 9.
      delete tables["2026-11-27"];
      intradayTables["2026-11-27"] = shifted(DAY_ROWS, 1, "b");
      const out = await syncGa4(conn, connectorId, options());
      expect(statsOf(out)?.ga4?.bigQuery).toMatchObject({ days: 1, intradayBehind: 1 });
      const held = await state();
      expect(held.rawDays).toEqual([["2026-11-26", "2026-11-26"]]);
      expect(held.intradayDays).toEqual([]);
      expect(held.intradayReads).toEqual([
        { day: "2026-11-27", at: new Date(START).toISOString(), bytes: 1048576 },
      ]);
      expect(await totalsDates()).toContain("2026-11-27");
      // The daily table arrives: the day becomes raw and its totals go.
      tables["2026-11-27"] = shifted(DAY_ROWS, 1, "b");
      delete intradayTables["2026-11-27"];
      queries = [];
      clock += H;
      await syncGa4(conn, connectorId, options());
      expect(tablesRead("20261127")).toEqual(["events_20261127"]);
      expect(await state()).toMatchObject({
        rawDays: [["2026-11-26", "2026-11-27"]],
        intradayReads: [],
      });
      expect(await totalsDates()).not.toContain("2026-11-27");
      expect(await counts()).toMatchObject({ pageviews: 8, visits: 4, visitors: 4 });
      expect(await keptReads("2026-11-27")).toBe(1);
    });

    it("stops reading an intraday table an hour after its day ended in the property's time zone", async () => {
      await db.execute(sql`
        update connectors set config = config || '{"timeZone": "Asia/Tokyo"}'::jsonb
        where id = ${connectorId}`);
      reportMeta = { timeZone: "Asia/Tokyo", currencyCode: "USD" };
      intradayTables["2026-11-28"] = day28();
      // 23:00 in Tokyo on 28 November.
      clock = Date.parse("2026-11-28T14:00:00Z");
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toContain("events_intraday_20261128");
      // 01:30 in Tokyo on the 29th (still the 28th in UTC): read again, the last time.
      queries = [];
      clock = Date.parse("2026-11-28T16:30:00Z");
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toEqual(["events_intraday_20261128"]);
      // An hour later the check runs, but the 28th is not read again.
      queries = [];
      clock += H;
      expect(await ga4Due(db, connectorId, new Date(clock))).toMatchObject({ bigQuery: true });
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toEqual([]);
      expect(await state()).toMatchObject({
        intradayDays: ["2026-11-28"],
        intradayReads: [{ day: "2026-11-28", at: "2026-11-28T16:30:00.000Z" }],
      });
    });

    /** A bigger intraday day: `visits` visits of 5 rows each on 28 November (New York). */
    const busyDay = (visits: number, tag = "") => {
      const rows: ExportRowValues[] = [];
      const base = Date.parse("2026-11-28T12:00:00Z");
      for (let v = 0; v < visits; v++) {
        const t = (s: number) => new Date(base + v * 60_000 + s * 1000).toISOString();
        const common = { user: `9${v}.9`, session: 9000 + v, firstTouch: t(0) };
        const page = (p: string) =>
          ["page_location", `https://example.com/${p}`] as [string, string];
        rows.push(
          exportRow({ ...common, at: t(0), name: "session_start", params: [page("a")] }),
          exportRow({
            ...common,
            at: t(0),
            name: "page_view",
            params: [page("a"), ["page_title", "A"]],
          }),
          exportRow({
            ...common,
            at: t(5),
            name: "scroll",
            params: [page("a"), ["percent_scrolled", 90]],
          }),
          exportRow({
            ...common,
            at: t(20),
            name: "page_view",
            params: [page(`b${tag}`), ["page_title", "B"]],
          }),
          exportRow({ ...common, at: t(40), name: "user_engagement", params: [page("b")] }),
        );
      }
      return rows;
    };
    const BENCH_TABLES = [
      "visitors",
      "visits",
      "pageviews",
      "events",
      "event_properties",
      "ga4_export_rows",
      "analytics_dirty",
    ];
    /**
     * Counts every row written (inserted, updated or deleted) in the bench
     * tables from now on, with row triggers; `stop` gives the counts by table
     * and operation, and drops the triggers.
     */
    const countWrites = async () => {
      await db.execute(sql`create table if not exists bench_writes (t text, op text)`);
      await db.execute(sql`truncate bench_writes`);
      await db.execute(sql`
        create or replace function bench_write() returns trigger language plpgsql as $$
        begin insert into bench_writes values (tg_argv[0], tg_op); return null; end $$`);
      for (const t of BENCH_TABLES)
        await db.execute(
          sql.raw(`create trigger bench_write after insert or update or delete on ${t}
            for each row execute function bench_write('${t}')`),
        );
      return async () => {
        const rows = await db.execute<{ t: string; op: string; n: number }>(sql`
          select t, op, count(*)::int as n from bench_writes group by 1, 2 order by 1, 2`);
        for (const t of BENCH_TABLES) await db.execute(sql.raw(`drop trigger bench_write on ${t}`));
        await db.execute(sql`drop table bench_writes`);
        const out: Record<string, Record<string, number>> = {};
        for (const r of rows) out[r.t] = { ...out[r.t], [r.op.toLowerCase()]: Number(r.n) };
        return out;
      };
    };
    const sumWrites = (w: Record<string, Record<string, number>>, tables: string[]) =>
      tables.reduce((s, t) => s + Object.values(w[t] ?? {}).reduce((a, b) => a + b, 0), 0);
    const dirtyParts = async () =>
      (
        await db.execute<{ p: string }>(
          sql`select kind || ':' || part as p from analytics_dirty where connector_id = ${connectorId} order by 1`,
        )
      ).map((r) => r.p);

    it("writes no raw row and marks no counting-copy part when an intraday table read again has nothing new", async () => {
      streamingLink = true;
      pageRows = 200;
      intradayTables["2026-11-28"] = busyDay(200);
      await syncGa4(conn, connectorId, options());
      expect(await state()).toMatchObject({ intradayDays: ["2026-11-28"] });
      // The next check reads the older days again once (no read again was due before).
      clock += H;
      await syncGa4(conn, connectorId, options());
      await db.execute(sql`delete from analytics_dirty`);
      const stop = await countWrites();
      clock += H;
      queries = [];
      await syncGa4(conn, connectorId, options());
      expect(tablesRead("0")).toEqual(["events_intraday_20261128"]);
      const writes = await stop();
      // 1000 export rows (400 page views, 600 events). Before 2026-12-07 the
      // same read wrote 2200 raw rows (every row upserted again, the
      // properties deleted and inserted again, the visits' summaries
      // rewritten) and 28 analytics_dirty rows (8 parts, the month's totals too).
      // Only the read's kept rows are written: this read's in, the last read's out.
      expect(writes).toEqual({ ga4_export_rows: { insert: 1000, delete: 1000 } });
      expect(
        sumWrites(writes, ["visitors", "visits", "pageviews", "events", "event_properties"]),
      ).toBe(0);
      expect(await dirtyParts()).toEqual([]);

      // One more visit streamed in: only its rows are written, and only the
      // parts they are in are marked.
      intradayTables["2026-11-28"] = busyDay(201);
      const again = await countWrites();
      clock += H;
      await syncGa4(conn, connectorId, options());
      const more = await again();
      expect(more).toMatchObject({
        visitors: { insert: 1 },
        visits: { insert: 1, update: 1 },
        pageviews: { insert: 2 },
        events: { insert: 3 },
        event_properties: { insert: 1 },
      });
      expect(await dirtyParts()).toEqual([
        "event_properties:2026-11-28",
        "events:2026-11-28",
        "pageviews:2026-11-28",
        "visitors:0",
        "visits:0",
      ]);
      expect(await counts()).toMatchObject({ pageviews: 402 + 8, visits: 201 + 4 });
    }, 20_000);

    it("counts the page views a read skips (cookieless pings) against GA4's totals, so the day still becomes raw", async () => {
      // 27 November's intraday table has 4 page views Pragnatics stores and 2
      // it skips (no visitor or no visit ID); GA4's totals count all 6.
      delete tables["2026-11-27"];
      intradayTables["2026-11-27"] = shifted(DAY_ROWS, 1, "b");
      await db.execute(sql`
        update totals_days set pageviews = 6 where connector_id = ${connectorId} and date = '2026-11-27'`);
      const out = await syncGa4(conn, connectorId, options());
      expect(statsOf(out)?.ga4?.bigQuery).toMatchObject({ days: 2, intraday: 1 });
      expect(statsOf(out)?.ga4?.bigQuery?.intradayBehind).toBeUndefined();
      expect(await state()).toMatchObject({
        rawDays: [["2026-11-26", "2026-11-27"]],
        intradayDays: ["2026-11-27"],
      });
      expect(await totalsDates()).not.toContain("2026-11-27");
    });

    it("reads a big intraday table again every 3 hours instead of every hour", async () => {
      streamingLink = true;
      intradayTables["2026-11-28"] = day28();
      jobBytes = INTRADAY_BIG_BYTES;
      await syncGa4(conn, connectorId, options());
      expect(await state()).toMatchObject({
        intradayReads: [{ day: "2026-11-28", bytes: INTRADAY_BIG_BYTES }],
      });
      // The check still runs hourly (a daily table may appear), but reads nothing for two hours.
      for (let h = 1; h <= 2; h++) {
        clock += H;
        queries = [];
        expect(await ga4Due(db, connectorId, new Date(clock))).toMatchObject({ bigQuery: true });
        await syncGa4(conn, connectorId, options());
        expect(tablesRead()).toEqual([]);
      }
      clock += H;
      queries = [];
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toEqual(["events_intraday_20261128"]);
      // A small table is read at every hourly check.
      jobBytes = INTRADAY_BIG_BYTES - 1;
      clock += 3 * H;
      await syncGa4(conn, connectorId, options());
      clock += H;
      queries = [];
      await syncGa4(conn, connectorId, options());
      expect(tablesRead()).toEqual(["events_intraday_20261128"]);
    });

    it("reads the intraday table first, then the daily tables read again, in one plan", async () => {
      streamingLink = true;
      intradayTables["2026-11-28"] = day28();
      await syncGa4(conn, connectorId, options());
      const before = await counts();
      // The next check: the last daily tables are due again, and today's intraday table.
      queries = [];
      clock += H;
      const out = await syncGa4(conn, connectorId, options());
      expect(out.status).toBe("success");
      expect(tablesRead("0")).toEqual([
        "events_intraday_20261128",
        "events_20261126",
        "events_20261127",
      ]);
      expect(await state()).toMatchObject({
        rereadAt: new Date(clock).toISOString(),
        rawDays: [["2026-11-26", "2026-11-28"]],
        intradayDays: ["2026-11-28"],
        intradayReads: [{ day: "2026-11-28", at: new Date(clock).toISOString() }],
      });
      expect(await counts()).toEqual(before);
      expect(await db.$count(schema.syncWindowWork)).toBe(0);
    });

    it("goes on with an intraday read cut short from its saved page, and starts it again when its results are gone", async () => {
      streamingLink = true;
      intradayTables["2026-11-28"] = day28().filter((r) => r.user_pseudo_id !== "222.2c");
      await syncGa4(conn, connectorId, options());
      expect(await state()).toMatchObject({ intradayDays: ["2026-11-28"] });
      // An hour later more has streamed in; each page served takes a minute and the run has two.
      intradayTables["2026-11-28"] = day28();
      pageRows = 2;
      onPage = () => {
        clock += 60_000;
      };
      clock += H;
      const readAt = new Date(clock).toISOString();
      queries = [];
      const cut = await syncGa4(conn, connectorId, options(2 * 60_000 - 1));
      expect(cut.status).toBe("partial");
      expect(tablesRead()).toEqual(["events_intraday_20261128"]);
      // Still the last whole read until this one ends.
      expect((await state()).intradayReads).toEqual([
        { day: "2026-11-28", at: new Date(START).toISOString(), bytes: 1048576 },
      ]);
      for (let i = 0; i < 20; i++)
        if ((await syncGa4(conn, connectorId, options(2 * 60_000 - 1))).status === "success") break;
      // Later pages came from the saved job: no second query.
      expect(tablesRead()).toEqual(["events_intraday_20261128"]);
      expect(await counts()).toMatchObject({ pageviews: 12, visits: 6, visitors: 6 });
      expect(await state()).toMatchObject({
        intradayDays: ["2026-11-28"],
        intradayReads: [{ day: "2026-11-28", at: readAt }],
      });
      expect(await keptReads("2026-11-28")).toBe(1);

      // The next read is cut short too, and its job's results are gone when
      // it goes on: it starts again from the start, with a new job.
      intradayTables["2026-11-28"] = day28().filter((r) => r.user_pseudo_id !== "222.2c");
      clock += H;
      queries = [];
      expect((await syncGa4(conn, connectorId, options(2 * 60_000 - 1))).status).toBe("partial");
      jobsGoneUpTo = jobCount;
      onPage = () => {};
      const out = await syncGa4(conn, connectorId, options());
      expect(out.status).toBe("success");
      expect(tablesRead()).toEqual(["events_intraday_20261128", "events_intraday_20261128"]);
      // The rows of visitor 222.2c went: the whole read no longer has them.
      expect(await counts()).toMatchObject({ visits: 5, visitors: 5 });
      expect(await keptReads("2026-11-28")).toBe(1);
      expect(await state()).toMatchObject({ intradayDays: ["2026-11-28"] });
    });

    it("makes a day still filling a totals day again when the link is removed before the day settled", async () => {
      streamingLink = true;
      intradayTables["2026-11-28"] = day28();
      await syncGa4(conn, connectorId, options());
      expect(await state()).toMatchObject({ rawDays: [["2026-11-26", "2026-11-28"]] });
      // An hour later the BigQuery link is gone.
      linkState = "gone";
      reports = [];
      clock += H;
      const out = await syncGa4(conn, connectorId, options());
      expect(out.status).toBe("success");
      expect(statsOf(out)?.ga4?.bigQuery?.removed).toBeGreaterThan(0);
      expect(await state()).toMatchObject({
        status: "no_link",
        rawDays: [["2026-11-26", "2026-11-27"]],
        intradayDays: [],
        intradayReads: [],
      });
      // Nothing of 28 November is left in the raw layer, and GA4's totals are read for it.
      const [left] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from pageviews where viewed_at >= '2026-11-28T05:00:00Z'`);
      expect(left?.n).toBe(0);
      expect(await counts()).toMatchObject({ visits: 4, visitors: 4 });
      expect(
        reports.some(
          (r) => r.dimensions.join() === "date" && r.from <= "2026-11-28" && r.to >= "2026-11-28",
        ),
      ).toBe(true);
      expect(await dataCursor()).toBe("2026-11-28T05:00:00.000Z");
      expect(connectorNotes(await connectorRow()).join(" ")).not.toMatch(/still filling/);
      // Without a ready link the check is back to every 6 hours.
      expect(await ga4Due(db, connectorId, new Date(clock + H))).toMatchObject({ bigQuery: false });
    });

    it("keeps a settled day while Daily is off, and ends its filling 48 hours after the day ended", async () => {
      streamingLink = true;
      intradayTables["2026-11-28"] = day28();
      // 01:30 on the 29th in New York: the day settled at 01:00.
      clock = Date.parse("2026-11-29T06:30:00Z");
      await syncGa4(conn, connectorId, options());
      const before = await counts();
      linkState = "daily_off";
      clock += H;
      await syncGa4(conn, connectorId, options());
      // Its last read has everything Google streamed: the day stays raw, still waiting.
      expect(await state()).toMatchObject({
        status: "daily_off",
        rawDays: [["2026-11-26", "2026-11-28"]],
        intradayDays: ["2026-11-28"],
      });
      expect(await counts()).toEqual(before);
      expect(await ga4Due(db, connectorId, new Date(clock + H))).toMatchObject({ bigQuery: false });
      // 48 hours after 28 November ended (05:00 UTC on the 29th): its read is final.
      clock = Date.parse("2026-12-01T05:00:00Z");
      await syncGa4(conn, connectorId, options());
      expect(await state()).toMatchObject({
        rawDays: [["2026-11-26", "2026-11-28"]],
        intradayDays: [],
        intradayReads: [],
      });
      expect(await counts()).toEqual(before);
      expect(connectorNotes(await connectorRow()).join(" ")).not.toMatch(/still filling/);
    });

    it("makes a day still filling a totals day again when no daily table comes 48 hours after it ended", async () => {
      streamingLink = true;
      intradayTables["2026-11-28"] = day28();
      await syncGa4(conn, connectorId, options());
      // Google deletes the intraday table before the day settled, and the
      // daily export fails: no table of the 28th is listed.
      delete intradayTables["2026-11-28"];
      clock = Date.parse("2026-11-30T12:00:00Z");
      await syncGa4(conn, connectorId, options());
      expect(await state()).toMatchObject({ intradayDays: ["2026-11-28"] });
      reports = [];
      clock = Date.parse("2026-12-01T05:00:00Z");
      await syncGa4(conn, connectorId, options());
      expect(await state()).toMatchObject({
        status: "ready",
        rawDays: [["2026-11-26", "2026-11-27"]],
        intradayDays: [],
        intradayReads: [],
      });
      const [left] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from pageviews where viewed_at >= '2026-11-28T05:00:00Z'`);
      expect(left?.n).toBe(0);
      expect(
        reports.some(
          (r) => r.dimensions.join() === "date" && r.from <= "2026-11-28" && r.to >= "2026-11-28",
        ),
      ).toBe(true);
    });

    it("makes a day still filling a totals day again when its intraday table grows past the limit", async () => {
      streamingLink = true;
      intradayTables["2026-11-28"] = day28();
      await syncGa4(conn, connectorId, options());
      dayStatus = { "2026-11-28": TOO_BIG };
      reports = [];
      clock += H;
      const out = await syncGa4(conn, connectorId, options());
      expect(statsOf(out)?.ga4?.bigQuery).toMatchObject({ tooBig: 1, removed: expect.any(Number) });
      expect(await state()).toMatchObject({
        rawDays: [["2026-11-26", "2026-11-27"]],
        intradayDays: [],
        intradayReads: [],
        tooBig: [{ day: "2026-11-28" }],
      });
      const [left] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from pageviews where viewed_at >= '2026-11-28T05:00:00Z'`);
      expect(left?.n).toBe(0);
      expect(await keptReads("2026-11-28")).toBe(0);
      expect(
        reports.some(
          (r) => r.dimensions.join() === "date" && r.from <= "2026-11-28" && r.to >= "2026-11-28",
        ),
      ).toBe(true);
    });

    it("settles a day 25 hours long (daylight saving time ends) an hour after its real end", async () => {
      // 1 November 2026 in New York runs from 04:00 UTC to 05:00 UTC on the
      // 2nd; a 24-hour day would have ended at 04:00.
      streamingLink = true;
      tables = {};
      intradayTables["2026-11-01"] = shifted(DAY_ROWS, -25, "d");
      // 05:15 UTC: an hour after a 24-hour day, but only 15 minutes after the real end.
      clock = Date.parse("2026-11-02T05:15:00Z");
      await syncGa4(conn, connectorId, options());
      expect(tablesRead("0")).toEqual(["events_intraday_20261101"]);
      queries = [];
      clock += H;
      await syncGa4(conn, connectorId, options());
      expect(tablesRead("0")).toEqual(["events_intraday_20261101"]);
      // That read started at 06:15, after 06:00: the last one.
      queries = [];
      clock += H;
      await syncGa4(conn, connectorId, options());
      expect(tablesRead("0")).toEqual([]);
      expect(await state()).toMatchObject({
        intradayDays: ["2026-11-01"],
        intradayReads: [{ day: "2026-11-01", at: "2026-11-02T06:15:00.000Z" }],
      });
    });

    it("reads nothing more often and no intraday table without the streaming export", async () => {
      await syncGa4(conn, connectorId, options());
      expect(await state()).toMatchObject({ streaming: false, intraday: [] });
      expect((await state()).intradayDays).toBeUndefined();
      expect(await ga4Due(db, connectorId, new Date(clock + H))).toMatchObject({ bigQuery: false });
    });
  });

  it("stops a BigQuery request still waiting when its share of the run is over, and GA4's reports still run", async () => {
    // The daily job is due too.
    await db.execute(
      sql`delete from sync_state where connector_id = ${connectorId} and stream = 'ga4_daily'`,
    );
    await db.execute(sql`
      update connectors set config = config || '{"firstDay": "2026-11-20"}'::jsonb
      where id = ${connectorId}`);
    hangQueries = true;
    const started = Date.now();
    // A 3 second run: BigQuery's half is 1.5 seconds of real time.
    const out = await syncGa4(conn, connectorId, options(3000));
    expect(Date.now() - started).toBeLessThan(2900);
    expect(queries).toHaveLength(1);
    expect(statsOf(out)?.ga4?.daily).toBe(true);
    expect(reports.length).toBeGreaterThan(0);
    // The copy goes on later: its plan is kept, and it is not a failure.
    expect(out.status).toBe("partial");
    expect((await state()).lastError).toBeUndefined();
    expect(await ga4Due(db, connectorId, new Date(clock))).toMatchObject({ bigQuery: true });
  });
});

describe("GA4 time zones of a day", () => {
  const change = (since?: string) => ({
    propertyChanges: [
      {
        field: "timeZone",
        from: "America/New_York",
        to: "Asia/Tokyo",
        at: "2026-11-26T20:00:00.000Z",
        day: "2026-11-26",
        ...(since ? { since } : {}),
      },
    ],
  });

  it("takes both zones on the day of a change and the day before", () => {
    const zones = (day: string) => ga4ZonesOn(change(), day, "Asia/Tokyo").sort();
    expect(zones("2026-11-24")).toEqual(["America/New_York"]);
    expect(zones("2026-11-25")).toEqual(["America/New_York", "Asia/Tokyo"]);
    expect(zones("2026-11-26")).toEqual(["America/New_York", "Asia/Tokyo"]);
    expect(zones("2026-11-27")).toEqual(["Asia/Tokyo"]);
  });

  it("takes both zones on every day since the last read before the change (a pause in syncing)", () => {
    const zones = (day: string) => ga4ZonesOn(change("2026-11-20"), day, "Asia/Tokyo").sort();
    expect(zones("2026-11-19")).toEqual(["America/New_York"]);
    for (const day of ["2026-11-20", "2026-11-22", "2026-11-25", "2026-11-26"])
      expect(zones(day)).toEqual(["America/New_York", "Asia/Tokyo"]);
    expect(zones("2026-11-27")).toEqual(["Asia/Tokyo"]);
    // A last read the same day: still the day before too.
    expect(ga4ZonesOn(change("2026-11-26"), "2026-11-25", "Asia/Tokyo").sort()).toEqual([
      "America/New_York",
      "Asia/Tokyo",
    ]);
  });
});
