import { describe, expect, it } from "vitest";
import { forConnector } from "./search-connector.ts";

describe("Search Console and Bing answers for one connector", () => {
  it("adds connector=ID to the path, after any query it has", () => {
    expect(forConnector("/projects/p/gsc/totals?range=last_28_days", "c-1")).toBe(
      "/projects/p/gsc/totals?range=last_28_days&connector=c-1",
    );
    expect(forConnector("/projects/p/bing/issues", "a b")).toBe(
      "/projects/p/bing/issues?connector=a%20b",
    );
    expect(forConnector("/projects/p/gsc/sitemaps", null)).toBe("/projects/p/gsc/sitemaps");
  });
});
