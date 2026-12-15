import { describe, expect, it } from "vitest";
import { coveredWeeks, sameWeekCount } from "./bing.ts";
import { delayedRange } from "./range.ts";

// Bing on 2026-12-01: its newest day is Saturday 2026-11-28, its newest week Friday 2026-11-27.
const TODAY = "2026-12-01";
const NEWEST = "2026-11-28";

describe("ranges for a connector days behind today", () => {
  it("compares All time with nothing: it has no days before it", () => {
    for (const compare of ["previous", "year"] as const)
      expect(delayedRange("all_time", compare, NEWEST, TODAY, "2025-10-09").prev).toBeNull();
  });

  it("ends rolling presets at the newest day and compares with the days before", () => {
    expect(delayedRange("last_30_days", "previous", NEWEST, TODAY)).toEqual({
      range: { start: "2026-10-30", end: "2026-11-29" },
      prev: { start: "2026-09-30", end: "2026-10-30" },
      cut: false,
    });
    expect(delayedRange("last_7_days", "none", NEWEST, TODAY).range).toEqual({
      start: "2026-11-22",
      end: "2026-11-29",
    });
    expect(delayedRange("all_time", "none", NEWEST, TODAY, "2025-10-09").range).toEqual({
      start: "2025-10-09",
      end: "2026-11-29",
    });
  });

  it("cuts calendar presets at the newest day, comparing a cut month with the same days before", () => {
    // Last month (November) on 1 December: 1 to 28 November, against 1 to 28 October.
    expect(delayedRange("last_month", "previous", NEWEST, TODAY)).toEqual({
      range: { start: "2026-11-01", end: "2026-11-29" },
      prev: { start: "2026-10-01", end: "2026-10-29" },
      cut: true,
    });
    expect(delayedRange("this_year", "previous", NEWEST, TODAY)).toMatchObject({
      range: { start: "2026-01-01", end: "2026-11-29" },
      prev: { start: "2025-01-01", end: "2025-11-29" },
    });
    // Last week (Monday 23 to Sunday 29 November): cut to the 28th, against the 6 days before.
    expect(delayedRange("last_week", "previous", NEWEST, TODAY)).toEqual({
      range: { start: "2026-11-23", end: "2026-11-29" },
      prev: { start: "2026-11-17", end: "2026-11-23" },
      cut: true,
    });
  });

  it("keeps a calendar period after the newest day as it is (no data), and an earlier one whole", () => {
    expect(delayedRange("this_month", "previous", NEWEST, TODAY)).toEqual({
      range: { start: "2026-12-01", end: "2026-12-02" },
      prev: { start: "2026-11-01", end: "2026-11-02" },
      cut: false,
    });
    expect(delayedRange("today", "none", NEWEST, TODAY).range).toEqual({
      start: "2026-12-01",
      end: "2026-12-02",
    });
    // On 10 December, last month is all of November, compared with all of October.
    expect(delayedRange("last_month", "previous", "2026-12-07", "2026-12-10")).toEqual({
      range: { start: "2026-11-01", end: "2026-12-01" },
      prev: { start: "2026-10-01", end: "2026-11-01" },
      cut: false,
    });
  });

  it("keeps custom days as picked, and counts from today without a newest day", () => {
    expect(delayedRange({ from: "2026-11-20", to: "2026-11-30" }, "year", NEWEST, TODAY)).toEqual({
      range: { start: "2026-11-20", end: "2026-12-01" },
      prev: { start: "2025-11-20", end: "2025-12-01" },
      cut: false,
    });
    expect(delayedRange("last_7_days", "none", null, TODAY).range).toEqual({
      start: "2026-11-25",
      end: "2026-12-02",
    });
    expect(() => delayedRange("next_week" as "today", "none", NEWEST, TODAY)).toThrow(
      "Unknown time range: next_week",
    );
  });
});

describe("Bing weeks inside a range", () => {
  it("counts only the Friday weeks whose 7 days are all in the range", () => {
    // 30 October to 28 November: the weeks dated 6, 13, 20 and 27 November.
    expect(coveredWeeks({ start: "2026-10-30", end: "2026-11-29" }, "2026-11-27")).toEqual({
      from: "2026-10-30",
      to: "2026-11-26",
      count: 4,
      first: "2026-11-06",
      last: "2026-11-27",
    });
    // Starting a day later loses the first week; ending on a Thursday keeps the last.
    expect(coveredWeeks({ start: "2026-10-31", end: "2026-11-27" }, "2026-11-27")).toMatchObject({
      from: "2026-11-06",
      to: "2026-11-26",
      count: 3,
    });
    expect(coveredWeeks({ start: "2026-10-31", end: "2026-11-26" }, "2026-11-27")).toMatchObject({
      to: "2026-11-19",
      count: 2,
    });
  });

  it("has no week for a short range, and none beyond Bing's first and newest weeks", () => {
    expect(coveredWeeks({ start: "2026-11-22", end: "2026-11-29" }, "2026-11-27")).toMatchObject({
      count: 0,
      from: null,
    });
    // Exactly Friday 20 to Thursday 26 November.
    expect(coveredWeeks({ start: "2026-11-20", end: "2026-11-27" }, "2026-11-27")).toMatchObject({
      from: "2026-11-20",
      to: "2026-11-26",
      count: 1,
    });
    // The week dated 27 November is not published yet.
    expect(coveredWeeks({ start: "2026-10-30", end: "2026-11-29" }, "2026-11-20")).toMatchObject({
      to: "2026-11-19",
      count: 3,
    });
    expect(
      coveredWeeks({ start: "2026-10-01", end: "2026-11-29" }, "2026-11-27", "2026-11-13"),
    ).toMatchObject({ from: "2026-11-06", count: 3 });
    expect(coveredWeeks({ start: "2026-10-30", end: "2026-11-29" }, null).count).toBe(0);
  });

  it("compares the same number of whole weeks: never 3 weeks with 4", () => {
    // 8 Nov – 7 Dec 2026 with Bing's newest week ending 3 Dec: 3 whole weeks.
    const range = { start: "2026-11-08", end: "2026-12-08" };
    const prev = { start: "2026-10-09", end: "2026-11-08" };
    const weeks = coveredWeeks(range, "2026-12-04");
    expect(weeks).toMatchObject({ from: "2026-11-13", to: "2026-12-03", count: 3 });
    // The period before holds 4 (9 Oct – 5 Nov): the 3 placed like the range's are kept.
    const before = coveredWeeks(prev, "2026-12-04");
    expect(before.count).toBe(4);
    expect(sameWeekCount(before, weeks, range.start, prev.start)).toEqual({
      from: "2026-10-16",
      to: "2026-11-05",
      count: 3,
      first: "2026-10-23",
      last: "2026-11-06",
    });
    // As many weeks on both sides: left as they are.
    const year = { start: "2025-11-08", end: "2025-12-08" };
    const lastYear = coveredWeeks(year, "2026-12-04");
    expect(sameWeekCount(lastYear, weeks, range.start, year.start)).toBe(lastYear);
    // Fewer weeks before (history starts later): left as they are.
    const short = coveredWeeks(prev, "2026-12-04", "2026-10-30");
    expect(sameWeekCount(short, weeks, range.start, prev.start)).toBe(short);
  });
});
