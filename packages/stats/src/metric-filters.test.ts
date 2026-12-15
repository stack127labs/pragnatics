import { describe, expect, it } from "vitest";
import {
  checkMetricFilters,
  formatMetricFilter,
  matchesMetricFilters,
  parseMetricFilter,
} from "./metric-filters.ts";

describe("metric filters", () => {
  it("parses and formats every metric and operator", () => {
    expect(parseMetricFilter("pageviews>=100")).toEqual({
      metric: "pageviews",
      op: "gte",
      value: 100,
    });
    expect(parseMetricFilter("visitors > 50")).toEqual({
      metric: "visitors",
      op: "gt",
      value: 50,
    });
    expect(parseMetricFilter("visits<=25")).toEqual({
      metric: "visits",
      op: "lte",
      value: 25,
    });
    expect(parseMetricFilter("bounceRate>70.5")).toEqual({
      metric: "bounceRate",
      op: "gt",
      value: 70.5,
    });
    expect(parseMetricFilter("avgVisitDuration < 30")).toEqual({
      metric: "avgVisitDuration",
      op: "lt",
      value: 30,
    });
    expect(formatMetricFilter({ metric: "bounceRate", op: "gte", value: 65 })).toBe(
      "bounceRate>=65",
    );
  });

  it("refuses unknown metrics, bad operators and out-of-range numbers", () => {
    expect(() => parseMetricFilter("clicks>10")).toThrow(/Unknown performance filter/);
    expect(() => parseMetricFilter("pageviews=10")).toThrow(/Write performance filters like/);
    expect(() => parseMetricFilter("pageviews>=-1")).toThrow(/0 or more/);
    expect(() => parseMetricFilter("bounceRate>101")).toThrow(/between 0 and 100/);
    expect(() =>
      checkMetricFilters(
        Array.from({ length: 21 }, () => ({ metric: "pageviews", op: "gte", value: 1 })),
      ),
    ).toThrow(/At most 20/);
  });

  it("evaluates rows in memory and rejects null metrics", () => {
    const row = {
      pageviews: 150,
      visitors: 80,
      visits: 100,
      bounceRate: 65.5,
      avgVisitDuration: 42,
    };
    expect(
      matchesMetricFilters(row, [
        { metric: "pageviews", op: "gte", value: 150 },
        { metric: "bounceRate", op: "gt", value: 60 },
        { metric: "avgVisitDuration", op: "lte", value: 45 },
      ]),
    ).toBe(true);
    expect(matchesMetricFilters(row, [{ metric: "pageviews", op: "gt", value: 150 }])).toBe(false);
    expect(
      matchesMetricFilters({ ...row, bounceRate: null }, [
        { metric: "bounceRate", op: "lt", value: 50 },
      ]),
    ).toBe(false);
  });
});
