import { describe, expect, it } from "vitest";
import {
  bytesPair,
  bytesText,
  dayText,
  estimateText,
  keptFromDay,
  type RawDataEstimate,
  removesData,
} from "./raw-data.ts";

describe("raw data retention in settings", () => {
  it("keeps whole months back from this month, in the project's time zone", () => {
    const now = new Date("2026-12-01T03:00:00Z");
    expect(keptFromDay(3, "UTC", now)).toBe("2026-09-01");
    // Still 30 November in New York.
    expect(keptFromDay(3, "America/New_York", now)).toBe("2026-08-01");
    expect(keptFromDay(12, "UTC", now)).toBe("2025-12-01");
    expect(keptFromDay(60, "Nowhere/Unknown", now)).toBe("2021-12-01");
  });

  it("asks first only when the change removes data kept now", () => {
    expect(removesData("all", "12")).toBe(true);
    expect(removesData("24", "12")).toBe(true);
    expect(removesData("12", "24")).toBe(false);
    expect(removesData("12", "all")).toBe(false);
    expect(removesData("12", "12")).toBe(false);
  });

  it("writes the day in words", () => {
    expect(dayText("2026-09-01", "en-GB")).toBe("1 September 2026");
  });

  it("says how much space a month frees, when it frees little, and when it uses more", () => {
    const MB = 1024 ** 2;
    const one = (
      rawBytes: number,
      totalsBytes: number,
      saves: boolean,
      extra: Partial<RawDataEstimate["connectors"][number]> = {},
    ): RawDataEstimate => ({
      connectors: [
        {
          connectorId: "c",
          name: "Site",
          month: "2026-11",
          rawBytes,
          totalsBytes,
          saves,
          ...extra,
        },
      ],
      rawBytes,
      totalsBytes,
      saves,
    });
    expect(bytesText(3 * 1024 ** 3)).toBe("3.0 GB");
    expect(estimateText(one(760 * MB, 120 * MB, true), "en-GB")).toEqual([
      "Per month of traffic like November 2026: about 760 MB of raw rows removed, about 120 MB of saved totals added, so about 640 MB freed (an estimate).",
    ]);
    const little = estimateText(one(100 * MB, 95 * MB, false), "en-GB");
    expect(little[0]).toMatch(
      /about 100 MB of raw rows removed, about 95 MB of saved totals added \(an estimate\)\.$/,
    );
    expect(little[1]).toMatch(/frees little disk space/);
    // More space, not less: said plainly, never as a saving.
    const more = estimateText(one(100 * MB, 130 * MB, false), "en-GB");
    expect(more).toEqual([
      "Keeping less raw data would use more space on this site: about 30 MB more per month of traffic like November 2026 (about 130 MB of saved totals for about 100 MB of raw rows; an estimate).",
    ]);
    expect(more.join(" ")).not.toMatch(/freed|frees/);
    // Another site keeps the same months' raw rows; a paused connector says so.
    const shared = estimateText(
      one(760 * MB, 120 * MB, true, {
        shared: true,
        paused: "retention paused: day 2026-08-01 (site) is too large",
      }),
      "en-GB",
    );
    expect(shared[1]).toMatch(/comes back only once every site has removed its raw rows/);
    expect(shared[2]).toBe("Site: retention paused: day 2026-08-01 (site) is too large");
    expect(
      estimateText({
        connectors: [
          {
            connectorId: "c",
            name: "Site",
            month: null,
            rawBytes: 0,
            totalsBytes: 0,
            saves: false,
            note: "No raw rows stored yet.",
          },
        ],
        rawBytes: 0,
        totalsBytes: 0,
        saves: null,
      }),
    ).toEqual(["No raw rows stored yet."]);
  });
});

describe("disk space sums that add up", () => {
  const MB = 1024 ** 2;
  it("works the difference out from the rounded sizes, in one unit", () => {
    // 4.4 − 2.6 would read "4 MB … 3 MB … 1 MB" (or "2 MB") when each is rounded on its own.
    expect(bytesPair(2.6 * MB, 4.4 * MB)).toEqual({ a: "2.6 MB", b: "4.4 MB", diff: "1.8 MB" });
    // 372.4 − 148.5: rounded on its own the difference was 223.
    expect(bytesPair(372.4 * MB, 148.5 * MB)).toEqual({ a: "372 MB", b: "149 MB", diff: "223 MB" });
    expect(bytesPair(372.6 * MB, 148.4 * MB)).toEqual({ a: "373 MB", b: "148 MB", diff: "225 MB" });
    expect(bytesPair(1.5 * 1024 ** 3, 300 * MB)).toEqual({
      a: "1.5 GB",
      b: "0.3 GB",
      diff: "1.2 GB",
    });
  });

  it("says the stack's numbers so their own sum is right", () => {
    const [line] = estimateText(
      {
        connectors: [
          {
            connectorId: "c",
            name: "Umami",
            month: "2026-11",
            rawBytes: 2.4 * MB,
            totalsBytes: 3.6 * MB,
            saves: false,
          },
        ],
        rawBytes: 2.4 * MB,
        totalsBytes: 3.6 * MB,
        saves: false,
      },
      "en-GB",
    );
    expect(line).toBe(
      "Keeping less raw data would use more space on this site: about 1.2 MB more per month of traffic like November 2026 (about 3.6 MB of saved totals for about 2.4 MB of raw rows; an estimate).",
    );
  });
});
