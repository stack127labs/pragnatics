import { describe, expect, it } from "vitest";
import {
  type CardValue,
  cardParams,
  coverageLine,
  type GlanceAnswer,
  GROUP_CARD,
  type GroupCard,
  glanceTiles,
  groupCardNotes,
  groupCardView,
  groupLinksWords,
  groupsListPanel,
  groupsListState,
  type MoneyValue,
  reportGlanceState,
  type SearchClicks,
  scopeParams,
  shortDays,
  shownDaysOf,
  sparkPath,
  sparkPaths,
  usesOwnChart,
} from "./cards.ts";
import { resolveRange } from "./date-range.ts";
import {
  REVENUE_ID,
  RPM_ID,
  SEARCH_BING_POSITION_ID,
  SEARCH_CLICKS_ID,
  SEARCH_POSITION_ID,
} from "./page-report.ts";
import type { QuickGlanceMetric } from "./quick-glance.ts";

const umami = { connectorId: "u1", type: "umami", name: "Example Umami" };
const ga4 = { connectorId: "g1", type: "ga4", name: "Example GA4" };

const value = (v: number | null, extra: Partial<CardValue> = {}): CardValue => ({
  value: v,
  previous: null,
  change: null,
  sources: [umami],
  label: "Umami",
  days: { from: "2026-11-08", to: "2026-12-07" },
  ...extra,
});

const moneyValue = (v: string | null, extra: Partial<MoneyValue> = {}): MoneyValue => ({
  value: v,
  previous: null,
  change: null,
  sources: [],
  label: "Mediavine",
  days: null,
  currency: "USD",
  ...extra,
});

const answer = (metrics: Partial<GlanceAnswer["metrics"]> = {}): GlanceAnswer => ({
  scope: { group: { id: "g", name: "Blog" } },
  primary: umami,
  metrics: {
    visitors: value(1840, { previous: 1500, change: 22.7 }),
    pageviews: value(5120, { previous: 4000, change: 28 }),
    bounceRate: value(41.2, { previous: 40, change: 3 }),
    avgVisitDuration: value(64),
    searchClicks: {
      ...value(932, { label: "Google + Bing" }),
      parts: [],
    } as SearchClicks,
    position: value(8.4, { label: "Google", previous: 8.8, change: -0.4 }),
    revenue: moneyValue("412.30"),
    rpm: moneyValue("80.53"),
    ...metrics,
  },
  notes: [],
});

const chart = (id: string, extra: Partial<QuickGlanceMetric> = {}): QuickGlanceMetric => ({
  id,
  label: id,
  value: "x",
  earlier: null,
  change: null,
  better: "up",
  current: [{ time: "2026-12-01", value: 1 }],
  earlierSeries: [],
  ...extra,
});

describe("Quick glance from cards/glance", () => {
  it("the six in order, each with its own source; Revenue and RPM only with ads", () => {
    const tiles = glanceTiles({ answer: answer(), hasAds: false, compare: "previous", charts: [] });
    expect(tiles.map((t) => [t.id, t.value, t.source])).toEqual([
      ["visitors", "1,840", "Umami"],
      ["pageviews", "5,120", "Umami"],
      ["bounceRate", "41.2%", "Umami"],
      ["avgVisitDuration", "1m 4s", "Umami"],
      [SEARCH_CLICKS_ID, "932", "Google + Bing"],
      [SEARCH_POSITION_ID, "8.4", "Google"],
    ]);
    const withAds = glanceTiles({
      answer: answer(),
      hasAds: true,
      compare: "previous",
      charts: [],
    });
    expect(withAds.slice(6).map((t) => [t.id, t.value, t.source])).toEqual([
      [REVENUE_ID, "$412.30", "Mediavine"],
      [RPM_ID, "$80.53", "Mediavine"],
    ]);
  });

  it("compares only with a change: never 'vs —' or 'vs 0'", () => {
    const tiles = glanceTiles({
      answer: answer({ pageviews: value(12, { previous: 0, change: null }) }),
      hasAds: false,
      compare: "previous",
      charts: [],
    });
    expect(tiles[0]).toMatchObject({ earlier: "1,500", change: 22.7 });
    expect(tiles[1]).toMatchObject({ value: "12", earlier: null, change: null });
    expect(tiles[3]).toMatchObject({ earlier: null, change: null });
    // Compare off: no comparison anywhere.
    const off = glanceTiles({ answer: answer(), hasAds: false, compare: "none", charts: [] });
    expect(off.every((t) => t.earlier === null && t.change === null)).toBe(true);
  });

  it("shows nothing for a number another tool doesn't give (not 'vs —')", () => {
    const umamiTool = {
      previousSource: umami,
      previousLabel: "Umami",
      previousDays: { from: "2026-11-08", to: "2026-12-07" },
    };
    const tiles = glanceTiles({
      answer: answer({
        visitors: value(1840, { sources: [ga4], previous: 1700, change: 8.2, ...umamiTool }),
        // Withheld: Umami's copy doesn't reach the range's end.
        pageviews: value(5120, { sources: [ga4], previous: null, change: null, ...umamiTool }),
      }),
      hasAds: false,
      compare: "connector:u1",
      charts: [],
    });
    expect(tiles[0]).toMatchObject({ earlier: "1,700", change: 8.2 });
    expect(tiles[1]).toMatchObject({ value: "5,120", earlier: null, change: null });
    expect(tiles[1]?.note).toBeUndefined();
  });

  it("a lower bound reads 'at least 4,710' with its note, never compared", () => {
    const tiles = glanceTiles({
      answer: answer({
        visitors: value(4710, {
          atLeast: true,
          atMost: 9000,
          previous: 3000,
          change: null,
          note: "GA4 gave no exact number for these days.",
        }),
      }),
      hasAds: false,
      compare: "previous",
      charts: [],
    });
    expect(tiles[0]).toMatchObject({
      value: "≥4,710",
      earlier: null,
      change: null,
      note: "GA4 gave no exact number for these days.",
    });
  });

  it("no number is — with the API's reason", () => {
    const tiles = glanceTiles({
      answer: answer({
        searchClicks: {
          ...value(null, {
            label: null,
            sources: [],
            reason: "Connect Google Search Console or Bing to see search clicks.",
          }),
          parts: [],
        },
      }),
      hasAds: false,
      compare: "previous",
      charts: [],
    });
    expect(tiles[4]).toMatchObject({
      value: null,
      earlier: null,
      note: "Connect Google Search Console or Bing to see search clicks.",
    });
    expect(tiles[4]?.source).toBeUndefined();
  });

  it("position's change is in places, lower is better, and the chart is that engine's", () => {
    const charts = [
      chart(SEARCH_POSITION_ID, { source: "Google" }),
      chart(SEARCH_BING_POSITION_ID, { source: "Bing", current: [{ time: "w", value: 9 }] }),
    ];
    const google = glanceTiles({ answer: answer(), hasAds: false, compare: "previous", charts });
    expect(google[5]).toMatchObject({ changeLabel: "0.4", better: "down", reverseAxis: true });
    expect(google[5]?.current[0]?.value).toBe(1);
    const bing = glanceTiles({
      answer: answer({ position: value(9.1, { label: "Bing", note: "Google has none here." }) }),
      hasAds: false,
      compare: "previous",
      charts,
    });
    expect(bing[5]).toMatchObject({ value: "9.1", source: "Bing" });
    expect(bing[5]?.current[0]?.value).toBe(9);
  });

  it("filters keep the primary's own traffic tiles, named", () => {
    const own = [chart("visitors", { value: "77" })];
    const tiles = glanceTiles({
      answer: answer(),
      hasAds: false,
      compare: "previous",
      charts: [],
      traffic: own,
      trafficSource: "GA4",
    });
    expect(tiles[0]).toMatchObject({ value: "77", source: "GA4" });
    expect(tiles[1]).toMatchObject({ value: null });
    // Search isn't filtered: still the answer's.
    expect(tiles[4]?.value).toBe("932");
  });

  it("a note by the chart, also when the tile's line shows a change instead", () => {
    const tiles = glanceTiles({
      answer: answer({
        searchClicks: {
          ...value(932, {
            label: "Google + Bing",
            previous: 800,
            change: 16.5,
            note: "Google's days and Bing's whole weeks, added.",
          }),
          parts: [],
        },
      }),
      hasAds: false,
      compare: "previous",
      charts: [],
    });
    expect(tiles[4]?.note).toBe("Google's days and Bing's whole weeks, added.");
  });
});

describe("card queries", () => {
  it("range, compare and scope; no filters", () => {
    const p = cardParams({ range: "7d", compare: "year", country: ["DE"] } as never, {
      group: "g1",
    });
    expect(p?.toString()).toBe("group=g1&range=last_7_days&compare=year");
    const page = cardParams({ compare: "none" }, { page: "/blog" });
    expect(page?.get("page")).toBe("/blog");
    expect(page?.get("compare")).toBeNull();
    expect(cardParams({ range: "custom" }, { page: "/" })).toBeNull();
  });

  it("asks the whole website with site=1", () => {
    expect(cardParams({ range: "7d" } as never, { site: true })?.toString()).toBe(
      "site=1&range=last_7_days&compare=previous",
    );
    expect(scopeParams({ site: true })).toEqual({ site: "1" });
    expect(scopeParams({ group: "g1" })).toEqual({ group: "g1" });
    expect(scopeParams({ page: "/blog" })).toEqual({ page: "/blog" });
  });
});

describe("internal links coverage", () => {
  it("off says its note; reading says how far; done says nothing", () => {
    expect(
      coverageLine({ state: "off", pages: 0, read: 0, note: "Internal links aren't known." }),
    ).toBe("Internal links aren't known.");
    expect(coverageLine({ state: "reading", pages: 1200, read: 480, note: "…" })).toBe(
      "Still reading your site: 480 of 1,200 pages.",
    );
    expect(coverageLine({ state: "done", pages: 10, read: 10, note: null })).toBeNull();
    expect(
      coverageLine({
        state: "partial",
        pages: 10,
        read: 10,
        leftOut: 3,
        note: "3 links left out.",
      }),
    ).toBe("3 links left out.");
  });

  it("counts a group's pages with links in against all its pages while reading, not 'checked'", () => {
    // The number while reading is over all the group's known pages; how far
    // reading is stays in the coverage line.
    expect(groupLinksWords(2, false)).toBe("of this group's 2 pages have links from the site");
    expect(groupLinksWords(2, false)).not.toMatch(/checked/);
    expect(groupLinksWords(1, false)).toBe("of this group's 1 page has links from the site");
    expect(groupLinksWords(1200, true)).toBe("of 1,200 pages have links from the site");
  });
});

describe("the groups list's cards", () => {
  const card = (extra: Partial<GroupCard> = {}): GroupCard => ({
    id: "g1",
    name: "Blog",
    pages: 431,
    visitors: value(1840, { previous: 1500, change: 22.7 }),
    series: [
      { time: "1", visitors: 1, pageviews: 2 },
      { time: "2", visitors: 3, pageviews: 4 },
    ],
    searchClicks: { ...value(9320, { label: "Google" }), parts: [] },
    revenue: null,
    ...extra,
  });

  it("pages, visitors with change and source, search clicks; no revenue without ads", () => {
    const v = groupCardView(card(), "previous");
    expect(v).toMatchObject({
      pages: "431 pages",
      visitors: { value: "1,840", change: 22.7, source: "Umami" },
      spark: [{ value: 1 }, { value: 3 }],
      searchClicks: { value: "9,320", source: "Google" },
      revenue: null,
    });
  });

  it("no change for a lower bound or with compare off; — with the reason", () => {
    expect(
      groupCardView(card({ visitors: value(4710, { atLeast: true, change: 5 }) }), "previous")
        .visitors,
    ).toMatchObject({ value: "≥4,710", change: null });
    expect(groupCardView(card(), "none").visitors.change).toBeNull();
    expect(
      groupCardView(card({ visitors: value(null, { reason: "Numbers not in yet." }) }), "previous")
        .visitors,
    ).toMatchObject({ value: null, tip: "Numbers not in yet." });
  });

  it("search clicks only with an engine; revenue labelled with ads", () => {
    const v = groupCardView(
      card({
        // No search engine connected: the API gives none.
        searchClicks: null,
        revenue: moneyValue("12.5"),
        pages: 1,
      }),
      "previous",
    );
    expect(v.searchClicks).toBeNull();
    expect(v.revenue).toEqual({ value: "$12.50", source: "Mediavine", tip: null });
    expect(v.pages).toBe("1 page");
  });

  it("GA4's count of a little earlier: the number as it is, when it was counted only in its tooltip", () => {
    const counted = "Counted by GA4 at 14:00.";
    const visitors = value(1840, {
      sources: [ga4],
      label: "GA4",
      previous: 1500,
      change: 22.7,
      countedAt: "2026-12-08T08:30:00.000Z",
      counted,
    });
    const v = groupCardView(card({ visitors }), "previous");
    expect(v.visitors).toMatchObject({ value: "1,840", change: 22.7, tip: counted });
    // The list's foot never repeats it: one card's time is not the others'.
    const other = groupCardView(
      card({
        id: "g2",
        visitors: value(12, { note: "Only since 1 Dec.", counted, countedAt: "x" }),
      }),
      "previous",
    );
    expect(other.visitors.tip).toBe(`Only since 1 Dec. ${counted}`);
    expect(groupCardNotes([v, other])).toEqual(["Only since 1 Dec."]);
    // The Quick glance tile: no "≥", the change shown, the time in the tooltip.
    const [tile] = glanceTiles({
      answer: answer({ visitors }),
      hasAds: false,
      compare: "previous",
      charts: [],
    });
    expect(tile).toMatchObject({ value: "1,840", change: 22.7, note: counted });
    expect(tile?.earlier).toBe("1,500");
    // Its chart's weeks counted earlier still (10:00 for 14:00): that time, once.
    const steps = "Counted by GA4 at 10:00.";
    const chart: QuickGlanceMetric = {
      id: "visitors",
      label: "Visitors",
      value: "1,840",
      earlier: null,
      change: null,
      better: "up",
      current: [],
      earlierSeries: [],
      note: steps,
      countedAt: "2026-12-08T04:30:00.000Z",
    };
    const glance = (charts: QuickGlanceMetric[], v = visitors) =>
      glanceTiles({
        answer: answer({ visitors: v }),
        hasAds: false,
        compare: "previous",
        charts,
      })[0];
    expect(glance([chart])?.note).toBe(steps);
    // The chart's count later than the number's: the number's.
    expect(glance([{ ...chart, countedAt: "2026-12-08T09:00:00.000Z" }])?.note).toBe(counted);
    // A number counted now, its chart's weeks earlier: the chart's.
    const now = value(1840, { sources: [ga4], label: "GA4", previous: 1500, change: 22.7 });
    expect(glance([chart], now)?.note).toBe(steps);
  });

  it("the sparkline: a path through known points, broken at gaps", () => {
    expect(sparkPath([1], 100, 20)).toBeNull();
    expect(sparkPath([0, 10], 100, 20)).toBe("M0 19L100 1");
    expect(sparkPath([5, null, 5, 5], 30, 20)).toBe("M0 1M20 1L30 1");
  });

  it("the card's sparkline marks the step still going on (incomplete) as fresh", () => {
    const v = groupCardView(
      card({
        series: [
          { time: "1", visitors: 4, pageviews: 8 },
          { time: "2", visitors: 1, pageviews: 2, incomplete: true },
        ],
      }),
      "previous",
    );
    expect(v.spark).toEqual([{ value: 4 }, { value: 1, fresh: true }]);
  });
});

describe("sparkPaths: settled and fresh parts on one scale", () => {
  const pts = (values: (number | null)[], fresh = -1) =>
    values.map((value, i) => ({ value, ...(fresh >= 0 && i >= fresh ? { fresh: true } : {}) }));

  it("all settled: one path, as sparkPath, no fresh part, no dots", () => {
    const p = sparkPaths(pts([0, 5, 10]), 100, 20);
    expect(p).toEqual({ settled: sparkPath([0, 5, 10], 100, 20), fresh: null, dots: [] });
    expect(p.settled).toBe("M0 19L50 10L100 1");
  });

  it("a trailing fresh step joins the settled line at the last settled step", () => {
    const p = sparkPaths(pts([0, 5, 10, 2], 3), 90, 20);
    expect(p.settled).toBe("M0 19L30 10L60 1");
    // Starts where the settled line ends: no gap, no overlap beyond that point.
    expect(p.fresh).toBe("M60 1L90 15.4");
    expect(p.dots).toEqual([]);
  });

  it("two steps, the second fresh: only the dotted part, from the first", () => {
    const p = sparkPaths(pts([10, 4], 1), 100, 20);
    expect(p.settled).toBeNull();
    expect(p.fresh).toBe("M0 1L100 11.8");
  });

  it("one scale for both parts: the fresh step's height is against every value", () => {
    // 20 is the top whichever part it is in.
    const a = sparkPaths(pts([5, 20], 1), 10, 20);
    const b = sparkPaths(pts([20, 5], 1), 10, 20);
    expect(a.fresh).toBe("M0 14.5L10 1");
    expect(b.fresh).toBe("M0 1L10 14.5");
  });

  it("a lone step is a dot: one step in the range, or a fresh one after a gap", () => {
    expect(sparkPaths(pts([7], 0), 100, 20)).toEqual({
      settled: null,
      fresh: null,
      dots: [{ x: 0, y: 1, fresh: true }],
    });
    const gap = sparkPaths(pts([2, 4, null, 3], 3), 30, 20);
    expect(gap.settled).toBe("M0 10L10 1");
    // The fresh part's first step (the one before) is not in: nothing to join.
    expect(gap.fresh).toBeNull();
    expect(gap.dots).toEqual([{ x: 30, y: 5.5, fresh: true }]);
    // A settled step between gaps is a dot too, not fresh.
    expect(sparkPaths(pts([null, 3, null]), 20, 20).dots).toEqual([{ x: 10, y: 1, fresh: false }]);
  });

  it("nothing known: nothing to draw (the flat line)", () => {
    expect(sparkPaths(pts([null, null], 1), 20, 20)).toEqual({
      settled: null,
      fresh: null,
      dots: [],
    });
  });

  it("ignores a stray fresh mark in the middle of finished steps", () => {
    const p = sparkPaths(
      [{ value: 2 }, { value: 6, fresh: true }, { value: 4 }, { value: 8 }],
      30,
      20,
    );
    expect(p.fresh).toBeNull();
    expect(p.settled).toBe(sparkPath([2, 6, 4, 8], 30, 20));
    expect(p.dots).toEqual([]);
  });
});

describe("review fixes", () => {
  const card = (visitors: CardValue): GroupCard => ({
    id: "g",
    name: "Blog",
    pages: 3,
    visitors,
    series: [],
    searchClicks: { ...value(null, { label: null }), parts: [] } as SearchClicks,
    revenue: null,
  });

  it("the groups list never compares with an 'at least' in either period", () => {
    const exact = value(200, { previous: 100, change: 100 });
    expect(groupCardView(card(exact), "previous").visitors.change).toBe(100);
    const wasBound = value(200, { previous: 100, change: 100, previousAtLeast: true });
    expect(groupCardView(card(wasBound), "previous").visitors.change).toBeNull();
    const isBound = value(200, { previous: 100, change: 100, atLeast: true });
    expect(groupCardView(card(isBound), "previous").visitors.change).toBeNull();
  });

  it("a failed source fails only the charts that are its own", () => {
    // The search and revenue tiles keep theirs.
    expect(usesOwnChart(SEARCH_CLICKS_ID)).toBe(false);
    expect(usesOwnChart(REVENUE_ID)).toBe(false);
    expect(usesOwnChart(undefined)).toBe(false);
    for (const id of ["visitors", "pageviews", "bounceRate", "avgVisitDuration"])
      expect(usesOwnChart(id)).toBe(true);
  });

  it("bad custom days on the groups list say so and never load", () => {
    const base = {
      groupsPending: false,
      groupsFailed: false,
      count: 4,
      badDates: null,
      hasAnswer: false,
      cardsFailed: false,
    };
    expect(groupsListState(base)).toBe("loading");
    expect(groupsListState({ ...base, badDates: "From must be on or before To." })).toBe(
      "bad-dates",
    );
    // No groups: the empty state first, dates or not.
    expect(groupsListState({ ...base, count: 0, badDates: "x" })).toBe("empty");
    expect(groupsListState({ ...base, hasAnswer: true })).toBe("cards");
    expect(groupsListState({ ...base, cardsFailed: true })).toBe("cards-failed");
  });

  it("the groups list's error and empty panels are one card high, as loading and loaded cards", () => {
    const height = /\bh-\[\d+px\]/;
    const card = GROUP_CARD.match(height)?.[0];
    expect(card).toBe("h-[176px]");
    for (const state of ["empty", "groups-failed", "cards-failed"] as const) {
      const panel = groupsListPanel(state);
      expect(panel?.match(height)?.[0]).toBe(card);
      // No padding of its own that would make it taller.
      expect(panel).not.toMatch(/\bpy-\d/);
    }
    expect(groupsListPanel("loading")).toBeNull();
    expect(groupsListPanel("cards")).toBeNull();
  });

  it("a source that failed (its chart never asked) never keeps the tiles loading", () => {
    // GA4 on an hourly range: its overview failed, so whether there are hours
    // is never known and its chart query never starts (pending for good).
    const a = answer();
    const waiting = { pending: true, failed: false };
    const failed = { pending: false, failed: true };
    const state = (picked: string, own = failed) => reportGlanceState({ glance: a, picked, own });
    // The tiles show from cards/glance alone; only the chart area says so.
    expect(state("visitors")).toEqual({ loading: false, chart: "failed" });
    expect(state("visitors", waiting)).toEqual({ loading: false, chart: "waiting" });
    expect(state("bounceRate", { pending: false, failed: false })).toEqual({
      loading: false,
      chart: "ready",
    });
    expect(state(SEARCH_CLICKS_ID)).toEqual({ loading: false, chart: "ready" });
    // Only cards/glance not in yet keeps the tiles as placeholders.
    expect(reportGlanceState({ glance: undefined, picked: "visitors", own: failed }).loading).toBe(
      true,
    );
  });

  it("group cards keep a number they can't give as — with the reason, never drop it", () => {
    const notListed =
      "None of these pages was in Bing's top 100 pages in these weeks, so Bing's clicks for them aren't known.";
    const mixed = "Revenue comes in more than one currency, so it isn't added up.";
    const g: GroupCard = {
      id: "g",
      name: "Blog",
      pages: 3,
      visitors: value(10),
      series: [],
      // Bing only, its clicks unknown: no label, its part says why.
      searchClicks: {
        ...value(null, { label: null, sources: [], reason: notListed }),
        parts: [{ source: "bing", value: null, previous: null, days: null, reason: notListed }],
      },
      revenue: moneyValue(null, { currency: null, label: "2 networks", reason: mixed }),
    };
    const v = groupCardView(g, "previous");
    expect(v.searchClicks).toEqual({ value: null, source: "Bing", tip: notListed });
    expect(v.revenue).toEqual({ value: null, source: "2 networks", tip: mixed });
    // Google's clicks with Bing's unknown: the number, and that it's Google's only.
    const sum = groupCardView(
      {
        ...g,
        searchClicks: {
          ...value(5, {
            label: "Google",
            note: `${notListed} These are Google's clicks only.`,
          }),
          parts: [
            { source: "google", value: 5, previous: null, days: null },
            { source: "bing", value: null, previous: null, days: null, reason: notListed },
          ],
        },
        revenue: moneyValue("3", {
          change: null,
          note: "Different ad networks had revenue in the earlier period, so it isn't compared.",
        }),
      },
      "previous",
    );
    expect(sum.searchClicks).toMatchObject({ value: "5", source: "Google" });
    expect(sum.searchClicks?.tip).toMatch(/^Google only: Bing's clicks aren't known\./);
    expect(sum.searchClicks?.tip).toContain("These are Google's clicks only.");
    // The list shows no change for revenue: nothing to say about one.
    expect(sum.revenue).toEqual({ value: "$3.00", source: "Mediavine", tip: null });
  });

  it("search clicks counted over other days than the range say which, each engine's", () => {
    const shown = {
      days: { from: "2026-11-01", to: "2026-11-20" },
      previousDays: { from: "2026-10-12", to: "2026-10-31" },
    };
    const bingWeek = { from: "2026-11-06", to: "2026-11-12" };
    const tile = (clicks: SearchClicks, compare: "none" | "previous" = "none") =>
      glanceTiles({
        answer: answer({ searchClicks: clicks }),
        hasAds: false,
        compare,
        charts: [],
        shown,
      }).find((t) => t.id === SEARCH_CLICKS_ID);
    // Bing alone: its 4 clicks are 6–12 Nov's, said on the tile.
    const bing = tile({
      ...value(4, { label: "Bing", sources: [], days: bingWeek }),
      parts: [{ source: "bing", value: 4, previous: null, days: bingWeek }],
    });
    expect(bing).toMatchObject({ value: "4", note: "6–12 Nov (Bing's whole weeks)." });
    // Compared: the compared days too, when a change is shown.
    const was = tile(
      {
        ...value(4, {
          label: "Bing",
          previous: 2,
          change: 100,
          days: bingWeek,
          previousDays: { from: "2026-10-23", to: "2026-10-29" },
        }),
        parts: [{ source: "bing", value: 4, previous: 2, days: bingWeek }],
      },
      "previous",
    );
    expect(was?.note).toBe("6–12 Nov vs 23–29 Oct (Bing's whole weeks).");
    // Google + Bing: each engine's days, before the API's own note.
    const both = tile({
      ...value(24, {
        label: "Google + Bing",
        days: null,
        note: "Google's days and Bing's whole weeks, added.",
      }),
      parts: [
        { source: "google", value: 20, previous: null, days: shown.days },
        { source: "bing", value: 4, previous: null, days: bingWeek },
      ],
    });
    expect(both?.note).toBe(
      "Google 1–20 Nov, Bing 6–12 Nov (whole weeks). Google's days and Bing's whole weeks, added.",
    );
    // The range's own days: nothing added.
    const same = tile({
      ...value(20, { label: "Google", days: shown.days }),
      parts: [{ source: "google", value: 20, previous: null, days: shown.days }],
    });
    expect(same?.note).toBeUndefined();
    expect(shortDays({ from: "2026-10-30", to: "2026-11-05" })).toBe("30 Oct–5 Nov");
    expect(shortDays({ from: "2025-12-28", to: "2026-01-03" })).toBe("28 Dec 2025–3 Jan 2026");
    expect(shortDays({ from: "2026-11-06", to: "2026-11-06" })).toBe("6 Nov");
  });

  it("names Bing's site numbers as its days, never whole weeks (the whole website)", () => {
    const shown = { days: { from: "2026-11-01", to: "2026-11-20" }, site: true };
    const bingDays = { from: "2026-10-31", to: "2026-11-19" };
    const tile = (clicks: SearchClicks) =>
      glanceTiles({
        answer: answer({ searchClicks: clicks }),
        hasAds: false,
        compare: "none",
        charts: [],
        shown,
      }).find((t) => t.id === SEARCH_CLICKS_ID);
    expect(
      tile({
        ...value(4, { label: "Bing", sources: [], days: bingDays }),
        parts: [{ source: "bing", value: 4, previous: null, days: bingDays }],
      })?.note,
    ).toBe("31 Oct–19 Nov (Bing's days).");
    expect(
      tile({
        ...value(24, { label: "Google + Bing", days: null }),
        parts: [
          { source: "google", value: 20, previous: null, days: shown.days },
          { source: "bing", value: 4, previous: null, days: bingDays },
        ],
      })?.note,
    ).toBe("Google 1–20 Nov, Bing 31 Oct–19 Nov.");
    expect(
      shownDaysOf(resolveRange({ preset: "month" }, { today: "2026-11-20" }), "none", {
        site: true,
      }).site,
    ).toBe(true);
  });

  it("says data that only ends early quietly: 'Through 18 Nov', the full days only when the start differs", () => {
    const shown = { days: { from: "2026-11-01", to: "2026-11-20" } };
    const google = { from: "2026-11-01", to: "2026-11-18" };
    const bingWeek = { from: "2026-11-06", to: "2026-11-12" };
    const tile = (clicks: SearchClicks) =>
      glanceTiles({
        answer: answer({ searchClicks: clicks }),
        hasAds: false,
        compare: "none",
        charts: [],
        shown,
      }).find((t) => t.id === SEARCH_CLICKS_ID);
    expect(
      tile({
        ...value(20, { label: "Google", days: google }),
        parts: [{ source: "google", value: 20, previous: null, days: google }],
      })?.note,
    ).toBe("Through 18 Nov.");
    expect(
      tile({
        ...value(24, { label: "Google + Bing", days: null }),
        parts: [
          { source: "google", value: 20, previous: null, days: google },
          { source: "bing", value: 4, previous: null, days: bingWeek },
        ],
      })?.note,
    ).toBe("Google through 18 Nov, Bing 6–12 Nov (whole weeks).");
  });

  it("a report without website analytics says Bing's compared days too", () => {
    // This month on 20 Nov, compared with 1–20 Oct (the API's rule); Bing
    // counted 6–12 Nov against 23–29 Oct: both are said, not only 6–12 Nov.
    const shown = shownDaysOf(
      resolveRange({ preset: "month" }, { today: "2026-11-20" }),
      "previous",
    );
    expect(shown).toEqual({
      days: { from: "2026-11-01", to: "2026-11-20" },
      previousDays: { from: "2026-10-01", to: "2026-10-20" },
    });
    const bingWeek = { from: "2026-11-06", to: "2026-11-12" };
    const tile = glanceTiles({
      answer: answer({
        searchClicks: {
          ...value(4, {
            label: "Bing",
            previous: 2,
            change: 100,
            days: bingWeek,
            previousDays: { from: "2026-10-23", to: "2026-10-29" },
          }),
          parts: [{ source: "bing", value: 4, previous: 2, days: bingWeek }],
        },
      }),
      hasAds: false,
      compare: "previous",
      charts: [],
      shown,
    }).find((t) => t.id === SEARCH_CLICKS_ID);
    expect(tile?.note).toBe("6–12 Nov vs 23–29 Oct (Bing's whole weeks).");
    // The compared days follow the API: the same number of days before, the
    // whole month before for Last month, a year earlier, none with Compare off.
    const r = (preset: "30d" | "last-month", today = "2026-11-20") =>
      resolveRange({ preset }, { today });
    expect(shownDaysOf(r("30d"), "previous").previousDays).toEqual({
      from: "2026-09-22",
      to: "2026-10-21",
    });
    expect(shownDaysOf(r("last-month"), "previous").previousDays).toEqual({
      from: "2026-09-01",
      to: "2026-09-30",
    });
    expect(shownDaysOf(r("last-month"), "year").previousDays).toEqual({
      from: "2025-10-01",
      to: "2025-10-31",
    });
    expect(shownDaysOf(r("30d"), "none").previousDays).toBeNull();
  });

  it("a group's card says the days its search clicks were counted over", () => {
    const shown = { days: { from: "2026-11-01", to: "2026-11-20" } };
    const bingWeek = { from: "2026-11-06", to: "2026-11-12" };
    const g: GroupCard = {
      id: "g1",
      name: "Blog",
      pages: 2,
      visitors: value(3),
      series: [],
      searchClicks: {
        ...value(4, { label: "Bing", days: bingWeek }),
        parts: [{ source: "bing", value: 4, previous: null, days: bingWeek }],
      },
      revenue: null,
    };
    expect(groupCardView(g, "previous", shown).searchClicks).toMatchObject({
      value: "4",
      source: "Bing",
      tip: "6–12 Nov (Bing's whole weeks).",
    });
  });

  it("the list says each card's reasons once, at its foot", () => {
    const note =
      "Visitors can't be counted exactly for these days, so this is the lowest it can be.";
    const bingWeek = { from: "2026-11-06", to: "2026-11-12" };
    const card = (id: string, clicksNote?: string): GroupCard => ({
      id,
      name: id,
      pages: 2,
      visitors: value(3, { atLeast: true, note }),
      series: [],
      searchClicks: {
        ...value(4, {
          label: "Bing",
          days: bingWeek,
          ...(clicksNote ? { note: clicksNote } : {}),
        }),
        parts: [{ source: "bing", value: 4, previous: null, days: bingWeek }],
      },
      revenue: moneyValue("2", {
        atLeast: true,
        note: "Some revenue is missing, so it may be higher. One of the two periods is a lowest possible number, so no change is shown.",
      }),
    });
    const shown = { days: { from: "2026-11-01", to: "2026-11-20" } };
    const views = [
      card("a", "Bing lists only its top pages each week, so the clicks may be higher."),
      card("b"),
      card("c"),
    ].map((g) => groupCardView(g, "previous", shown));
    // The list shows no change for revenue: that sentence is left out of its tooltip.
    expect(views[0]?.revenue?.tip).toBe("Some revenue is missing, so it may be higher.");
    expect(groupCardNotes(views)).toEqual([
      note,
      "Search clicks: 6–12 Nov (Bing's whole weeks). Bing lists only its top pages each week, so the clicks may be higher.",
      "Some revenue is missing, so it may be higher.",
    ]);
    expect(groupCardNotes([])).toEqual([]);
  });
});
