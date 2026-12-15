import { describe, expect, it } from "vitest";
import type { LiveCheck, SiteReaderInfo, StatusChip } from "../../lib/page-report.ts";
import { readFailuresOf, readFailuresText, withReadFailures } from "./reader.ts";

const reader = (extra: Record<string, unknown> = {}): SiteReaderInfo =>
  ({
    inSitemap: true,
    sitemaps: [],
    lastReadAt: "2026-12-01T10:00:00Z",
    status: 200,
    redirectTo: null,
    redirectsHere: [],
    breadcrumbs: null,
    ...extra,
  }) as SiteReaderInfo;

const chips: StatusChip[] = [
  { id: "status", label: "200 OK", tone: "good", section: "technical" },
  { id: "sitemap", label: "In sitemap", tone: "neutral", section: "indexing" },
];

describe("the site reader's failed reads", () => {
  it("counts only a positive number (older servers leave it out)", () => {
    expect(readFailuresOf(null)).toBe(0);
    expect(readFailuresOf(reader())).toBe(0);
    expect(readFailuresOf(reader({ readFailures: 0 }))).toBe(0);
    expect(readFailuresOf(reader({ readFailures: "2" }))).toBe(0);
    expect(readFailuresOf(reader({ readFailures: 3 }))).toBe(3);
  });

  it("never claims the cached 200 while the newest reads failed and no live check answered", () => {
    expect(withReadFailures(chips, reader({ readFailures: 2 }), null)).toEqual([
      { id: "status", label: "Last read failed", tone: "warn", section: "indexing" },
      chips[1],
    ]);
  });

  it("adds the chip when the reader kept no status", () => {
    const noStatus = chips.filter((c) => c.id !== "status");
    expect(
      withReadFailures(noStatus, reader({ status: null, readFailures: 1 }), null)[0]?.label,
    ).toBe("Last read failed");
  });

  it("leaves the chips alone with no failures or once the live check has answered", () => {
    expect(withReadFailures(chips, reader(), null)).toBe(chips);
    expect(withReadFailures(chips, reader({ readFailures: 2 }), {} as LiveCheck)).toBe(chips);
  });

  it("says how many tries failed, in plain words", () => {
    expect(readFailuresText(reader())).toBeNull();
    expect(readFailuresText(reader({ readFailures: 1 }))).toBe("the newest try couldn't open it");
    expect(readFailuresText(reader({ readFailures: 4 }))).toBe(
      "the newest 4 tries couldn't open it",
    );
  });
});
