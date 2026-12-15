// The counting copy on a small machine and with many sites: a big part is
// written in chunks of a set number of rows that stop and go on (X8), its
// files are published so that no stop loses rows or shows half a part, what
// a forced stop left behind is removed, and every connector gets its turn (X7).

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  addTestConnector,
  createDb,
  ensurePartitions,
  markAnalytics,
  resetDatabase,
  schema,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AnalyticsEngine,
  analyticsWaiting,
  refreshAllAnalytics,
  refreshAnalytics,
} from "./index.ts";
import { liveFiles } from "./layout.ts";

/**
 * A forced stop at a chosen rename: `stopAt` sees each rename, and the one it
 * returns "before" or "after" for stops the refresh there (once).
 */
const crash: { stopAt: ((from: string, to: string) => "before" | "after" | null) | null } = {
  stopAt: null,
};
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const rename = async (from: string, to: string) => {
    const when = crash.stopAt?.(from, to) ?? null;
    if (when) crash.stopAt = null;
    if (when === "before") throw new Error("forced stop");
    await real.rename(from, to);
    if (when === "after") throw new Error("forced stop");
  };
  return { ...real, rename, default: { ...real, rename } };
});

const url = process.env.TEST_DATABASE_URL;
const DAY = "2026-11-10";

/**
 * A deadline that lets `checks` deadline checks pass, then has passed: the
 * refresh starts a part and stops after its first chunk, whatever the
 * machine's speed.
 */
const deadlineAfter = (checks: number) => {
  let left = checks;
  return { valueOf: () => (left-- > 0 ? Number.MAX_SAFE_INTEGER : 0) } as unknown as Date;
};

describe("liveFiles: readers see one whole version of a part", () => {
  it("prefers the single file, else the newest generation with all its files", () => {
    const names = (files: string[]) => liveFiles(files).map((f) => f.name);
    expect(names(["2026-11-10.parquet", "2026-11-10.g2.1of2.parquet"])).toEqual([
      "2026-11-10.parquet",
    ]);
    // Generation 3 is still being moved in: generation 2 is the whole one.
    expect(
      names([
        "2026-11-10.g2.2of2.parquet",
        "2026-11-10.g3.1of3.parquet",
        "2026-11-10.g2.1of2.parquet",
        "2026-11-10.g3.3of3.parquet",
        "2026-11-09.parquet",
        "notes.txt",
      ]),
    ).toEqual(["2026-11-09.parquet", "2026-11-10.g2.1of2.parquet", "2026-11-10.g2.2of2.parquet"]);
    // Half a generation and nothing older: no files for that part.
    expect(names(["2026-11-10.g1.1of2.parquet"])).toEqual([]);
  });
});

describe.skipIf(!url)("counting copy: resumable parts and fair turns", () => {
  let conn: ReturnType<typeof createDb>;
  let dir: string;
  let projectId: string;

  /** A connector with one visitor and visit, for its pageviews. */
  const connector = async (name: string) => {
    const id = (await addTestConnector(conn.db, projectId, { type: "umami", name })).id;
    const [vr] = await conn.db
      .insert(schema.visitors)
      .values({
        connectorId: id,
        sourceVisitorId: `${name}-v`,
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      })
      .returning();
    const [vi] = await conn.db
      .insert(schema.visits)
      .values({
        connectorId: id,
        visitorId: vr?.id ?? 0,
        sourceVisitId: `${name}-s`,
        startedAt: new Date(),
        endedAt: new Date(),
      })
      .returning();
    return { id, visitorId: vr?.id ?? 0, visitId: vi?.id ?? 0 };
  };
  type Site = Awaited<ReturnType<typeof connector>>;

  /**
   * `n` pageviews on DAY, one per hour from `fromHour` (or all in that hour
   * with `oneHour`), marked as a sync would.
   */
  const pageviews = async (site: Site, tag: string, n: number, fromHour = 0, oneHour = false) => {
    for (let i = 0; i < n; i++) {
      const hour = oneHour ? fromHour : (fromHour + i) % 24;
      const at = `${DAY}T${String(hour).padStart(2, "0")}:30:${String(i % 60).padStart(2, "0")}Z`;
      await conn.db.execute(sql`
        insert into pageviews (viewed_at, connector_id, visit_id, visitor_id,
          source_pageview_id, url_path, page_key)
        values (${at}::timestamptz, ${site.id}, ${site.visitId}, ${site.visitorId},
          ${`${tag}-${i}`}, '/p', '/p')`);
    }
    await markAnalytics(conn.db, site.id, "pageviews", [DAY]);
  };
  const count = async (site: Site) =>
    (
      await new AnalyticsEngine(dir).query<{ n: number }>(
        site.id,
        sql`select count(*) as n from pageviews`,
      )
    )[0]?.n;
  const files = async (site: Site) => (await readdir(join(dir, site.id, "pageviews"))).sort();
  const progressOf = async (site: Site) =>
    JSON.parse(
      await readFile(join(dir, site.id, ".tmp", `pageviews-${DAY}`, "progress.json"), "utf8"),
    );
  /** Stops at the `nth` move of a chunk file into the part's folder, before or after it. */
  const stopAtMove = (nth: number, when: "before" | "after") => {
    let seen = 0;
    crash.stopAt = (from, to) =>
      basename(dirname(to)) === "pageviews" && basename(from).startsWith("chunk-") && ++seen === nth
        ? when
        : null;
  };

  beforeAll(async () => {
    conn = createDb(url as string);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-analytics-resume-"));
    await resetDatabase(conn.db);
    await ensurePartitions(
      conn.db,
      new Date("2026-11-01T00:00:00Z"),
      new Date("2026-11-30T00:00:00Z"),
    );
    const [p] = await conn.db.insert(schema.projects).values({ name: "Site" }).returning();
    projectId = p?.id ?? "";
  });
  afterAll(async () => {
    crash.stopAt = null;
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("writes a big part in chunks of rows that stop at the deadline and go on next time", async () => {
    const site = await connector("big");
    await pageviews(site, "a", 3);
    // Build the copy first: three rows, one chunk, one file.
    expect((await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 })).status).toBe("done");
    expect(await count(site)).toBe(3);
    expect(await files(site)).toEqual([`${DAY}.parquet`]);

    // 20 more rows, all in one hour: chunks are cut by rows, not by hours.
    await pageviews(site, "b", 20, 7, true);
    const work = join(dir, site.id, ".tmp", `pageviews-${DAY}`);
    const stopped = await refreshAnalytics(conn, site.id, {
      dir,
      chunkRows: 5,
      deadline: deadlineAfter(1),
    });
    expect(stopped.status).toBe("more");
    expect(await analyticsWaiting(conn, site.id)).toBe(1);
    expect(await progressOf(site)).toMatchObject({ files: 1, rows: 5 });
    // Readers still see the old file until the part is done.
    expect(await count(site)).toBe(3);

    // A forced stop in the middle of the next chunk left a CSV and half a
    // chunk file, and an older version left loose temp files and the work of
    // a part with no mark.
    await writeFile(join(work, "chunk.csv"), "half,a,row");
    await writeFile(join(work, "chunk-0001.parquet.part"), "half a parquet");
    await writeFile(join(work, "chunk-0001.parquet"), "half a parquet");
    await writeFile(join(dir, site.id, ".tmp", `pageviews-${DAY}-123.csv`), "x");
    await mkdir(join(dir, site.id, ".tmp", "pageviews-2026-11-02"));

    // Two more stops: it goes on from the saved chunk each time.
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5, deadline: deadlineAfter(2) });
    expect(await progressOf(site)).toMatchObject({ files: 3, rows: 15 });
    expect((await readdir(join(dir, site.id, ".tmp"))).sort()).toEqual([`pageviews-${DAY}`]);
    expect(await readdir(work)).not.toContain("chunk.csv");

    // Finished: every row once, as five files (chunks of 5, 5, 5, 5 and 3),
    // the mark gone and nothing left in .tmp.
    const done = await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    expect(done).toMatchObject({ status: "done", parts: 1, waiting: 0 });
    expect(await count(site)).toBe(23);
    expect(await files(site)).toEqual([1, 2, 3, 4, 5].map((i) => `${DAY}.g1.${i}of5.parquet`));
    expect(await readdir(join(dir, site.id, ".tmp"))).toEqual([]);
    // Days read by a question still find the part's files.
    const [day] = await new AnalyticsEngine(dir).query<{ n: number }>(
      site.id,
      sql`select count(*) as n from pageviews`,
      { ranges: [[new Date(`${DAY}T00:00:00Z`), new Date(`${DAY}T23:59:59Z`)]] },
    );
    expect(day?.n).toBe(23);

    // Smaller again: back to one file, the generation removed.
    await conn.db.execute(sql`delete from pageviews where connector_id = ${site.id}
      and source_pageview_id like 'b-%'`);
    await markAnalytics(conn.db, site.id, "pageviews", [DAY]);
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    expect(await count(site)).toBe(3);
    expect(await files(site)).toEqual([`${DAY}.parquet`]);
  });

  it("never loses a published chunk when stopped after moving it in (the old probe)", async () => {
    // One file published, then a stop before the work folder was removed:
    // the next refresh must find the published file, not take it for empty.
    const site = await connector("probe");
    await pageviews(site, "a", 3);
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 20 });
    await pageviews(site, "b", 9, 3);
    stopAtMove(1, "after");
    await expect(refreshAnalytics(conn, site.id, { dir, chunkRows: 20 })).rejects.toThrow(
      "forced stop",
    );
    expect(await count(site)).toBe(12);
    expect(await analyticsWaiting(conn, site.id)).toBe(1);
    const again = await refreshAnalytics(conn, site.id, { dir, chunkRows: 20 });
    expect(again).toMatchObject({ status: "done", parts: 1, waiting: 0 });
    expect(await count(site)).toBe(12);
    expect(await files(site)).toEqual([`${DAY}.parquet`]);
    expect(await readdir(join(dir, site.id, ".tmp"))).toEqual([]);
  });

  it("rewrites the profile after a stop between a part's mark and the profile", async () => {
    // An older day published, its mark deleted, then a stop before the
    // profile was rewritten: the next refresh, with nothing marked, must
    // still bring the profile up to date (the older day in the copy's days).
    const site = await connector("profile");
    await pageviews(site, "a", 2);
    await refreshAnalytics(conn, site.id, { dir });
    const older = "2026-11-09";
    await conn.db.execute(sql`
      insert into pageviews (viewed_at, connector_id, visit_id, visitor_id,
        source_pageview_id, url_path, page_key)
      values (${`${older}T10:00:00Z`}::timestamptz, ${site.id}, ${site.visitId},
        ${site.visitorId}, 'older', '/p', '/p')`);
    await markAnalytics(conn.db, site.id, "pageviews", [older]);
    // The work folder is retired as the part starts, and again just after
    // its mark is deleted: stop at the second.
    let retires = 0;
    crash.stopAt = (from, to) =>
      basename(from) === `pageviews-${older}` &&
      basename(to).startsWith("retired-") &&
      ++retires === 2
        ? "before"
        : null;
    await expect(refreshAnalytics(conn, site.id, { dir })).rejects.toThrow("forced stop");
    expect(await analyticsWaiting(conn, site.id)).toBe(0);
    const again = await refreshAnalytics(conn, site.id, { dir });
    expect(again).toMatchObject({ status: "done", parts: 0 });
    const profile = await new AnalyticsEngine(dir).profile(site.id);
    expect(profile.raw).toMatchObject({ from: older, to: DAY });
    expect(await count(site)).toBe(3);
    await expect(readFile(join(dir, site.id, "profile.stale"))).rejects.toThrow();
  });

  it("shows the old part until every chunk is moved in, and finishes the move after a stop", async () => {
    const site = await connector("halfway");
    await pageviews(site, "a", 3);
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    await pageviews(site, "b", 9, 3);
    // 12 rows in chunks of 5: three files. Stop after the first is moved in.
    stopAtMove(2, "before");
    await expect(refreshAnalytics(conn, site.id, { dir, chunkRows: 5 })).rejects.toThrow(
      "forced stop",
    );
    expect(await files(site)).toEqual([`${DAY}.g1.1of3.parquet`, `${DAY}.parquet`]);
    expect(await count(site)).toBe(3);
    expect(await analyticsWaiting(conn, site.id)).toBe(1);
    // A stop after the last move, before the old file is removed.
    stopAtMove(2, "after");
    await expect(refreshAnalytics(conn, site.id, { dir, chunkRows: 5 })).rejects.toThrow(
      "forced stop",
    );
    expect(await count(site)).toBe(3); // The old single file still wins until it is removed.
    const done = await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    expect(done).toMatchObject({ status: "done", waiting: 0 });
    expect(await count(site)).toBe(12);
    expect(await files(site)).toEqual([1, 2, 3].map((i) => `${DAY}.g1.${i}of3.parquet`));
    expect(await readdir(join(dir, site.id, ".tmp"))).toEqual([]);
  });

  it("writes a lost chunk again instead of taking it for an empty one", async () => {
    const site = await connector("lost");
    await pageviews(site, "a", 2);
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    await pageviews(site, "b", 10, 2);
    // Lost while written: progress names two chunks, one is gone.
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5, deadline: deadlineAfter(2) });
    const work = join(dir, site.id, ".tmp", `pageviews-${DAY}`);
    expect(await progressOf(site)).toMatchObject({ files: 2, rows: 10 });
    await rm(join(work, "chunk-0000.parquet"));
    // Lost while moved in: a moved file is gone from the part's folder too.
    stopAtMove(2, "before");
    await expect(refreshAnalytics(conn, site.id, { dir, chunkRows: 5 })).rejects.toThrow(
      "forced stop",
    );
    expect(await progressOf(site)).toMatchObject({ files: 3, rows: 12 });
    await rm(join(dir, site.id, "pageviews", `${DAY}.g1.1of3.parquet`));
    const logs: string[] = [];
    const done = await refreshAnalytics(conn, site.id, {
      dir,
      chunkRows: 5,
      log: (m) => logs.push(m),
    });
    expect(logs.some((m) => m.includes("lost a written chunk"))).toBe(true);
    expect(done).toMatchObject({ status: "done", waiting: 0 });
    expect(await count(site)).toBe(12);
    expect(await readdir(join(dir, site.id, ".tmp"))).toEqual([]);
    expect(await files(site)).toEqual([1, 2, 3].map((i) => `${DAY}.g1.${i}of3.parquet`));
  });

  it("retires a work folder in one step, so a stop while deleting it leaves nothing it reads", async () => {
    const site = await connector("retire");
    await pageviews(site, "a", 2);
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    await pageviews(site, "b", 10, 2);
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5, deadline: deadlineAfter(1) });
    // The mark is removed (the part was written by another means); the
    // stopped work is no longer needed, and a refresh removes it whole.
    await conn.db.delete(schema.analyticsDirty);
    let moved = "";
    crash.stopAt = (from, to) => {
      if (from.endsWith(`pageviews-${DAY}`)) moved = basename(to);
      return null;
    };
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    crash.stopAt = null;
    expect(moved).toMatch(/^retired-/);
    expect(await readdir(join(dir, site.id, ".tmp"))).toEqual([]);
  });

  it("writes a part changed again meanwhile once more, from the start", async () => {
    const site = await connector("changing");
    await pageviews(site, "a", 12);
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5, deadline: deadlineAfter(1) });
    // A row lands before the rows already written: the part's mark is newer now.
    await pageviews(site, "late", 1);
    const done = await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    expect(done.status).toBe("done");
    expect(await analyticsWaiting(conn, site.id)).toBe(0);
    expect(await count(site)).toBe(13);
  });

  it("starts a part again when its mark changed meanwhile, once, so a moved row is never counted twice", async () => {
    const site = await connector("moving");
    expect((await refreshAnalytics(conn, site.id, { dir })).status).toBe("done");
    await pageviews(site, "a", 12);
    // The first chunk (hours 0 to 4) is written, then the run stops.
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5, deadline: deadlineAfter(1) });
    const mark = async () =>
      (
        await conn.db.execute<{ m: string }>(sql`
          select marked_at::text as m from analytics_dirty where connector_id = ${site.id}`)
      )[0]?.m;
    expect(await progressOf(site)).toMatchObject({ files: 1, rows: 5, markedAt: await mark() });
    // A written row moves past the rows written so far: going on would count it twice.
    await conn.db.execute(sql`
      update pageviews set viewed_at = ${`${DAY}T20:30:01Z`}::timestamptz
      where connector_id = ${site.id} and source_pageview_id = 'a-1'`);
    await markAnalytics(conn.db, site.id, "pageviews", [DAY]);
    const newer = await mark();
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5, deadline: deadlineAfter(1) });
    expect(await progressOf(site)).toMatchObject({
      files: 1,
      rows: 5,
      markedAt: newer,
      restarted: true,
    });
    // Changed again: this time it goes on from its chunks, so it always ends.
    await pageviews(site, "b", 1, 23);
    await refreshAnalytics(conn, site.id, { dir, chunkRows: 5, deadline: deadlineAfter(1) });
    expect(await progressOf(site)).toMatchObject({ files: 2, rows: 10, markedAt: newer });
    const done = await refreshAnalytics(conn, site.id, { dir, chunkRows: 5 });
    expect(done.status).toBe("done");
    expect(await analyticsWaiting(conn, site.id)).toBe(0);
    expect(await count(site)).toBe(13);
  });

  it("gives the connector with the stalest change the first turn", async () => {
    await conn.db.delete(schema.analyticsDirty);
    const first = await connector("first-made");
    const second = await connector("second-made");
    for (const site of [first, second]) await pageviews(site, "x", 1);
    await refreshAllAnalytics(conn, { dir });
    // Both change; the connector made second has waited longer.
    await pageviews(first, "y", 1, 5);
    await pageviews(second, "y", 1, 5);
    await conn.db.execute(sql`
      update analytics_dirty set marked_at = marked_at - interval '1 hour'
      where connector_id = ${second.id}`);
    const order = (await refreshAllAnalytics(conn, { dir })).map((r) => r.connectorId);
    expect(order.indexOf(second.id)).toBe(0);
    expect(order.indexOf(first.id)).toBe(1);
    // Connectors with nothing waiting come after the ones with work.
    expect(order.slice(2).every((id) => id !== first.id && id !== second.id)).toBe(true);
  });

  it("shares the time between connectors with work, so a busy one can't take it all", async () => {
    await conn.db.delete(schema.analyticsDirty);
    const busy = await connector("busy");
    const quiet = await connector("quiet");
    await pageviews(busy, "b", 1);
    await pageviews(quiet, "q", 1);
    await refreshAllAnalytics(conn, { dir });
    // The busy site has 60 days waiting, made earlier (the stalest); the quiet one, one day.
    const days = Array.from({ length: 60 }, (_, i) =>
      new Date(Date.UTC(2026, 9, 1 + i)).toISOString().slice(0, 10),
    );
    await markAnalytics(conn.db, busy.id, "pageviews", days);
    await conn.db.execute(sql`
      update analytics_dirty set marked_at = marked_at - interval '1 hour'
      where connector_id = ${busy.id}`);
    await pageviews(quiet, "q2", 1, 4);
    // How long one of its parts takes here.
    const started = Date.now();
    await refreshAnalytics(conn, busy.id, { dir, deadline: new Date(Date.now() + 60_000) });
    const perPart = (Date.now() - started) / 60;
    await markAnalytics(conn.db, busy.id, "pageviews", days);
    await conn.db.execute(sql`
      update analytics_dirty set marked_at = marked_at - interval '1 hour'
      where connector_id = ${busy.id}`);
    const results = await refreshAllAnalytics(conn, {
      dir,
      // About 20 parts' time: the busy site gets half, then the quiet one the rest.
      deadline: new Date(Date.now() + perPart * 20),
    });
    const of = (id: string) => results.find((r) => r.connectorId === id);
    expect(of(busy.id)?.status).toBe("more");
    expect(of(quiet.id)).toMatchObject({ status: "done", waiting: 0 });
    expect(await count(quiet)).toBe(2);
  });
});
