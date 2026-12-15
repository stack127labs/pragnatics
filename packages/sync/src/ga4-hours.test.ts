import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Ga4Client,
  ga4HourPieces,
  ga4MinuteFilter,
  type ServiceAccountKey,
} from "@pragnatics/connectors";
import { encryptSecret } from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  type Database,
  linkConnector,
  resetDatabase,
  schema,
} from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { syncGa4 } from "./ga4.ts";
import { cutMinutes, dayHours, pieceOf, wallClock, zonesDiffer } from "./ga4-hours.ts";
import { aheadRanges, hourFilter } from "./ga4-range-visitors.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const PROPERTY = "424242";
const NEW_YORK = "America/New_York";
const KOLKATA = "Asia/Kolkata";

/** A throwaway key made for the test; never a real one. */
const KEY = {
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
};

const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

describe("hours of a GA4 property's days", () => {
  it("knows each hour's length on days the clocks change", () => {
    // New York: 8 March 2026 skips 02:00, 1 November 2026 repeats 01:00.
    const spring = dayHours("2026-03-08", NEW_YORK);
    expect(spring[2]).toEqual({ at: Date.parse("2026-03-08T07:00:00Z"), minutes: 0 });
    expect(spring.reduce((n, h) => n + h.minutes, 0)).toBe(23 * 60);
    const fall = dayHours("2026-11-01", NEW_YORK);
    expect(fall[1]).toEqual({ at: Date.parse("2026-11-01T05:00:00Z"), minutes: 120 });
    expect(fall.reduce((n, h) => n + h.minutes, 0)).toBe(25 * 60);
  });

  it("knows the pieces of hours on days a clock moves by 30 minutes (Lord Howe Island)", () => {
    // 4 October 2026, 02:00 becomes 02:30 (UTC+10:30 to UTC+11): hour 2 is
    // 02:30 to 03:00, 30 minutes from 15:30 UTC on the 3rd.
    const tz = "Australia/Lord_Howe";
    const hours = dayHours("2026-10-04", tz);
    expect(hours[2]).toEqual({ at: Date.parse("2026-10-03T15:30:00Z"), minutes: 30 });
    expect(hours.reduce((n, h) => n + h.minutes, 0)).toBe(23.5 * 60);
    // A 30-minute cut: minutes 00 to 29 of hour 2 never happen; 30 to 59 are all of it.
    expect(pieceOf("2026-10-04", 2, [0, 30], tz)).toEqual({
      at: Date.parse("2026-10-03T15:30:00Z"),
      minutes: 0,
    });
    expect(pieceOf("2026-10-04", 2, [30, 60], tz)).toEqual({
      at: Date.parse("2026-10-03T15:30:00Z"),
      minutes: 30,
    });
    // An ordinary hour: two halves.
    expect(pieceOf("2026-10-04", 5, [30, 60], tz)).toEqual({
      at: Date.parse("2026-10-03T18:30:00Z"),
      minutes: 30,
    });
    // 5 April 2026, 02:00 goes back to 01:30: hour 1 is 90 minutes, its
    // minutes 30 to 59 happen twice (one piece of 60 minutes).
    const back = dayHours("2026-04-05", tz);
    expect(back[1]?.minutes).toBe(90);
    expect(pieceOf("2026-04-05", 1, [30, 60], tz).minutes).toBe(60);
    expect(pieceOf("2026-04-05", 1, [0, 30], tz).minutes).toBe(30);
  });

  it("knows an hour that starts at 03:45 (the Chatham Islands' clock change)", () => {
    // 27 September 2026, 02:45 becomes 03:45 (UTC+12:45 to UTC+13:45): hour 2
    // is 02:00 to 02:45, and hour 3 is 03:45 to 04:00, which exists.
    const tz = "Pacific/Chatham";
    const hours = dayHours("2026-09-27", tz);
    const h2 = Date.parse("2026-09-26T13:15:00Z");
    expect(hours[2]).toEqual({ at: h2, minutes: 45 });
    expect(hours[3]).toEqual({ at: h2 + 45 * 60_000, minutes: 15 });
    expect(wallClock("2026-09-27", 3, tz)).toBe(h2 + 45 * 60_000);
    expect(hours.reduce((n, h) => n + h.minutes, 0)).toBe(23 * 60);
    // A 45-minute cut: hour 3's minutes 45 to 59 are all of it.
    expect(pieceOf("2026-09-27", 3, [45, 60], tz)).toEqual({ at: h2 + 45 * 60_000, minutes: 15 });
    expect(pieceOf("2026-09-27", 3, [0, 45], tz).minutes).toBe(0);
    expect(pieceOf("2026-09-27", 2, [0, 45], tz)).toEqual({ at: h2, minutes: 45 });
    expect(pieceOf("2026-09-27", 2, [45, 60], tz).minutes).toBe(0);
  });

  it("tells when a linked project's time zone is not the property's", () => {
    const at = new Date("2026-11-01T00:00:00Z");
    expect(zonesDiffer(NEW_YORK, [NEW_YORK], at)).toBe(false);
    expect(zonesDiffer(NEW_YORK, ["America/Toronto"], at)).toBe(false);
    expect(zonesDiffer(NEW_YORK, [NEW_YORK, KOLKATA], at)).toBe(true);
    // Whole hours apart still cut days (no pieces, but every kind is needed).
    expect(zonesDiffer(NEW_YORK, ["Europe/London"], at)).toBe(true);
    expect(zonesDiffer(NEW_YORK, [], at)).toBe(false);
    // Same offsets on most days, but Israel's summer time starts two days
    // before Greece's: those days' midnights differ.
    expect(zonesDiffer("Europe/Athens", ["Asia/Jerusalem"], at)).toBe(true);
    // Volgograd was an hour ahead of Moscow until December 2020: only a
    // history reaching back that far differs.
    expect(zonesDiffer("Europe/Moscow", ["Europe/Volgograd"], at, "2020-06-01")).toBe(true);
    expect(zonesDiffer("Europe/Moscow", ["Europe/Volgograd"], at, "2025-01-01")).toBe(false);
    // A property whose zone changed: days before the change are in the old zone.
    const zoneOn = (day: string) => (day < "2026-03-01" ? KOLKATA : NEW_YORK);
    expect(zonesDiffer(zoneOn, [NEW_YORK], at, "2026-01-01")).toBe(true);
    expect(cutMinutes(zoneOn, [NEW_YORK], at, "2026-01-01")).toEqual([30]);
    expect(zonesDiffer(zoneOn, [NEW_YORK], at, "2026-03-01")).toBe(false);
  });

  it("cuts hours where a linked project's midnight falls: 30 and 45 minutes", () => {
    expect(cutMinutes(NEW_YORK, [KOLKATA], new Date("2026-11-01T00:00:00Z"))).toEqual([30]);
    expect(
      cutMinutes("UTC", ["Asia/Kathmandu", KOLKATA], new Date("2026-11-01T00:00:00Z")),
    ).toEqual([30, 45]);
    expect(
      cutMinutes(NEW_YORK, ["Europe/London", NEW_YORK], new Date("2026-11-01T00:00:00Z")),
    ).toEqual([]);
    expect(ga4HourPieces([45, 30])).toEqual([
      [0, 30],
      [30, 45],
      [45, 60],
    ]);
    expect(ga4MinuteFilter([0, 60])).toBeNull();
    // GA4 writes minutes without a leading zero ("5"): every minute of the piece is asked that way.
    const first = ga4MinuteFilter([0, 30]) as { filter: { inListFilter: { values: string[] } } };
    for (let m = 0; m < 30; m++) expect(first.filter.inListFilter.values).toContain(String(m));
    expect(ga4MinuteFilter([45, 60])).toMatchObject({
      filter: {
        fieldName: "minute",
        inListFilter: { values: expect.arrayContaining(["45", "59"]) },
      },
    });
  });
});

describe("asking GA4 for exact hours (hourFilter)", () => {
  const zoneOn = (tz: string) => () => tz;
  type F = {
    notExpression: {
      orGroup: {
        expressions: { filter: { fieldName: string; inListFilter: { values: string[] } } }[];
      };
    };
  };
  type One = F["notExpression"]["orGroup"]["expressions"][number];
  const lists = (f: unknown) => {
    const not = (f as { notExpression: { orGroup?: { expressions: One[] } } & Partial<One> })
      .notExpression;
    const list = not.orGroup ? not.orGroup.expressions : [not as One];
    return Object.fromEntries(list.map((e) => [e.filter.fieldName, e.filter.inListFilter.values]));
  };

  it("leaves out the hours and minutes outside India's day, in New York's days", () => {
    // India's 21 November: 20 Nov 18:30 UTC (13:30 New York) to 21 Nov 18:30 UTC (13:30 New York).
    const f = hourFilter(
      "2026-11-20",
      "2026-11-22",
      { from: "2026-11-20T18:30:00.000Z", to: "2026-11-21T18:30:00.000Z" },
      zoneOn(NEW_YORK),
    );
    const l = lists(f);
    // Whole hours 00 to 12 of the 20th and 14 to 23 of the 21st; minutes 00 to 29 of
    // the 20th's 13:00 and 30 to 59 of the 21st's 13:00.
    expect(l.dateHour).toEqual([
      ...Array.from({ length: 13 }, (_, h) => `20261120${String(h).padStart(2, "0")}`),
      ...Array.from({ length: 10 }, (_, h) => `20261121${String(h + 14).padStart(2, "0")}`),
    ]);
    expect(l.dateHourMinute).toEqual([
      ...Array.from({ length: 30 }, (_, m) => `2026112013${String(m).padStart(2, "0")}`),
      ...Array.from({ length: 30 }, (_, m) => `2026112113${String(m + 30).padStart(2, "0")}`),
    ]);
  });

  it("cuts at 45 minutes past (Kathmandu) and is nothing for whole days", () => {
    const f = hourFilter(
      "2026-11-21",
      "2026-11-22",
      { from: "2026-11-21T00:00:00.000Z", to: "2026-11-21T18:15:00.000Z" },
      zoneOn("UTC"),
    );
    const l = lists(f);
    expect(l.dateHourMinute).toEqual(
      Array.from({ length: 45 }, (_, m) => `2026112118${String(m + 15).padStart(2, "0")}`),
    );
    expect(l.dateHour).toEqual(
      Array.from({ length: 5 }, (_, h) => `20261121${String(h + 19).padStart(2, "0")}`),
    );
    expect(
      hourFilter(
        "2026-11-21",
        "2026-11-22",
        { from: "2026-11-21T00:00:00.000Z", to: "2026-11-22T00:00:00.000Z" },
        zoneOn("UTC"),
      ),
    ).toBeNull();
  });

  it("names a day the clocks go back by its own hours", () => {
    // New York's 1 November is 25 hours: 04:00 UTC to 05:00 UTC the next day.
    // India's 1 November ends at 31 Oct... the window here: 1 Nov 00:00 to 06:00 UTC.
    const f = hourFilter(
      "2026-11-01",
      "2026-11-02",
      { from: "2026-11-01T04:00:00.000Z", to: "2026-11-01T06:00:00.000Z" },
      zoneOn(NEW_YORK),
    );
    // Left out: 06:00 UTC (01:00 EST, the repeated hour's second copy) to the end.
    // 01 is one dateHour for both copies, so it is left out whole.
    expect(lists(f).dateHour?.[0]).toBe("2026110101");
    expect(lists(f).dateHour).toHaveLength(23);
  });

  it("refuses hours outside the asked days", () => {
    expect(() =>
      hourFilter(
        "2026-11-21",
        "2026-11-22",
        { from: "2026-11-23T00:00:00.000Z", to: "2026-11-24T00:00:00.000Z" },
        zoneOn("UTC"),
      ),
    ).toThrow(/not inside/);
  });

  it("asks a project in another zone its own days ahead, as windows", () => {
    const now = new Date("2026-11-24T12:00:00Z");
    const ranges = aheadRanges([NEW_YORK, KOLKATA], now, "2026-01-01", [], {
      propertyTz: NEW_YORK,
      zoneOn: () => NEW_YORK,
    });
    const india = ranges.filter((r) => r.window);
    expect(india.length).toBeGreaterThan(0);
    // India's last 7 days (18 to 24 November): New York's 17th 13:30 to 24th 13:30.
    expect(india).toContainEqual({
      start: "2026-11-17",
      end: "2026-11-25",
      window: { from: "2026-11-17T18:30:00.000Z", to: "2026-11-24T18:30:00.000Z" },
      // Asked as India's dates in New York's whole days when the hours come back incomplete.
      plain: { start: "2026-11-18", end: "2026-11-25" },
    });
    // New York's own presets stay whole days.
    expect(
      ranges.some((r) => !r.window && r.start === "2026-11-18" && r.end === "2026-11-25"),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// A local GA4 whose numbers are minutes: each hour of a New York day has as
// many of every number as it has minutes (asked with a minute filter, only
// those minutes), and a day as many as all its hours. So a day equals the
// sum of its hours exactly when every hour and piece is read once.
// ---------------------------------------------------------------------------

let server: Server;
let base = "";
let today = "2026-11-02";
const FIRST = "2026-10-28";
let calls: { dims: string[]; from: string; to: string; minutes: string[] | null }[] = [];
let failAfter = Number.POSITIVE_INFINITY;
/** GA4 answers hourly reports with no rows for days before this (as it does live for older days). */
let hoursFrom = "";
/** Stops (429) the first hour report this says yes to, once. */
let failWhen: ((b: Body) => boolean) | null = null;

type Body = {
  dateRanges: { startDate: string; endDate: string }[];
  dimensions?: { name: string }[];
  metrics: { name: string }[];
  limit: number;
  offset?: number;
  dimensionFilter?: unknown;
};

const days = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from < FIRST ? FIRST : from; d <= to && d <= today; d = addDays(d, 1)) out.push(d);
  return out;
};
const ga4Day = (d: string) => d.replaceAll("-", "");
const VALUES: Record<string, string> = {
  pagePath: "/a",
  landingPage: "/a",
  pageTitle: "A",
  countryId: "IN",
  region: "Delhi",
  city: "New Delhi",
  deviceCategory: "mobile",
  browser: "Chrome",
  operatingSystem: "Android",
  sessionSource: "google",
  sessionMedium: "organic",
  sessionCampaignName: "(organic)",
  sessionDefaultChannelGroup: "Organic Search",
  eventName: "ad_click",
};

/** The minutes a filter keeps (inListFilter on `minute`), or null for every minute. */
function minutesOf(f: unknown): string[] | null {
  if (!f || typeof f !== "object") return null;
  const x = f as Record<string, unknown>;
  const inner = x.filter as { fieldName?: string; inListFilter?: { values: string[] } } | undefined;
  if (inner?.fieldName === "minute") return inner.inListFilter?.values ?? null;
  for (const k of ["andGroup", "orGroup"]) {
    const g = x[k] as { expressions?: unknown[] } | undefined;
    for (const e of g?.expressions ?? []) {
      const m = minutesOf(e);
      if (m) return m;
    }
  }
  return null;
}

function rowsOf(b: Body): [string[], number[]][] {
  const dims = (b.dimensions ?? []).map((d) => d.name);
  const n = b.metrics.length;
  const range = b.dateRanges[0] as { startDate: string; endDate: string };
  const rest = dims.slice(1).map((d) => VALUES[d] ?? "x");
  if (dims[0] === "dateHour") {
    const keep = minutesOf(b.dimensionFilter);
    // GA4's own `minute` values are "0" to "59", no leading zero (checked on a
    // live property): only those spellings match, as at GA4.
    const real = keep
      ? new Set(keep.filter((v) => String(Number(v)) === v && Number(v) < 60))
      : null;
    const share = real ? real.size / 60 : 1;
    return days(range.startDate, range.endDate)
      .filter((d) => d >= hoursFrom)
      .flatMap((d) =>
        dayHours(d, NEW_YORK).flatMap((h, i): [string[], number[]][] =>
          h.minutes
            ? [
                [
                  [`${ga4Day(d)}${String(i).padStart(2, "0")}`, ...rest],
                  Array(n).fill(h.minutes * share),
                ],
              ]
            : [],
        ),
      );
  }
  if (dims[0] === "date")
    return days(range.startDate, range.endDate).map((d) => [
      [ga4Day(d), ...rest],
      Array(n).fill(dayHours(d, NEW_YORK).reduce((s, h) => s + h.minutes, 0)),
    ]);
  if (dims[0] === "yearMonth")
    return [...new Set(days(range.startDate, range.endDate).map((d) => d.slice(0, 7)))].map((m) => [
      [m.replace("-", ""), ...rest],
      Array(n).fill(5),
    ]);
  if (dims[0] === "isoYearIsoWeek") return [[["202644", ...rest], Array(n).fill(5)]];
  return [[[], Array(n).fill(5)]];
}

function report(b: Body) {
  const dims = (b.dimensions ?? []).map((d) => d.name);
  const metrics = b.metrics.map((m) => m.name);
  const range = b.dateRanges[0] as { startDate: string; endDate: string };
  // The property's first day.
  if (b.limit === 1 && dims.join() === "date" && metrics.join() === "sessions")
    return {
      dimensionHeaders: [{ name: "date" }],
      metricHeaders: [{ name: "sessions" }],
      rows: [{ dimensionValues: [{ value: ga4Day(FIRST) }], metricValues: [{ value: "7" }] }],
      rowCount: 9,
    };
  calls.push({
    dims,
    from: range.startDate,
    to: range.endDate,
    minutes: minutesOf(b.dimensionFilter),
  });
  const all = rowsOf(b);
  const offset = b.offset ?? 0;
  const rows = all.slice(offset, offset + Math.min(b.limit, 40));
  return {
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
    metadata: { timeZone: NEW_YORK, currencyCode: "USD" },
    propertyQuota: {
      tokensPerDay: { consumed: 1, remaining: 150_000 },
      tokensPerHour: { consumed: 1, remaining: 39_000 },
      tokensPerProjectPerHour: { consumed: 1, remaining: 13_000 },
    },
  };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (path === "/token") return send(200, { access_token: "test-token", expires_in: 3599 });
      if (path !== `/v1beta/properties/${PROPERTY}:runReport`) return send(404, {});
      const body = JSON.parse(text || "{}") as Body;
      // A token stop after some hour reports (the back-fill resumes from its place).
      if ((body.dimensions ?? [])[0]?.name === "dateHour" && failAfter-- <= 0)
        return send(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "tokens" } });
      if ((body.dimensions ?? [])[0]?.name === "dateHour" && failWhen?.(body)) {
        failWhen = null;
        return send(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "tokens" } });
      }
      send(200, report(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe.skipIf(!url)("GA4 hours sync", () => {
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

  // 2 November 2026, 10:00 in New York (the day after the clocks went back).
  const START = Date.parse("2026-11-02T15:00:00Z");

  const options = () => ({
    trigger: "manual" as const,
    secretKey,
    deadline: new Date(clock + 3_600_000),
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

  let projectId = "";
  async function setUp(timeZone: string) {
    calls = [];
    failAfter = Number.POSITIVE_INFINITY;
    failWhen = null;
    hoursFrom = "";
    clock = START;
    today = "2026-11-02";
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Example", timeZone })
      .returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(
      db,
      project?.id as string,
      {
        type: "ga4",
        name: "Example GA4",
        sourceKey: PROPERTY,
        config: { propertyId: PROPERTY, timeZone: NEW_YORK, splitLimit: 0 },
        hostnames: ["example.com"],
      },
      encryptSecret(JSON.stringify(KEY), secretKey),
    );
    connectorId = connector.id;
    void linkConnector;
  }
  beforeEach(() => setUp(KOLKATA));

  /** Each day's site pageviews: the day's own, and its hours added up. */
  async function sums() {
    const daysRows = await db
      .select({ date: schema.totalsDays.date, pageviews: schema.totalsDays.pageviews })
      .from(schema.totalsDays)
      .where(eq(schema.totalsDays.connectorId, connectorId));
    const hours = await db.execute<{ date: string; pageviews: number; pieces: number }>(sql`
      select date::text as date, sum(pageviews)::int as pageviews, count(*)::int as pieces
      from totals_hours where connector_id = ${connectorId} and kind = 'site' group by 1 order by 1`);
    return {
      days: Object.fromEntries(daysRows.map((r) => [r.date, r.pageviews])),
      hours: Object.fromEntries(hours.map((r) => [r.date, r.pageviews])),
      pieces: Object.fromEntries(hours.map((r) => [r.date, r.pieces])),
    };
  }

  it("reads every day's hours in pieces cut at India's midnight, and they add up to the day", async () => {
    const out = await syncGa4(conn, connectorId, options());
    expect(out.status).toBe("success");
    const s = await sums();
    expect(Object.keys(s.hours)).toEqual(days(FIRST, today));
    for (const d of days(FIRST, today)) expect(s.hours[d]).toBe(s.days[d]);
    // The day the clocks went back: 25 hours, its repeated 01:00 one GA4 hour of 120 minutes.
    expect(s.days["2026-11-01"]).toBe(25 * 60);
    // Each of GA4's hours in two pieces: minutes 0 to 29 and 30 to 59 (GA4 writes "0", not "00";
    // the first piece also asks "00" to "09", which match nothing at GA4).
    expect(s.pieces["2026-10-30"]).toBe(48);
    const pieceAsks = calls.filter((c) => c.dims[0] === "dateHour" && c.minutes);
    expect(
      pieceAsks.some(
        (c) => c.minutes?.includes("0") && c.minutes.includes("29") && !c.minutes.includes("30"),
      ),
    ).toBe(true);
    expect(pieceAsks.some((c) => c.minutes?.[0] === "30" && c.minutes.length === 30)).toBe(true);
    // Every kind's hours, and every day marked complete.
    const kinds = await db.execute<{ kind: string; n: number }>(sql`
      select kind, count(distinct date)::int as n from totals_hours
      where connector_id = ${connectorId} group by 1 order by 1`);
    expect(kinds.map((k) => k.kind)).toEqual([
      "entry_page",
      "event",
      "page",
      "place",
      "site",
      "tech",
      "traffic",
    ]);
    const state = await db
      .select({ start: schema.totalsDayState.start })
      .from(schema.totalsDayState)
      .where(
        and(
          eq(schema.totalsDayState.connectorId, connectorId),
          eq(schema.totalsDayState.kind, "hours:site"),
          eq(schema.totalsDayState.complete, true),
        ),
      );
    expect(state.map((r) => r.start).sort()).toEqual(days(FIRST, today));
    const cursors = await db
      .select({ stream: schema.syncState.stream })
      .from(schema.syncState)
      .where(eq(schema.syncState.connectorId, connectorId));
    // The back-fill is done (the today job starts once the first day is known: next run).
    expect(cursors.map((c) => c.stream)).toContain("ga4_hours");
  });

  it("never marks a day's hours complete when GA4 sends none for a day with numbers", async () => {
    // GA4 answers the hourly reports with nothing before 31 October.
    hoursFrom = "2026-10-31";
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    const complete = async (kind: string) =>
      (
        await db
          .select({ start: schema.totalsDayState.start })
          .from(schema.totalsDayState)
          .where(
            and(
              eq(schema.totalsDayState.connectorId, connectorId),
              eq(schema.totalsDayState.kind, kind),
              eq(schema.totalsDayState.complete, true),
            ),
          )
      )
        .map((r) => r.start)
        .sort();
    expect(await complete("hours:site")).toEqual(days("2026-10-31", today));
    expect(await complete("hours:page")).toEqual(days("2026-10-31", today));
    // The older days keep their daily rows, and no hours.
    const s = await sums();
    expect(s.days[FIRST]).toBeGreaterThan(0);
    expect(s.hours[FIRST]).toBeUndefined();
  });

  it("reads today's hours again every 15 minutes, and nothing else of older days", async () => {
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    calls = [];
    clock += 16 * 60_000;
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    const hourAsks = calls.filter((c) => c.dims[0] === "dateHour");
    expect(hourAsks.length).toBeGreaterThan(0);
    // Yesterday and today only.
    expect(new Set(hourAsks.map((c) => `${c.from}..${c.to}`))).toEqual(
      new Set(["2026-11-01..2026-11-02"]),
    );
    // The day totals of yesterday and today again, nothing older.
    const daily = calls.filter((c) => c.dims.join() === "date");
    expect(daily.every((c) => c.from >= "2026-11-01")).toBe(true);
    const s = await sums();
    expect(s.hours[today]).toBe(s.days[today]);
  });

  it("asks GA4 ahead after each today job for the presets that hold its days only", async () => {
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    const run = async () => {
      calls = [];
      clock += 16 * 60_000;
      const out = await syncGa4(conn, connectorId, options());
      expect(out.status).toBe("success");
      return out.status === "success" ? out.stats.ga4 : undefined;
    };
    const ranges = () =>
      db
        .select()
        .from(schema.totalsRangeVisitors)
        .where(eq(schema.totalsRangeVisitors.connectorId, connectorId));
    const stats = await run();
    expect(stats?.today).toBe(true);
    const asks = calls.filter((c) => c.dims.length === 0);
    expect(asks.length).toBeGreaterThan(0);
    expect(stats?.rangesAsked).toBe(asks.length);
    // Only ranges with 1 or 2 November (yesterday and today in New York).
    expect(asks.every((c) => c.to >= "2026-11-01")).toBe(true);
    // Each is kept, read after the today job (so a view finds it fresh); the
    // ranges that end before keep their answers from the daily job.
    const [cursor] = await db
      .select({ at: schema.syncState.cursor })
      .from(schema.syncState)
      .where(
        and(
          eq(schema.syncState.connectorId, connectorId),
          eq(schema.syncState.stream, "ga4_today"),
        ),
      );
    const rows = await ranges();
    const touched = rows.filter((r) => r.lastDay >= "2026-11-01");
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.every((r) => r.readAt >= (cursor?.at as Date))).toBe(true);
    expect(
      rows.filter((r) => r.lastDay < "2026-11-01").every((r) => r.readAt.getTime() === START),
    ).toBe(true);
    // The next today job asks the same ones again, and nothing else.
    const next = await run();
    expect(next?.rangesAsked).toBe(asks.length);
  });

  it("goes on with the back-fill from its place after a token stop, newest first", async () => {
    // Hour reports of a first run, in order: the daily job's (2 pieces each:
    // 5 kinds over 12 days, 4 pages; place and tech over 3 days, 3 pages),
    // then the back-fill: November (7 kinds, 2 pages), then October (3
    // pages). Stopped after 20 of October's.
    const october = (list: typeof calls) =>
      list.filter((c) => c.dims[0] === "dateHour" && c.from === FIRST && c.to === "2026-10-31");
    failAfter = 5 * 2 * 4 + 2 * 2 * 3 + 7 * 2 * 2 + 20;
    const first = await syncGa4(conn, connectorId, options());
    expect(first.status).not.toBe("success");
    const before = october(calls).length;
    expect(before).toBeGreaterThan(0);
    const [work] = await db
      .select({ value: schema.syncWindowWork.value })
      .from(schema.syncWindowWork)
      .where(
        and(
          eq(schema.syncWindowWork.connectorId, connectorId),
          eq(schema.syncWindowWork.scope, "ga4-hours"),
        ),
      );
    // Newest month first: November is done, October is under way.
    expect(work?.value.encoded).toMatch(/"month":"2026-10-01"/);
    failAfter = Number.POSITIVE_INFINITY;
    calls = [];
    clock += 2 * 3_600_000;
    const second = await syncGa4(conn, connectorId, options());
    expect(second.status).toBe("success");
    // October is read once over both runs (a page cut short by the stop again).
    expect(before + october(calls).length).toBeLessThanOrEqual(7 * 2 * 3 + 1);
    expect(october(calls).length).toBeGreaterThan(0);
    // Every day's hours are each read once: they still add up to the day.
    const s = await sums();
    for (const d of days(FIRST, today)) expect(s.hours[d]).toBe(s.days[d]);
  });

  for (const [zone, pieces] of [
    [KOLKATA, 2],
    ["Europe/London", 1],
  ] as const)
    it(`never counts a day twice when another read rewrites it during a pause (${pieces} piece(s) an hour)`, async () => {
      await setUp(zone);
      // The back-fill of November (1 and 2 November, 49 hours: 2 pages a
      // piece) stops after its first page of the site's hours.
      failWhen = (b) =>
        b.dateRanges[0]?.startDate === "2026-11-01" &&
        (b.offset ?? 0) > 0 &&
        b.dimensions?.length === 1;
      const first = await syncGa4(conn, connectorId, options());
      expect(first.status).not.toBe("success");
      // The paused read changed nothing yet: the daily job's hours still add up.
      let s = await sums();
      for (const d of ["2026-11-01", "2026-11-02"]) expect(s.hours[d]).toBe(s.days[d]);
      const staged = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from totals_hours_stage where connector_id = ${connectorId}`);
      expect(staged[0]?.n).toBeGreaterThan(0);
      // Two hours on (GA4 asked to wait after the stop): the today job reads 1
      // and 2 November again, whole, before the back-fill goes on.
      calls = [];
      clock += 2 * 3_600_000;
      const second = await syncGa4(conn, connectorId, options());
      expect(second.status).toBe("success");
      const site = calls.filter((c) => c.dims.join() === "dateHour" && c.from === "2026-11-01");
      // Today job: every piece from its first page; then the back-fill resumes.
      expect(site.length).toBeGreaterThan(pieces * 2);
      s = await sums();
      for (const d of days(FIRST, today)) expect(s.hours[d]).toBe(s.days[d]);
      const left = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from totals_hours_stage where connector_id = ${connectorId}`);
      expect(left[0]?.n).toBe(0);
    });

  it("drops a replaced back-fill's staged pages with its plan", async () => {
    // The back-fill of November stops after its first page of the site's hours.
    failWhen = (b) =>
      b.dateRanges[0]?.startDate === "2026-11-01" &&
      (b.offset ?? 0) > 0 &&
      b.dimensions?.length === 1;
    expect((await syncGa4(conn, connectorId, options())).status).not.toBe("success");
    const staged = async () =>
      (
        await db.execute<{ n: number }>(sql`
        select count(*)::int as n from totals_hours_stage where connector_id = ${connectorId}`)
      )[0]?.n;
    expect(await staged()).toBeGreaterThan(0);
    // The project moves to Nepal: a new cut (45 minutes) replaces the plan,
    // and the paused read's staged pages go in the same transaction.
    await db
      .update(schema.projects)
      .set({ timeZone: "Asia/Kathmandu" })
      .where(eq(schema.projects.id, projectId));
    failWhen = null;
    clock += 2 * 3_600_000;
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    expect(await staged()).toBe(0);
    const s = await sums();
    for (const d of days(FIRST, today)) expect(s.hours[d]).toBe(s.days[d]);
  });

  it("reads only the site's hours when every linked project is in the property's time zone", async () => {
    await setUp(NEW_YORK);
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    clock += 16 * 60_000;
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    const kinds = await db.execute<{ kind: string }>(sql`
      select distinct kind from totals_hours where connector_id = ${connectorId} order by 1`);
    expect(kinds.map((k) => k.kind)).toEqual(["site"]);
    const hourAsks = calls.filter((c) => c.dims[0] === "dateHour");
    expect(hourAsks.length).toBeGreaterThan(0);
    expect(hourAsks.filter((c) => c.dims.length !== 1 || c.minutes)).toEqual([]);
    let s = await sums();
    for (const d of days(FIRST, today)) expect(s.hours[d]).toBe(s.days[d]);
    // The project moves to India: every kind, in pieces, over the whole history.
    await db
      .update(schema.projects)
      .set({ timeZone: KOLKATA })
      .where(eq(schema.projects.id, projectId));
    calls = [];
    clock += 16 * 60_000;
    expect((await syncGa4(conn, connectorId, options())).status).toBe("success");
    const after = await db.execute<{ kind: string; first: string }>(sql`
      select kind, min(date)::text as first from totals_hours where connector_id = ${connectorId}
      group by 1 order by 1`);
    expect(after.map((k) => k.kind)).toEqual([
      "entry_page",
      "event",
      "page",
      "place",
      "site",
      "tech",
      "traffic",
    ]);
    expect(after.filter((k) => k.first !== FIRST)).toEqual([]);
    const [c] = await db
      .select({ config: schema.connectors.config })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(c?.config).toMatchObject({ hourKinds: "all", hourCuts: [30] });
    s = await sums();
    for (const d of days(FIRST, today)) expect(s.hours[d]).toBe(s.days[d]);
  });
});
