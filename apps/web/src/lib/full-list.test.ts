import { describe, expect, it } from "vitest";
import {
  autoLoadMore,
  cellText,
  cellValue,
  countText,
  detailText,
  formats,
  fullListTotal,
  lowerBound,
  mainColumn,
  NAME_SORT,
  nextSort,
  searchRows,
  shareTextExact,
  sortFullRows,
  visibleColumns,
} from "./full-list.ts";

const columns = [
  { id: "visitors", label: "Visitors" },
  { id: "bounce", label: "Bounce rate", shortLabel: "Bounce", format: formats.percent },
  { id: "duration", label: "Visit duration", shortLabel: "Duration", format: formats.duration },
];

const rows = [
  { name: "selfh.st", values: { visitors: 134, bounce: 76, duration: 35 } },
  { name: "chatgpt.com", values: { visitors: 1104, bounce: 50, duration: 232 } },
  { name: "(not set)", values: { visitors: null, bounce: null, duration: null } },
  { name: "Twitter", values: { visitors: 134, bounce: 37, duration: 98 } },
  { name: "organic", values: { visitors: 153, bounce: 100 } },
];

type Col = (typeof columns)[number];
type R = (typeof rows)[number];
const [visitorsCol, bounceCol, durationCol] = columns as [Col, Col, Col];
const [selfhst, chatgpt, notSet, , organic] = rows as [R, R, R, R, R];

const names = (r: { name: string }[]) => r.map((x) => x.name);

describe("mainColumn", () => {
  it("is the one marked main, else the first", () => {
    expect(mainColumn(columns)?.id).toBe("visitors");
    expect(mainColumn([...columns.slice(0, 2), { ...durationCol, main: true }])?.id).toBe(
      "duration",
    );
    expect(mainColumn([])).toBeUndefined();
  });
});

describe("visibleColumns", () => {
  it("leaves out the hidden ones but never the main one", () => {
    expect(visibleColumns(columns, ["bounce", "visitors"]).map((c) => c.id)).toEqual([
      "visitors",
      "duration",
    ]);
    expect(visibleColumns(columns).length).toBe(3);
  });
});

describe("cellValue", () => {
  it("is null for a missing, null or non-finite value", () => {
    expect(cellValue(organic, "duration")).toBeNull();
    expect(cellValue(notSet, "visitors")).toBeNull();
    expect(cellValue({ name: "x", values: { a: Number.NaN } }, "a")).toBeNull();
    expect(cellValue(selfhst, "visitors")).toBe(134);
  });
});

describe("nextSort", () => {
  it("flips the same column", () => {
    expect(nextSort({ by: "visitors", dir: "desc" }, "visitors")).toEqual({
      by: "visitors",
      dir: "asc",
    });
    expect(nextSort({ by: "visitors", dir: "asc" }, "visitors").dir).toBe("desc");
  });
  it("starts another column biggest first, the name A to Z", () => {
    expect(nextSort({ by: "visitors", dir: "asc" }, "bounce")).toEqual({
      by: "bounce",
      dir: "desc",
    });
    expect(nextSort({ by: "visitors", dir: "desc" }, NAME_SORT).dir).toBe("asc");
  });
});

describe("sortFullRows", () => {
  it("sorts biggest first, ties in their order, no value last", () => {
    expect(names(sortFullRows(rows, { by: "visitors", dir: "desc" }))).toEqual([
      "chatgpt.com",
      "organic",
      "selfh.st",
      "Twitter",
      "(not set)",
    ]);
  });
  it("keeps no value last when smallest first", () => {
    expect(names(sortFullRows(rows, { by: "duration", dir: "asc" }))).toEqual([
      "selfh.st",
      "Twitter",
      "chatgpt.com",
      "(not set)",
      "organic",
    ]);
  });
  it("sorts by name, any case", () => {
    expect(names(sortFullRows(rows, { by: NAME_SORT, dir: "asc" }))).toEqual([
      "(not set)",
      "chatgpt.com",
      "organic",
      "selfh.st",
      "Twitter",
    ]);
  });
  it("does not change the rows it was given", () => {
    const copy = [...rows];
    sortFullRows(rows, { by: "visitors", dir: "asc" });
    expect(rows).toEqual(copy);
  });
});

describe("searchRows", () => {
  it("finds the search anywhere in the name, any case, trimmed", () => {
    expect(names(searchRows(rows, "  T "))).toEqual([
      "selfh.st",
      "chatgpt.com",
      "(not set)",
      "Twitter",
    ]);
    expect(names(searchRows(rows, "twit"))).toEqual(["Twitter"]);
    expect(searchRows(rows, "")).toBe(rows);
    expect(searchRows(rows, "zzz")).toEqual([]);
  });
});

describe("cellText", () => {
  it("writes with the column's format, else Top list's, and null as —", () => {
    expect(cellText(visitorsCol, 12_500_000)).toBe("12.5M");
    expect(cellText(visitorsCol, 2984)).toBe("2,984");
    expect(cellText(bounceCol, 49.6)).toBe("50%");
    expect(cellText(durationCol, 232)).toBe("3m 52s");
    expect(cellText(durationCol, null)).toBe("—");
  });
  it("puts ≥ before an at-least count in a column that marks it", () => {
    const clicks = { id: "clicks", label: "Clicks", atLeast: true };
    expect(cellText(clicks, 1370, true)).toBe("≥1,370");
    expect(cellText(clicks, 1370)).toBe("1,370");
    expect(cellText(bounceCol, 49.6, true)).toBe("50%");
    expect(cellText(clicks, null, true)).toBe("—");
  });
});

describe("shareTextExact", () => {
  it("has one decimal, and <0.1% for a tiny share", () => {
    expect(shareTextExact(1.94)).toBe("1.9%");
    expect(shareTextExact(58.04)).toBe("58.0%");
    expect(shareTextExact(0.01)).toBe("<0.1%");
    expect(shareTextExact(0)).toBe("0.0%");
  });
});

describe("countText", () => {
  it("is shown of total, never a total under shown", () => {
    expect(countText(50, 1214)).toBe("50 of 1,214");
    expect(countText(8, 3)).toBe("8 of 8");
    expect(countText(50, null)).toBe("50");
  });
});

describe("detailText", () => {
  it("lists the other columns with their short label", () => {
    expect(detailText(chatgpt, columns.slice(1))).toBe("50% bounce · 3m 52s duration");
    expect(detailText(organic, columns.slice(1))).toBe("100% bounce · — duration");
  });
});

describe("loading more on scroll", () => {
  const s = { hasMore: true, loadingMore: false, loading: false, moreFailed: false };
  it("asks while there are more and nothing is loading", () => {
    expect(autoLoadMore(s)).toBe(true);
    expect(autoLoadMore({ ...s, hasMore: false })).toBe(false);
    expect(autoLoadMore({ ...s, loadingMore: true })).toBe(false);
    expect(autoLoadMore({ ...s, loading: true })).toBe(false);
  });
  it("stops after a failed page, so it doesn't ask again and again", () => {
    expect(autoLoadMore({ ...s, moreFailed: true })).toBe(false);
  });
});

describe("fullListTotal", () => {
  const main = { id: "visits", label: "Visits" };
  const rows = [
    { name: "a", values: { visits: 30 } },
    { name: "b", values: { visits: 10 } },
    { name: "c", values: { visits: null } },
  ];

  it("is the whole list's total when given (0: no shares)", () => {
    expect(fullListTotal(rows, main, 400, true)).toBe(400);
    expect(fullListTotal(rows, main, 0)).toBe(0);
  });

  it("is the rows' sum only once every row is loaded", () => {
    expect(fullListTotal(rows, main)).toBe(40);
    expect(fullListTotal(rows, main, null, false)).toBe(40);
    // A part's sum would change as more rows load.
    expect(fullListTotal(rows, main, undefined, true)).toBe(0);
    expect(fullListTotal(rows, undefined)).toBe(0);
  });
});

describe("lowerBound", () => {
  it("is a row marked at least, in a column that says so", () => {
    const clicks = { id: "clicks", label: "Clicks", atLeast: true };
    const rate = { id: "ctr", label: "CTR" };
    expect(lowerBound({ name: "a", values: {}, atLeast: true }, clicks)).toBe(true);
    expect(lowerBound({ name: "a", values: {}, atLeast: true }, rate)).toBe(false);
    expect(lowerBound({ name: "a", values: {} }, clicks)).toBe(false);
    expect(lowerBound({ name: "a", values: {}, atLeast: true }, undefined)).toBe(false);
  });
});
