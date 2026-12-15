import { projectDaysAsk } from "@pragnatics/core/zone-ask";
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import { describe, expect, it } from "vitest";
import { inRuns, ownDays, planDays, projectWindow } from "./hours.ts";
import type { DateRange } from "./range.ts";
import { windowAsk } from "./totals.ts";

/**
 * The question the stats layer asks for a whole-site range of a project's
 * dates (planDays → cutDays → askRange / windowAsk in totals.ts).
 */
function statsAsk(
  dates: DateRange,
  ptz: string,
  tz: string,
  spans: [string, string][],
  now: number,
) {
  const zoneOn = () => tz;
  const plan = planDays(
    { ptz, zoneOn, spans: { site: spans }, windows: [projectWindow(dates, ptz)], now },
    [dates],
    "site",
  );
  const cover = plan.cover[0] ?? null;
  const own = ownDays(cover, zoneOn, tz);
  const cut = !own || own.start !== dates.start || own.end !== dates.end;
  if (!cut || !cover) return { start: dates.start, end: dates.end };
  const connector = { config: { timeZone: tz } } as unknown as AnalyticsConnectorRow;
  return windowAsk({ tz, connector }, cover);
}

describe("the question asked ahead is the question the dashboard asks (@pragnatics/core zone-ask)", () => {
  const now = Date.parse("2026-12-07T20:00:00Z");
  const all: [string, string][] = [["2026-01-01", "2026-12-31"]];
  const without = (day: string): [string, string][] => [
    [
      "2026-01-01",
      new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10),
    ],
    [
      new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10),
      "2026-12-31",
    ],
  ];
  const cases: [string, DateRange, string, string, [string, string][]][] = [
    [
      "hours everywhere",
      { start: "2026-11-08", end: "2026-12-08" },
      "America/Los_Angeles",
      "Asia/Kolkata",
      all,
    ],
    [
      "no hours at the first edge",
      { start: "2026-11-08", end: "2026-12-08" },
      "America/Los_Angeles",
      "Asia/Kolkata",
      without("2026-11-08"),
    ],
    [
      "no hours at the last edge",
      { start: "2026-11-08", end: "2026-12-08" },
      "America/Los_Angeles",
      "Asia/Kolkata",
      without("2026-12-08"),
    ],
    [
      "no hours inside",
      { start: "2026-11-08", end: "2026-12-08" },
      "America/Los_Angeles",
      "Asia/Kolkata",
      without("2026-11-20"),
    ],
    [
      "no hours at all",
      { start: "2026-11-08", end: "2026-12-08" },
      "America/Los_Angeles",
      "Asia/Kolkata",
      [],
    ],
    [
      "the other way round",
      { start: "2026-11-01", end: "2026-12-01" },
      "Asia/Kolkata",
      "America/New_York",
      all,
    ],
    [
      "a day not started yet",
      { start: "2026-12-07", end: "2026-12-08" },
      "Asia/Kolkata",
      "America/New_York",
      without("2026-12-07"),
    ],
    ["the same zone", { start: "2026-11-01", end: "2026-12-01" }, "UTC", "UTC", []],
    [
      "zones a day apart",
      { start: "2026-11-24", end: "2026-11-27" },
      "Pacific/Kiritimati",
      "Pacific/Pago_Pago",
      [],
    ],
  ];
  for (const [name, dates, ptz, tz, spans] of cases)
    it(name, () => {
      expect(
        projectDaysAsk(
          dates,
          ptz,
          () => tz,
          (day) => inRuns(spans, day),
          now,
        ),
      ).toEqual(statsAsk(dates, ptz, tz, spans, now));
    });
});
