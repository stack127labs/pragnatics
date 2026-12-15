import { describe, expect, it } from "vitest";
import { rangeChange } from "./analytics-page.ts";
import {
  fitTimeFrame,
  hasTimeFrame,
  pacificToday,
  readTimeFrame,
  rememberChange,
  STORAGE_KEY,
  savedAfter,
  timeFrameOf,
  withTimeFrame,
} from "./session-range.ts";

/** A tab's sessionStorage. */
function memoryStore(start?: string) {
  const items = new Map<string, string>(start === undefined ? [] : [[STORAGE_KEY, start]]);
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    items,
  };
}

describe("a valid time frame", () => {
  it("keeps the range, custom days and Compare, and leaves out the defaults", () => {
    expect(timeFrameOf({ range: "7d", compare: "year" })).toEqual({ range: "7d", compare: "year" });
    expect(timeFrameOf({ range: "30d", compare: "previous" })).toEqual({});
    expect(
      timeFrameOf({ range: "custom", from: "2026-01-01", to: "2026-01-31", per: "month" }),
    ).toEqual({ range: "custom", from: "2026-01-01", to: "2026-01-31", per: "month" });
  });

  it("drops anything else: other keys, unknown values, custom days missing a day or out of order", () => {
    expect(timeFrameOf({ range: "7d", step: "hour", page: ["/x"], type: "image" })).toEqual({
      range: "7d",
    });
    expect(timeFrameOf({ range: "next-week", compare: "always" })).toEqual({});
    expect(timeFrameOf({ range: "custom", from: "2026-01-01" })).toEqual({});
    expect(timeFrameOf({ range: "custom", from: "2026-02-01", to: "2026-01-01" })).toEqual({});
    expect(timeFrameOf({ range: "7d", from: "2026-01-01", to: "2026-01-31" })).toEqual({
      range: "7d",
    });
    expect(timeFrameOf(null)).toEqual({});
    expect(timeFrameOf("7d")).toEqual({});
  });
});

describe("saving a change", () => {
  it("saves the Source apart from the range and Compare; the primary clears it", () => {
    const store = memoryStore();
    rememberChange({ range: "7d" }, store);
    rememberChange({ source: "connector:u1" }, store);
    expect(readTimeFrame(store)).toEqual({ range: "7d", source: "connector:u1" });
    rememberChange({ compare: "year" }, store);
    expect(readTimeFrame(store)).toEqual({ range: "7d", compare: "year", source: "connector:u1" });
    rememberChange({ source: "" }, store);
    expect(readTimeFrame(store)).toEqual({ range: "7d", compare: "year" });
    expect(timeFrameOf({ source: "u1" })).toEqual({});
  });

  it("saves a picked preset, custom days and an arrow step with its unit", () => {
    expect(savedAfter({}, rangeChange({ preset: "7d" }))).toEqual({ range: "7d" });
    expect(
      savedAfter(
        { range: "7d" },
        rangeChange({ from: "2026-02-01", to: "2026-02-28", per: "month" }),
      ),
    ).toEqual({ range: "custom", from: "2026-02-01", to: "2026-02-28", per: "month" });
    // Back to a preset: the custom days go.
    expect(
      savedAfter(
        { range: "custom", from: "2026-02-01", to: "2026-02-28" },
        rangeChange({ preset: "90d" }),
      ),
    ).toEqual({ range: "90d" });
  });

  it("keeps the other part: Compare leaves the range as picked, the range leaves Compare", () => {
    expect(savedAfter({ range: "today" }, { compare: "year" })).toEqual({
      range: "today",
      compare: "year",
    });
    expect(
      savedAfter({ range: "today", compare: "year" }, rangeChange({ preset: "month" })),
    ).toEqual({
      range: "month",
      compare: "year",
    });
  });

  it("goes back to nothing saved when the defaults are picked", () => {
    expect(savedAfter({ range: "7d", compare: "none" }, rangeChange({ preset: "30d" }))).toEqual({
      compare: "none",
    });
    expect(savedAfter({ compare: "none" }, { compare: "previous" })).toEqual({});
  });

  it("stores it in the tab's storage, and reads it back", () => {
    const store = memoryStore();
    rememberChange(rangeChange({ preset: "7d" }), store);
    rememberChange({ compare: "year" }, store);
    expect(JSON.parse(store.items.get(STORAGE_KEY) ?? "")).toEqual({
      range: "7d",
      compare: "year",
    });
    expect(readTimeFrame(store)).toEqual({ range: "7d", compare: "year" });
    // A change that isn't the time frame (the chart's step) saves nothing.
    rememberChange({ step: "hour" }, store);
    expect(readTimeFrame(store)).toEqual({ range: "7d", compare: "year" });
  });

  it("works without storage: nothing saved, nothing thrown", () => {
    expect(readTimeFrame(null)).toEqual({});
    expect(readTimeFrame(memoryStore("not json"))).toEqual({});
    expect(readTimeFrame(memoryStore('{"range":"forever"}'))).toEqual({});
    const refusing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readTimeFrame(refusing)).toEqual({});
    expect(() => rememberChange({ compare: "year" }, refusing)).not.toThrow();
    expect(() => rememberChange({ compare: "year" }, null)).not.toThrow();
  });
});

describe("opening a page", () => {
  const saved = { range: "7d", compare: "year" } as const;

  it("takes the saved time frame when the address has none, keeping the rest", () => {
    expect(withTimeFrame({}, "", saved)).toEqual({ range: "7d", compare: "year" });
    expect(
      withTimeFrame(
        { step: "hour", view: "crawl", type: "image", country: ["US"] },
        "?step=hour&view=crawl&type=image&country=US",
        saved,
      ),
    ).toEqual({
      step: "hour",
      view: "crawl",
      type: "image",
      country: ["US"],
      range: "7d",
      compare: "year",
    });
    expect(
      withTimeFrame({}, "", {
        range: "custom",
        from: "2026-01-01",
        to: "2026-01-31",
        per: "month",
      }),
    ).toEqual({ range: "custom", from: "2026-01-01", to: "2026-01-31", per: "month" });
  });

  it("lets an address with its own time frame win, the defaults written out included", () => {
    expect(withTimeFrame({ range: "90d" }, "?range=90d", saved)).toBeNull();
    // `?range=30d` is read as the default and left out of the search, but it
    // is still the link's own choice.
    expect(withTimeFrame({}, "?range=30d", saved)).toBeNull();
    expect(withTimeFrame({}, "?compare=previous", saved)).toBeNull();
    expect(withTimeFrame({ compare: "none" }, "?compare=none", saved)).toBeNull();
    expect(withTimeFrame({}, "?from=2026-01-01", saved)).toBeNull();
  });

  it("changes nothing with nothing saved, or the defaults saved", () => {
    expect(withTimeFrame({}, "", {})).toBeNull();
    expect(withTimeFrame({ step: "day" }, "?step=day", {})).toBeNull();
  });

  it("takes the saved Source only on a page with the menu, and only when the address names none", () => {
    const withSource = { range: "7d", source: "connector:u1" } as const;
    const sources = ["connector:u1", "connector:t1"];
    // A page without the menu (Search, a connector's page): the time frame alone.
    expect(withTimeFrame({}, "", withSource)).toEqual({ range: "7d" });
    expect(withTimeFrame({}, "", { source: "connector:u1" })).toBeNull();
    // A page with it.
    expect(withTimeFrame({}, "", withSource, { sources })).toEqual(withSource);
    // An address with its own range still takes the Source, and the other way round.
    expect(withTimeFrame({ range: "90d" }, "?range=90d", withSource, { sources })).toEqual({
      range: "90d",
      source: "connector:u1",
    });
    expect(
      withTimeFrame({ source: "connector:t1" }, "?source=connector:t1", withSource, { sources }),
    ).toEqual({ source: "connector:t1", range: "7d" });
  });

  it("never writes another project's Source into the address", () => {
    const saved = { range: "7d", source: "connector:other" } as const;
    expect(withTimeFrame({}, "", saved, { sources: ["connector:u1"] })).toEqual({ range: "7d" });
    // A project with one analytics tool has no Source to take.
    expect(withTimeFrame({}, "", { source: "connector:other" }, { sources: [] })).toBeNull();
  });

  it("knows a time frame in an address", () => {
    expect(hasTimeFrame("")).toBe(false);
    expect(hasTimeFrame("?step=hour&page=/range")).toBe(false);
    expect(hasTimeFrame("?per=month")).toBe(true);
    expect(hasTimeFrame("range=7d")).toBe(true);
  });
});

describe("a page that can't show Today or Yesterday", () => {
  it("shows its newest day instead, and keeps Compare", () => {
    const page = { offersRecent: false, newestDay: "2026-11-28" };
    expect(fitTimeFrame({ range: "today", compare: "year" }, page)).toEqual({
      range: "custom",
      from: "2026-11-28",
      to: "2026-11-28",
      compare: "year",
    });
    expect(fitTimeFrame({ range: "yesterday" }, page)).toEqual({
      range: "custom",
      from: "2026-11-28",
      to: "2026-11-28",
    });
  });

  it("keeps them where they are offered, without a newest day, and keeps other ranges", () => {
    expect(
      fitTimeFrame({ range: "today" }, { offersRecent: true, newestDay: "2026-12-01" }),
    ).toEqual({
      range: "today",
    });
    expect(fitTimeFrame({ range: "today" }, { offersRecent: false, newestDay: null })).toEqual({
      range: "today",
    });
    const page = { offersRecent: false, newestDay: "2026-11-28" };
    expect(fitTimeFrame({ range: "month" }, page)).toEqual({ range: "month" });
    expect(fitTimeFrame({ compare: "none" }, page)).toEqual({ compare: "none" });
  });

  it("knows Google's day", () => {
    // 1 Dec 2026, 05:00 UTC is still 30 Nov in California.
    expect(pacificToday(Date.UTC(2026, 11, 1, 5))).toBe("2026-11-30");
    expect(pacificToday(Date.UTC(2026, 11, 1, 12))).toBe("2026-12-01");
  });
});
