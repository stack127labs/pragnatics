// Raw retention answers a saved month as its raw rows did. Each case below was a number a review found wrong after retention:
// events without a pageview, a returning visitor's new visitors, and rows an
// import added while a month was being saved. Then every overview, top list,
// chart and single-field filter of the month is compared, before and after,
// in a UTC project and an Asia/Kolkata one. The only differences allowed are
// the documented ones: numbers given as at least and at most (visitors of a
// range that is not one day, week or month; visits of several pages), and
// new visitors of pages and traffic sources on such ranges (null).

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import type { FilterField } from "@pragnatics/stats";
import { overTime, overview, type StatsQuery, top } from "@pragnatics/stats";
import {
  changeProjectPageRules,
  RETENTION_CAPS,
  recountPageKeys,
  runRawRetention,
} from "@pragnatics/sync";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-05-06T12:00:00Z");
const JAN = { from: "2026-01-01", to: "2026-01-31" };

type Extra = {
  country?: string;
  region?: string;
  browser?: string;
  source?: string;
  medium?: string;
  /** Pages of the visit's custom events. */
  events?: string[];
  /**
   * Engagement pings (as Pragnatics' tag stores them): page, seconds after
   * the visit starts, and visible time in ms. Visit time counts them.
   */
  pings?: [string, number, number][];
};

/** A test site: a project in `tz` with one Umami connector whose visitor IDs never reset. */
async function site(db: Database, tz: string) {
  await resetDatabase(db);
  const [p] = await db
    .insert(schema.projects)
    .values({ name: "Site", timeZone: tz, rawKeepMonths: 3 })
    .returning();
  const c = await addTestConnector(db, p?.id as string, {
    type: "umami",
    name: "Umami",
    hostnames: ["site.com"],
    saltPeriod: "fixed",
  });
  await db
    .insert(schema.syncState)
    .values({ connectorId: c.id, stream: "data", cursor: new Date("2026-05-05T00:00:00Z") });
  /** One visit at `at` (UTC) with pageviews 30 seconds apart, and custom events after them. */
  const visit = (id: string, at: string, pages: string[], visitor = id, extra: Extra = {}) => {
    const t = new Date(at);
    return db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: c.id,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: false, queryAllowlist: [] },
        },
        {
          visitors: [
            {
              sourceVisitorId: visitor,
              firstSeenAt: t,
              lastSeenAt: t,
              country: extra.country ?? "US",
              region: extra.region ?? "CA",
              city: "Oakland",
              device: "desktop",
              browser: extra.browser ?? "Chrome",
              os: "Mac",
            },
          ],
          visits: [
            {
              sourceVisitId: id,
              sourceVisitorId: visitor,
              startedAt: t,
              endedAt: new Date(t.getTime() + 60_000),
            },
          ],
          pageviews: pages.map((path, i) => ({
            sourcePageviewId: `${id}p${i}`,
            sourceVisitId: id,
            sourceVisitorId: visitor,
            viewedAt: new Date(t.getTime() + i * 30_000),
            hostname: "site.com",
            urlPath: path,
            // The visit's traffic source, from its first page's address.
            urlQuery:
              i === 0
                ? `utm_source=${extra.source ?? "google"}&utm_medium=${extra.medium ?? "organic"}&utm_campaign=launch`
                : null,
            pageTitle: `${path} title`,
          })),
          events: [
            ...(extra.events ?? []).map((path, i) => ({
              sourceEventId: `${id}e${i}`,
              sourceVisitId: id,
              sourceVisitorId: visitor,
              occurredAt: new Date(t.getTime() + 90_000 + i * 30_000),
              name: "signup",
              hasProperties: false,
              hostname: "site.com",
              urlPath: path,
            })),
            ...(extra.pings ?? []).map(([path, seconds, ms], i) => ({
              sourceEventId: `${id}g${i}`,
              sourceVisitId: id,
              sourceVisitorId: visitor,
              occurredAt: new Date(t.getTime() + seconds * 1000),
              name: "page_engagement",
              engagementOnly: true,
              engagementMs: ms,
              hasProperties: false,
              hostname: "site.com",
              urlPath: path,
            })),
          ],
        },
      ),
    );
  };
  return { projectId: p?.id as string, connectorId: c.id, visit };
}

/** The review's site, with a visit near midnight UTC on each month edge. */
async function fill(visit: Awaited<ReturnType<typeof site>>["visit"]) {
  await visit("dec", "2025-12-10T10:00:00Z", ["/A", "/B"]);
  // 1 January in Asia/Kolkata, 31 December in UTC.
  await visit("edge1", "2025-12-31T20:00:00Z", ["/A"], "edge1", { country: "IN" });
  await visit("a", "2026-01-05T10:00:00Z", ["/A", "/B"], "a", { events: ["/B"] });
  // a comes back by email: a new visitor of /C, of entry page /B and of Email in January.
  await visit("a2", "2026-01-10T10:00:00Z", ["/B", "/C"], "a", {
    source: "newsletter",
    medium: "email",
  });
  await visit("b", "2026-01-05T10:00:00Z", ["/A"], "b", {
    region: "NY",
    browser: "Firefox",
    events: ["/EventOnlyPage"],
  });
  // Ping claims 200 s over 90 s of real elapsed time: bounded to wall + 5 = 95 s in raw and saved alike.
  await visit("c", "2026-01-10T10:00:00Z", ["/A", "/B"], "c", {
    country: "DE",
    events: ["/A"],
    pings: [["/B", 40, 200_000]],
  });
  // Only events: no pageview at all, on a page no pageview has.
  await visit("eo", "2026-01-15T10:00:00Z", [], "eo", {
    country: "FR",
    events: ["/EventOnlyPage"],
  });
  // 1 February in Asia/Kolkata, 31 January in UTC.
  // A single page read for 25 seconds, its pings a moment early: 10 and 15 seconds.
  await visit("edge2", "2026-01-31T20:00:00Z", ["/B"], "edge2", {
    browser: "Safari",
    pings: [
      ["/B", 9, 10_000],
      ["/B", 24, 15_000],
    ],
  });
  await visit("feb", "2026-02-02T10:00:00Z", ["/A"], "a");
}

const FIELDS: FilterField[] = [
  "page",
  "entry_page",
  "channel",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
];

type Answer = Record<string, unknown>;

/** Every answer the comparison reads, by name (an error's message when it has none). */
async function answers(s: { db: Database; analytics: AnalyticsEngine }, projectId: string) {
  const out = new Map<string, Answer | string>();
  const q = (extra: Partial<StatsQuery> = {}): StatsQuery => ({
    projectId,
    range: JAN,
    now: NOW,
    ...extra,
  });
  const put = async (name: string, read: () => Promise<Answer>) => {
    try {
      out.set(name, await read());
    } catch (error) {
      out.set(name, `unavailable: ${(error as Error).message.slice(0, 80)}`);
    }
  };
  const chart = async (name: string, filters: StatsQuery["filters"]) => {
    for (const step of ["day", "week", "month"] as const)
      for (const p of (await overTime(s, { ...q({ filters }), step })).points)
        out.set(`${name} ${step} ${p.time}`, p.current as unknown as Answer);
  };
  await put("overview", async () => (await overview(s, q())).current as unknown as Answer);
  await chart("chart", undefined);
  const values = new Map<FilterField, (string | null)[]>();
  for (const by of FIELDS) {
    const list = await top(s, { ...q(), by, limit: 100 });
    values.set(
      by,
      list.rows.map((r) => r.value as string | null),
    );
    for (const r of list.rows) out.set(`top ${by}=${r.value}`, r as unknown as Answer);
  }
  // Values no raw list shows: a page and a country with events and no pageviews.
  values.get("page")?.push("/EventOnlyPage");
  values.get("country")?.push("FR");
  for (const [field, list] of values)
    for (const value of list) {
      if (value === null) continue;
      const filters = [{ field, values: [value] }];
      await put(
        `overview ${field}=${value}`,
        async () => (await overview(s, q({ filters }))).current as unknown as Answer,
      );
      try {
        await chart(`chart ${field}=${value}`, filters);
      } catch (error) {
        out.set(`chart ${field}=${value}`, `unavailable: ${(error as Error).message.slice(0, 80)}`);
      }
    }
  return out;
}

/** Bounds of the after answer hold the raw number. */
const within = (raw: unknown, lo: unknown, hi: unknown) =>
  typeof raw === "number" &&
  typeof lo === "number" &&
  lo <= raw &&
  (hi === null || (typeof hi === "number" && raw <= hi));

/** Numbers an event filter's saved rows (events by name) do not have: null. */
const NOT_BY_EVENT = [
  "pageviews",
  "pagesPerVisit",
  "bounceRate",
  "avgVisitDuration",
  "engagedVisits",
  "engagementRate",
];
/** Numbers no totals top list row has (totals.ts toRow). */
const NOT_IN_TOTALS_ROWS = ["entries", "exits", "avgVisitDuration"];

/**
 * The differences between raw and saved answers: `allowed` the documented
 * ones, `wrong` every other. Documented: a number given as at least and at
 * most that holds the raw number; new visitors of pages and traffic sources
 * for a range that is not one day, stored week or month (null); numbers a
 * breakdown does not have (null, or not in a totals top list row); an event
 * filter counts the people and visits with the event, as the raw event list
 * does (the raw filtered overview counts only those with a pageview).
 */
function compare(before: Map<string, Answer | string>, after: Map<string, Answer | string>) {
  const allowed: { why: string; line: string }[] = [];
  const wrong: string[] = [];
  for (const [name, b] of before) {
    const a = after.get(name);
    if (typeof b === "string" || typeof a === "string" || a === undefined) {
      const line = `${name}: ${JSON.stringify(b)} → ${JSON.stringify(a)}`;
      if (JSON.stringify(a) !== JSON.stringify(b)) wrong.push(line);
      continue;
    }
    for (const [key, raw] of Object.entries(b)) {
      if (key === "label" || key.endsWith("AtLeast") || key.endsWith("AtMost")) continue;
      const saved = a[key];
      if (JSON.stringify(saved) === JSON.stringify(raw)) continue;
      const line = `${name} ${key}: ${JSON.stringify(raw)} → ${JSON.stringify(saved)}`;
      const allow = (why: string) => allowed.push({ why, line });
      if (saved === undefined && name.startsWith("top ") && NOT_IN_TOTALS_ROWS.includes(key))
        allow("not in totals top rows");
      else if (name.includes(" event=") && (key === "visitors" || key === "visits"))
        allow("event filter counts everyone with the event");
      else if (
        name.includes(" event=") &&
        saved === null &&
        [...NOT_BY_EVENT, "newVisitors"].includes(key)
      )
        allow("not in the events breakdown");
      else if (
        saved === null &&
        (key === "visitors" || key === "visits") &&
        within(raw, a[`${key}AtLeast`], a[`${key}AtMost`])
      )
        allow(`${key} at least and at most`);
      else if (saved === null && key === "newVisitors") allow("new visitors of a partial range");
      else wrong.push(line);
    }
  }
  return { allowed, wrong };
}

for (const tz of ["UTC", "Asia/Kolkata"]) {
  describe.skipIf(!url)(`raw retention answers a saved month as its raw rows did (${tz})`, () => {
    let conn: ReturnType<typeof createDb>;
    let db: Database;
    let dir = "";
    let analytics: AnalyticsEngine;
    let projectId = "";
    let before = new Map<string, Answer | string>();
    let after = new Map<string, Answer | string>();
    const s = () => ({ db, analytics });

    beforeAll(async () => {
      conn = createDb(url as string, { max: 4 });
      db = conn.db;
      dir = await mkdtemp(join(tmpdir(), "pragnatics-retention-eq-"));
      analytics = new AnalyticsEngine(dir);
      const made = await site(db, tz);
      projectId = made.projectId;
      await fill(made.visit);
      await markAllAnalytics(conn, made.connectorId);
      await refreshAnalytics(conn, made.connectorId, { dir });
      before = await answers(s(), projectId);
      const [done] = await runRawRetention(
        { db },
        { deadline: new Date(Date.now() + 120_000), now: NOW },
      );
      expect(done).toMatchObject({ saved: ["2025-12", "2026-01"], more: false });
      await refreshAnalytics(conn, made.connectorId, { dir });
      after = await answers(s(), projectId);
    }, 300_000);

    afterAll(async () => {
      await conn?.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    it("answers January from saved days", async () => {
      expect((await overview(s(), { projectId, range: JAN, now: NOW })).meta.days).toBe("totals");
    });

    it("keeps the events of a page or a visitor without pageviews", () => {
      // b's and eo's events were on a page no pageview has; eo is from France.
      expect(before.get("overview page=/EventOnlyPage")).toMatchObject({ events: 2 });
      expect(after.get("overview page=/EventOnlyPage")).toMatchObject({ events: 2 });
      expect(before.get("overview country=FR")).toMatchObject({ events: 1 });
      expect(after.get("overview country=FR")).toMatchObject({ events: 1 });
    });

    it("lists the same values in every top list, none with only events", () => {
      // A page, entry page or country only events have (no pageview) is not
      // in the raw lists, so it is not in the saved ones either.
      const listed = (m: Map<string, Answer | string>) =>
        [...m.keys()].filter((k) => k.startsWith("top ")).sort();
      expect(listed(after)).toEqual(listed(before));
      expect(listed(after)).not.toContain("top page=/EventOnlyPage");
      expect(listed(after)).not.toContain("top country=FR");
      expect(listed(after)).toContain("top event=signup");
    });

    it("counts a visitor first seen earlier in the month as new, as the raw rows do", () => {
      // a, first seen on 5 January, saw /C on the 10th by email, entering on /B.
      expect(before.get("overview page=/C")).toMatchObject({ newVisitors: 1 });
      expect(before.get("top channel=Email")).toMatchObject({ newVisitors: 1 });
      for (const name of [
        "overview page=/C",
        "top page=/C",
        "top entry_page=/B",
        "overview entry_page=/B",
        "top channel=Email",
        "overview utm_source=newsletter",
        "overview utm_medium=email",
      ]) {
        const raw = (before.get(name) as Answer | undefined)?.newVisitors;
        expect(raw, name).toBeGreaterThan(0);
        expect((after.get(name) as Answer | undefined)?.newVisitors, name).toBe(raw);
      }
    });

    it("keeps the visible time of engagement pings in visit time", () => {
      // c's visit: 200 s ping over 90 s first-to-last activity is bounded to wall + 5 = 95 s.
      for (const m of [before, after])
        expect(m.get("overview country=DE")).toMatchObject({ visits: 1, avgVisitDuration: 95 });
      // edge2 (January in UTC only): one page, 25 seconds visible, its last ping at 24 seconds.
      if (tz === "UTC")
        for (const m of [before, after])
          expect(m.get("overview browser=Safari")).toMatchObject({
            visits: 1,
            avgVisitDuration: 25,
            bounceRate: 0,
          });
    });

    it("leaves only documented differences in every answer of the month", () => {
      const { allowed, wrong } = compare(before, after);
      expect(before.size).toBeGreaterThan(200);
      expect(wrong).toEqual([]);
      // Whole-month answers keep exact visitors, visits and new visitors.
      const whole = allowed.filter(
        (d) =>
          (/^(overview|top)/.test(d.line) || / month /.test(d.line)) &&
          /at least|partial/.test(d.why),
      );
      expect(whole).toEqual([]);
      const counts = new Map<string, number>();
      for (const d of allowed) counts.set(d.why, (counts.get(d.why) ?? 0) + 1);
      console.log(
        `${tz}: ${before.size} answers compared, ${wrong.length} wrong, ${allowed.length} documented differences: ${JSON.stringify(Object.fromEntries(counts))}`,
      );
    });
  });
}

describe.skipIf(!url)("raw retention saves a month again when rows come in during it", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-retention-late-"));
  });
  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("re-saves the month's visitors when an import added a visitor between two runs", async () => {
    const { projectId, connectorId, visit } = await site(db, "UTC");
    await visit("old", "2026-01-05T10:00:00Z", ["/A"]);
    // Stopped after its first steps: what the month's rows are and its first visitors.
    let calls = 0;
    const [stopped] = await runRawRetention(
      { db },
      { deadline: new Date(Date.now() + 60_000), now: NOW, timeLeft: () => ++calls <= 3 },
    );
    expect(stopped?.more).toBe(true);
    const [saved] = await db.execute<{ visitors: number }>(sql`
      select visitors from totals_period_visitors where connector_id = ${connectorId}
        and kind = 'site' and period = 'month' and start = '2026-01-01'`);
    expect(saved?.visitors).toBe(1);
    // An import (a repair) adds a January visitor before the next run.
    await visit("late", "2026-01-10T10:00:00Z", ["/A"]);
    const logs: string[] = [];
    const [done] = await runRawRetention(
      { db },
      { deadline: new Date(Date.now() + 60_000), now: NOW, log: (m) => logs.push(m) },
    );
    expect(done).toMatchObject({ saved: ["2026-01"], more: false });
    expect(logs.join("\n")).toMatch(/2026-01's raw rows changed while it was being saved/);
    const analytics = new AnalyticsEngine(dir);
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
    const jan = await overview({ db, analytics }, { projectId, range: JAN, now: NOW });
    expect(jan.meta.days).toBe("totals");
    expect(jan.current).toMatchObject({ visitors: 2, pageviews: 2, newVisitors: 2 });
    const week = await overview(
      { db, analytics },
      { projectId, range: { from: "2026-01-05", to: "2026-01-11" }, now: NOW },
    );
    expect(week.current).toMatchObject({ visitors: 2, pageviews: 2 });
    const [left] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from totals_day_state
      where connector_id = ${connectorId} and kind like 'retention#%'`);
    expect(left?.n).toBe(0);
  }, 60_000);

  /** Retention stopped by an error right after `day` was saved (its step committed). */
  const stopAfter = (day: string) =>
    runRawRetention(
      { db },
      {
        deadline: new Date(Date.now() + 60_000),
        now: NOW,
        onDay: (_, d) => {
          if (d === day) throw new Error("stopped after a saved day");
        },
      },
    );
  const finish = async (connectorId: string) => {
    const logs: string[] = [];
    const [done] = await runRawRetention(
      { db },
      { deadline: new Date(Date.now() + 60_000), now: NOW, log: (m) => logs.push(m) },
    );
    expect(done).toMatchObject({ saved: ["2026-01"], more: false });
    const analytics = new AnalyticsEngine(dir);
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
    return { s: { db, analytics }, logs };
  };

  it("re-saves the month when an import changed a stored visitor's values between two runs", async () => {
    const { projectId, connectorId, visit } = await site(db, "UTC");
    await visit("one", "2026-01-05T10:00:00Z", ["/A"]);
    await stopAfter("2026-01-05");
    // The same visitor imported again with another country: updated in place
    // (same IDs, same count of rows).
    await visit("one", "2026-01-05T10:00:00Z", ["/A"], "one", { country: "CA" });
    const { s, logs } = await finish(connectorId);
    expect(logs.join("\n")).toMatch(/2026-01's raw rows changed while it was being saved/);
    const q = (values: string[]) => ({
      projectId,
      range: JAN,
      now: NOW,
      filters: [{ field: "country" as FilterField, values }],
    });
    expect((await overview(s, q(["CA"]))).current).toMatchObject({ pageviews: 1, visitors: 1 });
    expect((await overview(s, q(["US"]))).current).toMatchObject({ pageviews: 0 });
  }, 60_000);

  it("re-saves a week that starts in the month before when an import added a visitor to it", async () => {
    // Weeks from Monday: 29 December to 4 January is saved with January.
    const { projectId, connectorId, visit } = await site(db, "UTC");
    await visit("one", "2026-01-01T10:00:00Z", ["/A"]);
    await stopAfter("2026-01-01");
    await visit("two", "2026-01-02T10:00:00Z", ["/A"]);
    const { s } = await finish(connectorId);
    const [week] = await db.execute<{ visitors: number }>(sql`
      select visitors from totals_period_visitors where connector_id = ${connectorId}
        and kind = 'site' and period = 'week' and start = '2025-12-29'`);
    expect(week?.visitors).toBe(2);
    const answer = await overview(s, {
      projectId,
      range: { from: "2025-12-29", to: "2026-01-04" },
      now: NOW,
    });
    expect(answer.current).toMatchObject({ visitors: 2, pageviews: 2 });
  }, 60_000);

  it("joins saved month rows when new page rules make two pages one, during and after saving", async () => {
    const caps = { ...RETENTION_CAPS };
    // A day keeps one page one by one: whole months answer from month rows.
    Object.assign(RETENTION_CAPS, { pageDay: 1 });
    try {
      for (const when of ["after", "during"] as const) {
        const { projectId, connectorId, visit } = await site(db, "UTC");
        // Case-sensitive paths at first, as the visits below are stored.
        await db.execute(
          sql`update connectors set lowercase_paths = false where id = ${connectorId}`,
        );
        await visit("one", "2026-01-05T10:00:00Z", ["/A"]);
        await visit("two", "2026-01-05T11:00:00Z", ["/a"]);
        const recount = async () => {
          await changeProjectPageRules(db, projectId, { lowercasePaths: true });
          expect(
            (await recountPageKeys(db, connectorId, { deadline: new Date(Date.now() + 60_000) }))
              .status,
          ).toBe("done");
        };
        if (when === "during") {
          await stopAfter("2026-01-05");
          await recount();
        }
        const { s } = await finish(connectorId);
        if (when === "after") await recount();
        const months = await db.execute<{ path: string; page_key: string }>(sql`
          select path, page_key from totals_breakdowns
          where connector_id = ${connectorId} and kind = 'page_month' order by path`);
        expect(months.every((m) => m.page_key === "/a")).toBe(true);
        await markAllAnalytics(conn, connectorId);
        await refreshAnalytics(conn, connectorId, { dir });
        const a = await overview(s, {
          projectId,
          range: JAN,
          now: NOW,
          filters: [{ field: "page", values: ["/a"] }],
        });
        expect(a.current.pageviews).toBe(2);
        // Two visitors of two saved paths joined: exact only when saved again from raw rows.
        // Re-counted while the raw rows were there: the month is saved again,
        // exact. After: two saved paths joined, so their visitors are at
        // least the larger and at most the sum (no raw rows to tell more).
        if (when === "during") expect(a.current.visitors).toBe(2);
        else
          expect(a.current).toMatchObject({
            visitors: null,
            visitorsAtLeast: 1,
            visitorsAtMost: 2,
          });
        const list = await top(s, { projectId, range: JAN, now: NOW, by: "page" });
        // One /a row for the month in the page list, the two paths' numbers added.
        expect(list.rows.map((r) => [r.value, r.pageviews])).toEqual([["/a", 2]]);
      }
    } finally {
      Object.assign(RETENTION_CAPS, caps);
    }
  }, 120_000);
});
