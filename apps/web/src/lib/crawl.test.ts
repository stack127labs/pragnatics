import { describe, expect, it } from "vitest";
import type { BingMeta } from "./bing-page.ts";
import {
  type BingCrawlAnswer,
  type BingCrawlDay,
  type BingSitemap,
  type BothSitemapsAnswer,
  bingSitemapRows,
  bingSitemapsPath,
  bothSitemapRows,
  crawlFootNotes,
  crawlMetrics,
  crawlNote,
  crawlPagesNote,
  crawlSettingsNote,
  daysList,
  emptyListNotes,
  firstAttention,
  type GscInspectionPage,
  type GscInspectionSummary,
  growthStart,
  gscSitemapRows,
  httpDailySeries,
  httpEmptyText,
  httpFilterCodes,
  httpFilterLabel,
  httpFilterOf,
  httpParts,
  indexView,
  inspectedName,
  lastCrawledRows,
  nextInspectionOffset,
  noCrawlText,
  perDayText,
  shareLabel,
  sitemapPath,
  sitemapsNote,
  sizeText,
  statusParts,
  viewOf,
  withView,
} from "./crawl.ts";

// Example Bing, Last 30 days on 1 Dec 2026: crawl days 31 Oct – 29 Nov
// against 1 – 30 Oct (Bing has no rows for 26 and 27 Oct).
const meta: BingMeta = {
  connector: { id: "c1", name: "Example Bing", site: "https://example.com/" },
  from: "2026-10-31",
  to: "2026-11-29",
  preset: "last_30_days",
  range: { start: "2026-10-31", end: "2026-11-30", noData: false },
  weeks: { from: null, to: null, count: 0 },
  previous: {
    start: "2026-10-01",
    end: "2026-10-31",
    noData: false,
    weeks: { from: null, to: null, count: 0 },
  },
  firstDay: "2026-06-02",
  newestDay: "2026-11-29",
  newestWeek: "2026-11-27",
  lastSyncAt: null,
  lastError: null,
  notes: [],
};

const row = (day: string, crawled: number): BingCrawlDay => ({
  day,
  crawled,
  inIndex: 0,
  linksIn: 0,
  crawlErrors: 0,
  code2xx: 0,
  code301: 0,
  code302: 0,
  code4xx: 0,
  code5xx: 0,
  otherCodes: 0,
  blockedByRobots: 1,
  timeouts: 0,
  dnsFailures: 0,
  malware: 0,
});

const crawl: BingCrawlAnswer = {
  meta,
  totals: {
    days: 30,
    missingDays: [],
    perDay: { crawled: 45819.4, crawlErrors: 1553.1, timeouts: 32.1, dnsFailures: 0, malware: 0 },
    sums: { crawled: 1374582, crawlErrors: 46593, timeouts: 963, dnsFailures: 0, malware: 0 },
    blockedByRobots: 1,
    newestDay: "2026-11-29",
  },
  previous: {
    days: 28,
    missingDays: ["2026-10-26", "2026-10-27"],
    perDay: { crawled: 40017.8, crawlErrors: 1036.1, timeouts: 7.1, dnsFailures: 0, malware: 0 },
    sums: { crawled: 1120498, crawlErrors: 29011, timeouts: 199, dnsFailures: 0, malware: 0 },
    blockedByRobots: 1,
    newestDay: "2026-10-30",
  },
  index: {
    from: "2026-10-31",
    to: "2026-11-29",
    inIndex: { first: 6832, newest: 8719, change: 1887 },
    linksIn: { first: 680, newest: 1051, change: 371 },
  },
  http: {
    day: "2026-11-29",
    total: 36309,
    codes: [
      { code: "2xx", count: 33169, share: 0.9135 },
      { code: "301", count: 1308, share: 0.036 },
      { code: "302", count: 0, share: 0 },
      { code: "4xx", count: 540, share: 0.0149 },
      { code: "5xx", count: 10, share: 0.0003 },
      { code: "other", count: 1282, share: 0.0353 },
    ],
  },
  days: [row("2026-10-31", 40000), row("2026-11-29", 56000)],
  previousDays: [row("2026-10-01", 30000), row("2026-10-30", 31000)],
};

describe("the tab in the address", () => {
  it("is Overview unless view=crawl, and Overview stays out of the address", () => {
    expect(viewOf({})).toBe("overview");
    expect(viewOf({ view: "crawl" })).toBe("crawl");
    expect(withView({ range: "7d" }, "crawl")).toEqual({ range: "7d", view: "crawl" });
    expect(withView({ range: "7d", view: "crawl", page: ["/a"] }, "overview")).toEqual({
      range: "7d",
      page: ["/a"],
    });
  });
});

describe("Bing crawl overview", () => {
  it("compares averages per day, and blocked by robots.txt as one day's value", () => {
    const m = crawlMetrics(crawl, "previous");
    expect(m.map((x) => [x.id, x.value, x.earlier])).toEqual([
      ["crawled", "45,819", "40,018"],
      ["crawlErrors", "1,553", "1,036"],
      ["timeouts", "32.1", "7.1"],
      ["blockedByRobots", "1", "1"],
    ]);
    // From the numbers as shown: 45,819 against 40,018.
    expect(m[0]?.change).toBeCloseTo(14.496, 2);
    expect(m[1]?.better).toBe("down");
    expect(m[3]?.sub).toBe("on 29 Nov");
    expect(m[3]?.change).toBe(0);
  });

  it("has no earlier values or changes with Compare: Nothing", () => {
    const m = crawlMetrics({ ...crawl, previous: undefined }, "none");
    expect(m.every((x) => x.earlier === null && x.change === null)).toBe(true);
    expect(m[0]?.earlierSeries).toEqual([]);
  });

  it("writes averages per day", () => {
    expect(perDayText(45819.4)).toBe("45,819");
    expect(perDayText(32.14)).toBe("32.1");
    expect(perDayText(7)).toBe("7");
  });

  it("says which days Bing left out and why changes are averages", () => {
    expect(crawlNote(crawl, "previous", "crawled")).toBe(
      "Bing has no crawl numbers for 26 and 27 Oct 2026, so the period before has 28 days. Changes compare averages per day.",
    );
    expect(crawlNote(crawl, "none", "crawled")).toBeNull();
    expect(crawlNote(crawl, "none", "blockedByRobots")).toMatch(/not a count per day/);
    // The period before has days, but Bing gave no crawl numbers for any.
    expect(crawlNote({ ...crawl, previous: null }, "previous", "crawled")).toMatch(
      /^Bing has no crawl numbers for .*, so there is nothing to compare with\.$/,
    );
    // The range itself has none: one line instead of dashes.
    expect(noCrawlText({ ...crawl, totals: null })).toMatch(/^Bing has no crawl numbers for /);
    expect(noCrawlText(crawl)).toBeNull();
  });

  it("names days as people say them", () => {
    expect(daysList(["2026-10-26"])).toBe("26 Oct 2026");
    expect(daysList(["2026-10-26", "2026-10-27"])).toBe("26 and 27 Oct 2026");
    expect(daysList(["2026-09-30", "2026-10-03", "2026-10-09"])).toBe(
      "30 Sep 2026, 3 and 9 Oct 2026",
    );
  });
});

describe("Bing index and HTTP codes", () => {
  it("gives the newest value and its change since the range's first crawl day", () => {
    expect(indexView(crawl, "inIndex")).toMatchObject({
      value: "8,719",
      on: "29 Nov",
      changeText: "+1,887",
      since: "31 Oct",
    });
    expect(indexView(crawl, "linksIn")?.changeText).toBe("+371");
    expect(indexView({ ...crawl, index: null }, "inIndex")).toBeNull();
  });

  it("keeps the API's code order, 0 included", () => {
    const parts = httpParts(crawl.http);
    expect(parts.map((p) => p.id)).toEqual(["2xx", "301", "302", "4xx", "5xx", "other"]);
    expect(parts.find((p) => p.id === "302")?.count).toBe(0);
    expect(parts.find((p) => p.id === "other")?.sub).toBe("codes Bing doesn't name");
  });

  it("writes shares", () => {
    expect(shareLabel(0.9135)).toBe("91.4%");
    expect(shareLabel(0.0003)).toBe("<0.1%");
    expect(shareLabel(0)).toBe("0%");
    expect(shareLabel(null)).toBe("");
  });

  it("resolves the HTTP chart menu's choices", () => {
    expect(httpFilterCodes(null)).toEqual(["2xx", "301", "302", "4xx", "5xx", "other"]);
    expect(httpFilterCodes("errors")).toEqual(["4xx", "5xx"]);
    expect(httpFilterCodes("5xx")).toEqual(["5xx"]);
    expect(httpFilterOf("all")).toBeNull();
    expect(httpFilterOf("errors")).toBe("errors");
    expect(httpFilterOf("301")).toBe("301");
    expect(httpFilterLabel(httpFilterOf("other"))).toBe("Other");
    expect(httpEmptyText(httpFilterOf("2xx"))).toBe(
      "Bing held no Success (2xx) responses on any day in this range.",
    );
    expect(httpFilterLabel(null)).toBe("All responses");
    expect(httpFilterLabel("errors")).toBe("Errors (4xx + 5xx)");
    expect(httpFilterLabel("5xx")).toBe("Server error (5xx)");
  });

  it("builds daily HTTP series for all codes, errors only, or a single code", () => {
    const days: BingCrawlDay[] = [
      {
        ...row("2026-11-28", 100),
        code2xx: 33000,
        code301: 1200,
        code302: 5,
        code4xx: 20,
        code5xx: 3,
        otherCodes: 100,
      },
      {
        ...row("2026-11-29", 100),
        code2xx: 33169,
        code301: 1308,
        code302: 0,
        code4xx: 21,
        code5xx: 4,
        otherCodes: 120,
      },
    ];
    const all = httpDailySeries(days, null);
    expect(all.days).toEqual(["2026-11-28", "2026-11-29"]);
    expect(all.series.map((s) => s.code)).toEqual(["2xx", "301", "302", "4xx", "5xx", "other"]);
    expect(all.series[0]).toMatchObject({
      code: "2xx",
      color: "var(--chart-1)",
      values: [33000, 33169],
    });
    expect(all.series.every((s) => s.color.startsWith("var(--"))).toBe(true);

    const errors = httpDailySeries(days, "errors");
    expect(errors.series.map((s) => [s.code, s.values])).toEqual([
      ["4xx", [20, 21]],
      ["5xx", [3, 4]],
    ]);

    const only5xx = httpDailySeries(days, "5xx");
    expect(only5xx.series.map((s) => [s.code, s.values])).toEqual([["5xx", [3, 4]]]);
    expect(only5xx.allZero).toBe(false);

    // Empty days, single day, and all-zero filtered series
    expect(httpDailySeries([], null)).toMatchObject({ days: [], allZero: false });
    const single = httpDailySeries([days[1] as BingCrawlDay], "302");
    expect(single.days).toEqual(["2026-11-29"]);
    expect(single.series[0]?.values).toEqual([0]);
    expect(single.allZero).toBe(true);
    expect(httpEmptyText("302")).toBe(
      "Bing held no Moved for now (302) responses on any day in this range.",
    );
    expect(httpEmptyText("errors")).toBe(
      "Bing held no 4xx or 5xx responses on any day in this range.",
    );
    expect(httpEmptyText(null)).toBe("Bing held no HTTP responses on any day in this range.");
  });
});

const sitemap = (url: string, n: number, extra: Partial<BingSitemap> = {}): BingSitemap => ({
  url,
  day: "2026-12-01",
  type: "Sitemap",
  status: "Success",
  urlCount: n,
  isIndex: false,
  submittedAt: "2026-02-12T00:00:00.000Z",
  lastCrawledAt: "2026-11-29T10:46:00.000Z",
  gone: false,
  goneOn: null,
  firstSeen: "2026-11-23",
  startDay: "2026-11-23",
  startCount: n,
  growth: 0,
  ...extra,
});

describe("sitemap tables", () => {
  const bing = [
    sitemap("https://example.com/sitemap.xml", 9519, { isIndex: true, growth: 549 }),
    sitemap("https://example.com/sitemaps/authors.xml", 4),
    sitemap("https://example.com/sitemaps/blog.xml", 2690, { growth: 79 }),
    sitemap("https://example.com/sitemaps/setup.xml", 1781, { gone: true, goneOn: "2026-12-01" }),
    sitemap("https://example.com/sitemaps/stats.xml", 1152, { growth: -1 }),
  ];

  it("puts the index first, then most URLs, gone ones last", () => {
    const rows = bingSitemapRows(bing, "2026");
    expect(rows.map((r) => r.name)).toEqual([
      "/sitemap.xml",
      "/sitemaps/blog.xml",
      "/sitemaps/stats.xml",
      "/sitemaps/authors.xml",
      "/sitemaps/setup.xml",
    ]);
    expect(rows[0]?.index).toBe(true);
  });

  it("writes Bing's cells: growth signed, 0 quiet, gone with its day and no growth", () => {
    const rows = bingSitemapRows(bing, "2026");
    const by = (name: string) => rows.find((r) => r.name === name)?.cells;
    expect(by("/sitemaps/blog.xml")?.growth).toEqual({ text: "+79", tone: "up" });
    expect(by("/sitemaps/stats.xml")?.growth).toEqual({ text: "−1", tone: "down" });
    expect(by("/sitemaps/authors.xml")?.growth).toEqual({ text: "0", quiet: true });
    expect(by("/sitemaps/setup.xml")?.status?.text).toBe("Gone 1 Dec");
    expect(by("/sitemaps/setup.xml")?.growth?.text).toBe("—");
    expect(by("/sitemaps/setup.xml")?.urls?.text).toBe("1,781");
    expect(by("/sitemap.xml")?.read?.text).toBe("29 Nov 10:46");
    expect(by("/sitemap.xml")?.submitted?.text).toBe("12 Feb");
  });

  it("asks for Bing's sitemaps with the page's range, so growth counts from its start", () => {
    expect(bingSitemapsPath("p 1", "range=last_7_days")).toBe(
      "/projects/p%201/bing/sitemaps?range=last_7_days",
    );
    expect(bingSitemapsPath("p1", "from=2026-11-29&to=2026-11-30")).toBe(
      "/projects/p1/bing/sitemaps?from=2026-11-29&to=2026-11-30",
    );
    expect(bingSitemapsPath("p1", null)).toBe("/projects/p1/bing/sitemaps");
  });

  it("finds the day most sitemaps count growth from", () => {
    expect(growthStart(bing)).toBe("2026-11-23");
    expect(growthStart([])).toBeNull();
  });

  it("writes Google's cells: problems quiet at 0, red above, Pending", () => {
    const rows = gscSitemapRows(
      [
        {
          path: "https://example.com/sitemaps/docs.xml",
          day: "2026-12-01",
          type: "SITEMAP",
          isIndex: false,
          isPending: false,
          lastSubmitted: "2026-11-04T09:00:00.000Z",
          lastDownloaded: "2026-11-30T07:30:00.000Z",
          warnings: 0,
          errors: 2,
          urls: 1160,
          gone: false,
          goneOn: null,
        },
        {
          path: "https://example.com/sitemaps/new.xml",
          day: "2026-12-01",
          type: "SITEMAP",
          isIndex: false,
          isPending: true,
          lastSubmitted: "2026-12-01T09:00:00.000Z",
          lastDownloaded: null,
          warnings: null,
          errors: null,
          urls: null,
          gone: false,
          goneOn: null,
        },
      ],
      "2026",
    );
    expect(rows[0]?.cells).toMatchObject({
      urls: { text: "1,160" },
      read: { text: "30 Nov" },
      errors: { text: "2", tone: "down" },
      warnings: { text: "0", quiet: true },
    });
    expect(rows[1]?.cells.read).toEqual({ text: "Pending", quiet: true });
    expect(rows[1]?.cells.urls?.text).toBe("—");
  });

  it("says why an index isn't added and what Gone means", () => {
    expect(
      sitemapsNote("Bing", 9519, [{ goneOn: "2026-12-01" }, { goneOn: "2026-12-01" }]),
    ).toEqual([
      "An index sitemap lists the other sitemaps, so its 9,519 URLs are theirs again and aren't added to the total.",
      "Gone: Bing stopped listing it on 1 Dec 2026; its last numbers are kept.",
    ]);
    expect(sitemapsNote("Google", 0, [])).toEqual([]);
  });

  it("matches sitemaps by path", () => {
    expect(sitemapPath("https://www.example.com/sitemaps/blog.xml")).toBe("/sitemaps/blog.xml");
    expect(sitemapPath("/a.xml")).toBe("/a.xml");
    // Shown decoded.
    expect(sitemapPath("https://site.com/sitemaps/café.xml")).toBe("/sitemaps/café.xml");
  });
});

describe("both engines' sitemaps", () => {
  const side = {
    bing: {
      listed: true,
      url: "https://example.com/sitemaps/blog.xml",
      isIndex: false,
      urlCount: 2690,
      status: "Success",
      lastCrawledAt: "2026-11-28T10:01:00.000Z",
    },
    google: {
      listed: true,
      url: "https://example.com/sitemaps/blog.xml",
      isIndex: false,
      urls: 2273,
      errors: 0,
      warnings: 0,
      lastDownloaded: "2026-11-04T07:30:00.000Z",
    },
  };
  const notGoogle = {
    listed: false,
    url: null,
    isIndex: false,
    urls: null,
    errors: null,
    warnings: null,
    lastDownloaded: null,
  };
  const answer: BothSitemapsAnswer = {
    connectors: { bing: null, gsc: null },
    totals: {
      bing: { sitemaps: 2, urls: 2690 },
      google: { sitemaps: 1, urls: 2273 },
      onlyBing: 1,
      onlyGoogle: 0,
    },
    sitemaps: [
      { path: "/sitemaps/blog.xml", ...side },
      {
        path: "/sitemap.xml",
        bing: {
          ...side.bing,
          url: "https://example.com/sitemap.xml",
          isIndex: true,
          urlCount: 9519,
        },
        google: notGoogle,
      },
    ],
  };

  it("says when an engine doesn't list a sitemap, never 0", () => {
    const rows = bothSitemapRows(answer, "2026");
    expect(rows.map((r) => r.name)).toEqual(["/sitemap.xml", "/sitemaps/blog.xml"]);
    expect(rows[0]?.cells.googleUrls).toEqual({ text: "not at Google", quiet: true });
    expect(rows[1]?.cells).toMatchObject({
      bingUrls: { text: "2,690" },
      googleUrls: { text: "2,273" },
      bingRead: { text: "28 Nov" },
      googleRead: { text: "4 Nov" },
    });
  });

  it("leaves out the columns of an engine the project has no connector for", () => {
    const rows = bothSitemapRows(
      { ...answer, sitemaps: [{ path: "/sitemaps/blog.xml", bing: side.bing, google: null }] },
      "2026",
    );
    expect(Object.keys(rows[0]?.cells ?? {})).toEqual(["bingUrls", "bingRead"]);
  });
});

describe("Bing's empty lists and notes", () => {
  const issues = {
    meta,
    counts: {
      crawl_issue: 0,
      blocked_url: 0,
      deep_link_block: 0,
      query_parameter: 0,
      connected_page: 0,
    },
    empty: true,
    crawlSettings: {
      CrawlBoostAvailable: false,
      CrawlBoostEnabled: false,
      CrawlRate: Array(24).fill(5),
    },
    issues: [],
  };

  it("says empty lists are Bing listing none, not no problems", () => {
    expect(emptyListNotes(issues, { meta, total: 0, empty: true, backlinks: [] }, crawl)).toEqual([
      "Bing lists no crawl issues, blocked URLs, deep link blocks, URL parameters or connected pages for this site, though it counts crawl errors each day.",
      "Bing's API lists no backlinks for this site, though its crawl numbers count 1,051 links in on 29 Nov 2026.",
    ]);
  });

  it("leaves out lists with rows (they get a card)", () => {
    const some = { ...issues, counts: { ...issues.counts, crawl_issue: 3 }, empty: false };
    expect(
      emptyListNotes(some, { meta, total: 2, empty: false, backlinks: [] }, undefined),
    ).toEqual([
      "Bing lists no blocked URLs, deep link blocks, URL parameters or connected pages for this site.",
    ]);
  });

  it("writes Bing's crawl settings", () => {
    expect(crawlSettingsNote(issues.crawlSettings)).toBe(
      "Crawl speed setting: 5 at every hour of the day, on Bing's own scale (not a number of visits). Crawl boost: not offered for this site.",
    );
    expect(
      crawlSettingsNote({ CrawlRate: [1, 10], CrawlBoostAvailable: true, CrawlBoostEnabled: true }),
    ).toBe(
      "Crawl speed setting: 1 to 10 depending on the hour of the day, on Bing's own scale (not a number of visits). Crawl boost: on.",
    );
    expect(crawlSettingsNote(null)).toBeNull();
  });

  it("keeps the API's notes for people and drops the ones for scripts", () => {
    expect(
      crawlFootNotes([
        "This range ends at Bing's newest crawl day, 2026-11-29.",
        "code2xx, code301 … are snapshot counts.",
        "totals.perDay is each day count's sum divided by the days Bing has.",
      ]),
    ).toEqual([]);
    expect(
      crawlFootNotes(["Bing's crawl days start on 2025-06-01."], ["", "Crawl boost: on."]),
    ).toEqual(["Bing's crawl days start on 1 Jun 2025.", "Crawl boost: on."]);
  });

  it("says which pages Bing knows in one sentence", () => {
    expect(crawlPagesNote(undefined)).toBeNull();
    expect(
      crawlPagesNote({ lastCheckAt: "2026-12-07T03:00:00.000Z" } as Parameters<
        typeof crawlPagesNote
      >[0]),
    ).toBe(
      "Pages from each week's top 100 by Bing impressions; each row shows its newest stored answer (newest 7 Dec 2026).",
    );
    expect(
      crawlPagesNote({ lastCheckAt: null } as unknown as Parameters<typeof crawlPagesNote>[0]),
    ).toBe(
      "Pages from each week's top 100 by Bing impressions; each row shows its newest stored answer.",
    );
  });

  it("writes page sizes", () => {
    expect(sizeText(820)).toBe("820 B");
    expect(sizeText(48_400)).toBe("48 KB");
    expect(sizeText(1_230_000)).toBe("1.2 MB");
  });
});

describe("Search Console URL inspection", () => {
  const summary: GscInspectionSummary = {
    asOf: "2026-11-24",
    lastCheckAt: "2026-12-01T03:12:00.000Z",
    total: 12,
    statuses: [
      { status: "indexed", label: "Indexed", count: 1, share: 0.0833, reasons: [] },
      { status: "redirect", label: "Redirect", count: 2, share: 0.1667, reasons: [] },
      {
        status: "not_indexed",
        label: "Not indexed",
        count: 1,
        share: 0.0833,
        reasons: [{ coverageState: "Crawled - currently not indexed", count: 1 }],
      },
      { status: "unknown", label: "Unknown to Google", count: 8, share: 0.6667, reasons: [] },
      { status: "other", label: "No answer", count: 0, share: 0, reasons: [] },
    ],
    attention: [
      { group: "not_indexed", label: "Not indexed", count: 1 },
      { group: "unknown", label: "Unknown to Google", count: 8 },
      { group: "canonical", label: "Canonical mismatch", count: 0 },
      { group: "fetch", label: "Fetch or robots.txt problem", count: 0 },
    ],
  };

  it("lists the four statuses in plain words, with Google's reasons for not indexed", () => {
    const parts = statusParts(summary);
    expect(parts.map((p) => [p.label, p.count])).toEqual([
      ["Indexed", 1],
      ["Redirects", 2],
      ["Not indexed", 1],
      ["Unknown to Google", 8],
    ]);
    expect(parts[2]?.sub).toBe("Google says: Crawled - currently not indexed");
  });

  it("has no parts before any page is inspected (never four clean 0s)", () => {
    const none: GscInspectionSummary = {
      ...summary,
      total: 0,
      statuses: summary.statuses.map((s) => ({ ...s, count: 0, share: 0, reasons: [] })),
      attention: summary.attention.map((a) => ({ ...a, count: 0 })),
    };
    expect(statusParts(none)).toEqual([]);
    expect(statusParts(undefined)).toEqual([]);
  });

  it("pages through every inspected URL by offset until there is no more", () => {
    const answer = (n: number, more: boolean) => ({ more, pages: Array.from({ length: n }) });
    const first = answer(1000, true);
    expect(nextInspectionOffset(first, [first])).toBe(1000);
    const second = answer(1000, true);
    expect(nextInspectionOffset(second, [first, second])).toBe(2000);
    const last = answer(12, false);
    expect(nextInspectionOffset(last, [first, second, last])).toBeUndefined();
  });

  it("shows No answer only when some URL has it", () => {
    const withOther = {
      ...summary,
      statuses: summary.statuses.map((s) => (s.status === "other" ? { ...s, count: 2 } : s)),
    };
    expect(statusParts(withOther).at(-1)?.label).toBe("No answer");
  });

  it("picks the first group with pages", () => {
    expect(firstAttention(summary)).toBe("not_indexed");
    expect(
      firstAttention({ ...summary, attention: summary.attention.map((a) => ({ ...a, count: 0 })) }),
    ).toBeNull();
  });

  const page = (url: string, last: string | null): GscInspectionPage => ({
    page: url,
    pageKey: new URL(url).pathname,
    day: "2026-11-24",
    verdict: null,
    coverageState: null,
    lastCrawlAt: last,
    status: last ? "indexed" : "unknown",
    attention: [],
    daysSinceCrawl: null,
  });

  it("puts never crawled into one count and the rest oldest first", () => {
    const { never, crawled } = lastCrawledRows([
      page("https://example.com/docs", null),
      page("https://example.com/", "2026-11-30T08:00:00.000Z"),
      page("https://example.com/stats", "2026-07-14T19:20:00.000Z"),
      page("http://example.com/", "2026-08-23T11:10:00.000Z"),
    ]);
    expect(never).toBe(1);
    expect(crawled.map((p) => p.page)).toEqual([
      "https://example.com/stats",
      "http://example.com/",
      "https://example.com/",
    ]);
  });

  it("names a URL by its path on the site's own https host, else in full", () => {
    const site = "sc-domain:example.com";
    expect(inspectedName("https://example.com/stats", "/stats", site)).toBe("/stats");
    expect(inspectedName("https://www.example.com/", "/", site)).toBe("https://www.example.com/");
    expect(inspectedName("http://example.com/", "/", site)).toBe("http://example.com/");
    expect(inspectedName("https://example.com/a", "/a", "https://example.com/")).toBe("/a");
  });
});
