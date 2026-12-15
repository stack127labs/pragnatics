import { describe, expect, it } from "vitest";
import { type AdsTotalsAnswer, AT_LEAST_PAGES } from "./ads-page.ts";
import type { BingMeta } from "./bing-page.ts";
import type { HealthAnswer } from "./group-dashboard.ts";
import { type CurrencyRevenue, REVENUE_ID, RPM_APART_NOTE, RPM_ID } from "./page-report.ts";
import type { QuickGlanceMetric } from "./quick-glance.ts";
import {
  analyticsSource,
  BING_CARD_NOTE,
  bingCardText,
  groupChips,
  groupRevenueBlock,
  groupRevenueTiles,
  NETWORK_RPM,
  pageRevenueBlocks,
  reportTileCount,
  reportTileRows,
  revenueSource,
  searchSource,
  VIEWS_DAYS,
} from "./report-cards.ts";

const _tile = (id: string, value: string | null, extra: Partial<QuickGlanceMetric> = {}) =>
  ({
    id,
    label: id,
    value,
    earlier: null,
    change: null,
    better: "up",
    current: [],
    earlierSeries: [],
    ...extra,
  }) as QuickGlanceMetric;

describe("source labels", () => {
  it("names the analytics connector", () => {
    expect(analyticsSource("umami")).toBe("Umami");
    expect(analyticsSource("ga4")).toBe("GA4");
    expect(analyticsSource("pragnatics")).toBe("Pragnatics tag");
    expect(analyticsSource(undefined)).toBeNull();
  });

  it("names the search engines", () => {
    expect(searchSource(true, true)).toBe("Google + Bing");
    expect(searchSource(true, false)).toBe("Google");
    expect(searchSource(false, true)).toBe("Bing");
    expect(searchSource(false, false)).toBeNull();
  });

  it("names one ad network, or counts several", () => {
    expect(revenueSource(["mediavine"])).toBe("Mediavine");
    expect(revenueSource(["mediavine", "adsense"])).toBe("2 networks");
    // Two connectors of one network are still two networks' worth of numbers.
    expect(revenueSource(["adsense", "adsense"])).toBe("2 networks");
    expect(revenueSource([])).toBeNull();
  });
});

describe("Quick glance rows", () => {
  it("six in one row; with Revenue and RPM, two rows of four", () => {
    expect(reportTileRows(8)).toEqual([4, 4]);
    expect(reportTileRows(6)).toBeUndefined();
    expect(reportTileCount(true)).toBe(8);
    expect(reportTileCount(false)).toBe(6);
  });
});

describe("a group's chips", () => {
  const health = (g: Partial<NonNullable<HealthAnswer["google"]>> | null) =>
    ({
      google: g ? { indexed: 0, notIndexed: 0, notInspected: 0, asOf: null, ...g } : null,
    }) as HealthAnswer;

  it("its pages, then Google's answers", () => {
    expect(groupChips(431, health({ indexed: 300, notIndexed: 20, notInspected: 111 }))).toEqual([
      { id: "pages", label: "431 pages", tone: "neutral" },
      {
        id: "google-indexed",
        label: "300 indexed in Google",
        tone: "neutral",
        section: "indexing",
      },
      { id: "google-not-indexed", label: "20 not indexed", tone: "warn", section: "indexing" },
    ]);
  });

  it("all indexed is good; one page is a page", () => {
    expect(groupChips(1, health({ indexed: 1 }))).toEqual([
      { id: "pages", label: "1 page", tone: "neutral" },
      { id: "google-indexed", label: "1 indexed in Google", tone: "good", section: "indexing" },
    ]);
  });

  it("most pages never inspected: how many Google was asked about, not '0 indexed'", () => {
    expect(groupChips(2023, health({ indexed: 0, notIndexed: 1, notInspected: 2022 }))).toEqual([
      { id: "pages", label: "2,023 pages", tone: "neutral" },
      {
        id: "google-indexed",
        label: "1 of 2,023 checked in Google",
        tone: "neutral",
        section: "indexing",
      },
      { id: "google-not-indexed", label: "1 not indexed", tone: "warn", section: "indexing" },
    ]);
  });

  it("nothing it doesn't know", () => {
    expect(groupChips(null, undefined)).toEqual([]);
    expect(groupChips(5, health(null))).toHaveLength(1);
    // No page inspected yet: no "0 indexed".
    expect(groupChips(5, health({ notInspected: 5 }))).toHaveLength(1);
  });
});

describe("revenue blocks", () => {
  const answer = (over: Partial<AdsTotalsAnswer> = {}) =>
    ({
      meta: {},
      currency: "USD",
      totals: {
        revenue: "12.50",
        rpm: 3,
        pragnaticsRpm: 2.5,
        pageviews: 5000,
        impressions: null,
        clicks: null,
        networkPageviews: null,
      },
      days: [
        {
          date: "2026-11-01",
          revenue: "5.00",
          rpm: 3,
          pragnaticsRpm: 2,
          pageviews: 2500,
          fresh: false,
        },
        {
          date: "2026-11-02",
          revenue: "7.50",
          rpm: 3,
          pragnaticsRpm: 3,
          pageviews: 2500,
          fresh: true,
        },
      ],
      connectors: [
        { id: "a", currency: "USD", totals: { revenue: "2.50" }, days: [] },
        { id: "b", currency: "USD", totals: { revenue: "10.00" }, days: [] },
      ],
      ...over,
    }) as unknown as AdsTotalsAnswer;
  const names = new Map([
    ["a", "AdSense"],
    ["b", "Mediavine"],
  ]);

  it("a group's block: tiles, then each network biggest first", () => {
    const block = groupRevenueBlock(answer(), names);
    expect(block?.tiles.map((t) => [t.label, t.value])).toEqual([
      ["Revenue", "$12.50"],
      ["RPM", "$2.50"],
      ["Page views", "5,000"],
    ]);
    // The revenue's days, which can end before Quick glance's Pageviews: in its tooltip.
    expect(block?.tiles[2]?.tip).toBe(VIEWS_DAYS);
    expect(block?.networks.map((n) => [n.name, n.revenue])).toEqual([
      ["Mediavine", 10],
      ["AdSense", 2.5],
    ]);
    expect(block?.total).toBe(12.5);
    expect(block?.atLeast).toBe(false);
    expect(block?.tiles[0]?.tip).toBeUndefined();
  });

  it("at least: marked, and said why", () => {
    const a = answer();
    const block = groupRevenueBlock(
      { ...a, totals: { ...a.totals, atLeast: true } } as AdsTotalsAnswer,
      names,
    );
    expect(block?.tiles[0]?.value).toBe("≥$12.50");
    expect(block?.atLeast).toBe(true);
    expect(block?.tiles[0]?.tip).toBe(AT_LEAST_PAGES);
  });

  it("the networks' RPM is never 'at least': it covers the pages they reported", () => {
    const a = answer();
    const t = { ...a.totals, atLeast: true, pragnaticsRpm: null };
    const block = groupRevenueBlock({ ...a, totals: t } as AdsTotalsAnswer, names);
    expect(block?.tiles[1]).toMatchObject({ value: "$3.00", tip: NETWORK_RPM });
    const [, rpm] = groupRevenueTiles({ ...a, totals: t } as AdsTotalsAnswer);
    expect(rpm?.value).toBe("$3.00");
    // Pragnatics' own RPM over incomplete revenue stays a lower bound.
    const own = groupRevenueBlock(
      { ...a, totals: { ...a.totals, atLeast: true } } as AdsTotalsAnswer,
      names,
    );
    expect(own?.tiles[1]?.value).toBe("≥$2.50");
  });

  it("a network that left pages out is marked in the legend too", () => {
    const a = answer({
      connectors: [
        { id: "a", currency: "USD", totals: { revenue: "2.50" }, days: [] },
        { id: "b", currency: "USD", totals: { revenue: "10.00", atLeast: true }, days: [] },
      ] as unknown as AdsTotalsAnswer["connectors"],
    });
    const block = groupRevenueBlock(a, names);
    expect(block?.networks.map((n) => [n.name, !!n.atLeast])).toEqual([
      ["Mediavine", true],
      ["AdSense", false],
    ]);
  });

  it("no block in mixed currencies or without revenue: never added up", () => {
    expect(groupRevenueBlock(answer({ currency: null, totals: null }), names)).toBeNull();
    expect(groupRevenueBlock(undefined, names)).toBeNull();
  });

  it("a group's Revenue and RPM tiles chart by day", () => {
    const [revenue, rpm] = groupRevenueTiles(answer());
    expect(revenue).toMatchObject({ id: REVENUE_ID, value: "$12.50", step: "day" });
    expect(revenue?.current).toEqual([
      { time: "2026-11-01", value: 5 },
      { time: "2026-11-02", value: 7.5, fresh: true },
    ]);
    expect(rpm).toMatchObject({ id: RPM_ID, value: "$2.50" });
    expect(rpm?.current.map((p) => p.value)).toEqual([2, 3]);
  });

  it("several currencies: no number, and why", () => {
    const tiles = groupRevenueTiles(
      answer({
        currency: null,
        totals: null,
        connectors: [
          { id: "a", currency: "USD", totals: null, days: [] },
          { id: "b", currency: "EUR", totals: null, days: [] },
        ],
      }),
    );
    expect(tiles.map((t) => t.value)).toEqual([null, null]);
    expect(tiles[0]?.note).toMatch(/different currencies/);
    expect(tiles[0]?.current).toEqual([]);
  });

  it("the Page report's blocks, one per currency", () => {
    const groups: CurrencyRevenue[] = [
      {
        currency: "USD",
        revenue: 10,
        siteRevenue: 100,
        rpm: null,
        rpmApart: true,
        views: null,
        share: 10,
        networks: [
          { id: "a", name: "AdSense", revenue: 6, rpm: 2 },
          { id: "b", name: "Mediavine", revenue: 4, rpm: 3 },
        ],
      },
    ];
    const [block] = pageRevenueBlocks(groups);
    expect(block?.tiles.map((t) => [t.label, t.value])).toEqual([
      ["Revenue", "$10.00"],
      ["RPM", "—"],
      ["Page views", "—"],
      ["Share of site", "10.0%"],
    ]);
    // Networks on different days: each one's own RPM, and the note why.
    expect(block?.networks.map((n) => n.rpm)).toEqual(["$2.00", "$3.00"]);
    expect(block?.tiles[1]?.tip).toBe(RPM_APART_NOTE);
  });
});

describe("the Bing card", () => {
  const meta = (over: Partial<BingMeta> = {}) =>
    ({
      range: { start: "2026-11-01", end: "2026-12-01", noData: false },
      weeks: { from: "2026-11-06", to: "2026-11-26", count: 3 },
      newestDay: "2026-11-30",
      firstDay: "2026-01-01",
      ...over,
    }) as BingMeta;

  it("dates its numbers by Bing's whole weeks, not the range, and says why", () => {
    expect(bingCardText(meta())).toEqual({ days: "6 – 26 Nov", empty: null });
    expect(BING_CARD_NOTE).toMatch(/whole weeks/);
  });

  it("no whole week in the range: says so instead of numbers", () => {
    const t = bingCardText(meta({ weeks: { from: null, to: null, count: 0 } }));
    expect(t.days).toBeNull();
    expect(t.empty).toMatch(/whole Friday to Thursday weeks/);
  });
});
