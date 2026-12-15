import { describe, expect, it } from "vitest";
import {
  customError,
  dayStart,
  duration,
  groupRuns,
  hasFilters,
  parseSyncSearch,
  type SyncRun,
  showing,
  syncParams,
  syncsUrl,
  today,
  withFilter,
} from "./sync-history.ts";

const NOW = Date.parse("2026-11-27T12:00:00Z");

const run = (id: string, over: Partial<SyncRun> = {}): SyncRun => ({
  id,
  startedAt: "2026-11-27T10:00:00Z",
  finishedAt: "2026-11-27T10:02:10Z",
  durationMs: 130_000,
  result: "worked",
  trigger: "schedule",
  jobs: [],
  summary: "Copied 12 days",
  details: [],
  error: null,
  ...over,
});
const failed = (id: string, error: string | null = "Umami refused the key") =>
  run(id, { result: "failed", error });

describe("parseSyncSearch", () => {
  it("keeps valid filters and drops the rest", () => {
    expect(
      parseSyncSearch({ result: "failed", time: "7d", job: "pages", by: "manual", x: 1 }),
    ).toEqual({ result: "failed", time: "7d", job: "pages", by: "manual" });
    expect(parseSyncSearch({ result: "maybe", time: "1y", by: "robot", job: "" })).toEqual({});
  });

  it("keeps dates only for custom, and only real days", () => {
    expect(parseSyncSearch({ time: "7d", from: "2026-11-01" })).toEqual({ time: "7d" });
    expect(parseSyncSearch({ time: "custom", from: "2026-11-01", to: "2026-02-30" })).toEqual({
      time: "custom",
      from: "2026-11-01",
    });
  });

  it("reads a number-like job key the router parsed as a number", () => {
    expect(parseSyncSearch({ job: 123 })).toEqual({ job: "123" });
  });
});

describe("withFilter", () => {
  it("drops defaults so they stay out of the address", () => {
    expect(withFilter({ result: "failed", by: "manual" }, { result: "all" })).toEqual({
      by: "manual",
    });
    expect(withFilter({ job: "pages" }, { job: "" })).toEqual({});
  });

  it("drops the dates when the time is no longer custom", () => {
    const custom = { time: "custom", from: "2026-11-01", to: "2026-11-05" } as const;
    expect(withFilter(custom, { time: "7d" })).toEqual({ time: "7d" });
    expect(withFilter(custom, { to: "2026-11-09" })).toEqual({ ...custom, to: "2026-11-09" });
  });
});

describe("hasFilters and customError", () => {
  it("says when any filter is set", () => {
    expect(hasFilters({})).toBe(false);
    expect(hasFilters({ by: "schedule" })).toBe(true);
  });

  it("wants From on or before To", () => {
    expect(customError({ time: "custom", from: "2026-11-05", to: "2026-11-01" })).toBe(
      "From must be on or before To.",
    );
    expect(customError({ time: "custom", from: "2026-11-05", to: "2026-11-05" })).toBeNull();
    expect(customError({ time: "custom", from: "2026-11-05" })).toBeNull();
  });
});

describe("days in a time zone", () => {
  it("starts a day at midnight in the zone", () => {
    expect(dayStart("2026-11-27", "UTC")).toBe("2026-11-27T00:00:00.000Z");
    expect(dayStart("2026-11-27", "Asia/Kolkata")).toBe("2026-11-26T18:30:00.000Z");
    expect(dayStart("2026-11-27", "America/Los_Angeles")).toBe("2026-11-27T08:00:00.000Z");
    expect(dayStart("2026-11-27", "America/Los_Angeles", 1)).toBe("2026-11-28T08:00:00.000Z");
  });

  it("handles days around a clock change", () => {
    // US clocks went forward on 8 March 2026 and back on 1 November 2026.
    expect(dayStart("2026-03-08", "America/New_York")).toBe("2026-03-08T05:00:00.000Z");
    expect(dayStart("2026-03-09", "America/New_York")).toBe("2026-03-09T04:00:00.000Z");
    expect(dayStart("2026-11-02", "America/New_York")).toBe("2026-11-02T05:00:00.000Z");
    expect(dayStart("2026-12-31", "UTC", 1)).toBe("2027-01-01T00:00:00.000Z");
  });

  it("knows today in the zone", () => {
    expect(today("UTC", NOW)).toBe("2026-11-27");
    expect(today("Pacific/Kiritimati", Date.parse("2026-11-27T22:00:00Z"))).toBe("2026-11-28");
  });
});

describe("syncParams and syncsUrl", () => {
  it("sends nothing with no filters", () => {
    expect(syncParams({}, "UTC", NOW)).toEqual({});
  });

  it("turns the filters into the API's keys", () => {
    expect(
      syncParams({ result: "worked", time: "24h", job: "pages", by: "manual" }, "UTC", NOW),
    ).toEqual({
      result: "worked",
      from: "2026-11-26T12:00:00.000Z",
      job: "pages",
      trigger: "manual",
    });
    expect(syncParams({ time: "30d" }, "UTC", NOW)).toEqual({ from: "2026-10-28T12:00:00.000Z" });
  });

  it("turns custom days into instants, To's whole day included", () => {
    expect(
      syncParams({ time: "custom", from: "2026-11-01", to: "2026-11-05" }, "Asia/Kolkata", NOW),
    ).toEqual({ from: "2026-10-31T18:30:00.000Z", to: "2026-11-05T18:30:00.000Z" });
    expect(syncParams({ time: "custom", to: "2026-11-05" }, "UTC", NOW)).toEqual({
      to: "2026-11-06T00:00:00.000Z",
    });
  });

  it("gives null when From is after To", () => {
    expect(syncParams({ time: "custom", from: "2026-11-05", to: "2026-11-01" }, "UTC")).toBeNull();
  });

  it("builds the page address with the cursor and the page size", () => {
    expect(syncsUrl("p 1", "c1", { result: "failed" }, null)).toBe(
      "/projects/p%201/connectors/c1/syncs?result=failed&limit=50",
    );
    expect(syncsUrl("p1", "c1", {}, "abc")).toBe(
      "/projects/p1/connectors/c1/syncs?before=abc&limit=50",
    );
  });
});

describe("groupRuns", () => {
  it("groups failed runs in a row with the same error", () => {
    const items = groupRuns([
      run("a"),
      failed("b"),
      failed("c"),
      failed("d"),
      run("e"),
      failed("f"),
    ]);
    expect(items.map((i) => [i.kind, i.key])).toEqual([
      ["run", "a"],
      ["failures", "b"],
      ["run", "e"],
      ["run", "f"],
    ]);
    const group = items[1];
    expect(group?.kind === "failures" && group.runs.map((r) => r.id)).toEqual(["b", "c", "d"]);
    expect(group?.kind === "failures" && group.error).toBe("Umami refused the key");
  });

  it("keeps runs with different errors, or no error, apart", () => {
    const items = groupRuns([
      failed("a", "One"),
      failed("b", "Two"),
      failed("c", null),
      failed("d", null),
    ]);
    expect(items.map((i) => i.kind)).toEqual(["run", "run", "run", "run"]);
  });

  it("starts a new group after a different error", () => {
    const items = groupRuns([
      failed("a", "One"),
      failed("b", "One"),
      failed("c", "Two"),
      failed("d", "Two"),
    ]);
    expect(items.map((i) => [i.kind, i.key])).toEqual([
      ["failures", "a"],
      ["failures", "c"],
    ]);
  });

  it("keeps a group's key as older pages extend it", () => {
    const first = groupRuns([run("a"), failed("b"), failed("c")]);
    const more = groupRuns([run("a"), failed("b"), failed("c"), failed("d")]);
    expect(first[1]?.key).toBe("b");
    expect(more[1]?.key).toBe("b");
    expect(more[1]?.kind === "failures" && more[1].runs).toHaveLength(3);
  });

  it("does not change the runs it was given", () => {
    const runs = [failed("a"), failed("b")];
    groupRuns(runs);
    expect(runs.map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("words", () => {
  it("says durations plainly", () => {
    expect(duration(400)).toBe("under 1 s");
    expect(duration(45_000)).toBe("45 s");
    expect(duration(130_000)).toBe("2 min 10 s");
    expect(duration(120_000)).toBe("2 min");
    expect(duration(3_900_000)).toBe("1 h 5 min");
  });

  it("counts the syncs", () => {
    expect(showing(1)).toBe("Showing 1 sync");
    expect(showing(1234)).toBe("Showing 1,234 syncs");
  });
});

describe("days that start at a clock change", () => {
  it("starts a day whose midnight is skipped at its first moment", () => {
    // Santiago skips 00:00–01:00 on 6 Sep 2026: the day starts at 01:00 local (04:00Z).
    expect(dayStart("2026-09-06", "America/Santiago")).toBe("2026-09-06T04:00:00.000Z");
    expect(dayStart("2026-09-05", "America/Santiago", 1)).toBe("2026-09-06T04:00:00.000Z");
    // An ordinary day there, and a zone with a half-hour offset.
    expect(dayStart("2026-09-07", "America/Santiago")).toBe("2026-09-07T03:00:00.000Z");
    expect(dayStart("2026-11-20", "Asia/Kolkata")).toBe("2026-11-19T18:30:00.000Z");
  });
});
