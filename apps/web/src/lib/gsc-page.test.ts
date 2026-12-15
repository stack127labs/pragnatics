import { describe, expect, it } from "vitest";
import { parseAnalyticsSearch } from "./analytics-search.ts";
import {
  breakdownTotal,
  footNotes,
  freshNote,
  type GscMeta,
  type GscTotalsAnswer,
  gscFieldState,
  gscFilters,
  gscMetrics,
  gscParams,
  gscPeriodLine,
  gscPresets,
  gscValue,
  listBlocked,
  newestText,
  noDataText,
  pagesNote,
  typeOptions,
  withRowValue,
  withType,
} from "./gsc-page.ts";
import { splitFresh } from "./quick-glance.ts";
import { legendLabels } from "./search-numbers.ts";
import { shareOf } from "./top-list.ts";

// Example Search Console, web, Last 30 days on 1 Dec 2026 (newest day 30 Nov, still fresh).
const meta: GscMeta = {
  connector: { id: "c1", name: "Example Search Console", site: "sc-domain:example.com" },
  searchType: "web",
  types: ["web", "image", "discover"],
  from: "2026-11-01",
  to: "2026-11-30",
  preset: "last_30_days",
  range: { start: "2026-11-01", end: "2026-12-01", noData: false },
  previous: { start: "2026-10-02", end: "2026-11-01", noData: false },
  firstDay: "2025-08-01",
  newestDay: "2026-11-30",
  newestFinalDay: "2026-11-29",
  freshDays: ["2026-11-30"],
  rowCapDays: [],
  copy: { firstCopyDone: true, daysLeft: 0 },
  lastSyncAt: null,
  lastError: null,
  notes: ["Dates are Pacific Time (America/Los_Angeles), as Google gives them."],
  pageNotes: [
    "This range ends at Search Console's newest day, 2026-11-30.",
    "Google is still processing 2026-11-30: its numbers may still change.",
    "Dates are Pacific Time, as Google gives them.",
    "Position is the average position in Google's results (1 is the top), weighted by impressions.",
  ],
};

const day = (
  date: string,
  clicks: number,
  impressions: number,
  position: number,
  fresh = false,
) => ({
  date,
  clicks,
  impressions,
  ctr: impressions ? clicks / impressions : null,
  position,
  fresh,
});

const answer: GscTotalsAnswer = {
  meta,
  totals: { clicks: 292, impressions: 1544, ctr: 0.1891, position: 36.3 },
  previous: { clicks: 325, impressions: 732, ctr: 0.444, position: 7.3 },
  days: [day("2026-11-29", 9, 40, 30.2), day("2026-11-30", 4, 31, 41.5, true)],
  previousDays: [day("2026-10-30", 12, 20, 6.1), day("2026-10-31", 10, 22, 7.9)],
};

const search = (raw: Record<string, unknown>) => parseAnalyticsSearch(raw);

describe("gscParams", () => {
  it("sends the preset, the type (not web), compare and one filter", () => {
    expect(gscParams(search({}), [], {}, { compare: true })?.toString()).toBe(
      "range=last_30_days&compare=previous",
    );
    const s = search({ type: "image", range: "7d", country: ["US", "IN"] });
    expect(
      gscParams(s, [{ field: "country", values: ["US", "IN"] }], { limit: "10" })?.toString(),
    ).toBe("type=image&range=last_7_days&filter=country%3DUS%2CIN&limit=10");
  });

  it("sends custom days, and nothing while they are incomplete", () => {
    expect(
      gscParams(search({ range: "custom", from: "2026-11-01", to: "2026-11-10" }), [])?.toString(),
    ).toBe("from=2026-11-01&to=2026-11-10");
    expect(gscParams(search({ range: "custom", from: "2026-11-01" }), [])).toBeNull();
  });

  it("leaves out a field's own filter when asked (a pop-up's list)", () => {
    const f = [{ field: "page" as const, values: ["/blog"] }];
    expect(gscParams(search({}), f, {}, { skip: "page" })?.toString()).toBe("range=last_30_days");
  });
});

describe("the address", () => {
  it("reads ?type=, web staying out", () => {
    expect(search({ type: "image" }).type).toBe("image");
    expect(search({ type: "web" }).type).toBeUndefined();
    expect(search({ type: "nope" }).type).toBeUndefined();
  });

  it("keeps only the first Search Console field (one at a time)", () => {
    expect(
      gscFilters([
        { field: "browser", values: ["Chrome"] },
        { field: "country", values: ["US"] },
        { field: "device", values: ["mobile"] },
      ]),
    ).toEqual([{ field: "country", values: ["US"] }]);
    expect(gscFilters([{ field: "browser", values: ["Chrome"] }])).toEqual([]);
  });

  it("ignores empty values (a typed `?page=`): Search Console's fields always have one", () => {
    expect(gscFilters([{ field: "page", values: [""] }])).toEqual([]);
    expect(gscFilters([{ field: "country", values: ["", "US"] }])).toEqual([
      { field: "country", values: ["US"] },
    ]);
  });

  it("keeps a page group filter, with a page filter (both are pages)", () => {
    const group = { field: "group" as const, values: ["g1"] };
    const page = { field: "page" as const, values: ["/a"] };
    expect(gscFilters([group])).toEqual([group]);
    expect(gscFilters([group, { field: "country", values: ["US"] }, page])).toEqual([group, page]);
    expect(gscFilters([{ field: "country", values: ["US"] }, group])).toEqual([
      { field: "country", values: ["US"] },
    ]);
  });

  it("a Page row keeps the Page group filter (both are pages) and replaces Country or Device", () => {
    const group = { field: "group" as const, values: ["g1"] };
    expect(withRowValue([group], "page", "/a")).toEqual([group, { field: "page", values: ["/a"] }]);
    expect(withRowValue([group, { field: "page", values: ["/a"] }], "page", "/b")).toEqual([
      group,
      { field: "page", values: ["/a", "/b"] },
    ]);
    expect(withRowValue([{ field: "country", values: ["US"] }], "page", "/a")).toEqual([
      { field: "page", values: ["/a"] },
    ]);
    expect(withRowValue([group, { field: "page", values: ["/a"] }], "country", "US")).toEqual([
      { field: "country", values: ["US"] },
    ]);
    expect(withRowValue([{ field: "device", values: ["MOBILE"] }], "country", "US")).toEqual([
      { field: "country", values: ["US"] },
    ]);
    // "is not" on the same field becomes "is" that value; the group stays.
    expect(
      withRowValue([group, { field: "page", values: ["/a"], not: true }], "page", "/b"),
    ).toEqual([group, { field: "page", values: ["/b"] }]);
  });

  it("drops a device filter for a type without devices, and web from the address", () => {
    expect(withType({ device: ["MOBILE"], range: "7d" }, "discover")).toEqual({
      range: "7d",
      type: "discover",
    });
    expect(withType({ type: "image", not_device: ["TABLET"] }, "web")).toEqual({
      not_device: ["TABLET"],
    });
  });
});

describe("presets and types", () => {
  it("offers Today and Yesterday only when the newest day is today", () => {
    expect(gscPresets("2026-11-30", "2026-12-01")).not.toContain("today");
    expect(gscPresets("2026-12-01", "2026-12-01").slice(0, 2)).toEqual(["today", "yesterday"]);
    expect(gscPresets(null, "2026-12-01")).toEqual([
      "7d",
      "30d",
      "90d",
      "month",
      "last-month",
      "year",
      "all",
    ]);
  });

  it("lists the types with data in Google's order, and the one asked", () => {
    expect(typeOptions(["web", "discover", "image"], "web").map((o) => o.label)).toEqual([
      "Web",
      "Image",
      "Discover",
    ]);
    expect(typeOptions(undefined, "googleNews").map((o) => o.value)).toEqual(["googleNews"]);
  });
});

describe("gscFieldState", () => {
  const info = {
    page: { label: "Page", ops: [], off: null, notWith: { country: "API: not with Country." } },
    group: { label: "Page group", ops: ["is"], off: null, notWith: {} },
    country: { label: "Country", ops: [], off: null, notWith: {} },
    device: { label: "Device", ops: [], off: "Google gives no device for Discover.", notWith: {} },
  };

  it("greys other fields while one is filtered, with the API's reason when it has one", () => {
    expect(gscFieldState("page", ["country"], "web", info).off).toBe("API: not with Country.");
    expect(gscFieldState("country", ["page"], "web").off).toBe(
      "Not with Page: Search Console's stored data has no page by country.",
    );
    expect(gscFieldState("page", ["page"], "web").off).toBeNull();
    expect(gscFieldState("device", [], "web").off).toBeNull();
  });

  it("lets page and page group go together (both are pages), not with country", () => {
    expect(gscFieldState("group", ["page"], "web").off).toBeNull();
    expect(gscFieldState("page", ["group"], "web").off).toBeNull();
    expect(gscFieldState("group", ["country"], "web").off).toBe(
      "Not with Country: Search Console's stored data has no country by page.",
    );
    expect(gscFieldState("device", ["group"], "web").off).toBe(
      "Not with Page group: Search Console's stored data has no page by device.",
    );
  });

  it("greys Device for Discover and Google News", () => {
    expect(gscFieldState("device", [], "googleNews").off).toBe(
      "Google gives no device for Google News.",
    );
    expect(gscFieldState("device", [], "discover", info).off).toBe(
      "Google gives no device for Discover.",
    );
  });

  it("says why a list can't follow another field's filter", () => {
    const country = [{ field: "country" as const, values: ["US"] }];
    expect(listBlocked("page", country)).toBe("Not available with a Country filter.");
    expect(listBlocked("country", country)).toBeNull();
    expect(listBlocked("device", [])).toBeNull();
    const group = [{ field: "group" as const, values: ["g1"] }];
    expect(listBlocked("page", group)).toBeNull();
    expect(listBlocked("country", group)).toBe("Not available with a Page group filter.");
  });
});

describe("values and lines", () => {
  it("names countries with a flag and devices in plain case", () => {
    expect(gscValue("country", "US")).toEqual({ name: "United States", icon: "🇺🇸" });
    expect(gscValue("country", "ZZ")).toEqual({ name: "Unknown region" });
    expect(gscValue("device", "MOBILE")).toEqual({ name: "Mobile" });
    expect(gscValue("page", "/blog")).toEqual({ name: "/blog" });
  });

  it("writes the period line with the compared days", () => {
    expect(gscPeriodLine("Last 30 days, 1 – 30 Nov 2026", "previous", meta)).toBe(
      "Last 30 days, 1 – 30 Nov 2026 vs 2 – 31 Oct",
    );
    expect(gscPeriodLine("Last 30 days", "none", meta)).toBe("Last 30 days");
  });

  it("says plainly when the range has no data", () => {
    expect(noDataText(meta)).toBeNull();
    const later = {
      ...meta,
      range: { start: "2026-12-01", end: "2026-12-02", noData: true },
    };
    expect(noDataText(later)).toBe(
      "No Search Console data for 1 Dec 2026 yet. Its newest day is 30 Nov 2026.",
    );
    expect(noDataText({ ...later, searchType: "image" })).toBe(
      "No Search Console Image data for 1 Dec 2026 yet. Its newest day is 30 Nov 2026.",
    );
    expect(
      noDataText({ ...later, newestDay: null, copy: { firstCopyDone: false, daysLeft: 400 } }),
    ).toBe("No Search Console data yet. The first sync hasn't copied any days.");
    // The first copy is done and the type has no day: Google has none for it.
    expect(
      noDataText({
        ...later,
        searchType: "video",
        newestDay: null,
        copy: { firstCopyDone: true, daysLeft: 0 },
      }),
    ).toBe("Google has no Search Console Video data for this site.");
    expect(newestText(meta)).toBe("newest day 30 Nov");
  });

  it("shows the API's plain notes with readable dates, the fresh one over the chart", () => {
    expect(freshNote(meta)).toBe(
      "Google is still processing 30 Nov 2026: its numbers may still change.",
    );
    // Search Console's usual three days: one span.
    expect(
      freshNote({
        ...meta,
        freshDays: ["2026-11-28", "2026-11-29", "2026-11-30"],
        pageNotes: [
          "Google is still processing 2026-11-28, 2026-11-29, 2026-11-30: its numbers may still change.",
        ],
      }),
    ).toBe("Google is still processing 28 – 30 Nov 2026: its numbers may still change.");
    // Every day final: nothing to say (no ⓘ).
    expect(freshNote({ ...meta, pageNotes: [] })).toBeNull();
    // The newest day (header), the time zone (period ⓘ) and position (tile ⓘ) are said elsewhere.
    expect(footNotes(meta)).toEqual([]);
    expect(
      footNotes({
        ...meta,
        pageNotes: [
          ...meta.pageNotes,
          "Filtered by page: impressions are counted for each page shown, so they can add up to more than the site's.",
        ],
      }),
    ).toEqual([
      "Filtered by page: impressions are counted for each page shown, so they can add up to more than the site's.",
    ]);
    expect(
      footNotes({
        ...meta,
        pageNotes: [
          "Search Console has no data for this range: its days run from a to b.",
          "x",
          "x",
        ],
      }),
    ).toEqual(["x"]);
    expect(pagesNote(0)).toBe(
      "One search can show several pages from this site, so the pages' impressions can add up to more than the site's.",
    );
    expect(pagesNote(2)).toMatch(/more than the site's\. ≥ means Google's row limit/);
  });
});

describe("gscMetrics", () => {
  const [clicks, impressions, ctr, position] = gscMetrics(answer, "previous");

  it("draws only the position chart upside down (1 at the top)", () => {
    expect(position?.reverseAxis).toBe(true);
    expect(position?.note).toBe(
      "Average position in Google results (1 is the top), weighted by impressions.",
    );
    expect(clicks?.note).toBeUndefined();
    expect([clicks, impressions, ctr].map((m) => m?.reverseAxis)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("works out changes from the numbers shown", () => {
    expect(clicks?.value).toBe("292");
    expect(clicks?.earlier).toBe("325");
    expect(clicks?.change).toBeCloseTo(-10.15, 2);
    expect(impressions?.value).toBe("1,544");
    expect(ctr?.value).toBe("18.91%");
    expect(ctr?.changeLabel).toBe("25.49 pt");
    expect(position?.value).toBe("36.3");
    expect(position?.change).toBe(29);
    expect(position?.changeLabel).toBe("29.0");
    expect(position?.better).toBe("down");
    // The site's own position: no "top 100 pages".
    expect(position?.sub).toBeUndefined();
  });

  it("marks the days Google is still processing", () => {
    expect(clicks?.current).toEqual([
      { time: "2026-11-29", value: 9 },
      { time: "2026-11-30", value: 4, fresh: true },
    ]);
    expect(clicks?.earlierSeries.map((p) => p.value)).toEqual([12, 10]);
    expect(gscMetrics(answer, "none")[0]?.earlierSeries).toEqual([]);
  });

  it("never compares clicks or impressions over a different number of days", () => {
    const short = gscMetrics(
      {
        ...answer,
        meta: {
          ...answer.meta,
          previous: {
            ...(answer.meta.previous as NonNullable<typeof answer.meta.previous>),
            days: 1,
            partial: true,
          },
        },
      },
      "previous",
    );
    // "vs 325 in 1 day", no percentage: a sum over fewer days is not a drop.
    expect(short[0]?.earlier).toBe("325 in 1 day");
    expect(short[0]?.change).toBeNull();
    expect(short[1]?.change).toBeNull();
    // CTR and position are averages: they still compare.
    expect(short[2]?.changeLabel).toBe("25.49 pt");
    expect(short[3]?.change).toBe(29);
  });

  it("puts the years in the chart legend when the periods' years differ", () => {
    expect(
      legendLabels(
        { start: "2026-09-09", end: "2026-12-08" },
        { start: "2025-09-09", end: "2025-12-08" },
      ),
    ).toEqual({ current: "9 Sep – 7 Dec 2026", earlier: "9 Sep – 7 Dec 2025" });
    expect(
      legendLabels(
        { start: "2026-11-08", end: "2026-12-08" },
        { start: "2026-10-09", end: "2026-11-08" },
      ),
    ).toEqual({ current: "8 Nov – 7 Dec", earlier: "9 Oct – 7 Nov" });
  });

  it("shows vs — when the compared period has no data, as Analytics does", () => {
    const none = gscMetrics({ ...answer, previous: null }, "previous");
    expect(none.every((m) => m.earlier === "—" && m.change === null)).toBe(true);
    expect(gscMetrics({ ...answer, previous: null }, "none").every((m) => m.earlier === null)).toBe(
      true,
    );
  });

  it("plots a partial earlier period under its own days", () => {
    // September 2026 vs September 2025; the data starts 18 Sep 2025.
    const sep = (year: number, from: number) =>
      Array.from({ length: 31 - from }, (_, i) =>
        day(`${year}-09-${String(from + i).padStart(2, "0")}`, from + i, 100, 5),
      );
    const partial: GscTotalsAnswer = {
      ...answer,
      meta: {
        ...meta,
        range: { start: "2026-09-01", end: "2026-10-01", noData: false },
        previous: { start: "2025-09-01", end: "2025-10-01", noData: false },
      },
      days: sep(2026, 1),
      previousDays: sep(2025, 18),
    };
    const [c] = gscMetrics(partial, "year");
    expect(c?.current).toHaveLength(30);
    expect(c?.earlierSeries).toHaveLength(30);
    // 30 Sep 2025 sits with 30 Sep 2026, not with 13 Sep 2026.
    expect(c?.current[29]?.time).toBe("2026-09-30");
    expect(c?.earlierSeries[29]).toEqual({ time: "2025-09-30", value: 30 });
    expect(c?.earlierSeries[12]).toEqual({ time: "2025-09-13", value: null });
    expect(c?.earlierSeries[17]).toEqual({ time: "2025-09-18", value: 18 });
    // Gaps, not zeros.
    expect(c?.earlierSeries.slice(0, 17).every((p) => p.value === null)).toBe(true);
  });

  it("writes ≥ on a page-filtered count Google's row limit cut", () => {
    const cut = {
      ...answer,
      totals: { clicks: 292, impressions: 1544, ctr: 0.1891, position: 36.3, atLeast: true },
    };
    expect(gscMetrics(cut, "none")[0]?.value).toBe("≥292");
  });
});

describe("breakdownTotal", () => {
  it("takes shares of the filtered clicks, not the first 10 rows", () => {
    // Excluding ZZ: 292 clicks over 14 countries; the card gets the first 10 (168).
    const clicks = [52, 30, 20, 15, 12, 10, 9, 8, 7, 5];
    const rows = clicks.map((c, i) => ({
      value: `C${i}`,
      clicks: c,
      impressions: c * 10,
      ctr: 0.1,
      position: 5,
    }));
    expect(rows.reduce((n, r) => n + r.clicks, 0)).toBe(168);
    const total = breakdownTotal(292, rows) as number;
    expect(total).toBe(292);
    expect(Math.round(shareOf(52, total) as number)).toBe(18);
  });

  it("never lets a share pass 100%, and waits for the totals", () => {
    const rows = [{ value: "US", clicks: 40, impressions: 1, ctr: null, position: null }];
    expect(breakdownTotal(30, rows)).toBe(40);
    expect(breakdownTotal(undefined, rows)).toBeUndefined();
    expect(breakdownTotal(null, rows)).toBeUndefined();
  });
});

describe("splitFresh", () => {
  it("draws fresh points apart, joined at the last final one", () => {
    const pts = [
      { time: "a", value: 1 },
      { time: "b", value: 2 },
      { time: "c", value: 3, fresh: true },
    ];
    expect(splitFresh(pts)).toEqual({ settled: [1, 2, null], fresh: [null, 2, 3] });
    expect(splitFresh(pts.slice(0, 2))).toEqual({ settled: [1, 2], fresh: null });
  });
});
