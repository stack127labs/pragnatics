import { describe, expect, it } from "vitest";
import {
  barWidth,
  firstRows,
  isExternal,
  listTotal,
  shareOf,
  shareText,
  sortRows,
  topValue,
  valueText,
} from "./top-list.ts";

const rows = [
  { name: "/about", value: 312 },
  { name: "/", value: 4210 },
  { name: "/blog", value: null },
  { name: "/Blog/First-Post", value: 2984 },
  { name: "/privacy", value: 312 },
];

describe("sortRows", () => {
  it("puts the biggest first, ties in their order, no value last", () => {
    expect(sortRows(rows).map((r) => r.name)).toEqual([
      "/",
      "/Blog/First-Post",
      "/about",
      "/privacy",
      "/blog",
    ]);
  });
  it("doesn't change the list it was given", () => {
    const copy = [...rows];
    sortRows(rows);
    expect(rows).toEqual(copy);
  });
});

describe("listTotal and shareOf", () => {
  it("adds up the rows, skipping missing values", () => {
    expect(listTotal(rows)).toBe(4210 + 2984 + 312 + 312);
  });
  it("uses the given total (the whole list), not the rows shown", () => {
    expect(listTotal(rows, 20_000)).toBe(20_000);
    expect(shareOf(4210, 20_000)).toBeCloseTo(21.05);
  });
  it("keeps a given total of 0 (no shares) and ignores a missing one", () => {
    expect(listTotal(rows, 0)).toBe(0);
    expect(shareOf(100, listTotal(rows, 0))).toBeNull();
    expect(listTotal(rows, null)).toBe(7818);
    expect(listTotal(rows, Number.NaN)).toBe(7818);
  });
  it("counts a negative value as 0 in the sum", () => {
    const sum = listTotal([
      { name: "a", value: 100 },
      { name: "b", value: -50 },
    ]);
    expect(sum).toBe(100);
    expect(shareOf(100, sum)).toBe(100);
    expect(shareOf(-50, sum)).toBe(0);
  });
  it("has no share without a value or a total", () => {
    expect(shareOf(null, 100)).toBeNull();
    expect(shareOf(5, 0)).toBeNull();
    expect(listTotal([])).toBe(0);
  });
  it("writes the share like the analytics page", () => {
    expect(shareText(53.8)).toBe("54%");
    expect(shareText(0.2)).toBe("<1%");
    expect(shareText(0)).toBe("0%");
  });
});

describe("barWidth", () => {
  it("is full for the top row and in proportion below it", () => {
    const top = topValue(rows);
    expect(top).toBe(4210);
    expect(barWidth(4210, top)).toBe(100);
    expect(barWidth(2105, top)).toBe(50);
  });
  it("keeps a sliver for a tiny value, none for 0 or no value", () => {
    expect(barWidth(3, 12_500_000)).toBe(1);
    expect(barWidth(0, 100)).toBeNull();
    expect(barWidth(null, 100)).toBeNull();
    expect(barWidth(5, 0)).toBeNull();
  });
});

describe("valueText", () => {
  it("is exact with separators under a million", () => {
    expect(valueText(3)).toBe("3");
    expect(valueText(2984)).toBe("2,984");
    expect(valueText(125_000)).toBe("125,000");
    expect(valueText(999_999)).toBe("999,999");
  });
  it("is short from a million", () => {
    expect(valueText(1_000_000)).toBe("1M");
    expect(valueText(12_500_000)).toBe("12.5M");
  });
});

describe("firstRows", () => {
  const many = Array.from({ length: 12 }, (_, i) => i);
  it("shows 10 by default and says there are more", () => {
    expect(firstRows(many)).toEqual({ shown: many.slice(0, 10), more: true });
  });
  it("has no more when the list fits", () => {
    expect(firstRows(many.slice(0, 10))).toEqual({ shown: many.slice(0, 10), more: false });
    expect(firstRows(many, 5).shown).toHaveLength(5);
    expect(firstRows(many, 0).shown).toHaveLength(1);
  });
});

describe("isExternal", () => {
  it("is true for other sites only", () => {
    expect(isExternal("https://google.com")).toBe(true);
    expect(isExternal("//cdn.example.com/x")).toBe(true);
    expect(isExternal("/p/example/pages")).toBe(false);
    expect(isExternal("?page=/about")).toBe(false);
  });
});
