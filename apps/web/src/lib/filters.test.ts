// The Filters component's rules for any page: drafts and Apply, the menu's
// groups, the tab a pop-up opens on, the chips and the search highlight.

import { describe, expect, it } from "vitest";
import {
  anyLimited,
  applyChanges,
  changedFields,
  chipsOf,
  defaultTab,
  draftChanged,
  draftChanges,
  draftedFields,
  draftOf,
  type FieldState,
  type Filter,
  groupState,
  matchParts,
  nextOffset,
  toggleValue,
} from "./filters.ts";

type F = "query" | "page" | "country" | "device";

const filters: Filter<F>[] = [
  { field: "query", values: ["running shoes"] },
  { field: "country", values: ["US"] },
  { field: "device", values: ["tablet"], not: true },
];

describe("a tab's draft", () => {
  const f: Filter<F>[] = [{ field: "country", values: ["US", "IN"] }];

  it("opens with the field's filter, and Apply waits for a change", () => {
    const d = draftOf(f, "country");
    expect(d).toEqual({ not: false, values: ["US", "IN"] });
    expect(draftOf(f, "page")).toEqual({ not: false, values: [] });
    expect(draftChanged(f, "country", d)).toBe(false);
    expect(draftChanged(f, "country", { ...d, values: ["IN", "US"] })).toBe(false);
    expect(draftChanged(f, "country", { ...d, not: true })).toBe(true);
    expect(draftChanged(f, "country", toggleValue(d, "US"))).toBe(true);
    // Nothing ticked either way is no filter.
    expect(draftChanged(f, "page", { not: true, values: [] })).toBe(false);
  });

  it("ticks a new value last and unticks one", () => {
    expect(toggleValue({ not: false, values: ["a"] }, "b").values).toEqual(["a", "b"]);
    expect(toggleValue({ not: false, values: ["a", "b"] }, "a").values).toEqual(["b"]);
  });
});

describe("one Apply", () => {
  it("gives each changed field with its new values, none to remove it", () => {
    const drafts = {
      country: { not: false, values: ["US", "IN"] },
      page: { not: true, values: ["/a"] },
      query: { not: false, values: [] },
      device: draftOf(filters, "device"),
    };
    expect(changedFields(filters, drafts)).toEqual(["country", "page", "query"]);
    expect(draftChanges(filters, drafts)).toEqual([
      { field: "country", values: ["US", "IN"] },
      { field: "page", values: ["/a"], not: true },
      { field: "query", values: [] },
    ]);
    expect(draftChanges(filters, {})).toEqual([]);
  });

  it("keeps a changed field's place, adds a new one last and removes an emptied one", () => {
    expect(
      applyChanges(filters, [
        { field: "country", values: ["US", "IN", "IN", ""] },
        { field: "page", values: ["/a"], not: true },
        { field: "query", values: [] },
      ]),
    ).toEqual([
      // The empty value is a value: the rows with none (Unknown, "(none)").
      { field: "country", values: ["US", "IN", ""] },
      { field: "device", values: ["tablet"], not: true },
      { field: "page", values: ["/a"], not: true },
    ]);
    expect(applyChanges(filters, [])).toBe(filters);
  });

  it("greys tabs against the drafts: a field ticked counts, one emptied doesn't", () => {
    const drafts = { page: { not: false, values: ["/a"] }, query: { not: false, values: [] } };
    expect(draftedFields(filters, drafts)).toEqual(["country", "device", "page"]);
  });
});

describe("the groups menu and a pop-up's first tab", () => {
  const off = (why: string): FieldState => ({ off: why, note: null });

  it("greys a group only when every field in it is, with the first reason", () => {
    const states = { query: off("No queries"), page: off("No pages") };
    expect(groupState<F>(["query", "page"], states, [])).toEqual({ off: "No queries", count: 0 });
    expect(groupState<F>(["query", "page", "country"], states, []).off).toBeNull();
  });

  it("counts the filtered fields of a group", () => {
    expect(groupState<F>(["country", "device", "page"], {}, filters).count).toBe(2);
  });

  it("opens on the first filtered field, else the first not greyed, else the first", () => {
    expect(defaultTab<F>(["page", "country"], {}, filters)).toBe("country");
    expect(defaultTab<F>(["page", "query"], {}, [])).toBe("page");
    expect(defaultTab<F>(["page", "query"], { page: off("x") }, [])).toBe("query");
    expect(defaultTab<F>(["page"], { page: off("x") }, [])).toBe("page");
  });

  it("shows the menu's note only when a field is greyed or noted", () => {
    expect(anyLimited({ page: { off: null, note: null } })).toBe(false);
    expect(anyLimited({ page: { off: null, note: "Only 24 – 29 Nov" } })).toBe(true);
    expect(anyLimited({ page: off("x") })).toBe(true);
  });
});

describe("chips, the highlight and paging", () => {
  it("names each chip by its field's label and the page's value names", () => {
    expect(
      chipsOf(
        filters,
        (f) => f.toUpperCase(),
        (_, v) => `<${v}>`,
      ),
    ).toEqual([
      { id: "query", field: "QUERY", values: ["<running shoes>"] },
      { id: "country", field: "COUNTRY", values: ["<US>"] },
      { id: "device", field: "DEVICE", values: ["<tablet>"], not: true },
    ]);
  });

  it("cuts a value around the search for its highlight", () => {
    expect(matchParts("/shop/trail-shoe-sizes", "Shoe")).toEqual([
      "/shop/trail-",
      "shoe",
      "-sizes",
    ]);
    expect(matchParts("/blog", "x")).toBeNull();
    expect(matchParts("/blog", " ")).toBeNull();
  });

  it("asks for the next page from the rows loaded so far", () => {
    expect(nextOffset([])).toBe(0);
    expect(nextOffset([{ rows: Array(50) }, { rows: Array(50) }])).toBe(100);
  });
});
