import { describe, expect, it } from "vitest";
import { chartSteps, stepSpans } from "./step-spans.ts";

type Part = { from: string; to: string; timeZone: string; unavailable?: string };

/** A mixed chart answer: its parts (each run of days in its own time zone) and steps. */
const answer = (
  step: "hour" | "day" | "week" | "month",
  times: string[],
  parts: Part[],
  timeZone = "Asia/Kolkata",
) => ({
  meta: {
    timeZone,
    range: {
      start: "",
      end: "",
      from: parts[0]?.from as string,
      to: parts.at(-1)?.to as string,
    },
    parts: parts.map((p) => ({ days: "totals" as const, start: "", end: "", ...p })),
  },
  step,
  points: times.map((time) => ({ time })),
});

const kinds = (a: ReturnType<typeof answer>) =>
  chartSteps(a).map((x) => [x.time.slice(0, 10), x.kind]);

// A GA4 property in New York, a project in India: totals days (New York's)
// up to New York's 24 Nov, raw days (India's) to India's 9 Dec 10:30, which
// is New York's 9 Dec 00:00, then New York's 9 Dec.
const NY_IN = [
  {
    from: "2026-10-01T04:00:00.000Z",
    to: "2026-11-24T05:00:00.000Z",
    timeZone: "America/New_York",
  },
  { from: "2026-11-24T05:00:00.000Z", to: "2026-12-09T05:00:00.000Z", timeZone: "Asia/Kolkata" },
  {
    from: "2026-12-09T05:00:00.000Z",
    to: "2026-12-10T05:00:00.000Z",
    timeZone: "America/New_York",
  },
];

describe("chart steps where two time zones' days meet", () => {
  it("draws a month a few hours short with its exact instants", () => {
    const a = answer("month", ["2026-10-01T00:00", "2026-11-01T00:00", "2026-12-01T00:00"], NY_IN);
    const steps = chartSteps(a);
    expect(steps.map((x) => x.kind)).toEqual(["whole", "seam", "whole"]);
    // New York's 1 Nov 00:00 to India's 1 Dec 00:00: 29 days 14.5 hours.
    expect(steps[1]?.seam).toEqual({
      from: "2026-11-01T04:00:00.000Z",
      to: "2026-11-30T18:30:00.000Z",
      fromTimeZone: "America/New_York",
      toTimeZone: "Asia/Kolkata",
    });
    expect(stepSpans(a)[1]?.spans).toEqual([
      { from: Date.parse("2026-11-01T04:00:00Z"), to: Date.parse("2026-11-30T18:30:00Z") },
    ]);
  });

  it("draws the week the seam falls in (6 days 13.5 hours)", () => {
    const a = answer(
      "week",
      ["2026-11-16T00:00", "2026-11-23T00:00", "2026-11-30T00:00", "2026-12-07T00:00"],
      NY_IN,
    );
    expect(kinds(a)).toEqual([
      ["2026-11-16", "whole"],
      ["2026-11-23", "seam"],
      ["2026-11-30", "whole"],
      ["2026-12-07", "whole"],
    ]);
    const seam = chartSteps(a)[1]?.seam;
    expect(Date.parse(seam?.to ?? "") - Date.parse(seam?.from ?? "")).toBe(
      (6 * 24 + 13.5) * 3_600_000,
    );
  });

  it("leaves the days where the zones meet blank, with no instants", () => {
    const a = answer(
      "day",
      [
        "2026-11-23T00:00",
        "2026-11-24T00:00",
        "2026-11-25T00:00",
        "2026-12-08T00:00",
        "2026-12-09T00:00",
      ],
      NY_IN,
    );
    expect(kinds(a)).toEqual([
      ["2026-11-23", "whole"],
      ["2026-11-24", "blankSeam"],
      ["2026-11-25", "whole"],
      ["2026-12-08", "whole"],
      ["2026-12-09", "blankSeam"],
    ]);
    const steps = chartSteps(a);
    // India's 24th from 10:30 only (New York's 24th starts there).
    expect(steps[1]?.seam?.fromTimeZone).toBe("America/New_York");
    expect(steps[1]?.seam?.toTimeZone).toBe("Asia/Kolkata");
    // India's 9th up to 10:30, then New York's whole 9th: 34.5 hours.
    expect(Date.parse(steps[4]?.seam?.to ?? "") - Date.parse(steps[4]?.seam?.from ?? "")).toBe(
      34.5 * 3_600_000,
    );
    expect(stepSpans(a).map((x) => x.spans.length)).toEqual([1, 0, 1, 1, 0]);
  });

  // Pago Pago (UTC−11) and Kiritimati (UTC+14): their midnights 25 hours apart.
  const FAR = [
    {
      from: "2026-10-01T11:00:00.000Z",
      to: "2026-11-24T11:00:00.000Z",
      timeZone: "Pacific/Pago_Pago",
    },
    {
      from: "2026-11-24T11:00:00.000Z",
      to: "2026-12-09T10:00:00.000Z",
      timeZone: "Pacific/Kiritimati",
    },
  ];

  it("leaves a week or month off by a day or more blank", () => {
    const weeks = answer(
      "week",
      ["2026-11-16T00:00", "2026-11-23T00:00", "2026-11-30T00:00"],
      FAR,
      "Pacific/Kiritimati",
    );
    // 23 Nov (Pago Pago) to 30 Nov (Kiritimati): 5 days 23 hours, 25 hours short.
    expect(kinds(weeks)).toEqual([
      ["2026-11-16", "whole"],
      ["2026-11-23", "blankSeam"],
      ["2026-11-30", "whole"],
    ]);
    expect(stepSpans(weeks)[1]?.spans).toEqual([]);
    const months = answer(
      "month",
      ["2026-10-01T00:00", "2026-11-01T00:00", "2026-12-01T00:00"],
      FAR,
      "Pacific/Kiritimati",
    );
    expect(kinds(months).map(([, k]) => k)).toEqual(["whole", "blankSeam", "whole"]);
  });

  it("keeps hours whole, and a project in GA4's own time zone unaffected", () => {
    const hours = answer(
      "hour",
      ["2026-11-24T09:00", "2026-11-24T10:00", "2026-11-24T11:00"],
      NY_IN,
    );
    expect(chartSteps(hours).map((x) => x.kind)).toEqual(["whole", "whole", "whole"]);
    const same = NY_IN.map((p) => ({ ...p, timeZone: "America/New_York" }));
    const days = answer("day", ["2026-11-23T00:00", "2026-11-24T00:00"], same, "America/New_York");
    const weeks = answer(
      "week",
      ["2026-11-16T00:00", "2026-11-23T00:00"],
      same,
      "America/New_York",
    );
    // Their parts meet at New York's midnights: every step whole, no seam.
    for (const a of [days, weeks])
      for (const x of chartSteps(a)) {
        expect(x.kind).toBe("whole");
        expect(x.seam).toBeUndefined();
      }
  });

  it("says a step a left-out part cuts is a gap, not two time zones", () => {
    // One time zone, a left-out middle part (a filter its days can't answer).
    const a = answer(
      "week",
      ["2026-11-02T00:00", "2026-11-09T00:00", "2026-11-16T00:00", "2026-11-23T00:00"],
      [
        { from: "2026-11-02T00:00:00.000Z", to: "2026-11-10T00:00:00.000Z", timeZone: "UTC" },
        {
          from: "2026-11-10T00:00:00.000Z",
          to: "2026-11-20T00:00:00.000Z",
          timeZone: "UTC",
          unavailable: "x",
        },
        { from: "2026-11-20T00:00:00.000Z", to: "2026-11-30T00:00:00.000Z", timeZone: "UTC" },
      ],
      "UTC",
    );
    const steps = chartSteps(a);
    expect(steps.map((x) => x.kind)).toEqual(["whole", "gap", "gap", "whole"]);
    expect(steps.every((x) => !x.seam)).toBe(true);
  });
});
