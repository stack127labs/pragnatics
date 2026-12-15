import { describe, expect, it } from "vitest";
import { BING_TIME_ZONE } from "./bing-page.ts";
import { GSC_TIME_ZONE } from "./gsc-page.ts";
import { dayKey, isNewVersion, isProjectQuery, noteKey, watchKey } from "./updates.ts";

const answer = {
  stamp: "aaa",
  connectors: [
    { id: "umami-1", type: "umami", changedAt: "2026-12-01T10:00:00.000Z" },
    { id: "bing-1", type: "bing", changedAt: "2026-12-01T07:00:00.000Z" },
  ],
};
// 1 December 2026, 12:00 UTC: the same day in UTC, Kolkata and Pacific.
const NOON = Date.parse("2026-12-01T12:00:00Z");

describe("dayKey", () => {
  it("names the day in the project's zone, Bing's and Search Console's", () => {
    expect(dayKey("Asia/Kolkata", NOON)).toBe("2026-12-01,2026-12-01,2026-12-01");
  });

  it("lists a zone once", () => {
    expect(dayKey("UTC", NOON)).toBe("2026-12-01,2026-12-01");
  });

  it("keeps the shell's zones in step with the Bing and Search Console pages", () => {
    // updates.ts writes them out so the shell doesn't load those pages' code.
    expect(dayKey(BING_TIME_ZONE, NOON)).toBe(dayKey("UTC", NOON));
    expect(dayKey(GSC_TIME_ZONE, NOON)).toBe(dayKey("UTC", NOON));
  });

  it("changes at midnight in the project's time zone", () => {
    // Midnight in Kolkata is 18:30 UTC the day before.
    const before = Date.parse("2026-12-01T18:29:00Z");
    const after = Date.parse("2026-12-01T18:31:00Z");
    expect(dayKey("Asia/Kolkata", before)).not.toBe(dayKey("Asia/Kolkata", after));
    expect(dayKey("Asia/Kolkata", after).split(",")[0]).toBe("2026-12-02");
  });

  it("changes at midnight UTC, for Bing's presets", () => {
    const before = Date.parse("2026-12-01T23:59:00Z");
    const after = Date.parse("2026-12-02T00:01:00Z");
    expect(dayKey("Asia/Kolkata", before)).not.toBe(dayKey("Asia/Kolkata", after));
  });

  it("stays the same within a day", () => {
    const a = Date.parse("2026-12-01T09:00:00Z");
    const b = Date.parse("2026-12-01T10:00:00Z");
    expect(dayKey("Asia/Kolkata", a)).toBe(dayKey("Asia/Kolkata", b));
  });
});

describe("watchKey", () => {
  const opts = { timeZone: "UTC", now: NOON };

  it("watches the project's stamp", () => {
    const a = watchKey(answer, opts);
    expect(watchKey({ ...answer, stamp: "aaa" }, opts)).toBe(a);
    expect(watchKey({ ...answer, stamp: "bbb" }, opts)).not.toBe(a);
  });

  it("changes when the day rolls over, with the same data", () => {
    const evening = Date.parse("2026-12-01T23:59:00Z");
    const night = Date.parse("2026-12-02T00:01:00Z");
    expect(watchKey(answer, { timeZone: "UTC", now: evening })).not.toBe(
      watchKey(answer, { timeZone: "UTC", now: night }),
    );
  });
});

describe("noteKey", () => {
  it("not on a project's first answer, only sets the baseline", () => {
    const seen = new Map<string, string>();
    expect(noteKey(seen, "p1", "aaa|d")).toBe(false);
    expect(seen.get("p1")).toBe("aaa|d");
  });

  it("not when nothing changed", () => {
    const seen = new Map([["p1", "aaa|d"]]);
    expect(noteKey(seen, "p1", "aaa|d")).toBe(false);
  });

  it("when the key changed, then not again for the same key", () => {
    const seen = new Map([["p1", "aaa|d"]]);
    expect(noteKey(seen, "p1", "bbb|d")).toBe(true);
    expect(noteKey(seen, "p1", "bbb|d")).toBe(false);
  });

  it("keeps each project's baseline while the person is in another", () => {
    const seen = new Map<string, string>();
    noteKey(seen, "p1", "aaa|d");
    noteKey(seen, "p2", "xxx|d");
    noteKey(seen, "p2", "yyy|d");
    // Back in p1, which synced meanwhile: refetch.
    expect(noteKey(seen, "p1", "bbb|d")).toBe(true);
  });
});

describe("isProjectQuery", () => {
  it("matches the project's queries wherever its ID sits in the key", () => {
    expect(isProjectQuery(["stats", "p1", "overview", "range=7d"], "p1")).toBe(true);
    expect(isProjectQuery(["bing", "p1", "totals"], "p1")).toBe(true);
    expect(isProjectQuery(["filter-values", "page", "", "stats", "p1", "x"], "p1")).toBe(true);
    expect(isProjectQuery(["connectors", "p1"], "p1")).toBe(true);
  });

  it("leaves other projects, global queries and the updates check alone", () => {
    expect(isProjectQuery(["stats", "p2", "overview"], "p1")).toBe(false);
    expect(isProjectQuery(["me"], "p1")).toBe(false);
    expect(isProjectQuery(["updates", "p1"], "p1")).toBe(false);
  });
});

describe("isNewVersion", () => {
  it("when the server runs another build than the page", () => {
    expect(isNewVersion("8efc146", "328ed78")).toBe(true);
  });

  it("not when they are the same", () => {
    expect(isNewVersion("8efc146", "8efc146")).toBe(false);
  });

  it("never for dev builds or a missing value", () => {
    expect(isNewVersion("dev", "8efc146")).toBe(false);
    expect(isNewVersion("8efc146", "dev")).toBe(false);
    expect(isNewVersion(undefined, "8efc146")).toBe(false);
    expect(isNewVersion("8efc146", "")).toBe(false);
  });
});
