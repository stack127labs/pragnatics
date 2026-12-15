import type { schema } from "@pragnatics/db";
import { describe, expect, it } from "vitest";
import { runDetails, runJobs, runSummary, syncJobs, syncRunFilters } from "./sync-runs.ts";

// Stats shaped like real rows in sync_runs (copied from a dev database, numbers kept).
const S = (v: unknown) => v as schema.SyncRunStats;

describe("sync history words", () => {
  it("Umami: one regular job, pageviews, visits and events copied", () => {
    const run = S({
      more: false,
      events: 127,
      visits: 596,
      windows: 2,
      rejected: 0,
      requests: 31,
      visitors: 581,
      pageviews: 1108,
      dataCursor: "2026-11-20T23:11:47.694Z",
      properties: 39,
      checkedDays: 2,
      repairedDays: 0,
      mismatchedDays: 0,
      pendingProperties: 0,
    });
    expect(syncJobs("umami")).toEqual([]);
    expect(runJobs("umami", run)).toEqual([]);
    expect(runSummary("umami", run)).toBe("1,108 pageviews, 596 visits and 127 events copied");
    expect(runDetails("umami", run)).toEqual([
      { label: "Visitors", value: "581" },
      { label: "Days checked", value: "2" },
      { label: "Event properties copied", value: "39" },
      { label: "Requests", value: "31" },
    ]);
    // An interrupted run saved no stats.
    expect(runSummary("umami", S({}))).toBe("");
    expect(runDetails("umami", S({}))).toEqual([]);
    const quiet = S({ pageviews: 0, visits: 0, events: 0, requests: 3 });
    expect(runSummary("umami", quiet)).toBe("Nothing new to copy");
    expect(runSummary("umami", S({ pageviews: 1, visits: 1, events: 0 }))).toBe(
      "1 pageview and 1 visit copied",
    );
  });

  it("Search Console: daily, history and weekly page checks", () => {
    expect(syncJobs("gsc").map((j) => j.key)).toEqual(["daily", "history", "weekly"]);
    const daily = S({
      gsc: { days: 8, rows: 302, daily: true },
      more: false,
      rejected: 0,
      requests: 37,
    });
    expect(runJobs("gsc", daily)).toEqual(["daily"]);
    expect(runSummary("gsc", daily)).toBe("302 rows for 8 days");
    expect(runDetails("gsc", daily)).toEqual([
      { label: "Days read", value: "8" },
      { label: "Rows written", value: "302" },
      { label: "Requests", value: "37" },
    ]);
    const first = S({
      gsc: { days: 340, rows: 6833, daily: true, historyLeft: 248 },
      more: true,
      requests: 2045,
    });
    expect(runJobs("gsc", first)).toEqual(["daily", "history"]);
    expect(runSummary("gsc", first)).toBe("6,833 rows for 340 days; 248 days of history left");
    const both = S({
      gsc: {
        days: 248,
        rows: 5840,
        inspected: 7,
        historyLeft: 0,
        inspectLeft: 5,
        historyFinished: true,
      },
      requests: 1744,
    });
    expect(runJobs("gsc", both)).toEqual(["history", "weekly"]);
    expect(runSummary("gsc", both)).toBe(
      "5,840 rows for 248 days; history copy finished; 7 pages checked, 5 left",
    );
    const weekly = S({
      gsc: { days: 0, rows: 5, inspected: 5, inspectLeft: 0, weeklyFinished: true },
    });
    expect(runJobs("gsc", weekly)).toEqual(["weekly"]);
    expect(runSummary("gsc", weekly)).toBe("5 pages checked, all done");
  });

  it("Bing: daily and weekly", () => {
    expect(syncJobs("bing")).toEqual([
      { key: "daily", label: "Daily" },
      { key: "weekly", label: "Weekly" },
    ]);
    const daily = S({ bing: { rows: 11482, daily: true }, more: false, rejected: 0, requests: 11 });
    expect(runJobs("bing", daily)).toEqual(["daily"]);
    expect(runSummary("bing", daily)).toBe("11,482 rows written; daily job done");
    const weekly = S({
      bing: { rows: 10, week: "2026-11-20", weeklyDone: 10 },
      more: true,
      rejected: 0,
      requests: 11,
      propertiesRetryAt: "2026-11-23T11:55:17.417Z",
    });
    expect(runJobs("bing", weekly)).toEqual(["weekly"]);
    expect(runSummary("bing", weekly)).toBe(
      "10 rows written; weekly read of top pages and search terms: 10 checks done",
    );
    expect(runDetails("bing", weekly)).toEqual([
      { label: "Bing week", value: "Nov 20, 2026" },
      { label: "Weekly items done", value: "10" },
      { label: "Requests", value: "11" },
      { label: "Waiting until", value: "Nov 23, 2026, 11:55 UTC" },
    ]);
    const both = S({
      bing: { rows: 29746, week: "2026-11-20", daily: true, weeklyDone: 17 },
      requests: 47,
    });
    expect(runJobs("bing", both)).toEqual(["daily", "weekly"]);
    expect(
      runSummary(
        "bing",
        S({
          bing: { rows: 5, week: "2026-11-20", weeklyDone: 5, weeklyLeft: 0, weeklyFinished: true },
        }),
      ),
    ).toBe("5 rows written; weekly read of top pages and search terms finished (5 checks)");
    expect(
      runSummary(
        "bing",
        S({ bing: { rows: 6652, week: "2026-11-20", weeklyDone: 385, weeklyLeft: 858 } }),
      ),
    ).toBe(
      "6,652 rows written; weekly read of top pages and search terms: 385 checks done, 858 left for the next runs",
    );
  });

  it("GA4: daily, history, BigQuery and week and month users", () => {
    expect(syncJobs("ga4").map((j) => j.key)).toEqual(["daily", "history", "bigquery", "periods"]);
    const first = S({
      ga4: {
        rows: 2136503,
        daily: true,
        pages: 154,
        copiedFrom: "2025-10-02",
        tokensUsed: 209,
        historyLeft: 0,
        historyFinished: true,
        tokensLeftToday: 199211,
      },
      requests: 155,
    });
    expect(runJobs("ga4", first)).toEqual(["daily", "history"]);
    expect(runSummary("ga4", first)).toBe("2,136,503 rows written; history copy finished");
    const periods = S({
      ga4: { rows: 913601, pages: 392, tokensUsed: 401, periodsLeft: 0, periodsFinished: true },
    });
    expect(runJobs("ga4", periods)).toEqual(["periods"]);
    expect(runSummary("ga4", periods)).toBe("913,601 rows written; week and month users finished");
    const bq = S({
      ga4: {
        rows: 0,
        pages: 0,
        bigQuery: {
          days: 2,
          jobs: 2,
          bytes: 36056368,
          events: 17862,
          status: "ready",
          skipped: 1036,
          pageviews: 21210,
        },
        tokensUsed: 0,
      },
      requests: 24,
    });
    expect(runJobs("ga4", bq)).toEqual(["bigquery"]);
    expect(runSummary("ga4", bq)).toBe("2 days from BigQuery: 21,210 pageviews, 17,862 events");
    expect(runDetails("ga4", bq)).toEqual([
      { label: "BigQuery link", value: "Ready" },
      { label: "BigQuery days", value: "2" },
      { label: "BigQuery pageviews", value: "21,210" },
      { label: "BigQuery events", value: "17,862" },
      { label: "BigQuery query jobs", value: "2" },
      { label: "BigQuery data read", value: "34 MB" },
      { label: "BigQuery rows skipped", value: "1,036" },
      { label: "Requests", value: "24" },
    ]);
    const checked = S({
      ga4: {
        rows: 0,
        pages: 0,
        bigQuery: { days: 0, bytes: 0, events: 0, status: "ready", pageviews: 0 },
      },
      requests: 4,
    });
    expect(runJobs("ga4", checked)).toEqual([]);
    expect(runSummary("ga4", checked)).toBe("BigQuery checked: no new days");
    const pending = S({
      ga4: { rows: 0, bigQuery: { days: 0, status: "pending" } },
    });
    expect(runSummary("ga4", pending)).toBe("BigQuery: Waiting for Google's first day table");
  });

  it("GitHub: daily, new items and history", () => {
    expect(syncJobs("github").map((j) => j.key)).toEqual(["daily", "new", "history"]);
    const regular = S({
      more: false,
      github: {
        pass: "new",
        rows: 44,
        daily: true,
        pages: 12,
        skipped: ["discussions: turned off for this repo"],
        listsLeft: [],
        notModified: 4,
        passFinished: true,
        rateRemaining: 4566,
        tokenExpiresAt: "2027-11-24T15:59:07.000Z",
      },
      rejected: 0,
      requests: 16,
    });
    expect(runJobs("github", regular)).toEqual(["daily", "new"]);
    expect(runSummary("github", regular)).toBe("44 rows written; daily job done; new items read");
    expect(runDetails("github", regular)).toEqual([
      { label: "List pages read", value: "12" },
      { label: "Calls not changed", value: "4" },
      { label: "Calls left this hour", value: "4,566" },
      { label: "Skipped", value: "discussions: turned off for this repo" },
      { label: "Requests", value: "16" },
    ]);
    const stuck = S({
      github: {
        pass: "history",
        rows: 0,
        pages: 0,
        listsLeft: ["stars", "forks", "commits", "issues", "runs"],
      },
      requests: 1,
    });
    expect(runJobs("github", stuck)).toEqual(["history"]);
    expect(runSummary("github", stuck)).toBe(
      "0 rows written; history copy: 0 pages read, 5 lists left",
    );
    expect(runDetails("github", stuck)[0]).toEqual({
      label: "Lists left",
      value: "stars, forks, commits, issues, runs",
    });
  });
});

describe("sync history filters", () => {
  const q = (s: string) => new URLSearchParams(s);
  it("reads every filter", () => {
    expect(syncRunFilters("gsc", q(""))).toEqual({ limit: 50 });
    const f = syncRunFilters(
      "gsc",
      q(
        "result=failed&trigger=manual&job=weekly&from=2026-11-20T00:00:00%2B05:30&to=2026-11-21T00:00:00Z&limit=10",
      ),
    );
    expect(f).toMatchObject({ result: "failed", trigger: "manual", job: "weekly", limit: 10 });
    expect(f.from?.toISOString()).toBe("2026-11-19T18:30:00.000Z");
  });
  it("refuses mistakes in plain words", () => {
    const bad = (type: string, s: string) => () => syncRunFilters(type, q(s));
    expect(bad("gsc", "result=ok")).toThrow(/"result" as one of failed, worked/);
    expect(bad("gsc", "trigger=reimport")).toThrow(/"trigger"/);
    expect(bad("gsc", "from=yesterday")).toThrow(/"from" as a date and time/);
    expect(bad("gsc", "from=2026-11-20")).toThrow(/"from"/);
    expect(bad("gsc", "from=2026-11-21T00:00:00Z&to=2026-11-20T00:00:00Z")).toThrow(/before/);
    expect(bad("gsc", "job=bigquery")).toThrow(/daily, history, weekly/);
    expect(bad("umami", "job=daily")).toThrow(/no job to filter by/);
    expect(bad("gsc", "limit=0")).toThrow(/1 to 100/);
    expect(bad("gsc", "limit=101")).toThrow(/1 to 100/);
    expect(bad("gsc", "limit=2.5")).toThrow(/1 to 100/);
    expect(bad("gsc", "before=nonsense")).toThrow(/cursor/);
    // A cursor whose time Postgres would refuse is a 400 too, not a server error.
    const cursor = (time: string) => Buffer.from(JSON.stringify([time, 1])).toString("base64url");
    expect(bad("gsc", `before=${cursor("2026-99-99 00:00:00+00")}`)).toThrow(/cursor/);
    expect(bad("gsc", `before=${cursor("2026-02-30 10:00:00+00")}`)).toThrow(/cursor/);
    expect(bad("gsc", `before=${cursor("2026-11-27 25:00:00+00")}`)).toThrow(/cursor/);
    expect(
      syncRunFilters("gsc", q(`before=${cursor("2026-11-27 16:20:38.427123+05:30")}`)).before,
    ).toEqual({ startedAt: "2026-11-27 16:20:38.427123+05:30", id: 1 });
  });
});
