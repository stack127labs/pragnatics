import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, literal } from "./duck.ts";
import { computeProfile } from "./profile.ts";

describe("copy profile: revenue", () => {
  let dir: string;
  const events = async (name: string, rows: string) => {
    const copy = join(dir, name);
    await mkdir(join(copy, "events"), { recursive: true });
    const db = await connect();
    try {
      await db.run(
        `copy (select * from (values ${rows}) t(is_key_event, revenue, currency))
        to ${literal(join(copy, "events", "2026-11-24.parquet"))} (format parquet)`,
      );
    } finally {
      db.closeSync();
    }
    return copy;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pragnatics-profile-test-"));
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("an export's raw days have revenue (0) even when no event has a value", async () => {
    const copy = await events("export", "(false, null::double, null::varchar)");
    const profile = await computeProfile(copy, [["2026-11-24", "2026-11-24"]]);
    expect(profile.raw.revenue).toBe(true);
    expect(profile.raw.currencies).toEqual([]);
    expect(profile.raw.days).toEqual([["2026-11-24", "2026-11-24"]]);
  });

  it("a connector without an export and without revenue has none", async () => {
    const copy = await events("plain", "(null::boolean, null::double, null::varchar)");
    expect((await computeProfile(copy)).raw.revenue).toBe(false);
  });

  it("revenue on an event counts, with its currency", async () => {
    const copy = await events("paid", "(true, 9.5::double, 'USD'), (false, null, null)");
    const profile = await computeProfile(copy);
    expect(profile.raw).toMatchObject({ revenue: true, keyEvents: true, currencies: ["USD"] });
  });
});
