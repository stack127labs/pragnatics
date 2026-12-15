import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PragnaticsError } from "@pragnatics/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BigQueryClient,
  checkBigQuery,
  dayQuery,
  lacksBatchFields,
  parseRows,
} from "./bigquery.ts";
import { translateExportRows } from "./bigquery-translate.ts";
import { Ga4Client } from "./client.ts";
import { countryCode, ISO_COUNTRIES } from "./countries.ts";
import { DAY_ROWS, DAY_SCHEMA, encodeRows } from "./fixtures/bigquery-day.ts";

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const KEY = {
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
};

describe("GA4 BigQuery export rows", () => {
  it("reads BigQuery's row format, records and lists included", () => {
    const rows = parseRows(DAY_SCHEMA, encodeRows(DAY_SCHEMA, DAY_ROWS));
    expect(rows).toEqual(DAY_ROWS);
  });

  it("reads only the columns Pragnatics uses, ordered by visit", () => {
    const q = dayQuery("123456789012", "analytics_412345678", "2026-11-26");
    expect(q).toContain("from `123456789012.analytics_412345678.events_20261126`");
    expect(q).toContain("order by user_pseudo_id, session_id, event_timestamp");
    expect(q).not.toMatch(/select \*/);
    expect(dayQuery("p", "d", "2026-11-26", false)).toContain("null as batch_page_id");
    // The streaming export's table of the day: the same columns.
    const intraday = dayQuery("p", "d", "2026-11-26", true, true);
    expect(intraday).toContain("from `p.d.events_intraday_20261126`");
    expect(intraday.replace("intraday_", "")).toBe(dayQuery("p", "d", "2026-11-26"));
    // Only Pragnatics' own error says so, never a service's text.
    expect(lacksBatchFields(new Error("Unrecognized name: batch_page_id at [1:2]"))).toBe(false);
  });

  it("names countries with ISO codes", () => {
    expect(countryCode("United States")).toBe("US");
    expect(countryCode("Türkiye")).toBe("TR");
    expect(countryCode("Turkey")).toBe("TR");
    expect(countryCode("India")).toBe("IN");
    expect(countryCode("Hong Kong")).toBe("HK");
    expect(countryCode("Côte d’Ivoire")).toBe("CI");
    expect(countryCode("Bosnia & Herzegovina")).toBe("BA");
    expect(countryCode("(not set)")).toBeNull();
    expect(countryCode("Atlantis")).toBeNull();
  });

  it("uses current ISO codes, never old or reserved ones with the same name", () => {
    expect(countryCode("United Kingdom")).toBe("GB");
    expect(countryCode("France")).toBe("FR");
    expect(countryCode("Serbia")).toBe("RS");
    expect(countryCode("Burkina Faso")).toBe("BF");
    expect(countryCode("Benin")).toBe("BJ");
    expect(countryCode("Germany")).toBe("DE");
    expect(countryCode("Russia")).toBe("RU");
    expect(countryCode("Myanmar (Burma)")).toBe("MM");
    expect(countryCode("Congo - Kinshasa")).toBe("CD");
    expect(countryCode("Timor-Leste")).toBe("TL");
    expect(countryCode("Vietnam")).toBe("VN");
    expect(countryCode("Yemen")).toBe("YE");
    expect(countryCode("Kosovo")).toBe("XK");
    // Names Node gives only to reserved codes are unknown, not a fake country.
    expect(countryCode("European Union")).toBeNull();
    expect(countryCode("Unknown Region")).toBeNull();
    expect(countryCode("Ascension Island")).toBeNull();
    expect(new Set(ISO_COUNTRIES).size).toBe(250);
    const reserved =
      "AC AN BU CP CQ CS DD DG DY EA EU EZ FX HV IC NH QO RH SU TA TP UK UN VD XA XB YD YU ZR ZZ".split(
        " ",
      );
    for (const code of reserved) expect(ISO_COUNTRIES).not.toContain(code);
    // Every code Node can name that is not in the list is an old or reserved code.
    const display = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
    const named: string[] = [];
    for (const a of "ABCDEFGHIJKLMNOPQRSTUVWXYZ")
      for (const b of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
        const code = `${a}${b}`;
        const name = display.of(code);
        if (name && name !== code && !ISO_COUNTRIES.includes(code)) named.push(code);
      }
    for (const code of named) expect(reserved).toContain(code);
    // Every name GA4 writes maps to a code of the list.
    for (const name of ["United Kingdom", "France", "Serbia", "Burkina Faso", "Benin", "Kosovo"])
      expect(ISO_COUNTRIES).toContain(countryCode(name));
  });

  it("cleans a day up into Pragnatics' visitors, visits, pageviews and events", () => {
    const { batch, skipped } = translateExportRows(DAY_ROWS, {
      keyEvents: [{ name: "ad_click", once: "event" }],
      currency: "EUR",
    });
    expect(skipped).toEqual({ noVisitor: 1, noVisit: 1, broken: 0, unknownCountries: [] });
    expect(batch.visitors).toHaveLength(2);
    expect(batch.visitors.find((v) => v.sourceVisitorId === "222.2")).toMatchObject({
      device: "mobile",
      browser: "Safari",
      os: "iOS",
      country: "TR",
      region: "Istanbul",
      language: "en-us",
    });
    expect(batch.visits.map((v) => v.sourceVisitId).sort()).toEqual(["111.1:1001", "222.2:2002"]);

    // Page views: the URL split up, UTM tags and click IDs from the visit's
    // first event, the external referrer kept and the site's own dropped.
    expect(batch.pageviews).toHaveLength(4);
    const [first, second] = batch.pageviews;
    expect(first).toMatchObject({
      sourceVisitId: "111.1:1001",
      hostname: "example.com",
      urlPath: "/shop/trail-shoe-sizes",
      urlQuery: "utm_source=newsletter&utm_medium=email&gclid=abc",
      pageTitle: "Shoe Sizes",
      referrerDomain: "google.com",
      sourceCampaign: {
        utmSource: "newsletter",
        utmMedium: "email",
        utmCampaign: "nov",
        clickIds: ["gclid"],
      },
    });
    expect(second).toMatchObject({ urlPath: "/blog", referrerDomain: null });
    // Two identical rows stay two pageviews, each with its own stable ID.
    const twins = batch.pageviews.filter((p) => p.sourceVisitId === "222.2:2002");
    expect(new Set(twins.map((p) => p.sourcePageviewId)).size).toBe(2);
    // Reading the table again gives the same IDs, events and engagement records too.
    const again = translateExportRows(DAY_ROWS, { keyEvents: [] }).batch;
    expect(again.pageviews.map((p) => p.sourcePageviewId)).toEqual(
      batch.pageviews.map((p) => p.sourcePageviewId),
    );
    expect(again.events.map((e) => e.sourceEventId)).toEqual(
      batch.events.map((e) => e.sourceEventId),
    );

    // Events: no visit bookkeeping events; properties without GA4's own keys.
    const named = batch.events.filter((e) => !e.engagementOnly);
    expect(named.map((e) => e.name)).toEqual(["scroll", "ad_click"]);
    const click = named[1];
    // ad_click has a value (0.5 USD), but it is not revenue: GA4's
    // totalRevenue counts only purchases, ad impressions and refunds.
    expect(click).toMatchObject({ isKeyEvent: true, urlPath: "/blog", hasProperties: true });
    expect(click?.revenue).toBeUndefined();
    expect(click?.properties).toEqual([
      { key: "ad_unit", value: { type: "text", value: "top" } },
      { key: "value", value: { type: "number", value: "0.5" } },
    ]);
    expect(named[0]).toMatchObject({ isKeyEvent: false });
    expect(named[0]?.properties).toEqual([
      { key: "percent_scrolled", value: { type: "number", value: "90" } },
    ]);

    // first_visit, session_start and user_engagement are engagement-only
    // records at their own times: visit time, never events. Their
    // engagement_time_msec is not added (Google sends it later, for time
    // already passed), so the visit lasts to its last activity, 40 seconds.
    const engaged = batch.events.filter((e) => e.engagementOnly);
    expect(engaged.map((e) => [e.name, e.occurredAt.toISOString()])).toEqual([
      ["first_visit", "2026-11-26T15:00:00.000Z"],
      ["session_start", "2026-11-26T15:00:00.000Z"],
      ["user_engagement", "2026-11-26T15:00:40.000Z"],
    ]);
    expect(engaged[2]).toMatchObject({ urlPath: "/blog", hasProperties: false });
    expect(engaged.some((e) => e.isKeyEvent)).toBe(false);
    const visit = batch.visits.find((v) => v.sourceVisitId === "111.1:1001");
    expect(visit?.endedAt.toISOString()).toBe("2026-11-26T15:00:40.000Z");
    expect(
      batch.visitors.find((v) => v.sourceVisitorId === "111.1")?.firstSeenAt.toISOString(),
    ).toBe("2026-11-26T15:00:00.000Z");
  });

  it("flags every event of a key event's name (once per visit is decided after writing)", () => {
    const rows = DAY_ROWS.filter((r) => r.user_pseudo_id === "111.1");
    const twice = [
      ...rows,
      { ...rows[5], event_timestamp: String(BigInt(rows[5]?.event_timestamp as string) + 1000n) },
    ] as typeof rows;
    const { batch } = translateExportRows(twice, {
      keyEvents: [{ name: "ad_click", once: "session" }],
    });
    expect(batch.events.filter((e) => e.name === "ad_click").map((e) => e.isKeyEvent)).toEqual([
      true,
      true,
    ]);
  });

  it("keeps revenue in US dollars for every revenue event, whatever currency it was sent in", () => {
    const click = DAY_ROWS[5] as (typeof DAY_ROWS)[number];
    const sent = (currency: string, value: number, usd: number) => ({
      ...click,
      event_name: "purchase",
      event_params: [
        ...(click.event_params ?? []).filter((p) => p.key !== "value"),
        {
          key: "value",
          value: {
            string_value: null,
            int_value: null,
            float_value: null,
            double_value: String(value),
          },
        },
        {
          key: "currency",
          value: { string_value: currency, int_value: null, float_value: null, double_value: null },
        },
      ],
      event_value_in_usd: String(usd),
    });
    const money = (row: ReturnType<typeof sent>, currency: string) => {
      const e = translateExportRows([row], { keyEvents: [], currency }).batch.events[0];
      return [e?.revenue, e?.currency];
    };
    expect(money(sent("eur", 10, 11.6), "EUR")).toEqual([11.6, "USD"]);
    expect(money(sent("GBP", 10, 12.7), "EUR")).toEqual([12.7, "USD"]);
    expect(money(sent("EUR", 10, 11.6), "USD")).toEqual([11.6, "USD"]);
  });

  it("counts revenue as GA4's totalRevenue: purchases and ad impressions minus refunds", () => {
    const click = DAY_ROWS[5] as (typeof DAY_ROWS)[number];
    const event = (name: string, usd: string | null, n: number) => ({
      ...click,
      event_name: name,
      event_value_in_usd: usd,
      event_timestamp: String(BigInt(click.event_timestamp as string) + BigInt(n) * 1000n),
    });
    const rows = [
      event("purchase", "40", 1),
      event("in_app_purchase", "5", 2),
      event("app_store_subscription_renew", "3", 3),
      event("ad_impression", "0.25", 4),
      event("refund", "10", 5),
      // A refund sent as a negative value still takes money away.
      event("app_store_refund", "-2", 6),
      // A lead's value is not revenue (GA4's totalRevenue leaves it out).
      event("generate_lead", "100", 7),
      event("ad_click", "0.5", 8),
      // A name that is also an object key is no revenue event.
      event("constructor", "7", 9),
      event("purchase", null, 10),
    ];
    const events = translateExportRows(rows, { keyEvents: [] }).batch.events;
    expect(events.map((e) => [e.name, e.revenue ?? null])).toEqual([
      ["purchase", 40],
      ["in_app_purchase", 5],
      ["app_store_subscription_renew", 3],
      ["ad_impression", 0.25],
      ["refund", -10],
      ["app_store_refund", -2],
      ["generate_lead", null],
      ["ad_click", null],
      ["constructor", null],
      ["purchase", null],
    ]);
    const total = events.reduce((n, e) => n + (e.revenue ?? 0), 0);
    expect(total).toBeCloseTo(36.25);
  });

  it("keeps click IDs GA4 reports apart from the page URL", () => {
    const row = {
      ...(DAY_ROWS[8] as (typeof DAY_ROWS)[number]),
      dclid: "xyz",
    };
    const [view] = translateExportRows([row], { keyEvents: [] }).batch.pageviews;
    expect(view?.urlQuery).toBeNull();
    expect(view?.sourceCampaign).toEqual({
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      utmTerm: null,
      clickIds: ["dclid"],
    });
  });
});

// ---------------------------------------------------------------------------
// The link check, against a local Admin API and BigQuery
// ---------------------------------------------------------------------------

type Reply = { status: number; body: unknown };
let server: Server;
let base = "";
let routes: (path: string) => Reply | undefined = () => undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const send = (r: Reply) => {
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(JSON.stringify(r.body));
      };
      if (path === "/token")
        return send({ status: 200, body: { access_token: "t", expires_in: 3599 } });
      send(routes(path) ?? { status: 404, body: { error: { code: 404, message: "Not found" } } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("GA4 BigQuery link check", () => {
  const LINKS = "/v1alpha/properties/412345678/bigQueryLinks";
  const DATASET = "/bigquery/v2/projects/123456789012/datasets/analytics_412345678";
  const link = (daily: boolean, streaming?: boolean) => ({
    status: 200,
    body: {
      bigqueryLinks: [
        {
          project: "projects/123456789012",
          dailyExportEnabled: daily,
          ...(streaming === undefined ? {} : { streamingExportEnabled: streaming }),
          datasetLocation: "US",
        },
      ],
    },
  });
  const listing = (tableIds: string[]) => ({
    status: 200,
    body: { tables: tableIds.map((tableId) => ({ tableReference: { tableId } })) },
  });
  const check = () =>
    checkBigQuery(
      new Ga4Client({
        key: KEY,
        adminUrl: base,
        dataUrl: base,
        tokenUrl: `${base}/token`,
        spacingMs: 0,
        retryMs: 0,
      }),
      new BigQueryClient({ key: KEY, apiUrl: base, tokenUrl: `${base}/token`, retryMs: 0 }),
      "412345678",
      new Date("2026-11-25T12:00:00Z"),
    );

  beforeEach(() => {
    routes = () => undefined;
  });

  it("says when the property has no link", async () => {
    routes = (p) => (p === LINKS ? { status: 200, body: {} } : undefined);
    expect(await check()).toMatchObject({
      status: "no_link",
      message: expect.stringMatching(/BigQuery links/),
    });
  });

  it("says when the daily export is off", async () => {
    routes = (p) => (p === LINKS ? link(false) : undefined);
    expect(await check()).toMatchObject({ status: "daily_off", project: "123456789012" });
  });

  it("names the roles when the key cannot read the dataset", async () => {
    routes = (p) =>
      p === LINKS
        ? link(true)
        : p === DATASET
          ? {
              status: 403,
              body: {
                error: {
                  code: 403,
                  message: "Access Denied: Dataset 123456789012:analytics_412345678 private-12345",
                  errors: [{ message: "private-12345", domain: "global", reason: "accessDenied" }],
                  status: "PERMISSION_DENIED",
                },
              },
            }
          : undefined;
    const found = await check();
    expect(found.status).toBe("no_access");
    expect(found.message).toMatch(/BigQuery Data Viewer and BigQuery Job User/);
    expect(found.message).toContain(KEY.client_email);
    // Google's fixed codes only, never its message.
    expect(found.message).toMatch(/HTTP 403 (PERMISSION_DENIED )?accessDenied/);
    expect(found.message).not.toContain("private-12345");
    expect(found.message).not.toContain("Access Denied");
  });

  it("says when Google has not created the dataset or a day table yet", async () => {
    routes = (p) => (p === LINKS ? link(true) : undefined);
    expect(await check()).toMatchObject({ status: "pending", dataset: "analytics_412345678" });
    routes = (p) =>
      p === LINKS
        ? link(true)
        : p === DATASET
          ? { status: 200, body: { location: "US" } }
          : p === `${DATASET}/tables`
            ? listing(["pseudonymous_users_20261126"])
            : undefined;
    expect(await check()).toMatchObject({ status: "pending", streaming: false });
  });

  it("reads intraday tables when the streaming export is on, before any day table", async () => {
    routes = (p) =>
      p === LINKS
        ? link(true)
        : p === DATASET
          ? { status: 200, body: { location: "US" } }
          : p === `${DATASET}/tables`
            ? listing(["events_intraday_20261126", "events_intraday_20261125"])
            : undefined;
    const found = await check();
    // Intraday tables found: streaming is on, whatever the link says.
    expect(found).toMatchObject({
      status: "ready",
      streaming: true,
      intraday: ["2026-11-25", "2026-11-26"],
      days: [],
    });
    expect(found.tables).toBeUndefined();
    expect(found.message).toMatch(/2 intraday table/);
  });

  it("detects the streaming export from the link and from intraday tables", async () => {
    const tablesOf = (ids: string[], streaming?: boolean) => (p: string) =>
      p === LINKS
        ? link(true, streaming)
        : p === DATASET
          ? { status: 200, body: { location: "US" } }
          : p === `${DATASET}/tables`
            ? listing(ids)
            : undefined;
    // The link says so, no intraday table yet.
    routes = tablesOf(["events_20261126"], true);
    expect(await check()).toMatchObject({ status: "ready", streaming: true, intraday: [] });
    // The link does not say, but the dataset has an intraday table.
    routes = tablesOf(["events_20261126", "events_intraday_20261127"]);
    expect(await check()).toMatchObject({
      streaming: true,
      intraday: ["2026-11-27"],
      days: ["2026-11-26"],
    });
    // Neither: no streaming, as before.
    routes = tablesOf(["events_20261126"], false);
    const plain = await check();
    expect(plain).toMatchObject({ status: "ready", streaming: false, intraday: [] });
    expect(plain.message).not.toMatch(/intraday|streaming/);
  });

  it("finds the day tables of a ready export", async () => {
    routes = (p) =>
      p === LINKS
        ? link(true)
        : p === DATASET
          ? { status: 200, body: { location: "US" } }
          : p === `${DATASET}/tables`
            ? {
                status: 200,
                body: {
                  tables: ["events_20261127", "events_20261126", "pseudonymous_users_20261126"].map(
                    (tableId) => ({ tableReference: { tableId } }),
                  ),
                },
              }
            : undefined;
    expect(await check()).toMatchObject({
      status: "ready",
      location: "US",
      tables: { first: "2026-11-26", last: "2026-11-27", count: 2 },
      days: ["2026-11-26", "2026-11-27"],
    });
  });

  it("keeps only Google's reason code when a query job fails", async () => {
    routes = (p) =>
      p === "/bigquery/v2/projects/p1/queries"
        ? {
            status: 200,
            body: { jobReference: { jobId: "j1", location: "US" }, jobComplete: false },
          }
        : p === "/bigquery/v2/projects/p1/queries/j1"
          ? {
              status: 200,
              body: {
                errors: [{ reason: "invalidQuery", message: "Unrecognized name: private-12345" }],
              },
            }
          : undefined;
    const client = new BigQueryClient({
      key: KEY,
      apiUrl: base,
      tokenUrl: `${base}/token`,
      retryMs: 0,
    });
    const error = (await client.query("p1", "US", "select 1").catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(PragnaticsError);
    expect(error.message).toBe("BigQuery query failed (invalidQuery)");
  });

  it("says other for a reason code Pragnatics does not know", async () => {
    routes = (p) =>
      p === "/bigquery/v2/projects/p1/queries"
        ? {
            status: 200,
            body: { jobReference: { jobId: "j1", location: "US" }, jobComplete: false },
          }
        : p === "/bigquery/v2/projects/p1/queries/j1"
          ? { status: 200, body: { errors: [{ reason: "privateMarker", message: "x" }] } }
          : undefined;
    const client = new BigQueryClient({ key: KEY, apiUrl: base, tokenUrl: `${base}/token` });
    const error = (await client.query("p1", "US", "select 1").catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("BigQuery query failed (other)");
  });

  it("keeps only known Google codes in an HTTP failure", async () => {
    routes = (p) =>
      p === "/bigquery/v2/projects/p1/queries"
        ? {
            status: 403,
            body: {
              error: {
                code: 403,
                message: "private-12345",
                errors: [{ reason: "privateMarker", message: "private-12345" }],
                status: "PRIVATE_STATUS",
              },
            },
          }
        : undefined;
    const client = new BigQueryClient({ key: KEY, apiUrl: base, tokenUrl: `${base}/token` });
    const error = (await client.query("p1", "US", "select 1").catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("BigQuery jobs.query failed: HTTP 403");
  });

  it("tells a table without batch fields apart, without Google's text", async () => {
    const noBatch = "Unrecognized name: batch_page_id at [21:22] private-12345";
    const client = new BigQueryClient({ key: KEY, apiUrl: base, tokenUrl: `${base}/token` });
    // The query itself refused (HTTP 400).
    routes = (p) =>
      p === "/bigquery/v2/projects/p1/queries"
        ? {
            status: 400,
            body: {
              error: {
                code: 400,
                message: noBatch,
                errors: [{ reason: "invalidQuery", message: noBatch }],
                status: "INVALID_ARGUMENT",
              },
            },
          }
        : undefined;
    const refused = (await client.query("p1", "US", "select 1").catch((e: unknown) => e)) as Error;
    expect(lacksBatchFields(refused)).toBe(true);
    expect(refused).toBeInstanceOf(PragnaticsError);
    expect(refused.message).not.toMatch(/Unrecognized|private-12345/);
    // The job failed while Pragnatics waited for it.
    routes = (p) =>
      p === "/bigquery/v2/projects/p1/queries"
        ? {
            status: 200,
            body: { jobReference: { jobId: "j1", location: "US" }, jobComplete: false },
          }
        : p === "/bigquery/v2/projects/p1/queries/j1"
          ? { status: 200, body: { errors: [{ reason: "invalidQuery", message: noBatch }] } }
          : undefined;
    const failed = (await client.query("p1", "US", "select 1").catch((e: unknown) => e)) as Error;
    expect(lacksBatchFields(failed)).toBe(true);
    expect(failed.message).not.toMatch(/Unrecognized|private-12345/);
  });

  it("never names a field from the answer in a schema error", () => {
    expect(() =>
      parseRows([{ name: "private-12345", type: "STRING" }], [{ f: [{ v: 1 }] }]),
    ).toThrow(/^BigQuery's answer has a value that is not text$/);
  });

  it("says what failed when the Admin API refuses the link list", async () => {
    routes = (p) =>
      p === LINKS
        ? {
            status: 400,
            body: { error: { code: 400, message: "Google Analytics Admin API has not been used" } },
          }
        : undefined;
    expect(await check()).toMatchObject({
      status: "error",
      message: expect.stringMatching(/Admin API/),
    });
  });

  it("stores only the status and known codes when the Admin API refuses", async () => {
    routes = (p) =>
      p === LINKS
        ? {
            status: 403,
            body: {
              error: {
                code: 403,
                message: "denied private-12345",
                errors: [{ reason: "privateMarker", message: "private-12345" }],
                status: "PERMISSION_DENIED",
              },
            },
          }
        : undefined;
    const found = await check();
    expect(found.status).toBe("error");
    expect(found.message).toContain("(GA4 Admin API v1alpha): HTTP 403.");
    expect(found.message).not.toMatch(/private-12345|privateMarker|denied/);
  });
});
