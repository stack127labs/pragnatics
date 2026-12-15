import { describe, expect, it } from "vitest";
import { canonicalTimeZone, readableZone, timeZones } from "./time-zones.ts";

describe("time zones in forms", () => {
  it("lists each zone once, under the names the API saves", () => {
    const zones = timeZones(new Date("2026-12-06T00:00:00Z")).map((z) => z.zone);
    expect(zones[0]).toBe("UTC");
    expect(zones).toContain("Asia/Kolkata");
    expect(zones).toContain("Asia/Kathmandu");
    expect(zones).not.toContain("Asia/Calcutta");
    expect(new Set(zones).size).toBe(zones.length);
    expect(canonicalTimeZone("Asia/Calcutta")).toBe("Asia/Kolkata");
  });

  it("gives each zone its offset now", () => {
    const kolkata = timeZones(new Date("2026-12-06T00:00:00Z")).find(
      (z) => z.zone === "Asia/Kolkata",
    );
    expect(kolkata?.offset).toBe("GMT+5:30");
    expect(readableZone("America/New_York")).toBe("America/New York");
  });
});
