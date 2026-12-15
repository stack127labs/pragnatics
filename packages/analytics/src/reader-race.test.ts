// A refresh publishing a part while a query starts: the query listed the
// part's old files, the refresh then removed them, and DuckDB opens the
// files when the view is made. The query must try again with the new files,
// not fail.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { connect, literal } from "./duck.ts";
import { LAYOUT_VERSION, partFileName } from "./layout.ts";
import { AnalyticsEngine } from "./reader.ts";

/** Runs once, right after the next listing of the folder it names. */
const hook: { folder: string | null; after: (() => Promise<void>) | null } = {
  folder: null,
  after: null,
};
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const readdir = (async (...args: Parameters<typeof real.readdir>) => {
    const names = await real.readdir(...args);
    if (hook.after && hook.folder === args[0]) {
      const run = hook.after;
      hook.after = null;
      await run();
    }
    return names;
  }) as typeof real.readdir;
  return { ...real, readdir, default: { ...real, readdir } };
});

const CONNECTOR = "00000000-0000-4000-8000-000000000001";
const DAY = "2026-11-10";
let dir: string;
let folder: string;

/** Writes `rows` pageviews of DAY to one file. */
async function writeDay(name: string, rows: number) {
  const db = await connect();
  try {
    await db.run(
      `copy (select i::bigint as id, timestamptz '${DAY} 12:00:00+00' as viewed_at,
          i::bigint as visit_id, i::bigint as visitor_id, '/p' as page_key,
          'P' as page_title, 'example.com' as hostname
        from range(${rows}) t(i)) to ${literal(join(folder, name))} (format parquet)`,
    );
  } finally {
    db.closeSync();
  }
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "pragnatics-reader-race-"));
  folder = join(dir, CONNECTOR, "pageviews");
  await mkdir(folder, { recursive: true });
  await writeFile(
    join(dir, CONNECTOR, "manifest.json"),
    JSON.stringify({ version: LAYOUT_VERSION }),
  );
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("a query racing a refresh that replaces a part", () => {
  it("lists again and reads the new files when the listed ones were removed before the view was made", async () => {
    const old = partFileName(DAY, 1, 1, 1);
    const next = partFileName(DAY, 2, 1, 2);
    const nextTwo = partFileName(DAY, 2, 2, 2);
    await writeDay(old, 3);
    // The refresh publishes generation 2 and removes generation 1 between
    // the reader's listing and its view.
    hook.folder = folder;
    hook.after = async () => {
      await writeDay(next, 4);
      await writeDay(nextTwo, 1);
      await rm(join(folder, old));
    };
    const engine = new AnalyticsEngine(dir);
    const rows = await engine.query<{ n: number }>(
      CONNECTOR,
      sql`select count(*) as n from pageviews`,
    );
    expect(hook.after).toBeNull(); // The race did happen.
    expect(rows).toEqual([{ n: 5 }]);
  });

  it("still fails when a file it reads is broken, not removed", async () => {
    const name = partFileName("2026-11-11", null);
    await writeFile(join(folder, name), "not parquet");
    const engine = new AnalyticsEngine(dir);
    await expect(
      engine.query(CONNECTOR, sql`select count(*) as n from pageviews`),
    ).rejects.toThrow();
    await rm(join(folder, name));
  });
});
