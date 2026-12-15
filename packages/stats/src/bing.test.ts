import {
  addTestConnector,
  analyticsConnector,
  createDb,
  type Database,
  resetDatabase,
  saveSearchRead,
  schema,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bingBacklinks,
  bingCrawl,
  bingIssues,
  bingPage,
  bingPages,
  bingPositions,
  bingSitemaps,
  bingTerm,
  bingTerms,
  bingTotals,
} from "./bing.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Bing answers", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";
  let ref: { connectorId: string };
  const A = "https://site.com/a";
  const B = "https://site.com/b";
  const C = "https://site.com/c/x";

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "bing",
      name: "Bing",
      config: { siteUrl: "https://site.com/" },
    });
    ref = { connectorId: connector.id };

    // Every day from Friday 6 to Saturday 21 November: Bing's newest day is the 21st.
    await db.insert(schema.bingDaily).values(
      Array.from({ length: 16 }, (_, i) => ({
        ...ref,
        day: `2026-11-${String(6 + i).padStart(2, "0")}`,
        clicks: 10,
        impressions: 100,
      })),
    );
    await db.insert(schema.bingTerms).values([
      { ...ref, week: "2026-11-13", term: "codes", clicks: 2, impressions: 10, position: 2 },
      { ...ref, week: "2026-11-20", term: "codes", clicks: 4, impressions: 30, position: 6 },
      { ...ref, week: "2026-11-20", term: "ids", clicks: 1, impressions: 5, position: null },
    ]);
    // Weeks dated Friday 13 November (6 to 12 November) and 20 November (13 to 19).
    // Pages A and B are in the top 100 only the second week; C both weeks. For
    // A's first week only its terms are known.
    const top = (page: string, week: string, clicks: number, position: number | null) => ({
      ...ref,
      week,
      page,
      pageKey: new URL(page).pathname,
      clicks,
      impressions: clicks * 10,
      position,
    });
    await db
      .insert(schema.bingPages)
      .values([
        top(A, "2026-11-20", 9, 3),
        top(B, "2026-11-20", 1, 6),
        top(C, "2026-11-13", 2, 2),
        top(C, "2026-11-20", 3, 4),
      ]);
    const pageTerm = (page: string, week: string, term: string, clicks: number, imp: number) => ({
      ...ref,
      page,
      pageKey: new URL(page).pathname,
      week,
      term,
      clicks,
      impressions: imp,
      position: 5,
    });
    await db
      .insert(schema.bingPageTerms)
      .values([
        pageTerm(A, "2026-11-13", "codes", 1, 20),
        pageTerm(A, "2026-11-13", "ids", 1, 5),
        pageTerm(A, "2026-11-20", "codes", 3, 40),
        pageTerm(B, "2026-11-20", "codes", 1, 8),
      ]);
    await db.insert(schema.bingTermDaily).values([
      { ...ref, term: "codes", day: "2026-11-19", clicks: 1, impressions: 4 },
      { ...ref, term: "codes", day: "2026-11-21", clicks: 2, impressions: 6 },
    ]);
    await db.insert(schema.bingPositions).values([
      {
        ...ref,
        page: A,
        pageKey: "/a",
        term: "codes",
        week: "2026-11-13",
        position: 1,
        clicks: 1,
        impressions: 2,
      },
      {
        ...ref,
        page: A,
        pageKey: "/a",
        term: "codes",
        week: "2026-11-20",
        position: 1,
        clicks: 2,
        impressions: 3,
      },
      {
        ...ref,
        page: A,
        pageKey: "/a",
        term: "codes",
        week: "2026-11-20",
        position: 4,
        clicks: 0,
        impressions: 9,
      },
    ]);
    await db.insert(schema.bingCrawlDaily).values({
      ...ref,
      day: "2026-11-20",
      crawled: 100,
      inIndex: 80,
      linksIn: 5,
      crawlErrors: 1,
      code2xx: 90,
      code301: 5,
      code302: 0,
      code4xx: 1,
      code5xx: 0,
      otherCodes: 4,
      blockedByRobots: 0,
      timeouts: 0,
      dnsFailures: 0,
      malware: 0,
    });
    await db.insert(schema.bingSitemaps).values([
      {
        ...ref,
        url: "https://site.com/s1.xml",
        day: "2026-11-01",
        status: "Success",
        urlCount: 10,
      },
      { ...ref, url: "https://site.com/s1.xml", day: "2026-11-18", status: "Failed", urlCount: 10 },
      { ...ref, url: "https://site.com/s2.xml", day: "2026-11-01", status: "Success" },
      { ...ref, url: "https://site.com/s2.xml", day: "2026-11-19", gone: true },
    ]);
    await db.insert(schema.bingSiteIssues).values([
      { ...ref, kind: "crawl_issue", item: A, day: "2026-11-10", data: { Url: A, HttpCode: 404 } },
      { ...ref, kind: "crawl_issue", item: A, day: "2026-11-15", data: null, gone: true },
      { ...ref, kind: "blocked_url", item: B, day: "2026-11-15", data: { Url: B } },
    ]);
    await db.insert(schema.bingBacklinks).values([
      {
        ...ref,
        page: A,
        pageKey: "/a",
        sourceUrl: "https://fan.site/1",
        day: "2026-11-10",
        anchorText: "old",
      },
      {
        ...ref,
        page: A,
        pageKey: "/a",
        sourceUrl: "https://fan.site/1",
        day: "2026-11-17",
        anchorText: "new",
      },
      {
        ...ref,
        page: A,
        pageKey: "/a",
        sourceUrl: "https://fan.site/2",
        day: "2026-11-10",
        anchorText: "x",
      },
      {
        ...ref,
        page: A,
        pageKey: "/a",
        sourceUrl: "https://fan.site/2",
        day: "2026-11-17",
        gone: true,
      },
      {
        ...ref,
        page: B,
        pageKey: "/b",
        sourceUrl: "https://fan.site/3",
        day: "2026-11-10",
        anchorText: "b",
      },
    ]);
    await db.insert(schema.bingUrlInfo).values([
      { ...ref, page: A, pageKey: "/a", day: "2026-11-10", httpStatus: 200, linksIn: 2 },
      { ...ref, page: A, pageKey: "/a", day: "2026-11-17", httpStatus: 200, linksIn: 3 },
    ]);
  });

  afterAll(async () => {
    await conn?.close();
  });

  const q = { projectId: "", from: "2026-11-01", to: "2026-11-30" };
  const query = () => ({ ...q, projectId });
  const page = (values: string[], extra: object = {}) => ({
    field: "page" as const,
    values,
    ...extra,
  });

  it("gives complete site totals per day, by default for 12 weeks up to Bing's newest day", async () => {
    const answer = await bingTotals(db, { projectId });
    expect(answer.meta).toMatchObject({
      connectorType: "bing",
      from: "2026-08-30",
      to: "2026-11-21",
      preset: null,
      range: { start: "2026-08-30", end: "2026-11-22", noData: false },
      grain: "day",
      firstDay: "2026-11-06",
      newestDay: "2026-11-21",
      newestWeek: "2026-11-20",
      lastError: null,
    });
    expect(answer.totals).toMatchObject({ clicks: 160, impressions: 1600, ctr: 0.1 });
    expect(answer.days).toHaveLength(16);
    expect(answer.days[0]).toEqual({ day: "2026-11-06", clicks: 10, impressions: 100, ctr: 0.1 });
    expect(answer).not.toHaveProperty("previous");
  });

  it("averages the top 100 pages' position over the whole weeks in the range, per week too", async () => {
    const answer = await bingTotals(db, query());
    // Weeks dated 13 and 20 November: (2×20 + 3×90 + 4×30 + 6×10) ÷ 150 = 3.27.
    expect(answer.totals).toEqual({ clicks: 160, impressions: 1600, ctr: 0.1, position: 3.3 });
    expect(answer.meta.weeks).toEqual({ from: "2026-11-06", to: "2026-11-19", count: 2 });
    expect(answer.weeks).toEqual([
      {
        week: "2026-11-13",
        from: "2026-11-06",
        to: "2026-11-12",
        clicks: 70,
        impressions: 700,
        ctr: 0.1,
        position: 2,
      },
      {
        week: "2026-11-20",
        from: "2026-11-13",
        to: "2026-11-19",
        clicks: 70,
        impressions: 700,
        ctr: 0.1,
        position: 3.5,
      },
    ]);
    expect(answer.meta.notes.join(" ")).toContain("Bing has no site position");
    expect(answer.meta.notes.join(" ")).toContain("Bing's days start on 2026-11-06");
  });

  it("compares with the period before, each with its own weeks", async () => {
    const answer = await bingTotals(db, {
      ...query(),
      from: "2026-11-13",
      to: "2026-11-19",
      compare: "previous",
    });
    expect(answer.meta.weeks).toEqual({ from: "2026-11-13", to: "2026-11-19", count: 1 });
    expect(answer.meta.previous).toEqual({
      start: "2026-11-06",
      end: "2026-11-13",
      noData: false,
      days: 7,
      weeks: { from: "2026-11-06", to: "2026-11-12", count: 1 },
    });
    expect(answer.totals).toMatchObject({ clicks: 70, position: 3.5 });
    expect(answer.previous).toMatchObject({ clicks: 70, position: 2 });
    expect(answer.previousDays).toHaveLength(7);
    expect(answer.previousWeeks).toHaveLength(1);
  });

  it("never compares clicks over fewer days: the compared period is marked partial", async () => {
    // 10 – 16 Nov vs 3 – 9 Nov: Bing's days start on 6 Nov, so 7 days vs 4.
    const answer = await bingTotals(db, {
      ...query(),
      from: "2026-11-10",
      to: "2026-11-16",
      compare: "previous",
    });
    expect(answer.meta.range.days).toBe(7);
    expect(answer.meta.previous).toMatchObject({ days: 4, partial: true });
    expect(answer.meta.notes).toContain(
      "Clicks and impressions aren't compared: this range has data for 7 days, the compared period for 4.",
    );
    // Same days on both sides: not partial.
    const even = await bingTotals(db, {
      ...query(),
      from: "2026-11-13",
      to: "2026-11-19",
      compare: "previous",
    });
    expect(even.meta.previous?.partial).toBeUndefined();
  });

  it("ends presets at Bing's newest day and says when a period has no data", async () => {
    const now = new Date("2026-11-23T12:00:00Z");
    const month = await bingTotals(db, {
      projectId,
      range: "last_30_days",
      compare: "previous",
      now,
    });
    expect(month.meta).toMatchObject({
      preset: "last_30_days",
      from: "2026-10-23",
      to: "2026-11-21",
      weeks: { count: 2 },
      previous: { start: "2026-09-23", end: "2026-10-23", noData: true },
    });
    expect(month.totals).toMatchObject({ clicks: 160 });
    expect(month.previous).toBeNull();
    expect(month.meta.notes[0]).toContain("ends at Bing's newest day, 2026-11-21");

    const week = await bingTotals(db, { projectId, range: "last_7_days", now });
    expect(week.meta.weeks.count).toBe(0);
    expect(week.totals).toMatchObject({ clicks: 70, position: null });
    expect(week.meta.notes[0]).toContain("no whole Bing week");

    const december = await bingTotals(db, {
      projectId,
      range: "this_month",
      compare: "previous",
      now: new Date("2026-12-01T08:00:00Z"),
    });
    expect(december.meta.range).toEqual({
      start: "2026-12-01",
      end: "2026-12-02",
      noData: true,
      days: 0,
    });
    expect(december.totals).toBeNull();
    expect(december.days).toEqual([]);
    expect(december.meta.notes[0]).toContain("Bing has no data for this range");
  });

  it("gives a page filter's weekly top 100 numbers, with atLeast for missing weeks", async () => {
    const c = await bingTotals(db, { ...query(), filters: [page(["/c/x"])] });
    expect(c.meta.grain).toBe("week");
    // (2×20 + 4×30) ÷ 50 = 3.2.
    expect(c.totals).toEqual({
      clicks: 5,
      impressions: 50,
      ctr: 0.1,
      position: 3.2,
      atLeast: false,
    });
    expect(c.days).toEqual([]);
    expect(c.weeks.map((w) => [w.week, w.clicks])).toEqual([
      ["2026-11-13", 2],
      ["2026-11-20", 3],
    ]);
    expect(c.meta.notes.join(" ")).toContain("Filtered by page");

    // Several values: any of them, by page key or URL. A week with none of them is null.
    const ab = await bingTotals(db, { ...query(), filters: [page(["/a", B])] });
    expect(ab.totals).toEqual({
      clicks: 10,
      impressions: 100,
      ctr: 0.1,
      position: 3.3,
      atLeast: true,
    });
    expect(ab.weeks.map((w) => [w.week, w.clicks, w.position])).toEqual([
      ["2026-11-13", null, null],
      ["2026-11-20", 10, 3.3],
    ]);

    const notA = await bingTotals(db, { ...query(), filters: [page(["/a"], { not: true })] });
    expect(notA.totals).toMatchObject({ clicks: 6, atLeast: true });
    const under = await bingTotals(db, {
      ...query(),
      filters: [page(["/c"], { op: "starts_with" })],
    });
    expect(under.totals).toMatchObject({ clicks: 5, atLeast: false });

    // A page asked for by name that was never in the top 100 makes the totals "at least".
    const withMissing = await bingTotals(db, {
      ...query(),
      filters: [page(["/c/x", "https://site.com/never"])],
    });
    expect(withMissing.totals).toMatchObject({ clicks: 5, impressions: 50, atLeast: true });
    // Only names count: not, and starts_with with no other page, stay exact.
    const notMissing = await bingTotals(db, {
      ...query(),
      filters: [page(["/c/x"]), page(["/never"], { not: true })],
    });
    expect(notMissing.totals).toMatchObject({ clicks: 5, atLeast: false });

    const none = await bingTotals(db, { ...query(), filters: [page(["/none"])] });
    expect(none.totals).toBeNull();
    expect(none.meta.notes[0]).toContain("No matching page");

    await expect(
      bingTotals(db, { ...query(), filters: [{ field: "country", values: ["US"] }] }),
    ).rejects.toThrow("Bing answers can be filtered only by page or group, not by country");
    await expect(bingTerm(db, { ...query(), term: "x", filters: [page(["/a"])] })).rejects.toThrow(
      "Only bing/totals, bing/pages, bing/crawl/pages and bing/terms take filters",
    );
  });

  it("sums terms over the whole weeks in the range, weighting position by impressions", async () => {
    const answer = await bingTerms(db, query());
    expect(answer.terms[0]).toEqual({
      term: "codes",
      clicks: 6,
      impressions: 40,
      position: 5,
      weeks: 2,
      ctr: 0.15,
      top100: true,
    });
    expect(answer.terms[1]).toMatchObject({ term: "ids", position: null });
    expect(answer.meta.notes.join(" ")).toContain("top 100");
    // 13 to 19 November is exactly the week dated Friday 20 November.
    const week = await bingTerms(db, { ...query(), from: "2026-11-13", to: "2026-11-19" });
    expect(week.terms.map((t) => [t.term, t.clicks])).toEqual([
      ["codes", 4],
      ["ids", 1],
    ]);
    // 14 to 30 November holds no whole week Bing has given yet.
    const none = await bingTerms(db, { ...query(), from: "2026-11-14" });
    expect(none.terms).toEqual([]);
    expect(none.meta.weeks).toEqual({ from: null, to: null, count: 0 });
  });

  it("lists pages from Bing's top 100 rows only, atLeast when missing some weeks", async () => {
    const answer = await bingPages(db, query());
    expect(answer.pages).toEqual([
      {
        page: A,
        pageKey: "/a",
        clicks: 9,
        impressions: 90,
        ctr: 0.1,
        position: 3,
        weeks: 1,
        atLeast: true,
      },
      {
        page: C,
        pageKey: "/c/x",
        clicks: 5,
        impressions: 50,
        ctr: 0.1,
        position: 3.2,
        weeks: 2,
        atLeast: false,
      },
      expect.objectContaining({ pageKey: "/b", clicks: 1, atLeast: true }),
    ]);
    expect(answer).toMatchObject({ total: 3, atLeastTotal: 2, more: false });
    expect(answer.meta.notes.join(" ")).toContain("at least");
    const only = await bingPages(db, { ...query(), from: "2026-11-13" });
    expect(only.pages.map((p) => [p.pageKey, p.clicks, p.atLeast])).toEqual([
      ["/a", 9, false],
      ["/c/x", 3, false],
      ["/b", 1, false],
    ]);
  });

  it("pages, sorts, searches and filters the page list", async () => {
    const first = await bingPages(db, { ...query(), limit: 2 });
    expect(first.pages.map((p) => p.pageKey)).toEqual(["/a", "/c/x"]);
    expect(first.more).toBe(true);
    const next = await bingPages(db, { ...query(), limit: 2, offset: 2 });
    expect(next.pages.map((p) => p.pageKey)).toEqual(["/b"]);
    expect(next).toMatchObject({ more: false, total: 3 });

    const keys = async (more: object) =>
      (await bingPages(db, { ...query(), ...more })).pages.map((p) => p.pageKey);
    expect(await keys({ sort: "position", dir: "asc" })).toEqual(["/a", "/c/x", "/b"]);
    expect(await keys({ sort: "page" })).toEqual(["/a", "/b", "/c/x"]);
    expect(await keys({ sort: "value", dir: "desc" })).toEqual(["/c/x", "/b", "/a"]);
    expect(await keys({ search: "C/" })).toEqual(["/c/x"]);
    expect(await keys({ filters: [page(["/a"], { not: true })] })).toEqual(["/c/x", "/b"]);
    // A key that keeps a space encoded is found by the words people read.
    await db.execute(sql`update bing_pages set page_key = '/my%20b' where page_key = '/b'`);
    try {
      expect(await keys({ search: "My B" })).toEqual(["/my%20b"]);
      expect(await keys({ filters: [page(["my b"], { op: "contains" })] })).toEqual(["/my%20b"]);
      // And by is, starts with and ends with, in either spelling.
      expect(await keys({ filters: [page(["/my b"])] })).toEqual(["/my%20b"]);
      expect(await keys({ filters: [page(["/my%20b"])] })).toEqual(["/my%20b"]);
      expect(await keys({ filters: [page(["/my b"], { op: "starts_with" })] })).toEqual([
        "/my%20b",
      ]);
      expect(await keys({ filters: [page(["y b"], { op: "ends_with" })] })).toEqual(["/my%20b"]);
      expect(await keys({ filters: [page(["/my b"], { not: true })] })).toEqual(["/a", "/c/x"]);
    } finally {
      await db.execute(sql`update bing_pages set page_key = '/b' where page_key = '/my%20b'`);
    }
    await expect(bingPages(db, { ...query(), sort: "visitors" })).rejects.toThrow(
      'bing/pages can\'t sort by "visitors"',
    );
  });

  it("answers one page by URL or by Pragnatics' page key", async () => {
    for (const page of [A, "/a"]) {
      const answer = await bingPage(db, { ...query(), page });
      expect(answer.weeks.map((w) => [w.week, w.clicks, w.atLeast])).toEqual([
        ["2026-11-13", 2, true],
        ["2026-11-20", 9, false],
      ]);
      expect(answer.terms.map((t) => [t.term, t.clicks])).toEqual([
        ["codes", 4],
        ["ids", 1],
      ]);
      expect(answer.info).toHaveLength(2);
      expect(answer.info[0]).toMatchObject({ day: "2026-11-17", linksIn: 3 });
      expect(answer.backlinks).toEqual([
        expect.objectContaining({
          sourceUrl: "https://fan.site/1",
          anchorText: "new",
          since: "2026-11-17",
        }),
      ]);
    }
  });

  it("answers one term: days, its top 100 weeks and its pages", async () => {
    const answer = await bingTerm(db, { ...query(), term: "codes" });
    expect(answer.days.map((d) => d.day)).toEqual(["2026-11-19", "2026-11-21"]);
    expect(answer.top100Weeks).toHaveLength(2);
    expect(answer.pages.map((p) => [p.page, p.clicks])).toEqual([
      [A, 4],
      [B, 1],
    ]);
  });

  it("answers positions, crawl, sitemaps, issues and backlinks", async () => {
    const positions = await bingPositions(db, { ...query(), page: "/a", term: "codes" });
    expect(positions.positions).toEqual([
      { position: 1, clicks: 3, impressions: 5 },
      { position: 4, clicks: 0, impressions: 9 },
    ]);
    expect(positions.weeks).toHaveLength(3);

    const crawl = await bingCrawl(db, query());
    expect(crawl.days).toEqual([expect.objectContaining({ day: "2026-11-20", inIndex: 80 })]);
    expect(crawl.days[0]).not.toHaveProperty("connectorId");

    const sitemaps = await bingSitemaps(db, query());
    expect(sitemaps.sitemaps).toEqual([
      expect.objectContaining({
        url: "https://site.com/s1.xml",
        status: "Failed",
        day: "2026-11-18",
        gone: false,
      }),
      // Removed sitemaps come last, with their last known values.
      expect.objectContaining({
        url: "https://site.com/s2.xml",
        status: "Success",
        gone: true,
        goneOn: "2026-11-19",
      }),
    ]);
    expect(sitemaps.totals).toMatchObject({ sitemaps: 1, urls: 10, notSuccess: 1, removed: 1 });
    expect(sitemaps.changes).toHaveLength(4);

    const issues = await bingIssues(db, query());
    expect(issues.issues).toEqual([expect.objectContaining({ kind: "blocked_url", item: B })]);
    expect(issues.changes).toHaveLength(3);

    const all = await bingBacklinks(db, query());
    expect(all.backlinks.map((b) => b.sourceUrl)).toEqual([
      "https://fan.site/1",
      "https://fan.site/3",
    ]);
  });

  it("adds up the project's Bing connectors (one per site), and answers per connector on request", async () => {
    const de = await addTestConnector(db, projectId, {
      type: "bing",
      name: "Bing DE",
      config: { siteUrl: "https://site.de/" },
    });
    const deRef = { connectorId: de.id };
    try {
      // site.de's newest day is 20 November, site.com's 21 November.
      await db.insert(schema.bingDaily).values(
        Array.from({ length: 15 }, (_, i) => ({
          ...deRef,
          day: `2026-11-${String(6 + i).padStart(2, "0")}`,
          clicks: 1,
          impressions: 10,
        })),
      );
      await db.insert(schema.bingTerms).values({
        ...deRef,
        week: "2026-11-20",
        term: "codes",
        clicks: 5,
        impressions: 50,
        position: 4,
      });
      await db.insert(schema.bingPages).values({
        ...deRef,
        week: "2026-11-20",
        page: "https://www.site.de/a",
        pageKey: "/a",
        clicks: 7,
        impressions: 70,
        position: 1,
      });
      const range = { projectId, from: "2026-11-06", to: "2026-11-21" };
      const totals = await bingTotals(db, range);
      expect(totals.meta.combined).toBe(true);
      // The answer ends at the common newest day: 6 to 20 November, both sites.
      expect(totals.meta.newestDay).toBe("2026-11-20");
      expect(totals.days).toHaveLength(15);
      expect(totals.days[0]).toEqual({ day: "2026-11-06", clicks: 11, impressions: 110, ctr: 0.1 });
      expect(totals.totals).toMatchObject({ clicks: 165, impressions: 1650, ctr: 0.1 });
      const notes = totals.meta.notes.join(" ");
      expect(notes).toMatch(
        new RegExp(`adds up the project's 2 Bing connectors .*"Bing DE" ${de.id}`),
      );
      expect(notes).toMatch(/cover different days: .*"Bing DE" from 2026-11-06 to 2026-11-20/);
      expect(totals.meta.coverage?.map((c) => c.newestDay)).toEqual(["2026-11-21", "2026-11-20"]);

      // A quiet site: site.de had no searches on 21 November, so Bing gave no
      // row, but its daily read finished after site.com's (which has the 21st).
      // Read up to the 21st, it does not cut site.com's newest day.
      // A full daily read that finished at `at` and read up to `day` (as the sync saves it).
      const cursor = async (connectorId: string, at: string, day: string) => {
        await db
          .insert(schema.syncState)
          .values({ connectorId, stream: "bing_daily", cursor: new Date(at) })
          .onConflictDoUpdate({
            target: [schema.syncState.connectorId, schema.syncState.stream],
            set: { cursor: new Date(at) },
          });
        await saveSearchRead(db, connectorId, { "bing:day": day }, new Date(at));
      };
      await cursor(ref.connectorId, "2026-11-23T08:00:00Z", "2026-11-21");
      await cursor(de.id, "2026-11-23T09:00:00Z", "2026-11-20");
      const quiet = await bingTotals(db, range);
      expect(quiet.meta.newestDay).toBe("2026-11-21");
      expect(quiet.days).toHaveLength(16);
      expect(quiet.totals).toMatchObject({ clicks: 175, impressions: 1750 });
      expect(quiet.meta.coverage?.map((c) => c.newestDay)).toEqual(["2026-11-21", "2026-11-21"]);
      // Read before site.com's newest day: the 21st may still come, so it is cut.
      await cursor(de.id, "2026-11-23T07:00:00Z", "2026-11-20");
      expect((await bingTotals(db, range)).meta.newestDay).toBe("2026-11-20");
      // site.com's run of the 24th writes the 22nd, then fails later on (its
      // cursor and saved day stay at the full run of the 23rd). site.de's
      // full read of the 24th lends it only the 21st, so it does not count 0
      // on the 22nd: the answer ends at the 21st.
      await db
        .insert(schema.bingDaily)
        .values({ ...ref, day: "2026-11-22", clicks: 3, impressions: 30 });
      await cursor(de.id, "2026-11-24T09:00:00Z", "2026-11-20");
      const failed = await bingTotals(db, { ...range, to: "2026-11-22" });
      expect(failed.meta.newestDay).toBe("2026-11-21");
      expect(failed.totals).toMatchObject({ clicks: 175, impressions: 1750 });
      expect(failed.meta.coverage?.map((c) => c.newestDay)).toEqual(["2026-11-22", "2026-11-21"]);
      await db
        .delete(schema.bingDaily)
        .where(sql`connector_id = ${ref.connectorId}::uuid and day = '2026-11-22'`);
      await db
        .delete(schema.syncState)
        .where(sql`connector_id in (${ref.connectorId}::uuid, ${de.id}::uuid)`);
      await db
        .delete(schema.syncWindowWork)
        .where(sql`connector_id in (${ref.connectorId}::uuid, ${de.id}::uuid)`);

      // Terms summed across sites, position weighted by impressions: (2×10 + 6×30 + 4×50) ÷ 90.
      const terms = await bingTerms(db, range);
      expect(terms.terms[0]).toMatchObject({
        term: "codes",
        clicks: 11,
        impressions: 90,
        position: 4.4,
      });
      // Weeks are the weeks the term has, not one per site and week.
      const [codesWeeks] = await db.execute<{ n: number; rows: number }>(sql`
        select count(distinct week)::int as n, count(*)::int as rows from bing_terms
        where term = 'codes' and week between '2026-11-06' and '2026-11-21'`);
      expect(codesWeeks?.rows).toBeGreaterThan(codesWeeks?.n ?? 0);
      expect(terms.terms[0]?.weeks).toBe(codesWeeks?.n);

      // Pages are told apart by host (www. left out): two sites' /a are two pages.
      const pages = await bingPages(db, range);
      expect(pages.pages.map((p) => ["host" in p ? p.host : null, p.pageKey, p.clicks])).toEqual([
        ["site.com", "/a", 9],
        ["site.de", "/a", 7],
        ["site.com", "/c/x", 5],
        ["site.com", "/b", 1],
      ]);
      expect(pages.total).toBe(4);
      // By page, descending: host and page key both descending.
      const desc = await bingPages(db, { ...range, sort: "page", dir: "desc" });
      expect(desc.pages.map((p) => ["host" in p ? p.host : null, p.pageKey])).toEqual([
        ["site.de", "/a"],
        ["site.com", "/c/x"],
        ["site.com", "/b"],
        ["site.com", "/a"],
      ]);
      const paged = await bingPages(db, { ...range, limit: 2, offset: 2 });
      expect(paged.pages.map((p) => p.pageKey)).toEqual(["/c/x", "/b"]);
      expect(paged.more).toBe(false);

      // Sitemaps and crawl are per connector: the first one added, with a note.
      const maps = await bingSitemaps(db, range);
      expect(maps.meta.combined).toBe(false);
      expect(maps.meta.connector.site).toBe("https://site.com/");
      expect(maps.meta.notes.join(" ")).toMatch(/per connector, never added up/);

      // connector=ID: that site only.
      const one = await bingTotals(db, { ...range, connector: de.id });
      expect(one.meta.combined).toBe(false);
      expect(one.totals).toMatchObject({ clicks: 15, impressions: 150 });
    } finally {
      await db.delete(schema.connectors).where(eq(schema.connectors.id, de.id));
    }
  });

  it("never counts Bing as a website analytics connector (or as still copying)", async () => {
    await expect(analyticsConnector(db, projectId)).rejects.toThrow(
      /No website analytics connector in this project/,
    );
  });

  it("refuses bad days and projects without Bing", async () => {
    await expect(bingTotals(db, { projectId, from: "2026-13-45" })).rejects.toThrow(
      "from must be a day like 2026-11-20",
    );
    await expect(
      bingTotals(db, { projectId, from: "2026-11-30", to: "2026-11-01" }),
    ).rejects.toThrow("from is after to");
    const [other] = await db.insert(schema.projects).values({ name: "Other" }).returning();
    await expect(bingTotals(db, { projectId: other?.id as string })).rejects.toThrow(
      "No Bing connector in this project",
    );
  });
});
