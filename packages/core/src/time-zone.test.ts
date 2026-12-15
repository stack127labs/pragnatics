import { describe, expect, it } from "vitest";
import { addDays, presetRange, startOfWeek, weekShiftDays } from "./range.ts";
import { canonicalTimeZone, sameTimeZone, timeZoneSpellings } from "./time-zone.ts";

describe("time-zone names", () => {
  it("accepts every valid IANA name, old or new, in any case, under one canonical name", () => {
    expect(canonicalTimeZone("Asia/Kolkata")).toBe("Asia/Kolkata");
    expect(canonicalTimeZone("Asia/Calcutta")).toBe("Asia/Kolkata");
    expect(canonicalTimeZone("asia/kolkata")).toBe("Asia/Kolkata");
    expect(canonicalTimeZone("Asia/Kathmandu")).toBe("Asia/Kathmandu");
    expect(canonicalTimeZone("Asia/Katmandu")).toBe("Asia/Kathmandu");
    expect(canonicalTimeZone("Europe/Kyiv")).toBe("Europe/Kyiv");
    expect(canonicalTimeZone("Europe/Kiev")).toBe("Europe/Kyiv");
    expect(canonicalTimeZone(" America/New_York ")).toBe("America/New_York");
    expect(canonicalTimeZone("Australia/Lord_Howe")).toBe("Australia/Lord_Howe");
    expect(canonicalTimeZone("US/Pacific")).toBe("America/Los_Angeles");
    expect(canonicalTimeZone("Etc/GMT+5")).toBe("Etc/GMT+5");
    for (const utc of ["UTC", "utc", "Etc/UTC", "GMT", "Etc/GMT"])
      expect(canonicalTimeZone(utc)).toBe("UTC");
  });

  it("refuses names that are not zones, and bare offsets", () => {
    for (const bad of [
      "",
      "  ",
      "Nope/Zone",
      "Asia/Mumbai",
      "+05:30",
      "-04:00",
      "0",
      "x".repeat(80),
    ])
      expect(canonicalTimeZone(bad)).toBeNull();
  });

  it("knows the old spelling an older database may need", () => {
    expect(timeZoneSpellings("Europe/Kyiv")).toEqual(["Europe/Kyiv", "Europe/Kiev"]);
    expect(timeZoneSpellings("Asia/Kolkata")).toEqual(["Asia/Kolkata", "Asia/Calcutta"]);
    expect(timeZoneSpellings("Europe/Berlin")).toEqual(["Europe/Berlin"]);
    expect(sameTimeZone("Asia/Calcutta", "Asia/Kolkata")).toBe(true);
    expect(sameTimeZone("Asia/Kolkata", "Asia/Kathmandu")).toBe(false);
  });
});

describe("week start", () => {
  // 2026-12-06 is a Sunday.
  const sunday = "2026-12-06";
  it("starts weeks on Monday by default, or on Sunday or Saturday", () => {
    expect(startOfWeek(sunday)).toBe("2026-11-30");
    expect(startOfWeek(sunday, 0)).toBe("2026-12-06");
    expect(startOfWeek(sunday, 6)).toBe("2026-12-05");
    expect(startOfWeek("2026-12-04", 6)).toBe("2026-11-28");
    for (let i = 0; i < 7; i++) {
      const d = addDays(sunday, i);
      for (const w of [0, 1, 6] as const) {
        const s = startOfWeek(d, w);
        expect(new Date(`${s}T00:00:00Z`).getUTCDay()).toBe(w);
        expect(s <= d && addDays(s, 7) > d).toBe(true);
      }
    }
  });

  it("moves this week and last week with the week start", () => {
    expect(presetRange("this_week", sunday)).toEqual({ start: "2026-11-30", end: "2026-12-07" });
    expect(presetRange("this_week", sunday, undefined, 0)).toEqual({
      start: "2026-12-06",
      end: "2026-12-07",
    });
    expect(presetRange("last_week", sunday, undefined, 0)).toEqual({
      start: "2026-11-29",
      end: "2026-12-06",
    });
    expect(presetRange("last_week", sunday, undefined, 6)).toEqual({
      start: "2026-11-28",
      end: "2026-12-05",
    });
  });

  it("shifts SQL's Monday weeks by the right number of days", () => {
    expect(weekShiftDays(1)).toBe(0);
    expect(weekShiftDays(0)).toBe(1);
    expect(weekShiftDays(6)).toBe(2);
  });
});
