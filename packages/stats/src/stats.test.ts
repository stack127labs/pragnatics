import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, refreshAllAnalytics } from "@pragnatics/analytics";
import {
  compareDayMetrics,
  type EventRecord,
  ingestBatch,
  ingestEventProperties,
  type PageviewRecord,
  parseTagHit,
  type RawBatch,
  TagCollector,
  tagConfig,
} from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  inGroupSql,
  linkConnector,
  resetDatabase,
  schema,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Filter } from "./filters.ts";
import { groupTables } from "./group-tables.ts";
import {
  addPages,
  addRule,
  createGroup,
  deleteGroup,
  groupNumbers,
  groupPages,
  groupPageviews,
  listGroups,
  previewGroup,
  removeListed,
  removePages,
  removeRule,
  renameGroup,
} from "./groups.ts";
import * as noted from "./index.ts";
import { UNKNOWN_GROUP_NOTE } from "./index.ts";
import { compareRange, customRange, presetRange } from "./range.ts";
import {
  detail,
  eventProperties,
  markIncomplete,
  type OverTime,
  overTime,
  overview,
  top,
} from "./stats.ts";

describe("filters as text", () => {
  it("reads an empty value as no value: alone, with others, and for is not", () => {
    expect(noted.parseFilter("referrer=")).toEqual({ field: "referrer", op: "is", values: [""] });
    expect(noted.parseFilter("referrer=example.com,").values).toEqual(["example.com", ""]);
    expect(noted.parseFilter("!country=")).toEqual({
      field: "country",
      op: "is",
      values: [""],
      not: true,
    });
  });
});

describe("time ranges", () => {
  const day = "2026-11-21"; // a Saturday
  it.each([
    ["today", "2026-11-21", "2026-11-22"],
    ["yesterday", "2026-11-20", "2026-11-21"],
    ["last_7_days", "2026-11-15", "2026-11-22"],
    ["last_30_days", "2026-10-23", "2026-11-22"],
    ["this_week", "2026-11-16", "2026-11-22"],
    ["last_week", "2026-11-09", "2026-11-16"],
    ["this_month", "2026-11-01", "2026-11-22"],
    ["last_month", "2026-10-01", "2026-11-01"],
    ["this_year", "2026-01-01", "2026-11-22"],
    ["last_year", "2025-01-01", "2026-01-01"],
  ] as const)("%s", (preset, start, end) => {
    expect(presetRange(preset, day)).toEqual({ start, end });
  });

  it("compares calendar months day for day and rolling ranges by length", () => {
    expect(compareRange(presetRange("this_month", day), "previous", "this_month")).toEqual({
      start: "2026-10-01",
      end: "2026-10-22",
    });
    // March so far (31 days) against February, which is shorter: stop at its end.
    expect(
      compareRange({ start: "2026-03-01", end: "2026-04-01" }, "previous", "this_month"),
    ).toEqual({ start: "2026-02-01", end: "2026-03-01" });
    expect(compareRange(presetRange("last_month", day), "previous", "last_month")).toEqual({
      start: "2026-09-01",
      end: "2026-10-01",
    });
    expect(compareRange(presetRange("last_7_days", day), "previous", "last_7_days")).toEqual({
      start: "2026-11-08",
      end: "2026-11-15",
    });
    expect(compareRange({ start: "2024-02-29", end: "2024-03-01" }, "year")).toEqual({
      start: "2023-02-28",
      end: "2023-03-01",
    });
    expect(() => compareRange({ start: "2024-01-01", end: "2026-01-01" }, "year")).toThrow(
      "one year or less",
    );
  });

  it("compares with a year earlier around leap day", () => {
    const year = (start: string, end: string) => compareRange({ start, end }, "year");
    // 29 February 2028 alone, and 28 February alone: one day each.
    expect(year("2028-02-29", "2028-03-01")).toEqual({ start: "2027-02-28", end: "2027-03-01" });
    expect(year("2028-02-28", "2028-02-29")).toEqual({ start: "2027-02-28", end: "2027-03-01" });
    // 28 February 2029 alone stays one day, not 28 and 29 February 2028.
    expect(year("2029-02-28", "2029-03-01")).toEqual({ start: "2028-02-28", end: "2028-02-29" });
    // Ranges ending 28 or 29 February.
    expect(year("2028-02-20", "2028-02-29")).toEqual({ start: "2027-02-20", end: "2027-03-01" });
    expect(year("2028-02-20", "2028-03-01")).toEqual({ start: "2027-02-20", end: "2027-03-01" });
    expect(year("2029-02-20", "2029-03-01")).toEqual({ start: "2028-02-20", end: "2028-02-29" });
    // Ranges crossing leap day keep their dates.
    expect(year("2028-02-25", "2028-03-06")).toEqual({ start: "2027-02-25", end: "2027-03-06" });
    expect(year("2029-02-25", "2029-03-06")).toEqual({ start: "2028-02-25", end: "2028-03-06" });
    // Whole months stay whole months.
    expect(year("2029-02-01", "2029-03-01")).toEqual({ start: "2028-02-01", end: "2028-03-01" });
    expect(year("2028-02-01", "2028-03-01")).toEqual({ start: "2027-02-01", end: "2027-03-01" });
    expect(year("2029-01-01", "2030-01-01")).toEqual({ start: "2028-01-01", end: "2029-01-01" });
    // Other ranges are unchanged by the leap-day rule.
    expect(year("2026-10-30", "2026-11-29")).toEqual({ start: "2025-10-30", end: "2025-11-29" });
    expect(year("2026-03-31", "2026-04-01")).toEqual({ start: "2025-03-31", end: "2025-04-01" });
  });

  it("checks custom dates", () => {
    expect(customRange("2026-11-01", "2026-11-01")).toEqual({
      start: "2026-11-01",
      end: "2026-11-02",
    });
    expect(() => customRange("2026-11-02", "2026-11-01")).toThrow("before");
    expect(() => customRange("21-11-2026", "2026-11-01")).toThrow("2026-11-21");
  });
});

describe("incomplete steps", () => {
  const chart = (step: "hour" | "day", times: string[], meta: Partial<OverTime["meta"]>) =>
    ({
      step,
      meta: {
        timeZone: "UTC",
        range: { start: "", end: "", from: "", to: "2026-12-13T00:00:00.000Z" },
        ...meta,
      },
      points: times.map((time) => ({ time, current: { visitors: 1, pageviews: 2 } })),
    }) as unknown as OverTime;
  const marked = (c: OverTime) => c.points.filter((p) => p.incomplete).map((p) => p.time);

  it("judges days in the chart's time zone when it has one", () => {
    // 19:00 UTC on 11 December: 00:30 on the 12th in India.
    const now = new Date("2026-12-11T19:00:00Z");
    const days = ["2026-12-10T00:00", "2026-12-11T00:00", "2026-12-12T00:00"];
    expect(marked(markIncomplete(chart("day", days, {}), now))).toEqual(["2026-12-11T00:00"]);
    expect(
      marked(markIncomplete(chart("day", days, { chartTimeZone: "Asia/Kolkata" }), now)),
    ).toEqual(["2026-12-12T00:00"]);
  });

  it("never marks a step without numbers, and clears a mark left on one", () => {
    const now = new Date("2026-12-12T05:30:00Z");
    const c = chart("hour", ["2026-12-12T05:00Z", "2026-12-12T06:00Z"], {});
    const [a, b] = c.points;
    if (!a || !b) throw new Error("No points");
    a.current = { ...a.current, visitors: null, pageviews: null };
    a.incomplete = true;
    expect(marked(markIncomplete(c, now))).toEqual([]);
    // Ends at the range's end: a range that ended before now has none.
    const ended = chart("day", ["2026-12-11T00:00"], {
      range: { start: "", end: "", from: "", to: "2026-12-12T00:00:00.000Z" },
    });
    expect(marked(markIncomplete(ended, now))).toEqual([]);
  });
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("stats", () => {
  let conn: ReturnType<typeof createDb>;
  let dir: string;
  let analytics: AnalyticsEngine;
  /** Brings the counting copy up to date, then asks it. */
  const s = async () => {
    await refreshAllAnalytics(conn, { dir });
    return { db: conn.db, analytics };
  };
  let projectId: string;
  let connectorId: string;
  // 17:30 in India on Saturday 21 November.
  const now = new Date("2026-11-21T12:00:00Z");
  const base = () => ({ projectId, now });

  beforeAll(async () => {
    conn = createDb(url as string);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-analytics-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(conn.db);
    const { db } = conn;
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "Asia/Kolkata" })
      .returning();
    if (!project) throw new Error("No project");
    projectId = project.id;
    connectorId = (
      await addTestConnector(db, projectId, {
        name: "Umami",
        type: "umami",
        hostnames: ["site.com"],
      })
    ).id;

    const t = (iso: string) => new Date(iso);
    const view = (
      id: string,
      visit: string,
      visitor: string,
      at: string,
      path: string,
      extra: Partial<PageviewRecord> = {},
    ): PageviewRecord => ({
      sourcePageviewId: id,
      sourceVisitId: visit,
      sourceVisitorId: visitor,
      viewedAt: t(at),
      hostname: "site.com",
      urlPath: path,
      ...extra,
    });
    const event = (
      id: string,
      visit: string,
      visitor: string,
      at: string,
      name: string,
    ): EventRecord => ({
      sourceEventId: id,
      sourceVisitId: visit,
      sourceVisitorId: visitor,
      occurredAt: t(at),
      name,
      hostname: "site.com",
      urlPath: "/blog",
      hasProperties: true,
    });
    const visitor = (id: string, at: string, country: string, device: string) => ({
      sourceVisitorId: id,
      firstSeenAt: t(at),
      lastSeenAt: t(at),
      country,
      device,
    });
    const visit = (id: string, who: string, at: string, end = at) => ({
      sourceVisitId: id,
      sourceVisitorId: who,
      startedAt: t(at),
      endedAt: t(end),
    });
    const batch: RawBatch = {
      visitors: [
        visitor("a", "2026-11-20T10:00:00Z", "IN", "mobile"),
        visitor("b", "2026-11-20T20:00:00Z", "US", "desktop"),
        visitor("c", "2026-11-19T05:00:00Z", "US", "mobile"),
        visitor("d", "2026-11-10T05:00:00Z", "GB", "desktop"),
      ],
      visits: [
        visit("v1", "a", "2026-11-20T10:00:00Z", "2026-11-20T10:01:40Z"),
        visit("v2", "b", "2026-11-20T20:00:00Z"),
        visit("v3", "c", "2026-11-19T05:00:00Z", "2026-11-19T05:00:30Z"),
        visit("v4", "d", "2026-11-10T05:00:00Z"),
      ],
      pageviews: [
        view("p1", "v1", "a", "2026-11-20T10:00:00Z", "/blog", { referrerDomain: "google.com" }),
        view("p2", "v1", "a", "2026-11-20T10:01:40Z", "/blog/first-post"),
        // 01:30 on the 21st in India.
        view("p3", "v2", "b", "2026-11-20T20:00:00Z", "/docs/setup", {
          referrerDomain: "www.site.com",
        }),
        view("p4", "v3", "c", "2026-11-19T05:00:00Z", "/blog"),
        view("p5", "v4", "d", "2026-11-10T05:00:00Z", "/blog-old"),
      ],
      events: [event("e1", "v3", "c", "2026-11-19T05:00:30Z", "signup")],
    };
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
    const [e1] = await db.select().from(schema.events);
    if (!e1) throw new Error("No event");
    await db.transaction((tx) =>
      ingestEventProperties(tx, { connectorId }, e1, [
        { key: "plan", value: { type: "text", value: "pro" } },
        { key: "seats", value: { type: "number", value: "3" } },
      ]),
    );
  });
  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("counts the overview in the project's time zone, with the change from the period before", async () => {
    const result = await overview(await s(), {
      ...base(),
      range: "last_7_days",
      compare: "previous",
    });
    expect(result.meta.range).toEqual({
      start: "2026-11-15",
      end: "2026-11-21",
      from: "2026-11-14T18:30:00.000Z",
      to: "2026-11-21T18:30:00.000Z",
    });
    // Engaged visits (Pragnatics' rule): v1 has 2 pages, and v3 one page with a
    // signup 30 seconds later (visit time runs to the last activity). v2 is
    // one page: not engaged.
    expect(result.current).toEqual({
      visitors: 3,
      visits: 3,
      pageviews: 4,
      pagesPerVisit: 1.33,
      bounceRate: 33.3,
      // (100 + 0 + 30) / 3: v3's time runs to its signup.
      avgVisitDuration: 43,
      events: 1,
      engagedVisits: 2,
      engagementRate: 66.7,
      // This test connector never resets visitor IDs: a, b and c are first seen in the range.
      newVisitors: 3,
      keyEvents: null,
      revenue: null,
    });
    expect(result.previous).toMatchObject({ visitors: 1, pageviews: 1, bounceRate: 100 });
    // The first pageview (10 November) is inside the compared week: it keeps
    // its numbers, but a change against part of a week would be made up.
    expect(result.meta.previous?.partial).toBe(true);
    expect(Object.values(result.change ?? {}).every((v) => v === null)).toBe(true);
    expect(result.meta.notes?.[0]).toBe(
      "No data before 10 Nov 2026, so the earlier period is only partly covered and no change is shown.",
    );
  });

  it("compares with nothing (null, not 0) before the connector's first pageview", async () => {
    const result = await overview(await s(), {
      ...base(),
      range: { from: "2026-11-10", to: "2026-11-16" },
      compare: "previous",
    });
    expect(result.current.pageviews).toBeGreaterThan(0);
    expect(result.previous).toMatchObject({ visitors: null, pageviews: null });
    expect(result.meta.previous?.noData).toBe(true);
    expect(result.meta.notes?.[0]).toBe("No data before 10 Nov 2026 to compare with.");
    // A range wholly before the first pageview: unknown too, not 0.
    const before = await overview(await s(), {
      ...base(),
      range: { from: "2026-01-05", to: "2026-01-11" },
      compare: "previous",
    });
    expect(before.current).toMatchObject({ visitors: null, pageviews: null });
    expect(before.previous).toMatchObject({ visitors: null, pageviews: null });
    expect(before.meta.notes?.[0]).toBe("No data before 10 Nov 2026.");
    // The compared week with data keeps its numbers (a real 0 too).
    const real = await overview(await s(), {
      ...base(),
      range: "last_7_days",
      compare: "previous",
    });
    expect(real.previous?.visitors).toBe(1);
    expect(real.meta.previous?.noData).toBeUndefined();
  });

  it("matches the daily check's counting for the same day", async () => {
    await conn.db
      .update(schema.projects)
      .set({ timeZone: "UTC" })
      .where(eq(schema.projects.id, projectId));
    try {
      const day = await overview(await s(), {
        ...base(),
        range: { from: "2026-11-20", to: "2026-11-20" },
      });
      const check = await compareDayMetrics(
        conn.db,
        connectorId,
        new Date("2026-11-20T00:00:00Z"),
        new Date("2026-11-21T00:00:00Z"),
        [],
        { pageviews: 0, visits: 0, visitors: 0, bounces: 0, totaltime: 0 },
      );
      expect(check.pragnatics).toEqual({
        pageviews: 3,
        visits: 2,
        visitors: 2,
        bounces: 1,
        totaltime: 100,
      });
      expect(day.current).toMatchObject({
        pageviews: 3,
        visits: 2,
        visitors: 2,
        bounceRate: 50,
        avgVisitDuration: 50,
      });
    } finally {
      await conn.db
        .update(schema.projects)
        .set({ timeZone: "Asia/Kolkata" })
        .where(eq(schema.projects.id, projectId));
    }
  });

  it("charts each local day, with zeros for empty days", async () => {
    const chart = await overTime(await s(), { ...base(), range: "last_7_days" });
    expect(chart.step).toBe("day");
    expect(chart.points.map((p) => [p.time.slice(0, 10), p.current.pageviews])).toEqual([
      ["2026-11-15", 0],
      ["2026-11-16", 0],
      ["2026-11-17", 0],
      ["2026-11-18", 0],
      ["2026-11-19", 1],
      ["2026-11-20", 2],
      ["2026-11-21", 1],
    ]);
    expect(chart.points.at(-2)?.current).toMatchObject({ visitors: 1, avgVisitDuration: 100 });
  });

  describe("marks the step still going on as incomplete", () => {
    // `now` is 17:30 on 21 November in India.
    const marked = (chart: Awaited<ReturnType<typeof overTime>>) =>
      chart.points.filter((p) => p.incomplete).map((p) => p.time);

    it("today by day, this hour, this week and this month", async () => {
      const stats = await s();
      const days = await overTime(stats, { ...base(), range: "last_7_days", step: "day" });
      expect(marked(days)).toEqual(["2026-11-21T00:00"]);
      expect(days.points.at(-1)?.incomplete).toBe(true);

      const hours = await overTime(stats, { ...base(), range: "today", step: "hour" });
      expect(marked(hours)).toEqual(["2026-11-21T17:00+05:30"]);
      // Hours after now have no numbers, and are never marked.
      const later = hours.points.filter((p) => p.time > "2026-11-21T17:00+05:30");
      expect(later.length).toBe(6);
      expect(later.every((p) => p.current.pageviews === null && !p.incomplete)).toBe(true);

      const weeks = await overTime(stats, { ...base(), range: "last_30_days", step: "week" });
      expect(marked(weeks)).toEqual([weeks.points.at(-1)?.time]);
      expect(weeks.points.at(-1)?.time.slice(0, 10)).toBe("2026-11-16");

      const months = await overTime(stats, { ...base(), range: "last_90_days", step: "month" });
      expect(marked(months)).toEqual(["2026-11-01T00:00"]);
    });

    it("never on a finished range, nor on the compared points", async () => {
      const stats = await s();
      for (const range of [
        "yesterday",
        "last_month",
        "last_week",
        { from: "2026-11-01", to: "2026-11-20" },
      ] as const) {
        const chart = await overTime(stats, { ...base(), range });
        expect(marked(chart)).toEqual([]);
      }
      const compared = await overTime(stats, {
        ...base(),
        range: "last_7_days",
        compare: "previous",
      });
      expect(marked(compared)).toEqual(["2026-11-21T00:00"]);
      expect(JSON.stringify(compared.points.slice(0, -1))).not.toContain("incomplete");
    });

    it("in the project's time zone", async () => {
      // 19:00 UTC on 21 November: 00:30 on the 22nd in India.
      const late = new Date("2026-11-21T19:00:00Z");
      const india = await overTime(await s(), {
        projectId,
        now: late,
        range: "last_7_days",
        step: "day",
      });
      expect(marked(india)).toEqual(["2026-11-22T00:00"]);
      await conn.db
        .update(schema.projects)
        .set({ timeZone: "UTC" })
        .where(eq(schema.projects.id, projectId));
      try {
        const utc = await overTime(await s(), {
          projectId,
          now: late,
          range: "last_7_days",
          step: "day",
        });
        expect(marked(utc)).toEqual(["2026-11-21T00:00"]);
      } finally {
        await conn.db
          .update(schema.projects)
          .set({ timeZone: "Asia/Kolkata" })
          .where(eq(schema.projects.id, projectId));
      }
    });
  });

  it("times a visit from its first to its last activity, events included", async () => {
    // 19 November: v3 only, one pageview of /blog and a signup on /blog 30 seconds later.
    const day = { ...base(), range: { from: "2026-11-19", to: "2026-11-19" } };
    const stats = await s();
    expect((await overview(stats, day)).current).toMatchObject({
      visits: 1,
      pageviews: 1,
      avgVisitDuration: 30,
    });
    const chart = await overTime(stats, { ...day, step: "day" });
    expect(chart.points[0]?.current).toMatchObject({ visits: 1, avgVisitDuration: 30 });
    const hours = await overTime(stats, { ...day, step: "hour" });
    expect(hours.points.find((p) => p.current.visits)?.current.avgVisitDuration).toBe(30);
    const countries = await top(stats, { ...day, by: "country" });
    expect(countries.rows).toMatchObject([{ value: "US", visits: 1, avgVisitDuration: 30 }]);
    // Filters choose the pageviews and events as before: the signup is on /blog.
    const filtered = (filters: Filter[]) => overview(stats, { ...day, filters });
    expect((await filtered([{ field: "page", values: ["/blog"] }])).current).toMatchObject({
      avgVisitDuration: 30,
    });
    expect((await filtered([{ field: "event", values: ["signup"] }])).current).toMatchObject({
      visits: 1,
      avgVisitDuration: 30,
    });
    expect((await filtered([{ field: "page", values: ["/docs"] }])).current).toMatchObject({
      visits: 0,
      avgVisitDuration: null,
    });
  });

  it("filters a path with everything under it, but not look-alike paths", async () => {
    const all = { ...base(), range: "all_time" as const };
    const exact = await overview(await s(), {
      ...all,
      filters: [{ field: "page", values: ["/blog"] }],
    });
    expect(exact.current.pageviews).toBe(2);
    const under = await overview(await s(), {
      ...all,
      filters: [{ field: "page", op: "starts_with", values: ["/blog"] }],
    });
    expect(under.current).toMatchObject({ pageviews: 3, visitors: 2 });
    const notUnder = await overview(await s(), {
      ...all,
      filters: [{ field: "page", op: "starts_with", values: ["/blog"], not: true }],
    });
    expect(notUnder.current.pageviews).toBe(2); // /docs/setup and /blog-old
  });

  it("combines filters: all must match, values within one are any of them", async () => {
    const q = async (filters: Parameters<typeof overview>[1]["filters"]) =>
      overview(await s(), { ...base(), range: "last_7_days", filters });
    expect(
      (
        await q([
          { field: "country", values: ["US"] },
          { field: "device", values: ["mobile"] },
        ])
      ).current.visitors,
    ).toBe(1);
    expect((await q([{ field: "country", values: ["US", "IN"] }])).current.visitors).toBe(3);
    expect((await q([{ field: "channel", values: ["Organic search"] }])).current.pageviews).toBe(2);
    expect((await q([{ field: "event", values: ["signup"] }])).current).toMatchObject({
      visitors: 1,
      pageviews: 1,
      events: 1,
    });
    expect((await q([{ field: "event", values: ["signup"], not: true }])).current.visitors).toBe(2);
    expect((await q([{ field: "property", key: "plan", values: ["pro"] }])).current.visitors).toBe(
      1,
    );
    expect((await q([{ field: "property", key: "plan", values: ["free"] }])).current.visitors).toBe(
      0,
    );
  });

  it("filters by no value (the empty value) exactly as the (none) and Unknown rows count", async () => {
    const stats = await s();
    const week = { ...base(), range: "last_7_days" as const };
    const all = (await overview(stats, week)).current;
    // Referrer: no referrer, and the site's own links (www.site.com), as the row.
    // A visit field (referrer, UTM), a visitor field (region) and a pageview
    // field (title): every one has rows with no value in this data.
    for (const by of ["referrer", "utm_source", "region", "title"] as const) {
      const rows = (await top(stats, { ...week, by })).rows;
      const empty = rows.find((r) => r.value === null || r.value === "");
      expect(empty, by).toBeDefined();
      const is = (await overview(stats, { ...week, filters: [{ field: by, values: [""] }] }))
        .current;
      const not = (
        await overview(stats, { ...week, filters: [{ field: by, values: [""], not: true }] })
      ).current;
      expect([is.visitors, is.visits, is.pageviews], by).toEqual([
        empty?.visitors,
        empty?.visits,
        empty?.pageviews,
      ]);
      expect(not.pageviews, by).toBe((all.pageviews ?? 0) - (empty?.pageviews ?? 0));
      if (by !== "title") expect(not.visits, by).toBe((all.visits ?? 0) - (empty?.visits ?? 0));
    }
    // With another value: google.com or no referrer is every view here.
    const either = await overview(stats, {
      ...week,
      filters: [{ field: "referrer", values: ["google.com", ""] }],
    });
    expect(either.current.pageviews).toBe(all.pageviews);
    // Every referrer row's pageviews, then the empty one, as a list filtered by it.
    const onlyEmpty = await top(stats, {
      ...week,
      by: "page",
      filters: [{ field: "referrer", values: [""] }],
    });
    expect(onlyEmpty.rows.map((r) => [r.value, r.pageviews])).toEqual([
      ["/blog", 1],
      ["/docs/setup", 1],
    ]);
    // An event has no title: "is (none)" leaves events out, as any title does.
    expect(
      (await overview(stats, { ...week, filters: [{ field: "title", values: [""] }] })).current
        .events,
    ).toBe(0);
    // A property with no value: none here.
    expect(
      (
        await overview(stats, {
          ...week,
          filters: [{ field: "property", key: "plan", values: [""] }],
        })
      ).current.visitors,
    ).toBe(0);
  });

  it("ranks top pages with entries, and visitor breakdowns with visit numbers", async () => {
    const pages = await top(await s(), { ...base(), range: "last_7_days", by: "page" });
    // The connector has no key events or revenue: null. New visitors: first seen in the range.
    const none = { keyEvents: null, revenue: null };
    expect(pages.rows).toEqual([
      {
        value: "/blog",
        visitors: 2,
        visits: 2,
        pageviews: 2,
        bounceRate: 0,
        avgVisitDuration: 15,
        engagedVisits: 2,
        engagementRate: 100,
        entries: 2,
        exits: 1,
        newVisitors: 2,
        ...none,
      },
      {
        value: "/blog/first-post",
        visitors: 1,
        visits: 1,
        pageviews: 1,
        bounceRate: 0,
        avgVisitDuration: 0,
        engagedVisits: 1,
        engagementRate: 100,
        entries: 0,
        exits: 1,
        newVisitors: 1,
        ...none,
      },
      {
        value: "/docs/setup",
        visitors: 1,
        visits: 1,
        pageviews: 1,
        bounceRate: 100,
        avgVisitDuration: 0,
        engagedVisits: 0,
        engagementRate: 0,
        entries: 1,
        exits: 1,
        newVisitors: 1,
        ...none,
      },
    ]);
    const countries = await top(await s(), {
      ...base(),
      range: "last_7_days",
      by: "country",
      compare: "previous",
    });
    // v2 (one page) is not engaged; v3 (one page and a signup 30 seconds later) is.
    expect(countries.rows[0]).toMatchObject({
      value: "US",
      visitors: 2,
      bounceRate: 50,
      engagedVisits: 1,
      change: { visitors: null },
    });
    const referrers = await top(await s(), { ...base(), range: "last_7_days", by: "referrer" });
    // The link from www.site.com is the site itself, so it has no referrer.
    expect(referrers.rows.map((r) => [r.value, r.visitors])).toEqual([
      [null, 2],
      ["google.com", 1],
    ]);
    const paged = await top(await s(), {
      ...base(),
      range: "last_7_days",
      by: "page",
      limit: 1,
      offset: 1,
    });
    expect(paged).toMatchObject({ rows: [{ value: "/blog/first-post" }], more: true });
  });

  it("searches and sorts every row of a top list, with paging", async () => {
    const stats = await s();
    const week = { ...base(), range: "last_7_days" as const };
    const values = (list: { rows: { value: string | null }[] }) => list.rows.map((r) => r.value);
    // Search: any case, the trimmed text; empty is no search.
    expect(values(await top(stats, { ...week, by: "page", search: " BLOG " }))).toEqual([
      "/blog",
      "/blog/first-post",
    ]);
    expect(await top(stats, { ...week, by: "page", search: "  " })).toEqual(
      await top(stats, { ...week, by: "page" }),
    );
    // Countries also match their English name.
    expect(values(await top(stats, { ...week, by: "country", search: "united st" }))).toEqual([
      "US",
    ]);
    // A number from the ranking step; ties keep the default order (visitors, then value).
    expect(
      values(await top(stats, { ...week, by: "page", sort: "pageviews", dir: "asc" })),
    ).toEqual(["/blog/first-post", "/docs/setup", "/blog"]);
    // A number counted for every row: entries (/blog 2, /docs/setup 1, /blog/first-post 0).
    expect(values(await top(stats, { ...week, by: "page", sort: "entries" }))).toEqual([
      "/blog",
      "/docs/setup",
      "/blog/first-post",
    ]);
    const asc = { ...week, by: "page" as const, sort: "entries", dir: "asc" as const };
    expect(values(await top(stats, asc))).toEqual(["/blog/first-post", "/docs/setup", "/blog"]);
    expect(await top(stats, { ...asc, limit: 1, offset: 1 })).toMatchObject({
      rows: [{ value: "/docs/setup", entries: 1, exits: 1, visitors: 1 }],
      more: true,
    });
    expect(await top(stats, { ...asc, limit: 1, offset: 2 })).toMatchObject({
      rows: [{ value: "/blog", entries: 2 }],
      more: false,
    });
    expect(values(await top(stats, { ...asc, search: "blog" }))).toEqual([
      "/blog/first-post",
      "/blog",
    ]);
    // By name: asc by default; a null value is last both ways.
    expect(values(await top(stats, { ...week, by: "referrer", sort: "value" }))).toEqual([
      "google.com",
      null,
    ]);
    expect(
      values(await top(stats, { ...week, by: "referrer", sort: "value", dir: "desc" })),
    ).toEqual(["google.com", null]);
    expect(values(await top(stats, { ...week, by: "page", sort: "value", dir: "desc" }))).toEqual([
      "/docs/setup",
      "/blog/first-post",
      "/blog",
    ]);
    // A visit number on a visitor breakdown (US 50%, IN 0%).
    expect(values(await top(stats, { ...week, by: "country", sort: "bounceRate" }))).toEqual([
      "US",
      "IN",
    ]);
    expect(
      values(await top(stats, { ...week, by: "event", search: "SIGN", sort: "events" })),
    ).toEqual(["signup"]);
    expect(values(await top(stats, { ...week, by: "event", search: "nope" }))).toEqual([]);
    // Mistakes.
    await expect(top(stats, { ...week, by: "country", sort: "entries" })).rejects.toThrow(
      /can't sort by "entries"\. Sort by one of: value, visitors, visits/,
    );
    await expect(top(stats, { ...week, by: "page", search: "x".repeat(201) })).rejects.toThrow(
      "search can be at most 200 characters",
    );
  });

  it("lists events and splits one by a property of any type", async () => {
    const events = await top(await s(), { ...base(), range: "last_7_days", by: "event" });
    expect(events.rows).toEqual([{ value: "signup", visitors: 1, visits: 1, events: 1 }]);
    const seats = await top(await s(), {
      ...base(),
      range: "last_7_days",
      by: "property",
      key: "seats",
      filters: [{ field: "event", values: ["signup"] }],
    });
    expect(seats.rows).toEqual([{ value: "3", visitors: 1, visits: 1, events: 1 }]);
    const keys = await eventProperties(await s(), {
      ...base(),
      range: "last_7_days",
      event: "signup",
    });
    expect(keys.properties).toEqual([
      { key: "plan", events: 1 },
      { key: "seats", events: 1 },
    ]);
  });

  it("gives everything about one item", async () => {
    const result = await detail(await s(), {
      ...base(),
      range: "last_7_days",
      item: { field: "page", op: "starts_with", values: ["/blog"] },
    });
    expect(result.overview.current).toMatchObject({ visitors: 2, pageviews: 3 });
    expect(result.top.country?.rows.map((r) => r.value)).toEqual(["IN", "US"]);
    expect(result.top.event?.rows).toEqual([
      { value: "signup", visitors: 1, visits: 1, events: 1 },
    ]);
  });

  it("counts page groups from listed pages and path rules, as filters and as a breakdown", async () => {
    const { db } = conn;
    await createGroup(db, projectId, "Setup");
    await createGroup(db, projectId, "Blog");
    await expect(createGroup(db, projectId, "Setup")).rejects.toThrow("already exists");
    expect(
      await addPages(
        db,
        projectId,
        "Setup",
        ["https://www.site.com/Docs/Setup/", "/docs/setup"],
        "import",
      ),
    ).toEqual({ added: 1, alreadyThere: 0, pages: 1, invalid: { count: 0, examples: [] } });
    expect(await addRule(db, projectId, "Blog", "starts_with", "/Blog/")).toEqual({
      kind: "starts_with",
      value: "/blog",
    });

    const all = { ...base(), range: "all_time" as const };
    const setup = await overview(await s(), {
      ...all,
      filters: [{ field: "group", values: ["Setup"] }],
    });
    expect(setup.current).toMatchObject({ pageviews: 1, visitors: 1 });
    const notCodes = await overview(await s(), {
      ...all,
      filters: [{ field: "group", values: ["Blog"], not: true }],
    });
    expect(notCodes.current.pageviews).toBe(2); // /docs/setup and /blog-old
    const ids = Object.fromEntries((await listGroups(db, projectId)).map((g) => [g.name, g.id]));
    const groups = await top(await s(), { ...all, by: "group" });
    expect(groups.rows).toMatchObject([
      { value: ids.Blog, label: "Blog", visitors: 2, visits: 2, pageviews: 3, keyEvents: null },
      { value: ids.Setup, label: "Setup", visitors: 1, visits: 1, pageviews: 1, keyEvents: null },
    ]);
    // search and sort=value use the name.
    const found = await top(await s(), { ...all, by: "group", search: "set", sort: "value" });
    expect(found.rows.map((r) => r.label)).toEqual(["Setup"]);
    const usCodes = await overview(await s(), {
      ...all,
      filters: [
        { field: "group", values: ["Blog"] },
        { field: "country", values: ["US"] },
      ],
    });
    expect(usCodes.current).toMatchObject({ visitors: 1, pageviews: 1 });

    expect((await groupPages(await s(), projectId, "Blog", { now })).pages).toEqual([
      { page: "/blog", how: ["rule: starts_with /blog"], pageviews: 2 },
      { page: "/blog/first-post", how: ["rule: starts_with /blog"], pageviews: 1 },
    ]);
    expect(await listGroups(db, projectId)).toEqual([
      {
        id: ids.Blog,
        name: "Blog",
        rules: [{ kind: "starts_with", value: "/blog" }],
        pages: {},
        breadcrumbLevel: null,
      },
      { id: ids.Setup, name: "Setup", rules: [], pages: { import: 1 }, breadcrumbLevel: null },
    ]);
    await renameGroup(db, projectId, "Setup", "Getting started");
    expect(await removePages(db, projectId, "Getting started", ["/docs/setup"])).toEqual({
      removed: 1,
    });
  });

  it("says when a group filter names no group, in the answers the API, MCP and CLI give", async () => {
    const { db } = conn;
    const { id } = await createGroup(db, projectId, "Known");
    const all = { ...base(), range: "all_time" as const };
    const gone = "00000000-0000-4000-8000-000000000000";
    const notes = async (filters: Filter[]) =>
      (await noted.overview(await s(), { ...all, filters })).meta.notes ?? [];
    const unknown = (n: string[]) => n.filter((x) => x.startsWith(UNKNOWN_GROUP_NOTE));
    expect(unknown(await notes([{ field: "group", values: [gone] }]))).toEqual([
      `${UNKNOWN_GROUP_NOTE} "${gone}", so the filter matches no pages and its numbers are zero. It may have been renamed or deleted: list the project's page groups for their IDs.`,
    ]);
    expect(unknown(await notes([{ field: "group", values: [gone, id] }]))[0]).toContain(
      "counts only the other groups named",
    );
    expect(unknown(await notes([{ field: "group", values: ["Gone"], not: true }]))[0]).toContain(
      "leaves out no pages",
    );
    // A known group by ID or name, and no group filter: no note.
    expect(unknown(await notes([{ field: "group", values: [id, "Known"] }]))).toEqual([]);
    expect(unknown(await notes([]))).toEqual([]);
    // Every question says so, a detail's item too; inside, no answer says it twice.
    const filters: Filter[] = [{ field: "group", values: [gone] }];
    const answers = await Promise.all([
      noted.overTime(await s(), { ...all, filters }),
      noted.top(await s(), { ...all, by: "page", filters }),
      noted.keyEvents(await s(), { ...all, filters }),
      noted.eventProperties(await s(), { ...all, filters, event: "signup" }),
      noted.detail(await s(), { ...all, item: { field: "group", values: [gone] } }),
    ]);
    for (const a of answers) expect(unknown(a.meta.notes ?? [])).toHaveLength(1);
    await deleteGroup(db, projectId, id);
  });

  it("finds groups by ID or name, and leaves out pages exclude rules match, everywhere", async () => {
    const { db } = conn;
    const { id } = await createGroup(db, projectId, "Blog only");
    await addRule(db, projectId, id, "starts_with", "/blog");
    // Exclude rules win over include rules and over listed pages.
    expect(
      await addRule(
        db,
        projectId,
        "Blog only",
        "exclude_exact",
        "https://site.com/Blog/First-Post/",
      ),
    ).toEqual({ kind: "exclude_exact", value: "/blog/first-post" });
    await addRule(db, projectId, id, "exclude_contains", "setup");
    expect(
      await addPages(db, projectId, id, ["/docs/setup", "", "not a page", "/blog"], "manual"),
    ).toEqual({
      added: 2,
      alreadyThere: 0,
      pages: 2,
      invalid: { count: 1, examples: ["not a page"] },
    });
    expect(await addPages(db, projectId, id, ["/blog"])).toMatchObject({
      added: 0,
      alreadyThere: 1,
    });
    const all = { ...base(), range: "all_time" as const };
    const ask = async (values: string[], not = false) =>
      (await overview(await s(), { ...all, filters: [{ field: "group", values, not }] })).current
        .pageviews;
    // /blog only (2 views): not /blog/first-post, not the listed /docs/setup.
    expect(await ask([id])).toBe(2);
    expect(await ask(["Blog only"])).toBe(2);
    expect(await ask([id], true)).toBe(3);
    const byGroup = await top(await s(), { ...all, by: "group" });
    expect(byGroup.rows).toContainEqual(
      expect.objectContaining({ value: id, label: "Blog only", pageviews: 2 }),
    );
    // The compared period's rows join by name inside, and come out by ID.
    const compared = await top(await s(), {
      ...base(),
      range: "last_7_days",
      compare: "previous",
      by: "group",
    });
    expect(compared.rows.find((r) => r.value === id)).toMatchObject({ label: "Blog only" });

    const pages = await groupPages(await s(), projectId, id, { now });
    expect(pages).toMatchObject({
      group: { id, name: "Blog only" },
      total: 1,
      pageviews: 2,
      pages: [{ page: "/blog", how: ["manual", "rule: starts_with /blog"], pageviews: 2 }],
      more: false,
      excluded: {
        count: 2,
        sample: [
          {
            page: "/blog/first-post",
            how: ["rule: starts_with /blog", "rule: exclude_exact /blog/first-post"],
          },
          { page: "/docs/setup", how: ["manual", "rule: exclude_contains setup"] },
        ],
      },
      meta: { connector: { connectorId }, range: { start: "2026-10-23", end: "2026-11-21" } },
    });

    const numbers = await groupNumbers(await s(), projectId, undefined, now);
    expect(numbers.numbers.get(id)).toEqual({ pages: 1, pageviews30d: 2 });

    // The same group before saving it.
    const preview = await previewGroup(await s(), projectId, {
      rules: [
        { kind: "starts_with", value: "/Blog/" },
        { kind: "exclude_exact", value: "/blog/first-post" },
        { kind: "exclude_contains", value: "setup" },
      ],
      pages: ["https://site.com/docs/setup", "/blog-old", "oops"],
      now,
    });
    expect(preview).toMatchObject({
      pages: 2,
      pageviews: 3,
      sample: [
        { page: "/blog", how: ["rule: starts_with /blog"], pageviews: 2 },
        { page: "/blog-old", how: ["listed"], pageviews: 1 },
      ],
      excluded: { count: 2 },
      invalid: { count: 1, examples: ["oops"] },
    });
    expect(preview.meta.notes).toEqual(expect.any(Array));
    await expect(
      previewGroup(await s(), projectId, { rules: [{ kind: "matches", value: "x" }] }),
    ).rejects.toThrow("Unknown rule");

    // A rule is removed by its value as added, too.
    await removeRule(db, projectId, id, "exclude_exact", "https://site.com/blog/first-post");
    expect(await ask([id])).toBe(3);
    // A sitemap's path (as GET …/sitemaps lists it) matches by its end.
    expect(await addRule(db, projectId, id, "sitemap", "/sitemaps/blog.xml")).toEqual({
      kind: "sitemap",
      value: "sitemaps/blog.xml",
    });
    await deleteGroup(db, projectId, id);
  });

  it("reads a value as a group's ID before a name, and refuses names that look like an ID", async () => {
    const { db } = conn;
    await expect(
      createGroup(db, projectId, "6F1C0000-0000-4000-8000-000000000001"),
    ).rejects.toThrow("can't look like a group ID");
    const codes = await createGroup(db, projectId, "Blog pages");
    await addRule(db, projectId, codes.id, "starts_with", "/blog");
    await expect(renameGroup(db, projectId, codes.id, ` ${codes.id} `)).rejects.toThrow(
      "can't look like a group ID",
    );
    // A group named like another group's ID (made before names were checked).
    const [twin] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: codes.id })
      .returning();
    const twinId = twin?.id as string;
    await addPages(db, projectId, twinId, ["/docs/setup"]);
    const all = { ...base(), range: "all_time" as const };
    const ask = async (values: string[]) =>
      (await overview(await s(), { ...all, filters: [{ field: "group", values }] })).current
        .pageviews;
    // codes.id is the ID of "Blog pages": only that group, never the twin too.
    expect(await ask([codes.id])).toBe(3);
    expect(await ask(["Blog pages"])).toBe(3);
    expect(await ask([twinId])).toBe(1);
    expect(await ask([twinId, codes.id])).toBe(4);
    const byId = await top(await s(), {
      ...all,
      by: "page",
      filters: [{ field: "group", values: [codes.id] }],
    });
    expect(byId.rows.map((r) => r.value).sort()).toEqual(["/blog", "/blog/first-post"]);
    expect((await groupPages(await s(), projectId, codes.id, { now })).group.name).toBe(
      "Blog pages",
    );
    await deleteGroup(db, projectId, twinId);
    await deleteGroup(db, projectId, codes.id);
  });

  it("passes groups' pages to the counting copy joined, or as rows when a key has a line break", async () => {
    const { db } = conn;
    const a = await createGroup(db, projectId, "Joined A");
    const b = await createGroup(db, projectId, "Joined B");
    await addPages(db, projectId, a.id, ["/blog", "/docs/setup"]);
    await addPages(db, projectId, b.id, ["/blog-old"]);
    // Listed two ways: twice in the joined value, still one page.
    await db
      .insert(schema.pageGroupPages)
      .values({ groupId: a.id, pageKey: "/blog", source: "import" });
    const all = { ...base(), range: "all_time" as const };
    const views = async (group: string) =>
      (await overview(await s(), { ...all, filters: [{ field: "group", values: [group] }] }))
        .current.pageviews;
    const rows = async (tables: Awaited<ReturnType<typeof groupTables>>) =>
      (
        await (
          await s()
        ).analytics.query<{ group_id: string; page_key: string }>(
          connectorId,
          sql`select group_id, page_key from page_group_pages order by group_id, page_key`,
          { tables },
        )
      ).map((r) => `${r.group_id === a.id ? "A" : r.group_id === b.id ? "B" : "?"} ${r.page_key}`);
    try {
      const joined = await groupTables(db, projectId);
      expect(joined.page_group_pages?.split).toBe("page_key");
      expect(joined.page_group_pages?.rows).toHaveLength(2);
      expect((await rows(joined)).sort()).toEqual(
        ["A /blog", "A /blog", "A /docs/setup", "B /blog-old"].sort(),
      );
      // Only the groups a filter names (by ID or name).
      const onlyA = await groupTables(db, projectId, undefined, ["Joined A"]);
      expect(onlyA.page_groups?.rows.map((g) => g.name)).toEqual(["Joined A"]);
      expect((await rows(onlyA)).sort()).toEqual(["A /blog", "A /blog", "A /docs/setup"]);
      expect(await views(a.id)).toBe(3);
      expect(await views("Joined B")).toBe(1);
      // A page key with a line break: the pages go as rows, each one whole.
      await db
        .insert(schema.pageGroupPages)
        .values({ groupId: b.id, pageKey: "/x\ny", source: "manual" });
      const plain = await groupTables(db, projectId);
      expect(plain.page_group_pages?.split).toBeUndefined();
      expect((await rows(plain)).sort()).toEqual(
        ["A /blog", "A /docs/setup", "B /blog-old", "B /x\ny"].sort(),
      );
      expect(await views(a.id)).toBe(3);
      expect(await views(b.id)).toBe(1);
    } finally {
      await deleteGroup(db, projectId, a.id);
      await deleteGroup(db, projectId, b.id);
    }
  });

  it("previews a saved group's listed pages from the database, joined, less the ones taken off", async () => {
    const { db } = conn;
    const g = await createGroup(db, projectId, "Big listed");
    // Many listed pages, most without traffic; two ways for /blog.
    const many = Array.from({ length: 3000 }, (_, i) => `/listed/${i}`);
    await addPages(db, projectId, g.id, ["/blog", "/docs/setup", ...many]);
    await db
      .insert(schema.pageGroupPages)
      .values({ groupId: g.id, pageKey: "/blog", source: "import" });
    try {
      const preview = async (input: Partial<Parameters<typeof previewGroup>[2]> = {}) =>
        previewGroup(await s(), projectId, {
          rules: [],
          group: g.id,
          now,
          ...input,
        });
      const all = await preview();
      expect(all.pages).toBe(3002);
      // The busiest pages say every way they got in.
      expect(all.sample.find((x) => x.page === "/blog")?.how).toEqual(["import", "manual"]);
      // Taking off one way of /blog keeps the other; a whole way takes every page of it.
      const lessOne = await preview({ unlist: [{ source: "manual", pages: ["/blog"] }] });
      expect(lessOne.pages).toBe(3002);
      expect(lessOne.sample.find((x) => x.page === "/blog")?.how).toEqual(["import"]);
      const lessManual = await preview({ unlist: [{ source: "manual" }] });
      expect(lessManual.pages).toBe(1);
      expect(lessManual.sample.map((x) => x.page)).toEqual(["/blog"]);
      // Sent pages count too, with the saved ones.
      const sent = await preview({ unlist: [{ source: "manual" }], pages: ["/blog-old"] });
      expect(sent.pages).toBe(2);
      expect(sent.sample.find((x) => x.page === "/blog-old")?.how).toEqual(["listed"]);
      // A listed key with a line break goes as rows: every page whole.
      await db
        .insert(schema.pageGroupPages)
        .values({ groupId: g.id, pageKey: "/x\ny", source: "manual" });
      expect((await preview()).pages).toBe(3003);
    } finally {
      await deleteGroup(db, projectId, g.id);
    }
  });

  it("previews a sitemap rule on a file an older read stored in another spelling", async () => {
    const { db } = conn;
    // Recorded unencoded (and with a mixed-case host) by an older reader.
    await db.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, in_sitemap) values
        (${projectId}, '/cafe/1', 'https://site.com/cafe/1', array['https://SITE.com/nested/café.xml'], true),
        (${projectId}, '/root/1', 'https://site.com/root/1', array['https://site.com/sitemap.xml'], true)`);
    try {
      for (const value of [
        "café.xml",
        "nested/caf%c3%a9.xml",
        "https://site.com/nested/café.xml",
      ]) {
        const preview = await previewGroup(await s(), projectId, {
          rules: [{ kind: "sitemap", value }],
          now: new Date("2026-11-22T00:00:00Z"),
        });
        expect(preview.pages).toBe(1);
        expect(preview.sample.map((p) => p.page)).toEqual(["/cafe/1"]);
      }
      for (const bad of [
        "ftp://site.com/sitemap.xml",
        "javascript:alert(1)",
        "//site.com/sitemap.xml",
        "https://",
        "https://site.com/",
        "/",
        "bad sitemap.xml",
      ]) {
        await expect(
          previewGroup(await s(), projectId, {
            rules: [{ kind: "sitemap", value: bad }],
            now: new Date("2026-11-22T00:00:00Z"),
          }),
        ).rejects.toThrow();
      }
      // Sitemap rules keep a custom refreshHours (1..720), update in place, and omit default 24h.
      const { id: gid } = await createGroup(db, projectId, "TimedSitemap");
      try {
        expect(await addRule(db, projectId, gid, "sitemap", "/blog.xml", 6)).toEqual({
          kind: "sitemap",
          value: "blog.xml",
          refreshHours: 6,
        });
        expect((await listGroups(db, projectId)).find((g) => g.id === gid)?.rules).toEqual([
          { kind: "sitemap", value: "blog.xml", refreshHours: 6 },
        ]);
        expect(await addRule(db, projectId, gid, "sitemap", "/blog.xml", 168)).toEqual({
          kind: "sitemap",
          value: "blog.xml",
          refreshHours: 168,
        });
        expect(await addRule(db, projectId, gid, "sitemap", "/blog.xml", 24)).toEqual({
          kind: "sitemap",
          value: "blog.xml",
        });
        expect((await listGroups(db, projectId)).find((g) => g.id === gid)?.rules).toEqual([
          { kind: "sitemap", value: "blog.xml" },
        ]);
        await expect(addRule(db, projectId, gid, "sitemap", "/blog.xml", 0)).rejects.toThrow();
        await expect(addRule(db, projectId, gid, "sitemap", "/blog.xml", 721)).rejects.toThrow();
        await expect(addRule(db, projectId, gid, "starts_with", "/blog", 6)).rejects.toThrow();
        // Off-domain sitemap URLs are rejected unless that host is already known from robots.txt/search engines.
        await expect(
          addRule(db, projectId, gid, "sitemap", "https://other.example/sitemap.xml"),
        ).rejects.toThrow(/not one of this project's domains/);
        await db.execute(sql`
          insert into site_sitemap_files (project_id, url, status, pages, last_attempt_at, last_ok_at)
          values (${projectId}, 'https://cdn.example/sitemap.xml', 'ok', 2, now(), now())`);
        try {
          expect(
            await addRule(db, projectId, gid, "sitemap", "https://cdn.example/sitemap.xml"),
          ).toEqual({ kind: "sitemap", value: "https://cdn.example/sitemap.xml" });
        } finally {
          await db.execute(
            sql`delete from site_sitemap_files where project_id = ${projectId} and url = 'https://cdn.example/sitemap.xml'`,
          );
        }
      } finally {
        await deleteGroup(db, projectId, gid);
      }
    } finally {
      await db.execute(sql`delete from site_pages where project_id = ${projectId}`);
    }
  });

  it("previews a saved group with its listed pages, in every form, like its numbers", async () => {
    const { db } = conn;
    const { id } = await createGroup(db, projectId, "Mixed");
    await addRule(db, projectId, id, "starts_with", "/blog");
    await addRule(db, projectId, id, "exclude_exact", "/blog/first-post");
    await addRule(db, projectId, id, "exclude_exact", "/café");
    // /café is listed and left out in both its forms, /café and /caf%c3%a9.
    await addPages(db, projectId, id, ["/docs/setup", "/café"]);
    const rules = (await listGroups(db, projectId)).find((g) => g.id === id)?.rules ?? [];
    expect(rules.filter((r) => r.kind === "exclude_exact")).toEqual([
      { kind: "exclude_exact", value: "/blog/first-post" },
      { kind: "exclude_exact", value: "/café" },
    ]);
    const saved = (await groupNumbers(await s(), projectId, undefined, now)).numbers.get(id);
    expect(saved).toEqual({ pages: 2, pageviews30d: 3 });
    const pages = await groupPages(await s(), projectId, id, { now });
    expect(pages.pages.map((p) => p.page)).toEqual(["/blog", "/docs/setup"]);

    // The saved rules on the saved group: the saved group's numbers.
    const same = await previewGroup(await s(), projectId, { rules, group: id, now });
    expect({ pages: same.pages, pageviews30d: same.pageviews }).toEqual(saved);
    expect(same.excluded.count).toBe(pages.excluded.count);
    expect(same.sample).toContainEqual({ page: "/docs/setup", how: ["manual"], pageviews: 1 });
    // By name too; a group the project doesn't have is an error.
    expect((await previewGroup(await s(), projectId, { rules, group: "Mixed", now })).pages).toBe(
      2,
    );
    await expect(
      previewGroup(await s(), projectId, { rules, group: "No such group", now }),
    ).rejects.toThrow("No page group");
    // The same pages sent as a list: every form of each, as when added.
    const sent = await previewGroup(await s(), projectId, {
      rules,
      pages: ["/docs/setup", "/café"],
      now,
    });
    expect({ pages: sent.pages, pageviews: sent.pageviews }).toEqual({ pages: 2, pageviews: 3 });
    expect(sent.sample.map((p) => p.page)).not.toContain("/caf%c3%a9");
    // Page keys write each path one way (@pragnatics/core canonicalPath): /caf%C3%A9 is /café.
    expect(sent.excluded.sample.map((p) => p.page)).toEqual(expect.arrayContaining(["/café"]));
    // An unsaved change counts on top of the listed pages.
    const fewer = await previewGroup(await s(), projectId, {
      rules: rules.filter((r) => r.kind !== "starts_with"),
      group: id,
      now,
    });
    expect({ pages: fewer.pages, pageviews: fewer.pageviews }).toEqual({ pages: 1, pageviews: 1 });

    // Listed pages counted as taken off: a whole way, or some of its pages.
    const without = async (unlist: { source: string; pages?: string[] }[]) => {
      const a = await previewGroup(await s(), projectId, { rules, group: id, unlist, now });
      return { pages: a.pages, pageviews: a.pageviews };
    };
    expect(await without([{ source: "manual" }])).toEqual({ pages: 1, pageviews: 2 });
    expect(await without([{ source: "manual", pages: ["/docs/setup"] }])).toEqual({
      pages: 1,
      pageviews: 2,
    });
    expect(await without([{ source: "import" }])).toEqual({ pages: 2, pageviews: 3 });
    await expect(
      previewGroup(await s(), projectId, { rules, unlist: [{ source: "manual" }], now }),
    ).rejects.toThrow('"unlist" needs "group"');
    await expect(without([{ source: "typed" }])).rejects.toThrow("source is one of");

    // The pages list by the way they got in, and by text in the page.
    await addPages(db, projectId, id, ["/docs/setup"], "import");
    const listed = async (options: { source?: string; search?: string }) =>
      (await groupPages(await s(), projectId, id, { ...options, now })).pages.map((p) => p.page);
    expect(await listed({ source: "import" })).toEqual(["/docs/setup"]);
    expect(await listed({ search: "Setup" })).toEqual(["/docs/setup"]);
    expect(await listed({ search: "blog" })).toEqual(["/blog"]);
    expect((await groupPages(await s(), projectId, id, { search: "blog", now })).total).toBe(1);
    // Taken off one way only: still listed the other way.
    expect(await removePages(db, projectId, id, ["/docs/setup"], "manual")).toEqual({
      removed: 1,
    });
    expect(await listed({ source: "manual" })).toEqual([]);
    expect(await listed({ source: "import" })).toEqual(["/docs/setup"]);
    // Every page listed one way.
    expect(await removeListed(db, projectId, id, "import")).toEqual({ removed: 1 });
    expect(await listed({})).toEqual(["/blog"]);
    await expect(removeListed(db, projectId, id, "typed")).rejects.toThrow("source is one of");

    // A page of another host is listed as its key (other.com/café), not a URL:
    // the preview and removing it take that key, with its other spelling.
    await addPages(db, projectId, id, ["https://other.com/café"], "manual");
    const keys = await listed({ source: "manual" });
    expect(keys).toEqual(expect.arrayContaining(["other.com/café"]));
    expect(await without([{ source: "manual", pages: ["other.com/café"] }])).toEqual({
      pages: 1,
      pageviews: 2,
    });
    await expect(without([{ source: "manual", pages: ["nowhere.com/x"] }])).rejects.toThrow(
      "Not a page URL or path",
    );
    await expect(removePages(db, projectId, id, ["nowhere.com/x"], "manual")).rejects.toThrow(
      "Not a page URL or path",
    );
    expect(await removePages(db, projectId, id, ["other.com/café"], "manual")).toEqual({
      removed: 1,
    });
    expect(await listed({ source: "manual" })).toEqual([]);
    await deleteGroup(db, projectId, id);
  });

  it("previews a long pasted list at once, each page counted once", async () => {
    // 10,001 lines, two of them one page (/p/0 and /p/0/): 10,000 pages, as saved.
    const pages = [...Array.from({ length: 10_000 }, (_, i) => `/p/${i}`), "/p/0/"];
    const a = await previewGroup(await s(), projectId, { rules: [], pages, now });
    expect(a.pages).toBe(10_000);
    // Up to 50,000 with a rule: a listed page the rule also matches counts once.
    const most = [...Array.from({ length: 49_999 }, (_, i) => `/p/${i}`), "/blog"];
    const rule = { kind: "starts_with", value: "/blog" };
    const t = Date.now();
    const b = await previewGroup(await s(), projectId, { rules: [rule], pages: most, now });
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(b.pages).toBe(49_999 + 2); // /blog and /blog/first-post have traffic
    await expect(
      previewGroup(await s(), projectId, {
        rules: [],
        pages: Array.from({ length: 50_001 }, (_, i) => `/p/${i}`),
        now,
      }),
    ).rejects.toThrow("At most 50000 pages in a preview");
  });

  it("shows, previews and removes an exclude_exact rule by its page, with every spelling", async () => {
    const { db } = conn;
    const stored = async (groupId: string) =>
      (
        await db
          .select({ page: schema.pageGroupRules.page, value: schema.pageGroupRules.value })
          .from(schema.pageGroupRules)
          .where(eq(schema.pageGroupRules.groupId, groupId))
      )
        .map((r) => `${r.page} ${r.value}`)
        .sort();
    for (const lowercasePaths of [false, true]) {
      const [p] = await db
        .insert(schema.projects)
        .values({ name: `Exact ${lowercasePaths}`, timeZone: "UTC" })
        .returning();
      if (!p) throw new Error("No project");
      await addTestConnector(db, p.id, {
        name: "Umami",
        type: "umami",
        hostnames: ["site.com"],
        lowercasePaths,
      });
      const cases: [string, string, string[]][] = [
        // Page keys write each path one way (@pragnatics/core canonicalPath), so
        // encoded UTF-8 is one spelling; an encoded % stays apart.
        ["/café", "/café", ["/café"]],
        ["/x%2520", "/x%2520", ["/x%20", "/x%2520"]],
        lowercasePaths ? ["/CAF%C3%89", "/café", ["/café"]] : ["/CAF%C3%89", "/CAFÉ", ["/CAFÉ"]],
        ["https://other.com/café", "other.com/café", ["other.com/café"]],
      ];
      for (const [typed, shown, spellings] of cases) {
        const forms = spellings.map((v) => (lowercasePaths ? v.toLowerCase() : v)).sort();
        const { id } = await createGroup(db, p.id, "Exact");
        const rule = { kind: "exclude_exact" as const, value: shown };
        expect(await addRule(db, p.id, id, "exclude_exact", typed), typed).toEqual(rule);
        expect(await stored(id), typed).toEqual(forms.map((v) => `${shown} ${v}`).sort());
        // Shown once, as GET groups lists it; adding it again, or any spelling
        // of the same page, is the same rule.
        expect((await listGroups(db, p.id)).find((g) => g.id === id)?.rules).toEqual([rule]);
        expect(await addRule(db, p.id, id, "exclude_exact", shown), typed).toEqual(rule);
        expect(await stored(id)).toHaveLength(forms.length);
        // The preview takes the rule as shown: every listed spelling is left out.
        const preview = await previewGroup(await s(), p.id, {
          rules: [rule],
          pages: [typed],
          group: id,
          now,
        });
        expect({ pages: preview.pages, excluded: preview.excluded.count }, typed).toEqual({
          pages: 0,
          excluded: forms.length,
        });
        // Removing it as shown removes every spelling.
        await removeRule(db, p.id, id, "exclude_exact", shown);
        expect(await stored(id), typed).toEqual([]);
        // By any stored spelling too.
        await addRule(db, p.id, id, "exclude_exact", typed);
        await removeRule(db, p.id, id, "exclude_exact", forms.find((v) => v !== shown) ?? typed);
        expect(await stored(id), typed).toEqual([]);
        await deleteGroup(db, p.id, id);
      }
      // Two rules that share a spelling keep their own rows: removing one
      // leaves the other whole.
      // (/x%252520 is also stored as /x%2520, and /x%2520 as /x%20.)
      const { id } = await createGroup(db, p.id, "Shared");
      await addRule(db, p.id, id, "exclude_exact", "/x%252520");
      await addRule(db, p.id, id, "exclude_exact", "/x%2520");
      expect((await listGroups(db, p.id)).find((g) => g.id === id)?.rules).toEqual([
        { kind: "exclude_exact", value: "/x%2520" },
        { kind: "exclude_exact", value: "/x%252520" },
      ]);
      await removeRule(db, p.id, id, "exclude_exact", "/x%252520");
      expect(await stored(id)).toEqual(["/x%2520 /x%20", "/x%2520 /x%2520"]);
      await removeRule(db, p.id, id, "exclude_exact", "/x%2520");
      expect(await stored(id)).toEqual([]);
      await expect(removeRule(db, p.id, id, "exclude_exact", "/x%2520")).rejects.toThrow(
        'no exclude_exact rule "/x%2520"',
      );
      await db.delete(schema.projects).where(eq(schema.projects.id, p.id));
    }
  });

  it("saves rules as long as a rule may be, with duplicates still kept out", async () => {
    const { db } = conn;
    const { id } = await createGroup(db, projectId, "Long");
    const count = async () =>
      (await db.select().from(schema.pageGroupRules).where(eq(schema.pageGroupRules.groupId, id)))
        .length;
    // 2,000 characters each (the longest rule): too long for a plain btree key.
    const ascii = `/${"a".repeat(1999)}`;
    const wide = `/${"é".repeat(1999)}`;
    for (const kind of ["starts_with", "exclude_exact"] as const) {
      for (const value of [ascii, wide]) {
        await addRule(db, projectId, id, kind, value);
        const n = await count();
        // Adding it again is the same rule: no new row.
        await addRule(db, projectId, id, kind, value);
        expect(await count(), `${kind} ${value.length}`).toBe(n);
      }
    }
    // The unique key still keeps out the same row inserted twice.
    const row = { groupId: id, kind: "starts_with" as const, value: ascii };
    await expect(db.insert(schema.pageGroupRules).values(row)).rejects.toThrow();
    const exact = { groupId: id, kind: "exclude_exact" as const, value: wide, page: wide };
    await db.insert(schema.pageGroupRules).values(exact).onConflictDoNothing();
    await expect(db.insert(schema.pageGroupRules).values(exact)).rejects.toThrow();
    expect((await listGroups(db, projectId)).find((g) => g.id === id)?.rules).toHaveLength(4);
    await deleteGroup(db, projectId, id);
  });

  it("gives every group its pageviews, past one page of the list by group", async () => {
    const { db } = conn;
    const made = [];
    for (const name of ["Paged A", "Paged B", "Paged C"]) {
      const g = await createGroup(db, projectId, name);
      await addRule(db, projectId, g.id, "starts_with", "/blog");
      made.push(g.id);
    }
    const stores = await s();
    const one = await groupPageviews(stores, projectId, connectorId, now, 1);
    const all = await groupPageviews(stores, projectId, connectorId, now);
    expect(one.rows.length).toBe(all.rows.length);
    expect(one.rows.length).toBeGreaterThanOrEqual(3);
    for (const id of made)
      expect(one.rows.find((r) => r.value === id)).toMatchObject({ pageviews: 3 });
    for (const id of made) await deleteGroup(db, projectId, id);
  });

  it("keeps each compared period to its own events, and splits the repeated hour when clocks go back", async () => {
    const { db } = conn;
    const [ny] = await db
      .insert(schema.projects)
      .values({ name: "NY", timeZone: "America/New_York" })
      .returning();
    if (!ny) throw new Error("No project");
    const c = await addTestConnector(db, ny.id, {
      name: "NY Umami",
      type: "umami",
      hostnames: ["ny.com"],
    });
    const t = (iso: string) => new Date(iso);
    const views: PageviewRecord[] = [
      // 01:30 EDT and 01:30 EST on 1 November 2026: the same clock hour, an hour apart.
      ["n1", "2026-11-01T05:30:00Z"],
      ["n2", "2026-11-01T06:30:00Z"],
      // One visit across two days with a signup only on the second.
      ["n3", "2026-11-03T15:00:00Z"],
      ["n4", "2026-11-04T15:00:00Z"],
    ].map(([id, at]) => ({
      sourcePageviewId: id as string,
      sourceVisitId: id === "n1" || id === "n2" ? `v-${id}` : "v-long",
      sourceVisitorId: "x",
      viewedAt: t(at as string),
      hostname: "ny.com",
      urlPath: "/caf%C3%A9",
    }));
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: c.id,
          pageKeys: { hostnames: ["ny.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: [
            {
              sourceVisitorId: "x",
              firstSeenAt: t("2026-11-01T05:30:00Z"),
              lastSeenAt: t("2026-11-04T15:00:00Z"),
            },
          ],
          visits: [
            {
              sourceVisitId: "v-n1",
              sourceVisitorId: "x",
              startedAt: t("2026-11-01T05:30:00Z"),
              endedAt: t("2026-11-01T05:30:00Z"),
            },
            {
              sourceVisitId: "v-n2",
              sourceVisitorId: "x",
              startedAt: t("2026-11-01T06:30:00Z"),
              endedAt: t("2026-11-01T06:30:00Z"),
            },
            {
              sourceVisitId: "v-long",
              sourceVisitorId: "x",
              startedAt: t("2026-11-03T15:00:00Z"),
              endedAt: t("2026-11-04T15:00:01Z"),
            },
          ],
          pageviews: views,
          events: [
            {
              sourceEventId: "s",
              sourceVisitId: "v-long",
              sourceVisitorId: "x",
              occurredAt: t("2026-11-04T15:00:01Z"),
              name: "signup",
              hasProperties: false,
            },
          ],
        },
      ),
    );
    const q = { projectId: ny.id, now };
    const hours = await overTime(await s(), {
      ...q,
      range: { from: "2026-11-01", to: "2026-11-01" },
      step: "hour",
    });
    expect(hours.points).toHaveLength(25);
    expect(hours.points.filter((p) => (p.current.pageviews ?? 0) > 0).map((p) => p.time)).toEqual([
      "2026-11-01T01:00-04:00",
      "2026-11-01T01:00-05:00",
    ]);

    // 4 November against 3 November: the signup was only on the 4th.
    const day = {
      ...q,
      range: { from: "2026-11-04", to: "2026-11-04" },
      compare: "previous" as const,
    };
    const signups = await overview(await s(), {
      ...day,
      filters: [{ field: "event", values: ["signup"] }],
    });
    expect(signups.current.visitors).toBe(1);
    expect(signups.previous?.visitors).toBe(0);
    const all = await overview(await s(), day);
    expect(all.current.bounceRate).toBe(0);
    // A bounce is the visit's: v-long has 2 pages (one each day), so it is
    // engaged on both days.
    expect(all.previous?.bounceRate).toBe(0);
    expect(all.previous?.engagedVisits).toBe(1);

    // A page added in plain text matches pageviews stored percent-encoded.
    await createGroup(db, ny.id, "Cafe");
    expect(await addPages(db, ny.id, "Cafe", ["https://ny.com/café"])).toMatchObject({
      added: 1,
      pages: 1,
    });
    const cafe = await overview(await s(), {
      ...q,
      range: "all_time",
      filters: [{ field: "group", values: ["Cafe"] }],
    });
    expect(cafe.current.pageviews).toBe(4);

    // Leaving out /café leaves out its stored form /caf%c3%a9 too, everywhere.
    const { id: notCafe } = await createGroup(db, ny.id, "Not cafe");
    await addRule(db, ny.id, notCafe, "starts_with", "/");
    expect(await addRule(db, ny.id, notCafe, "exclude_exact", "https://ny.com/café")).toEqual({
      kind: "exclude_exact",
      value: "/café",
    });
    await addPages(db, ny.id, notCafe, ["/café"]);
    const shown = (await listGroups(db, ny.id)).find((g) => g.id === notCafe)?.rules;
    expect(shown).toEqual([
      { kind: "exclude_exact", value: "/café" },
      { kind: "starts_with", value: "/" },
    ]);
    const inNotCafe = async () =>
      (
        await overview(await s(), {
          ...q,
          range: "all_time",
          filters: [{ field: "group", values: [notCafe] }],
        })
      ).current.pageviews;
    expect(await inNotCafe()).toBe(0);
    const listed = await groupPages(await s(), ny.id, notCafe, { now });
    expect(listed.total).toBe(0);
    expect(listed.excluded.sample.map((p) => p.page).sort()).toEqual(["/café"]);
    expect((await groupNumbers(await s(), ny.id, undefined, now)).numbers.get(notCafe)).toEqual({
      pages: 0,
      pageviews30d: 0,
    });
    // The preview, with the rule as shown (or as typed encoded).
    for (const value of ["/café", "/CAF%C3%A9"]) {
      const preview = await previewGroup(await s(), ny.id, {
        rules: [
          { kind: "starts_with", value: "/" },
          { kind: "exclude_exact", value },
        ],
        now,
      });
      expect(preview.pages, value).toBe(0);
    }
    // Postgres (the site reader) matches the same way. Stored keys have one
    // spelling (@pragnatics/core canonicalPath), so /caf%c3%a9 is never a key.
    const inPostgres = async () =>
      (
        await db.execute<{ k: string }>(sql`
        select k from (values ('/café')) v(k)
        where ${inGroupSql(sql.raw("v.k"), sql`${notCafe}::uuid`)}`)
      ).map((r) => r.k);
    expect(await inPostgres()).toEqual([]);
    // Removing the rule as shown removes every form: both come back.
    await removeRule(db, ny.id, notCafe, "exclude_exact", "/café");
    expect(
      (await listGroups(db, ny.id)).find((g) => g.id === notCafe)?.rules.map((r) => r.kind),
    ).toEqual(["starts_with"]);
    expect(await inNotCafe()).toBe(4);
    expect((await inPostgres()).sort()).toEqual(["/café"]);
  });

  /** A project with one visitor's pageviews at these instants (one visit each). */
  const projectWithViews = async (
    values: { name: string; timeZone: string; weekStart?: number },
    at: string[],
    /** Events (in the first visit), at these times. */
    eventsAt: string[] = [],
  ) => {
    const { db } = conn;
    const [p] = await db.insert(schema.projects).values(values).returning();
    if (!p) throw new Error("No project");
    const host = `${p.id.slice(0, 8)}.example.com`;
    const c = await addTestConnector(db, p.id, { name: "Umami", type: "umami", hostnames: [host] });
    const t = (iso: string) => new Date(iso);
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: c.id,
          pageKeys: { hostnames: [host], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: [
            {
              sourceVisitorId: "x",
              firstSeenAt: t(at[0] as string),
              lastSeenAt: t(at.at(-1) as string),
            },
          ],
          visits: at.map((iso, i) => ({
            sourceVisitId: `v${i}`,
            sourceVisitorId: "x",
            startedAt: t(iso),
            endedAt: t(iso),
          })),
          pageviews: at.map((iso, i) => ({
            sourcePageviewId: `p${i}`,
            sourceVisitId: `v${i}`,
            sourceVisitorId: "x",
            viewedAt: t(iso),
            hostname: host,
            urlPath: "/",
          })),
          events: eventsAt.map((iso, i) => ({
            sourceEventId: `e${i}`,
            sourceVisitId: "v0",
            sourceVisitorId: "x",
            occurredAt: t(iso),
            name: "signup",
            hostname: host,
            urlPath: "/",
            hasProperties: false,
          })),
        },
      ),
    );
    return p.id;
  };

  it("keeps every hour when clocks move by half an hour (Australia/Lord_Howe)", async () => {
    const id = await projectWithViews({ name: "Lord Howe", timeZone: "Australia/Lord_Howe" }, [
      // 4 October 2026: 02:00 (+10:30) becomes 02:30 (+11:00).
      "2026-10-03T13:45:00Z", // 00:15+10:30
      "2026-10-03T15:40:00Z", // 02:40+11:00
      "2026-10-03T16:10:00Z", // 03:10+11:00
      "2026-10-04T05:00:00Z", // 16:00+11:00
      // 5 April 2026: 02:00 (+11:00) becomes 01:30 (+10:30).
      "2026-04-04T14:50:00Z", // 01:50+11:00
      "2026-04-04T15:10:00Z", // 01:40+10:30
      "2026-04-04T15:40:00Z", // 02:10+10:30
    ]);
    const hours = (day: string) =>
      overTime(
        { db: conn.db, analytics },
        {
          projectId: id,
          now,
          range: { from: day, to: day },
          step: "hour",
        },
      );
    await refreshAllAnalytics(conn, { dir });
    const spring = await hours("2026-10-04");
    // 23.5 hours: 00:00 and 01:00 at +10:30, the half hour 02:30, then 03:00 to 23:00.
    expect(spring.points).toHaveLength(24);
    expect(spring.points.slice(0, 4).map((p) => p.time)).toEqual([
      "2026-10-04T00:00+10:30",
      "2026-10-04T01:00+10:30",
      "2026-10-04T02:30+11:00",
      "2026-10-04T03:00+11:00",
    ]);
    expect(spring.points.reduce((n, p) => n + (p.current.pageviews ?? 0), 0)).toBe(4);
    expect(spring.points.filter((p) => p.current.pageviews).map((p) => p.time)).toEqual([
      "2026-10-04T00:00+10:30",
      "2026-10-04T02:30+11:00",
      "2026-10-04T03:00+11:00",
      "2026-10-04T16:00+11:00",
    ]);
    const autumn = await hours("2026-04-05");
    // 24.5 hours: the half hour 01:30 to 02:00 comes twice, at +11:00 and +10:30.
    expect(autumn.points).toHaveLength(25);
    expect(autumn.points.slice(1, 4).map((p) => p.time)).toEqual([
      "2026-04-05T01:00+11:00",
      "2026-04-05T01:30+10:30",
      "2026-04-05T02:00+10:30",
    ]);
    expect(autumn.points.filter((p) => p.current.pageviews).map((p) => p.time)).toEqual([
      "2026-04-05T01:00+11:00",
      "2026-04-05T01:30+10:30",
      "2026-04-05T02:00+10:30",
    ]);
    // Every pageview of the day is in a step.
    const day = await overview(
      { db: conn.db, analytics },
      { projectId: id, now, range: { from: "2026-04-05", to: "2026-04-05" } },
    );
    expect(day.current.pageviews).toBe(3);
  });

  it("starts weeks on the project's week start, in presets and weekly steps", async () => {
    // Saturday 28, Sunday 29 and Monday 30 November 2026.
    const at = ["2026-11-28T12:00:00Z", "2026-11-29T12:00:00Z", "2026-11-30T12:00:00Z"];
    const sunday = await projectWithViews({ name: "Sun", timeZone: "UTC", weekStart: 0 }, at);
    const monday = await projectWithViews({ name: "Mon", timeZone: "UTC" }, at);
    const saturday = await projectWithViews({ name: "Sat", timeZone: "UTC", weekStart: 6 }, at);
    await refreshAllAnalytics(conn, { dir });
    const stores = { db: conn.db, analytics };
    // Wednesday 2 December.
    const wed = new Date("2026-12-02T12:00:00Z");
    const weeks = async (projectId: string) =>
      (
        await overTime(stores, {
          projectId,
          now: wed,
          range: { from: "2026-11-22", to: "2026-12-05" },
          step: "week",
        })
      ).points.map((p) => [p.time, p.current.pageviews]);
    expect(await weeks(sunday)).toEqual([
      ["2026-11-22T00:00", 1],
      ["2026-11-29T00:00", 2],
    ]);
    // A week wholly before the first pageview (28 November) is unknown, not 0.
    expect(await weeks(monday)).toEqual([
      ["2026-11-16T00:00", null],
      ["2026-11-23T00:00", 2],
      ["2026-11-30T00:00", 1],
    ]);
    expect(await weeks(saturday)).toEqual([
      ["2026-11-21T00:00", null],
      ["2026-11-28T00:00", 3],
      // A week that starts after now (Wednesday 2 December) has no numbers yet.
      ["2026-12-05T00:00", null],
    ]);
    const thisWeek = async (projectId: string) =>
      (await overview(stores, { projectId, now: wed, range: "this_week" })).meta;
    expect((await thisWeek(sunday)).range).toMatchObject({ start: "2026-11-29" });
    expect((await thisWeek(monday)).range).toMatchObject({ start: "2026-11-30" });
    expect((await thisWeek(saturday)).range).toMatchObject({ start: "2026-11-28" });
    const lastWeek = await overview(stores, { projectId: sunday, now: wed, range: "last_week" });
    expect(lastWeek.current.pageviews).toBe(1);
  });

  it("says no data before the first day only when nothing was recorded, events too", async () => {
    // An event the day before the first pageview (a tag sends events too).
    const id = await projectWithViews(
      { name: "Events first", timeZone: "UTC" },
      ["2026-11-20T12:00:00Z", "2026-11-21T12:00:00Z"],
      ["2026-11-19T12:00:00Z"],
    );
    await refreshAllAnalytics(conn, { dir });
    const stores = { db: conn.db, analytics };
    const now = new Date("2026-11-22T12:00:00Z");
    const day = await overview(stores, {
      projectId: id,
      now,
      range: { from: "2026-11-19", to: "2026-11-19" },
    });
    expect(day.current.events).toBe(1);
    expect(day.meta.notes ?? []).not.toContain("No data before 20 Nov 2026.");
    const compared = await overview(stores, {
      projectId: id,
      now,
      range: { from: "2026-11-20", to: "2026-11-20" },
      compare: "previous",
    });
    // The 19th has its event: kept (not "vs —"), but only half of it can have data.
    expect(compared.previous?.events).toBe(1);
    expect(compared.meta.previous?.noData).toBeUndefined();
    expect(compared.meta.previous?.partial).toBe(true);
    expect(compared.meta.notes?.[0]).toBe(
      "No data before 19 Nov 2026, so the earlier period is only partly covered and no change is shown.",
    );
    // A chart's days before the first event are unknown, with one note.
    const chart = await overTime(stores, {
      projectId: id,
      now,
      range: { from: "2026-11-17", to: "2026-11-21" },
      step: "day",
    });
    expect(chart.points.map((p) => [p.time, p.current.pageviews, p.current.events])).toEqual([
      ["2026-11-17T00:00", null, null],
      ["2026-11-18T00:00", null, null],
      ["2026-11-19T00:00", 0, 1],
      ["2026-11-20T00:00", 1, 0],
      ["2026-11-21T00:00", 1, 0],
    ]);
    expect(chart.meta.notes?.[0]).toBe("No data before 19 Nov 2026.");
  });

  it("says when history is still copying", async () => {
    const result = await overview(await s(), { ...base(), range: "last_7_days" });
    // No sync run has caught up in this test database.
    expect(result.meta.copy).toMatchObject({
      mainData: { ready: false, completeUntil: null },
      properties: { ready: false, waiting: 0 },
      rangeComplete: false,
    });
    await conn.db.insert(schema.syncRuns).values({
      connectorId,
      trigger: "schedule",
      status: "success",
      finishedAt: now,
      stats: { dataCaughtUp: true },
    });
    await conn.db.execute(sql`select 1`);
    const ready = await overview(await s(), { ...base(), range: "last_7_days" });
    expect(ready.meta.copy).toMatchObject({
      mainData: { ready: true, secondsLeft: 0 },
      properties: { ready: true },
      rangeComplete: true,
      lastCopiedAt: now.toISOString(),
    });
  });

  it("answers from the primary connector unless another is named, and never adds connectors up", async () => {
    const { db } = conn;
    // A second analytics connector in the same project, and the same Umami website
    // shared with a project in another time zone.
    const second = await addTestConnector(db, projectId, { name: "Second", type: "umami" });
    const at = new Date("2026-11-20T10:00:00Z");
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: second.id,
          pageKeys: { hostnames: [], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: [{ sourceVisitorId: "z", firstSeenAt: at, lastSeenAt: at }],
          visits: [{ sourceVisitId: "vz", sourceVisitorId: "z", startedAt: at, endedAt: at }],
          pageviews: [
            {
              sourcePageviewId: "pz",
              sourceVisitId: "vz",
              sourceVisitorId: "z",
              viewedAt: at,
              urlPath: "/only-here",
            },
          ],
          events: [],
        },
      ),
    );
    const week = { ...base(), range: "last_7_days" as const };
    const primary = await overview(await s(), week);
    expect(primary.meta.connector).toEqual({ connectorId, name: "Umami", primary: true });
    expect(primary.current.pageviews).toBe(4);
    const named = await overview(await s(), { ...week, connector: "second" });
    expect(named.meta.connector).toEqual({
      connectorId: second.id,
      name: "Second",
      primary: false,
    });
    expect(named.current).toMatchObject({ pageviews: 1, visitors: 1 });
    await expect(overview(await s(), { ...week, connector: "Nope" })).rejects.toThrow(
      /No website analytics connector "Nope" in this project/,
    );

    const [utc] = await db
      .insert(schema.projects)
      .values({ name: "UTC view", timeZone: "UTC" })
      .returning();
    if (!utc) throw new Error("No project");
    await expect(overview(await s(), { ...week, projectId: utc.id })).rejects.toThrow(
      /No website analytics connector in this project/,
    );
    await linkConnector(db, utc.id, connectorId);
    const shared = await overview(await s(), {
      projectId: utc.id,
      now,
      range: { from: "2026-11-20", to: "2026-11-20" },
    });
    // 20:00 UTC on the 20th is the 21st in India: each project counts in its own zone.
    expect(shared.meta.connector.primary).toBe(true);
    expect(shared.current.pageviews).toBe(3);
  });

  it("counts the tag's engagement pings as visit time, never as custom events", async () => {
    const { db } = conn;
    const [p] = await db
      .insert(schema.projects)
      .values({ name: "Tag", timeZone: "UTC" })
      .returning();
    if (!p) throw new Error("No project");
    const siteId = "engagementtest01";
    const c = await addTestConnector(db, p.id, {
      name: "Tag",
      type: "pragnatics",
      sourceKey: siteId,
      config: { siteId, saltPeriod: "monthly" },
      hostnames: ["tag.example"],
      visitDefinition: "inactivity_30m",
    });
    const tagSite = {
      connectorId: c.id,
      config: tagConfig(c.config),
      hostnames: ["tag.example"],
      queryAllowlist: [],
    };
    let clock = new Date();
    const collector = new TagCollector({ db, now: () => clock });
    const ua =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    const send = async (at: string, ip: string, body: Record<string, unknown>) => {
      clock = new Date(at);
      await collector.accept(
        tagSite,
        parseTagHit(JSON.stringify({ v: 1, site: siteId, ...body })),
        {
          ip,
          userAgent: ua,
        },
      );
    };
    const view = (path: string) => ({ type: "pageview", url: `https://tag.example${path}` });
    const ping = (path: string, engagedMs: number) => ({
      type: "engage",
      url: `https://tag.example${path}`,
      engagedMs,
    });
    // A: reads /read for 45 seconds (the 10-second ping, then the leave ping): engaged.
    await send("2026-11-20T10:00:00Z", "192.0.2.1", view("/read"));
    await send("2026-11-20T10:00:09.850Z", "192.0.2.1", ping("/read", 10_000));
    await send("2026-11-20T10:00:45Z", "192.0.2.1", ping("/read", 35_000));
    // B: 4 seconds on /read: a bounce.
    await send("2026-11-20T11:00:00Z", "192.0.2.2", view("/read"));
    await send("2026-11-20T11:00:04Z", "192.0.2.2", ping("/read", 4_000));
    // C: 10 seconds on /other, the ping arriving only 8 seconds after the pageview (the
    // pageview's request was slow): engaged, 10 seconds.
    await send("2026-11-20T12:00:00Z", "192.0.2.3", view("/other"));
    await send("2026-11-20T12:00:08Z", "192.0.2.3", ping("/other", 10_000));
    // D: no ping at all (closed within a second): a bounce of 0 seconds.
    await send("2026-11-20T13:00:00Z", "192.0.2.4", view("/other"));
    // E: forged 30-minute ping 1 second after the pageview: bounded to wall + 5 = 6 s (bounce).
    await send("2026-11-20T14:00:00Z", "192.0.2.6", view("/forged"));
    await send("2026-11-20T14:00:01Z", "192.0.2.6", ping("/forged", 1_800_000));
    // A ping with no visit: dropped.
    await send("2026-11-20T13:05:00Z", "192.0.2.5", ping("/other", 8_000));
    await collector.stop();

    const visits = await db
      .select({ d: schema.visits.durationSeconds, engaged: schema.visits.engaged })
      .from(schema.visits)
      .where(eq(schema.visits.connectorId, c.id))
      .orderBy(schema.visits.startedAt);
    expect(visits).toEqual([
      { d: 45, engaged: true },
      { d: 4, engaged: false },
      { d: 10, engaged: true },
      { d: 0, engaged: false },
      { d: 6, engaged: false },
    ]);

    const q = { projectId: p.id, now, range: { from: "2026-11-20", to: "2026-11-20" } };
    const all = await overview(await s(), q);
    expect(all.current).toMatchObject({
      visitors: 5,
      visits: 5,
      pageviews: 5,
      events: 0,
      bounceRate: 60,
      engagedVisits: 2,
      // (45 + 4 + 10 + 0 + 6) / 5 = 13 seconds.
      avgVisitDuration: 13,
    });
    // Forged ping filtered to its own page is also bounded to 6 s in stats.ts.
    const forged = await overview(await s(), {
      ...q,
      filters: [{ field: "page", values: ["/forged"] }],
    });
    expect(forged.current).toMatchObject({ visits: 1, bounceRate: 100, avgVisitDuration: 6 });
    // One page: its visits' time on it, from its pings.
    const read = await overview(await s(), {
      ...q,
      filters: [{ field: "page", values: ["/read"] }],
    });
    expect(read.current).toMatchObject({
      visits: 2,
      bounceRate: 50,
      // (45 + 4) / 2 = 24.5 seconds.
      avgVisitDuration: 25,
    });
    const other = await overview(await s(), {
      ...q,
      filters: [{ field: "page", values: ["/other"] }],
    });
    // (10 + 0) / 2: first to last activity alone would say (8 + 0) / 2.
    expect(other.current).toMatchObject({ visits: 2, bounceRate: 50, avgVisitDuration: 5 });
    // A whole-visit breakdown says the same as the overview.
    const browsers = await top(await s(), { ...q, by: "browser" });
    expect(browsers.rows).toHaveLength(1);
    expect(browsers.rows[0]).toMatchObject({ visits: 5, bounceRate: 60, avgVisitDuration: 13 });
    const pages = await top(await s(), { ...q, by: "page" });
    expect(pages.rows.map((r) => [r.value, r.pageviews, r.visits])).toEqual([
      ["/other", 2, 2],
      ["/read", 2, 2],
      ["/forged", 1, 1],
    ]);
    // The chart agrees with the overview.
    const days = await overTime(await s(), { ...q, step: "day" });
    expect(days.points.map((pt) => pt.current.avgVisitDuration)).toEqual([13]);
    // No page_engagement anywhere among custom events.
    const events = await top(await s(), { ...q, by: "event" });
    expect(events.rows).toEqual([]);

    // Performance filters: whole-dashboard metricFilters and per-list having.
    // /read: 2 views, 2 visitors, 2 visits, 50% bounce, 25s avg duration.
    // /other: 2 views, 2 visitors, 2 visits, 50% bounce, 5s avg duration.
    // /forged: 1 view, 1 visitor, 1 visit, 100% bounce, 6s avg duration.
    expect(pages.rows.map((r) => [r.value, r.bounceRate, r.avgVisitDuration])).toEqual([
      ["/other", 50, 5],
      ["/read", 50, 25],
      ["/forged", 100, 6],
    ]);

    const highViews = await overview(await s(), {
      ...q,
      metricFilters: [{ metric: "pageviews", op: "gte", value: 2 }],
    });
    expect(highViews.current).toMatchObject({ pageviews: 4, visits: 4, visitors: 4 });

    const longRead = await overview(await s(), {
      ...q,
      metricFilters: [
        { metric: "pageviews", op: "gte", value: 2 },
        { metric: "avgVisitDuration", op: "gte", value: 20 },
      ],
    });
    expect(longRead.current).toMatchObject({
      pageviews: 2,
      visits: 2,
      bounceRate: 50,
      avgVisitDuration: 25,
    });

    const highBouncePages = await top(await s(), {
      ...q,
      by: "page",
      metricFilters: [{ metric: "bounceRate", op: "gt", value: 50 }],
    });
    expect(highBouncePages.rows.map((r) => r.value)).toEqual(["/forged"]);

    const emptyMatch = await overview(await s(), {
      ...q,
      metricFilters: [{ metric: "visitors", op: "gt", value: 100 }],
    });
    expect(emptyMatch.current).toMatchObject({ pageviews: 0, visitors: 0, visits: 0 });

    const chartFiltered = await overTime(await s(), {
      ...q,
      step: "day",
      metricFilters: [{ metric: "avgVisitDuration", op: "gte", value: 20 }],
    });
    expect(chartFiltered.points[0]?.current).toMatchObject({ pageviews: 2, avgVisitDuration: 25 });

    // List-level having filters rows of the requested breakdown and paginates accurately.
    const havingPages = await top(await s(), {
      ...q,
      by: "page",
      having: [{ metric: "avgVisitDuration", op: "gte", value: 6 }],
      limit: 1,
    });
    expect(havingPages.rows.map((r) => r.value)).toEqual(["/read"]);
    expect(havingPages.more).toBe(true);
    const havingPage2 = await top(await s(), {
      ...q,
      by: "page",
      having: [{ metric: "avgVisitDuration", op: "gte", value: 6 }],
      limit: 1,
      offset: 1,
    });
    expect(havingPage2.rows.map((r) => r.value)).toEqual(["/forged"]);
    expect(havingPage2.more).toBe(false);

    // Unsupported having metrics are refused clearly instead of returning empty lists.
    await expect(
      top(await s(), {
        ...q,
        by: "event",
        having: [{ metric: "bounceRate", op: "gt", value: 50 }],
      }),
    ).rejects.toThrow(/can't be filtered by bounceRate/);
    await expect(
      top(await s(), {
        ...q,
        by: "title",
        having: [{ metric: "avgVisitDuration", op: "gte", value: 10 }],
      }),
    ).rejects.toThrow(/can't be filtered by avgVisitDuration/);
  });

  it("applies whole-dashboard performance filters to the compared period using the current range's matched pages", async () => {
    // In the main fixture: /blog had 2 views in last_7_days, /blog/first-post and /docs/setup had 1.
    // /blog-old had 1 view in the previous 7 days (10 Nov).
    // Filtering to pageviews>=2 matches only /blog in the current range; previous period checks /blog too (0 views).
    const compared = await overview(await s(), {
      ...base(),
      range: "last_7_days",
      compare: "previous",
      metricFilters: [{ metric: "pageviews", op: "gte", value: 2 }],
    });
    expect(compared.current).toMatchObject({ pageviews: 2, visitors: 2, visits: 2 });
    expect(compared.previous).toMatchObject({ pageviews: 0, visitors: 0, visits: 0 });
  });
});
