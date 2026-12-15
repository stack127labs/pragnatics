import { describe, expect, it } from "vitest";
import type { OverTimeAnswer, OverviewAnswer, StatsNumbers } from "./analytics.ts";
import { statsParams } from "./analytics.ts";
import { parseAnalyticsSearch } from "./analytics-search.ts";
import {
  bingParts,
  currenciesNote,
  enginesOf,
  googleParts,
  groupSearch,
  type HealthAnswer,
  noViewsText,
  pageFiltersOf,
  queryRows,
  type ReachAnswer,
  rangeParams,
  reachEmpty,
  reachNote,
  reachParts,
  revenueLine,
  rpmOf,
  shareLine,
  shareMetric,
  shareOf,
  shareText,
  siteParts,
  siteSearch,
  withGroup,
} from "./group-dashboard.ts";

const nums = (pageviews: number | null): StatsNumbers => ({
  visitors: 1,
  visits: 1,
  pageviews,
});

const overview = (now: number | null, was?: number | null): OverviewAnswer =>
  ({
    meta: {} as OverviewAnswer["meta"],
    current: nums(now),
    ...(was === undefined ? {} : { previous: nums(was) }),
  }) as OverviewAnswer;

const overTime = (points: [string, number | null, number | null][]): OverTimeAnswer =>
  ({
    meta: {} as OverTimeAnswer["meta"],
    step: "day",
    points: points.map(([time, now, was]) => ({
      time,
      current: nums(now),
      previousTime: `prev-${time}`,
      previous: nums(was),
    })),
  }) as OverTimeAnswer;

describe("the group filter", () => {
  const s = parseAnalyticsSearch({ range: "7d", country: ["US"], group: ["other"] });

  it("leaves a group filter in the address out of the chips", () => {
    expect(pageFiltersOf(s)).toEqual([{ field: "country", values: ["US"] }]);
  });

  it("asks for this group, with the person's filters", () => {
    const p = statsParams(groupSearch(s, "g1"), "c1");
    expect(p?.getAll("filter").sort()).toEqual(["country=US", "group=g1"]);
  });

  it("asks for the site without any group", () => {
    const p = statsParams(siteSearch(s), "c1");
    expect(p?.getAll("filter")).toEqual(["country=US"]);
  });

  it("adds the group to another service's query, and keeps null", () => {
    const p = withGroup(new URLSearchParams({ range: "last_7_days" }), "g1");
    expect(p?.toString()).toBe("range=last_7_days&filter=group%3Dg1");
    expect(withGroup(null, "g1")).toBeNull();
  });

  it("keeps only the range and connector for the group's own routes", () => {
    const p = statsParams(groupSearch(s, "g1"), "c1", { step: "day" });
    expect(rangeParams(p)?.toString()).toBe("connector=c1&range=last_7_days");
    expect(rangeParams(statsParams(s, ""))?.toString()).toBe("range=last_7_days");
    expect(rangeParams(null)).toBeNull();
  });
});

describe("share of site", () => {
  it("writes shares plainly", () => {
    expect(shareText(9.74)).toBe("9.7%");
    expect(shareText(0)).toBe("0%");
    expect(shareText(0.01)).toBe("<0.1%");
    expect(shareText(null)).toBeNull();
  });

  it("needs both numbers and a site above 0", () => {
    expect(shareOf(10, 100)).toBe(10);
    expect(shareOf(10, 0)).toBeNull();
    expect(shareOf(null, 100)).toBeNull();
  });

  it("is a tile with the change in points and a series point by point", () => {
    const m = shareMetric(
      overview(50, 40),
      overview(500, 500),
      overTime([
        ["d1", 10, 5],
        ["d2", 0, 10],
      ]),
      overTime([
        ["d1", 100, 100],
        ["d2", 0, 100],
      ]),
      "previous",
    );
    expect(m.value).toBe("10.0%");
    expect(m.earlier).toBe("8.0%");
    expect(m.change).toBeCloseTo(2);
    expect(m.changeLabel).toBe("2.0 pt");
    expect(m.current).toEqual([
      { time: "d1", value: 10 },
      { time: "d2", value: null },
    ]);
    expect(m.earlierSeries.map((p) => p.value)).toEqual([5, 10]);
  });

  it("the Traffic section's line: share, change in points, its trend; never 'vs —'", () => {
    const m = shareMetric(
      overview(50, 40),
      overview(500, 500),
      overTime([
        ["d1", 10, 5],
        ["d2", 20, 10],
      ]),
      overTime([
        ["d1", 100, 100],
        ["d2", 100, 100],
      ]),
      "previous",
    );
    const line = shareLine(m);
    expect(line).toMatchObject({
      value: "10.0%",
      earlier: "8.0%",
      spark: [{ value: 10 }, { value: 20 }],
    });
    expect(line.chip).toMatchObject({ tone: "good", arrow: "up", text: "2.0 pt" });
    const noEarlier = shareLine(
      shareMetric(overview(50), overview(500), undefined, undefined, "previous"),
    );
    expect(noEarlier).toMatchObject({ value: "10.0%", chip: null, earlier: null });
  });

  it("a step still going on (either answer's incomplete) is fresh, In progress", () => {
    const group = overTime([
      ["d1", 10, 5],
      ["d2", 20, 10],
      ["d3", 0, 10],
    ]);
    const site = overTime([
      ["d1", 100, 100],
      ["d2", 100, 100],
      ["d3", 0, 100],
    ]);
    (group.points[1] as { incomplete?: true }).incomplete = true;
    (site.points[2] as { incomplete?: true }).incomplete = true;
    const m = shareMetric(overview(50, 40), overview(500, 500), group, site, "previous");
    expect(m.freshLabel).toBe("In progress");
    // d3's share is unknown (0 of 0): never fresh without a value.
    expect(m.current).toEqual([
      { time: "d1", value: 10 },
      { time: "d2", value: 20, fresh: true },
      { time: "d3", value: null },
    ]);
    expect(m.earlierSeries.some((p) => p.fresh)).toBe(false);
    expect(shareLine(m).spark).toEqual([
      { value: 10 },
      { value: 20, fresh: true },
      { value: null },
    ]);
  });

  it("shows — until the site's numbers come, and no earlier without compare", () => {
    const m = shareMetric(overview(50), undefined, undefined, undefined, "none");
    expect(m.value).toBeNull();
    expect(m.earlier).toBeNull();
    expect(m.change).toBeNull();
    expect(m.earlierSeries).toEqual([]);
  });
});

describe("pages with no views", () => {
  it("says how many of the group's pages had none", () => {
    expect(noViewsText(36, 398)).toBe("36 of 398 pages had no views in this period");
    expect(noViewsText(1, 1)).toBe("1 of 1 page had no views in this period");
    expect(noViewsText(0, 12)).toBe("Every page in this group had views in this period.");
    expect(noViewsText(undefined, 12)).toBeNull();
    expect(noViewsText(3, 0)).toBeNull();
  });
});

describe("how visits reach the group", () => {
  const reach = (startedInGroup: number | null, cameFromOther: number | null): ReachAnswer => ({
    group: { id: "g", name: "Blog" },
    visits:
      startedInGroup !== null && cameFromOther !== null ? startedInGroup + cameFromOther : null,
    startedInGroup,
    cameFromOther,
    exact: cameFromOther !== null,
    meta: { notes: [] },
  });

  it("splits visits into two parts with their shares", () => {
    const parts = reachParts(reach(81, 19), "Blog");
    expect(parts.map((p) => [p.label, p.count, p.share])).toEqual([
      ["Started on a Blog page", 81, 0.81],
      ["Came from other pages", 19, 0.19],
    ]);
  });

  it("has no bar when a part isn't known, and says what is", () => {
    expect(reachParts(reach(40, null), "Blog")).toEqual([]);
    expect(reachEmpty(reach(40, null)).text).toBe("40 visits started on a page of this group.");
    // The reason is the ⓘ's, not a second sentence on the card.
    expect(reachEmpty({ ...reach(40, null), startedAtLeast: true })).toEqual({
      text: "At least 40 visits started on a page of this group.",
      why: "Visits that started on other pages can't be counted for these dates.",
    });
    expect(reachEmpty({ ...reach(null, null), notReady: true }).text).toMatch(
      /still being prepared/,
    );
    expect(reachNote({ ...reach(40, 10), exact: false }, 2)).toMatch(/only the hours with data/);
    expect(reachNote({ ...reach(40, 10), exact: true }, 2)).toBeNull();
    expect(reachEmpty(reach(null, null))).toEqual({
      text: "Where these visits started can't be counted for these dates.",
      why: null,
    });
    expect(reachEmpty(reach(0, 0)).text).toBe("No visits to this group in this range.");
    expect(reachParts(reach(0, 0), "Blog")).toEqual([]);
  });
});

describe("search engines", () => {
  const health = (h: Partial<HealthAnswer>): HealthAnswer => ({
    group: { id: "g", name: "Blog" },
    pages: { total: 100, bySource: {} },
    views: null,
    google: null,
    bing: null,
    meta: { notes: [] },
    ...h,
  });

  it("offers only connected engines, Google first", () => {
    expect(enginesOf(["bing", "umami", "gsc"])).toEqual(["google", "bing"]);
    expect(enginesOf(["umami"])).toEqual([]);
  });

  it("gives Google's three parts", () => {
    const parts = googleParts(
      health({ google: { indexed: 60, notIndexed: 10, notInspected: 30, asOf: null } }),
    );
    expect(parts.map((p) => [p.id, p.count, p.share])).toEqual([
      ["indexed", 60, 0.6],
      ["not_indexed", 10, 0.1],
      ["not_inspected", 30, 0.3],
    ]);
    expect(googleParts(health({}))).toEqual([]);
  });

  it("splits Google's not indexed pages by its own answer, each only when some page has it", () => {
    const parts = googleParts(
      health({
        google: {
          indexed: 60,
          notIndexed: 25,
          notInspected: 15,
          byStatus: { indexed: 60, redirect: 10, not_indexed: 8, unknown: 5, other: 2 },
          asOf: null,
        },
      }),
    );
    expect(parts.map((p) => [p.id, p.label, p.count])).toEqual([
      ["indexed", "Indexed", 60],
      ["redirect", "Redirects", 10],
      ["not_indexed", "Not indexed", 8],
      ["unknown", "Unknown to Google", 5],
      ["other", "Other", 2],
      ["not_inspected", "Not inspected", 15],
    ]);
    expect(parts.reduce((n, p) => n + p.count, 0)).toBe(100);
    // Only indexed pages: no empty problem rows.
    const clean = googleParts(
      health({
        google: {
          indexed: 5,
          notIndexed: 0,
          notInspected: 5,
          byStatus: { indexed: 5, redirect: 0, not_indexed: 0, unknown: 0, other: 0 },
          asOf: null,
        },
      }),
    );
    expect(clean.map((p) => p.id)).toEqual(["indexed", "not_inspected"]);
    // Counts that don't split: the whole stays one Not indexed part.
    const unsplit = googleParts(
      health({
        google: { indexed: 5, notIndexed: 3, notInspected: 2, byStatus: {}, asOf: null },
      }),
    );
    expect(unsplit.map((p) => [p.id, p.count])).toEqual([
      ["indexed", 5],
      ["not_indexed", 3],
      ["not_inspected", 2],
    ]);
  });

  it("splits Bing's overlapping lists into parts that add up, never saying indexed", () => {
    // 40 in results, 25 crawled, 50 in neither: 50 in either, so 10 crawled only.
    const parts = bingParts(health({ bing: { inResults: 40, crawled: 25, neither: 50 } }));
    expect(parts.map((p) => [p.id, p.count])).toEqual([
      ["in_results", 40],
      ["crawled", 10],
      ["neither", 50],
    ]);
    expect(parts.reduce((n, p) => n + p.count, 0)).toBe(100);
    expect(parts.some((p) => /index/i.test(`${p.label} ${p.sub}`))).toBe(false);
    expect(bingParts(health({}))).toEqual([]);
  });

  it("reads Search Console queries and Bing terms as one shape", () => {
    expect(
      queryRows({
        queries: [{ query: "setup", clicks: 3, impressions: 9, ctr: 0.3, position: 2 }],
      }),
    ).toEqual([{ name: "setup", clicks: 3, impressions: 9, ctr: 0.3, position: 2 }]);
    expect(
      queryRows({ terms: [{ term: "tips", clicks: 1, impressions: 5, atLeast: true }, {}] }),
    ).toEqual([
      { name: "tips", clicks: 1, impressions: 5, ctr: null, position: null, atLeast: true },
    ]);
    expect(queryRows(undefined)).toEqual([]);
  });
});

describe("revenue", () => {
  const n = {
    revenue: "1284.00",
    impressions: null,
    clicks: null,
    networkPageviews: null,
    rpm: 30,
    pageviews: null,
    pragnaticsRpm: 48.5,
  };

  it("prefers revenue per 1,000 of the site's own views", () => {
    expect(rpmOf(n)).toBe(48.5);
    expect(rpmOf({ ...n, pragnaticsRpm: null })).toBe(30);
    expect(rpmOf(null)).toBeNull();
  });

  it("writes the total and the RPM in the answer's currency", () => {
    expect(revenueLine(n, "USD")).toEqual({ total: "$1,284.00", rpm: "$48.50" });
    expect(revenueLine(null, "USD")).toEqual({ total: null, rpm: null });
  });

  it("never adds two currencies", () => {
    expect(currenciesNote(["USD", "EUR", null])).toBe(
      "The ad networks use different currencies (USD, EUR), so their revenue can't be added up.",
    );
    expect(currenciesNote(["USD", "USD"])).toBeNull();
  });
});

describe("the site check's bar", () => {
  const health = (site: HealthAnswer["site"]) =>
    ({ pages: { total: 0, bySource: {} }, site }) as unknown as HealthAnswer;

  it("opens fine and not read always; problems only when there are some", () => {
    const parts = siteParts(
      health({ ok: 20, redirects: 0, notFound: 0, errors: 0, blocked: 0, notRead: 80 }),
    );
    expect(parts.map((p) => [p.label, p.count, p.share])).toEqual([
      ["Opens fine", 20, 0.2],
      ["Not read yet", 80, 0.8],
    ]);
    const bad = siteParts(
      health({ ok: 1, redirects: 2, notFound: 3, errors: 4, blocked: 5, notRead: 0 }),
    );
    expect(bad.map((p) => p.id)).toEqual([
      "ok",
      "redirects",
      "not_found",
      "errors",
      "blocked",
      "not_read",
    ]);
    // Errors include failed reads (timeouts, no answer), and say so.
    expect(bad.find((p) => p.id === "errors")?.sub).toBe("5xx, other 4xx, or failed read");
  });

  it("nothing before any read, or for an empty group", () => {
    expect(siteParts(health(null))).toEqual([]);
    expect(siteParts(undefined)).toEqual([]);
    expect(
      siteParts(health({ ok: 0, redirects: 0, notFound: 0, errors: 0, blocked: 0, notRead: 0 })),
    ).toEqual([]);
  });
});
