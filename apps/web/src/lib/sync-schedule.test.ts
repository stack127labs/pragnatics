import { describe, expect, it } from "vitest";
import type { Connector } from "./api.ts";
import { cadence, nextIn, syncSchedule } from "./sync-schedule.ts";

const NOW = Date.parse("2026-11-27T12:00:00Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const connector = (over: Partial<Connector> = {}): Connector => ({
  id: "c1",
  type: "gsc",
  name: "Example Search Console",
  label: "sc-domain:example.com",
  primary: false,
  status: "ok",
  lastSyncAt: at(-7 * 60),
  lastError: null,
  firstSync: null,
  key: { has: true, lastWorkedAt: null, refusedAt: null, refusedReason: null, expiresAt: null },
  schedule: { every: "1d", nextAt: at(17 * 60) },
  ...over,
});

describe("cadence", () => {
  it("says the regular cadence in words", () => {
    expect(cadence("15m")).toBe("Every 15 minutes");
    expect(cadence("1d")).toBe("Once a day");
    expect(cadence("1h")).toBe("Once an hour");
    expect(cadence("6h")).toBe("Every 6 hours");
    expect(cadence("2d")).toBe("Every 2 days");
  });
});

describe("nextIn", () => {
  it("rounds to about minutes, hours or days", () => {
    expect(nextIn(at(6), NOW)).toBe("in about 6 min");
    expect(nextIn(at(17 * 60 + 10), NOW)).toBe("in about 17 hours");
    expect(nextIn(at(50), NOW)).toBe("in about 50 min");
    expect(nextIn(at(59.8), NOW)).toBe("in about 1 hour");
    expect(nextIn(at(3 * 24 * 60), NOW)).toBe("in about 3 days");
  });

  it("says a few minutes when it is due or nearly due", () => {
    expect(nextIn(at(-30), NOW)).toBe("in a few minutes");
    expect(nextIn(at(0.5), NOW)).toBe("in a few minutes");
  });
});

describe("syncSchedule", () => {
  it("gives the cadence and the next sync, with the exact time as a title", () => {
    const line = syncSchedule(connector(), NOW);
    expect(line?.text).toBe("Once a day · next in about 17 hours");
    expect(line?.title).toMatch(/^Next sync /);
    expect(
      syncSchedule(connector({ type: "umami", schedule: { every: "15m", nextAt: at(6) } }), NOW)
        ?.text,
    ).toBe("Every 15 minutes · next in about 6 min");
  });

  it("says a few minutes when the sync is already due", () => {
    expect(syncSchedule(connector({ schedule: { every: "1d", nextAt: at(-5) } }), NOW)?.text).toBe(
      "Once a day · next in a few minutes",
    );
  });

  it("hides the row when the API gave no schedule", () => {
    expect(syncSchedule(connector({ schedule: undefined }), NOW)).toBeNull();
  });

  it("says only the cadence when Status already says paused or syncing", () => {
    for (const status of ["paused", "syncing"] as const) {
      expect(
        syncSchedule(connector({ status, schedule: { every: "1d", nextAt: null } }), NOW),
      ).toEqual({ text: "Once a day" });
    }
    expect(
      syncSchedule(connector({ firstSync: { done: false, detail: "3 of 16 months" } }), NOW),
    ).toEqual({ text: "Once a day" });
  });

  it("says only the cadence when the key needs changing", () => {
    const refused = connector({
      key: {
        has: true,
        lastWorkedAt: null,
        refusedAt: at(-60),
        refusedReason: null,
        expiresAt: null,
      },
    });
    expect(syncSchedule(refused, NOW)).toEqual({ text: "Once a day" });
  });

  it("says only the cadence when there is no next time (a history copy runs)", () => {
    expect(syncSchedule(connector({ schedule: { every: "1d", nextAt: null } }), NOW)).toEqual({
      text: "Once a day",
    });
  });

  it("keeps the next time for a failed sync: it tries again then", () => {
    expect(
      syncSchedule(connector({ status: "failing", schedule: { every: "1d", nextAt: at(90) } }), NOW)
        ?.text,
    ).toBe("Once a day · next in about 2 hours");
  });
});

describe("GA4's schedule", () => {
  it("says today's 15-minute reads and when the next whole-day sync is", () => {
    expect(syncSchedule(connector({ type: "ga4" }), NOW)?.text).toBe(
      "Today every 15 minutes, whole days once a day · next whole-day sync in about 17 hours",
    );
    expect(syncSchedule(connector({ type: "ga4", status: "paused" }), NOW)?.text).toBe(
      "Today every 15 minutes, whole days once a day",
    );
  });
});
