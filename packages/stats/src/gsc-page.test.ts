// The Search Console page's answers: ranges that end at Google's newest day,
// totals with a compared period, the pages list, and filters one field at a
// time.

import type { AnalyticsEngine } from "@pragnatics/analytics";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  GscFilterUnavailable,
  type GscQuery,
  gscCountries,
  gscDevices,
  gscFieldState,
  gscFilterFields,
  gscOverTime,
  gscPages,
  gscTotals,
} from "./gsc.ts";
import { alpha2Of, googleCountry } from "./gsc-countries.ts";

const url = process.env.TEST_DATABASE_URL;

/** No primary analytics connector: pages get no visits. */
const noAnalytics = {} as AnalyticsEngine;

describe("Search Console filter fields (pure)", () => {
  it("greys a field while another one is filtered, with the reason to show", () => {
    expect(gscFieldState("country", ["page"])).toEqual({
      off: "Not with Page: Search Console's stored data has no page by country.",
      note: null,
    });
    expect(gscFieldState("page", ["page"])).toEqual({ off: null, note: null });
    expect(gscFieldState("device", [], "discover").off).toBe(
      "Google gives no device for Discover.",
    );
    const fields = gscFilterFields("web");
    expect(fields.page.ops).toEqual(["is", "starts_with", "ends_with", "contains"]);
    expect(fields.country).toMatchObject({ label: "Country", ops: ["is"], off: null });
    expect(fields.device.notWith.country).toBe(
      "Not with Country: Search Console's stored data has no country by device.",
    );
  });

  it("turns Google's country codes into two-letter ones and back", () => {
    expect(alpha2Of("usa")).toBe("US");
    expect(alpha2Of("xkk")).toBe("XK");
    expect(alpha2Of("zzz")).toBe("ZZ");
    expect(googleCountry("US")).toBe("usa");
    expect(googleCountry("in")).toBe("ind");
    expect(googleCountry("GBR")).toBe("gbr");
    expect(googleCountry("XX")).toBeNull();
    expect(googleCountry("united states")).toBeNull();
  });
});

describe.skipIf(!url)("Search Console page answers", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";
  // 2026-11-13 04:00 Pacific: today is 2026-11-13, Google's newest day is 2026-11-12 (fresh).
  const now = new Date("2026-11-13T12:00:00Z");

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "gsc",
      name: "Search Console",
      config: { siteUrl: "sc-domain:s.com" },
    });
    const ref = { connectorId: connector.id, searchType: "web" as const };
    await db.insert(schema.gscDaily).values([
      { ...ref, date: "2026-10-20", clicks: 4, impressions: 40, position: 10 },
      { ...ref, date: "2026-11-10", clicks: 10, impressions: 100, position: 5 },
      { ...ref, date: "2026-11-11", clicks: 5, impressions: 50, position: 20 },
      { ...ref, date: "2026-11-12", clicks: 2, impressions: 30, position: 8 },
      { ...ref, searchType: "image", date: "2026-11-12", clicks: 1, impressions: 9, position: 3 },
      { ...ref, searchType: "news", date: "2026-11-12", clicks: 0, impressions: 0, position: 0 },
    ]);
    await db.insert(schema.gscDayState).values([
      { ...ref, date: "2026-10-20", state: "final", hiddenClicks: 1, hiddenImpressions: 10 },
      { ...ref, date: "2026-11-10", state: "final", hiddenClicks: 2, hiddenImpressions: 20 },
      {
        ...ref,
        date: "2026-11-11",
        state: "final",
        rowCap: ["page"],
        hiddenClicks: 1,
        hiddenImpressions: 5,
      },
      { ...ref, date: "2026-11-12", state: "fresh", hiddenClicks: 0, hiddenImpressions: 6 },
    ]);
    const page = (date: string, path: string, clicks: number, impressions: number, p: number) => ({
      ...ref,
      date,
      page: `https://s.com${path}`,
      pageKey: path,
      clicks,
      impressions,
      position: p,
    });
    await db
      .insert(schema.gscPages)
      .values([
        page("2026-11-10", "/a", 6, 80, 4),
        page("2026-11-11", "/a", 3, 40, 10),
        page("2026-11-10", "/b", 4, 30, 2),
        page("2026-11-11", "/blog/x", 1, 10, 30),
      ]);
    await db.insert(schema.gscCountries).values([
      { ...ref, date: "2026-11-10", value: "usa", clicks: 8, impressions: 90, position: 4 },
      { ...ref, date: "2026-11-10", value: "ind", clicks: 2, impressions: 40, position: 10 },
      { ...ref, date: "2026-11-11", value: "usa", clicks: 5, impressions: 50, position: 20 },
    ]);
    await db.insert(schema.gscDevices).values([
      { ...ref, date: "2026-11-10", value: "MOBILE", clicks: 7, impressions: 70, position: 6 },
      { ...ref, date: "2026-11-10", value: "DESKTOP", clicks: 3, impressions: 30, position: 3 },
    ]);
  });

  afterAll(async () => {
    await conn?.close();
  });

  const stores = () => ({ db, analytics: noAnalytics });
  const ask = (more: Partial<GscQuery>) => gscTotals(db, { projectId, now, ...more });

  it("ends Last 30 days at Google's newest day, fresh days included and flagged", async () => {
    const a = await ask({ range: "last_30_days", compare: "previous" });
    expect(a.meta).toMatchObject({
      from: "2026-10-14",
      to: "2026-11-12",
      preset: "last_30_days",
      range: { start: "2026-10-14", end: "2026-11-13", noData: false },
      previous: { start: "2026-09-14", end: "2026-10-14", noData: true },
      firstDay: "2026-10-20",
      newestDay: "2026-11-12",
      newestFinalDay: "2026-11-11",
      freshDays: ["2026-11-12"],
      rowCapDays: ["2026-11-11"],
      types: ["web", "image"],
    });
    // (10 × 40 + 5 × 100 + 20 × 50 + 8 × 30) / 220 = 9.73: weighted by impressions.
    expect(a.totals).toEqual({ clicks: 21, impressions: 220, ctr: 0.0955, position: 9.7 });
    expect(a.hidden).toEqual({ clicks: 4, impressions: 41 });
    // No data before the first day: the compared period is null, not 0.
    expect(a.previous).toBeNull();
    expect(a.previousDays).toEqual([]);
    // Days run from Google's first day to its newest; days without a row are 0.
    expect(a.days[0]).toEqual({
      date: "2026-10-20",
      clicks: 4,
      impressions: 40,
      ctr: 0.1,
      position: 10,
      fresh: false,
    });
    expect(a.days).toHaveLength(24);
    expect(a.days[1]).toMatchObject({ date: "2026-10-21", clicks: 0, position: null });
    expect(a.days.at(-1)).toMatchObject({ date: "2026-11-12", clicks: 2, fresh: true });
    expect(a.meta.pageNotes).toEqual([
      "This range ends at Search Console's newest day, 2026-11-12.",
      "Search Console's days start on 2026-10-20: this range has data only from then.",
      "No data before 20 Oct 2026 to compare with.",
      "Google is still processing 2026-11-12: its numbers may still change.",
      "On 1 day(s) Google's row limit was reached, so the rarest queries or pages of those days are missing.",
      "Pragnatics is still copying Search Console's last 16 months, so older days may be missing.",
      "Dates are Pacific Time, as Google gives them.",
      "Position is the average position in Google's results (1 is the top), weighted by impressions.",
    ]);
    expect(a.meta.filterFields?.country.notWith.page).toMatch(/^Not with Page/);
  });

  it("compares with the days before, cuts calendar presets, keeps custom days", async () => {
    const week = await ask({ range: "last_7_days", compare: "previous" });
    expect(week.meta.range).toMatchObject({ start: "2026-11-06", end: "2026-11-13" });
    expect(week.meta.previous).toMatchObject({ start: "2026-10-30", end: "2026-11-06" });
    expect(week.totals).toMatchObject({ clicks: 17, impressions: 180 });
    // Inside Google's days but no row: 0, position null.
    expect(week.previous).toEqual({ clicks: 0, impressions: 0, ctr: null, position: null });
    expect(week.previousDays).toHaveLength(7);

    const month = await ask({ range: "this_month", compare: "previous" });
    expect(month.meta.range).toMatchObject({ start: "2026-11-01", end: "2026-11-13" });
    expect(month.meta.previous).toMatchObject({ start: "2026-10-01", end: "2026-10-13" });

    const later = await ask({ from: "2026-12-01", to: "2026-12-05" });
    expect(later.meta).toMatchObject({ from: "2026-12-01", to: "2026-12-05", preset: null });
    expect(later.totals).toBeNull();
    expect(later.days).toEqual([]);
    expect(later.meta.notes.join(" ")).toMatch(/no data for this range.*null, not 0/);

    // No range: the 28 days up to the newest day, as before.
    const plain = await ask({});
    expect(plain.meta).toMatchObject({ from: "2026-10-16", to: "2026-11-12" });

    const image = await ask({ range: "last_7_days", type: "image" });
    expect(image.totals).toMatchObject({ clicks: 1, impressions: 9, position: 3 });
    await expect(ask({ type: "maps" })).rejects.toThrow(/type must be/);
    await expect(
      ask({ range: "last_week_ever" as "last_week", compare: "previous" }),
    ).rejects.toThrow(/Unknown time range/);
  });

  it("filters totals by one country, device or page from that field's rows", async () => {
    const us = await ask({
      range: "last_30_days",
      filters: [{ field: "country", values: ["US"] }],
    });
    // (4 × 90 + 20 × 50) / 140 = 9.71
    expect(us.totals).toEqual({ clicks: 13, impressions: 140, ctr: 0.0929, position: 9.7 });
    expect(us.hidden).toBeNull();
    expect(us.meta.filters).toEqual([{ field: "country", op: "is", values: ["usa"] }]);
    expect(us.days.find((d) => d.date === "2026-11-11")).toMatchObject({ clicks: 5 });
    const usa = await ask({
      range: "last_30_days",
      filters: [{ field: "country", values: ["usa"] }],
    });
    expect(usa.totals?.clicks).toBe(13);
    const notUs = await ask({
      range: "last_30_days",
      filters: [{ field: "country", values: ["US"], not: true }],
    });
    expect(notUs.totals).toMatchObject({ clicks: 2, impressions: 40, position: 10 });

    const mobile = await ask({
      range: "last_30_days",
      filters: [{ field: "device", values: ["mobile"] }],
    });
    expect(mobile.totals).toMatchObject({ clicks: 7, impressions: 70, position: 6 });

    const a = await ask({
      range: "last_30_days",
      filters: [{ field: "page", op: "starts_with", values: ["/a"] }],
    });
    // A capped page day is in the range: pages may be missing.
    expect(a.totals).toEqual({
      clicks: 9,
      impressions: 120,
      ctr: 0.075,
      position: 6,
      atLeast: true,
    });
    expect(a.meta.pageNotes).toContain(
      "Filtered by page: impressions are counted for each page shown, so they can add up to more than the site's.",
    );

    await expect(ask({ filters: [{ field: "country", values: ["XX"] }] })).rejects.toThrow(
      /Unknown country "XX"/,
    );
    await expect(
      ask({ filters: [{ field: "country", op: "contains", values: ["U"] }] }),
    ).rejects.toThrow(/Country filters take only is or is not/);
    await expect(ask({ filters: [{ field: "browser", values: ["Chrome"] }] })).rejects.toThrow(
      /page, group, country or device, not by browser/,
    );
  });

  it("refuses filters the stored tables can't answer, with a reason to show", async () => {
    const combo = await ask({
      filters: [
        { field: "page", values: ["/a"] },
        { field: "country", values: ["US"] },
      ],
    }).catch((e: unknown) => e);
    expect(combo).toBeInstanceOf(GscFilterUnavailable);
    expect((combo as GscFilterUnavailable).code).toBe("filter_unavailable");
    expect((combo as Error).message).toBe(
      "Page and Country can't be filtered together: Search Console's stored data has no page by country.",
    );
    await expect(
      gscPages(stores(), { projectId, now, filters: [{ field: "country", values: ["US"] }] }),
    ).rejects.toThrow(
      "Pages can't be filtered by Country: Search Console's stored data has no page by country.",
    );
    await expect(
      gscCountries(db, { projectId, now, filters: [{ field: "device", values: ["MOBILE"] }] }),
    ).rejects.toThrow(GscFilterUnavailable);
    await expect(
      ask({ type: "discover", filters: [{ field: "device", values: ["MOBILE"] }] }),
    ).rejects.toThrow("Google gives no device for Discover.");
    // Google gives no pages per hour.
    await expect(
      gscOverTime(db, {
        projectId,
        now,
        step: "hour",
        filters: [{ field: "page", values: ["/a"] }],
      }),
    ).rejects.toThrow("Hourly numbers take no filters");
  });

  it("lists pages with search, sort, paging, and at least only where the row limit cut them", async () => {
    const top = await gscPages(stores(), { projectId, now, range: "last_30_days", limit: 2 });
    expect(top.total).toBe(3);
    expect(top.atLeastTotal).toBe(1);
    expect(top.more).toBe(true);
    expect(top.pages.map((p) => [p.pageKey, p.clicks, p.atLeast])).toEqual([
      ["/a", 9, false],
      // No row on the capped day 2026-11-11: Google may have cut it.
      ["/b", 4, true],
    ]);
    expect(top.pages[0]).toMatchObject({
      page: "https://s.com/a",
      urls: ["https://s.com/a"],
      impressions: 120,
      ctr: 0.075,
      position: 6,
      visits: null,
    });
    const byPosition = await gscPages(stores(), {
      projectId,
      now,
      range: "last_30_days",
      sort: "position",
      dir: "asc",
    });
    expect(byPosition.pages.map((p) => p.pageKey)).toEqual(["/b", "/a", "/blog/x"]);
    const blog = await gscPages(stores(), {
      projectId,
      now,
      range: "last_30_days",
      search: "BLOG",
    });
    expect(blog.pages.map((p) => p.pageKey)).toEqual(["/blog/x"]);
    const notA = await gscPages(stores(), {
      projectId,
      now,
      range: "last_30_days",
      filters: [{ field: "page", values: ["/a"], not: true }],
      offset: 1,
    });
    expect(notA).toMatchObject({ total: 2, more: false });
    expect(notA.pages.map((p) => p.pageKey)).toEqual(["/blog/x"]);
    await expect(gscPages(stores(), { projectId, now, sort: "visits" })).rejects.toThrow(
      /can't sort by "visits"/,
    );
    const none = await gscPages(stores(), { projectId, now, from: "2026-12-01", to: "2026-12-02" });
    expect(none).toMatchObject({ total: 0, pages: [], more: false });
  });

  it("lists countries and devices for the Filters component, with search and paging", async () => {
    const all = await gscCountries(db, { projectId, now, range: "last_30_days" });
    expect(all.country).toEqual([
      { country: "usa", value: "US", clicks: 13, impressions: 140, ctr: 0.0929, position: 9.7 },
      { country: "ind", value: "IN", clicks: 2, impressions: 40, ctr: 0.05, position: 10 },
    ]);
    expect(all).toMatchObject({ total: 2, more: false });
    const states = await gscCountries(db, {
      projectId,
      now,
      range: "last_30_days",
      search: "states",
    });
    expect(states.country).toEqual([expect.objectContaining({ value: "US" })]);
    const paged = await gscCountries(db, { projectId, now, range: "last_30_days", limit: 1 });
    expect(paged).toMatchObject({ total: 2, more: true });
    const devices = await gscDevices(db, { projectId, now, range: "last_30_days" });
    expect(devices.device).toEqual([
      expect.objectContaining({ device: "MOBILE", value: "MOBILE", clicks: 7 }),
      expect.objectContaining({ device: "DESKTOP", value: "DESKTOP", clicks: 3 }),
    ]);
  });
});
