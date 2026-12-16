import type { AnalyticsEngine } from "@pragnatics/analytics";
import type { Database } from "@pragnatics/db";
import { describe, expect, it } from "vitest";
import { ApiResponseCache } from "./response-cache.ts";

const PROJECT = "00000000-0000-4000-8000-000000000001";

/** A cache whose version reads wait until the test lets them finish. */
function setup() {
  const waiting: (() => void)[] = [];
  const db = {
    execute: () => new Promise((done) => waiting.push(() => done([{ analytics_ids: [] }]))),
  } as unknown as Database;
  const cache = new ApiResponseCache(db, { dir: "/nowhere" } as AnalyticsEngine);
  return { cache, waiting };
}

describe("version checks around a write", () => {
  it("shares one check between requests at the same moment", async () => {
    const { cache, waiting } = setup();
    const both = [cache.versionOf(PROJECT), cache.versionOf(PROJECT)];
    expect(waiting).toHaveLength(1);
    waiting[0]?.();
    const [a, b] = await Promise.all(both);
    expect(a).toBe(b);
  });

  for (const bump of ["bumpProject", "bumpAll"] as const)
    it(`starts a new check after ${bump}, even while an older one runs`, async () => {
      const { cache, waiting } = setup();
      const before = cache.versionOf(PROJECT);
      cache[bump](PROJECT);
      const after = cache.versionOf(PROJECT);
      expect(waiting).toHaveLength(2);
      for (const finish of waiting) finish();
      expect(await after).not.toBe(await before);
    });
});
