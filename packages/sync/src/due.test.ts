import { describe, expect, it } from "vitest";
import { nextSyncAt, type ScheduleState, syncEvery, UMAMI_EVERY_MS } from "./due.ts";
import { isDue } from "./schedule.ts";

const at = (iso: string) => new Date(iso);
const state = (s: Partial<ScheduleState>): ScheduleState => ({
  type: "gsc",
  paused: false,
  running: false,
  cooldownUntil: null,
  last: undefined,
  dailyCursor: null,
  addedAt: at("2026-11-01T00:00:00Z"),
  ...s,
});
const next = (s: Partial<ScheduleState>) => nextSyncAt(state(s))?.toISOString() ?? null;

describe("syncEvery", () => {
  it("is 15 minutes for Umami and a day for the others", () => {
    expect(syncEvery("umami")).toBe("15m");
    for (const type of ["gsc", "bing", "ga4", "github"]) expect(syncEvery(type)).toBe("1d");
  });
});

describe("nextSyncAt", () => {
  const ok = { status: "success", finishedAt: at("2026-11-27T10:00:00Z") };
  const failed = { status: "failed", finishedAt: at("2026-11-27T10:00:00Z") };

  it("Umami: 15 minutes after the last run, at once after a partial or failed one", () => {
    expect(next({ type: "umami", last: ok })).toBe("2026-11-27T10:15:00.000Z");
    expect(next({ type: "umami", last: { ...ok, status: "partial" } })).toBe(
      "2026-11-27T10:00:00.000Z",
    );
    expect(next({ type: "umami", last: failed })).toBe("2026-11-27T10:00:00.000Z");
    // A daily cursor means nothing to Umami.
    expect(next({ type: "umami", last: ok, dailyCursor: at("2026-11-27T12:00:00Z") })).toBe(
      "2026-11-27T10:15:00.000Z",
    );
  });

  it("daily types: a day after the last daily job", () => {
    for (const type of ["gsc", "bing", "ga4", "github"])
      expect(next({ type, last: ok, dailyCursor: at("2026-11-27T09:00:00Z") })).toBe(
        "2026-11-28T09:00:00.000Z",
      );
  });

  it("daily types: 15 minutes after a failed run, or the daily time when later", () => {
    // The daily job is long overdue: the retry wait decides.
    expect(next({ last: failed, dailyCursor: at("2026-11-20T09:00:00Z") })).toBe(
      "2026-11-27T10:15:00.000Z",
    );
    expect(next({ last: failed })).toBe("2026-11-27T10:15:00.000Z");
    // The daily job ran recently: it decides.
    expect(next({ last: failed, dailyCursor: at("2026-11-27T09:50:00Z") })).toBe(
      "2026-11-28T09:50:00.000Z",
    );
  });

  it("waits for a service cooldown when it ends later", () => {
    const cooldownUntil = at("2026-11-27T13:00:00Z");
    expect(next({ type: "umami", last: ok, cooldownUntil })).toBe("2026-11-27T13:00:00.000Z");
    expect(next({ last: failed, cooldownUntil })).toBe("2026-11-27T13:00:00.000Z");
    // An earlier cooldown changes nothing.
    expect(
      next({
        last: ok,
        dailyCursor: at("2026-11-27T09:00:00Z"),
        cooldownUntil: at("2026-11-27T11:00:00Z"),
      }),
    ).toBe("2026-11-28T09:00:00.000Z");
  });

  it("is due since it was added when it never ran", () => {
    expect(next({ type: "umami" })).toBe("2026-11-01T00:00:00.000Z");
    expect(next({ type: "ga4" })).toBe("2026-11-01T00:00:00.000Z");
  });

  it("is null while paused or running", () => {
    expect(next({ paused: true, last: ok })).toBeNull();
    expect(next({ type: "umami", running: true, last: ok })).toBeNull();
  });

  it("Umami: the worker's due check turns true exactly at nextAt", () => {
    const due = nextSyncAt(state({ type: "umami", last: ok })) as Date;
    expect(isDue(ok, new Date(due.getTime() - 1), UMAMI_EVERY_MS)).toBe(false);
    expect(isDue(ok, due, UMAMI_EVERY_MS)).toBe(true);
    for (const last of [failed, { ...ok, status: "partial" }]) {
      expect(isDue(last, nextSyncAt(state({ type: "umami", last })) as Date, UMAMI_EVERY_MS)).toBe(
        true,
      );
    }
  });
});
