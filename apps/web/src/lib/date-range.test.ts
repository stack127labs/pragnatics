import { describe, expect, it } from "vitest";
import {
  addDays,
  availablePresets,
  checkRange,
  clampDay,
  clickDay,
  countDays,
  daySetLabel,
  daysText,
  lastDayOf,
  monthEnd,
  monthStart,
  parseDay,
  pickedDays,
  rangeName,
  rangeNameAndDates,
  resolvedDates,
  resolveRange,
  spanLabel,
  stepRange,
  stepUnit,
  todayIn,
} from "./date-range.ts";

const today = "2026-11-29";

describe("todayIn", () => {
  // 29 Nov 2026, 20:30 UTC: still the 29th in India, already the 30th in Auckland.
  const now = Date.UTC(2026, 10, 29, 20, 30);
  it("gives the day in the time zone", () => {
    expect(todayIn("Asia/Kolkata", now)).toBe("2026-11-30");
    expect(todayIn("UTC", now)).toBe("2026-11-29");
    expect(todayIn("Pacific/Auckland", now)).toBe("2026-11-30");
    expect(todayIn("America/Los_Angeles", now)).toBe("2026-11-29");
  });
});

describe("day helpers", () => {
  it("adds and counts days, both included", () => {
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(countDays("2026-11-01", "2026-11-15")).toBe(15);
    expect(countDays("2026-11-29", "2026-11-29")).toBe(1);
    expect(daysText(1)).toBe("1 day");
    expect(daysText(30)).toBe("30 days");
  });
  it("finds month starts and ends", () => {
    expect(monthStart(today)).toBe("2026-11-01");
    expect(monthStart(today, -1)).toBe("2026-10-01");
    expect(monthStart("2026-01-15", -1)).toBe("2025-12-01");
    expect(monthEnd("2028-02-10")).toBe("2028-02-29");
  });
});

describe("resolveRange", () => {
  const r = (preset: Parameters<typeof resolveRange>[0], minDate?: string) =>
    resolveRange(preset, { today, minDate });
  it("turns presets into days", () => {
    expect(r({ preset: "today" })).toMatchObject({ from: today, to: today });
    expect(r({ preset: "yesterday" })).toMatchObject({ from: "2026-11-28", to: "2026-11-28" });
    expect(r({ preset: "7d" })).toMatchObject({ from: "2026-11-23", to: today });
    expect(r({ preset: "30d" })).toMatchObject({ from: "2026-10-31", to: today });
    expect(r({ preset: "90d" })).toMatchObject({ from: "2026-09-01", to: today });
    expect(r({ preset: "month" })).toMatchObject({ from: "2026-11-01", to: today });
    expect(r({ preset: "last-month" })).toMatchObject({ from: "2026-10-01", to: "2026-10-31" });
    expect(r({ preset: "year" })).toMatchObject({ from: "2026-01-01", to: today });
    expect(r({ preset: "all" })).toMatchObject({ from: null, to: today });
    expect(r({ preset: "all" }, "2026-10-12")).toMatchObject({ from: "2026-10-12", to: today });
  });
  it("keeps days inside minDate and today", () => {
    expect(r({ preset: "90d" }, "2026-10-12")).toMatchObject({ from: "2026-10-12", preset: "90d" });
    expect(r({ from: "2026-11-20", to: "2026-12-05" })).toMatchObject({
      from: "2026-11-20",
      to: today,
      preset: null,
    });
    // Data starts after the whole of last month: one day, the first.
    expect(r({ preset: "last-month" }, "2026-11-10")).toMatchObject({
      from: "2026-11-10",
      to: "2026-11-10",
    });
  });
});

describe("availablePresets", () => {
  it("limits to the asked ones, in list order", () => {
    expect(availablePresets({ today }, ["90d", "7d", "30d"]).map((p) => p.id)).toEqual([
      "7d",
      "30d",
      "90d",
    ]);
  });
  it("leaves out presets longer than maxDays", () => {
    expect(availablePresets({ today, maxDays: 31 }).map((p) => p.id)).toEqual([
      "today",
      "yesterday",
      "7d",
      "30d",
      "month",
      "last-month",
    ]);
  });
});

describe("labels", () => {
  it("writes spans as short as they read clearly", () => {
    expect(spanLabel("2026-11-29", "2026-11-29")).toBe("29 Nov 2026");
    expect(spanLabel("2026-11-01", "2026-11-15")).toBe("1 – 15 Nov 2026");
    expect(spanLabel("2026-10-31", "2026-11-29")).toBe("31 Oct – 29 Nov 2026");
    expect(spanLabel("2025-12-28", "2026-01-03")).toBe("28 Dec 2025 – 3 Jan 2026");
    expect(spanLabel("2026-11-01", "2026-11-15", { year: false })).toBe("1 – 15 Nov");
  });
  it("names the range", () => {
    const limits = { today };
    expect(rangeName(resolveRange({ preset: "30d" }, limits))).toBe("Last 30 days");
    expect(rangeName(resolveRange({ from: "2026-11-01", to: "2026-11-15" }, limits))).toBe(
      "1 – 15 Nov 2026",
    );
    expect(resolvedDates(resolveRange({ preset: "all" }, limits))).toBe("Up to 29 Nov 2026");
  });
  it("names the range with its exact days", () => {
    const limits = { today };
    expect(rangeNameAndDates(resolveRange({ preset: "30d" }, limits))).toBe(
      "Last 30 days, 31 Oct – 29 Nov 2026",
    );
    expect(rangeNameAndDates(resolveRange({ from: "2026-11-01", to: "2026-11-15" }, limits))).toBe(
      "1 – 15 Nov 2026",
    );
    expect(rangeNameAndDates(resolveRange({ preset: "all" }, limits))).toBe(
      "All time, up to 29 Nov 2026",
    );
    // The answer's own days win (a connector's time zone, days after today).
    expect(
      rangeNameAndDates(resolveRange({ preset: "today" }, limits), {
        start: "2026-11-28",
        end: "2026-11-28",
      }),
    ).toBe("Today, 28 Nov 2026");
    expect(
      rangeNameAndDates(resolveRange({ from: "2026-11-01", to: "2026-12-05" }, limits), {
        start: "2026-11-01",
        end: "2026-12-05",
      }),
    ).toBe("1 Nov – 5 Dec 2026");
    expect(
      rangeNameAndDates(resolveRange({ preset: "all" }, limits), {
        start: "2026-07-11",
        end: "2026-11-29",
      }),
    ).toBe("All time, 11 Jul – 29 Nov 2026");
  });
});

describe("parseDay", () => {
  it("takes the placeholder's format and day month year", () => {
    expect(parseDay("2026-11-01")).toBe("2026-11-01");
    expect(parseDay(" 2026-1-5 ")).toBe("2026-01-05");
    expect(parseDay("1 Nov 2026")).toBe("2026-11-01");
    expect(parseDay("1 november 2026")).toBe("2026-11-01");
    expect(parseDay("15 Sept 2026")).toBe("2026-09-15");
  });
  it("refuses anything else", () => {
    expect(parseDay("2026-02-30")).toBeNull();
    expect(parseDay("11/01/2026")).toBeNull();
    expect(parseDay("1 No 2026")).toBeNull();
    expect(parseDay("")).toBeNull();
  });
});

describe("checkRange", () => {
  const limits = { today, minDate: "2026-10-12", maxDays: 40 };
  it("accepts a good range and counts its days", () => {
    expect(checkRange("2026-11-01", "1 Nov 2026", limits)).toEqual({
      ok: true,
      from: "2026-11-01",
      to: "2026-11-01",
      days: 1,
    });
  });
  it("waits quietly for a missing day", () => {
    expect(checkRange("2026-11-01", "", limits)).toEqual({ ok: false, error: null });
  });
  it("says what is wrong", () => {
    const error = (from: string, to: string) => {
      const c = checkRange(from, to, limits);
      return c.ok ? null : c.error;
    };
    expect(error("2026-11-15", "2026-11-01")).toBe("From must be on or before To.");
    expect(error("nope", "2026-11-01")).toBe("From: type a date like 2026-11-01.");
    expect(error("nope", "")).toBe("From: type a date like 2026-11-01.");
    expect(error("2026-11-01", "2026-11-30")).toBe("To can't be after today, 29 Nov 2026.");
    expect(error("2026-10-01", "2026-10-20")).toBe(
      "From can't be before 12 Oct 2026, the first day with data.",
    );
    expect(error("2026-10-12", "2026-11-29")).toBe("Pick 40 days or fewer.");
  });
});

describe("clickDay", () => {
  it("starts, ends, and starts again before the start", () => {
    expect(clickDay({ from: "2026-11-01", to: "2026-11-15" }, "2026-11-05")).toEqual({
      from: "2026-11-05",
      to: null,
    });
    expect(clickDay({ from: "2026-11-05", to: null }, "2026-11-20")).toEqual({
      from: "2026-11-05",
      to: "2026-11-20",
    });
    expect(clickDay({ from: "2026-11-05", to: null }, "2026-11-05")).toEqual({
      from: "2026-11-05",
      to: "2026-11-05",
    });
    expect(clickDay({ from: "2026-11-05", to: null }, "2026-11-02")).toEqual({
      from: "2026-11-02",
      to: null,
    });
  });
});

describe("stepRange", () => {
  type V = Parameters<typeof stepRange>[0];
  const go = (v: V, dir: -1 | 1, minDate?: string, t = today, maxDays?: number) => {
    const step = stepRange(v, dir, { today: t, minDate, maxDays });
    return step.ok ? step.value : null;
  };
  const back = (v: V, minDate?: string, t = today) => go(v, -1, minDate, t);
  const next = (v: V, minDate?: string, t = today) => go(v, 1, minDate, t);

  it("moves rolling presets by their length, as custom days", () => {
    expect(back({ preset: "30d" })).toEqual({ from: "2026-10-01", to: "2026-10-30" });
    expect(back({ preset: "7d" })).toEqual({ from: "2026-11-16", to: "2026-11-22" });
    expect(back({ preset: "90d" })).toEqual({ from: "2026-06-03", to: "2026-08-31" });
    expect(back({ preset: "today" })).toEqual({ from: "2026-11-28", to: "2026-11-28" });
    expect(back({ preset: "yesterday" })).toEqual({ from: "2026-11-27", to: "2026-11-27" });
  });

  it("turns off later when the range already ends today", () => {
    for (const preset of ["today", "7d", "30d", "90d", "month", "year"] as const)
      expect(stepRange({ preset }, 1, { today })).toEqual({
        ok: false,
        reason: "No later days yet",
      });
  });

  it("moves custom days by their length", () => {
    expect(back({ from: "2026-11-01", to: "2026-11-15" })).toEqual({
      from: "2026-10-17",
      to: "2026-10-31",
    });
    expect(next({ from: "2026-10-17", to: "2026-10-31" })).toEqual({
      from: "2026-11-01",
      to: "2026-11-15",
    });
    expect(stepUnit({ from: "2026-11-01", to: "2026-11-15" }, today)).toEqual({
      kind: "days",
      days: 15,
    });
  });

  it("lands on the preset when days reach today with its exact length", () => {
    expect(next({ from: "2026-10-01", to: "2026-10-30" })).toEqual({ preset: "30d" });
    expect(next({ preset: "yesterday" })).toEqual({ preset: "today" });
    expect(next(back({ preset: "7d" }) as V)).toEqual({ preset: "7d" });
    // No preset is 15 days long: custom days ending today.
    expect(next({ from: "2026-10-31", to: "2026-11-14" })).toEqual({
      from: "2026-11-15",
      to: "2026-11-29",
    });
  });

  it("turns off later when the days would end after today", () => {
    expect(next({ from: "2026-11-10", to: "2026-11-20" })).toBeNull();
  });

  it("moves This month and Last month by whole months, keeping the unit", () => {
    expect(back({ preset: "month" })).toEqual({
      from: "2026-10-01",
      to: "2026-10-31",
      per: "month",
    });
    expect(back({ preset: "last-month" })).toEqual({
      from: "2026-09-01",
      to: "2026-09-30",
      per: "month",
    });
    expect(next({ preset: "last-month" })).toEqual({ preset: "month" });
    expect(back({ preset: "last-month" }, undefined, "2026-01-15")).toEqual({
      from: "2025-11-01",
      to: "2025-11-30",
      per: "month",
    });
  });

  it("moves custom days by month only with per month, month ends included", () => {
    const jan = { from: "2026-01-01", to: "2026-01-31", per: "month" as const };
    expect(stepUnit(jan, today)).toEqual({ kind: "month" });
    expect(next(jan)).toEqual({ from: "2026-02-01", to: "2026-02-28", per: "month" });
    expect(back({ from: "2026-03-01", to: "2026-03-31", per: "month" })).toEqual({
      from: "2026-02-01",
      to: "2026-02-28",
      per: "month",
    });
    expect(next({ from: "2026-10-01", to: "2026-10-31", per: "month" })).toEqual({
      preset: "month",
    });
    // Without per (an old link, or a day-count step's result): by its length.
    expect(stepUnit({ from: "2026-01-01", to: "2026-01-31" }, today)).toEqual({
      kind: "days",
      days: 31,
    });
    // per that doesn't fit the days (a hand-typed link): by its length.
    expect(stepUnit({ from: "2026-01-01", to: "2026-01-30", per: "month" }, today)).toEqual({
      kind: "days",
      days: 30,
    });
  });

  it("keeps a day count that lands on a whole month at its length", () => {
    // 1 – 28 Mar back is 1 – 28 Feb (a whole month by chance); forward is 1 – 28 Mar again.
    const feb = back({ from: "2026-03-01", to: "2026-03-28" });
    expect(feb).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(next(feb as V)).toEqual({ from: "2026-03-01", to: "2026-03-28" });
    // On 30 May, Last 30 days back is 1 – 30 Apr; forward is Last 30 days, not This month.
    const apr = back({ preset: "30d" }, undefined, "2026-05-30");
    expect(apr).toEqual({ from: "2026-04-01", to: "2026-04-30" });
    expect(next(apr as V, undefined, "2026-05-30")).toEqual({ preset: "30d" });
    expect(back(apr as V, undefined, "2026-05-30")).toEqual({
      from: "2026-03-02",
      to: "2026-03-31",
    });
  });

  it("returns to the start after back then forward, for every kind", () => {
    const starts: [V, string][] = [
      [{ preset: "today" }, today],
      [{ preset: "yesterday" }, today],
      [{ preset: "7d" }, today],
      [{ preset: "30d" }, today],
      [{ preset: "30d" }, "2026-05-30"],
      [{ preset: "90d" }, today],
      [{ preset: "month" }, today],
      [{ preset: "last-month" }, today],
      [{ preset: "year" }, today],
      [{ from: "2026-03-01", to: "2026-03-28" }, today],
      [{ from: "2026-03-01", to: "2026-03-31" }, today],
      [{ from: "2026-03-01", to: "2026-03-31", per: "month" }, today],
      [{ from: "2025-01-01", to: "2025-12-31", per: "year" }, today],
      [{ from: "2025-01-01", to: "2025-12-31" }, today],
      [{ from: "2028-03-01", to: "2028-03-31", per: "month" }, "2028-12-31"],
      [{ from: "2028-03-01", to: "2028-03-29" }, "2028-12-31"],
    ];
    for (const [start, t] of starts) {
      const before = back(start, undefined, t);
      expect(before, JSON.stringify(start)).not.toBeNull();
      // A custom start comes back as itself. Yesterday and Last month come back
      // as their own days, written as custom days (with their unit).
      const again = next(before as V, undefined, t);
      if ("preset" in start && start.preset === "yesterday")
        expect(again).toEqual({ from: "2026-11-28", to: "2026-11-28" });
      else if ("preset" in start && start.preset === "last-month")
        expect(again).toEqual({ from: "2026-10-01", to: "2026-10-31", per: "month" });
      else expect(again, JSON.stringify(start)).toEqual(start);
    }
    // And forward then back from a past range.
    for (const start of [
      { from: "2026-03-01", to: "2026-03-28" },
      { from: "2026-02-01", to: "2026-02-28", per: "month" as const },
      { from: "2024-01-01", to: "2024-12-31", per: "year" as const },
    ])
      expect(back(next(start) as V)).toEqual(start);
  });

  it("knows leap years", () => {
    const t = "2028-12-31";
    expect(next({ from: "2028-01-01", to: "2028-01-31", per: "month" }, undefined, t)).toEqual({
      from: "2028-02-01",
      to: "2028-02-29",
      per: "month",
    });
    expect(back({ from: "2028-03-01", to: "2028-03-31", per: "month" }, undefined, t)).toEqual({
      from: "2028-02-01",
      to: "2028-02-29",
      per: "month",
    });
    expect(next({ from: "2028-02-29", to: "2028-02-29" }, undefined, t)).toEqual({
      from: "2028-03-01",
      to: "2028-03-01",
    });
    expect(back({ from: "2028-03-01", to: "2028-03-07" }, undefined, t)).toEqual({
      from: "2028-02-23",
      to: "2028-02-29",
    });
    // 1 – 29 Mar back is 1 – 29 Feb (a whole leap February by chance): 29 days both ways.
    expect(back({ from: "2028-03-01", to: "2028-03-29" }, undefined, t)).toEqual({
      from: "2028-02-01",
      to: "2028-02-29",
    });
    expect(
      back({ from: "2029-01-01", to: "2029-12-31", per: "year" }, undefined, "2029-12-31"),
    ).toEqual({
      from: "2028-01-01",
      to: "2028-12-31",
      per: "year",
    });
  });

  it("moves This year and custom years with per year by years", () => {
    expect(back({ preset: "year" })).toEqual({ from: "2025-01-01", to: "2025-12-31", per: "year" });
    const y2025 = { from: "2025-01-01", to: "2025-12-31", per: "year" as const };
    expect(stepUnit(y2025, today)).toEqual({ kind: "year" });
    expect(back(y2025)).toEqual({ from: "2024-01-01", to: "2024-12-31", per: "year" });
    expect(next(y2025)).toEqual({ preset: "year" });
    // A year step never lands on This month.
    expect(
      next({ from: "2025-01-01", to: "2025-12-31", per: "year" }, undefined, "2026-01-31"),
    ).toEqual({
      preset: "year",
    });
  });

  it("moves a whole week by 7 days", () => {
    expect(back({ from: "2026-11-23", to: "2026-11-29" })).toEqual({
      from: "2026-11-16",
      to: "2026-11-22",
    });
    expect(next({ from: "2026-11-16", to: "2026-11-22" })).toEqual({ preset: "7d" });
  });

  it("turns off earlier when the whole range would be before minDate", () => {
    const min = "2026-10-12";
    // 1 – 30 Oct still has 12 – 30 Oct.
    expect(back({ preset: "30d" }, min)).toEqual({ from: "2026-10-01", to: "2026-10-30" });
    expect(
      stepRange({ from: "2026-10-01", to: "2026-10-30" }, -1, { today, minDate: min }),
    ).toEqual({ ok: false, reason: "No earlier days with data" });
    expect(back({ preset: "month" }, min)).toEqual({
      from: "2026-10-01",
      to: "2026-10-31",
      per: "month",
    });
    expect(back({ preset: "last-month" }, min)).toBeNull();
    expect(back({ preset: "today" }, today)).toBeNull();
    // The range's own days, not the ones kept inside minDate: 90 days stays 90.
    expect(back({ preset: "90d" }, "2026-06-01")).toEqual({
      from: "2026-06-03",
      to: "2026-08-31",
    });
  });

  it("turns off a step longer than maxDays", () => {
    const feb = { from: "2026-02-01", to: "2026-02-28", per: "month" as const };
    expect(stepRange(feb, 1, { today, maxDays: 28 })).toEqual({
      ok: false,
      reason: "Longer than 28 days",
    });
    // January (31 days) is too long too; with 31 allowed both go.
    expect(go(feb, -1, undefined, today, 28)).toBeNull();
    expect(go(feb, 1, undefined, today, 31)).toEqual({
      from: "2026-03-01",
      to: "2026-03-31",
      per: "month",
    });
    // Day counts keep their length, so they always fit.
    expect(go({ from: "2026-02-01", to: "2026-02-28" }, 1, undefined, today, 28)).toEqual({
      from: "2026-03-01",
      to: "2026-03-28",
    });
    // Only the days inside today count: This month on 10 Dec is 10 days.
    expect(
      go({ from: "2026-11-01", to: "2026-11-30", per: "month" }, 1, undefined, "2026-12-10", 28),
    ).toEqual({
      preset: "month",
    });
  });

  it("never moves All time", () => {
    expect(stepUnit({ preset: "all" }, today)).toBeNull();
    expect(back({ preset: "all" })).toBeNull();
    expect(next({ preset: "all" }, "2026-10-12")).toBeNull();
  });
});

describe("pickedDays", () => {
  it("gives a whole picked month or year its unit", () => {
    expect(pickedDays("2026-01-01", "2026-01-31")).toEqual({
      from: "2026-01-01",
      to: "2026-01-31",
      per: "month",
    });
    expect(pickedDays("2028-02-01", "2028-02-29")).toEqual({
      from: "2028-02-01",
      to: "2028-02-29",
      per: "month",
    });
    expect(pickedDays("2028-02-01", "2028-02-28")).toEqual({
      from: "2028-02-01",
      to: "2028-02-28",
    });
    expect(pickedDays("2025-01-01", "2025-12-31")).toEqual({
      from: "2025-01-01",
      to: "2025-12-31",
      per: "year",
    });
    expect(pickedDays("2026-11-01", "2026-11-15")).toEqual({
      from: "2026-11-01",
      to: "2026-11-15",
    });
  });
  it("keeps the unit of the same days applied again", () => {
    // Last 30 days moved back to 1 – 30 Apr, then Apply with no change: still days.
    const april = { from: "2026-04-01", to: "2026-04-30" };
    expect(pickedDays(april.from, april.to, april)).toEqual(april);
    const march = { from: "2026-03-01", to: "2026-03-31", per: "month" as const };
    expect(pickedDays(march.from, march.to, march)).toEqual(march);
    // Other days picked: their own unit.
    expect(pickedDays("2026-01-01", "2026-01-31", april)).toMatchObject({ per: "month" });
    expect(pickedDays("2026-04-01", "2026-04-30", { preset: "30d" })).toMatchObject({
      per: "month",
    });
  });
});

describe("lastDay (a connector days behind, Bing)", () => {
  // 1 Dec 2026, Bing's newest day 28 Nov.
  const bing = { today: "2026-12-01", lastDay: "2026-11-28", minDate: "2025-01-01" };

  it("ends rolling presets on the newest day", () => {
    expect(resolveRange({ preset: "30d" }, bing)).toEqual({
      from: "2026-10-30",
      to: "2026-11-28",
      preset: "30d",
    });
    expect(resolveRange({ preset: "7d" }, bing)).toMatchObject({
      from: "2026-11-22",
      to: "2026-11-28",
    });
    expect(resolveRange({ preset: "all" }, bing)).toMatchObject({
      from: "2025-01-01",
      to: "2026-11-28",
    });
  });
  it("keeps calendar presets on today's month, stopping at the newest day", () => {
    // This month on the 1st starts after the newest day: as it is, no data yet.
    expect(resolveRange({ preset: "month" }, bing)).toEqual({
      from: "2026-12-01",
      to: "2026-12-01",
      preset: "month",
    });
    expect(resolveRange({ preset: "last-month" }, bing)).toMatchObject({
      from: "2026-11-01",
      to: "2026-11-28",
    });
    expect(resolveRange({ preset: "year" }, bing)).toMatchObject({
      from: "2026-01-01",
      to: "2026-11-28",
    });
    expect(
      resolveRange({ preset: "month" }, { ...bing, today: "2026-11-20", lastDay: "2026-11-17" }),
    ).toMatchObject({ from: "2026-11-01", to: "2026-11-17" });
  });
  it("stops the next arrow at the newest day", () => {
    expect(stepRange({ preset: "30d" }, 1, bing)).toEqual({
      ok: false,
      reason: "No later days yet",
    });
    const back = stepRange({ preset: "30d" }, -1, bing);
    expect(back).toEqual({ ok: true, value: { from: "2026-09-30", to: "2026-10-29" } });
    // And forward again lands on Last 30 days.
    if (back.ok)
      expect(stepRange(back.value, 1, bing)).toEqual({ ok: true, value: { preset: "30d" } });
    // Last month (November) has no later month with data yet.
    expect(stepRange({ preset: "last-month" }, 1, bing).ok).toBe(false);
    // October forward is November as a month, not This month (December),
    // and it stops at the newest day.
    const nov = stepRange({ from: "2026-10-01", to: "2026-10-31", per: "month" }, 1, bing);
    expect(nov).toEqual({
      ok: true,
      value: { from: "2026-11-01", to: "2026-11-28", per: "month" },
    });
    // Back from that is all of October, and forward again has nothing later.
    if (nov.ok) {
      expect(stepRange(nov.value, -1, bing)).toEqual({
        ok: true,
        value: { from: "2026-10-01", to: "2026-10-31", per: "month" },
      });
      expect(stepRange(nov.value, 1, bing).ok).toBe(false);
    }
    // A year step stops at the newest day too.
    expect(stepRange({ from: "2025-01-01", to: "2025-12-31", per: "year" }, 1, bing)).toEqual({
      ok: true,
      value: { preset: "year" },
    });
    // In the month of the newest day, a month step lands on This month.
    const mid = { ...bing, today: "2026-11-20", lastDay: "2026-11-17" };
    expect(stepRange({ from: "2026-10-01", to: "2026-10-31", per: "month" }, 1, mid)).toEqual({
      ok: true,
      value: { preset: "month" },
    });
    // A one-day step ending on the newest day is that day, never Today.
    expect(stepRange({ from: "2026-11-27", to: "2026-11-27" }, 1, bing)).toEqual({
      ok: true,
      value: { from: "2026-11-28", to: "2026-11-28" },
    });
  });
  it("keeps custom days already picked past the newest day as picked", () => {
    // ?range=custom&from=2026-11-20&to=2026-12-01: the button shows 20 Nov – 1 Dec, as the API.
    expect(resolveRange({ from: "2026-11-20", to: "2026-12-01" }, bing)).toEqual({
      from: "2026-11-20",
      to: "2026-12-01",
      preset: null,
    });
    // Still never after today.
    expect(resolveRange({ from: "2026-11-20", to: "2026-12-05" }, bing).to).toBe("2026-12-01");
    // A new pick or typed day stops at the newest day, and the next arrow too.
    expect(checkRange("2026-11-20", "2026-12-01", bing).ok).toBe(false);
    expect(stepRange({ from: "2026-11-20", to: "2026-12-01" }, 1, bing).ok).toBe(false);
    expect(stepRange({ from: "2026-11-20", to: "2026-12-01" }, -1, bing)).toEqual({
      ok: true,
      value: { from: "2026-11-08", to: "2026-11-19" },
    });
  });
  it("keeps picks and typed days up to the newest day", () => {
    expect(checkRange("2026-11-01", "2026-11-30", bing)).toEqual({
      ok: false,
      error: "To can't be after 28 Nov 2026, the newest day with data.",
    });
    expect(checkRange("2026-11-01", "2026-11-28", bing)).toMatchObject({ ok: true, days: 28 });
    expect(clampDay("2026-11-30", bing)).toBe("2026-11-28");
    expect(lastDayOf(bing)).toBe("2026-11-28");
    // A lastDay after today counts as today.
    expect(lastDayOf({ today: "2026-12-01", lastDay: "2026-12-05" })).toBe("2026-12-01");
  });
});

describe("daySetLabel", () => {
  it("says a set of days in one short line", () => {
    expect(daySetLabel([])).toBe("");
    expect(daySetLabel(["2026-12-03"])).toBe("3 Dec 2026");
    expect(daySetLabel(["2026-12-03", "2026-12-01", "2026-12-02", "2026-12-02"])).toBe(
      "1 – 3 Dec 2026",
    );
    expect(daySetLabel(["2026-11-28", "2026-12-02", "2026-12-03"])).toBe(
      "28 Nov 2026 and 2 – 3 Dec 2026",
    );
    expect(daySetLabel(["2026-11-26", "2026-11-28", "2026-11-30", "2026-12-03"])).toBe(
      "4 days in 26 Nov – 3 Dec 2026",
    );
  });
});
