import { describe, expect, it } from "vitest";
import {
  type AnalyticsSearch,
  type Compare,
  type ConnectorCapabilities,
  type OverTimeAnswer,
  type OverviewAnswer,
  type PageFilter,
  type StatsNumbers,
  type TopRow,
  withChoice,
} from "./analytics.ts";
import { connectorNumbers, placeholderCompared, steadyTiles } from "./analytics-glance.ts";
import {
  apiSort,
  type CardDef,
  cardDefs,
  defaultHidden,
  earlierLabel,
  FIELD_LABEL,
  filterFieldsOf,
  filterLabel,
  filterValueName,
  fullColumns,
  glanceEmptyText,
  glanceKeys,
  glanceMetrics,
  groupDaysNote,
  groupTooLarge,
  listableShare,
  listMetric,
  listParams,
  listShareTotal,
  metricOrder,
  nextPageState,
  noEarlierNote,
  openingTab,
  pageHref,
  periodLine,
  rangeChange,
  rangeStepsNote,
  rangeValue,
  rowFilter,
  rowValues,
  tabUnavailable,
  visitorsEstimated,
  wholeDaysNote,
} from "./analytics-page.ts";
import { parseAnalyticsSearch } from "./analytics-search.ts";
import { type DateRangeValue, resolveRange, stepRange, stepUnit } from "./date-range.ts";
import { chipsOf } from "./filters.ts";

const nums = (more: Partial<TopRow> = {}): TopRow => ({
  value: "x",
  visitors: 10,
  visits: 12,
  pageviews: 20,
  ...more,
});

const meta = {
  connector: { connectorId: "c", name: "Site", primary: true },
  days: "raw" as const,
  timeZone: "Asia/Kolkata",
  range: { start: "2026-11-01", end: "2026-11-02" },
  copy: {
    mainData: { ready: true, completeUntil: null, secondsLeft: null },
    completeFrom: null,
    rangeComplete: true,
  },
};

describe("the range in the picker", () => {
  it("shows the default range for a range typed by hand that it doesn't know", () => {
    // The router lays the checked address over the typed one (see the next test).
    const typed = (raw: Record<string, unknown>) =>
      ({ ...raw, ...parseAnalyticsSearch(raw) }) as AnalyticsSearch;
    const t = "2026-11-30";
    for (const range of ["last_90_days", "garbage", "", "30", "custom-ish"])
      expect(rangeValue(typed({ range }), t)).toEqual({ preset: "30d" });
    // Without the router too: never a preset the picker doesn't have.
    expect(rangeValue({ range: "last_90_days" } as unknown as AnalyticsSearch, t)).toEqual({
      preset: "30d",
    });
    // Custom days that aren't days: today, or the one good day.
    expect(rangeValue(typed({ range: "custom", from: "bad", to: "2026-11-05" }), t)).toEqual({
      from: "2026-11-05",
      to: "2026-11-05",
    });
    expect(rangeValue(typed({ range: "custom", from: "bad" }), t)).toEqual({ from: t, to: t });
    // Every page resolves it to real days (the analytics, Search Console, Bing and ad pages).
    for (const range of ["last_90_days", "garbage"]) {
      const r = resolveRange(rangeValue(typed({ range }), t), { today: t });
      expect(r).toEqual({ from: "2026-11-01", to: t, preset: "30d" });
    }
  });

  it("drops every key it doesn't accept, even when the router keeps the typed address", () => {
    const raw = {
      range: "garbage",
      from: "x",
      step: "minute",
      compare: "later",
      page: Number.NaN,
      no: 1,
    };
    const merged = { ...raw, ...parseAnalyticsSearch(raw) };
    expect(merged.range).toBeUndefined();
    expect(merged.from).toBeUndefined();
    expect(merged.step).toBeUndefined();
    expect(merged.compare).toBeUndefined();
    expect(merged.page).toBeUndefined();
  });

  it("maps the address to the picker and back", () => {
    expect(rangeValue({}, "2026-11-30")).toEqual({ preset: "30d" });
    expect(rangeValue({ range: "last-month" }, "2026-11-30")).toEqual({ preset: "last-month" });
    expect(rangeValue({ range: "custom", from: "2026-11-01", to: "2026-11-05" }, "x")).toEqual({
      from: "2026-11-01",
      to: "2026-11-05",
    });
    // A custom range typed with one day shows that day.
    expect(rangeValue({ range: "custom", from: "2026-11-01" }, "x")).toEqual({
      from: "2026-11-01",
      to: "2026-11-01",
    });
    expect(rangeChange({ preset: "7d" })).toEqual({
      range: "7d",
      from: "",
      to: "",
      per: "",
      step: "",
    });
    expect(rangeChange({ from: "2026-11-01", to: "2026-11-05" })).toEqual({
      range: "custom",
      from: "2026-11-01",
      to: "2026-11-05",
      per: "",
      step: "",
    });
  });

  it("keeps an arrow step's unit through the address", () => {
    const t = "2026-11-29";
    // Through the address as a link or back/forward would: change, then read again.
    const trip = (v: DateRangeValue, from: AnalyticsSearch = {}) => {
      const s = withChoice(from, rangeChange(v));
      const params = new URLSearchParams(s as Record<string, string>);
      expect(params.get("per")).toBe("per" in v && v.per ? v.per : null);
      return parseAnalyticsSearch(Object.fromEntries(params));
    };
    // This month back: October, moving by months.
    const oct = stepRange({ preset: "month" }, -1, { today: t });
    const octSearch = trip(oct.ok ? oct.value : { preset: "all" });
    expect(octSearch).toEqual({
      range: "custom",
      from: "2026-10-01",
      to: "2026-10-31",
      per: "month",
    });
    const sep = stepRange(rangeValue(octSearch, t), -1, { today: t });
    expect(sep.ok && sep.value).toEqual({ from: "2026-09-01", to: "2026-09-30", per: "month" });
    // Last 30 days back on 30 May: 1 – 30 Apr, no per; forward is Last 30 days again.
    const apr = stepRange({ preset: "30d" }, -1, { today: "2026-05-30" });
    const aprSearch = trip(apr.ok ? apr.value : { preset: "all" }, octSearch);
    expect(aprSearch).toEqual({ range: "custom", from: "2026-04-01", to: "2026-04-30" });
    const may = stepRange(rangeValue(aprSearch, "2026-05-30"), 1, { today: "2026-05-30" });
    expect(may.ok && may.value).toEqual({ preset: "30d" });
    // A preset clears per; an old link without it moves by its length.
    expect(trip({ preset: "7d" }, octSearch)).toEqual({ range: "7d" });
    expect(
      stepUnit(rangeValue({ range: "custom", from: "2026-01-01", to: "2026-01-31" }, t), t),
    ).toEqual({ kind: "days", days: 31 });
    // per only belongs to custom days.
    expect(parseAnalyticsSearch({ range: "7d", per: "month" })).toEqual({ range: "7d" });
    expect(
      parseAnalyticsSearch({ range: "custom", from: "2026-01-01", to: "2026-01-31", per: "week" }),
    ).toEqual({
      range: "custom",
      from: "2026-01-01",
      to: "2026-01-31",
    });
  });
});

describe("cards", () => {
  it("has the five list cards, Groups only with page groups, Referrers first, more UTM in the Full list", () => {
    const plain = cardDefs({ groups: false });
    expect(plain.map((c) => c.id)).toEqual(["pages", "sources", "locations", "devices", "events"]);
    expect(plain[0]?.tabs.map((t) => t.by)).toEqual(["page", "entry_page", "exit_page", "title"]);
    expect(cardDefs({ groups: true })[0]?.tabs.at(-1)?.by).toBe("group");
    const sources = plain[1];
    // The card opens on its first tab: Referrers.
    expect(sources?.tabs.map((t) => t.label)).toEqual(["Referrers", "Channels", "UTM"]);
    expect(sources?.fullTabs.map((t) => t.by)).toEqual([
      "referrer",
      "channel",
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_content",
      "utm_term",
    ]);
  });

  it("says when a connector never gives a list", () => {
    const caps: ConnectorCapabilities = {
      connectorId: "g",
      name: "GA4",
      ready: true,
      raw: null,
      totals: {
        from: "2025-10-02",
        to: "2026-11-28",
        timeZone: "America/New_York",
        breakdowns: [{ name: "pages", fields: ["page", "group"] }],
      },
    };
    const [pages] = cardDefs({ groups: false });
    const title = pages?.tabs.find((t) => t.by === "title");
    const page = pages?.tabs[0];
    if (!title || !page) throw new Error("no tabs");
    expect(tabUnavailable(caps, title, "Google Analytics 4")).toBe(
      "Google Analytics 4 doesn't give page titles.",
    );
    expect(tabUnavailable(caps, page, "Google Analytics 4")).toBeNull();
  });
});

describe("the tab a card opens on", () => {
  const sources = cardDefs({ groups: false })[1] as CardDef;
  const pages = cardDefs({ groups: false })[0] as CardDef;
  const caps = {
    connectorId: "c",
    name: "GA4",
    ready: true,
    raw: { from: "2026-11-24", to: "2026-12-05", breakdowns: ["referrer", "channel"], steps: [] },
    totals: {
      from: "2025-10-02",
      to: "2026-12-07",
      timeZone: "America/New_York",
      breakdowns: [{ name: "traffic", fields: ["channel", "utm_source"] }],
    },
  };
  it("opens Sources on Channels when referrers are missing for most days", () => {
    const allTime = {
      days: "mixed" as const,
      visits: 1,
      parts: [
        { days: "totals" as const, start: "2025-10-02", end: "2026-11-23" },
        { days: "raw" as const, start: "2026-11-24", end: "2026-12-05" },
        { days: "totals" as const, start: "2026-12-06", end: "2026-12-07" },
      ],
    };
    expect(listableShare(caps, allTime, "referrer")).toBeCloseTo(12 / 432, 3);
    expect(openingTab(sources, caps, allTime)).toBe("channel");
    // Mostly raw days: Referrers first, as for every source.
    const week = {
      days: "mixed" as const,
      visits: 1,
      parts: [
        { days: "raw" as const, start: "2026-11-24", end: "2026-12-05" },
        { days: "totals" as const, start: "2026-12-06", end: "2026-12-07" },
      ],
    };
    expect(openingTab(sources, caps, week)).toBe("referrer");
    expect(openingTab(sources, caps, { days: "totals", visits: 1 })).toBe("channel");
    expect(openingTab(sources, caps, { days: "raw", visits: 1 })).toBe("referrer");
    // Unknown yet (no overview): its first tab. Other cards: their first tab.
    expect(openingTab(sources, caps, undefined)).toBe("referrer");
    expect(openingTab(pages, caps, allTime)).toBe("page");
  });
});

describe("rows", () => {
  const both = { raw: {}, totals: {} } as unknown as ConnectorCapabilities;
  const rawOnly = { raw: {}, totals: null } as unknown as ConnectorCapabilities;
  const basis = (days: "raw" | "totals" | "mixed", visits: number | null) => ({ days, visits });

  it("ranks and shows events for events lists, at once", () => {
    expect(listMetric("event", both, undefined)).toBe("events");
    expect(listMetric("event", both, basis("totals", 10))).toBe("events");
  });

  it("ranks by visitors on raw days; a raw-only connector doesn't wait", () => {
    expect(listMetric("page", rawOnly, undefined)).toBe("visitors");
    expect(listMetric("page", undefined, undefined, true)).toBe("visitors");
    expect(listMetric("page", both, basis("raw", 6))).toBe("visitors");
  });

  it("waits for the overview when the days could be totals", () => {
    expect(listMetric("page", both, undefined)).toBeNull();
    expect(listMetric("page", undefined, undefined)).toBeNull();
  });

  // Stored daily totals as a GA4 connector has them, in the API's order.
  const ga4 = {
    raw: {},
    totals: {
      breakdowns: [
        { name: "pages", fields: ["page", "group"], numbers: ["visitors", "visits", "pageviews"] },
        { name: "entry pages", fields: ["entry_page"], numbers: ["visitors", "visits"] },
        {
          name: "traffic sources",
          fields: ["channel", "utm_source", "utm_medium", "utm_campaign"],
          numbers: ["visitors", "visits"],
        },
        {
          name: "places",
          fields: ["country", "region", "city"],
          numbers: ["visitors", "visits", "pageviews"],
        },
        { name: "events", fields: ["event"], numbers: ["visitors", "events"] },
        {
          name: "page split",
          fields: ["page", "group", "channel", "country", "device"],
          numbers: ["visits", "pageviews", "events"],
        },
      ],
    },
  } as unknown as ConnectorCapabilities;

  it("ranks totals and mixed days by views, which every row has (visits of one page key can be a range)", () => {
    for (const days of ["totals", "mixed"] as const) {
      // Whatever the overview's visits: a page row's visits can be a range anyway.
      expect(listMetric("page", ga4, basis(days, 50))).toBe("pageviews");
      expect(listMetric("page", ga4, basis(days, null))).toBe("pageviews");
      expect(listMetric("group", ga4, basis(days, 50))).toBe("pageviews");
      expect(listMetric("country", ga4, basis(days, 50))).toBe("pageviews");
    }
  });

  it("ranks by visits where the daily totals have no views (sources, entry pages)", () => {
    expect(listMetric("channel", ga4, basis("totals", 50))).toBe("visits");
    expect(listMetric("utm_source", ga4, basis("mixed", 50))).toBe("visits");
    expect(listMetric("entry_page", ga4, basis("totals", null))).toBe("visits");
  });

  it("under a page or group filter, ranks by the views of the totals that answer (the page split)", () => {
    // Channels of a group: the page split answers, whose visits are a range per row.
    expect(listMetric("channel", ga4, basis("totals", 50), false, ["group"])).toBe("pageviews");
    expect(listMetric("device", ga4, basis("totals", 50), false, ["page"])).toBe("pageviews");
    expect(listMetric("channel", ga4, basis("totals", 50), false, ["utm_source"])).toBe("visits");
  });

  it("ranks by views when the capabilities don't say what the totals have", () => {
    expect(listMetric("channel", both, basis("totals", 50))).toBe("pageviews");
    expect(listMetric("page", undefined, basis("mixed", 50))).toBe("pageviews");
  });

  it("reads the filtered fields from a stats query", () => {
    const p = new URLSearchParams("connector=c&range=30d");
    expect(filterFieldsOf(p)).toEqual([]);
    p.append("filter", "group=g1,g2");
    p.append("filter", "!country=US");
    p.set("filters", JSON.stringify([{ field: "page", values: ["/a,b"] }]));
    expect(filterFieldsOf(p)).toEqual(["group", "country", "page"]);
    expect(filterFieldsOf(new URLSearchParams("filters=nope"))).toEqual([]);
    expect(filterFieldsOf(null)).toEqual([]);
  });

  it("asks lists without the compared period", () => {
    const params = (extra: Record<string, string>) =>
      new URLSearchParams({ connector: "c", range: "30d", compare: "previous", ...extra });
    const p = listParams(params, { by: "page" });
    expect(p?.get("compare")).toBeNull();
    expect(p?.get("by")).toBe("page");
    expect(p?.get("range")).toBe("30d");
    expect(listParams(() => null, { by: "page" })).toBeNull();
  });

  it("asks the API for the number's order, biggest first", () => {
    expect(metricOrder("pageviews")).toEqual({ sort: "pageviews", dir: "desc" });
    expect(metricOrder("visits")).toEqual({ sort: "visits", dir: "desc" });
    expect(metricOrder("events")).toEqual({ sort: "events", dir: "desc" });
  });

  it("links page rows to the site, nothing else", () => {
    expect(pageHref("page", "/blog", "example.com")).toBe("https://example.com/blog");
    expect(pageHref("entry_page", "/", "https://site.com/")).toBe("https://site.com/");
    expect(pageHref("title", "/blog", "site.com")).toBeUndefined();
    expect(pageHref("page", "/blog", undefined)).toBeUndefined();
    expect(pageHref("page", null, "site.com")).toBeUndefined();
    // A page on another hostname of the site keeps its hostname in its name.
    expect(pageHref("page", "docs.example.com/help", "example.com")).toBe(
      "https://docs.example.com/help",
    );
    expect(pageHref("page", "(not set)", "example.com")).toBeUndefined();
  });

  it("filters by a row's value; an Unknown or (none) row by the empty value", () => {
    expect(rowFilter("country", "US")).toEqual({ field: "country", value: "US" });
    expect(rowFilter("browser", null)).toEqual({ field: "browser", value: "" });
    expect(rowFilter("referrer", "")).toEqual({ field: "referrer", value: "" });
    // The chip and the picker's ticked row read as the row does.
    expect(filterValueName("referrer", "")).toBe("(none)");
    expect(filterValueName("country", "")).toBe("Unknown");
    expect(filterLabel("country", "United States")).toBe("Filter by Country: United States");
  });

  it("names filter chips, countries by name, with is not", () => {
    expect(
      chipsOf(
        [
          { field: "country", values: ["US", "IN"] },
          { field: "page", values: ["/blog"] },
          { field: "device", values: ["tablet"], not: true },
        ] as PageFilter[],
        (f) => FIELD_LABEL[f],
        (f, v) => filterValueName(f, v, "en"),
      ),
    ).toEqual([
      { id: "country", field: "Country", values: ["United States", "India"] },
      { id: "page", field: "Page", values: ["/blog"] },
      { id: "device", field: "Device", values: ["tablet"], not: true },
    ]);
  });
});

describe("Full list", () => {
  it("puts the main column first and leaves out columns no row has", () => {
    const rows = [nums({ bounceRate: 50, entries: 3 }), nums({ bounceRate: null, entries: 1 })];
    expect(fullColumns("page", "visitors", rows).map((c) => c.id)).toEqual([
      "visitors",
      "visits",
      "pageviews",
      "entries",
      "bounceRate",
    ]);
    expect(fullColumns("page", "visits", []).map((c) => c.id)).toEqual([
      "visits",
      "visitors",
      "pageviews",
      "entries",
      "exits",
      "bounceRate",
      "avgVisitDuration",
      "engagementRate",
    ]);
    expect(fullColumns("event", "events", [nums({ events: 5 })])[0]).toMatchObject({
      id: "events",
      main: true,
    });
    const columns = fullColumns("country", "visitors", rows);
    expect(columns.some((c) => c.id === "entries")).toBe(false);
    expect(rowValues(nums({ bounceRate: null }), columns)).toEqual({
      visitors: 10,
      visits: 12,
      pageviews: 20,
      bounceRate: null,
    });
  });

  it("shows four columns until the person picks more", () => {
    const columns = fullColumns("page", "visitors", []);
    expect(defaultHidden(columns)).toEqual([
      "exits",
      "bounceRate",
      "avgVisitDuration",
      "engagementRate",
    ]);
  });

  it("keeps loaded rows and stops on a failed next page until Retry", () => {
    const error = new Error("502");
    const q = {
      hasNextPage: true,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      error: null,
    };
    expect(nextPageState(q)).toEqual({ hasMore: true, loadingMore: false, moreError: undefined });
    expect(nextPageState({ ...q, isFetchNextPageError: true, error })).toEqual({
      hasMore: true,
      loadingMore: false,
      moreError: error,
    });
    // Retry: loading again, the old error not shown meanwhile.
    expect(
      nextPageState({ ...q, isFetchingNextPage: true, isFetchNextPageError: true, error }),
    ).toEqual({ hasMore: true, loadingMore: true, moreError: undefined });
    // A first page that failed isn't a next-page failure.
    expect(nextPageState({ ...q, hasNextPage: false, error }).moreError).toBeUndefined();
  });

  it("sends a picked sort to the API, the name as value", () => {
    expect(apiSort({ by: "visits", dir: "desc" })).toEqual({ sort: "visits", dir: "desc" });
    expect(apiSort({ by: "name", dir: "asc" })).toEqual({ sort: "value", dir: "asc" });
    expect(apiSort({ by: "bounceRate", dir: "desc" })).toEqual({ sort: "bounceRate", dir: "desc" });
  });
});

describe("Quick glance", () => {
  const overview: OverviewAnswer = {
    meta,
    current: {
      visitors: 121_133,
      visits: 147_604,
      pageviews: 277_730,
      bounceRate: 66.53,
      avgVisitDuration: 90,
      events: 36_628,
      keyEvents: null,
    },
    previous: {
      visitors: 128_000,
      visits: 155_000,
      pageviews: 319_000,
      bounceRate: 67,
      avgVisitDuration: 88,
      events: 30_000,
    },
    change: { visitors: -5.7, bounceRate: -0.6 },
  };
  const overTime: OverTimeAnswer = {
    meta,
    step: "day",
    points: [
      {
        time: "2026-11-01T00:00",
        current: { visitors: 4000, visits: 5000, pageviews: 9000 },
        previousTime: "2026-10-02T00:00",
        previous: { visitors: 4100, visits: 5100, pageviews: 9100 },
      },
    ],
  };

  it("has five tiles, and key events (else events) as a sixth", () => {
    expect(glanceKeys(overview.current)).toEqual([
      "visitors",
      "visits",
      "pageviews",
      "bounceRate",
      "avgVisitDuration",
      "events",
    ]);
    expect(glanceKeys({ ...overview.current, keyEvents: 12 }).at(-1)).toBe("keyEvents");
    expect(glanceKeys({ visitors: 1, visits: 1, pageviews: 1 })).toHaveLength(5);
  });

  it("writes the tiles and both series", () => {
    const [visitors, , , bounce, duration] = glanceMetrics(overview, overTime, "previous");
    expect(visitors).toMatchObject({
      value: "121,133",
      earlier: "128,000",
      change: -5.7,
      better: "up",
      current: [{ time: "2026-11-01T00:00", value: 4000 }],
      earlierSeries: [{ time: "2026-10-02T00:00", value: 4100 }],
    });
    expect(bounce).toMatchObject({ value: "66.5%", better: "down", change: -0.6 });
    expect(duration?.value).toBe("1m 30s");
  });

  it("marks a step still going on (incomplete) fresh, In progress; never a blank one", () => {
    const chart: OverTimeAnswer = {
      ...overTime,
      points: [
        {
          time: "2026-11-01T00:00",
          current: { visitors: 40, visits: 50, pageviews: 90 },
        },
        {
          time: "2026-11-02T00:00",
          current: { visitors: 4, visits: null, pageviews: 9 },
          previous: { visitors: 30, visits: 40, pageviews: 80 },
          incomplete: true,
        },
      ],
    };
    const [visitors, visits] = glanceMetrics(overview, chart, "previous");
    expect(visitors?.freshLabel).toBe("In progress");
    expect(visitors?.current).toEqual([
      { time: "2026-11-01T00:00", value: 40 },
      { time: "2026-11-02T00:00", value: 4, fresh: true },
    ]);
    // A step without a number is not drawn, so it is never fresh.
    expect(visits?.current[1]?.value).toBeNull();
    expect(visits?.current[1]?.fresh).toBeUndefined();
    // The compared period is finished: never fresh.
    expect(visitors?.earlierSeries.some((p) => p.fresh)).toBe(false);
  });

  it("says in the visitors and visits tooltips when GA4 counted a chart's weeks a little earlier", () => {
    // A page group's running week, GA4's count of 10:00 (Kolkata) read at 12:00.
    const weeks: OverTimeAnswer = {
      ...overTime,
      meta: { ...meta, countedAt: "2026-11-02T04:30:00.000Z" },
    };
    const counted = "Counted by GA4 at 10:00.";
    const [visitors, visits, pageviews] = glanceMetrics(overview, weeks, "previous");
    expect(visitors).toMatchObject({ note: counted, countedAt: "2026-11-02T04:30:00.000Z" });
    expect(visits?.note).toBe(counted);
    expect(pageviews?.note).toBeUndefined();
    // The range counted later than the steps: the older time, once.
    const both = { ...overview, meta: { ...meta, countedAt: "2026-11-02T05:30:00.000Z" } };
    expect(glanceMetrics(both, weeks, "previous")[0]?.note).toBe(counted);
    // Counted now: nothing to say.
    expect(glanceMetrics(overview, overTime, "previous")[0]?.note).toBeUndefined();
  });

  it("has no earlier value, chip or line with Nothing", () => {
    const [visitors] = glanceMetrics(
      { ...overview, previous: undefined, change: undefined },
      overTime,
      "none",
    );
    expect(visitors).toMatchObject({ earlier: null, change: null, earlierSeries: [] });
  });

  it('compares with "—" and one note when the compared period is before the first day', () => {
    const none = {
      ...overview,
      meta: {
        ...meta,
        previous: { start: "2024-07-27", end: "2025-10-01", noData: true },
        notes: ["No data before 2 Oct 2025 to compare with.", "Other note."],
      },
      previous: { visitors: null, visits: null, pageviews: null, bounceRate: null },
      change: { visitors: null, pageviews: null },
    };
    const [visitors, , pageviews] = glanceMetrics(none, undefined, "previous");
    expect(visitors).toMatchObject({ earlier: "—", change: null });
    expect(pageviews).toMatchObject({ earlier: "—", change: null });
    expect(noEarlierNote(none)).toBe("No data before 2 Oct 2025 to compare with.");
    // A compared period with data (a real 0 too) says nothing.
    expect(noEarlierNote(overview)).toBeNull();
  });

  it("shows nothing (no 'vs —') when another tool's numbers are withheld", () => {
    // Another tool that doesn't have all of the window: no compared numbers.
    const withheld: OverviewAnswer = {
      ...overview,
      meta: { ...meta, previous: { start: "2026-11-01", end: "2026-11-30", noData: true } },
      previous: { visitors: null, visits: null, pageviews: null, bounceRate: null },
      change: { visitors: null, pageviews: null, bounceRate: null },
    };
    const tiles = glanceMetrics(withheld, undefined, "connector:abc");
    expect(tiles.every((t) => t.earlier === null && t.change === null)).toBe(true);
    expect(tiles.every((t) => t.note === undefined && t.sub === undefined)).toBe(true);
    // A tool's number beside a range of visitors: nothing either.
    const ranged = glanceMetrics(
      { ...overview, previous: { visitors: null, visitorsAtLeast: 100, visits: 1, pageviews: 1 } },
      undefined,
      "connector:abc",
    );
    expect(ranged[0]).toMatchObject({ earlier: null, change: null });
    // A tool's number that is in: "vs" as usual.
    expect(glanceMetrics(overview, undefined, "connector:abc")[0]).toMatchObject({
      earlier: "128,000",
      change: -5.7,
    });
    // Periods keep "vs —".
    expect(glanceMetrics(withheld, undefined, "previous")[0]).toMatchObject({ earlier: "—" });
  });

  it("gives a step where two time zones' days meet one tooltip line, said once for both tools", () => {
    const tool: OverviewAnswer = {
      ...overview,
      meta: { ...meta, previous: { start: "2026-11-01", end: "2026-11-30" } },
    };
    const seam = {
      from: "2026-11-01T04:00:00.000Z",
      to: "2026-11-30T18:30:00.000Z",
      fromTimeZone: "America/New_York",
      toTimeZone: "Asia/Kolkata",
    };
    const n = { visitors: 5, visits: 5, pageviews: 9 };
    const none = { visitors: null, visits: null, pageviews: null };
    const chart: OverTimeAnswer = {
      meta: { ...meta, previous: { start: "2026-11-01", end: "2026-11-30" } },
      step: "month",
      points: [
        { time: "2026-11-01T00:00", current: n, previous: n, seam },
        { time: "2026-12-01T00:00", current: none, previous: none, seam },
      ],
    };
    const [visitors] = glanceMetrics(tool, chart, "connector:abc");
    const span = "1 Nov, New York time \u2013 30 Nov, Kolkata time";
    const why = "Not a whole month here: New York days and Kolkata days meet.";
    expect(visitors?.current.map((p) => p.note)).toEqual([span, why]);
    // The other tool counted the same instants: the same line (shown once).
    expect(visitors?.earlierSeries.map((p) => p.note)).toEqual([span, why]);
  });

  it("gives a blank step a left-out part cuts the page's own words for it", () => {
    const none = { visitors: null, visits: null, pageviews: null };
    const chart: OverTimeAnswer = {
      meta: {
        ...meta,
        unavailable: [
          { start: "2026-11-10", end: "2026-11-19", reason: "No referrers on these days." },
        ],
      },
      step: "week",
      points: [
        { time: "2026-11-02T00:00", current: { visitors: 5, visits: 5, pageviews: 9 } },
        { time: "2026-11-09T00:00", current: none },
        { time: "2026-11-23T00:00", current: none },
      ],
    };
    const [visitors] = glanceMetrics(overview, chart, "none");
    expect(visitors?.current.map((p) => p.note)).toEqual([
      undefined,
      "No referrers on these days.",
      undefined,
    ]);
  });

  it("gives the key events tile steadyTiles adds no '— vs —' against another tool", () => {
    // GA4's current numbers are all unavailable; key events aren't in the answer.
    const empty: OverviewAnswer = {
      ...overview,
      meta: { ...meta, previous: { start: "2026-11-01", end: "2026-11-02", noData: true } },
      current: { visitors: null, visits: null, pageviews: null, bounceRate: null },
      previous: { visitors: null, visits: null, pageviews: null, bounceRate: null },
      change: { visitors: null, pageviews: null, bounceRate: null },
    };
    const numbers = connectorNumbers({
      connectorId: "c",
      name: "GA4",
      ready: true,
      totals: { numbers: ["visitors", "keyEvents"], breakdowns: [] },
    } as unknown as ConnectorCapabilities);
    const steady = (compare: Compare) =>
      steadyTiles(glanceMetrics(empty, undefined, compare), {
        numbers,
        filtered: false,
        compareOn: placeholderCompared(compare, empty.previous),
      });
    const tool = steady("connector:abc");
    expect(tool.map((t) => t.id)).toContain("keyEvents");
    expect(tool.every((t) => t.earlier === null && t.change === null)).toBe(true);
    // A period comparison keeps "vs —" on the added tile, as on the others.
    expect(steady("previous").find((t) => t.id === "keyEvents")?.earlier).toBe("—");
    expect(placeholderCompared("none", empty.previous)).toBe(false);
  });

  it("shows a period GA4 hasn't sent yet as — against the earlier one, with no chip", () => {
    const late: OverviewAnswer = {
      meta: { ...meta, notInYet: "GA4 hasn't sent today's numbers yet." },
      current: { visitors: null, visits: null, pageviews: null, bounceRate: null, keyEvents: null },
      previous: { visitors: 3452, visits: 4000, pageviews: 9000, bounceRate: 60, keyEvents: 87 },
      change: { visitors: null, keyEvents: null },
    };
    const tiles = glanceMetrics(late, undefined, "previous");
    expect(tiles.map((t) => t.id)).toEqual([
      "visitors",
      "visits",
      "pageviews",
      "bounceRate",
      "avgVisitDuration",
      "keyEvents",
    ]);
    expect(tiles[0]).toMatchObject({ value: null, earlier: "3,452", change: null });
    expect(tiles.at(-1)).toMatchObject({ value: null, earlier: "87", change: null });
  });

  it("shows visitors on totals days as a range, with no chip", () => {
    const totals = {
      ...overview,
      current: {
        ...overview.current,
        visitors: null,
        visitorsAtLeast: 30_223,
        visitorsAtMost: 125_028,
      },
    };
    expect(visitorsEstimated(totals.current)).toBe(true);
    expect(visitorsEstimated(overview.current)).toBe(false);
    const [visitors, , , bounce] = glanceMetrics(totals, undefined, "previous");
    expect(visitors).toMatchObject({ value: "30.2K–125K", change: null, current: [] });
    // The other tiles keep their chips.
    expect(bounce?.change).toBe(-0.6);
  });

  it("never draws a step without an exact number, and says how many in one sentence", () => {
    const weeks: OverTimeAnswer = {
      meta,
      step: "week",
      points: [
        { time: "2026-11-02T00:00", current: { visitors: 50, visits: 60, pageviews: 90 } },
        {
          time: "2026-11-09T00:00",
          current: {
            visitors: null,
            visitorsAtLeast: 30,
            visitorsAtMost: 70,
            visits: 80,
            pageviews: 99,
          },
        },
        {
          time: "2026-11-16T00:00",
          current: {
            visitors: null,
            visitorsAtLeast: 20,
            visitorsAtMost: null,
            visits: null,
            visitsAtLeast: 8,
            pageviews: 9,
          },
        },
      ],
    };
    const [visitors, visits] = glanceMetrics(overview, weeks, "none");
    // No band, no bar: a step without an exact number is a gap.
    expect(visitors?.current).toEqual([
      { time: "2026-11-02T00:00", value: 50 },
      { time: "2026-11-09T00:00", value: null },
      { time: "2026-11-16T00:00", value: null },
    ]);
    expect(visits?.current[2]).toEqual({ time: "2026-11-16T00:00", value: null });
    expect(rangeStepsNote(weeks)).toBe(
      "Visitors for 2 weeks aren't shown: there's no exact count for them.",
    );
    expect(rangeStepsNote(weeks, "visits")).toBe(
      "Visits for 1 week isn't shown: there's no exact count for them.",
    );
    const compared: OverTimeAnswer = {
      ...weeks,
      points: weeks.points.map((p, i) => ({
        ...p,
        previousTime: `2026-10-${String(5 + i * 7).padStart(2, "0")}T00:00`,
        previous: {
          visitors: null,
          visitorsAtLeast: 10 + i,
          visitorsAtMost: 40,
          visits: 5,
          pageviews: 6,
        },
      })),
    };
    const [earlierVisitors] = glanceMetrics(overview, compared, "previous");
    expect(earlierVisitors?.earlierSeries[0]).toEqual({ time: "2026-10-05T00:00", value: null });
    expect(rangeStepsNote(compared)).toBe(
      "Visitors for 2 weeks and 3 earlier weeks aren't shown: there's no exact count for them.",
    );
    expect(rangeStepsNote(overTime)).toBeNull();
    expect(rangeStepsNote(undefined)).toBeNull();
  });

  it("never compares a range with an exact number: no chip, and vs —", () => {
    const bound = {
      ...overview,
      current: {
        ...overview.current,
        visitors: null,
        visitorsAtLeast: 14_600,
        visitorsAtMost: null,
      },
      previous: { ...overview.previous, visitors: 52_304 } as StatsNumbers,
      change: { visitors: null, pageviews: 3 },
    };
    const [visitors, , pageviews] = glanceMetrics(bound, undefined, "previous");
    expect(visitors).toMatchObject({ value: "at least 14.6K", earlier: "—", change: null });
    // Exact numbers on both sides keep their comparison.
    expect(pageviews).toMatchObject({ earlier: "319,000", change: 3 });
    // The other way round too: an exact number now, a range before.
    const before = {
      ...overview,
      previous: {
        ...overview.previous,
        visits: null,
        visitsAtLeast: 4,
        visitsAtMost: 6,
      } as StatsNumbers,
      change: { visits: 12 },
    };
    const [, visits] = glanceMetrics(before, undefined, "previous");
    expect(visits).toMatchObject({ value: "147,604", earlier: "—", change: null });
  });

  it("says once when GA4 can't count a group's visitors, and why bounce rate is —", () => {
    const note =
      "visitors for 2026-11-08 to 2026-12-07 is null: the connector could not give its own number for this range just now (GA4 can't count visitors for a group this large (over about 4,000 listed pages): the page filter is too long …), so visitorsAtLeast and visitorsAtMost give the range the stored days allow.";
    const large = {
      ...overview,
      meta: { ...meta, notes: [note] },
      current: {
        ...overview.current,
        visitors: null,
        visitorsAtLeast: 10,
        visits: null,
        visitsAtLeast: 4,
        bounceRate: null,
        avgVisitDuration: null,
      },
    };
    expect(groupTooLarge(large.meta)).toBe(
      "GA4 can't count visitors for a group this large (over about 4,000 listed pages).",
    );
    const [visitors, visits, , bounce, duration] = glanceMetrics(large, undefined, "previous", {
      tooLarge: true,
      perPageHint: true,
    });
    expect(visitors).toMatchObject({ value: null, earlier: "—", change: null });
    expect(visits).toMatchObject({ value: null, earlier: "—", change: null });
    expect(bounce).toMatchObject({ value: null, sub: "GA4 doesn't report this per page" });
    expect(duration?.sub).toBe("GA4 doesn't report this per page");
    expect(groupTooLarge({ notes: [] })).toBeNull();
    expect(
      groupDaysNote(undefined, {
        notes: ["x", "GA4 page-group visitors are counted per GA4 day (New York time)."],
      }),
    ).toBe("GA4 page-group visitors are counted per GA4 day (New York time).");
  });

  it("never says no visits when numbers are unavailable or pages were viewed", () => {
    const none = "No visits to this group in this range.";
    const at = (value: number | null) => ({ time: "2026-11-22T00:00", value });
    expect(glanceEmptyText({ label: "Visitors", current: [at(null), at(null)] }, 12, none)).toBe(
      "Exact visitors aren't available for this range.",
    );
    expect(glanceEmptyText({ label: "Events", current: [at(0), at(0)] }, 12, none)).toBe(
      "No events in this range.",
    );
    expect(glanceEmptyText({ label: "Visitors", current: [at(0)] }, 0, none)).toBe(none);
    expect(glanceEmptyText(undefined, 5, none)).toBe(none);
  });

  it("names the property's time zone when visitors are its whole days", () => {
    const tile =
      "Visitors cover GA4's whole days (Kolkata time), as GA4 couldn't count your exact hours just now.";
    const chart =
      "Visitors of 3 chart steps cover GA4's whole days (Los Angeles time), as GA4 couldn't count your exact hours just now.";
    expect(wholeDaysNote({ notes: ["x", tile] }, { notes: [chart] })).toBe(tile);
    expect(wholeDaysNote(undefined, { notes: ["x", chart] })).toBe(chart);
    expect(wholeDaysNote({ notes: ["Visitors are the connector's own number."] })).toBeNull();
  });

  it("says what the period is compared with", () => {
    expect(periodLine("Last 30 days", "previous")).toBe("Last 30 days vs the period before");
    expect(periodLine("Last 7 days", "year")).toBe("Last 7 days vs the same days last year");
    expect(periodLine("Today", "none")).toBe("Today");
    expect(earlierLabel("year")).toBe("Same days last year");
  });
});

describe("listShareTotal", () => {
  const meta = (more: Partial<OverviewAnswer["meta"]> = {}) =>
    ({
      days: "mixed",
      range: { start: "2026-11-01", end: "2026-11-30" },
      ...more,
    }) as OverviewAnswer["meta"];
  const overview = (current: Partial<OverviewAnswer["current"]>, m = meta()) =>
    ({
      meta: m,
      current: { visitors: 120_550, visits: 148_780, pageviews: 400_000, ...current },
    }) as OverviewAnswer;

  it("is the overview's total of the list's number: the tile's number, not the rows shown", () => {
    expect(listShareTotal("visitors", overview({}), meta())).toBe(120_550);
    expect(listShareTotal("visits", overview({}), meta())).toBe(148_780);
    expect(listShareTotal("pageviews", overview({}), meta())).toBe(400_000);
    expect(listShareTotal("events", overview({ events: 42 }), meta())).toBe(42);
  });

  it("is null (no shares) when the total isn't known or exact", () => {
    expect(listShareTotal("visits", undefined, meta())).toBeNull();
    expect(listShareTotal("visits", overview({}), undefined)).toBeNull();
    expect(listShareTotal("visits", overview({ visits: null }), meta())).toBeNull();
    expect(listShareTotal("visitors", overview({ visitors: 0 }), meta())).toBeNull();
    expect(listShareTotal("events", overview({}), meta())).toBeNull();
  });

  it("is null when the overview counts other days than the list", () => {
    // The last range's overview, still shown while the new one loads.
    const before = meta({ range: { start: "2026-10-01", end: "2026-10-31" } });
    expect(listShareTotal("visits", overview({}, before), meta())).toBeNull();
    expect(listShareTotal("visits", overview({}, meta({ days: "totals" })), meta())).toBeNull();
    // The list leaves out days the overview counts (a list the totals can't give).
    const gone = [{ start: "2026-11-01", end: "2026-11-20", reason: "Only daily totals." }];
    expect(listShareTotal("visits", overview({}), meta({ unavailable: gone }))).toBeNull();
    expect(
      listShareTotal(
        "visits",
        overview({}, meta({ unavailable: gone })),
        meta({ unavailable: gone }),
      ),
    ).toBe(148_780);
  });

  it("is null when the list counts other hours of the same days (GA4's whole days)", () => {
    // Today in India: the tile counts the project's day, the list GA4's whole
    // New York day (a breakdown kept per day only). Shares would pass 100%.
    const tile = meta({
      days: "totals",
      range: {
        start: "2026-12-07",
        end: "2026-12-07",
        from: "2026-12-06T18:30:00.000Z",
        to: "2026-12-07T18:30:00.000Z",
      },
    });
    const list = meta({
      days: "totals",
      range: {
        start: "2026-12-07",
        end: "2026-12-07",
        from: "2026-12-07T05:00:00.000Z",
        to: "2026-12-08T05:00:00.000Z",
      },
    });
    expect(listShareTotal("pageviews", overview({}, tile), list)).toBeNull();
    expect(listShareTotal("pageviews", overview({}, tile), tile)).toBe(400_000);
    // A mixed range: the same range, but a totals part read as whole days.
    const part = (to: string) =>
      meta({
        range: { start: "2026-12-01", end: "2026-12-07", from: "a", to: "b" },
        parts: [
          { days: "raw", start: "2026-12-01", end: "2026-12-06", from: "a", to: "c" },
          { days: "totals", start: "2026-12-06", end: "2026-12-07", from: "c", to },
        ],
      });
    expect(listShareTotal("pageviews", overview({}, part("b")), part("d"))).toBeNull();
    expect(listShareTotal("pageviews", overview({}, part("b")), part("b"))).toBe(400_000);
  });

  it("ignores the compared period's left-out days (lists don't ask for it)", () => {
    const compared = [{ start: "2026-10-01", end: "2026-10-31", reason: "Compared period: …" }];
    expect(listShareTotal("visits", overview({}, meta({ unavailable: compared })), meta())).toBe(
      148_780,
    );
  });
});

describe("the period line and legend compared with another tool", () => {
  it("names the tool", () => {
    expect(periodLine("Last 7 days", "connector:abc", "GA4")).toBe("Last 7 days vs GA4");
    expect(earlierLabel("connector:abc", "GA4")).toBe("GA4");
    expect(earlierLabel("previous")).toBe("Period before");
  });
});
