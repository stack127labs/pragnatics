import { type AnalyticsEngine, CountingCopyNotReady } from "@pragnatics/analytics";
import {
  addTestConnector,
  createDb,
  type Database,
  resetDatabase,
  saveSearchRead,
  schema,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  gscBranded,
  gscCountries,
  gscOverTime,
  gscPageQueries,
  gscPages,
  gscQueries,
  gscQueryPages,
  gscSitemaps,
  gscTotals,
  gscUrlInspection,
  withOffset,
} from "./gsc.ts";

const url = process.env.TEST_DATABASE_URL;

/** A counting copy that answers with fixed visits and remembers what it was asked. */
function fakeAnalytics(rows: { key: string; visits: number; pageviews: number }[] | "not-ready") {
  const asked: { connectorId: string; params: unknown[] }[] = [];
  const engine = {
    asked,
    async profile(connectorId: string) {
      if (rows === "not-ready") throw new CountingCopyNotReady(connectorId);
      return {
        raw: { from: "2026-11-01", to: "2026-11-20", keyEvents: false, revenue: false },
        totals: null,
      };
    },
    async query(connectorId: string, query: unknown) {
      const params = (query as { queryChunks: unknown[] }).queryChunks;
      asked.push({ connectorId, params });
      if (rows === "not-ready") throw new CountingCopyNotReady(connectorId);
      return rows;
    },
  };
  return engine as unknown as AnalyticsEngine & { asked: typeof asked };
}

describe.skipIf(!url)("Search Console answers", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";
  let umamiId = "";
  let ref: { connectorId: string; searchType: "web" };
  const A = "https://site.com/a";
  const WWW_A = "https://www.site.com/a";

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    projectId = project?.id as string;
    const umami = await addTestConnector(db, projectId, {
      type: "umami",
      name: "Umami",
      config: { baseUrl: "https://umami", websiteId: "w" },
    });
    umamiId = umami.id;
    const connector = await addTestConnector(db, projectId, {
      type: "gsc",
      name: "Search Console",
      config: { siteUrl: "sc-domain:site.com" },
    });
    ref = { connectorId: connector.id, searchType: "web" };

    await db.insert(schema.gscDaily).values([
      { ...ref, date: "2026-11-19", clicks: 10, impressions: 100, position: 5 },
      { ...ref, date: "2026-11-20", clicks: 13, impressions: 53, position: 20 },
      {
        ...ref,
        connectorId: connector.id,
        searchType: "image",
        date: "2026-11-20",
        clicks: 1,
        impressions: 9,
        position: 3,
      },
    ]);
    await db.insert(schema.gscDayState).values([
      { ...ref, date: "2026-11-19", state: "final", hiddenClicks: 2, hiddenImpressions: 30 },
      {
        ...ref,
        date: "2026-11-20",
        state: "fresh",
        rowCap: ["query"],
        hiddenClicks: 4,
        hiddenImpressions: 21,
      },
    ]);
    await db.insert(schema.gscQueries).values([
      { ...ref, date: "2026-11-19", query: "codes", clicks: 6, impressions: 50, position: 2 },
      { ...ref, date: "2026-11-20", query: "codes", clicks: 9, impressions: 32, position: 6 },
      { ...ref, date: "2026-11-19", query: "ids", clicks: 2, impressions: 20, position: 10 },
    ]);
    await db.insert(schema.gscPages).values([
      {
        ...ref,
        date: "2026-11-19",
        page: A,
        pageKey: "/a",
        clicks: 8,
        impressions: 90,
        position: 4,
      },
      {
        ...ref,
        date: "2026-11-20",
        page: A,
        pageKey: "/a",
        clicks: 3,
        impressions: 40,
        position: 8,
      },
      {
        ...ref,
        date: "2026-11-20",
        page: WWW_A,
        pageKey: "/a",
        clicks: 2,
        impressions: 10,
        position: 3,
      },
      {
        ...ref,
        date: "2026-11-20",
        page: "https://site.com/b",
        pageKey: "/b",
        clicks: 1,
        impressions: 5,
        position: 1,
      },
    ]);
    await db.insert(schema.gscQueryPages).values([
      {
        ...ref,
        date: "2026-11-19",
        query: "codes",
        page: A,
        pageKey: "/a",
        clicks: 5,
        impressions: 40,
        position: 2,
      },
      {
        ...ref,
        date: "2026-11-20",
        query: "codes",
        page: WWW_A,
        pageKey: "/a",
        clicks: 2,
        impressions: 8,
        position: 3,
      },
    ]);
    await db.insert(schema.gscCountries).values([
      { ...ref, date: "2026-11-19", value: "usa", clicks: 7, impressions: 60, position: 5 },
      { ...ref, date: "2026-11-20", value: "usa", clicks: 3, impressions: 20, position: 15 },
    ]);
    await db.insert(schema.gscHourly).values({
      ...ref,
      hour: new Date("2026-11-20T11:00:00Z"),
      date: "2026-11-20",
      clicks: 1,
      impressions: 2,
      position: 1.5,
    });
    await db.insert(schema.gscSitemaps).values({
      connectorId: connector.id,
      path: "https://site.com/sitemap.xml",
      day: "2026-11-20",
      type: "sitemap",
      contents: [{ type: "web", submitted: 10 }],
    });
    await db.insert(schema.gscUrlInspection).values({
      connectorId: connector.id,
      page: A,
      pageKey: "/a",
      day: "2026-11-20",
      verdict: "PASS",
      coverageState: "Submitted and indexed",
    });
  });

  afterAll(async () => {
    await conn?.close();
  });

  let analytics = fakeAnalytics([]);
  beforeEach(() => {
    analytics = fakeAnalytics([{ key: "/a", visits: 70, pageviews: 120 }]);
  });
  const stores = () => ({ db, analytics });
  const q = { projectId, from: "2026-11-19", to: "2026-11-20" };

  it("gives site totals with the hidden part, and says what Google leaves out", async () => {
    const answer = await gscTotals(db, { ...q, projectId });
    expect(answer.totals).toEqual({ clicks: 23, impressions: 153, position: 10.2, ctr: 0.1503 });
    // 19 November's query rows are complete: its missing part is hidden
    // queries. 20 November reached Google's row limit for queries: its missing
    // part is unknown (hidden queries and queries past the limit together).
    expect(answer.hidden).toEqual({ clicks: 2, impressions: 30 });
    expect(answer.unknown).toEqual({ clicks: 4, impressions: 21, days: 1 });
    expect(answer.meta).toMatchObject({
      connectorType: "gsc",
      searchType: "web",
      freshDays: ["2026-11-20"],
      rowCapDays: ["2026-11-20"],
      copy: { firstCopyDone: false, daysLeft: null },
    });
    const notes = answer.meta.notes.join(" ");
    expect(notes).toMatch(/Pacific Time/);
    expect(notes).toMatch(/2 of 23 clicks and 30 of 153 impressions came from hidden queries/);
    expect(notes).toMatch(
      /On 1 day\(s\) Google's row limit cut the query rows, so another 4 clicks and 21 impressions are unknown \(row limit\)/,
    );
    expect(notes).toMatch(/still processing 2026-11-20/);
    expect(notes).toMatch(/row limit was reached/);
    expect(notes).toMatch(/still copying/);
    expect(notes).toMatch(/no Core Web Vitals/);
    // Search types are separate.
    const image = await gscTotals(db, { ...q, projectId, type: "image" });
    expect(image.totals?.clicks).toBe(1);
    await expect(gscTotals(db, { ...q, projectId, type: "maps" })).rejects.toThrow(/type must be/);
  });

  it("averages positions weighted by impressions, never averages of averages", async () => {
    const answer = await gscQueries(db, { ...q, projectId });
    expect(answer.queries[0]).toEqual({
      query: "codes",
      clicks: 15,
      impressions: 82,
      // (2 × 50 + 6 × 32) / 82 = 3.56
      position: 3.6,
      ctr: 0.1829,
      days: 2,
    });
    expect(answer.hidden).toEqual({ clicks: 2, impressions: 30 });
    expect(answer.unknown).toEqual({ clicks: 4, impressions: 21, days: 1 });
  });

  it("gives days and hours over time", async () => {
    const days = await gscOverTime(db, { ...q, projectId });
    expect(days.rows.map((r) => ["date" in r ? r.date : null, r.clicks])).toEqual([
      ["2026-11-19", 10],
      ["2026-11-20", 13],
    ]);
    const hours = await gscOverTime(db, { ...q, projectId, step: "hour" });
    // The Pacific hour keeps its UTC offset.
    expect(hours.rows[0]).toMatchObject({ hour: "2026-11-20T03:00-08:00", clicks: 1 });
    // The hour repeated when clocks go back keeps its two offsets apart.
    expect(withOffset("2026-11-01T01:00", Date.parse("2026-11-01T08:00:00Z") / 1000)).toBe(
      "2026-11-01T01:00-07:00",
    );
    expect(withOffset("2026-11-01T01:00", Date.parse("2026-11-01T09:00:00Z") / 1000)).toBe(
      "2026-11-01T01:00-08:00",
    );
    expect(withOffset("2026-11-20T10:30", Date.parse("2026-11-20T05:00:00Z") / 1000)).toBe(
      "2026-11-20T10:30+05:30",
    );
    // Stored hours of the autumn change (news, 1 November): 01:00 twice.
    await db.insert(schema.gscDaily).values({
      ...ref,
      searchType: "news",
      date: "2026-11-01",
      clicks: 3,
      impressions: 7,
    });
    await db.insert(schema.gscHourly).values([
      {
        ...ref,
        searchType: "news",
        date: "2026-11-01",
        hour: new Date("2026-11-01T08:00:00Z"),
        clicks: 1,
        impressions: 3,
      },
      {
        ...ref,
        searchType: "news",
        date: "2026-11-01",
        hour: new Date("2026-11-01T09:00:00Z"),
        clicks: 2,
        impressions: 4,
      },
    ]);
    const autumn = await gscOverTime(db, {
      projectId,
      type: "news",
      from: "2026-11-01",
      to: "2026-11-01",
      step: "hour",
    });
    expect(autumn.rows.map((r) => ("hour" in r ? r.hour : null))).toEqual([
      "2026-11-01T01:00-07:00",
      "2026-11-01T01:00-08:00",
    ]);
    await expect(gscOverTime(db, { ...q, projectId, step: "week" })).rejects.toThrow(/step/);
  });

  it("puts visits from the primary analytics connector next to clicks, by page key", async () => {
    const answer = await gscPages(stores(), { ...q, projectId });
    expect(answer.pages[0]).toMatchObject({
      pageKey: "/a",
      clicks: 13,
      impressions: 140,
      visits: 70,
      pageviews: 120,
    });
    expect(answer.pages[0]?.urls.sort()).toEqual([A, WWW_A]);
    expect(answer.pages[1]).toMatchObject({ pageKey: "/b", visits: 0, pageviews: 0 });
    expect(analytics.asked[0]?.connectorId).toBe(umamiId);
    // Pacific days: 2026-11-19 00:00 PST is 08:00 UTC.
    expect(JSON.stringify(analytics.asked[0]?.params)).toContain("2026-11-19T08:00:00.000Z");
    expect(JSON.stringify(analytics.asked[0]?.params)).toContain("2026-11-21T08:00:00.000Z");
    expect(answer.meta.notes.join(" ")).toMatch(/primary analytics connector.*Connector: "Umami"/);

    analytics = fakeAnalytics("not-ready");
    const waiting = await gscPages(stores(), { ...q, projectId });
    expect(waiting.pages[0]?.visits).toBeNull();
    expect(waiting.meta.notes.join(" ")).toMatch(/counting copy is not ready/);
  });

  it("gives a page's queries and a query's pages", async () => {
    const page = await gscPageQueries(stores(), { ...q, projectId, page: "/a" });
    expect(page.totals).toMatchObject({ clicks: 13, impressions: 140, visits: 70 });
    expect(page.queries).toEqual([
      expect.objectContaining({ query: "codes", clicks: 7, impressions: 48 }),
    ]);
    expect(page.days).toHaveLength(2);
    const query = await gscQueryPages(stores(), { ...q, projectId, query: "codes" });
    expect(query.totals).toMatchObject({ clicks: 15, impressions: 82 });
    expect(query.pages.map((p) => p.page)).toEqual([A, WWW_A]);
  });

  it("gives breakdowns, sitemaps and URL inspection", async () => {
    const countries = await gscCountries(db, { ...q, projectId });
    expect(countries.country).toEqual([
      { country: "usa", value: "US", clicks: 10, impressions: 80, position: 7.5, ctr: 0.125 },
    ]);
    const branded = await gscBranded(db, { ...q, projectId });
    expect(branded.branded).toEqual([]);
    expect(branded.meta.notes.join(" ")).toMatch(/Google classifies only some sites/);
    const sitemaps = await gscSitemaps(db, { ...q, projectId });
    expect(sitemaps.sitemaps).toEqual([
      expect.objectContaining({
        path: "https://site.com/sitemap.xml",
        contents: [{ type: "web", submitted: 10 }],
      }),
    ]);
    const inspection = await gscUrlInspection(db, { ...q, projectId });
    expect(inspection.pages).toEqual([expect.objectContaining({ page: A, verdict: "PASS" })]);
    const one = await gscUrlInspection(db, { ...q, projectId, page: "/a" });
    expect(one.pages).toHaveLength(1);
  });

  it("adds up the project's Search Console connectors (one per site), and answers per connector on request", async () => {
    // A second site of the project: its own property (they never overlap).
    const de = await addTestConnector(db, projectId, {
      type: "gsc",
      name: "Search Console DE",
      config: { siteUrl: "sc-domain:site.de" },
    });
    const deRef = { connectorId: de.id, searchType: "web" as const };
    try {
      await db.insert(schema.gscDaily).values({
        ...deRef,
        date: "2026-11-19",
        clicks: 5,
        impressions: 50,
        position: 7,
      });
      await db.insert(schema.gscQueries).values({
        ...deRef,
        date: "2026-11-19",
        query: "codes",
        clicks: 1,
        impressions: 10,
        position: 3,
      });
      await db.insert(schema.gscPages).values({
        ...deRef,
        date: "2026-11-19",
        page: "https://site.de/a",
        pageKey: "/a",
        clicks: 3,
        impressions: 20,
        position: 2,
      });
      // site.de's newest day is 19 November, site.com's 20 November: the
      // combined answer ends at their common newest day, with a note.
      const early = await gscTotals(db, { ...q, projectId });
      expect(early.meta.combined).toBe(true);
      expect(early.meta.newestDay).toBe("2026-11-19");
      expect(early.totals).toEqual({ clicks: 15, impressions: 150, ctr: 0.1, position: 5.7 });
      expect(early.meta.coverage?.map((c) => [c.site, c.firstDay, c.newestDay])).toEqual([
        ["sc-domain:site.com", "2026-11-19", "2026-11-20"],
        ["sc-domain:site.de", "2026-11-19", "2026-11-19"],
      ]);
      expect(early.meta.notes.join(" ")).toMatch(
        /cover different days: .*"Search Console DE" from 2026-11-19 to 2026-11-19.* common newest day, 2026-11-19/,
      );

      // Both sites have 20 November now.
      await db.insert(schema.gscDaily).values({
        ...deRef,
        date: "2026-11-20",
        clicks: 2,
        impressions: 20,
        position: 4,
      });
      const both = await gscTotals(db, { ...q, projectId });
      // Clicks and impressions summed; CTR = clicks ÷ impressions; position
      // weighted by impressions: (5×100 + 20×53 + 7×50 + 4×20) ÷ 223.
      expect(both.totals).toEqual({ clicks: 30, impressions: 223, ctr: 0.1345, position: 8.9 });
      expect(both.days.map((d) => [d.date, d.clicks, d.impressions])).toEqual([
        ["2026-11-19", 15, 150],
        ["2026-11-20", 15, 73],
      ]);
      expect(both.meta.notes.join(" ")).toMatch(
        new RegExp(
          `adds up the project's 2 Search Console connectors .*"Search Console DE" ${de.id}`,
        ),
      );
      expect(both.meta.notes.join(" ")).not.toMatch(/cover different days/);
      const over = await gscOverTime(db, { ...q, projectId });
      expect(over.rows.map((r) => ("date" in r ? [r.date, r.clicks] : null))).toEqual([
        ["2026-11-19", 15],
        ["2026-11-20", 15],
      ]);

      // Queries are summed across the sites.
      const queries = await gscQueries(db, { ...q, projectId });
      expect(queries.queries[0]).toMatchObject({ query: "codes", clicks: 16, impressions: 92 });
      // Days are the dates the query has, not one per site and date.
      const codesDays = await db.execute<{ n: number }>(sql`
        select count(distinct date)::int as n from gsc_queries where query = 'codes'
          and date between ${q.from} and ${q.to}`);
      expect(queries.queries[0]?.days).toBe(codesDays[0]?.n);
      // site.com reached Google's row limit for queries on a day: the combined list says so.
      expect(queries.meta.notes.join(" ")).toMatch(
        /1 of the sites reached Google's row limit for queries.*combined ranking may be incomplete/,
      );
      // site.de too.
      await db.insert(schema.gscDayState).values({
        ...deRef,
        date: "2026-11-19",
        state: "final",
        rowCap: ["query"],
      });
      expect((await gscQueries(db, { ...q, projectId })).meta.notes.join(" ")).toMatch(
        /2 of the sites reached Google's row limit for queries/,
      );

      // Pages are told apart by host: two sites' /a are two pages; site.com
      // and www.site.com are one. /a has visits null (two sites share its key).
      const pages = await gscPages(stores(), { ...q, projectId });
      expect(
        pages.pages.map((p) => ["host" in p ? p.host : null, p.pageKey, p.clicks, p.visits]),
      ).toEqual([
        ["site.com", "/a", 13, null],
        ["site.de", "/a", 3, null],
        ["site.com", "/b", 1, 0],
      ]);
      expect(pages.total).toBe(3);
      // By page, descending: host and page key both descending.
      const desc = await gscPages(stores(), { ...q, projectId, sort: "page", dir: "desc" });
      expect(desc.pages.map((p) => ["host" in p ? p.host : null, p.pageKey])).toEqual([
        ["site.de", "/a"],
        ["site.com", "/b"],
        ["site.com", "/a"],
      ]);
      // Paging over the combined rows.
      const second = await gscPages(stores(), { ...q, projectId, limit: 1, offset: 1 });
      expect(second.pages.map((p) => ["host" in p ? p.host : null, p.clicks])).toEqual([
        ["site.de", 3],
      ]);
      expect(second.more).toBe(true);
      expect(second.total).toBe(3);

      // Sitemaps are per connector: the first one added, with a note.
      const maps = await gscSitemaps(db, { ...q, projectId });
      expect(maps.meta.combined).toBe(false);
      expect(maps.meta.connector.site).toBe("sc-domain:site.com");
      expect(maps.meta.notes.join(" ")).toMatch(/per connector, never added up/);

      // connector=ID: that site's numbers only.
      const other = await gscTotals(db, { ...q, projectId, connector: de.id });
      expect(other.meta.combined).toBe(false);
      expect(other.meta.connector).toEqual({
        id: de.id,
        name: "Search Console DE",
        site: "sc-domain:site.de",
      });
      expect(other.totals?.clicks).toBe(7);
      const first = await gscTotals(db, { ...q, projectId, connector: ref.connectorId });
      expect(first.totals?.clicks).toBe(23);
      await expect(gscTotals(db, { ...q, projectId, connector: umamiId })).rejects.toThrow(
        /No Search Console connector .* in this project. It has: "Search Console"/,
      );
    } finally {
      await db.delete(schema.connectors).where(eq(schema.connectors.id, de.id));
    }
  });

  it("treats a day Google is still processing with no impressions as not there yet, never as 0", async () => {
    const day = { ...ref, date: "2026-11-21" };
    const thatDay = sql`connector_id = ${ref.connectorId} and date = '2026-11-21'`;
    await db.insert(schema.gscDaily).values({ ...day, clicks: 0, impressions: 0, position: null });
    await db.insert(schema.gscDayState).values({ ...day, state: "fresh" });
    try {
      const today = await gscTotals(db, { projectId, from: "2026-11-21", to: "2026-11-21" });
      expect(today.meta.newestDay).toBe("2026-11-20");
      expect(today.meta.range.noData).toBe(true);
      expect(today.totals).toBeNull();
      // Compared with the day before: no 0 against 53 impressions.
      const compared = await gscTotals(db, {
        projectId,
        from: "2026-11-21",
        to: "2026-11-21",
        compare: "previous",
      });
      expect(compared.totals).toBeNull();
      // A longer range ends at the newest day with numbers.
      const week = await gscTotals(db, {
        projectId,
        range: "last_7_days",
        now: new Date("2026-11-21T20:00:00Z"),
      });
      expect(week.meta.to).toBe("2026-11-20");
      expect(week.totals?.impressions).toBe(153);
      // Once Google gives impressions, the day counts (still marked fresh).
      await db.execute(sql`update gsc_daily set clicks = 1, impressions = 4 where ${thatDay}`);
      const later = await gscTotals(db, { projectId, from: "2026-11-21", to: "2026-11-21" });
      expect(later.meta.newestDay).toBe("2026-11-21");
      expect(later.totals?.impressions).toBe(4);
      expect(later.meta.freshDays).toEqual(["2026-11-21"]);
      // 20 – 21 Nov vs 18 – 19 Nov: the days start on the 19th, so 2 days vs 1:
      // clicks and impressions are not compared.
      const short = await gscTotals(db, {
        projectId,
        from: "2026-11-20",
        to: "2026-11-21",
        compare: "previous",
      });
      expect(short.meta.range.days).toBe(2);
      expect(short.meta.previous).toMatchObject({ days: 1, partial: true });
      expect(short.meta.pageNotes).toContain(
        "Search Console's days start on 2026-11-19, so clicks and impressions aren't compared: this range has data for 2 days, the compared period for 1.",
      );
    } finally {
      await db.execute(sql`delete from gsc_day_state where ${thatDay}`);
      await db.execute(sql`delete from gsc_daily where ${thatDay}`);
    }
  });

  it("answers 404 when the project has no Search Console", async () => {
    const [other] = await db.insert(schema.projects).values({ name: "Other" }).returning();
    await expect(gscTotals(db, { projectId: other?.id as string })).rejects.toThrow(
      "No Search Console connector in this project",
    );
  });
});

describe.skipIf(!url)("Search Console answers over three sites, one of them quiet", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";
  let A = "";
  let B = "";
  let C = "";
  const days = Array.from({ length: 7 }, (_, i) => `2026-11-${String(14 + i).padStart(2, "0")}`);
  const now = new Date("2026-11-22T12:00:00Z");
  const analytics = fakeAnalytics([]);
  /** A full daily read that finished at `at` and read up to `day` (as the sync saves it). */
  const cursor = async (connectorId: string, at: string, day?: string) => {
    await db
      .insert(schema.syncState)
      .values({ connectorId, stream: "gsc_daily", cursor: new Date(at) })
      .onConflictDoUpdate({
        target: [schema.syncState.connectorId, schema.syncState.stream],
        set: { cursor: new Date(at) },
      });
    if (day) await saveSearchRead(db, connectorId, { "gsc:web": day }, new Date(at));
  };

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    const [project] = await db.insert(schema.projects).values({ name: "Three" }).returning();
    projectId = project?.id as string;
    const add = async (name: string, siteUrl: string) =>
      (await addTestConnector(db, projectId, { type: "gsc", name, config: { siteUrl } })).id;
    A = await add("A", "sc-domain:a.com");
    B = await add("B", "https://b.com/");
    C = await add("C", "sc-domain:c.org");
    const web = (connectorId: string) => ({ connectorId, searchType: "web" as const });
    // A and B have searches every day; C, a small site, last on 15 November.
    // Google gives no row for a day without impressions, so C has no rows
    // (and no day state) after the 15th.
    await db.insert(schema.gscDaily).values([
      ...days.flatMap((date) => [
        { ...web(A), date, clicks: 10, impressions: 100, position: 5 },
        { ...web(B), date, clicks: 4, impressions: 40, position: 10 },
      ]),
      { ...web(C), date: "2026-11-14", clicks: 1, impressions: 3, position: 30 },
      { ...web(C), date: "2026-11-15", clicks: 0, impressions: 2, position: 40 },
    ]);
    await db.insert(schema.gscDayState).values([
      ...days.flatMap((date) =>
        [A, B].map((id) => ({ ...web(id), date, state: "final" as const, rowCap: ["page"] })),
      ),
      ...["2026-11-14", "2026-11-15"].map((date) => ({
        ...web(C),
        date,
        state: "final" as const,
        rowCap: [],
      })),
    ]);
    await db.insert(schema.gscPages).values([
      // On 15 November only: missing from a capped day of its own site.
      {
        ...web(A),
        date: "2026-11-15",
        page: "https://a.com/x",
        pageKey: "/x",
        clicks: 5,
        impressions: 50,
        position: 2,
      },
      {
        ...web(B),
        date: "2026-11-15",
        page: "https://b.com/x",
        pageKey: "/x",
        clicks: 5,
        impressions: 50,
        position: 2,
      },
      // Every day: complete, whatever B's capped days are.
      ...days.map((date) => ({
        ...web(A),
        date,
        page: "https://a.com/y",
        pageKey: "/y",
        clicks: 1,
        impressions: 5,
        position: 2,
      })),
    ]);
  });

  afterAll(async () => {
    await db.delete(schema.connectors).where(sql`id in (${A}::uuid, ${B}::uuid, ${C}::uuid)`);
    await db.delete(schema.projects).where(eq(schema.projects.id, projectId));
    await conn.close();
  });

  it("ends at the newest day every site was read, not the quiet site's newest day with data", async () => {
    const range = { projectId, from: "2026-11-14", to: "2026-11-20", now };
    // No daily read finished yet: C counts as read only up to its own 15 November.
    const early = await gscTotals(db, range);
    expect(early.meta.newestDay).toBe("2026-11-15");
    // C's daily read finished after A's and B's (which stored the 20th): C
    // would have stored any later day it had, so it is read up to the 20th.
    await cursor(A, "2026-11-22T08:00:00Z", "2026-11-20");
    await cursor(B, "2026-11-22T08:30:00Z", "2026-11-20");
    await cursor(C, "2026-11-22T09:00:00Z", "2026-11-15");
    const all = await gscTotals(db, range);
    expect(all.meta.newestDay).toBe("2026-11-20");
    expect(all.days).toHaveLength(7);
    // 7 × (10 + 4) + 1 clicks, 7 × (100 + 40) + 5 impressions.
    expect(all.totals).toMatchObject({ clicks: 99, impressions: 985 });
    expect(all.meta.coverage?.map((c) => [c.name, c.firstDay, c.newestDay])).toEqual([
      ["A", "2026-11-14", "2026-11-20"],
      ["B", "2026-11-14", "2026-11-20"],
      ["C", "2026-11-14", "2026-11-20"],
    ]);
    // A preset ends at the common newest day too.
    const week = await gscTotals(db, { projectId, range: "last_7_days", now });
    expect(week.meta.to).toBe("2026-11-20");
    // Other search types: C has none, A and B none either: no newest day.
    expect((await gscTotals(db, { ...range, type: "image" })).meta.newestDay).toBeNull();
    // C's daily read finished before B's: B's newest day may still come for C.
    await cursor(C, "2026-11-22T08:15:00Z");
    expect((await gscTotals(db, range)).meta.newestDay).toBe("2026-11-20");
    await cursor(C, "2026-11-22T07:00:00Z");
    expect((await gscTotals(db, range)).meta.newestDay).toBe("2026-11-15");
  });

  it("marks a page atLeast only for a capped day of its own site it is missing from", async () => {
    await cursor(C, "2026-11-22T09:00:00Z");
    const stores = () => ({ db, analytics });
    const range = { projectId, from: "2026-11-14", to: "2026-11-15", now };
    const pages = await gscPages(stores(), range);
    expect(pages.pages.map((p) => ["host" in p ? p.host : null, p.pageKey, p.atLeast])).toEqual([
      ["a.com", "/x", true],
      ["b.com", "/x", true],
      ["a.com", "/y", false],
    ]);
    expect(pages.atLeastTotal).toBe(2);
    const one = await gscPages(stores(), { ...range, connector: A });
    expect(one.pages.map((p) => [p.pageKey, p.atLeast])).toEqual([
      ["/x", true],
      ["/y", false],
    ]);
    expect(one.atLeastTotal).toBe(1);
    // A page key filter matches every site's page with that key, in the
    // totals and the page list alike, and says so.
    const filters = [{ field: "page" as const, op: "is" as const, values: ["/x"] }];
    const totals = await gscTotals(db, { ...range, filters });
    expect(totals.totals?.clicks).toBe(10);
    expect(totals.meta.notes.join(" ")).toMatch(/matches every site's page with that page key/);
    const listed = await gscPages(stores(), { ...range, filters });
    expect(listed.pages.reduce((n, p) => n + p.clicks, 0)).toBe(10);
    // The full URL: one site.
    const oneSite = [{ field: "page" as const, op: "is" as const, values: ["https://b.com/x"] }];
    expect((await gscTotals(db, { ...range, filters: oneSite })).totals?.clicks).toBe(5);
  });

  it("never counts a day another site's cut-short daily run stored but did not finish", async () => {
    const range = { projectId, from: "2026-11-14", to: "2026-11-21", now };
    // A's run of the 23rd stores the 21st first (newest first), then runs out
    // of time: its cursor and its saved day stay at its full run of the 22nd.
    // B's run of the 23rd finishes with the 21st. C's last full read was on
    // the 22nd, before the 21st was there to read.
    await db.insert(schema.gscDaily).values([
      {
        connectorId: A,
        searchType: "web",
        date: "2026-11-21",
        clicks: 10,
        impressions: 100,
        position: 5,
      },
      {
        connectorId: B,
        searchType: "web",
        date: "2026-11-21",
        clicks: 4,
        impressions: 40,
        position: 10,
      },
    ]);
    await db.insert(schema.gscDayState).values(
      [A, B].map((connectorId) => ({
        connectorId,
        searchType: "web" as const,
        date: "2026-11-21",
        state: "fresh" as const,
        rowCap: [],
      })),
    );
    await cursor(A, "2026-11-22T08:00:00Z", "2026-11-20");
    await cursor(B, "2026-11-23T08:30:00Z", "2026-11-21");
    await cursor(C, "2026-11-22T09:00:00Z", "2026-11-15");
    const cut = await gscTotals(db, range);
    expect(cut.meta.newestDay).toBe("2026-11-20");
    expect(cut.totals).toMatchObject({ clicks: 99, impressions: 985 });
    expect(cut.meta.coverage?.map((c) => [c.name, c.newestDay, c.behind ?? false])).toEqual([
      ["A", "2026-11-21", false],
      ["B", "2026-11-21", false],
      ["C", "2026-11-20", false],
    ]);
    // Both A and B cut short after storing the 21st: C still ends at the 20th.
    await db
      .update(schema.syncState)
      .set({ cursor: new Date("2026-11-22T08:30:00Z") })
      .where(sql`connector_id = ${B} and stream = 'gsc_daily'`);
    await saveSearchRead(db, B, { "gsc:web": "2026-11-20" }, new Date("2026-11-22T08:30:00Z"));
    expect((await gscTotals(db, range)).meta.newestDay).toBe("2026-11-20");

    // C stuck: its last full read is more than 3 days before A's and B's. It
    // no longer holds the answer back: A and B count to the 21st, C only up
    // to its own last day, and the note names it.
    await cursor(A, "2026-11-23T08:00:00Z", "2026-11-21");
    await cursor(B, "2026-11-23T08:30:00Z", "2026-11-21");
    await db
      .update(schema.syncState)
      .set({ cursor: new Date("2026-11-19T09:00:00Z") })
      .where(sql`connector_id = ${C} and stream = 'gsc_daily'`);
    const stuck = await gscTotals(db, range);
    expect(stuck.meta.newestDay).toBe("2026-11-21");
    // 8 × (10 + 4) + 1 clicks, 8 × (100 + 40) + 5 impressions.
    expect(stuck.totals).toMatchObject({ clicks: 113, impressions: 1125 });
    expect(stuck.meta.coverage?.map((c) => [c.name, c.newestDay, c.behind ?? false])).toEqual([
      ["A", "2026-11-21", false],
      ["B", "2026-11-21", false],
      ["C", "2026-11-15", true],
    ]);
    const notes = stuck.meta.notes.join(" ");
    expect(notes).toMatch(/"C" \(sc-domain:c\.org\) is behind/);
    expect(notes).toMatch(/included only up to 2026-11-15, the last day it covers/);
    // 3 days or less behind: C holds the answer back again.
    await db
      .update(schema.syncState)
      .set({ cursor: new Date("2026-11-20T09:00:00Z") })
      .where(sql`connector_id = ${C} and stream = 'gsc_daily'`);
    expect((await gscTotals(db, range)).meta.newestDay).toBe("2026-11-15");
  });
});
