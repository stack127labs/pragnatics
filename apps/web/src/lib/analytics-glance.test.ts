import { describe, expect, it } from "vitest";
import type { ConnectorCapabilities, OverTimePoint, StatsNumbers } from "./analytics.ts";
import {
  beforeDataText,
  connectorNumbers,
  firstDataNotes,
  glanceFirstDataNotes,
  hourDays,
  isolatedValues,
  NOT_WITH_FILTER,
  notInYetText,
  rangeTileNote,
  rowLabel,
  shownStep,
  steadyTiles,
  totalsCantList,
  withReachFloor,
} from "./analytics-glance.ts";
import type { QuickGlanceMetric } from "./quick-glance.ts";

const tile = (id: string, value: string | null, more: Partial<QuickGlanceMetric> = {}) =>
  ({
    id,
    label: id,
    value,
    earlier: "1",
    change: null,
    better: "up",
    current: [],
    earlierSeries: [],
    ...more,
  }) as QuickGlanceMetric;

const GA4 = {
  connectorId: "c",
  name: "GA4",
  ready: true,
  raw: {
    from: "2026-11-24",
    to: "2026-12-06",
    breakdowns: ["page", "referrer", "country"],
    steps: ["hour"],
    numbers: ["visitors", "keyEvents", "bounceRate"],
  },
  totals: {
    from: "2025-10-02",
    to: "2026-12-07",
    timeZone: "America/New_York",
    numbers: ["visitors", "events", "keyEvents"],
    breakdowns: [
      { name: "pages", fields: ["page", "group"] },
      { name: "places", fields: ["country", "region", "city"] },
      { name: "page split", fields: ["page", "group", "channel", "country", "device"] },
    ],
  },
} as unknown as ConnectorCapabilities;

describe("steadyTiles", () => {
  const five = ["visitors", "visits", "pageviews", "bounceRate", "avgVisitDuration"].map((id) =>
    tile(id, "1"),
  );
  const numbers = connectorNumbers(GA4);

  it("keeps the key events tile when a filter's numbers lack it", () => {
    const out = steadyTiles(five, { numbers, filtered: true, compareOn: true });
    expect(out.map((m) => m.id)).toEqual([...five.map((m) => m.id), "keyEvents"]);
    expect(out[5]).toMatchObject({
      label: "Key events",
      value: null,
      earlier: "—",
      note: NOT_WITH_FILTER,
    });
    // In its own place: before the tiles the page adds (Share of site).
    const more = steadyTiles([...five, tile("share", "2%")], {
      numbers,
      filtered: true,
      compareOn: false,
    });
    expect(more.map((m) => m.id).slice(5)).toEqual(["keyEvents", "share"]);
    expect(more[5]?.earlier).toBeNull();
  });

  it("puts key events in events' place, and leaves a full set as it is", () => {
    const withEvents = [...five, tile("events", "3")];
    expect(
      steadyTiles(withEvents, { numbers, filtered: false, compareOn: true }).map((m) => m.id)[5],
    ).toBe("keyEvents");
    const full = [...five, tile("keyEvents", "4")];
    expect(steadyTiles(full, { numbers, filtered: false, compareOn: true })).toEqual(full);
    // Without the connector's numbers nothing changes.
    expect(steadyTiles(five, { numbers: undefined, filtered: true, compareOn: true })).toBe(five);
  });

  it("says a '—' is the filter's only for numbers the connector has", () => {
    const tiles = [tile("bounceRate", null), tile("avgVisitDuration", null)];
    const out = steadyTiles(tiles, { numbers, filtered: true, compareOn: true });
    expect(out[0]?.note).toBe(NOT_WITH_FILTER);
    expect(out[0]?.sub).toBeUndefined();
    // GA4 here has no visit duration at all: no reason that blames the filter.
    expect(out[1]?.note).toBeUndefined();
    // Unfiltered, or a tile with its own reason: as it is.
    expect(steadyTiles(tiles, { numbers, filtered: false, compareOn: true })[0]?.note).toBe(
      undefined,
    );
    const noted = [tile("bounceRate", null, { note: "Not counted per page." })];
    expect(steadyTiles(noted, { numbers, filtered: true, compareOn: true })[0]?.note).toBe(
      "Not counted per page.",
    );
    const own = [tile("bounceRate", null, { sub: "GA4 doesn't report this per page" })];
    const kept = steadyTiles(own, { numbers, filtered: true, compareOn: true })[0];
    expect(kept?.sub).toBe("GA4 doesn't report this per page");
    expect(kept?.note).toBeUndefined();
  });
});

describe("firstDataNotes", () => {
  it("gives the notes on days before the first data once, the longer one first", () => {
    const overview = {
      notes: [
        "No data before 11 Jul 2026, so the earlier period is only partly covered and no change is shown.",
        "Something else.",
      ],
    };
    const chart = { notes: ["No data before 11 Jul 2026."] };
    expect(firstDataNotes(overview, chart)).toEqual([overview.notes[0]]);
    expect(firstDataNotes(chart, overview)).toEqual([overview.notes[0]]);
    expect(firstDataNotes(undefined, { notes: ["Other."] })).toEqual([]);
  });

  it("takes a chart drawn in GA4's days' note from the tiles' answer only", () => {
    const tiles = { notes: ["No data before 11 Jul 2026 to compare with."] };
    const chart = { notes: ["No data before 10 Jul 2026."], chartTimeZone: "America/New_York" };
    expect(glanceFirstDataNotes(tiles, chart)).toEqual(tiles.notes);
    expect(glanceFirstDataNotes(undefined, chart)).toEqual([]);
    const own = { notes: ["No data before 10 Jul 2026."] };
    expect(glanceFirstDataNotes(tiles, own)).toEqual([...tiles.notes, ...own.notes]);
  });

  it("is the chart's text when nothing is drawn before the first data", () => {
    const empty = { current: [{ time: "2026-03-01", value: null }] };
    const notes = ["No data before 11 Jul 2026."];
    expect(beforeDataText(empty, notes)).toBe("No data before 11 Jul 2026.");
    expect(beforeDataText({ current: [{ time: "2026-07-12", value: 3 }] }, notes)).toBeNull();
    expect(beforeDataText(empty, ["No data before 11 Jul 2026 to compare with."])).toBeNull();
  });
});

describe("rangeTileNote", () => {
  it("says why a tile is a range, in its own ⓘ", () => {
    const visitors = { id: "visitors", label: "Visitors" };
    expect(rangeTileNote({ ...visitors, value: "86–890" }, true, "GA4")).toBe(
      "Shown as a range: GA4 gave no exact count for these dates, and daily visitors can't be added up.",
    );
    // Visits: several matching pages added up.
    expect(rangeTileNote({ id: "visits", label: "Visits", value: "≥ 1,204" }, true, "Umami")).toBe(
      "Shown as a range: one visit can include several matching pages, so their visits can't be added up.",
    );
    expect(rangeTileNote({ ...visitors, value: "86" }, false, "GA4")).toBeNull();
    expect(rangeTileNote({ ...visitors, value: null }, true, "GA4")).toBeNull();
  });
});

describe("shownStep", () => {
  it("shows a tile's own step, locked, and the chart's step otherwise", () => {
    expect(shownStep({ step: "week" }, "day")).toEqual({ value: "week", locked: true });
    expect(shownStep({ step: "day" }, "day")).toEqual({ value: "day", locked: false });
    expect(shownStep({}, "hour")).toEqual({ value: "hour", locked: false });
    expect(shownStep(undefined, "month")).toEqual({ value: "month", locked: false });
  });
});

describe("isolatedValues", () => {
  it("keeps only values with no value on either side (a line can't draw them)", () => {
    expect(isolatedValues([78])).toEqual([78]);
    expect(isolatedValues([1, 2, null, 3, null, 0])).toEqual([null, null, null, 3, null, 0]);
    expect(isolatedValues([null, null])).toEqual([null, null]);
  });
});

describe("totalsCantList", () => {
  it("knows before asking when every day is a daily total that can't list this", () => {
    expect(totalsCantList(GA4, "totals", "referrer", [])).toBe(true);
    // Countries of a group: the page split has both; regions of a group: none.
    expect(totalsCantList(GA4, "totals", "country", ["group"])).toBe(false);
    expect(totalsCantList(GA4, "totals", "region", ["group"])).toBe(true);
    expect(totalsCantList(GA4, "totals", "country", [])).toBe(false);
    // Mixed or raw days are asked: their raw days answer.
    expect(totalsCantList(GA4, "mixed", "referrer", [])).toBe(false);
    expect(totalsCantList(GA4, undefined, "referrer", [])).toBe(false);
    expect(totalsCantList({ ...GA4, totals: null }, "totals", "referrer", [])).toBe(false);
  });
});

describe("rowLabel", () => {
  it("names rows without a value per field", () => {
    expect(rowLabel("utm_source", null)).toBe("No UTM tag");
    expect(rowLabel("referrer", "")).toBe("No referrer");
    expect(rowLabel("city", "(not set)")).toBe("Unknown city");
    expect(rowLabel("browser", null)).toBeNull();
    expect(rowLabel("browser", "(not set)")).toBe("Unknown");
  });

  it("writes lower-case names the way services write them, keeping their own capitals", () => {
    expect(rowLabel("browser", "chrome")).toBe("Chrome");
    expect(rowLabel("browser", "Chrome")).toBeNull();
    expect(rowLabel("browser", "edge-chromium")).toBe("Edge");
    expect(rowLabel("device", "smarttv")).toBe("Smart TV");
    expect(rowLabel("device", "smart tv")).toBe("Smart TV");
    expect(rowLabel("os", "ios")).toBe("iOS");
    expect(rowLabel("os", "chrome os")).toBe("Chrome Os");
    expect(rowLabel("language", "en-us")).toBe("en-US");
    expect(rowLabel("language", "en")).toBeNull();
    expect(rowLabel("page", "/blog")).toBeNull();
  });
});

describe("hourDays", () => {
  const point = (time: string, visitors: number | null): OverTimePoint => ({
    time,
    current: { visitors } as StatsNumbers,
  });
  it("gives the days Traffic by hour averages, and whether that's every day", () => {
    const points = [
      point("2026-12-05T10:00+05:30", null),
      point("2026-12-06T09:00+05:30", 5),
      point("2026-12-06T11:00+05:30", null),
      point("2026-12-07T01:00+05:30", 3),
    ];
    expect(hourDays(points)).toEqual({ first: "2026-12-06", last: "2026-12-07", all: false });
    expect(hourDays(points.slice(1))).toEqual({
      first: "2026-12-06",
      last: "2026-12-07",
      all: true,
    });
    expect(hourDays([point("2026-12-05T10:00+05:30", null)])).toBeNull();
  });
});

describe("withReachFloor", () => {
  const overview = (visitsAtLeast = 9357, visitsAtMost: number | null = 22_386) => ({
    meta: {
      range: {
        start: "2026-11-09",
        end: "2026-12-08",
        from: "2026-11-08T18:30:00.000Z",
        to: "2026-12-08T18:30:00.000Z",
      },
    },
    current: { visits: null, visitsAtLeast, visitsAtMost },
  });
  const reach = (startedInGroup: number | null, to = "2026-12-09T05:00:00.000Z") => ({
    startedInGroup,
    meta: { counted: { from: "2026-11-09T05:00:00.000Z", to } },
  });
  const now = Date.parse("2026-12-07T19:00:00Z");

  it("raises the group's lowest visits to the visits that started in it", () => {
    expect(withReachFloor(overview(), reach(20_313), false, now)?.current.visitsAtLeast).toBe(
      20_313,
    );
    // Never above the highest.
    expect(withReachFloor(overview(9000, 15_000), reach(20_313), false, now)?.current).toEqual({
      visits: null,
      visitsAtLeast: 15_000,
      visitsAtMost: 15_000,
    });
  });

  it("leaves the tile as it is when the floor isn't sound", () => {
    const o = overview();
    // Another filter: the reach has none.
    expect(withReachFloor(o, reach(20_313), true, now)).toBe(o);
    // The reach reads hours after the range that have passed.
    expect(withReachFloor(o, reach(20_313), false, Date.parse("2026-12-09T03:00:00Z"))).toBe(o);
    // Lower than the range's own lowest, or unknown.
    expect(withReachFloor(o, reach(100), false, now)).toBe(o);
    expect(withReachFloor(o, reach(null), false, now)).toBe(o);
    expect(withReachFloor(o, { startedInGroup: 20_313, meta: {} }, false, now)).toBe(o);
    // Exact visits need no floor.
    const exact = { ...o, current: { visits: 21_000 } };
    expect(withReachFloor(exact, reach(20_313), false, now)).toBe(exact);
  });
});

describe("numbers GA4 hasn't sent yet", () => {
  it("says the overview's sentence first, else the chart's, else nothing", () => {
    const today = { notInYet: "GA4 hasn't sent today's numbers yet." };
    const steps = { notInYet: "GA4 has sent numbers up to 17:30 so far." };
    expect(notInYetText(today, steps)).toBe(today.notInYet);
    expect(notInYetText({}, steps)).toBe(steps.notInYet);
    expect(notInYetText(undefined, {})).toBeNull();
  });
});
