import { describe, expect, it } from "vitest";
import {
  analyticsTools,
  axisLabel,
  type ConnectorCapabilities,
  canBreakdown,
  changeText,
  changeTone,
  compactNumber,
  compareOf,
  compareOff,
  compareOptions,
  compareTools,
  compareWith,
  copyNote,
  countryName,
  customError,
  daysSpan,
  daysZoneNote,
  duration,
  flag,
  heatLevel,
  hourGrid,
  leftOutDetail,
  leftOutNote,
  listColumn,
  type OverTimePoint,
  pickStep,
  pointTitle,
  rangeDays,
  rowName,
  shareText,
  sourceChange,
  sourceOf,
  statsParams,
  stepOptions,
  toolCompare,
  toolIdOf,
  visitorsText,
  wallNow,
  withChoice,
} from "./analytics.ts";
import { parseAnalyticsSearch } from "./analytics-search.ts";

const n = (visitors: number | null, more: Partial<OverTimePoint["current"]> = {}) => ({
  visitors,
  visits: 1,
  pageviews: 1,
  ...more,
});

describe("the address", () => {
  it("keeps only known choices and leaves the default out", () => {
    expect(parseAnalyticsSearch({ range: "30d", step: "hour" })).toEqual({ step: "hour" });
    expect(parseAnalyticsSearch({ range: "next_week", step: "minute" })).toEqual({});
    expect(parseAnalyticsSearch({ range: "custom", from: "2026-11-01", to: "2026-02-30" })).toEqual(
      { range: "custom", from: "2026-11-01" },
    );
    // Dates only belong to Custom.
    expect(parseAnalyticsSearch({ range: "7d", from: "2026-11-01" })).toEqual({ range: "7d" });
  });

  it("keeps compare (previous is the default) and the filters", () => {
    expect(parseAnalyticsSearch({ compare: "previous" })).toEqual({});
    expect(parseAnalyticsSearch({ compare: "year", range: "month" })).toEqual({
      compare: "year",
      range: "month",
    });
    expect(parseAnalyticsSearch({ compare: "later" })).toEqual({});
    // The router reads 2026 as a number; a filter's values are always text.
    expect(parseAnalyticsSearch({ page: "/blog", utm_campaign: 2026, nope: "x" })).toEqual({
      page: ["/blog"],
      utm_campaign: ["2026"],
    });
  });

  it("removes compare set to its default, and keeps the filters", () => {
    expect(withChoice({ compare: "year" }, { compare: "previous" })).toEqual({});
    expect(withChoice({ country: ["US"], compare: "year" }, { compare: "previous" })).toEqual({
      country: ["US"],
    });
  });

  it("drops custom dates and the default on a change", () => {
    const custom = { range: "custom" as const, from: "2026-11-01", to: "2026-11-05" };
    expect(withChoice(custom, { range: "30d" })).toEqual({});
    expect(withChoice({ range: "7d", step: "hour" }, { step: "" })).toEqual({ range: "7d" });
    expect(withChoice(custom, { to: "2026-11-09" })).toEqual({ ...custom, to: "2026-11-09" });
  });
});

describe("statsParams", () => {
  it("maps presets to the API's ranges and always compares", () => {
    expect(statsParams({}, "c1")?.toString()).toBe(
      "connector=c1&range=last_30_days&compare=previous",
    );
    expect(statsParams({ range: "year" }, "c1", { by: "page", limit: "10" })?.toString()).toBe(
      "connector=c1&range=this_year&compare=previous&by=page&limit=10",
    );
    expect(statsParams({ range: "all" }, "c1")?.get("range")).toBe("all_time");
    expect(statsParams({ range: "today" }, "c1")?.get("range")).toBe("today");
    expect(statsParams({ range: "month" }, "c1")?.get("range")).toBe("this_month");
    expect(statsParams({ range: "last-month" }, "c1")?.get("range")).toBe("last_month");
  });

  it("sends the compare choice, none for Nothing", () => {
    expect(statsParams({ compare: "year" }, "c1")?.get("compare")).toBe("year");
    expect(statsParams({ compare: "none" }, "c1")?.has("compare")).toBe(false);
  });

  it("sends filters as filter=, and values the text form would change as JSON", () => {
    const p = statsParams({ country: ["US"], page: ["/blog"] }, "c1", { by: "page" });
    expect(p?.getAll("filter")).toEqual(["page=/blog", "country=US"]);
    expect(p?.has("filters")).toBe(false);
    const json = statsParams({ title: ["Blog, May 2026"], city: [" Pune"] }, "c1");
    expect(json?.has("filter")).toBe(false);
    expect(JSON.parse(json?.get("filters") ?? "")).toEqual([
      { field: "title", values: ["Blog, May 2026"] },
      { field: "city", values: [" Pune"] },
    ]);
  });

  it("sends custom days as from and to, and nothing until both are right", () => {
    const p = statsParams({ range: "custom", from: "2026-11-01", to: "2026-11-20" }, "c1");
    expect(p?.get("from")).toBe("2026-11-01");
    expect(p?.get("to")).toBe("2026-11-20");
    expect(p?.has("range")).toBe(false);
    expect(statsParams({ range: "custom", from: "2026-11-01" }, "c1")).toBeNull();
    expect(customError({ range: "custom", from: "2026-11-05", to: "2026-11-01" })).toBe(
      "From must be on or before To.",
    );
    expect(customError({ range: "7d" })).toBeNull();
  });
});

describe("chart steps", () => {
  it("sizes each range", () => {
    expect(rangeDays({ range: "today" }, "2026-11-28")).toBe(1);
    expect(rangeDays({}, "2026-11-28")).toBe(30);
    expect(rangeDays({ range: "year" }, "2026-11-28")).toBe(332);
    expect(rangeDays({ range: "month" }, "2026-11-28")).toBe(28);
    expect(rangeDays({ range: "last-month" }, "2026-11-28")).toBe(31);
    expect(rangeDays({ range: "last-month" }, "2026-03-05")).toBe(28);
    expect(rangeDays({ range: "all" }, "2026-11-28", "2026-07-11")).toBe(141);
    expect(rangeDays({ range: "all" }, "2026-11-28")).toBe(Number.POSITIVE_INFINITY);
    expect(rangeDays({ range: "custom", from: "2026-11-01", to: "2026-11-03" }, "2026-11-28")).toBe(
      3,
    );
  });

  it("offers hours only for short ranges, greyed out on totals days", () => {
    expect(stepOptions(1, true).map((o) => o.value)).toEqual(["hour", "day"]);
    expect(stepOptions(1, false)[0]).toEqual({ value: "hour", label: "Hour", enabled: false });
    expect(stepOptions(30, true).map((o) => o.value)).toEqual(["day", "week"]);
    expect(stepOptions(332, true).map((o) => o.value)).toEqual(["day", "week", "month"]);
    expect(stepOptions(Number.POSITIVE_INFINITY, true).map((o) => o.value)).toEqual([
      "day",
      "week",
      "month",
    ]);
  });

  it("picks hour for a day, day up to 90 days, and the person's valid pick", () => {
    expect(pickStep(1, true)).toBe("hour");
    expect(pickStep(1, false)).toBe("day");
    expect(pickStep(1, false, "hour")).toBe("day");
    expect(pickStep(7, true)).toBe("day");
    expect(pickStep(7, true, "hour")).toBe("hour");
    expect(pickStep(30, true, "hour")).toBe("day");
    expect(pickStep(90, true)).toBe("day");
    expect(pickStep(332, true)).toBe("week");
    expect(pickStep(332, true, "month")).toBe("month");
    expect(pickStep(Number.POSITIVE_INFINITY, true)).toBe("month");
  });
});

describe("numbers", () => {
  it("writes numbers, rates and durations", () => {
    expect(compactNumber(999)).toBe("999");
    expect(compactNumber(5172)).toBe("5.17K");
    expect(compactNumber(10_930)).toBe("10.9K");
    expect(duration(45)).toBe("45s");
    expect(duration(72)).toBe("1m 12s");
    expect(duration(3900)).toBe("1h 5m");
  });

  it("shows visitors on totals days as the range the connector allows, never a guess", () => {
    expect(visitorsText(n(5172))).toEqual({ text: "5.17K", estimated: false });
    expect(visitorsText(n(null, { visitorsAtLeast: 30_223, visitorsAtMost: 125_028 }))).toEqual({
      text: "30.2K–125K",
      estimated: true,
    });
    expect(visitorsText(n(null, { visitorsAtLeast: 4100, visitorsAtMost: null }))).toEqual({
      text: "at least 4.1K",
      estimated: true,
    });
    expect(visitorsText(n(null))).toEqual({ text: "—", estimated: false });
  });

  it("says whether a change is good: bounce rate going up is bad", () => {
    expect(changeTone("visitors", 14)).toBe("good");
    expect(changeTone("visitors", -3)).toBe("bad");
    expect(changeTone("bounceRate", 7.1)).toBe("bad");
    expect(changeTone("bounceRate", -2)).toBe("good");
    expect(changeTone("avgVisitDuration", 0)).toBe("flat");
    expect(changeTone("visitors", null)).toBeNull();
    expect(changeText(-25)).toBe("25%");
    expect(changeText(0.3)).toBe("<1%");
    expect(changeText(0)).toBe("0%");
  });
});

describe("top lists", () => {
  it("shows visitors when every row has them, else visits, else views", () => {
    expect(listColumn([n(3), n(2)])).toBe("visitors");
    expect(listColumn([n(3), n(null)])).toBe("visits");
    expect(listColumn([n(null, { visits: null })])).toBe("pageviews");
  });

  it("writes a share", () => {
    expect(shareText(0.2)).toBe("<1%");
    expect(shareText(33.4)).toBe("33%");
  });

  it("names rows: countries by name with a flag, empty values plainly", () => {
    expect(rowName("country", "US", "en")).toBe("United States");
    expect(rowName("referrer", null)).toBe("(none)");
    expect(rowName("browser", null)).toBe("Unknown");
    expect(rowName("region", "US-CA")).toBe("US-CA");
    expect(flag("US")).toBe("🇺🇸");
    expect(flag("US-CA")).toBe("🇺🇸");
    expect(flag("USA")).toBe("");
    expect(flag(null)).toBe("");
    expect(countryName("1A", "en")).toBe("1A");
  });

  it("knows which breakdowns a connector can answer", () => {
    const totalsOnly: ConnectorCapabilities = {
      connectorId: "g",
      name: "GA4",
      ready: true,
      raw: null,
      totals: {
        from: "2025-10-02",
        to: "2026-11-28",
        timeZone: "America/New_York",
        breakdowns: [{ name: "places", fields: ["country", "region", "city"] }],
      },
    };
    expect(canBreakdown(totalsOnly, "city")).toBe(true);
    expect(canBreakdown(totalsOnly, "referrer")).toBe(false);
    expect(canBreakdown(undefined, "referrer")).toBe(true);
  });
});

describe("time labels", () => {
  it("reads local times as they are", () => {
    expect(axisLabel("2026-11-24T14:00+05:30", "hour", false, "en-US")).toBe("2 PM");
    expect(axisLabel("2026-11-24T14:00+05:30", "hour", true, "en-US")).toBe("Tue 2 PM");
    expect(axisLabel("2026-11-24T00:00", "day", false, "en-GB")).toBe("24 Nov");
    expect(axisLabel("2026-11-01T00:00", "month", false, "en-GB")).toBe("Nov 2026");
    expect(pointTitle("2026-11-24T00:00", "day", "en-GB")).toBe("Tue, 24 Nov 2026");
    expect(pointTitle("2026-11-23T00:00", "week", "en-GB")).toBe("Week of 23 Nov 2026");
    expect(pointTitle("2026-11-01T00:00", "month", "en-GB")).toBe("November 2026");
  });

  it("writes day spans", () => {
    expect(daysSpan("2026-11-22", "2026-11-22", "en-GB")).toBe("22 Nov");
    expect(daysSpan("2026-11-22", "2026-11-23", "en-GB")).toBe("22\u2009–\u200923 Nov");
    expect(daysSpan("2026-10-30", "2026-11-02", "en-GB")).toBe("30 Oct\u2009–\u20092 Nov");
    expect(daysSpan("2026-11-27", "2026-11-28", "en-US")).toBe("Nov 27\u2009–\u200928");
  });

  it("names the days a mixed answer leaves out", () => {
    const reason = "No hours on totals days.";
    const meta = {
      unavailable: [
        { start: "2026-11-22", end: "2026-11-23", reason },
        { start: "2026-11-27", end: "2026-11-28", reason },
      ],
    };
    expect(leftOutNote(meta, true, "en-GB")).toBe(
      "Leaves out 22\u2009–\u200923 Nov and 27\u2009–\u200928 Nov, which have only daily totals.",
    );
    expect(leftOutNote({ unavailable: [meta.unavailable[0] as never] }, false, "en-GB")).toBe(
      "Leaves out 22\u2009–\u200923 Nov. No hours on totals days.",
    );
    expect(leftOutNote({}, true)).toBeNull();
  });

  it("says days left out in the API's plain words, each once, with the why apart", () => {
    const plain =
      "GA4's daily reports have no referrers. Referrers show only for days from your BigQuery export (25 Nov – 5 Dec 2026).";
    const meta = {
      unavailable: [
        {
          start: "2025-10-02",
          end: "2026-11-24",
          reason: plain,
          detail: "This connector cannot answer referrer. …",
        },
        {
          start: "2026-12-06",
          end: "2026-12-07",
          reason: plain,
          detail: "This connector cannot answer referrer. …",
        },
      ],
    };
    expect(leftOutNote(meta, false, "en-GB")).toBe(plain);
    expect(leftOutDetail(meta)).toBe("This connector cannot answer referrer. …");
    expect(leftOutDetail({ unavailable: [{ start: "a", end: "b", reason: "x" }] })).toBeNull();
  });
});

describe("hourGrid", () => {
  const point = (time: string, visitors: number | null): OverTimePoint => ({
    time,
    current: n(visitors),
  });

  it("averages visitors per weekday and hour, in the answer's own local times", () => {
    const grid = hourGrid([
      // Mondays at 21:00 in India, two weeks apart.
      point("2026-11-16T21:00+05:30", 100),
      point("2026-11-23T21:00+05:30", 300),
      // Sunday at 23:00: the last cell.
      point("2026-11-22T23:00+05:30", 50),
      point("2026-11-24T03:00+05:30", null),
    ]);
    expect(grid.cells[0]?.[21]).toBe(200);
    expect(grid.cells[6]?.[23]).toBe(50);
    // No visitors number: no data, not zero.
    expect(grid.cells[1]?.[3]).toBeNull();
    expect(grid.max).toBe(200);
    expect(grid.busiest).toEqual({ weekday: 0, hour: 21, value: 200 });
  });

  it("leaves out hours not over yet, which the API answers with zeros", () => {
    // Saturday 28 November 2026, 18:30 in New York.
    const now = wallNow("America/New_York", Date.parse("2026-11-28T23:30:00Z"));
    const grid = hourGrid(
      [
        point("2026-11-07T21:00-05:00", 100),
        point("2026-11-14T21:00-05:00", 100),
        point("2026-11-21T21:00-05:00", 100),
        point("2026-11-28T21:00-05:00", 0),
        // The hour running now is not over either.
        point("2026-11-28T18:00-05:00", 0),
        point("2026-11-28T17:00-05:00", 40),
      ],
      now,
    );
    expect(grid.cells[5]?.[21]).toBe(100);
    expect(grid.cells[5]?.[18]).toBeNull();
    expect(grid.cells[5]?.[17]).toBe(40);
    expect(grid.unfinished).toBe(false);
  });

  it("says when the only visitors are in the hour running now (a live tag's first hour)", () => {
    const now = wallNow("America/New_York", Date.parse("2026-11-28T23:30:00Z"));
    const grid = hourGrid([point("2026-11-28T18:00-05:00", 2)], now);
    expect(grid.busiest).toBeNull();
    expect(grid.unfinished).toBe(true);
  });

  it("counts the hour repeated when clocks go back as two hours", () => {
    const grid = hourGrid([
      point("2026-11-01T01:00-04:00", 10),
      point("2026-11-01T01:00-05:00", 30),
    ]);
    // 1 November 2026 is a Sunday.
    expect(grid.cells[6]?.[1]).toBe(20);
  });

  it("shades cells in four steps", () => {
    expect(heatLevel(null, 10)).toBe(0);
    expect(heatLevel(0, 10)).toBe(0);
    expect(heatLevel(1, 10)).toBe(1);
    expect(heatLevel(6, 10)).toBe(3);
    expect(heatLevel(10, 10)).toBe(4);
  });
});

describe("copyNote", () => {
  const copy = (rangeComplete: boolean, secondsLeft: number | null = null) => ({
    mainData: { ready: rangeComplete, completeUntil: null, secondsLeft },
    completeFrom: null,
    rangeComplete,
  });

  it("says when days are still copying, so missing days are not read as low traffic", () => {
    expect(copyNote(copy(true), "Umami")).toBeNull();
    expect(copyNote(copy(false, 7200), "Umami")).toBe(
      "Still copying this range from Umami (about 2 hours left). Days not copied yet look empty or low; that is not low traffic.",
    );
    expect(copyNote(copy(false), "Google Analytics 4")).toContain("from Google Analytics 4.");
  });
});

describe("daysZoneNote", () => {
  const meta = (days: "raw" | "totals" | "mixed", timeZone: string) => ({ days, timeZone });

  it("names the project's zone for raw days or the same zone", () => {
    expect(daysZoneNote("Asia/Kolkata", meta("raw", "Asia/Kolkata"), "GA4")).toBe(
      "Days in the project's time zone, Asia/Kolkata. Both days are included.",
    );
    expect(daysZoneNote("Asia/Kolkata", undefined, "GA4")).toContain("project's time zone");
  });

  it("names the connector's zone for its own totals days", () => {
    expect(
      daysZoneNote("Asia/Kolkata", meta("totals", "America/New_York"), "Google Analytics 4"),
    ).toBe(
      "Days are Google Analytics 4's own days, in its time zone, America/New York. Both days are included.",
    );
    expect(daysZoneNote("Asia/Kolkata", meta("mixed", "America/New_York"), "GA4")).toBe(
      "Days in the project's time zone, Asia/Kolkata; days with only GA4's daily totals are GA4's own days, in America/New York. Both days are included.",
    );
  });
});

describe("compare with All time", () => {
  it("compares with nothing and says why, keeping the address's choice for other ranges", () => {
    const all = parseAnalyticsSearch({ range: "all", compare: "year" });
    expect(compareOf(all)).toBe("none");
    expect(compareOff(all)).toBe("All time has no earlier days to compare with.");
    expect(statsParams(all, "c1")?.has("compare")).toBe(false);
    const month = parseAnalyticsSearch({ range: "30d", compare: "year" });
    expect(compareOf(month)).toBe("year");
    expect(compareOff(month)).toBeNull();
  });
});

describe("compare with another analytics tool", () => {
  const id = "3f1c2b9a-1d2e-4f5a-8b6c-7d8e9f0a1b2c";
  it("reads connector:ID from the address and drops a bad one", () => {
    expect(parseAnalyticsSearch({ compare: `connector:${id}` }).compare).toBe(`connector:${id}`);
    expect(parseAnalyticsSearch({ compare: "connector:" }).compare).toBeUndefined();
    expect(parseAnalyticsSearch({ compare: "connector:a b" }).compare).toBeUndefined();
    expect(toolIdOf(toolCompare(id))).toBe(id);
    expect(toolIdOf("previous")).toBeNull();
  });

  it("compares with a known tool on any range, else as a period page", () => {
    const tool = parseAnalyticsSearch({ range: "30d", compare: `connector:${id}` });
    expect(compareWith(tool, [id])).toBe(`connector:${id}`);
    // A connector that isn't (or no longer is) one of the tools: the default.
    expect(compareWith(tool, ["other"])).toBe("previous");
    // Period-only pages never compare with a tool.
    expect(compareOf(tool)).toBe("previous");
    const all = parseAnalyticsSearch({ range: "all", compare: `connector:${id}` });
    expect(compareWith(all, [id])).toBe(`connector:${id}`);
    expect(compareWith(parseAnalyticsSearch({ range: "all" }), [id])).toBe("none");
  });

  it("lists the periods, the tools and Nothing; All time greys out only the periods, saying why once", () => {
    const tools = [{ value: toolCompare(id), label: "GA4" }];
    expect(compareOptions(parseAnalyticsSearch({}), tools)).toEqual([
      { value: "previous", label: "Previous period" },
      { value: "year", label: "Same days last year" },
      { value: `connector:${id}`, label: "GA4" },
      { value: "none", label: "Nothing" },
    ]);
    expect(compareOptions(parseAnalyticsSearch({ range: "all" }), tools)).toEqual([
      {
        value: "previous",
        label: "Previous period",
        disabled: true,
        reason: "All time has no earlier days to compare with.",
      },
      { value: "year", label: "Same days last year", disabled: true },
      { value: `connector:${id}`, label: "GA4" },
      { value: "none", label: "Nothing" },
    ]);
  });

  it("offers the other analytics tools only when there is more than one, by source label", () => {
    const label = (t: string) =>
      ({ umami: "Umami", ga4: "GA4", pragnatics: "Pragnatics tag" })[t] ?? t;
    const one = [{ id: "a", type: "umami", name: "Site Umami" }];
    expect(compareTools(one, "a", label)).toEqual([]);
    const three = [
      ...one,
      { id: "b", type: "pragnatics", name: "Tag" },
      { id: "c", type: "umami", name: "Old Umami" },
    ];
    expect(compareTools(three, "a", label)).toEqual([
      { value: "connector:b", label: "Pragnatics tag" },
      // Two of one kind: by their names.
      { value: "connector:c", label: "Old Umami" },
    ]);
  });

  it("never offers the Source itself in Compare; its own tool reads as the default", () => {
    const label = (t: string) =>
      ({ umami: "Umami", ga4: "GA4", pragnatics: "Pragnatics tag" })[t] ?? t;
    const all = [
      { id: "a", type: "umami", name: "Site Umami" },
      { id: "b", type: "pragnatics", name: "Tag" },
    ];
    // Source = the tag: Compare offers Umami only.
    const others = compareTools(all, "b", label);
    expect(others).toEqual([{ value: "connector:a", label: "Umami" }]);
    expect(compareOptions({}, others).map((o) => o.value)).toEqual([
      "previous",
      "year",
      "connector:a",
      "none",
    ]);
    const ids = others.map((t) => toolIdOf(t.value) ?? "");
    expect(compareWith({ compare: "connector:b" }, ids)).toBe("previous");
    expect(compareWith({ compare: "connector:a" }, ids)).toBe("connector:a");
  });
});

describe("the Source", () => {
  const tools = [
    { id: "u", type: "umami", name: "Site Umami" },
    { id: "t", type: "pragnatics", name: "Tag", primary: true },
    { id: "g", type: "ga4", name: "GA4" },
  ];

  it("reads source=connector:ID from the address, nothing else", () => {
    expect(parseAnalyticsSearch({ source: "connector:abc-1" }).source).toBe("connector:abc-1");
    expect(parseAnalyticsSearch({ source: "abc" }).source).toBeUndefined();
    expect(parseAnalyticsSearch({ source: "connector:" }).source).toBeUndefined();
    expect(parseAnalyticsSearch({ source: "connector:a b" }).source).toBeUndefined();
  });

  it("is the address's tool when it is the project's, else the primary", () => {
    expect(sourceOf({}, tools)?.id).toBe("t");
    expect(sourceOf({ source: "connector:u" }, tools)?.id).toBe("u");
    expect(sourceOf({ source: "connector:gone" }, tools)?.id).toBe("t");
    // No primary flag: the oldest.
    expect(sourceOf({}, [tools[0], tools[2]])?.id).toBe("u");
    expect(sourceOf({}, [])).toBeUndefined();
  });

  it("leaves the address for the primary, and names any other tool", () => {
    expect(sourceChange("connector:t", "t")).toEqual({ source: "" });
    expect(sourceChange("connector:u", "t")).toEqual({ source: "connector:u" });
    expect(withChoice({ source: "connector:u" }, sourceChange("connector:t", "t"))).toEqual({});
    expect(withChoice({ range: "7d" }, sourceChange("connector:g", "t"))).toEqual({
      range: "7d",
      source: "connector:g",
    });
  });

  it("lists every analytics tool by its tiles' label", () => {
    const label = (t: string) =>
      ({ umami: "Umami", ga4: "GA4", pragnatics: "Pragnatics tag" })[t] ?? t;
    expect(analyticsTools(tools, label)).toEqual([
      { value: "connector:u", label: "Umami" },
      { value: "connector:t", label: "Pragnatics tag" },
      { value: "connector:g", label: "GA4" },
    ]);
  });
});
