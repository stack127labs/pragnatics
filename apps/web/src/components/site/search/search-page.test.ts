import { describe, expect, it } from "vitest";
import type { BingTotalsAnswer } from "../../../lib/bing-page.ts";
import type { CardValue } from "../../../lib/cards.ts";
import type { GscTotalsAnswer } from "../../../lib/gsc-page.ts";
import {
  bingDays,
  chartStep,
  clickLines,
  clickPoints,
  googleDays,
  impressionTiles,
  pointValueText,
  searchPageTiles,
  searchPeriodLine,
  searchShownDays,
  stepStart,
} from "./search-page.ts";

const period = (start: string, end: string, extra: Record<string, unknown> = {}) => ({
  start,
  end,
  noData: false,
  days: 3,
  ...extra,
});

function gsc(over: Partial<GscTotalsAnswer> = {}, meta: Record<string, unknown> = {}) {
  return {
    meta: {
      range: period("2026-11-01", "2026-11-04"),
      previous: period("2026-10-29", "2026-11-01"),
      ...meta,
    },
    totals: { clicks: 100, impressions: 1000, ctr: 0.1, position: 5 },
    previous: { clicks: 50, impressions: 800, ctr: 0.0625, position: 6 },
    days: [
      { date: "2026-11-01", clicks: 30, impressions: 300, ctr: 0.1, position: 5, fresh: false },
      { date: "2026-11-02", clicks: 30, impressions: 300, ctr: 0.1, position: 5, fresh: false },
      { date: "2026-11-03", clicks: 40, impressions: 400, ctr: 0.1, position: 5, fresh: true },
    ],
    ...over,
  } as unknown as GscTotalsAnswer;
}

function bing(over: Partial<BingTotalsAnswer> = {}, meta: Record<string, unknown> = {}) {
  return {
    meta: {
      range: period("2026-10-31", "2026-11-03"),
      previous: period("2026-10-28", "2026-10-31"),
      weeks: { from: null, to: null, count: 0 },
      ...meta,
    },
    totals: { clicks: 300, impressions: 9000, ctr: 0.0333, position: 4 },
    previous: { clicks: 200, impressions: 9200, ctr: 0.0217, position: 4 },
    days: [
      { day: "2026-10-31", clicks: 100, impressions: 3000, ctr: 0.033 },
      { day: "2026-11-01", clicks: 100, impressions: 3000, ctr: 0.033 },
      { day: "2026-11-02", clicks: 100, impressions: 3000, ctr: 0.033 },
    ],
    weeks: [],
    ...over,
  } as unknown as BingTotalsAnswer;
}

describe("search period labels", () => {
  const selected = { from: "2026-12-08", to: "2026-12-14", preset: "7d" } as const;
  it("uses the seven days Google returned, with an exclusive end", () => {
    const google = gsc({}, { range: period("2026-12-06", "2026-12-13") });
    expect(searchPeriodLine("google", google, selected, "none", false)).toBe(
      "Last 7 days, 6 – 12 Dec 2026",
    );
    expect(searchPeriodLine("google", undefined, selected, "none", false)).toBeNull();
  });
  it("names both engines and their own days across month boundaries", () => {
    expect(searchPeriodLine("google", gsc(), selected, "none", true)).toBe(
      "Google · 1 – 3 Nov 2026",
    );
    expect(searchPeriodLine("bing", bing(), selected, "none", true)).toBe(
      "Bing · 31 Oct – 2 Nov 2026",
    );
    expect(searchPeriodLine("bing", bing(), { ...selected, preset: null }, "previous", false)).toBe(
      "31 Oct – 2 Nov 2026 vs 28 – 30 Oct",
    );
  });
  it("falls back to the selected dates when a range has empty bounds", () => {
    const empty = gsc({}, { range: period("2026-12-14", "2026-12-14", { noData: true }) });
    expect(searchPeriodLine("google", empty, selected, "previous", false)).toBe(
      "Last 7 days, 8 – 14 Dec 2026",
    );
    expect(searchShownDays(selected, empty, undefined, true, false)).toEqual({
      from: "2026-12-08",
      to: "2026-12-14",
    });
  });
  it("uses the single engine's returned dates for shown days", () => {
    const google = gsc(
      {},
      {
        range: period("2026-12-06", "2026-12-13"),
        previous: period("2026-11-29", "2026-12-06"),
      },
    );
    expect(searchShownDays(selected, google, undefined, true, false)).toEqual({
      from: "2026-12-06",
      to: "2026-12-12",
      previous: { from: "2026-11-29", to: "2026-12-05" },
    });
  });
});

describe("impressionTiles", () => {
  it("adds Google and Bing, CTR from the added numbers, and says both", () => {
    const [impr, ctr] = impressionTiles({
      google: gsc(),
      bing: bing(),
      hasGoogle: true,
      hasBing: true,
      compare: "previous",
    });
    expect(impr?.source).toBe("Google + Bing");
    expect(impr?.value).toBe("10,000");
    expect(impr?.earlier).toBe("10,000");
    expect(impr?.change).toBe(0);
    // 400 / 10,000 = 4.00% vs 250 / 10,000 = 2.50%.
    expect(ctr?.value).toBe("4.00%");
    expect(ctr?.earlier).toBe("2.50%");
    expect(ctr?.changeLabel).toBe("1.50 pt");
    expect(ctr?.source).toBe("Google + Bing");
  });

  it("names the one engine and says why the other is left out", () => {
    const [impr] = impressionTiles({
      google: gsc(),
      bing: bing({}, { range: { ...period("2026-10-31", "2026-11-03"), noData: true } }),
      hasGoogle: true,
      hasBing: true,
      compare: "previous",
    });
    expect(impr?.source).toBe("Google");
    expect(impr?.value).toBe("1,000");
    expect(impr?.note).toMatch(/Bing has no numbers/);
  });

  it("Google only, or Bing only: that engine alone, no note", () => {
    const [g] = impressionTiles({
      google: gsc(),
      bing: undefined,
      hasGoogle: true,
      hasBing: false,
      compare: "previous",
    });
    expect(g?.source).toBe("Google");
    expect(g?.note).toBeUndefined();
    const [b] = impressionTiles({
      google: undefined,
      bing: bing(),
      hasGoogle: false,
      hasBing: true,
      compare: "none",
    });
    expect(b?.source).toBe("Bing");
    expect(b?.earlier).toBeNull();
    expect(b?.change).toBeNull();
  });

  it("never compares with an earlier period that had nothing (no vs 0)", () => {
    const [impr, ctr] = impressionTiles({
      google: gsc({ previous: { clicks: 0, impressions: 0, ctr: null, position: null } }),
      bing: undefined,
      hasGoogle: true,
      hasBing: false,
      compare: "previous",
    });
    expect(impr?.earlier).toBeNull();
    expect(impr?.change).toBeNull();
    expect(ctr?.earlier).toBeNull();
  });

  it("both engines with fewer earlier days: no change and no vs", () => {
    const [impr, ctr] = impressionTiles({
      google: gsc({}, { previous: period("2026-10-29", "2026-11-01", { partial: true, days: 1 }) }),
      bing: bing(),
      hasGoogle: true,
      hasBing: true,
      compare: "previous",
    });
    expect(impr?.earlier).toBeNull();
    expect(impr?.change).toBeNull();
    expect(ctr?.change).toBeNull();
  });

  it("one engine with fewer earlier days: its days on the vs, no change", () => {
    const [impr, ctr] = impressionTiles({
      google: gsc({}, { previous: period("2026-10-29", "2026-11-01", { partial: true, days: 1 }) }),
      bing: undefined,
      hasGoogle: true,
      hasBing: false,
      compare: "previous",
    });
    expect(impr?.earlier).toBe("800 in 1 day");
    expect(impr?.change).toBeNull();
    // A rate still compares.
    expect(ctr?.change).not.toBeNull();
  });

  it("no engine connected: No data with no tip (the page says it once)", () => {
    const tiles = impressionTiles({
      google: undefined,
      bing: undefined,
      hasGoogle: false,
      hasBing: false,
      compare: "previous",
    });
    expect(tiles.map((t) => [t.value, t.note])).toEqual([
      [null, undefined],
      [null, undefined],
    ]);
  });
});

const card = (over: Partial<CardValue>): CardValue => ({
  value: null,
  previous: null,
  change: null,
  sources: [],
  label: null,
  days: null,
  ...over,
});

describe("searchPageTiles", () => {
  it("keeps the four tiles in order, each with its source", () => {
    const tiles = searchPageTiles({
      glance: {
        searchClicks: {
          ...card({ value: 400, previous: 250, change: 60, label: "Google + Bing" }),
        },
        position: card({ value: 5, previous: 6, change: -1, label: "Google" }),
      },
      google: gsc(),
      bing: bing(),
      hasGoogle: true,
      hasBing: true,
      compare: "previous",
    });
    // Google and Bing returned different days. Only position is from a single engine.
    expect(tiles.slice(0, 3).every((t) => t.change === null && t.earlier === null)).toBe(true);
    expect(tiles[3]?.change).toBe(-1);
    expect(tiles.map((t) => [t.id, t.source])).toEqual([
      ["searchClicks", "Google + Bing"],
      ["impressions", "Google + Bing"],
      ["ctr", "Google + Bing"],
      ["position", "Google"],
    ]);
  });

  it("says in the position's tip which engine it is from, and Bing's weeks", () => {
    const tiles = (label: string, hasGoogle: boolean, note?: string) =>
      searchPageTiles({
        glance: {
          searchClicks: card({ value: 400, label: "Google + Bing" }),
          position: card({ value: 5, label, ...(note ? { note } : {}) }),
        },
        google: hasGoogle ? gsc() : null,
        bing: bing({}, { weeks: { from: "2026-10-30", to: "2026-11-26", count: 4 } }),
        hasGoogle,
        hasBing: true,
        compare: "none",
      }).find((t) => t.id === "position");
    // Google's, with Bing connected: Bing's is on its own card.
    expect(tiles("Google", true)?.note).toBe(
      "Google's average position; Bing's is on its card below.",
    );
    // Bing's: only its top 100 pages each week, and which weeks.
    expect(tiles("Bing", false)?.note).toBe(
      "Bing gives positions only for its top 100 pages each week, here the 4 full weeks 30 Oct – 26 Nov.",
    );
    expect(
      tiles("Bing", true, "Google has no position for this here, so this is Bing's.")?.note,
    ).toBe(
      "Google has no position for this here, so this is Bing's. Bing gives positions only for its top 100 pages each week, here the 4 full weeks 30 Oct – 26 Nov.",
    );
    // Google alone: nothing to tell apart.
    const alone = searchPageTiles({
      glance: {
        searchClicks: card({ value: 400, label: "Google" }),
        position: card({ value: 5, label: "Google" }),
      },
      google: gsc(),
      bing: null,
      hasGoogle: true,
      hasBing: false,
      compare: "none",
    }).find((t) => t.id === "position");
    expect(alone?.note).toBeUndefined();
  });

  it("with no engine every tile is No data", () => {
    const tiles = searchPageTiles({
      glance: undefined,
      google: undefined,
      bing: undefined,
      hasGoogle: false,
      hasBing: false,
      compare: "previous",
    });
    expect(tiles.map((t) => t.value)).toEqual([null, null, null, null]);
    expect(tiles.every((t) => !t.note)).toBe(true);
  });
});

describe("the clicks chart", () => {
  it("keeps each engine on its own days, never added, null where it has none", () => {
    const points = clickPoints([googleDays(gsc()), bingDays(bing())], "day");
    expect(points.map((p) => [p.time, p.values.google, p.values.bing])).toEqual([
      ["2026-10-31", null, 100],
      ["2026-11-01", 30, 100],
      ["2026-11-02", 30, 100],
      ["2026-11-03", 40, null],
    ]);
    expect(points[3]?.fresh).toBe(true);
  });

  it("an engine with no day in the range draws no line", () => {
    const g = gsc({}, { range: { ...period("2026-11-01", "2026-11-04"), noData: true } });
    const points = clickPoints([googleDays(g), bingDays(bing())], "day");
    expect(points.every((p) => !("google" in p.values))).toBe(true);
  });

  it("sums weeks from the project's first weekday and counts their days", () => {
    // 2026-11-02 is a Monday.
    expect(stepStart("2026-11-04", "week", 1)).toBe("2026-11-02");
    expect(stepStart("2026-11-04", "week", 0)).toBe("2026-11-01");
    expect(stepStart("2026-11-04", "month")).toBe("2026-11-01");
    const points = clickPoints([bingDays(bing())], "week", 1);
    expect(points.map((p) => [p.time, p.values.bing, p.days.bing])).toEqual([
      ["2026-10-26", 200, 2],
      ["2026-11-02", 100, 1],
    ]);
    expect(pointValueText(100, 1, 7)).toBe("100 in 1 day");
    expect(pointValueText(700, 7, 7)).toBe("700");
    expect(pointValueText(null, undefined, 7)).toBe("No data");
  });

  it("steps by the range's length", () => {
    expect(chartStep(30)).toBe("day");
    expect(chartStep(90)).toBe("day");
    expect(chartStep(365)).toBe("week");
    expect(chartStep(800)).toBe("month");
  });
});

describe("the Clicks chart's lines", () => {
  const point = (google: number | null, bing: number | null, fresh = false) => ({
    time: "t",
    values: { google, bing },
    days: {},
    ...(fresh ? { fresh: true } : {}),
  });

  it("Google's days still being processed: a dotted line of their own from its last final day", () => {
    const lines = clickLines(
      [point(10, 2), point(12, 3), point(4, 1, true), point(2, 1, true)],
      ["google", "bing"],
    );
    expect(lines).toEqual([
      { key: "google", fresh: false, data: [10, 12, null, null] },
      // Bing's days are final: one whole line.
      { key: "bing", fresh: false, data: [2, 3, 1, 1] },
      { key: "google", fresh: true, data: [null, 12, 4, 2] },
    ]);
  });

  it("nothing being processed: one line per engine", () => {
    expect(clickLines([point(1, null), point(2, 5)], ["google", "bing"])).toEqual([
      { key: "google", fresh: false, data: [1, 2] },
      { key: "bing", fresh: false, data: [null, 5] },
    ]);
  });
});
