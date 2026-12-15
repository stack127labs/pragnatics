// Raw retention keeps the numbers of the months it removes: before a month's raw rows go, it is saved as totals days, and the
// stats answers for that month stay the same. Visitors of a range that is not
// one day, week or month become at least / at most, and so do visits of
// several pages together (a page group).

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { addPages, createGroup, overTime, overview, type StatsQuery, top } from "@pragnatics/stats";
import { RETENTION_CAPS, runRawRetention } from "@pragnatics/sync";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-05-06T12:00:00Z");

describe.skipIf(!url)("raw retention keeps the removed months' numbers", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const s = () => ({ db, analytics });
  const q = (range: StatsQuery["range"]): StatsQuery => ({ projectId, range, now: NOW });
  const JAN = { from: "2026-01-01", to: "2026-01-31" };

  /**
   * Visits of a visitor: [visitor, country (with a region after "/"), device,
   * [page, ISO time][]], with an event on the visit's last page when `event`
   * is given.
   */
  type Visit = [string, string, string, [string, string][], string?];
  const VISITS: Visit[] = [
    // January: visitor a twice (two days), b, c; d bounces.
    [
      "a",
      "US",
      "desktop",
      [
        ["/", "2026-01-05T10:00:00Z"],
        ["/blog", "2026-01-05T10:00:30Z"],
      ],
      "signup",
    ],
    ["a", "US", "desktop", [["/blog", "2026-01-20T09:00:00Z"]]],
    [
      "b",
      "DE",
      "mobile",
      [
        ["/", "2026-01-05T15:00:00Z"],
        ["/pricing", "2026-01-05T15:02:00Z"],
        ["/", "2026-01-05T15:03:00Z"],
      ],
    ],
    [
      "c",
      "US/NY",
      "mobile",
      [
        ["/pricing", "2026-01-12T08:00:00Z"],
        ["/blog", "2026-01-12T08:00:05Z"],
      ],
      "click",
    ],
    // Another US visitor that day, in another region: a day's US visitors
    // add up two place rows, so they need the saved day visitors.
    ["g", "US/CA", "mobile", [["/pricing", "2026-01-12T09:00:00Z"]]],
    ["d", "FR", "desktop", [["/", "2026-01-31T23:00:00Z"]]],
    // February and March.
    ["a", "US", "desktop", [["/", "2026-02-02T10:00:00Z"]]],
    [
      "e",
      "DE",
      "mobile",
      [
        ["/blog", "2026-02-10T10:00:00Z"],
        ["/", "2026-02-10T10:01:00Z"],
      ],
      "signup",
    ],
    ["f", "US", "desktop", [["/pricing", "2026-03-03T10:00:00Z"]]],
  ];

  const ingest = async () => {
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    const seen = new Set<string>();
    VISITS.forEach(([visitor, place, device, views, event], i) => {
      const [country, region] = place.split("/");
      const first = new Date(views[0]?.[1] as string);
      const last = new Date(views.at(-1)?.[1] as string);
      if (!seen.has(visitor)) {
        seen.add(visitor);
        batch.visitors.push({
          sourceVisitorId: visitor,
          firstSeenAt: first,
          lastSeenAt: first,
          country,
          region: region ?? null,
          device,
        });
      }
      batch.visits.push({
        sourceVisitId: `v${i}`,
        sourceVisitorId: visitor,
        startedAt: first,
        endedAt: last,
      });
      views.forEach(([path, at], j) => {
        batch.pageviews.push({
          sourcePageviewId: `p${i}-${j}`,
          sourceVisitId: `v${i}`,
          sourceVisitorId: visitor,
          viewedAt: new Date(at),
          hostname: "site.com",
          urlPath: path,
        });
      });
      if (event)
        batch.events.push({
          sourceEventId: `e${i}`,
          sourceVisitId: `v${i}`,
          sourceVisitorId: visitor,
          occurredAt: new Date(last.getTime() + 20_000),
          name: event,
          hasProperties: false,
          hostname: "site.com",
          urlPath: views.at(-1)?.[0] as string,
        });
    });
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        batch,
      ),
    );
  };

  const refresh = () => refreshAnalytics(conn, connectorId, { dir });

  /** Week chart steps of a range, for weeks starting on `weekStart`. */
  const weeks = async (weekStart: 0 | 1 | 6, from: string, to: string) => {
    await db.update(schema.projects).set({ weekStart }).where(sql`id = ${projectId}`);
    const chart = await overTime(s(), { ...q({ from, to }), step: "week" });
    await db.update(schema.projects).set({ weekStart: 1 }).where(sql`id = ${projectId}`);
    return chart.points.map((p) => ({
      time: p.time,
      visitors: p.current.visitors,
      visits: p.current.visits,
      pageviews: p.current.pageviews,
    }));
  };
  const GROUP = [{ field: "group" as const, values: ["Docs"] }];

  /** The answers the test compares, before and after retention. */
  const answers = async () => ({
    // Weeks starting Monday, Sunday and Saturday, inside January.
    mondays: await weeks(1, "2026-01-05", "2026-01-25"),
    sundays: await weeks(0, "2026-01-04", "2026-01-31"),
    saturdays: await weeks(6, "2026-01-03", "2026-01-30"),
    // One country's visitors of each day (two regions on the 12th).
    usDays: (
      await overTime(s(), {
        ...q(JAN),
        step: "day",
        filters: [{ field: "country", values: ["US"] }],
      })
    ).points
      .filter((p) => p.current.pageviews)
      .map((p) => ({ time: p.time, visitors: p.current.visitors, visits: p.current.visits })),
    // One page alone stays exact.
    blog: (await overview(s(), { ...q(JAN), filters: [{ field: "page", values: ["/blog"] }] }))
      .current,
    overview: (await overview(s(), q(JAN))).current,
    // Sorted: rows that tie are ordered by visitors on raw days, by name on totals days.
    pages: (await top(s(), { ...q(JAN), by: "page" })).rows
      .map((r) => ({
        value: r.value,
        visitors: r.visitors,
        visits: r.visits,
        pageviews: r.pageviews,
      }))
      .sort((x, y) => String(x.value).localeCompare(String(y.value))),
    countries: (await top(s(), { ...q(JAN), by: "country" })).rows.map((r) => ({
      value: r.value,
      visitors: r.visitors,
      visits: r.visits,
      pageviews: r.pageviews,
      bounceRate: r.bounceRate,
    })),
    events: (await top(s(), { ...q(JAN), by: "event" })).rows.map((r) => ({
      value: r.value,
      visitors: r.visitors,
      events: r.events,
    })),
    days: (await overTime(s(), { ...q(JAN), step: "day" })).points
      .filter((p) => p.current.pageviews)
      .map((p) => ({
        time: p.time,
        visitors: p.current.visitors,
        visits: p.current.visits,
        pageviews: p.current.pageviews,
        events: p.current.events,
      })),
    months: (
      await overTime(s(), { ...q({ from: "2026-01-01", to: "2026-03-31" }), step: "month" })
    ).points.map((p) => ({
      time: p.time,
      visitors: p.current.visitors,
      visits: p.current.visits,
      pageviews: p.current.pageviews,
    })),
  });

  /** The import has read everything up to an hour before NOW. */
  const imported = (id: string) =>
    db.insert(schema.syncState).values({
      connectorId: id,
      stream: "data",
      cursor: new Date(NOW.getTime() - 3_600_000),
    });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-retention-"));
    analytics = new AnalyticsEngine(dir);
    const [p] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC", rawKeepMonths: 3 })
      .returning();
    projectId = p?.id as string;
    const c = await addTestConnector(db, projectId, {
      type: "umami",
      name: "Umami",
      config: {},
      hostnames: ["site.com"],
      saltPeriod: "month",
    });
    connectorId = c.id;
    await imported(connectorId);
    // "Docs": /blog and /pricing. Visit c saw both on the 12th.
    const docs = await createGroup(db, projectId, "Docs");
    await addPages(db, projectId, docs.id, ["/blog", "/pricing"]);
    await ingest();
    await markAllAnalytics(conn, connectorId);
    await refresh();
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("answers January the same after its raw rows are removed", async () => {
    const before = await answers();
    expect(before.overview).toMatchObject({ visitors: 5, visits: 6, pageviews: 10, events: 2 });
    expect(before.usDays.find((d) => d.time.startsWith("2026-01-12"))?.visitors).toBe(2);
    const groupBefore = await overview(s(), { ...q(JAN), filters: GROUP });
    // Raw rows: a (5th and 20th), b, c and g saw a Docs page: 5 visits.
    expect(groupBefore.current).toMatchObject({ visits: 5, pageviews: 6 });

    // Keeps 3 months from May: January goes, February and March stay raw.
    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now: NOW },
    );
    expect(done[0]).toMatchObject({
      saved: ["2026-01"],
      removed: { pageviews: 10, events: 2, visits: 6 },
      more: false,
    });
    const [left] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pageviews
      where connector_id = ${connectorId} and viewed_at < '2026-02-01'`);
    expect(left?.n).toBe(0);
    await refresh();

    const after = await answers();
    // January is answered from its saved totals days now.
    const jan = await overview(s(), q(JAN));
    expect(jan.meta.days).toBe("totals");
    expect(after.overview).toEqual(before.overview);
    expect(after.pages).toEqual(before.pages);
    expect(after.countries).toEqual(before.countries);
    expect(after.events).toEqual(before.events);
    expect(after.days).toEqual(before.days);
    // January from its stored month visitors, February and March raw: unchanged.
    expect(after.months).toEqual(before.months);
    // Weeks of the project's week start (Monday) keep their exact visitors.
    // Only those are saved: weeks starting Sunday or Saturday (a week start
    // taken up later) keep their counts, and their visitors are at least and at most.
    expect(after.mondays).toEqual(before.mondays);
    expect(after.mondays.every((w) => w.visitors !== null)).toBe(true);
    const counts = (w: { visitors: number | null }[]) => w.map(({ visitors: _, ...rest }) => rest);
    expect(counts(after.sundays)).toEqual(counts(before.sundays));
    expect(counts(after.saturdays)).toEqual(counts(before.saturdays));
    const [stored] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from totals_period_visitors
      where connector_id = ${connectorId} and period = 'week' and extract(isodow from start) <> 1`);
    expect(stored?.n).toBe(0);
    // A day's visitors of one country stay exact (two place rows on the 12th).
    expect(after.usDays).toEqual(before.usDays);
    expect(after.blog).toEqual(before.blog);
  });

  it("gives a page group's visits on saved days as at least and at most, with a note", async () => {
    const group = await overview(s(), { ...q(JAN), filters: GROUP });
    expect(group.meta.days).toBe("totals");
    // Page rows: /blog 3 visits (a twice, c), /pricing 3 (b, c, g): c counts in
    // both. At least: the biggest row each day (1 + 2 + 1); at most: 6.
    expect(group.current).toMatchObject({
      visits: null,
      visitsAtLeast: 4,
      visitsAtMost: 6,
      pageviews: 6,
      bounceRate: null,
      avgVisitDuration: null,
      pagesPerVisit: null,
    });
    expect((group.meta.notes ?? []).join(" ")).toMatch(/visits are not exact here/);
    // The daily chart and the group list say the same.
    const days = await overTime(s(), { ...q(JAN), step: "day", filters: GROUP });
    const twelfth = days.points.find((p) => p.time.startsWith("2026-01-12"))?.current;
    expect(twelfth).toMatchObject({ visits: null, visitsAtLeast: 2, visitsAtMost: 3 });
    const groups = await top(s(), { ...q(JAN), by: "group" });
    expect(groups.rows[0]).toMatchObject({
      label: "Docs",
      visits: null,
      visitsAtLeast: 4,
      visitsAtMost: 6,
    });
    expect((groups.meta.notes ?? []).join(" ")).toMatch(/visits are not exact here/);
    // Across the cut, the raw part's exact visits are added to the range.
    const both = await overview(s(), {
      ...q({ from: "2026-01-20", to: "2026-02-15" }),
      filters: GROUP,
    });
    expect(both.meta.days).toBe("mixed");
    // 20 January: a on /blog (1). 1–15 February raw: e saw /blog (1 visit).
    expect(both.current).toMatchObject({ visits: 2, pageviews: 2 });
    const split = await overview(s(), {
      ...q({ from: "2026-01-12", to: "2026-02-15" }),
      filters: GROUP,
    });
    expect(split.current).toMatchObject({ visits: null, visitsAtLeast: 4, visitsAtMost: 5 });
  });

  it("says why a list saved days cannot give is missing, with retention and the date", async () => {
    await expect(top(s(), { ...q(JAN), by: "exit_page" })).rejects.toThrow(
      /Raw data retention .* before 2026-02-01 .*exit_page/,
    );
    const pages = await top(s(), { ...q(JAN), by: "page" });
    expect((pages.meta.notes ?? []).join(" ")).toMatch(/keep the page keys they were saved with/);
  });

  it("answers a range across the cut in parts: counts added, visitors as at least and at most", async () => {
    const both = await overview(s(), q({ from: "2026-01-15", to: "2026-02-15" }));
    expect(both.meta.days).toBe("mixed");
    // 15–31 January (totals days): a on the 20th, d on the 31st, a pageview each.
    // 1–15 February (raw): a with one pageview, e with two.
    expect(both.current).toMatchObject({
      visits: 4,
      pageviews: 5,
      visitors: null,
      visitorsAtLeast: 2,
      visitorsAtMost: 4,
    });
    // A whole month is still exact.
    const all = await overview(s(), q({ from: "2026-01-01", to: "2026-01-31" }));
    expect(all.current.visitors).toBe(5);
  });
});

describe.skipIf(!url)("raw retention saves a non-UTC project's own days", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const s = () => ({ db, analytics });
  const TZ = "America/New_York";
  const DAYS = { from: "2025-12-30", to: "2026-01-02" };

  /** One pageview a visit, at each UTC time. */
  const ingest = (times: string[]) =>
    db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: times.map((at, i) => ({
            sourceVisitorId: `x${i}`,
            firstSeenAt: new Date(at),
            lastSeenAt: new Date(at),
          })),
          visits: times.map((at, i) => ({
            sourceVisitId: `v${i}`,
            sourceVisitorId: `x${i}`,
            startedAt: new Date(at),
            endedAt: new Date(at),
          })),
          pageviews: times.map((at, i) => ({
            sourcePageviewId: `p${i}`,
            sourceVisitId: `v${i}`,
            sourceVisitorId: `x${i}`,
            viewedAt: new Date(at),
            hostname: "site.com",
            urlPath: "/",
          })),
          events: [],
        },
      ),
    );

  const days = async () =>
    (await overTime(s(), { projectId, range: DAYS, now: NOW, step: "day" })).points.map((p) => ({
      time: p.time,
      visitors: p.current.visitors,
      pageviews: p.current.pageviews,
    }));

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-retention-tz-"));
    analytics = new AnalyticsEngine(dir);
    const [p] = await db
      .insert(schema.projects)
      .values({ name: "New York", timeZone: TZ, rawKeepMonths: 3 })
      .returning();
    projectId = p?.id as string;
    const c = await addTestConnector(db, projectId, {
      type: "umami",
      name: "Umami",
      config: {},
      hostnames: ["site.com"],
      saltPeriod: "month",
    });
    connectorId = c.id;
    await db
      .insert(schema.syncState)
      .values({ connectorId, stream: "data", cursor: new Date(NOW.getTime() - 3_600_000) });
    // 31 December 22:00 and 23:30 in New York (1 January in UTC), and 1 January 10:00.
    await ingest(["2026-01-01T03:00:00Z", "2026-01-01T04:30:00Z", "2026-01-01T15:00:00Z"]);
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("keeps each day's numbers in the project's time zone", async () => {
    const before = await days();
    // The day before the first pageview has no numbers (unknown, not 0).
    expect(before.map((d) => d.pageviews)).toEqual([null, 2, 1, 0]);
    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now: NOW },
    );
    expect(done[0]).toMatchObject({ saved: ["2025-12", "2026-01"], more: false });
    // The connector's days are the project's from the first save on.
    const [c] = await db.execute<{ tz: string; kept: string }>(
      sql`select config ->> 'timeZone' as tz, raw_kept_from::text as kept from connectors where id = ${connectorId}`,
    );
    expect(c).toEqual({ tz: TZ, kept: "2026-02-01" });
    await refreshAnalytics(conn, connectorId, { dir });
    const after = await overTime(s(), { projectId, range: DAYS, now: NOW, step: "day" });
    expect(after.meta.days).toBe("totals");
    expect(after.points.map((p) => p.current.pageviews)).toEqual([null, 2, 1, 0]);
    expect(
      after.points.map((p) => ({
        time: p.time,
        visitors: p.current.visitors,
        pageviews: p.current.pageviews,
      })),
    ).toEqual(before);
    // A later change of the project's time zone leaves saved days where they are, and says so.
    await db.update(schema.projects).set({ timeZone: "UTC" }).where(sql`id = ${projectId}`);
    const moved = await overview(s(), { projectId, range: DAYS, now: NOW });
    expect((moved.meta.notes ?? []).join(" ")).toMatch(
      /Days saved by raw data retention are days in America\/New_York/,
    );
  });
});

describe.skipIf(!url)("raw retention keeps the long tail of pages per month", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const s = () => ({ db, analytics });
  const q = (range: StatsQuery["range"]): StatsQuery => ({ projectId, range, now: NOW });
  const JAN = { from: "2026-01-01", to: "2026-01-31" };
  /** 5 January: /a three times, /b twice, /c once; 6 January: /c twice, /d once. One visit each. */
  const VIEWS: [string, string][] = [
    ["/a", "2026-01-05T10:00:00Z"],
    ["/a", "2026-01-05T10:10:00Z"],
    ["/a", "2026-01-05T10:20:00Z"],
    ["/b", "2026-01-05T11:00:00Z"],
    ["/b", "2026-01-05T11:10:00Z"],
    ["/c", "2026-01-05T12:00:00Z"],
    ["/c", "2026-01-06T12:00:00Z"],
    ["/c", "2026-01-06T12:10:00Z"],
    ["/d", "2026-01-06T13:00:00Z"],
  ];
  const pages = async (range: StatsQuery["range"]) =>
    (await top(s(), { ...q(range), by: "page" })).rows
      .map((r) => ({
        value: r.value,
        visitors: r.visitors,
        visits: r.visits,
        pageviews: r.pageviews,
      }))
      .sort((x, y) => String(x.value).localeCompare(String(y.value)));
  const chart = async (step: "day" | "month", page: string) =>
    (await overTime(s(), { ...q(JAN), step, filters: [{ field: "page", values: [page] }] })).points
      .filter((p) => p.current.pageviews)
      .map((p) => ({ time: p.time, pageviews: p.current.pageviews }));

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-retention-tail-"));
    analytics = new AnalyticsEngine(dir);
    const [p] = await db
      .insert(schema.projects)
      .values({ name: "Long tail", timeZone: "UTC", rawKeepMonths: 3 })
      .returning();
    projectId = p?.id as string;
    const c = await addTestConnector(db, projectId, {
      type: "umami",
      name: "Umami",
      config: {},
      hostnames: ["site.com"],
      saltPeriod: "month",
    });
    connectorId = c.id;
    await db
      .insert(schema.syncState)
      .values({ connectorId, stream: "data", cursor: new Date(NOW.getTime() - 3_600_000) });
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: VIEWS.map(([, at], i) => ({
            sourceVisitorId: `x${i}`,
            firstSeenAt: new Date(at),
            lastSeenAt: new Date(at),
          })),
          visits: VIEWS.map(([, at], i) => ({
            sourceVisitId: `v${i}`,
            sourceVisitorId: `x${i}`,
            startedAt: new Date(at),
            endedAt: new Date(at),
          })),
          pageviews: VIEWS.map(([path, at], i) => ({
            sourcePageviewId: `p${i}`,
            sourceVisitId: `v${i}`,
            sourceVisitorId: `x${i}`,
            viewedAt: new Date(at),
            hostname: "site.com",
            urlPath: path,
          })),
          events: [],
        },
      ),
    );
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("lists every page of a whole month from its month rows, and the days' (other) rows elsewhere", async () => {
    const month = await pages(JAN);
    const monthChart = await chart("month", "/c");
    expect(month.map((p) => [p.value, p.pageviews])).toEqual([
      ["/a", 3],
      ["/b", 2],
      ["/c", 3],
      ["/d", 1],
    ]);
    // Each saved day keeps only its most viewed page one by one.
    const caps = { ...RETENTION_CAPS };
    Object.assign(RETENTION_CAPS, { pageDay: 1, splitDay: 1, weekPages: 1 });
    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now: NOW },
    ).finally(() => Object.assign(RETENTION_CAPS, caps));
    expect(done[0]).toMatchObject({ saved: ["2026-01"], more: false });
    await refreshAnalytics(conn, connectorId, { dir });
    // A whole month: every page, as before; its month chart step too.
    expect(await pages(JAN)).toEqual(month);
    expect(await chart("month", "/c")).toEqual(monthChart);
    // Other ranges: the days' most viewed pages and an (other) row; the total stays.
    const part = await top(s(), { ...q({ from: "2026-01-05", to: "2026-01-10" }), by: "page" });
    expect(
      part.rows
        .map((r) => [r.value, r.pageviews])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    ).toEqual([
      ["(other)", 4],
      ["/a", 3],
      ["/c", 2],
    ]);
    expect((part.meta.notes ?? []).join(" ")).toMatch(
      /raw data retention kept only the most viewed pages one by one .* a page outside them has at least these numbers on those days, and so has a page group .*\. Ranges of whole saved months list every page/,
    );
    // A day chart of /c: 5 January's view is in that day's (other) row.
    expect(await chart("day", "/c")).toEqual([{ time: "2026-01-06T00:00", pageviews: 2 }]);
    const total = await overview(s(), q({ from: "2026-01-05", to: "2026-01-10" }));
    expect(total.current.pageviews).toBe(9);
  });
});
