import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ServiceFormatError } from "../types.ts";
import {
  bingDate,
  stableJson,
  translateCrawl,
  translateCrawlSettings,
  translateDays,
  translateIssues,
  translateLinkCounts,
  translatePositions,
  translateSitemaps,
  translateSites,
  translateUrlInfo,
  translateUrlLinks,
  translateWeeks,
} from "./translate.ts";

/** Trimmed real answers from example.com (2026-11-23). */
const fixture = (method: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${method}.json`, import.meta.url), "utf8"));

describe("Bing dates", () => {
  it("reads /Date(ms)/ in UTC, with or without an offset", () => {
    expect(bingDate("/Date(1761264000000)/")?.toISOString()).toBe("2025-10-24T00:00:00.000Z");
    expect(bingDate("/Date(1761264000000+0000)/")?.toISOString()).toBe("2025-10-24T00:00:00.000Z");
  });

  it("treats Bing's year-1 'never' and anything else as missing", () => {
    expect(bingDate("/Date(-62135596800000)/")).toBeNull();
    expect(bingDate("2025-10-24")).toBeNull();
    expect(bingDate(null)).toBeNull();
  });
});

describe("Bing translate (real answers)", () => {
  it("lists sites without their verification codes", () => {
    const sites = translateSites(fixture("GetUserSites"));
    expect(sites).toEqual([{ url: "https://example.com/", verified: true }]);
  });

  it("reads site clicks and impressions per UTC day", () => {
    const { rows, rejected } = translateDays(
      "GetRankAndTrafficStats",
      fixture("GetRankAndTrafficStats"),
    );
    expect(rejected).toEqual([]);
    expect(rows).toHaveLength(10);
    expect(rows.at(-1)).toEqual({ day: "2026-11-21", clicks: 2977, impressions: 112866 });
  });

  it("reads weekly terms on Fridays and keeps only the impression position", () => {
    const { rows, rejected } = translateWeeks("GetQueryStats", fixture("GetQueryStats"));
    expect(rejected).toEqual([]);
    expect(rows[0]).toEqual({
      week: "2025-10-24",
      key: "running shoes guide",
      clicks: 11,
      impressions: 1410,
      position: 7,
    });
    for (const row of rows) expect(new Date(`${row.week}T00:00:00Z`).getUTCDay()).toBe(5);
    expect(rows.some((r) => "AvgClickPosition" in r)).toBe(false);
  });

  it("reads the page URL of GetPageStats from the field Query", () => {
    const { rows } = translateWeeks("GetPageStats", fixture("GetPageStats"));
    expect(rows[0]?.key).toBe("https://example.com/running-shoes-guide");
    expect(rows.at(-1)?.week).toBe("2026-11-20");
  });

  it("reads the terms of one page", () => {
    const { rows } = translateWeeks("GetPageQueryStats", fixture("GetPageQueryStats"));
    expect(rows[0]).toMatchObject({ key: "running shoe sizes", impressions: 24, position: 8 });
  });

  it("reads term days, position details and crawl days", () => {
    expect(
      translateDays("GetQueryTrafficStats", fixture("GetQueryTrafficStats")).rows.at(-1),
    ).toEqual({ day: "2026-11-21", clicks: 10, impressions: 45 });
    expect(translatePositions(fixture("GetQueryPageDetailStats")).rows[0]).toEqual({
      week: "2026-10-23",
      position: 8,
      clicks: 1,
      impressions: 24,
    });
    const crawl = translateCrawl(fixture("GetCrawlStats")).rows.at(-1);
    expect(crawl).toMatchObject({
      day: "2026-11-22",
      crawled: 49419,
      inIndex: 8493,
      linksIn: 907,
      code5xx: 41,
      otherCodes: 1261,
      blockedByRobots: 1,
      timeouts: 22,
    });
  });

  it("reads page info, sitemaps and crawl settings", () => {
    const info = translateUrlInfo(fixture("GetUrlInfo"), "https://example.com/blog/hello-world");
    expect(info).toMatchObject({
      page: "https://example.com/blog/hello-world",
      httpStatus: 0,
      documentSize: 209713,
      linksIn: 0,
    });
    expect(info.lastCrawledAt?.toISOString()).toBe("2026-11-22T21:04:03.000Z");
    const sitemaps = translateSitemaps(fixture("GetFeeds")).rows;
    expect(sitemaps[0]).toMatchObject({
      url: "https://example.com/sitemaps/moved.xml",
      type: "Sitemap",
      status: "Success",
      urlCount: 617,
      compressed: false,
    });
    expect(translateCrawlSettings(fixture("GetCrawlSettings"))).toMatchObject({
      item: "settings",
      data: { CrawlBoostEnabled: false },
    });
  });

  it("reads empty backlink and issue lists", () => {
    expect(translateLinkCounts(fixture("GetLinkCounts"))).toEqual({ links: [], totalPages: 0 });
    expect(translateUrlLinks(fixture("GetUrlLinks"))).toEqual({ links: [], totalPages: 0 });
    expect(translateIssues("crawl_issue", fixture("GetCrawlIssues")).rows).toEqual([]);
    expect(translateIssues("blocked_url", fixture("GetBlockedUrls")).rows).toEqual([]);
  });
});

describe("Bing translate (shapes from Microsoft's docs)", () => {
  it("keys issue rows by URL, parameter or deep link, and keeps the row as given", () => {
    const issues = translateIssues("crawl_issue", {
      d: [{ Url: "https://site.com/a", HttpCode: 404, Issues: 2, InLinks: 3 }],
    });
    expect(issues.rows).toEqual([
      {
        item: "https://site.com/a",
        data: { Url: "https://site.com/a", HttpCode: 404, Issues: 2, InLinks: 3 },
      },
    ]);
    expect(
      translateIssues("query_parameter", { d: [{ Parameter: "ref", IsEnabled: true }] }).rows[0]
        ?.item,
    ).toBe("ref");
    expect(
      translateIssues("deep_link_block", {
        d: [
          {
            SearchUrl: "https://site.com/",
            DeepLinkUrl: "https://site.com/x",
            MarketCode: "en-US",
          },
        ],
      }).rows[0]?.item,
    ).toBe("https://site.com/ https://site.com/x");
    expect(translateIssues("connected_page", { d: [{ Other: 1 }] }).rows[0]?.item).toBe(
      '{"Other":1}',
    );
  });

  it("reads backlinks with their anchor text", () => {
    expect(
      translateLinkCounts({
        d: { Links: [{ Url: "https://site.com/a", Count: 4 }], TotalPages: 2 },
      }),
    ).toEqual({ links: [{ page: "https://site.com/a", count: 4 }], totalPages: 2 });
    expect(
      translateUrlLinks({
        d: {
          Details: [{ Url: "https://other.com/post", AnchorText: "great codes" }],
          TotalPages: 1,
        },
      }),
    ).toEqual({
      links: [{ sourceUrl: "https://other.com/post", anchorText: "great codes" }],
      totalPages: 1,
    });
  });
});

describe("Bing translate (bad answers)", () => {
  it("stops on a changed envelope", () => {
    expect(() => translateDays("GetRankAndTrafficStats", { rows: [] })).toThrow(ServiceFormatError);
    expect(() => translateWeeks("GetQueryStats", { d: {} })).toThrow(/expected \{"d": \[…\]\}/);
    expect(() => translateLinkCounts({ d: { Links: "x" } })).toThrow(ServiceFormatError);
  });

  it("sets one bad row aside and keeps the rest", () => {
    const { rows, rejected } = translateWeeks("GetQueryStats", {
      d: [
        {
          Date: "/Date(1761264000000)/",
          Query: "a",
          Clicks: 1,
          Impressions: 2,
          AvgImpressionPosition: 3,
        },
        { Date: "yesterday", Query: "b", Clicks: 1, Impressions: 2 },
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rejected).toEqual([
      expect.objectContaining({
        sourceId: "GetQueryStats:b",
        reason: expect.stringContaining("Date"),
      }),
    ]);
  });

  it("stops when many rows cannot be read", () => {
    const bad = Array.from({ length: 11 }, (_, i) => ({ Date: "x", Clicks: i }));
    expect(() => translateDays("GetRankAndTrafficStats", { d: bad })).toThrow(/11 of 11 rows/);
  });

  it("gives the same JSON whatever the key order", () => {
    expect(stableJson({ b: 1, a: [{ d: 2, c: 1 }] })).toBe(
      stableJson({ a: [{ c: 1, d: 2 }], b: 1 }),
    );
  });
});
