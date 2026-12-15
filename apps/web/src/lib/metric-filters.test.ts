import { describe, expect, it } from "vitest";
import { parseAnalyticsSearch } from "./analytics-search.ts";
import { chipParts, filterText } from "./filter-chips.ts";
import {
  formatDurationSeconds,
  formatMetricFilter,
  listMetricFields,
  metricChip,
  metricFiltersOf,
  metricOptionsFor,
  parseMetricFilter,
  withMetricFilters,
} from "./metric-filters.ts";

describe("web metric filters", () => {
  it("parses, formats and round-trips URL pf parameters", () => {
    const parsed = parseAnalyticsSearch({
      pf: ["pageviews>=100", "bounceRate>70", "bounceRate>101", "bad", "pageviews>=100"],
    });
    expect(parsed.pf).toEqual(["pageviews>=100", "bounceRate>70"]);
    const list = metricFiltersOf(parsed);
    expect(list).toEqual([
      { metric: "pageviews", op: "gte", value: 100 },
      { metric: "bounceRate", op: "gt", value: 70 },
    ]);
    const updated = withMetricFilters(parsed, [
      ...list,
      { metric: "avgVisitDuration", op: "gte", value: 90 },
    ]);
    expect(updated.pf).toEqual(["pageviews>=100", "bounceRate>70", "avgVisitDuration>=90"]);
    expect(withMetricFilters(updated, []).pf).toBeUndefined();
    const parsedVisits = parseMetricFilter("visits<=5");
    expect(parsedVisits).toEqual({ metric: "visits", op: "lte", value: 5 });
    expect(parsedVisits ? formatMetricFilter(parsedVisits) : null).toBe("visits<=5");
    expect(parseMetricFilter("visitors>=-1")).toBeNull();
  });

  it("formats chips with metric labels, operators and human-readable values", () => {
    const viewsChip = metricChip({ metric: "pageviews", op: "gte", value: 1200 }, "en-US");
    expect(chipParts(viewsChip)).toEqual({ field: "Views", verb: "≥", value: "1,200" });
    expect(filterText(viewsChip)).toBe("Views ≥ 1,200");

    const bounceChip = metricChip({ metric: "bounceRate", op: "gt", value: 70.5 }, "en-US");
    expect(chipParts(bounceChip)).toEqual({ field: "Bounce rate", verb: ">", value: "70.5%" });

    const durChip = metricChip({ metric: "avgVisitDuration", op: "lte", value: 90 }, "en-US");
    expect(chipParts(durChip)).toEqual({ field: "Visit duration", verb: "≤", value: "1m 30s" });
    expect(formatDurationSeconds(3660)).toBe("1h 1m");
  });

  it("limits available metrics by breakdown and connector totals/mixed state", () => {
    expect(listMetricFields("event")).toEqual(["visitors", "visits"]);
    expect(listMetricFields("title")).toEqual(["pageviews", "visitors", "visits"]);
    expect(listMetricFields("page")).toHaveLength(5);

    const mixed = metricOptionsFor({
      by: "page",
      days: "mixed",
      service: "GA4",
      caps: {
        totals: {
          breakdowns: [{ fields: ["page"], numbers: ["visitors", "visits", "pageviews"] }],
        },
      },
    });
    expect(mixed.find((o) => o.metric === "visitors")?.disabled).toBe(true);
    expect(mixed.find((o) => o.metric === "bounceRate")?.disabled).toBe(true);
    expect(mixed.find((o) => o.metric === "avgVisitDuration")?.disabled).toBe(true);
    expect(mixed.find((o) => o.metric === "pageviews")?.disabled).toBeUndefined();

    const totalsCustom = metricOptionsFor({
      by: "page",
      days: "totals",
      range: { start: "2026-11-03", end: "2026-11-10" },
      service: "GA4",
      caps: {
        totals: {
          breakdowns: [{ fields: ["page"], numbers: ["visitors", "visits", "pageviews"] }],
        },
      },
    });
    expect(totalsCustom.find((o) => o.metric === "visitors")?.disabled).toBe(true);
    expect(totalsCustom.find((o) => o.metric === "bounceRate")?.disabled).toBe(true);
    expect(totalsCustom.find((o) => o.metric === "pageviews")?.disabled).toBeUndefined();

    const totalsOneDay = metricOptionsFor({
      by: "page",
      days: "totals",
      range: { start: "2026-11-03", end: "2026-11-03" },
      service: "GA4",
    });
    expect(totalsOneDay.find((o) => o.metric === "visitors")?.disabled).toBeUndefined();
  });
});
