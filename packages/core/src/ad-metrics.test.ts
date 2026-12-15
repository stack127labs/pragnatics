// The ad metric catalog: every key a metric
// is worked out from or weighted by exists, so no metric quietly reads a
// missing value.

import { describe, expect, it } from "vitest";
import { AD_BASE_METRICS, AD_METRIC_KEYS, AD_METRICS, AD_STORED_KEYS } from "./ad-metrics.ts";

const known = new Set<string>([...AD_BASE_METRICS, ...AD_STORED_KEYS]);

describe("ad metric catalog", () => {
  it("works out and weights every metric only from keys that exist", () => {
    for (const key of AD_METRIC_KEYS) {
      const m = AD_METRICS[key];
      if (!m) throw new Error(key);
      const used =
        m.combine === "derived"
          ? [m.num, m.den, ...(m.proxy ?? [])]
          : m.combine === "weighted"
            ? [...(m.weight ? [m.weight] : []), ...(m.proxy ?? [])]
            : [];
      for (const k of used) expect(known.has(k), `${key} uses ${k}`).toBe(true);
      expect(/^[a-z_]+$/.test(key)).toBe(true);
    }
  });

  it("stores every network's own value and every count, never a derived-only metric", () => {
    for (const key of AD_STORED_KEYS) expect(AD_METRIC_KEYS).toContain(key);
    // Worked out from counts only: never stored.
    expect(AD_STORED_KEYS).not.toContain("session_rpm");
    expect(AD_STORED_KEYS).not.toContain("fill_rate");
    // A network's own value without counts is stored under the metric's key.
    expect(AD_STORED_KEYS).toContain("cpm");
    expect(AD_STORED_KEYS).toContain("auction_cpm");
  });

  it("keeps Ad Manager's fill rate apart from AdSense's coverage", () => {
    expect(AD_METRICS.fill_rate).toMatchObject({ num: "impressions", den: "ad_requests" });
    expect(AD_METRICS.coverage).toMatchObject({ num: "matched_ad_requests", den: "ad_requests" });
  });
});
