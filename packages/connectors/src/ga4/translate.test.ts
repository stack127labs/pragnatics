import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ServiceFormatError } from "../types.ts";
import { GA4_REPORTS } from "./client.ts";
import {
  incompleteReasons,
  translateAccountSummaries,
  translateMetadata,
  translateProperty,
  translateReport,
} from "./translate.ts";

// Real answers from GA4 property 412345678 (Example), 2026-11-24, trimmed.
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const read = (name: keyof typeof GA4_REPORTS, file: string) =>
  translateReport(GA4_REPORTS[name].dimensions, GA4_REPORTS[name].metrics, fixture(file));

describe("GA4 answers", () => {
  it("reads day totals with days as YYYY-MM-DD and the quota left", () => {
    const daily = read("daily", "daily");
    expect(daily.rows).toHaveLength(5);
    expect(daily.rows[0]).toEqual({
      keys: ["2025-11-15"],
      values: [267, 260, 271, 307, 128, 310, 1095, 3134, 0, 0],
    });
    expect(daily.rowCount).toBe(30);
    expect(daily.timeZone).toBe("America/New_York");
    expect(daily.currency).toBe("USD");
    expect(daily.quota?.tokensPerDay?.remaining).toBeGreaterThan(0);
    expect(daily.otherRow).toBe(false);
    const rates = read("dailyRates", "daily-rates");
    expect(rates.rows[0]?.values[0]).toBeCloseTo(260.27, 2);
    expect(rates.rows[0]?.values[1]).toBeCloseTo(0.6316, 4);
  });

  it("reads every breakdown Pragnatics copies", () => {
    expect(read("pages", "pages").rows[0]?.keys).toEqual(["2025-11-15", "/trail-running-shoes"]);
    expect(read("titles", "titles").rows[0]?.keys[2]).toMatch(/Trail Running Shoes/);
    expect(read("landing", "landing").rows.map((r) => r.keys[1])).toContain("(not set)");
    expect(read("sources", "sources").rows[0]).toEqual({
      keys: ["2025-11-15", "bing", "organic", "(organic)", "Organic Search"],
      values: [198, 92, 164, 160, 0, 0],
    });
    // Countries as ISO codes (countryId), so they match Umami's.
    expect(read("geo", "geo").rows[1]?.keys).toEqual(["2025-11-15", "AE", "Abu Dhabi", "Al Ain"]);
    expect(read("tech", "tech").rows[0]?.keys).toEqual([
      "2025-11-15",
      "desktop",
      "Edge",
      "Windows",
    ]);
    expect(read("events", "events").rows[0]).toEqual({
      keys: ["2025-11-15", "page_view"],
      values: [310, 269, 0],
    });
    const split = read("split", "split");
    expect(split.rows[0]?.keys).toEqual([
      "2025-11-15",
      "/trail-running-shoes",
      "Organic Search",
      "US",
      "desktop",
    ]);
    expect(split.rowCount).toBe(196);
  });

  it("reads GA4's own users per ISO week and month", () => {
    const weeks = read("usersWeek", "users-week");
    expect(weeks.rows.find((r) => r.keys[0] === "202547")?.values).toEqual([673, 682]);
    const months = read("usersMonth", "users-month");
    expect(months.rows.find((r) => r.keys[0] === "202511")?.values).toEqual([2721, 2722]);
  });

  it("sets a bad row aside and stops on headers it did not ask for", () => {
    const answer = fixture("events") as { rows: { metricValues: { value: string }[] }[] };
    (answer.rows[0] as { metricValues: { value: string }[] }).metricValues[0] = { value: "x" };
    const events = translateReport(
      GA4_REPORTS.events.dimensions,
      GA4_REPORTS.events.metrics,
      answer,
    );
    expect(events.rows).toHaveLength(5);
    expect(events.rejected[0]?.reason).toBe("eventCount is not a number");
    expect(() => translateReport(["date"], ["sessions"], fixture("events"))).toThrow(
      ServiceFormatError,
    );
    // An empty answer has no headers and no rows.
    expect(translateReport(["date"], ["sessions"], { rowCount: 0 }).rows).toEqual([]);
  });

  it("flags the (other) row GA4 makes for rare values", () => {
    const answer = fixture("pages") as { metadata: Record<string, unknown> };
    answer.metadata.dataLossFromOtherRow = true;
    expect(
      translateReport(GA4_REPORTS.pages.dimensions, GA4_REPORTS.pages.metrics, answer).otherRow,
    ).toBe(true);
  });

  it("says why GA4 left data out, from the response metadata", () => {
    const daily = read("daily", "daily");
    expect(daily.incomplete).toEqual([]);
    expect(daily.thresholded).toBe(false);
    const answer = fixture("pages") as { metadata: Record<string, unknown> };
    Object.assign(answer.metadata, {
      subjectToThresholding: true,
      samplingMetadatas: [{ samplesReadCount: "5", samplingSpaceSize: "50" }],
      dataLossFromOtherRow: true,
      dataTruncationReasons: [
        { dataTruncationType: "DATA_TRUNCATION_TYPE_DATE_RANGE" },
        {
          dataTruncationType: "DATA_TRUNCATION_TYPE_PROPERTY",
          dataTruncationMessage: "Data before the retention date is not served.",
        },
      ],
      emptyReason: "no rows",
    });
    const report = translateReport(GA4_REPORTS.pages.dimensions, GA4_REPORTS.pages.metrics, answer);
    expect(report.incomplete).toEqual([
      "GA4 sampled the data",
      'GA4 grouped some rows into "(other)"',
      "GA4 truncated the data (DATA_TRUNCATION_TYPE_DATE_RANGE; Data before the retention date is not served.)",
      "GA4 gave no rows (no rows)",
    ]);
    // Thresholding only says the report is subject to it: not a reason by itself.
    expect(report.thresholded).toBe(true);
    expect(incompleteReasons({ subjectToThresholding: true })).toEqual([]);
    // Ordinary emptiness (no empty reason, empty lists) leaves nothing out.
    expect(
      incompleteReasons({ emptyReason: " ", samplingMetadatas: [], dataTruncationReasons: [] }),
    ).toEqual([]);
    expect(incompleteReasons({ dataTruncationReasons: [{}] })).toEqual(["GA4 truncated the data"]);
  });

  it("reads the properties a key can read and a property's settings", () => {
    expect(translateAccountSummaries(fixture("account-summaries"))).toEqual({
      properties: [
        {
          propertyId: "412345678",
          displayName: "Example",
          account: "Example Account",
          propertyType: "PROPERTY_TYPE_ORDINARY",
        },
      ],
      nextPageToken: null,
    });
    expect(translateProperty(fixture("property"))).toMatchObject({
      propertyId: "412345678",
      timeZone: "America/New_York",
      currency: "USD",
      serviceLevel: "GOOGLE_ANALYTICS_STANDARD",
    });
    const meta = translateMetadata(fixture("metadata"));
    expect(meta.dimensions).toContain("countryId");
    expect(meta.metrics).toContain("keyEvents:ad_click");
  });
});
