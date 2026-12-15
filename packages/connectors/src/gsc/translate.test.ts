import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ServiceFormatError } from "../types.ts";
import {
  translateInspection,
  translateQuery,
  translateSitemaps,
  translateSites,
} from "./translate.ts";

/** Trimmed real answers from sc-domain:example.com (2026-11-24). */
const gscFixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

const sum = (rows: { clicks: number; impressions: number }[]) => ({
  clicks: rows.reduce((n, r) => n + r.clicks, 0),
  impressions: rows.reduce((n, r) => n + r.impressions, 0),
});

describe("Search Console translate (real answers)", () => {
  it("lists the properties the key can read, exactly as Google writes them", () => {
    expect(translateSites(gscFixture("sites"))).toEqual([
      { siteUrl: "sc-domain:example.com", permissionLevel: "siteRestrictedUser" },
    ]);
    expect(translateSites({})).toEqual([]);
  });

  it("reads Pacific days and where Google's final data ends", () => {
    const answer = translateQuery(["date"], gscFixture("date"));
    expect(answer.rejected).toEqual([]);
    expect(answer.aggregation).toBe("byProperty");
    expect(answer.firstIncompleteDate).toBe("2026-11-23");
    expect(answer.rows[0]).toEqual({
      keys: ["2026-11-15"],
      clicks: 13,
      impressions: 53,
      position: 23.132075471698112,
    });
  });

  it("reads hours with their Pacific offset and the first incomplete hour", () => {
    const answer = translateQuery(["hour"], gscFixture("hour"));
    expect(answer.rejected).toEqual([]);
    expect(answer.rows[0]?.keys).toEqual(["2026-11-23T00:00:00-08:00"]);
    expect(answer.firstIncompleteHour).toBe("2026-11-23T18:00:00-08:00");
  });

  it("shows the gaps the plan describes: hidden queries and per-page counting", () => {
    // Example, 2026-11-15: 13 clicks and 53 impressions in total.
    const queries = translateQuery(["query"], gscFixture("query"));
    expect(sum(queries.rows)).toEqual({ clicks: 9, impressions: 32 });
    const pages = translateQuery(["page"], gscFixture("page"));
    expect(pages.aggregation).toBe("byPage");
    expect(sum(pages.rows)).toEqual({ clicks: 13, impressions: 78 });
    const pairs = translateQuery(["query", "page"], gscFixture("query-page"));
    expect(pairs.rejected).toEqual([]);
    expect(pairs.rows[0]?.keys).toHaveLength(2);
    const devices = translateQuery(["device"], gscFixture("device"));
    expect(sum(devices.rows)).toEqual({ clicks: 13, impressions: 53 });
  });

  it("reads empty breakdowns (no search appearance, no branded split for Example)", () => {
    expect(translateQuery(["searchAppearance"], gscFixture("appearance")).rows).toEqual([]);
    expect(translateQuery(["brandedClassification"], gscFixture("branded")).rows).toEqual([]);
  });

  it("sets a bad row aside and stops when many rows are bad", () => {
    const good = { keys: ["running shoes"], clicks: 1, impressions: 2, position: 3 };
    const answer = translateQuery(["query"], {
      rows: [good, { keys: ["a", "b"], clicks: 1, impressions: 1 }, { keys: ["x"], clicks: -1 }],
    });
    expect(answer.rows).toEqual([{ ...good }]);
    expect(answer.rejected.map((r) => r.reason)).toEqual([
      "keys: expected 1 keys, got 2",
      "clicks: Too small: expected number to be >=0",
    ]);
    const bad = Array.from({ length: 20 }, () => ({
      keys: ["2026-13-45"],
      clicks: 1,
      impressions: 1,
    }));
    expect(() => translateQuery(["date"], { rows: bad })).toThrow(ServiceFormatError);
    expect(() => translateQuery(["date"], { rows: "nope" })).toThrow(ServiceFormatError);
  });

  it("keeps no position for rows without impressions", () => {
    const answer = translateQuery(["date"], {
      rows: [{ keys: ["2025-09-18"], clicks: 0, impressions: 0, ctr: 0, position: 0 }],
    });
    expect(answer.rows[0]?.position).toBeNull();
  });

  it("reads sitemaps with counts sent as text, and drops Google's always-0 indexed count", () => {
    const { rows, rejected } = translateSitemaps(gscFixture("sitemaps"));
    expect(rejected).toEqual([]);
    expect(rows[0]).toEqual({
      path: "https://example.com/sitemaps/stats.xml",
      type: "sitemap",
      isIndex: false,
      isPending: false,
      lastSubmitted: new Date("2026-11-04T09:38:54.477Z"),
      lastDownloaded: new Date("2026-11-04T09:38:55.256Z"),
      warnings: 0,
      errors: 0,
      contents: [{ type: "web", submitted: 1152 }],
    });
  });

  it("reads a URL inspection, and one for a URL Google does not know", () => {
    expect(translateInspection(gscFixture("inspect"), "https://example.com/")).toEqual({
      page: "https://example.com/",
      verdict: "PASS",
      coverageState: "Submitted and indexed",
      indexingState: "INDEXING_ALLOWED",
      robotsTxtState: "ALLOWED",
      pageFetchState: "SUCCESSFUL",
      lastCrawlAt: new Date("2026-11-24T00:32:36Z"),
      googleCanonical: "https://example.com/",
      userCanonical: "https://example.com/",
      crawledAs: "MOBILE",
      referringUrls: ["https://example.com/sitemap.xml", "https://example.netlify.app/"],
      sitemaps: null,
    });
    const unknown = translateInspection(gscFixture("inspect-unknown"), "https://example.com/x");
    expect(unknown.coverageState).toBe("URL is unknown to Google");
    expect(unknown.lastCrawlAt).toBeNull();
    expect(() => translateInspection({}, "https://example.com/")).toThrow(ServiceFormatError);
  });
});
