// Event properties for new Umami connectors: a default window of days, and a
// time-left estimate that counts only the work inside it.

import { describe, expect, it } from "vitest";
import { type CopyTurn, estimateHistory } from "./history-copy.ts";
import { DEFAULT_PROPERTIES_DAYS, umamiPropertiesDays } from "./setup.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-12-01T00:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

describe("Days of event properties for a new Umami connector", () => {
  it("defaults to 90 days, keeps a given number and drops the limit for null", () => {
    expect(DEFAULT_PROPERTIES_DAYS).toBe(90);
    expect(umamiPropertiesDays()).toEqual({ propertiesDays: 90 });
    expect(umamiPropertiesDays({ importEvents: false })).toEqual({
      importEvents: false,
      propertiesDays: 90,
    });
    expect(umamiPropertiesDays({ propertiesDays: 30 })).toEqual({ propertiesDays: 30 });
    expect(umamiPropertiesDays({ propertiesDays: null, importEvents: true })).toEqual({
      importEvents: true,
    });
  });

  it("refuses anything but a whole number of days", () => {
    for (const bad of [0, -1, 1.5, "90", 100_001, Number.NaN])
      expect(() => umamiPropertiesDays({ propertiesDays: bad }), String(bad)).toThrow(
        /whole number of days from 1 to 100000, or null for all history/,
      );
  });
});

describe("Time left for event properties with a window", () => {
  /** One turn that copied 1,000 pageviews up to `cursor`, adding `added` property events. */
  const turn = (cursor: Date, added: number, pending = added): CopyTurn => ({
    ms: 120_000,
    stats: {
      importedPageviews: 1000,
      propertyEventsProcessed: 100,
      checkedDays: 4,
      pendingPropertiesAtStart: pending - added + 100,
      pendingProperties: pending,
      sourcePageviewsLeft: 9000,
      dataCursor: cursor.toISOString(),
      phaseMs: { data: 40_000, checks: 40_000, repairs: 0, properties: 40_000 },
    },
  });

  it("counts only the pageviews still to copy inside the window", () => {
    const since = ago(90);
    // Copied up to 30 days ago, inside the window: 200 property events per 1,000 pageviews.
    const inside = estimateHistory([turn(ago(30), 200)], {
      checkDaysLeft: 0,
      propertiesSince: since,
      now: NOW,
    });
    // All 9,000 pageviews left are inside the window: 1,800 future events + 200 pending.
    expect(inside?.propertyEventsLeft).toBe(2000);
    expect(inside?.atLeast.properties).toBe(false);
  });

  it("calls the time a lower bound until a turn has copied inside the window", () => {
    const outside = estimateHistory([turn(ago(400), 0, 0)], {
      checkDaysLeft: 0,
      propertiesSince: ago(90),
      now: NOW,
    });
    expect(outside?.propertyEventsLeft).toBe(0);
    expect(outside?.atLeast.properties).toBe(true);
  });

  it("reaches zero once the window's events have their properties", () => {
    const done = estimateHistory(
      [
        {
          ms: 60_000,
          stats: {
            importedPageviews: 0,
            propertyEventsProcessed: 0,
            pendingPropertiesAtStart: 0,
            pendingProperties: 0,
            dataCaughtUp: true,
            dataCursor: NOW.toISOString(),
            phaseMs: { data: 1000, checks: 0, repairs: 0, properties: 0 },
          },
        },
      ],
      { checkDaysLeft: 0, propertiesSince: ago(90), now: NOW },
    );
    expect(done?.propertyEventsLeft).toBe(0);
    expect(done?.properties).toBe(0);
  });

  it("without a window, history outside 90 days still counts", () => {
    const all = estimateHistory([turn(ago(360), 200)], { checkDaysLeft: 0 });
    expect(all?.propertyEventsLeft).toBe(2000);
  });
});
