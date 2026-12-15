// The address's `pages` key (the Indexing page's picked bar row): only the
// API's parts are kept, anything else is dropped.

import { describe, expect, it } from "vitest";
import { parseAnalyticsSearch, SITE_HEALTH_PARTS } from "./analytics-search.ts";

describe("the Indexing page's bar row in the address", () => {
  it("keeps every part the list can show", () => {
    for (const part of SITE_HEALTH_PARTS)
      expect(parseAnalyticsSearch({ pages: part }).pages).toBe(part);
  });

  it("drops anything else, keeping the rest of the address", () => {
    for (const bad of ["site", "google.fine", "site.not_found ", 3, ["site.ok"], null])
      expect(parseAnalyticsSearch({ pages: bad, range: "7d" })).toMatchObject({
        pages: undefined,
        range: "7d",
      });
  });

  it("goes with the range, not instead of it", () => {
    expect(parseAnalyticsSearch({ pages: "google.unknown", range: "90d" })).toMatchObject({
      pages: "google.unknown",
      range: "90d",
    });
  });
});
