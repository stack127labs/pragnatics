import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  AdsConnectorMeta,
  AdsDayPoint,
  AdsMeta,
  AdsNumbers,
  AdsTotalsAnswer,
} from "../../../lib/ads-page.ts";
import type { CardValue, GlanceAnswer, MoneyValue } from "../../../lib/cards.ts";
import { TooltipProvider } from "../../../ui/supabase/src/components/shadcn/ui/tooltip.tsx";
import { NetworkCard } from "./NetworkCard.tsx";
import {
  byNetworkSeries,
  networkParts,
  revenueDays,
  revenueTiles,
  siteViewsCover,
  TILE_IDS,
  trailingFresh,
  viewsBasis,
} from "./revenue-data.ts";

const network = (id: string, name: string, type: string, currency: string | null) =>
  ({
    id,
    name,
    type,
    network: name,
    site: "example.com",
    currency,
    timeZone: "America/New_York",
    firstDay: "2026-01-01",
    newestDay: "2026-12-03",
    firstCopyDone: true,
    lastSyncAt: null,
    lastError: null,
  }) satisfies AdsConnectorMeta;

const meta = (connectors: AdsConnectorMeta[], currency: string | null): AdsMeta => ({
  connectorType: "ads",
  connectors,
  currency,
  from: "2026-12-01",
  to: "2026-12-03",
  preset: "last_7_days",
  range: { start: "2026-12-01", end: "2026-12-04", noData: false, days: 3 },
  previous: { start: "2026-11-28", end: "2026-12-01", noData: false, days: 3 },
  firstDay: "2026-01-01",
  newestDay: "2026-12-03",
  freshDays: [],
  cappedDays: [],
  pageviewsTimeZone: "America/New_York",
  primary: { id: "tag", name: "Example tag" },
  copy: { firstCopyDone: true, copying: [] },
  notes: [],
  pageNotes: [],
});

const nums = (n: Partial<AdsNumbers>): AdsNumbers => ({
  revenue: null,
  impressions: null,
  clicks: null,
  networkPageviews: null,
  rpm: null,
  pageviews: null,
  pragnaticsRpm: null,
  ...n,
});

const day = (date: string, n: Partial<AdsNumbers>, fresh = false): AdsDayPoint => ({
  date,
  fresh,
  ...nums(n),
});

/** Three days of one network; `siteViews` the site's own pageviews per day. */
function oneNetwork(siteViews: number[], previousSiteViews = siteViews): AdsTotalsAnswer {
  const revenue = ["10", "20", "30"];
  const days = revenue.map((r, i) =>
    day(`2026-12-0${i + 1}`, {
      revenue: r,
      networkPageviews: 1000,
      impressions: 5000,
      pageviews: siteViews[i] ?? 0,
    }),
  );
  const previousDays = revenue.map((r, i) =>
    day(`2026-11-${28 + i}`, {
      revenue: r,
      networkPageviews: 1000,
      impressions: 4000,
      pageviews: previousSiteViews[i] ?? 0,
    }),
  );
  const site = siteViews.reduce((a, b) => a + b, 0);
  const was = previousSiteViews.reduce((a, b) => a + b, 0);
  const totals = nums({
    revenue: "60",
    impressions: 15000,
    networkPageviews: 3000,
    rpm: 20,
    pageviews: site,
    pragnaticsRpm: site ? (60 / site) * 1000 : null,
  });
  const previous = nums({
    revenue: "60",
    impressions: 12000,
    networkPageviews: 3000,
    rpm: 20,
    pageviews: was,
    pragnaticsRpm: was ? (60 / was) * 1000 : null,
  });
  return {
    meta: meta([network("n1", "Example Mediavine", "mediavine", "USD")], "USD"),
    currency: "USD",
    previousCurrency: "USD",
    totals,
    previous,
    days,
    previousDays,
    connectors: [
      {
        id: "n1",
        name: "Example Mediavine",
        type: "mediavine",
        currency: "USD",
        totals,
        previous,
        days,
        previousDays,
      },
    ],
  };
}

const value = <V>(v: Partial<CardValue<V>>): CardValue<V> => ({
  value: null,
  previous: null,
  change: null,
  sources: [],
  label: null,
  days: null,
  ...v,
});

const money = (v: Partial<MoneyValue>): MoneyValue => ({
  ...value<string>(v),
  currency: "USD",
  ...v,
});

const glance = (revenue: MoneyValue, rpm: MoneyValue): GlanceAnswer => ({
  scope: { site: true },
  primary: { connectorId: "tag", type: "pragnatics", name: "Example tag" },
  metrics: {
    visitors: value({}),
    pageviews: value({}),
    bounceRate: value({}),
    avgVisitDuration: value({}),
    searchClicks: { ...value<number>({}), parts: [] },
    position: value({}),
    revenue,
    rpm,
  },
  notes: [],
});

const base = {
  compare: "previous" as const,
  networkSource: "Mediavine",
  siteSource: "Pragnatics tag",
};

describe("revenueTiles", () => {
  it("always gives the four tiles, in order, with their sources", () => {
    const t = oneNetwork([1000, 1000, 1000]);
    const g = glance(
      money({ value: "60", previous: "50", change: 20, label: "Mediavine" }),
      money({ value: "20.00", previous: "20.00", change: 0, label: "Mediavine" }),
    );
    const tiles = revenueTiles({ ...base, glance: g, totals: t, hasAds: true });
    expect(tiles.map((m) => m.id)).toEqual([...TILE_IDS]);
    expect(tiles.map((m) => m.source)).toEqual([
      "Mediavine",
      "Mediavine",
      "Mediavine",
      "Pragnatics tag",
    ]);
    expect(tiles[0]?.value).toBe("$60.00");
    expect(tiles[0]?.earlier).toBe("$50.00");
    // The site's own views cover every day: Pragnatics RPM and the site's views.
    expect(tiles[1]?.value).toBe("$20.00");
    expect(tiles[3]?.value).toBe("3,000");
    expect(tiles[3]?.change).toBe(0);
  });

  it("uses the networks' own pageviews when the site's start inside the range", () => {
    // The analytics connector started on the last day: a month of revenue
    // over a day of views would be a wildly high RPM.
    const t = oneNetwork([0, 0, 500], [0, 0, 0]);
    expect(viewsBasis(t)).toBe("network");
    const g = glance(
      money({ value: "60", label: "Mediavine" }),
      money({ value: "120.00", label: "Mediavine" }),
    );
    const tiles = revenueTiles({ ...base, glance: g, totals: t, hasAds: true });
    const rpm = tiles.find((m) => m.id === "rpm");
    const views = tiles.find((m) => m.id === "pageviews");
    expect(rpm?.value).toBe("$20.00");
    expect(rpm?.source).toBe("Mediavine");
    expect(views?.value).toBe("3,000");
    expect(views?.source).toBe("Mediavine");
    // No line under the label; the compared number only with a change.
    expect(tiles.every((m) => m.sub === undefined)).toBe(true);
    expect(tiles.every((m) => m.change !== null || m.earlier === null)).toBe(true);
  });

  it("labels the network fallback for partially copied hours", () => {
    const t = oneNetwork([1000, 1000, 900], [1000, 1000, 1000]);
    t.meta.pragnaticsRpm = { available: false, reason: "incomplete_hours" };
    const rpm = revenueTiles({ ...base, totals: t, glance: undefined, hasAds: true })[1];
    expect(rpm?.label).toBe("Network RPM");
    expect(rpm?.value).toBe("$20.00");
    expect(rpm?.note).toContain("hours");
  });

  it("drops RPM's change when the earlier period's site views don't cover it", () => {
    const t = oneNetwork([1000, 1000, 1000], [0, 0, 900]);
    const g = glance(
      money({ value: "60", label: "Mediavine" }),
      money({ value: "20.00", previous: "66.67", change: -70, label: "Mediavine" }),
    );
    const rpm = revenueTiles({ ...base, glance: g, totals: t, hasAds: true })[1];
    expect(rpm?.value).toBe("$20.00");
    expect(rpm?.change).toBeNull();
    expect(rpm?.earlier).toBeNull();
  });

  it("never shows 0 without ads: every tile is '—' with what to connect", () => {
    const tiles = revenueTiles({ ...base, glance: undefined, totals: undefined, hasAds: false });
    expect(tiles.map((m) => m.value)).toEqual([null, null, null, null]);
    expect(tiles.every((m) => m.note?.startsWith("Connect an ad network"))).toBe(true);
  });

  it("keeps the API's currency reason when revenue can't be added", () => {
    const why = "Revenue comes in more than one currency, so it isn't added up.";
    const t = { ...oneNetwork([1000, 1000, 1000]), currency: null };
    const g = glance(money({ value: null, reason: why }), money({ value: null, reason: why }));
    const tiles = revenueTiles({ ...base, glance: g, totals: t, hasAds: true });
    expect(tiles[0]?.value).toBeNull();
    expect(tiles[0]?.note).toBe(why);
    expect(tiles[1]?.note).toBe(why);
    // Money is never charted without one currency.
    expect(tiles[0]?.current).toEqual([]);
  });

  it("keeps impressions and site pageviews when two networks use different currencies (totals is null)", () => {
    const why = "Revenue comes in more than one currency, so it isn't added up.";
    const usdDays = [
      day("2026-12-01", {
        revenue: "10",
        impressions: 40,
        networkPageviews: 1000,
        pageviews: 1000,
      }),
      day("2026-12-02", {
        revenue: "20",
        impressions: 60,
        networkPageviews: 1000,
        pageviews: 1200,
      }),
    ];
    const eurDays = [
      day("2026-12-01", { revenue: "5", impressions: 30, networkPageviews: 900, pageviews: 1000 }),
      day("2026-12-02", { revenue: "10", impressions: 70, networkPageviews: 950, pageviews: 1200 }),
    ];
    const usdPrevDays = [
      day("2026-11-29", { revenue: "8", impressions: 30, networkPageviews: 800, pageviews: 900 }),
      day("2026-11-30", { revenue: "12", impressions: 50, networkPageviews: 800, pageviews: 1100 }),
    ];
    const eurPrevDays = [
      day("2026-11-29", { revenue: "4", impressions: 30, networkPageviews: 750, pageviews: 900 }),
      day("2026-11-30", { revenue: "6", impressions: 50, networkPageviews: 750, pageviews: 1100 }),
    ];
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Mediavine", "mediavine", "USD"),
            network("n2", "Example AdSense", "adsense", "EUR"),
          ],
          null,
        ),
        range: { start: "2026-12-01", end: "2026-12-03", noData: false, days: 2 },
        previous: { start: "2026-11-29", end: "2026-12-01", noData: false, days: 2 },
        pragnaticsRpm: { available: true, reason: null },
      },
      currency: null,
      previousCurrency: null,
      totals: null,
      previous: null,
      days: [],
      previousDays: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: "USD",
          totals: nums({
            revenue: "30",
            impressions: 100,
            networkPageviews: 2000,
            pageviews: 2200,
          }),
          previous: nums({
            revenue: "20",
            impressions: 80,
            networkPageviews: 1600,
            pageviews: 2000,
          }),
          days: usdDays,
          previousDays: usdPrevDays,
        },
        {
          id: "n2",
          name: "Example AdSense",
          type: "adsense",
          currency: "EUR",
          totals: nums({
            revenue: "15",
            impressions: 100,
            networkPageviews: 1850,
            pageviews: 2200,
          }),
          previous: nums({
            revenue: "10",
            impressions: 80,
            networkPageviews: 1500,
            pageviews: 2000,
          }),
          days: eurDays,
          previousDays: eurPrevDays,
        },
      ],
    };
    const g = glance(money({ value: null, reason: why }), money({ value: null, reason: why }));
    const tiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      glance: g,
      totals: t,
      hasAds: true,
    });
    // Money stays separate and uncomputed.
    expect(tiles[0]?.value).toBeNull();
    expect(tiles[0]?.note).toBe(why);
    expect(tiles[1]?.value).toBeNull();
    expect(tiles[1]?.note).toBe(why);
    // Compatible impressions combine (100 + 100 = 200), with daily chart and comparison (vs 160 -> +25%).
    expect(tiles[2]?.value).toBe("200");
    expect(tiles[2]?.earlier).toBe("160");
    expect(tiles[2]?.change).toBe(25);
    expect(tiles[2]?.current.map((p) => p.value)).toEqual([70, 130]);
    // Site pageviews come once from primary analytics (2,200, never 4,400 or 3,850).
    expect(tiles[3]?.value).toBe("2,200");
    expect(tiles[3]?.source).toBe("Pragnatics tag");
    expect(tiles[3]?.earlier).toBe("2,000");
    expect(tiles[3]?.change).toBe(10);
    expect(tiles[3]?.current.map((p) => p.value)).toEqual([1000, 1200]);
  });

  it("never double-counts shared network pageviews across different currencies when there is no primary analytics", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Mediavine", "mediavine", "USD"),
            network("n2", "Example AdSense", "adsense", "EUR"),
          ],
          null,
        ),
        primary: null,
        pragnaticsRpm: { available: false, reason: "no_primary" },
      },
      currency: null,
      totals: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: "USD",
          totals: nums({ revenue: "30", impressions: 100, networkPageviews: 3000 }),
          days: [day("2026-12-01", { revenue: "30", impressions: 100, networkPageviews: 3000 })],
        },
        {
          id: "n2",
          name: "Example AdSense",
          type: "adsense",
          currency: "EUR",
          totals: nums({ revenue: "15", impressions: 100, networkPageviews: 2800 }),
          days: [day("2026-12-01", { revenue: "15", impressions: 100, networkPageviews: 2800 })],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      siteSource: null,
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    expect(tiles[0]?.value).toBeNull();
    expect(tiles[1]?.value).toBeNull();
    expect(tiles[2]?.value).toBe("200");
    // Must never show 5,800 (double-counted). Shows "—" with each network's own count.
    expect(tiles[3]?.value).toBeNull();
    expect(tiles[3]?.note).toContain("Example Mediavine: 3,000");
    expect(tiles[3]?.note).toContain("Example AdSense: 2,800");
    expect(tiles[3]?.note).not.toContain("No number for this range");
  });

  it("uses the one network's pageviews in mixed currencies when only one network reports them", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Mediavine", "mediavine", "USD"),
            network("n2", "Example Ad Manager", "gam", "EUR"),
          ],
          null,
        ),
        primary: null,
        pragnaticsRpm: { available: false, reason: "no_primary" },
      },
      currency: null,
      totals: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: "USD",
          totals: nums({ revenue: "30", impressions: 100, networkPageviews: 3000 }),
          days: [day("2026-12-01", { revenue: "30", impressions: 100, networkPageviews: 3000 })],
        },
        {
          id: "n2",
          name: "Example Ad Manager",
          type: "gam",
          currency: "EUR",
          totals: nums({ revenue: "15", impressions: 100, networkPageviews: null }),
          days: [day("2026-12-01", { revenue: "15", impressions: 100, networkPageviews: null })],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      siteSource: null,
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    expect(tiles[2]?.value).toBe("200");
    expect(tiles[3]?.value).toBe("3,000");
    expect(tiles[3]?.source).toBe("Example Mediavine");
    expect(tiles[3]?.note).toContain("Example Mediavine");
  });

  it("suppresses impressions comparison when a second network only exists in the current period", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Mediavine", "mediavine", "USD"),
            network("n2", "Example AdSense", "adsense", "EUR"),
          ],
          null,
        ),
        primary: null,
        pragnaticsRpm: { available: false, reason: "no_primary" },
      },
      currency: null,
      totals: null,
      previous: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: "USD",
          totals: nums({ revenue: "30", impressions: 100 }),
          previous: nums({ revenue: "25", impressions: 80 }),
          days: [day("2026-12-01", { revenue: "30", impressions: 100 })],
          previousDays: [day("2026-11-30", { revenue: "25", impressions: 80 })],
        },
        {
          id: "n2",
          name: "Example AdSense",
          type: "adsense",
          currency: "EUR",
          totals: nums({ revenue: "15", impressions: 100 }),
          previous: null,
          days: [day("2026-12-01", { revenue: "15", impressions: 100 })],
          previousDays: [],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      siteSource: null,
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    expect(tiles[2]?.value).toBe("200");
    expect(tiles[2]?.change).toBeNull();
    expect(tiles[2]?.earlier).toBeNull();
    expect(tiles[3]?.value).toBeNull();
    expect(tiles[3]?.note).toBe(
      "Neither your website analytics nor the ad networks counted pageviews for these days.",
    );
  });

  it("keeps impressions and network pageviews when a single connector changed currency mid-range", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta([network("n1", "Example AdSense", "adsense", null)], null),
        primary: null,
        pragnaticsRpm: { available: false, reason: "no_primary" },
      },
      currency: null,
      totals: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example AdSense",
          type: "adsense",
          currency: null,
          mixedCurrency: true,
          totals: nums({ revenue: null, impressions: 250, networkPageviews: 1200 }),
          days: [
            day("2026-12-01", { revenue: "10", impressions: 100, networkPageviews: 500 }),
            day("2026-12-02", { revenue: "12", impressions: 150, networkPageviews: 700 }),
          ],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      networkSource: "AdSense",
      siteSource: null,
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    expect(tiles[0]?.value).toBeNull();
    expect(tiles[1]?.value).toBeNull();
    expect(tiles[2]?.value).toBe("250");
    expect(tiles[3]?.value).toBe("1,200");
    expect(tiles[3]?.source).toBe("AdSense");
  });

  it("notes which network lacks impressions when only one reports them in mixed currencies", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Mediavine", "mediavine", "USD"),
            network("n2", "Example Raptive", "raptive", "EUR"),
          ],
          null,
        ),
        primary: null,
        pragnaticsRpm: { available: false, reason: "no_primary" },
      },
      currency: null,
      totals: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: "USD",
          totals: nums({ revenue: "30", impressions: 100, networkPageviews: 3000 }),
          days: [day("2026-12-01", { revenue: "30", impressions: 100, networkPageviews: 3000 })],
        },
        {
          id: "n2",
          name: "Example Raptive",
          type: "raptive",
          currency: "EUR",
          totals: nums({ revenue: "15", impressions: null, networkPageviews: 2500 }),
          days: [day("2026-12-01", { revenue: "15", impressions: null, networkPageviews: 2500 })],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      siteSource: null,
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    expect(tiles[2]?.value).toBe("100");
    expect(tiles[2]?.source).toBe("Example Mediavine");
    expect(tiles[2]?.note).toContain("Example Raptive gave none");
    expect(tiles[3]?.value).toBeNull();
    expect(tiles[3]?.note).toContain("Example Mediavine: 3,000");
    expect(tiles[3]?.note).toContain("Example Raptive: 2,500");
  });

  it("withholds site pageviews in mixed currencies when primary hours are incomplete", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Mediavine", "mediavine", "USD"),
            network("n2", "Example Ad Manager", "gam", "EUR"),
          ],
          null,
        ),
        pragnaticsRpm: { available: false, reason: "incomplete_hours" },
      },
      currency: null,
      totals: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: "USD",
          totals: nums({ revenue: "30", impressions: 100, networkPageviews: null, pageviews: 900 }),
          days: [day("2026-12-01", { revenue: "30", impressions: 100, pageviews: 900 })],
        },
        {
          id: "n2",
          name: "Example Ad Manager",
          type: "gam",
          currency: "EUR",
          totals: nums({ revenue: "15", impressions: 100, networkPageviews: null, pageviews: 900 }),
          days: [day("2026-12-01", { revenue: "15", impressions: 100, pageviews: 900 })],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    expect(tiles[2]?.value).toBe("200");
    expect(tiles[3]?.value).toBeNull();
    expect(tiles[3]?.note).toContain("hours");
  });

  it("suppresses impressions comparison when a network has fewer covered days in the earlier period", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Mediavine", "mediavine", "USD"),
            network("n2", "Example AdSense", "adsense", "EUR"),
          ],
          null,
        ),
        range: { start: "2026-12-01", end: "2026-12-04", noData: false, days: 3 },
        previous: { start: "2026-11-28", end: "2026-12-01", noData: false, days: 3 },
        primary: null,
        pragnaticsRpm: { available: false, reason: "no_primary" },
      },
      currency: null,
      totals: null,
      previous: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: "USD",
          totals: nums({ revenue: "30", impressions: 300 }),
          previous: nums({ revenue: "30", impressions: 300 }),
          days: [
            day("2026-12-01", { revenue: "10", impressions: 100 }),
            day("2026-12-02", { revenue: "10", impressions: 100 }),
            day("2026-12-03", { revenue: "10", impressions: 100 }),
          ],
          previousDays: [
            day("2026-11-28", { revenue: "10", impressions: 100 }),
            day("2026-11-29", { revenue: "10", impressions: 100 }),
            day("2026-11-30", { revenue: "10", impressions: 100 }),
          ],
        },
        {
          id: "n2",
          name: "Example AdSense",
          type: "adsense",
          currency: "EUR",
          totals: nums({ revenue: "15", impressions: 300 }),
          previous: nums({ revenue: "5", impressions: 100 }),
          days: [
            day("2026-12-01", { revenue: "5", impressions: 100 }),
            day("2026-12-02", { revenue: "5", impressions: 100 }),
            day("2026-12-03", { revenue: "5", impressions: 100 }),
          ],
          previousDays: [
            day("2026-11-28", { revenue: null, impressions: null }),
            day("2026-11-29", { revenue: null, impressions: null }),
            day("2026-11-30", { revenue: "5", impressions: 100 }),
          ],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      siteSource: null,
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    // Must not compare 600 (6 network-days) against 400 (4 network-days) as +50%.
    expect(tiles[2]?.value).toBe("600");
    expect(tiles[2]?.change).toBeNull();
    expect(tiles[2]?.earlier).toBeNull();
    expect(tiles[2]?.earlierSeries).toEqual([]);
  });

  it("suppresses single-network pageviews comparison when earlier coverage has fewer days", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Mediavine", "mediavine", "USD"),
            network("n2", "Example Ad Manager", "gam", "EUR"),
          ],
          null,
        ),
        range: { start: "2026-12-01", end: "2026-12-04", noData: false, days: 3 },
        previous: { start: "2026-11-28", end: "2026-12-01", noData: false, days: 3 },
        primary: null,
        pragnaticsRpm: { available: false, reason: "no_primary" },
      },
      currency: null,
      totals: null,
      previous: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: "USD",
          totals: nums({ revenue: "30", impressions: 300, networkPageviews: 3000 }),
          previous: nums({ revenue: "10", impressions: 100, networkPageviews: 1000 }),
          days: [
            day("2026-12-01", { revenue: "10", impressions: 100, networkPageviews: 1000 }),
            day("2026-12-02", { revenue: "10", impressions: 100, networkPageviews: 1000 }),
            day("2026-12-03", { revenue: "10", impressions: 100, networkPageviews: 1000 }),
          ],
          previousDays: [
            day("2026-11-28", { revenue: null, impressions: null, networkPageviews: null }),
            day("2026-11-29", { revenue: null, impressions: null, networkPageviews: null }),
            day("2026-11-30", { revenue: "10", impressions: 100, networkPageviews: 1000 }),
          ],
        },
        {
          id: "n2",
          name: "Example Ad Manager",
          type: "gam",
          currency: "EUR",
          totals: nums({ revenue: "15", impressions: 300, networkPageviews: null }),
          previous: nums({ revenue: "15", impressions: 300, networkPageviews: null }),
          days: [
            day("2026-12-01", { revenue: "5", impressions: 100 }),
            day("2026-12-02", { revenue: "5", impressions: 100 }),
            day("2026-12-03", { revenue: "5", impressions: 100 }),
          ],
          previousDays: [
            day("2026-11-28", { revenue: "5", impressions: 100 }),
            day("2026-11-29", { revenue: "5", impressions: 100 }),
            day("2026-11-30", { revenue: "5", impressions: 100 }),
          ],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      siteSource: null,
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    expect(tiles[3]?.value).toBe("3,000");
    expect(tiles[3]?.change).toBeNull();
    expect(tiles[3]?.earlier).toBeNull();
  });

  it("explains partial site coverage and copying state accurately for impression-only mixed currencies", () => {
    const partialAnswer: AdsTotalsAnswer = {
      meta: {
        ...meta(
          [
            network("n1", "Example Ad Manager", "gam", "USD"),
            network("n2", "Example Sovrn", "sovrn", "EUR"),
          ],
          null,
        ),
        pragnaticsRpm: { available: false, reason: "not_covered" },
      },
      currency: null,
      totals: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Ad Manager",
          type: "gam",
          currency: "USD",
          totals: nums({ revenue: "20", impressions: 100, pageviews: 500 }),
          days: [
            day("2026-12-01", { revenue: "10", impressions: 50, pageviews: 0 }),
            day("2026-12-02", { revenue: "10", impressions: 50, pageviews: 500 }),
          ],
        },
        {
          id: "n2",
          name: "Example Sovrn",
          type: "sovrn",
          currency: "EUR",
          totals: nums({ revenue: "10", impressions: 100, pageviews: 500 }),
          days: [
            day("2026-12-01", { revenue: "5", impressions: 50, pageviews: 0 }),
            day("2026-12-02", { revenue: "5", impressions: 50, pageviews: 500 }),
          ],
        },
      ],
    };
    const partialTiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      glance: undefined,
      totals: partialAnswer,
      hasAds: true,
    });
    expect(partialTiles[2]?.value).toBe("200");
    expect(partialTiles[3]?.value).toBeNull();
    expect(partialTiles[3]?.note).toBe(
      "Your website analytics doesn't cover all of these days, and the ad networks gave no pageviews.",
    );

    const copyingAnswer: AdsTotalsAnswer = {
      ...partialAnswer,
      meta: { ...partialAnswer.meta, pragnaticsRpm: { available: false, reason: "copying" } },
    };
    const copyingTiles = revenueTiles({
      ...base,
      networkSource: "2 networks",
      glance: undefined,
      totals: copyingAnswer,
      hasAds: true,
    });
    expect(copyingTiles[3]?.value).toBeNull();
    expect(copyingTiles[3]?.note).toBe(
      "Still building the site's pageview copy, and the ad networks gave no pageviews.",
    );
  });

  it("still shows no data when every connector is empty (never invents 0)", () => {
    const t: AdsTotalsAnswer = {
      meta: {
        ...meta([network("n1", "Example Mediavine", "mediavine", null)], null),
        range: { start: "2026-12-01", end: "2026-12-04", noData: true, days: 0 },
      },
      currency: null,
      totals: null,
      days: [],
      connectors: [
        {
          id: "n1",
          name: "Example Mediavine",
          type: "mediavine",
          currency: null,
          totals: null,
          days: [],
        },
      ],
    };
    const tiles = revenueTiles({
      ...base,
      glance: undefined,
      totals: t,
      hasAds: true,
    });
    expect(tiles.map((m) => m.value)).toEqual([null, null, null, null]);
  });
});

describe("siteViewsCover", () => {
  it("needs views on every day with revenue", () => {
    expect(siteViewsCover([day("2026-12-01", { revenue: "1", pageviews: 10 })])).toBe(true);
    expect(siteViewsCover([day("2026-12-01", { revenue: "1", pageviews: 0 })])).toBe(false);
    // A day without revenue doesn't matter.
    expect(
      siteViewsCover([
        day("2026-12-01", { revenue: "0", pageviews: 0 }),
        day("2026-12-02", { revenue: "1", pageviews: 5 }),
      ]),
    ).toBe(true);
    expect(siteViewsCover([])).toBe(false);
  });
});

describe("trailingFresh", () => {
  it("keeps only the newest run of days that can still change", () => {
    const out = trailingFresh([
      day("2026-12-01", {}, true),
      day("2026-12-02", {}),
      day("2026-12-03", {}, true),
    ]);
    expect(out.map((d) => d.fresh)).toEqual([false, false, true]);
  });
});

function twoNetworks(currencies: [string, string]): AdsTotalsAnswer {
  const a = oneNetwork([1000, 1000, 1000]);
  const bDays = a.days.map((d) => ({ ...d, revenue: "5" }));
  const same = currencies[0] === currencies[1];
  return {
    ...a,
    meta: meta(
      [
        network("n1", "Example Mediavine", "mediavine", currencies[0]),
        network("n2", "Example AdSense", "adsense", currencies[1]),
      ],
      same ? currencies[0] : null,
    ),
    currency: same ? currencies[0] : null,
    connectors: [
      { ...(a.connectors[0] as AdsTotalsAnswer["connectors"][number]), currency: currencies[0] },
      {
        id: "n2",
        name: "Example AdSense",
        type: "adsense",
        currency: currencies[1],
        totals: nums({ revenue: "15" }),
        days: bDays,
      },
    ],
  };
}

describe("networkParts and byNetworkSeries", () => {
  const names = new Map([["n1", "Mediavine"]]);

  it("splits the bar by each network's share, biggest first, in one currency", () => {
    const t = twoNetworks(["USD", "USD"]);
    const { parts, added } = networkParts(t, names);
    expect(added).toBe(true);
    expect(parts.map((p) => [p.name, p.text, p.share])).toEqual([
      ["Mediavine", "$60.00", 0.8],
      ["Example AdSense", "$15.00", 0.2],
    ]);
    const chart = byNetworkSeries(t, parts);
    expect(chart?.series.map((s) => s.values)).toEqual([
      [10, 20, 30],
      [5, 5, 5],
    ]);
  });

  it("never adds networks in different currencies: no shares, no chart", () => {
    const t = twoNetworks(["USD", "EUR"]);
    const { parts, added } = networkParts(t, names);
    expect(added).toBe(false);
    expect(parts.map((p) => [p.text, p.share])).toEqual([
      ["$60.00", null],
      ["€15.00", null],
    ]);
    expect(byNetworkSeries(t, parts)).toBeNull();
  });

  it("draws no chart for one network (the tiles' chart shows it)", () => {
    const t = oneNetwork([1, 1, 1]);
    expect(byNetworkSeries(t, networkParts(t, names).parts)).toBeNull();
  });

  it("says the revenue's days, short", () => {
    expect(revenueDays(oneNetwork([1, 1, 1]))).toBe("1 – 3 Dec");
  });
});

describe("NetworkCard", () => {
  const props = {
    days: "1 – 3 Dec",
    chart: null,
    currency: "USD",
    loading: false,
    error: undefined,
    onRetry: () => {},
    emptyText: "No ad revenue in this range.",
    busy: false,
    several: true,
  };

  it("shows each network's own currency and no bar when they can't be added", () => {
    const t = twoNetworks(["USD", "EUR"]);
    const { parts, added } = networkParts(t, new Map());
    const html = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(NetworkCard, { ...props, parts, added })),
    );
    expect(html).toContain("$60.00");
    expect(html).toContain("€15.00");
    expect(html).not.toContain("%");
    expect(html).not.toContain("width:");
  });

  it("says plainly when there is no revenue, never 0", () => {
    const html = renderToStaticMarkup(
      createElement(NetworkCard, { ...props, parts: [], added: true }),
    );
    expect(html).toContain("No ad revenue in this range.");
    expect(html).not.toContain("$0");
  });
});
