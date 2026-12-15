// A tool compare chart drawn in GA4's days (compare-tool.ts, chartZone):
// its dates end at today in GA4's zone (zoneRange), and notes never name
// GA4's zone as the project's (totals.ts, whoseZone).
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import { describe, expect, it } from "vitest";
import { zoneRange } from "./compare-tool.ts";
import { hourNotes, resolveTotals } from "./totals.ts";

describe("zoneRange", () => {
  // 07:30 on the 23rd in India, still the 22nd (21:00) in New York.
  const now = new Date("2026-11-23T02:00:00Z");
  const ny = "America/New_York";

  it("moves a rolling range back by the days not started there, keeping its length", () => {
    const last7 = { start: "2026-11-17", end: "2026-11-23" };
    expect(zoneRange({ range: "last_7_days", now }, last7, ny)).toEqual({
      from: "2026-11-16",
      to: "2026-11-22",
    });
    // The default range is last 30 days.
    expect(zoneRange({ now }, { start: "2026-10-25", end: "2026-11-23" }, ny)).toEqual({
      from: "2026-10-24",
      to: "2026-11-22",
    });
  });

  it("cuts other ranges at today there", () => {
    const month = { start: "2026-11-01", end: "2026-11-23" };
    expect(zoneRange({ range: "this_month", now }, month, ny)).toEqual({
      from: "2026-11-01",
      to: "2026-11-22",
    });
    const custom = { start: "2026-11-20", end: "2026-11-23" };
    expect(zoneRange({ range: { from: "2026-11-20", to: "2026-11-23" }, now }, custom, ny)).toEqual(
      { from: "2026-11-20", to: "2026-11-22" },
    );
  });

  it("keeps a range that has started there, or a zone ahead of the project's", () => {
    const later = new Date("2026-11-23T12:00:00Z");
    const last7 = { start: "2026-11-17", end: "2026-11-23" };
    expect(zoneRange({ range: "last_7_days", now: later }, last7, ny)).toEqual({
      from: "2026-11-17",
      to: "2026-11-23",
    });
    expect(zoneRange({ range: "last_7_days", now }, last7, "Asia/Tokyo")).toEqual({
      from: "2026-11-17",
      to: "2026-11-23",
    });
  });

  it("gives no range when none of its days has started there", () => {
    const today = { start: "2026-11-23", end: "2026-11-23" };
    expect(zoneRange({ range: "today", now }, today, ny)).toBeNull();
    expect(
      zoneRange({ range: { from: "2026-11-23", to: "2026-11-23" }, now }, today, ny),
    ).toBeNull();
  });
});

describe("notes of a chart drawn in another zone than the project's", () => {
  const connector = {
    id: "c",
    type: "ga4",
    name: "GA4",
    config: { timeZone: "Asia/Kolkata" },
  } as unknown as AnalyticsConnectorRow;
  const profile = {
    from: "2026-11-01",
    to: "2026-11-30",
    firstData: "2026-11-01",
    spans: [],
    numbers: [],
    kinds: {},
    periodKinds: [],
    hours: { site: [["2026-11-01", "2026-11-30"] as [string, string]] },
  };
  const q = {
    projectId: "p",
    range: { from: "2026-11-05", to: "2026-11-10" },
    now: new Date("2026-11-25T12:00:00Z"),
  };

  it("names the chart's days, and the project's only when they are the project's", () => {
    const chart = resolveTotals(
      { ...q, timeZone: "America/New_York" },
      connector,
      "America/New_York",
      profile,
      1,
      null,
      "America/Chicago",
    );
    expect(hourNotes(chart, { kind: null, label: "" })[0]).toBe(
      "Days are the chart's days (America/New_York). The connector's days (Asia/Kolkata) are cut at the chart's midnight using its hours, so a day here is the sum of its own hours.",
    );
    const own = resolveTotals(q, connector, "America/New_York", profile, 1, null);
    expect(hourNotes(own, { kind: null, label: "" })[0]).toMatch(
      /^Days are the project's days \(America\/New_York\)/,
    );
  });
});
