import { describe, expect, it } from "vitest";
import { changeTone, toneFor } from "./analytics.ts";
import {
  changeChip,
  chartDaysText,
  chartHeight,
  earlierLook,
  earlierRowName,
  firstTakesRow,
  hasValues,
  isEmptyPeriod,
  labelIndexes,
  nextTab,
  otherDaysText,
  type QuickGlanceMetric,
  seamText,
  selectedIndex,
  splitFresh,
  tileChip,
  tileRows,
  wholeValues,
  withFreshLabel,
  zoneName,
} from "./quick-glance.ts";

describe("points not final (fresh)", () => {
  const p = (value: number | null, fresh?: boolean) => ({
    time: "t",
    value,
    ...(fresh ? { fresh: true } : {}),
  });

  it("today by hour: solid up to the last finished hour, dotted from there to now", () => {
    // 05:55: hours 0 to 4 finished, 5 going on, 6 to 23 not started (null).
    const points = [
      ...[1, 2, 3, 4, 5].map((v) => p(v)),
      p(12, true),
      ...Array.from({ length: 18 }, () => p(null)),
    ];
    const s = splitFresh(points);
    expect(s.settled.slice(0, 6)).toEqual([1, 2, 3, 4, 5, null]);
    expect(s.fresh?.slice(0, 7)).toEqual([null, null, null, null, 5, 12, null]);
    expect(s.settled.slice(6).every((v) => v === null)).toBe(true);
    expect(s.fresh?.slice(6).every((v) => v === null)).toBe(true);
  });

  it("the first point fresh (today by day, or 00:55 by hour): all of it is the fresh part", () => {
    const s = splitFresh([p(7, true), p(null)]);
    expect(s.settled).toEqual([null, null]);
    expect(s.fresh).toEqual([7, null]);
  });

  it("a fresh point after a gap: it alone (drawn as a dot), nothing joined", () => {
    const s = splitFresh([p(3), p(null), p(9, true)]);
    expect(s.settled).toEqual([3, null, null]);
    expect(s.fresh).toEqual([null, null, 9]);
  });

  it("nothing fresh: one solid line", () => {
    expect(splitFresh([p(1), p(2)])).toEqual({ settled: [1, 2], fresh: null });
  });

  it("names each metric's points not final, keeping a metric's own name", () => {
    const m: QuickGlanceMetric = {
      id: "a",
      label: "A",
      value: null,
      earlier: null,
      change: null,
      better: "up",
      current: [],
      earlierSeries: [],
    };
    expect(
      withFreshLabel([m, { ...m, freshLabel: "Still processing" }], "In progress").map(
        (x) => x.freshLabel,
      ),
    ).toEqual(["In progress", "Still processing"]);
  });
});

describe("toneFor", () => {
  it("is good when the change goes the better way", () => {
    expect(toneFor(12, "up")).toBe("good");
    expect(toneFor(-12, "up")).toBe("bad");
    expect(toneFor(-3, "down")).toBe("good");
    expect(toneFor(3, "down")).toBe("bad");
  });
  it("is flat at 0 and null without a change", () => {
    expect(toneFor(0, "up")).toBe("flat");
    expect(toneFor(null, "up")).toBeNull();
    expect(toneFor(undefined, "down")).toBeNull();
    expect(toneFor(Number.POSITIVE_INFINITY, "up")).toBeNull();
  });
  it("keeps the analytics page's rule (bounce rate up is bad)", () => {
    expect(changeTone("bounceRate", 7)).toBe("bad");
    expect(changeTone("visitors", 7)).toBe("good");
  });
});

describe("changeChip", () => {
  it("has an arrow, the rounded % and the tone", () => {
    expect(changeChip(-10.4, "up")).toEqual({ tone: "bad", arrow: "down", text: "10%" });
    expect(changeChip(7, "down")).toEqual({ tone: "bad", arrow: "up", text: "7%" });
    expect(changeChip(-2, "down")).toEqual({ tone: "good", arrow: "down", text: "2%" });
    expect(changeChip(1234, "up")).toEqual({ tone: "good", arrow: "up", text: "1,234%" });
  });
  it("is grey with no arrow at 0, and <1% for a tiny change", () => {
    expect(changeChip(0, "up")).toEqual({ tone: "flat", arrow: null, text: "0%" });
    expect(changeChip(0.3, "up")).toEqual({ tone: "good", arrow: "up", text: "<1%" });
  });
  it("is null without a change", () => {
    expect(changeChip(null, "up")).toBeNull();
  });
});

describe("tileChip", () => {
  const base = { value: "41.3K", earlier: "46.0K", change: -10, better: "up" as const };
  it("shows with a value, an earlier value and a change", () => {
    expect(tileChip(base)?.tone).toBe("bad");
  });
  it("is hidden with no number or no earlier period", () => {
    expect(tileChip({ ...base, value: null })).toBeNull();
    expect(tileChip({ ...base, earlier: null })).toBeNull();
    expect(tileChip({ ...base, change: null })).toBeNull();
  });
  it("takes its text from changeLabel when the change isn't a percentage", () => {
    // Position 5.2 vs 5.0: 0.2 worse (better is down).
    expect(
      tileChip({ value: "5.2", earlier: "5.0", change: 0.2, changeLabel: "0.2", better: "down" }),
    ).toEqual({ tone: "bad", arrow: "up", text: "0.2" });
    expect(tileChip({ ...base, changeLabel: "0.89 pt" })?.text).toBe("0.89 pt");
  });
});

describe("firstTakesRow", () => {
  it("gives the first tile the whole row only for an odd count", () => {
    expect([2, 3, 4, 5, 6].map(firstTakesRow)).toEqual([false, true, false, true, false]);
  });
});

describe("chartHeight", () => {
  it("is smaller on narrow widths", () => {
    expect(chartHeight(1280)).toBe(280);
    expect(chartHeight(820)).toBe(280);
    expect(chartHeight(819)).toBe(240);
    expect(chartHeight(560)).toBe(240);
    expect(chartHeight(559)).toBe(200);
    expect(chartHeight(343)).toBe(200);
  });
});

describe("labelIndexes", () => {
  it("keeps the first and last and spreads the rest", () => {
    expect(labelIndexes(30, 343)).toEqual([0, 15, 29]);
    expect(labelIndexes(30, 700)).toEqual([0, 7, 15, 22, 29]);
    expect(labelIndexes(30, 1200)).toEqual([0, 5, 10, 15, 19, 24, 29]);
  });
  it("never asks for more labels than points", () => {
    expect(labelIndexes(2, 1200)).toEqual([0, 1]);
    expect(labelIndexes(1, 1200)).toEqual([0]);
    expect(labelIndexes(0, 1200)).toEqual([]);
  });
});

describe("isEmptyPeriod", () => {
  const p = (value: number | null) => ({ time: "2026-11-28", value });
  it("is empty with no points, all zero or all missing", () => {
    expect(isEmptyPeriod([], [])).toBe(true);
    expect(isEmptyPeriod([p(0), p(0)], [p(0)])).toBe(true);
    expect(isEmptyPeriod([p(null)], [p(0)])).toBe(true);
  });
  it("is empty with no current points even when the earlier period has values", () => {
    expect(isEmptyPeriod([], [p(5)])).toBe(true);
  });
  it("is not empty with one real value in either period", () => {
    expect(isEmptyPeriod([p(0), p(3)], [])).toBe(false);
    expect(isEmptyPeriod([p(0)], [p(1)])).toBe(false);
  });
});

describe("steps without an exact number", () => {
  const p = (value: number | null) => ({ time: "2026-11-28", value });
  it("are not drawn: a period of them only has nothing to draw", () => {
    expect(hasValues([p(null), p(null)])).toBe(false);
    expect(hasValues([p(null), p(3)])).toBe(true);
    expect(isEmptyPeriod([p(null)], [p(null)])).toBe(true);
  });
});

describe("selectedIndex", () => {
  const list = [{ id: "a" }, { id: "b" }];
  it("finds the selected metric, or falls back to the first", () => {
    expect(selectedIndex(list, "b")).toBe(1);
    expect(selectedIndex(list, "zzz")).toBe(0);
    expect(selectedIndex(list, undefined)).toBe(0);
  });
});

describe("nextTab", () => {
  it("moves with the arrows and wraps", () => {
    expect(nextTab(0, 5, "ArrowRight")).toBe(1);
    expect(nextTab(4, 5, "ArrowRight")).toBe(0);
    expect(nextTab(0, 5, "ArrowLeft")).toBe(4);
    expect(nextTab(2, 5, "ArrowDown")).toBe(3);
    expect(nextTab(2, 5, "ArrowUp")).toBe(1);
  });
  it("goes to the ends with Home and End, ignores other keys", () => {
    expect(nextTab(3, 5, "Home")).toBe(0);
    expect(nextTab(1, 5, "End")).toBe(4);
    expect(nextTab(1, 5, "Enter")).toBeNull();
    expect(nextTab(0, 0, "ArrowRight")).toBeNull();
  });
});

describe("wholeValues", () => {
  const pt = (value: number | null) => ({ time: "2026-12-07", value });
  it("is true for counts, so the axis steps by whole numbers", () => {
    expect(wholeValues([pt(0), pt(1), pt(null)], [pt(0)])).toBe(true);
  });
  it("is false once any value has a fraction (rates, averages)", () => {
    expect(wholeValues([pt(0), pt(0.5)], [])).toBe(false);
    expect(wholeValues([pt(1)], [pt(2.25)])).toBe(false);
  });
});

describe("tileRows", () => {
  it("is one row without rows, or with one", () => {
    expect(tileRows(6)).toEqual([{ start: 0, size: 6 }]);
    expect(tileRows(6, [6])).toEqual([{ start: 0, size: 6 }]);
    expect(tileRows(0, [3, 3])).toEqual([{ start: 0, size: 0 }]);
  });

  it("splits the tiles by the rows given (the page report: traffic, then search and revenue)", () => {
    expect(tileRows(10, [6, 4])).toEqual([
      { start: 0, size: 6 },
      { start: 6, size: 4 },
    ]);
  });

  it("leaves out empty rows; extra tiles join the last row; short counts stop early", () => {
    expect(tileRows(5, [0, 3, 0, 2])).toEqual([
      { start: 0, size: 3 },
      { start: 3, size: 2 },
    ]);
    expect(tileRows(8, [5, 2])).toEqual([
      { start: 0, size: 5 },
      { start: 5, size: 3 },
    ]);
    expect(tileRows(4, [5, 2])).toEqual([{ start: 0, size: 4 }]);
  });
});

describe("tileChip compared with another tool", () => {
  const base = {
    value: "4",
    earlier: "5",
    change: -20,
    better: "up" as const,
    comparedWith: "GA4",
  };
  it("is the difference in quiet grey, with no arrow and no good or bad colour", () => {
    expect(tileChip(base)).toEqual({ tone: "flat", arrow: null, text: "−20%", quiet: true });
    expect(tileChip({ ...base, change: 12 })).toEqual({
      tone: "flat",
      arrow: null,
      text: "+12%",
      quiet: true,
    });
  });
  it("is hidden when the tool has no number for these days", () => {
    expect(tileChip({ ...base, earlier: null, change: null })).toBeNull();
  });
  it("leaves period comparisons as they were", () => {
    const { comparedWith: _, ...period } = base;
    expect(tileChip(period)).toMatchObject({ tone: "bad", arrow: "down" });
    expect(tileChip(period)?.quiet).toBeUndefined();
  });
});

describe("the compared series on the chart", () => {
  const before = { time: "2026-11-17", value: 178 };
  it('names another tool\'s value by the tool, with no "Before" and no time again', () => {
    expect(earlierRowName(true, "Umami", before, "day", true)).toBe("Umami");
    expect(earlierRowName(true, "Umami", undefined, "day", true)).toBe("Umami");
  });
  it("names the days of a tool compare drawn in GA4's time zone", () => {
    const range = { start: "2026-11-01" };
    expect(chartDaysText({ chartTimeZone: "America/New_York", range })).toBe(
      "Days in New York time",
    );
    expect(chartDaysText({ chartTimeZone: "UTC", range })).toBe("Days in UTC");
    expect(chartDaysText({ range })).toBeNull();
    expect(chartDaysText(undefined)).toBeNull();
  });
  it("says why another tool's line is blank when its days are in another zone", () => {
    const range = { start: "2026-11-01" };
    const meta = { previous: { timeZone: "America/Los_Angeles" }, range };
    expect(otherDaysText(meta, "GA4 West", false)).toBe(
      "GA4 West counts its days in Los Angeles time, so its line can't be drawn here.",
    );
    expect(otherDaysText(meta, "GA4 West", true)).toBe(
      "GA4 West counts its days in Los Angeles time, so some of its days can't be drawn here.",
    );
    expect(otherDaysText({ previous: {}, range }, "GA4 West", false)).toBeNull();
    expect(otherDaysText(undefined, "GA4 West", false)).toBeNull();
  });
  it("names a time zone without a city by its offset, its sign read the usual way", () => {
    expect(zoneName("Etc/GMT+5", "2026-11-28")).toBe("UTC\u221205:00");
    expect(zoneName("Etc/GMT-3", "2026-11-28")).toBe("UTC+03:00");
    expect(zoneName("UTC", "2026-11-28")).toBe("UTC");
    expect(zoneName("Etc/UTC", "2026-11-28")).toBe("UTC");
    expect(zoneName("America/Argentina/Buenos_Aires", "2026-11-28")).toBe("Buenos Aires time");
    expect(chartDaysText({ chartTimeZone: "Etc/GMT+5", range: { start: "2026-11-28" } })).toBe(
      "Days in UTC\u221205:00",
    );
  });
  it("names a step's exact span where two time zones' days meet, or why it is blank", () => {
    const month = {
      from: "2026-11-01T04:00:00.000Z",
      to: "2026-11-30T18:30:00.000Z",
      fromTimeZone: "America/New_York",
      toTimeZone: "Asia/Kolkata",
    };
    expect(seamText(month, "month", true)).toBe("1 Nov, New York time \u2013 30 Nov, Kolkata time");
    const day = {
      from: "2026-11-24T00:00:00.000Z",
      to: "2026-11-25T05:00:00.000Z",
      fromTimeZone: "Asia/Kolkata",
      toTimeZone: "America/New_York",
    };
    expect(seamText(day, "day", false)).toBe(
      "Not a whole day here: Kolkata days and New York days meet.",
    );
    expect(seamText({ ...day, fromTimeZone: "Etc/GMT+5" }, "week", false)).toBe(
      "Not a whole week here: UTC\u221205:00 days and New York days meet.",
    );
  });
  it('keeps "Before" and its own time for an earlier period', () => {
    const name = earlierRowName(false, "Period before", before, "day", true);
    expect(name.startsWith("Before, ")).toBe(true);
    expect(name).toContain("17");
    expect(earlierRowName(false, "Period before", undefined, "day", true)).toBe("Before");
  });
  it("draws another tool solid in the second chart colour, an earlier period grey and dashed", () => {
    expect(earlierLook(true)).toEqual({
      line: "var(--chart-2)",
      bar: "var(--chart-2)",
      dashed: false,
      width: 2,
    });
    const period = earlierLook(false);
    expect(period.dashed).toBe(true);
    expect(period.line).toBe("var(--color-scale-900)");
    expect(period.bar).toContain("--color-scale-900");
  });

  it("splitFresh only splits a trailing fresh run, ignoring a stray middle mark", () => {
    const pts = [
      { time: "2026-11-01", value: 10 },
      { time: "2026-11-02", value: 20, fresh: true },
      { time: "2026-11-03", value: 30 },
    ];
    expect(splitFresh(pts)).toEqual({ settled: [10, 20, 30], fresh: null });
    // Trailing null hours (future hours of Today) still find the trailing fresh hour before them.
    const todayHours = [
      { time: "2026-12-12T00:00+05:30", value: 5 },
      { time: "2026-12-12T01:00+05:30", value: 2, fresh: true },
      { time: "2026-12-12T02:00+05:30", value: null },
    ];
    expect(splitFresh(todayHours)).toEqual({
      settled: [5, null, null],
      fresh: [5, 2, null],
    });
  });
});
