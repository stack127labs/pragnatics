// The ad page's other numbers (meta.metrics): how each unit is written, More
// numbers, and the Pages table's columns and their saved choice.
import { describe, expect, it } from "vitest";
import {
  type AdsMetricMeta,
  type AdsNumbers,
  type AdsPageRow,
  averagedHint,
  COLUMNS_KEY,
  defaultPageColumns,
  footNotes,
  incompleteNote,
  mergeMetrics,
  metricText,
  moreMetrics,
  pageColumnOptions,
  pageRowCells,
  pendingNote,
  readPageColumns,
  savePageColumns,
  shownPageColumns,
  togglePageColumn,
} from "./ads-page.ts";

const def = (
  key: string,
  unit: AdsMetricMeta["unit"],
  combine: AdsMetricMeta["combine"],
  averaged: string[] = [],
): AdsMetricMeta => ({
  key,
  label: key.toUpperCase(),
  unit,
  combine,
  description: `${key} means this.`,
  connectors: ["c1"],
  averaged,
});

const CPM = def("cpm", "money", "derived");
const VIEW = def("viewability", "percent", "derived", ["c1"]);
const SESSIONS = def("sessions", "count", "sum");
const ADJ = def("adjustments", "money", "sum");
const PFR = def("paid_fill_rate", "percent", "weighted", ["c1"]);
const TIME = def("active_view_time", "seconds", "weighted", ["c1"]);
const IPS = def("impressions_per_session", "ratio", "derived");
const UNFILLED = def("unfilled_impressions", "count", "sum");
const USERS = def("abr_detected_users", "count", "single");
const SCORE = def("raptive_cpm_score", "score", "latest");
const MGID_VIS = def("mgid_visibility_rate", "unknown", "weighted", ["c1"]);
const AUCTION = def("auction_cpm", "money", "weighted", ["c1"]);

const numbers = (metrics: Record<string, number | string>): AdsNumbers => ({
  revenue: "10",
  impressions: 1000,
  clicks: null,
  networkPageviews: 500,
  rpm: 20,
  pageviews: null,
  pragnaticsRpm: null,
  metrics,
});

describe("metric units", () => {
  it("writes each unit as people read it", () => {
    expect(metricText("money", "1234.5678", "USD")).toBe("$1,234.57");
    expect(metricText("money", 2.3456, "USD")).toBe("$2.35");
    expect(metricText("money", "-3.5", "EUR")).toBe("-€3.50");
    expect(metricText("percent", 72.4123, "USD")).toBe("72.41%");
    expect(metricText("percent", 100, "USD")).toBe("100%");
    expect(metricText("ratio", 3.4667, null)).toBe("3.47");
    expect(metricText("ratio", 2, null)).toBe("2");
    expect(metricText("seconds", 12.345, null)).toBe("12.3 s");
    expect(metricText("count", 1234567, null)).toBe("1,234,567");
    expect(metricText("count", undefined, null)).toBeNull();
    // Money rates come as exact text too.
    expect(metricText("money", "4.123456789", "USD")).toBe("$4.12");
    expect(metricText("score", 1.2345, "USD")).toBe("1.23");
    // As the network gives it: no "%", no scaling.
    expect(metricText("unknown", 0.72345678, "USD")).toBe("0.7235");
    expect(metricText("unknown", 72.5, "USD")).toBe("72.5");
    expect(metricText("percent", null, null)).toBeNull();
  });
  it("says quietly when a number is a network's own average", () => {
    expect(averagedHint(PFR)).toBe("This is the network's own number, averaged.");
    expect(averagedHint(VIEW)).toBe("This is the network's own number, averaged.");
    expect(averagedHint({ ...VIEW, connectors: ["c1", "c2"] })).toBe(
      "Part of it is a network's own number, averaged.",
    );
    expect(averagedHint(CPM)).toBeNull();
    expect(averagedHint(SESSIONS)).toBeNull();
  });
});

describe("More numbers", () => {
  const range = { start: "2026-11-01", end: "2026-11-03", noData: false };
  const previousRange = { start: "2026-10-30", end: "2026-11-01", noData: false };
  const input = {
    currency: "USD",
    previousCurrency: "USD",
    totals: numbers({ cpm: 4.5, viewability: 70, sessions: 300, adjustments: "-1.20" }),
    previous: numbers({ cpm: 4.5 / 1.1, viewability: 68.5, sessions: 400, adjustments: "2" }),
    days: [
      { date: "2026-11-01", fresh: false, ...numbers({ cpm: 4 }) },
      { date: "2026-11-02", fresh: true, ...numbers({}) },
    ],
    previousDays: [
      { date: "2026-10-30", fresh: false, ...numbers({ cpm: 3 }) },
      { date: "2026-10-31", fresh: false, ...numbers({ cpm: 5 }) },
    ],
    range,
    previousRange,
  };

  it("puts rates first, then totals, each in the API's order", () => {
    const m = moreMetrics(input, [SESSIONS, CPM, ADJ, VIEW, PFR], "previous");
    expect(m.map((x) => [x.id, x.group])).toEqual([
      ["cpm", "rates"],
      ["viewability", "rates"],
      ["paid_fill_rate", "rates"],
      ["sessions", "totals"],
      ["adjustments", "totals"],
    ]);
  });

  it("writes values and changes: percents in points, a missing one as none", () => {
    const [cpm, view, pfr, sessions, adj] = moreMetrics(
      input,
      [CPM, VIEW, PFR, SESSIONS, ADJ],
      "previous",
    );
    expect(cpm?.value).toBe("$4.50");
    expect(cpm?.change).toBeCloseTo(10, 0);
    expect(view?.value).toBe("70%");
    expect(view?.change).toBeCloseTo(1.5);
    expect(view?.changeLabel).toBe("1.5 pt");
    expect(view?.averaged).toBe(true);
    expect(view?.title).toContain("averaged");
    expect(pfr?.value).toBeNull();
    expect(pfr?.change).toBeNull();
    expect(sessions?.value).toBe("300");
    expect(sessions?.earlier).toBe("400");
    expect(sessions?.change).toBe(-25);
    expect(adj?.value).toBe("-$1.20");
    // 2 to -1.20 is down 160%, and -19.04 to -32.01 is down too.
    expect(adj?.change).toBeCloseTo(-160);
    const [worse] = moreMetrics(
      {
        ...input,
        totals: numbers({ adjustments: "-32.01" }),
        previous: numbers({ adjustments: "-19.04" }),
      },
      [ADJ],
      "previous",
    );
    expect(worse?.change).toBeCloseTo(-68.1, 1);
    // Daily series: a day without the number is a gap, fresh days marked.
    expect(cpm?.current).toEqual([
      { time: "2026-11-01", value: 4 },
      { time: "2026-11-02", value: null, fresh: true },
    ]);
    expect(cpm?.earlierSeries.map((p) => p.value)).toEqual([3, 5]);
  });

  it("knows fewer is better for missed ads", () => {
    const [unfilled] = moreMetrics(
      {
        ...input,
        totals: numbers({ unfilled_impressions: 50 }),
        previous: numbers({ unfilled_impressions: 100 }),
      },
      [UNFILLED],
      "previous",
    );
    expect(unfilled?.better).toBe("down");
    expect(unfilled?.change).toBe(-50);
  });

  it("never compares money in two currencies, and shows no compare without one", () => {
    const [cpm, , sessions] = moreMetrics(
      { ...input, previousCurrency: "EUR" },
      [CPM, VIEW, SESSIONS],
      "previous",
    );
    expect(cpm?.earlier).toBe("€4.09");
    expect(cpm?.change).toBeNull();
    expect(cpm?.earlierSeries).toEqual([]);
    expect(sessions?.change).toBe(-25);
    const [none] = moreMetrics(input, [CPM], "none");
    expect(none?.earlier).toBeNull();
    expect(none?.change).toBeNull();
  });

  it("writes each unit on the chart and the axis", () => {
    const [cpm, ips, time] = moreMetrics(
      {
        ...input,
        totals: numbers({ cpm: 4.5, impressions_per_session: 3.456, active_view_time: 9 }),
      },
      [CPM, IPS, TIME],
      "none",
    );
    expect(cpm?.formatValue?.(4.5)).toBe("$4.50");
    expect(cpm?.formatAxis?.(2500)).toBe("$2.5K");
    expect(ips?.value).toBe("3.46");
    expect(time?.value).toBe("9 s");
    expect(time?.formatAxis?.(12.25)).toBe("12.3 s");
  });

  it("marks approximate values quietly, and says so in the title", () => {
    const [auction, vis, score, users] = moreMetrics(
      {
        ...input,
        totals: {
          ...numbers({
            auction_cpm: "3.456789",
            mgid_visibility_rate: 0.81,
            abr_detected_users: 40,
          }),
          approximate: ["auction_cpm", "mgid_visibility_rate"],
        },
        previous: { ...numbers({ auction_cpm: "3.1" }), approximate: ["auction_cpm"] },
      },
      [AUCTION, MGID_VIS, USERS, SCORE],
      "previous",
    );
    expect(auction?.value).toBe("$3.46");
    expect(auction?.approximate).toBe(true);
    expect(auction?.earlier).toBe("≈$3.10");
    expect(auction?.title).toContain("close, not exact");
    expect(vis?.value).toBe("0.81");
    expect(vis?.title).toContain("as the network gives it");
    expect(users?.group).toBe("totals");
    expect(users?.approximate).toBe(false);
    expect(score?.group).toBe("rates");
    expect(score?.value).toBeNull();
    // No value: never "≈".
    expect(score?.approximate).toBe(false);
  });

  it("keeps numbers seen before in their place, never adds ones no answer had", () => {
    expect(mergeMetrics([CPM, VIEW], [SESSIONS, CPM]).map((m) => m.key)).toEqual([
      "cpm",
      "viewability",
      "sessions",
    ]);
    expect(mergeMetrics([], [CPM]).map((m) => m.key)).toEqual(["cpm"]);
  });

  it("says quietly how many days are read again, once", () => {
    expect(pendingNote({ metricsPendingDays: 12 })).toBe(
      "Pragnatics is reading older days again to add the new numbers (12 days left).",
    );
    expect(pendingNote({ metricsPendingDays: 1 })).toBe(
      "Pragnatics is reading older days again to add the new numbers (1 day left).",
    );
    expect(pendingNote({ metricsPendingDays: 0 })).toBeNull();
    expect(pendingNote({})).toBeNull();
    const notes = footNotes({
      pageNotes: [
        "Pragnatics is reading older days again to add new ad metrics: 12 days in this range are not done yet, so the other metrics leave them out for now.",
        "CPM leave out Sovrn, which does not give it.",
      ],
      notes: [],
    } as unknown as Parameters<typeof footNotes>[0]);
    expect(notes).toEqual(["CPM leave out Sovrn, which does not give it."]);
  });

  it("says quietly for how many days numbers are missing", () => {
    expect(incompleteNote({ metricsIncompleteDays: 3 })).toBe(
      "Some numbers are missing for 3 days: the network didn't send them.",
    );
    expect(incompleteNote({ metricsIncompleteDays: 1 })).toBe(
      "Some numbers are missing for 1 day: the network didn't send them.",
    );
    expect(incompleteNote({ metricsIncompleteDays: 0 })).toBeNull();
    expect(incompleteNote(undefined)).toBeNull();
    // The API's longer sentence is not said twice in the foot notes.
    const notes = footNotes({
      pageNotes: [
        "For 3 days in this range the network did not give some ad metrics after several tries, so those metrics leave them out.",
      ],
      notes: [],
    } as unknown as Parameters<typeof footNotes>[0]);
    expect(notes).toEqual([]);
  });
});

describe("Pages columns", () => {
  const options = pageColumnOptions([CPM, VIEW, SESSIONS], ["mediavine"]);

  it("offers the main numbers, then each page number, sortable where the API can", () => {
    expect(options.map((c) => [c.id, c.sort])).toEqual([
      ["revenue", "revenue"],
      ["rpm", "rpm"],
      ["pragnaticsRpm", null],
      ["pageviews", null],
      ["networkPageviews", "networkPageviews"],
      ["impressions", "impressions"],
      ["cpm", "cpm"],
      ["viewability", "viewability"],
      ["sessions", "sessions"],
    ]);
    expect(options.find((c) => c.id === "viewability")?.menuLabel).toBe("VIEWABILITY · avg");
    // Clicks only with a network that gives them.
    expect(pageColumnOptions([], ["adsense"]).some((c) => c.id === "clicks")).toBe(true);
  });

  it("starts each network with its own columns", () => {
    expect(defaultPageColumns(["mediavine"])).toEqual([
      "revenue",
      "rpm",
      "pragnaticsRpm",
      "pageviews",
      "cpm",
      "viewability",
      "paid_fill_rate",
    ]);
    expect(defaultPageColumns(["sovrn"])).toEqual([
      "revenue",
      "rpm",
      "pragnaticsRpm",
      "pageviews",
      "impressions",
    ]);
    expect(defaultPageColumns(["adsense", "mediavine"])).toContain("fill_rate");
  });

  it("takes each network's columns from what the answer offers", () => {
    // Mediavine pages without CPM: its own Auction CPM in CPM's place.
    const mv = pageColumnOptions([AUCTION, VIEW, PFR], ["mediavine"]);
    expect(defaultPageColumns(["mediavine"], mv)).toEqual([
      "revenue",
      "rpm",
      "pragnaticsRpm",
      "pageviews",
      "auction_cpm",
      "viewability",
      "paid_fill_rate",
    ]);
    // With CPM, CPM; a column the answer lacks is left out.
    expect(
      defaultPageColumns(["mediavine"], pageColumnOptions([CPM, AUCTION], ["mediavine"])),
    ).toEqual(["revenue", "rpm", "pragnaticsRpm", "pageviews", "cpm"]);
    // A network without its own set: the base ones and its first page rates.
    expect(
      defaultPageColumns(["other"], pageColumnOptions([SESSIONS, CPM, VIEW, IPS], ["other"])),
    ).toEqual([
      "revenue",
      "rpm",
      "pragnaticsRpm",
      "pageviews",
      "impressions",
      "cpm",
      "viewability",
    ]);
  });

  it("shows picked columns in the chooser's order, only ones the networks give", () => {
    const shown = shownPageColumns(["sessions", "rpm", "fill_rate"], options);
    expect(shown.map((c) => c.id)).toEqual(["revenue", "rpm", "sessions"]);
    expect(togglePageColumn(["rpm"], "cpm", true)).toEqual(["rpm", "cpm"]);
    expect(togglePageColumn(["rpm", "cpm"], "rpm", false)).toEqual(["cpm"]);
    expect(togglePageColumn(["rpm"], "revenue", false)).toEqual(["rpm"]);
  });

  it("writes cells in each unit, ≥ only on what adds up", () => {
    const row: AdsPageRow = {
      ...numbers({ cpm: 4.5, viewability: 70.25, sessions: 300 }),
      page: "https://x.com/blog",
      pageKey: "/blog",
      urls: [],
      days: 3,
      atLeast: true,
    };
    const cells = pageRowCells(
      row,
      "USD",
      shownPageColumns(["cpm", "viewability", "sessions", "networkPageviews"], options),
    );
    expect(cells.revenue?.text).toBe("≥$10.00");
    expect(cells.networkPageviews?.text).toBe("≥500");
    expect(cells.cpm?.text).toBe("$4.50");
    expect(cells.viewability?.text).toBe("70.25%");
    expect(cells.sessions?.text).toBe("≥300");
    expect(cells.pageviews).toBeUndefined();
    expect(cells.cpm?.title).toBeUndefined();
  });

  it("writes approximate page values with a quiet ≈ and a title", () => {
    const opts = pageColumnOptions([AUCTION, MGID_VIS, SESSIONS], ["mediavine"]);
    const row: AdsPageRow = {
      ...numbers({ auction_cpm: "2.5", mgid_visibility_rate: 0.5, sessions: 10 }),
      approximate: ["auction_cpm"],
      page: "https://x.com/a",
      pageKey: "/a",
      urls: [],
      days: 1,
      atLeast: false,
    };
    const cells = pageRowCells(
      row,
      "USD",
      shownPageColumns(["auction_cpm", "mgid_visibility_rate", "sessions"], opts),
    );
    expect(cells.auction_cpm?.text).toBe("≈$2.50");
    expect(cells.auction_cpm?.title).toContain("close, not exact");
    expect(cells.mgid_visibility_rate?.text).toBe("0.5");
    expect(cells.mgid_visibility_rate?.title).toContain("as the network gives it");
    expect(cells.sessions?.text).toBe("10");
    expect(cells.sessions?.title).toBeUndefined();
  });

  it("keeps the viewer's pick per set of networks, and works without storage", () => {
    const items = new Map<string, string>();
    const store = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
    };
    expect(readPageColumns(["mediavine"], store)).toEqual(defaultPageColumns(["mediavine"]));
    savePageColumns(["mediavine"], ["revenue", "cpm"], store);
    savePageColumns(["mediavine", "adsense"], ["fill_rate"], store);
    expect(JSON.parse(items.get(COLUMNS_KEY) ?? "")).toEqual({
      mediavine: ["cpm"],
      "adsense+mediavine": ["fill_rate"],
    });
    expect(readPageColumns(["mediavine"], store)).toEqual(["revenue", "cpm"]);
    expect(readPageColumns(["adsense", "mediavine"], store)).toEqual(["revenue", "fill_rate"]);
    // Broken or refused storage: the defaults, and saving does nothing.
    items.set(COLUMNS_KEY, "{not json");
    expect(readPageColumns(["mediavine"], store)).toEqual(defaultPageColumns(["mediavine"]));
    const refusing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readPageColumns(["adsense"], refusing)).toEqual(defaultPageColumns(["adsense"]));
    expect(() => savePageColumns(["adsense"], ["cpm"], refusing)).not.toThrow();
    expect(readPageColumns(["adsense"], null)).toEqual(defaultPageColumns(["adsense"]));
  });
});
