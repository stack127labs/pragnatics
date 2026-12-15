// The analytics page's filters: the address (several values, "is not", old
// links), what the API gets, a row click's rule, the fields menu's greyed
// fields on daily totals and mixed days, and the pop-up's draft.

import { defaultParseSearch, defaultStringifySearch } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import {
  type AnalyticsSearch,
  addValue,
  type ConnectorCapabilities,
  filtersOf,
  type PageFilter,
  setFilter,
  statsParams,
  withChoice,
  withFilters,
} from "./analytics.ts";
import {
  applyFilterChanges,
  FIELD_GROUPS,
  type FieldContext,
  type FieldState,
  fieldState,
  fieldsNote,
  groupOf,
  inKeyOrder,
  pickerScope,
} from "./analytics-page.ts";
import { parseAnalyticsSearch } from "./analytics-search.ts";
import { chipParts, filterText } from "./filter-chips.ts";
import {
  changedFields,
  type Drafts,
  defaultTab,
  draftChanges,
  draftedFields,
  draftOf,
  groupState,
} from "./filters.ts";
import { parseSearch, stringifySearch } from "./search-params.ts";

/** An address through the router and back: write, then read and check. */
const trip = (s: AnalyticsSearch) => parseAnalyticsSearch(parseSearch(stringifySearch(s)));
const read = (query: string) => parseAnalyticsSearch(parseSearch(query));

describe("the address's query", () => {
  it("writes and reads plain values like the router's default", () => {
    const search = { range: "7d", n: 2026, text: "2026", yes: true, page: "/blog", x: "-a" };
    expect(stringifySearch(search)).toBe(defaultStringifySearch(search));
    const query = defaultStringifySearch(search);
    expect(parseSearch(query)).toEqual({ ...defaultParseSearch(query) });
    expect(stringifySearch({})).toBe("");
    expect(stringifySearch({ a: undefined })).toBe("");
  });

  it("writes a list as the key repeated and reads it back", () => {
    expect(stringifySearch({ country: ["US", "IN"] })).toBe("?country=US&country=IN");
    expect(parseSearch("?country=US&country=IN")).toEqual({ country: ["US", "IN"] });
    // A text that looks like a number stays text.
    expect(parseSearch(stringifySearch({ utm_campaign: ["2026", "spring"] }))).toEqual({
      utm_campaign: ["2026", "spring"],
    });
  });
});

describe("filters in the address", () => {
  it("reads old links with one value as before", () => {
    expect(read("?page=%2Fblog&country=US")).toEqual({ page: ["/blog"], country: ["US"] });
    expect(filtersOf(read("?page=%2Fblog"))).toEqual([{ field: "page", values: ["/blog"] }]);
    expect(read("?utm_campaign=2026")).toEqual({ utm_campaign: ["2026"] });
  });

  it("reads several values and is not", () => {
    const s = read("?country=US&country=IN&not_device=tablet");
    expect(filtersOf(s)).toEqual([
      { field: "country", values: ["US", "IN"] },
      { field: "device", values: ["tablet"], not: true },
    ]);
  });

  it("keeps the empty value, drops repeated values, and is not when is is there too", () => {
    // `?referrer=`: the visits with no referrer, the list's "(none)" row.
    expect(read("?referrer=&country=US&country=US")).toEqual({ referrer: [""], country: ["US"] });
    expect(read("?not_country=&not_country=IN")).toEqual({ not_country: ["", "IN"] });
    expect(read("?country=US&not_country=IN")).toEqual({ country: ["US"] });
  });

  it("goes through the router and back unchanged, commas and all", () => {
    const filters: PageFilter[] = [
      { field: "page", values: ["/blog", "/docs/v5"] },
      { field: "title", values: ["Blog, May 2026"] },
      { field: "utm_campaign", values: ["2026"] },
      { field: "device", values: ["tablet", "mobile"], not: true },
    ];
    const s = withFilters({ range: "7d" }, filters);
    expect(stringifySearch(s)).toBe(
      "?range=7d&page=%2Fblog&page=%2Fdocs%2Fv5&title=Blog%2C+May+2026&utm_campaign=%222026%22&not_device=tablet&not_device=mobile",
    );
    expect(filtersOf(trip(s))).toEqual(filters);
  });

  it("goes through the router and back with the empty value (no referrer), with another value", () => {
    const filters: PageFilter[] = [
      { field: "referrer", values: ["", "example.com"] },
      { field: "country", values: [""], not: true },
    ];
    const s = withFilters({}, filters);
    expect(stringifySearch(s)).toBe("?referrer=&referrer=example.com&not_country=");
    expect(filtersOf(trip(s))).toEqual(filters);
    // A row click on the (none) row, then the chip.
    expect(addValue([], "referrer", "")).toEqual([{ field: "referrer", values: [""] }]);
    expect(chipParts({ id: "referrer", field: "Referrer", values: ["(none)"] })).toEqual({
      field: "Referrer",
      verb: "is",
      value: "(none)",
    });
  });

  it("replaces every filter and keeps the other choices", () => {
    const s: AnalyticsSearch = { range: "7d", country: ["US"], not_page: ["/a"] };
    expect(withFilters(s, [{ field: "device", values: ["mobile"] }])).toEqual({
      range: "7d",
      device: ["mobile"],
    });
    expect(withFilters(s, [])).toEqual({ range: "7d" });
    expect(withChoice(s, { range: "30d" })).toEqual({ country: ["US"], not_page: ["/a"] });
  });
});

describe("what the API gets", () => {
  const params = (s: AnalyticsSearch, skip?: PageFilter["field"]) =>
    statsParams(s, "c1", {}, skip) as URLSearchParams;

  it("sends several values with commas and is not with !", () => {
    const p = params({ country: ["US", "IN"], not_device: ["tablet"] });
    expect(p.getAll("filter")).toEqual(["country=US,IN", "!device=tablet"]);
    expect(p.has("filters")).toBe(false);
  });

  it("sends the empty value as JSON, so the API reads it exactly", () => {
    const p = params({ referrer: ["", "example.com"], not_country: [""] });
    expect(p.has("filter")).toBe(false);
    expect(JSON.parse(p.get("filters") ?? "")).toEqual([
      { field: "referrer", values: ["", "example.com"] },
      { field: "country", values: [""], not: true },
    ]);
  });

  it("sends values with commas or spaces at the ends as JSON, is not included", () => {
    const p = params({ title: ["Blog, May 2026", "Maps"], not_city: [" Pune"] });
    expect(p.has("filter")).toBe(false);
    expect(JSON.parse(p.get("filters") ?? "")).toEqual([
      { field: "title", values: ["Blog, May 2026", "Maps"] },
      { field: "city", values: [" Pune"], not: true },
    ]);
  });

  it("leaves one field out for its own pop-up's list", () => {
    const p = params({ country: ["US"], page: ["/blog"] }, "country");
    expect(p.getAll("filter")).toEqual(["page=/blog"]);
  });
});

describe("a row click", () => {
  const is: PageFilter[] = [{ field: "country", values: ["US"] }];

  it("starts a filter, or adds the value to its field's", () => {
    expect(addValue([], "page", "/blog")).toEqual([{ field: "page", values: ["/blog"] }]);
    expect(addValue(is, "country", "IN")).toEqual([{ field: "country", values: ["US", "IN"] }]);
    // In the chips' order, whatever was added first.
    expect(addValue(is, "page", "/a").map((f) => f.field)).toEqual(["page", "country"]);
  });

  it("changes nothing for a value already there", () => {
    expect(addValue(is, "country", "US")).toBe(is);
  });

  it("turns is not into is that value", () => {
    const not: PageFilter[] = [{ field: "device", values: ["tablet", "mobile"], not: true }];
    expect(addValue(not, "device", "desktop")).toEqual([{ field: "device", values: ["desktop"] }]);
    expect(addValue(not, "device", "tablet")).toEqual([{ field: "device", values: ["tablet"] }]);
  });

  it("removes a field's filter when it has no values", () => {
    expect(setFilter(is, "country", [])).toEqual([]);
    expect(setFilter(is, "country", ["IN"], true)).toEqual([
      { field: "country", values: ["IN"], not: true },
    ]);
  });
});

describe("chip text", () => {
  it("reads is not with several values", () => {
    const f = { id: "device", field: "Device", values: ["tablet", "mobile"], not: true };
    expect(chipParts(f)).toEqual({ field: "Device", verb: "is not", value: "tablet, mobile" });
    expect(filterText(f)).toBe("Device is not tablet, mobile");
    // Several values without not: their traffic together.
    expect(filterText({ ...f, not: undefined })).toBe("Devices: tablet + mobile");
  });
});

/** A GA4 connector with stored breakdowns like the real one's. */
const ga4 = (raw: boolean): ConnectorCapabilities => ({
  connectorId: "g",
  name: "GA4",
  ready: true,
  raw: raw
    ? {
        from: "2026-11-24",
        to: "2026-11-29",
        breakdowns: [
          "page",
          "title",
          "group",
          "entry_page",
          "exit_page",
          "referrer",
          "country",
          "language",
          "screen",
          "browser",
        ],
        steps: [],
      }
    : null,
  totals: {
    from: "2025-01-01",
    to: "2026-11-23",
    timeZone: "UTC",
    breakdowns: [
      { name: "pages", fields: ["page", "group"] },
      { name: "entry pages", fields: ["entry_page"] },
      { name: "sources", fields: ["channel", "utm_source", "utm_medium", "utm_campaign"] },
      { name: "places", fields: ["country", "region", "city"] },
      { name: "technology", fields: ["device", "browser", "os"] },
      { name: "page split", fields: ["page", "group", "channel", "country", "device"] },
    ],
  },
});

const ctx = (more: Partial<FieldContext>): FieldContext => ({
  caps: ga4(false),
  days: "totals",
  active: [],
  service: "GA4",
  groups: true,
  ...more,
});

describe("the fields menu", () => {
  it("offers every field on raw days", () => {
    const umami: ConnectorCapabilities = { ...ga4(true), totals: null };
    expect(fieldState("screen", ctx({ caps: umami, days: undefined }))).toEqual({
      off: null,
      note: null,
    });
    expect(fieldState("channel", ctx({ caps: umami, days: "raw" })).off).toBe(
      "GA4 doesn't give channels",
    );
  });

  it("greys fields the daily totals don't have", () => {
    expect(fieldState("screen", ctx({})).off).toBe("Not in GA4's daily totals");
    expect(fieldState("title", ctx({})).off).toBe("Not in GA4's daily totals");
    expect(fieldState("page", ctx({})).off).toBeNull();
  });

  it("greys fields no stored breakdown has with the active filters", () => {
    const c = ctx({ active: ["country"] });
    expect(fieldState("region", c).off).toBeNull();
    expect(fieldState("page", c).off).toBeNull();
    expect(fieldState("browser", c).off).toBe("Not with Country on GA4's daily totals");
    expect(fieldState("entry_page", c).off).toBe("Not with Country on GA4's daily totals");
    // Each one works with page, but not both together.
    expect(fieldState("device", ctx({ active: ["page", "region"] })).off).toBe(
      "Not with Region on GA4's daily totals",
    );
  });

  it("never greys a field that is filtered now", () => {
    expect(fieldState("browser", ctx({ active: ["country", "browser"] })).off).toBeNull();
  });

  it("greys page groups in a project without any", () => {
    expect(fieldState("group", ctx({ groups: false })).off).toBe("No page groups in this project");
  });

  it("keeps a field one kind of days answers on a mixed range, with its days", () => {
    const parts = [
      { days: "totals" as const, start: "2026-11-01", end: "2026-11-23" },
      { days: "raw" as const, start: "2026-11-24", end: "2026-11-29" },
    ];
    const c = ctx({ caps: ga4(true), days: "mixed", parts, locale: "en-GB" });
    expect(fieldState("page", c)).toEqual({ off: null, note: null });
    // daysSpan's spaces around the dash are thin spaces.
    expect(fieldState("screen", c).note).toMatch(/^Only 24\s–\s29 Nov$/);
    expect(fieldState("channel", c).note).toMatch(/^Only 1\s–\s23 Nov$/);
    expect(fieldState("channel", c).off).toBeNull();
    expect(fieldState("utm_term", c).off).toBe("Not in GA4's daily totals");
  });

  it("says why under the menu on totals and mixed days", () => {
    expect(fieldsNote("Last month", "totals", "GA4")).toBe(
      "Last month is GA4's daily totals: some fields can't be filtered, or can't be used together.",
    );
    expect(fieldsNote("Last month", "raw", "GA4")).toBeNull();
  });
});

describe("the menu's groups", () => {
  const states = (c: FieldContext) =>
    Object.fromEntries(
      FIELD_GROUPS.flatMap((g) => g.fields).map((f) => [f, fieldState(f, c)]),
    ) as Record<string, FieldState>;
  const at = (id: string) =>
    (FIELD_GROUPS.find((g) => g.id === id) as (typeof FIELD_GROUPS)[0]).fields;

  it("has every field once, and finds a group by its id or a field", () => {
    const all = FIELD_GROUPS.flatMap((g) => g.fields);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(21);
    expect(groupOf("utm_term").id).toBe("sources");
  });

  it("greys a group only when every field in it is greyed", () => {
    const s = states(ctx({}));
    // On GA4's totals Language is greyed, Country isn't.
    expect(groupState(at("locations"), s, [])).toEqual({ off: null, count: 0 });
    const umami = states(ctx({ caps: { ...ga4(true), totals: null }, days: "raw" }));
    expect(groupState(at("sources"), umami, []).off).toBeNull();
    // Events: no stored breakdown has it.
    expect(groupState(at("events"), s, []).off).toBe("Not in GA4's daily totals");
  });

  it("counts the filtered fields of each group", () => {
    const filters: PageFilter[] = [
      { field: "country", values: ["US", "IN"] },
      { field: "city", values: ["Paris"] },
      { field: "page", values: ["/blog"] },
    ];
    const s = states(ctx({ active: ["country", "city", "page"] }));
    expect(groupState(at("locations"), s, filters).count).toBe(2);
    expect(groupState(at("pages"), s, filters).count).toBe(1);
    expect(groupState(at("devices"), s, filters).count).toBe(0);
  });

  it("opens on the first filtered field, else the first one not greyed", () => {
    const s = states(ctx({}));
    expect(defaultTab(at("locations"), s, [])).toBe("country");
    expect(defaultTab(at("locations"), s, [{ field: "city", values: ["Paris"] }])).toBe("city");
    // With Entry page filtered on GA4's totals, Page is greyed: Entry page comes first.
    const entry = states(ctx({ active: ["entry_page"] }));
    expect(defaultTab(at("pages"), entry, [])).toBe("entry_page");
    const off = { page: { off: "x", note: null }, entry_page: { off: "y", note: null } };
    expect(defaultTab(at("pages"), off, [])).toBe("exit_page");
    // Every field greyed: the first.
    expect(defaultTab(at("events"), { event: { off: "x", note: null } }, [])).toBe("event");
  });
});

describe("one Apply for a group", () => {
  const filters: PageFilter[] = [
    { field: "page", values: ["/blog"] },
    { field: "country", values: ["US"] },
    { field: "device", values: ["tablet"], not: true },
  ];
  const apply = (drafts: Drafts<PageFilter["field"]>) =>
    applyFilterChanges(filters, draftChanges(filters, drafts));

  it("sets every changed field at once, in the address's order, and keeps the rest", () => {
    const drafts = {
      country: { not: false, values: ["US", "IN"] },
      city: { not: true, values: ["Paris"] },
      region: { not: false, values: [] },
    };
    expect(changedFields(filters, drafts)).toEqual(["country", "city"]);
    expect(apply(drafts)).toEqual([
      { field: "page", values: ["/blog"] },
      { field: "country", values: ["US", "IN"] },
      { field: "city", values: ["Paris"], not: true },
      { field: "device", values: ["tablet"], not: true },
    ]);
  });

  it("removes a field whose tab has nothing ticked, and changes nothing unchanged", () => {
    const drafts = { country: { not: false, values: [] }, page: draftOf(filters, "page") };
    expect(apply(drafts).map((f) => f.field)).toEqual(["page", "device"]);
    expect(apply({ page: draftOf(filters, "page") })).toEqual(filters);
  });

  it("greys other tabs against the drafts, naming fields in the address's order", () => {
    const drafts = { entry_page: { not: false, values: ["/"] }, page: { not: false, values: [] } };
    const active = inKeyOrder(draftedFields(filters, drafts));
    expect(active).toEqual(["entry_page", "country", "device"]);
    // On GA4's totals, entry pages are a breakdown of their own.
    expect(fieldState("exit_page", ctx({ active })).off).toBe("Not in GA4's daily totals");
    expect(fieldState("page", ctx({ active })).off).toBe(
      "Not with Entry page on GA4's daily totals",
    );
    const two = inKeyOrder(
      draftedFields<PageFilter["field"]>([{ field: "country", values: ["US"] }], {
        page: { not: false, values: ["/a"] },
        group: { not: false, values: ["Blog"] },
      }),
    );
    expect(fieldState("entry_page", ctx({ active: two })).off).toBe(
      "Not with Page group, Page and Country on GA4's daily totals",
    );
  });
});

describe("the pop-up", () => {
  it("closes on Back to other filters or another range, not on compare or step", () => {
    const at = (search: string) => {
      const s = parseAnalyticsSearch(parseSearch(search));
      return pickerScope(s, filtersOf(s));
    };
    const india = at("?country=IN");
    // Back from India to US: the open pop-up's draft is another view's.
    expect(at("?country=US")).not.toBe(india);
    expect(at("?not_country=IN")).not.toBe(india);
    expect(at("?country=IN&device=mobile")).not.toBe(india);
    expect(at("?country=IN&range=7d")).not.toBe(at("?country=IN&range=30d"));
    expect(at("?range=custom&from=2026-11-01&to=2026-11-07")).not.toBe(
      at("?range=custom&from=2026-11-01&to=2026-11-08"),
    );
    // Nothing the list stands on changed.
    expect(at("?country=IN&compare=previous")).toBe(india);
    expect(at("?country=IN&step=day")).toBe(india);
  });
});
