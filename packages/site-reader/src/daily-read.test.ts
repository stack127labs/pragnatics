import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  addTestConnector,
  createDb,
  excludedSql,
  isIncludeRule,
  resetDatabase,
  ruleMatchSql,
  schema,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Fetcher, politeFetcher } from "./fetcher.ts";
import {
  applyProjectGroups,
  LISTS_ELSEWHERE,
  type ReadOptions,
  readSite,
  SITEMAP_PROGRESS_VERSION,
} from "./reader.ts";

// The daily read takes pages off the list only after a read of every file:
// none failed, none left at a limit or on another site, none still to read.
// A read over several runs finishes its index files' records.
const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("the daily sitemap read", () => {
  let conn: ReturnType<typeof createDb>;
  let server: Server;
  let origin = "";
  let projectId = "";
  /** The site's files, by path; anything else is a 404. */
  let files: Record<string, string | number> = {};
  const urlset = (...paths: string[]) =>
    `<urlset>${paths.map((p) => `<url><loc>${origin}${p}</loc></url>`).join("")}</urlset>`;
  const index = (...paths: string[]) =>
    `<sitemapindex>${paths.map((p) => `<sitemap><loc>${p.startsWith("http") ? p : `${origin}${p}`}</loc></sitemap>`).join("")}</sitemapindex>`;
  /** The whole site, listing /old. */
  const full = () => ({
    "/robots.txt": `User-agent: *\nSitemap: ${origin}/sitemap.xml`,
    "/sitemap.xml": index("/a.xml", "/b.xml"),
    "/a.xml": urlset("/keep", "/old"),
    "/b.xml": urlset("/b"),
  });
  /** Pages on the list. */
  const listed = async () =>
    (
      await conn.db.execute<{ page_key: string }>(
        sql`select page_key from site_pages where in_sitemap order by page_key`,
      )
    ).map((r) => r.page_key);
  const fileRows = async () =>
    conn.db.execute<{
      url: string;
      status: string;
      pages: number;
      error: string | null;
      ok: boolean;
    }>(sql`
      select replace(url, ${origin}, '') as url, status, pages, error, last_ok_at is not null as ok
      from site_sitemap_files order by url`);
  /** A new daily read, from the start (robots.txt read again too). */
  const daily = async (options: Partial<ReadOptions> = {}) => {
    await conn.db.execute(
      sql`update site_reader_state set sitemaps_read_at = null, sitemap_progress = null, robots = null`,
    );
    return readSite(conn.db, projectId, {
      deadline: new Date(Date.now() + 60_000),
      origin,
      fetcher: politeFetcher(0),
      ...options,
    });
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const body = files[req.url ?? "/"];
      if (typeof body === "number") {
        res.writeHead(body);
        return res.end("error");
      }
      res.writeHead(body === undefined ? 404 : 200);
      res.end(body ?? "not found");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    const [project] = await conn.db.insert(schema.projects).values({ name: "Site" }).returning();
    if (!project) throw new Error("No project");
    projectId = project.id;
    await addTestConnector(conn.db, projectId, {
      name: "Umami",
      type: "umami",
      hostnames: ["127.0.0.1"],
    });
    const [group] = await conn.db
      .insert(schema.pageGroups)
      .values({ projectId, name: "A" })
      .returning();
    if (!group) throw new Error("No group");
    await conn.db
      .insert(schema.pageGroupRules)
      .values({ groupId: group.id, kind: "sitemap", value: "a.xml" });
  });
  beforeEach(async () => {
    // Every case starts from a complete read of the whole site.
    await conn.db.execute(sql`delete from site_pages`);
    await conn.db.execute(sql`delete from site_sitemap_files`);
    files = full();
    await daily();
    expect(await listed()).toEqual(["/b", "/keep", "/old"]);
    // /old leaves the site's sitemap.
    files["/a.xml"] = urlset("/keep");
  });
  afterAll(async () => {
    await conn?.close();
    server?.close();
  });

  it("takes a page off the list after a complete read", async () => {
    await daily();
    expect(await listed()).toEqual(["/b", "/keep"]);
    expect(await fileRows()).toEqual([
      { url: "/a.xml", status: "ok", pages: 1, error: null, ok: true },
      { url: "/b.xml", status: "ok", pages: 1, error: null, ok: true },
      { url: "/sitemap.xml", status: "ok", pages: 2, error: null, ok: true },
    ]);
  });

  it.each([
    ["the depth limit", { depth: 0 }, "done"],
    // The daily limit of files: files are still queued, so there is more to do tomorrow.
    ["the file limit", { files: 2 }, "more"],
    ["the limit on entries in one file", { perFile: 1 }, "done"],
  ])("keeps every page when the read stops at %s", async (_, limits, status) => {
    const run = await daily({ sitemapLimits: limits });
    expect(run.status).toBe(status);
    if (status === "more") expect(run.pausedUntil).toBeTruthy();
    expect(await listed()).toEqual(["/b", "/keep", "/old"]);
    const [root] = (await fileRows()).filter((f) => f.url === "/sitemap.xml");
    expect(root?.status).toBe("partial");
  });

  it("keeps every page when a file fails", async () => {
    files["/b.xml"] = 500;
    await daily();
    expect(await listed()).toEqual(["/b", "/keep", "/old"]);
  });

  it("keeps every page when an index lists a file on another site, and says so", async () => {
    files["/sitemap.xml"] = index("/a.xml", "/b.xml", "https://elsewhere.example/c.xml");
    await daily();
    expect(await listed()).toEqual(["/b", "/keep", "/old"]);
    const [root] = (await fileRows()).filter((f) => f.url === "/sitemap.xml");
    // Read (its files' pages count), but not in full: not fresh from this read.
    expect(root).toMatchObject({ status: "partial", pages: 2, error: LISTS_ELSEWHERE });
  });

  it("finishes an index read in one run when its files are read in the next", async () => {
    await conn.db.execute(sql`delete from site_sitemap_files`);
    // A clock that moves 10 seconds per request.
    let clock = Date.now();
    const inner = politeFetcher(0);
    const slow: Fetcher = {
      setGap: inner.setGap,
      get: async (u, o) => {
        clock += 10_000;
        return inner.get(u, o);
      },
    };
    const now = () => new Date(clock);
    // robots.txt and the index fit; its files don't.
    const first = await daily({ fetcher: slow, now, deadline: new Date(clock + 15_000) });
    expect(first.status).toBe("more");
    expect(await fileRows()).toEqual([
      {
        url: "/sitemap.xml",
        status: "partial",
        pages: 0,
        error: "not all its sitemap files are read yet",
        ok: false,
      },
    ]);
    // The next run goes on from there (not from the start) and finishes it.
    const second = await readSite(conn.db, projectId, {
      origin,
      fetcher: slow,
      now,
      deadline: new Date(clock + 100_000),
    });
    expect(second.status).toBe("done");
    expect(await fileRows()).toEqual([
      { url: "/a.xml", status: "ok", pages: 1, error: null, ok: true },
      { url: "/b.xml", status: "ok", pages: 1, error: null, ok: true },
      { url: "/sitemap.xml", status: "ok", pages: 2, error: null, ok: true },
    ]);
    // Complete over the two runs: /old leaves the list.
    expect(await listed()).toEqual(["/b", "/keep"]);
  });

  it("starts over from robots.txt when the saved progress is an older reader's", async () => {
    // An older reader skipped a file on another site and saved progress
    // without what it left unread: only /b.xml is still to read.
    files["/sitemap.xml"] = index("/a.xml", "/b.xml", "https://elsewhere.example/c.xml");
    const oldStart = new Date(Date.now() - 3_600_000).toISOString();
    await conn.db.execute(sql`
      update site_reader_state set sitemaps_read_at = null, sitemap_progress = ${JSON.stringify({
        started: oldStart,
        queue: [{ url: `${origin}/b.xml`, depth: 1 }],
        seen: [`${origin}/sitemap.xml`, `${origin}/a.xml`],
        failed: false,
      })}::jsonb`);
    const requested: string[] = [];
    const inner = politeFetcher(0);
    const run = await readSite(conn.db, projectId, {
      deadline: new Date(Date.now() + 60_000),
      origin,
      fetcher: {
        setGap: inner.setGap,
        get: async (u, o) => {
          requested.push(new URL(u).pathname);
          return inner.get(u, o);
        },
      },
    });
    expect(run.status).toBe("done");
    // Read again from the roots (robots.txt is kept a day), so the file on
    // another site is met again ...
    expect(requested).toEqual(["/sitemap.xml", "/a.xml", "/b.xml"]);
    // ... and the read isn't complete: no page leaves the list.
    expect(await listed()).toEqual(["/b", "/keep", "/old"]);
    const [state] = await conn.db.execute<{ done: boolean; progress: unknown }>(
      sql`select sitemaps_read_at is not null as done, sitemap_progress as progress from site_reader_state`,
    );
    expect(state).toEqual({ done: true, progress: null });
    // Pages are recorded with the new read's start, not the old one's.
    const seen = await conn.db.execute<{ page_key: string; old: boolean }>(sql`
      select page_key, sitemap_seen_at <= ${oldStart}::timestamptz as old
      from site_pages where in_sitemap order by page_key`);
    expect(seen.map((r) => r.old)).toEqual([false, false, false]);
  });

  it("goes on from saved progress of this version", async () => {
    await conn.db.execute(sql`
      update site_reader_state set sitemaps_read_at = null, sitemap_progress = ${JSON.stringify({
        version: SITEMAP_PROGRESS_VERSION,
        started: new Date().toISOString(),
        queue: [{ url: `${origin}/b.xml`, depth: 1, parents: [`${origin}/sitemap.xml`] }],
        seen: [`${origin}/sitemap.xml`, `${origin}/a.xml`],
        failed: false,
        incomplete: false,
        files: {},
        later: [],
      })}::jsonb`);
    const requested: string[] = [];
    const inner = politeFetcher(0);
    await readSite(conn.db, projectId, {
      deadline: new Date(Date.now() + 60_000),
      origin,
      fetcher: {
        setGap: inner.setGap,
        get: async (u, o) => {
          requested.push(new URL(u).pathname);
          return inner.get(u, o);
        },
      },
    });
    // robots.txt is kept from the last read (a day).
    expect(requested).toEqual(["/b.xml"]);
  });

  it("re-reads fast sitemap rules (< 24h) between daily reads and defers slow ones (> 24h)", async () => {
    const { db } = conn;
    const [fastGroup] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Hourly" })
      .returning();
    const [slowGroup] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Weekly" })
      .returning();
    if (!fastGroup || !slowGroup) throw new Error("No groups");
    await db.insert(schema.pageGroupRules).values([
      { groupId: fastGroup.id, kind: "sitemap", value: "hourly.xml", refreshHours: 1 },
      { groupId: slowGroup.id, kind: "sitemap", value: "weekly.xml", refreshHours: 168 },
    ]);
    try {
      files = {
        "/robots.txt": `User-agent: *\nSitemap: ${origin}/sitemap.xml`,
        "/sitemap.xml": urlset("/home"),
        "/hourly.xml": urlset("/h1", "/h2"),
        "/weekly.xml": urlset("/w1", "/w2"),
      };
      const t0 = new Date("2026-12-01T00:00:00Z");
      const tracked = () => {
        const hit: string[] = [];
        const inner = politeFetcher(0);
        const fetcher: Fetcher = {
          setGap: inner.setGap,
          get: (u, o) => {
            hit.push(new URL(u).pathname);
            return inner.get(u, o);
          },
        };
        return { hit, fetcher };
      };
      const groupKeys = async (groupId: string) =>
        (
          await db.execute<{ page_key: string }>(
            sql`select page_key from page_group_pages where group_id = ${groupId} order by page_key`,
          )
        ).map((r) => r.page_key);

      // Initial daily read fetches everything.
      const run0 = tracked();
      await daily({ now: () => t0, fetcher: run0.fetcher });
      expect(await groupKeys(fastGroup.id)).toEqual(["/h1", "/h2"]);
      expect(await groupKeys(slowGroup.id)).toEqual(["/w1", "/w2"]);

      // 30 minutes later: neither daily nor hourly rule is due.
      files["/hourly.xml"] = urlset("/h1", "/h3");
      const t30m = new Date(t0.getTime() + 30 * 60_000);
      const run30m = tracked();
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: run30m.fetcher,
        now: () => t30m,
      });
      expect(run30m.hit).toEqual([]);

      // 65 minutes later: hourly rule IS due between daily reads; adds /h3 and prunes /h2.
      const t65m = new Date(t0.getTime() + 65 * 60_000);
      const run65m = tracked();
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: run65m.fetcher,
        now: () => t65m,
      });
      expect(run65m.hit).toContain("/hourly.xml");
      expect(run65m.hit).not.toContain("/sitemap.xml");
      expect(run65m.hit).not.toContain("/weekly.xml");
      expect(await groupKeys(fastGroup.id)).toEqual(["/h1", "/h3"]);
      expect(await groupKeys(slowGroup.id)).toEqual(["/w1", "/w2"]);

      // 25 hours later: daily read runs, skips /weekly.xml (168h not elapsed) and keeps its pages intact.
      // Even a page shared between /sitemap.xml (robots.txt) and deferred /weekly.xml keeps /weekly.xml
      // in site_pages.sitemaps across replace mode, so if it later leaves /sitemap.xml it stays in_sitemap.
      files["/sitemap.xml"] = urlset("/shared", "/w1");
      files["/weekly.xml"] = urlset("/w1", "/w2");
      const t25h = new Date(t0.getTime() + 25 * 3_600_000);
      const run25h = tracked();
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: run25h.fetcher,
        now: () => t25h,
      });
      expect(run25h.hit).not.toContain("/weekly.xml");
      expect(await groupKeys(slowGroup.id)).toEqual(["/w1", "/w2"]);
      const [w1AfterShared] = await db.execute<{ sitemaps: string[]; in_sitemap: boolean }>(sql`
        select sitemaps, in_sitemap from site_pages where project_id = ${projectId} and page_key = '/w1'`);
      expect(w1AfterShared?.in_sitemap).toBe(true);
      expect(w1AfterShared?.sitemaps).toContain(`${origin}/weekly.xml`);

      // 50 hours later: /w1 leaves /sitemap.xml while /weekly.xml is still deferred — /w1 stays in_sitemap!
      files["/sitemap.xml"] = urlset("/shared");
      const t50h = new Date(t0.getTime() + 50 * 3_600_000);
      const run50h = tracked();
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: run50h.fetcher,
        now: () => t50h,
      });
      expect(run50h.hit).not.toContain("/weekly.xml");
      const [w1AfterLeftRobots] = await db.execute<{ sitemaps: string[]; in_sitemap: boolean }>(sql`
        select sitemaps, in_sitemap from site_pages where project_id = ${projectId} and page_key = '/w1'`);
      expect(w1AfterLeftRobots?.in_sitemap).toBe(true);
      expect(w1AfterLeftRobots?.sitemaps).toContain(`${origin}/weekly.xml`);

      // 8 days later: weekly rule IS due during the daily read; adds /w3 and prunes /w2.
      files["/weekly.xml"] = urlset("/w1", "/w3");
      const t8d = new Date(t0.getTime() + 8 * 24 * 3_600_000);
      const run8d = tracked();
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: run8d.fetcher,
        now: () => t8d,
      });
      expect(run8d.hit).toContain("/weekly.xml");
      expect(await groupKeys(slowGroup.id)).toEqual(["/w1", "/w3"]);

      // While a multi-day daily read is paused, an hourly rule still runs and adds new pages.
      files["/hourly.xml"] = urlset("/h1", "/h3", "/h4");
      const t8d2h = new Date(t8d.getTime() + 2 * 3_600_000);
      await db.execute(sql`
        update site_reader_state set sitemap_progress = ${JSON.stringify({
          version: SITEMAP_PROGRESS_VERSION,
          started: t8d.toISOString(),
          pausedUntil: new Date(t8d.getTime() + 24 * 3_600_000).toISOString(),
          queue: [{ url: `${origin}/sitemap.xml`, depth: 0 }],
          seen: [],
          failed: false,
        })}::jsonb where project_id = ${projectId}`);
      try {
        const runPaused = tracked();
        await readSite(db, projectId, {
          deadline: new Date(Date.now() + 60_000),
          origin,
          fetcher: runPaused.fetcher,
          now: () => t8d2h,
        });
        expect(runPaused.hit).toContain("/hourly.xml");
        expect(runPaused.hit).not.toContain("/sitemap.xml");
        expect(await groupKeys(fastGroup.id)).toEqual(["/h1", "/h3", "/h4"]);
      } finally {
        await db.execute(
          sql`update site_reader_state set sitemap_progress = null where project_id = ${projectId}`,
        );
      }
    } finally {
      await db.execute(sql`delete from page_groups where id in (${fastGroup.id}, ${slowGroup.id})`);
    }
  });

  it("fast pass during a paused multi-day read neither keeps stale files nor wipes Day-1 files", async () => {
    const db = conn.db;
    const [groupA] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "GroupA" })
      .returning();
    const [groupB] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "GroupB" })
      .returning();
    const [groupC] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "GroupC" })
      .returning();
    const [groupH] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "GroupH" })
      .returning();
    if (!groupA || !groupB || !groupC || !groupH) throw new Error("No groups");
    await db.insert(schema.pageGroupRules).values([
      { groupId: groupA.id, kind: "sitemap", value: "fa.xml" },
      { groupId: groupB.id, kind: "sitemap", value: "fb.xml" },
      { groupId: groupC.id, kind: "sitemap", value: "fc.xml" },
      { groupId: groupH.id, kind: "sitemap", value: "fhourly.xml", refreshHours: 1 },
    ]);
    const groupKeys = async (groupId: string) =>
      (
        await db.execute<{ page_key: string }>(
          sql`select page_key from page_group_pages where group_id = ${groupId} order by page_key`,
        )
      ).map((r) => r.page_key);
    try {
      // Seed initial complete read:
      // - /p is in fa.xml, fb.xml, fc.xml, fhourly.xml (seen on Day 1 via fb.xml)
      // - /q is ONLY in fa.xml and fhourly.xml (NOT seen on Day 1 at all — tests stale fa.xml removal)
      // - /x stays in fa.xml
      files = {
        "/robots.txt": `Sitemap: ${origin}/findex.xml\n`,
        "/findex.xml": index("/fb.xml", "/fa.xml", "/fc.xml", "/fhourly.xml"),
        "/fb.xml": urlset("/p"),
        "/fa.xml": urlset("/p", "/q", "/x"),
        "/fc.xml": urlset("/p"),
        "/fhourly.xml": urlset("/p", "/q"),
      };
      const t0 = new Date("2026-12-01T00:00:00Z");
      await daily({ now: () => t0 });
      expect(await groupKeys(groupA.id)).toEqual(["/p", "/q", "/x"]);
      expect(await groupKeys(groupB.id)).toEqual(["/p"]);
      expect(await groupKeys(groupC.id)).toEqual(["/p"]);
      expect(await groupKeys(groupH.id)).toEqual(["/p", "/q"]);

      // Both /p and /q now leave fa.xml; /p stays in fb.xml/fc.xml/fhourly.xml, /q stays in fhourly.xml.
      files["/fa.xml"] = urlset("/x");

      // Day 1 (t1 = t0 + 25h): multi-day read reads findex.xml + fb.xml (limit=2 files/day) and pauses!
      const t1 = new Date(t0.getTime() + 25 * 3_600_000);
      const day1 = await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: politeFetcher(0),
        now: () => t1,
        sitemapLimits: { files: 2 },
      });
      expect(day1.pausedUntil).toBeTruthy();

      // At t1 + 2h (while multi-day read is paused): fast pass runs fhourly.xml (adds /hnew too).
      files["/fhourly.xml"] = urlset("/p", "/q", "/hnew");
      const t1Plus2h = new Date(t1.getTime() + 2 * 3_600_000);
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: politeFetcher(0),
        now: () => t1Plus2h,
      });
      expect(await groupKeys(groupH.id)).toEqual(["/hnew", "/p", "/q"]);

      // Day 2 (t2 = t1 + 25h): multi-day read resumes and finishes fa.xml, fc.xml, fhourly.xml cleanly!
      const t2 = new Date(t1.getTime() + 25 * 3_600_000);
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: politeFetcher(0),
        now: () => t2,
      });
      // Group A must drop BOTH /p and /q (stale fa.xml must NOT survive even when /q was untouched on Day 1);
      // Group B, C, H must ALL keep their pages (Day-1 fb.xml must NOT be wiped, /hnew must survive).
      expect(await groupKeys(groupA.id)).toEqual(["/x"]);
      expect(await groupKeys(groupB.id)).toEqual(["/p"]);
      expect(await groupKeys(groupC.id)).toEqual(["/p"]);
      expect(await groupKeys(groupH.id)).toEqual(["/hnew", "/p", "/q"]);
      const [pRow] = await db.execute<{ sitemaps: string[] }>(sql`
        select sitemaps from site_pages where project_id = ${projectId} and page_key = '/p'`);
      expect(pRow?.sitemaps).not.toContain(`${origin}/fa.xml`);
      expect(pRow?.sitemaps).toContain(`${origin}/fb.xml`);
      expect(pRow?.sitemaps).toContain(`${origin}/fc.xml`);
      expect(pRow?.sitemaps).toContain(`${origin}/fhourly.xml`);
      const [qRow] = await db.execute<{ sitemaps: string[] }>(sql`
        select sitemaps from site_pages where project_id = ${projectId} and page_key = '/q'`);
      expect(qRow?.sitemaps).not.toContain(`${origin}/fa.xml`);
      expect(qRow?.sitemaps).toContain(`${origin}/fhourly.xml`);

      // Reverse ordering: Day 1 reads fhourly.xml BEFORE pausing, leaving fa.xml and fc.xml for Day 2.
      // /r starts in fc.xml only; /r2 starts in fa.xml only. After Day 1 pauses, both appear in fhourly.xml;
      // /r stays in fc.xml while /r2 leaves fa.xml. After Day 2 finishes, Group H must keep both /r and /r2,
      // Group C must keep /r, and Group A must drop /r2 (no temporary drop out of Group H!).
      files = {
        "/robots.txt": `Sitemap: ${origin}/findex2.xml\n`,
        "/findex2.xml": index("/fhourly.xml", "/fa.xml", "/fc.xml"),
        "/fhourly.xml": urlset("/p"),
        "/fa.xml": urlset("/x", "/r2"),
        "/fc.xml": urlset("/r"),
      };
      const t3 = new Date(t2.getTime() + 25 * 3_600_000);
      await daily({ now: () => t3 });
      expect(await groupKeys(groupA.id)).toEqual(["/r2", "/x"]);
      expect(await groupKeys(groupC.id)).toEqual(["/r"]);
      expect(await groupKeys(groupH.id)).toEqual(["/p"]);

      // Day 1 of cycle 2 (t4 = t3 + 25h): reads findex2.xml + fhourly.xml (limit=2) and pauses!
      const t4 = new Date(t3.getTime() + 25 * 3_600_000);
      const day1b = await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: politeFetcher(0),
        now: () => t4,
        sitemapLimits: { files: 2 },
      });
      expect(day1b.pausedUntil).toBeTruthy();

      // At t4 + 2h while paused: fhourly.xml now lists /r (still in fc.xml) and /r2 (leaves fa.xml).
      files["/fhourly.xml"] = urlset("/p", "/r", "/r2");
      files["/fa.xml"] = urlset("/x");
      const t4Plus2h = new Date(t4.getTime() + 2 * 3_600_000);
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: politeFetcher(0),
        now: () => t4Plus2h,
      });
      expect(await groupKeys(groupC.id)).toEqual(["/r"]);
      expect(await groupKeys(groupH.id)).toEqual(["/p", "/r", "/r2"]);

      // Day 2 of cycle 2 (t5 = t4 + 25h): finishes fa.xml and fc.xml cleanly.
      const t5 = new Date(t4.getTime() + 25 * 3_600_000);
      await readSite(db, projectId, {
        deadline: new Date(Date.now() + 60_000),
        origin,
        fetcher: politeFetcher(0),
        now: () => t5,
      });
      expect(await groupKeys(groupA.id)).toEqual(["/x"]);
      expect(await groupKeys(groupC.id)).toEqual(["/r"]);
      expect(await groupKeys(groupH.id)).toEqual(["/p", "/r", "/r2"]);
    } finally {
      await db.execute(
        sql`delete from page_groups where id in (${groupA.id}, ${groupB.id}, ${groupC.id}, ${groupH.id})`,
      );
    }
  });
});

describe.skipIf(!url)("old URLs join groups through the page they moved to", () => {
  it("by path rules, exactly as the SQL test of a group matches", async () => {
    const conn = createDb(url as string);
    try {
      const { db } = conn;
      const [project] = await db.insert(schema.projects).values({ name: "Moves" }).returning();
      if (!project) throw new Error("No project");
      const projectId = project.id;
      const targets = [
        "/",
        "/docs",
        "/docs/",
        "/docs/setup",
        "/docs-old/x",
        "/a/b/c",
        "/a/bc",
        "other.com/docs/x",
        "/café/1",
      ];
      await db.execute(sql`
        insert into site_pages (project_id, page_key, url, redirect_to)
        select ${projectId}, '/old' || i, 'https://site.example/old' || i, t
        from unnest(${`{${targets.map((t) => `"${t}"`).join(",")}}`}::text[]) with ordinality x(t, i)`);
      const rules: [string, string][][] = [
        [["starts_with", "/"]],
        [["starts_with", "/docs"]],
        [["starts_with", "/docs/"]],
        [
          ["starts_with", "/a/b"],
          ["exclude_contains", "c"],
        ],
        [["starts_with", "other.com"]],
        [
          ["ends_with", "/x"],
          ["exclude_exact", "other.com/docs/x"],
        ],
        [
          ["contains", "setup"],
          ["exclude_starts_with", "/docs-old"],
        ],
        [["starts_with", "/café"]],
        [
          ["starts_with", "/docs"],
          ["exclude_ends_with", "up"],
          ["contains", "b"],
        ],
      ];
      for (const [i, group] of rules.entries()) {
        const [g] = await db
          .insert(schema.pageGroups)
          .values({ projectId, name: `G${i}` })
          .returning();
        if (!g) throw new Error("No group");
        await db
          .insert(schema.pageGroupRules)
          .values(
            group.map(([kind, value]) => ({ groupId: g.id, kind: kind as "starts_with", value })),
          );
      }
      // What the SQL test of a group (@pragnatics/db) takes.
      const expected = await db.execute<{ name: string; page_key: string }>(sql`
        select distinct g.name, s.page_key from site_pages s
        join page_group_rules r on ${isIncludeRule("r")}
        join page_groups g on g.id = r.group_id and g.project_id = ${projectId}
        where s.project_id = ${projectId} and s.redirect_to is not null
          and ${ruleMatchSql(sql.raw("s.redirect_to"), "r")}
          and not ${excludedSql(sql.raw("s.redirect_to"), sql.raw("r.group_id"))}
        order by g.name, s.page_key`);
      expect(expected.length).toBeGreaterThan(10);
      await applyProjectGroups(db, projectId);
      const added = await db.execute<{ name: string; page_key: string }>(sql`
        select g.name, p.page_key from page_group_pages p join page_groups g on g.id = p.group_id
        where g.project_id = ${projectId} and p.source = 'redirect' order by g.name, p.page_key`);
      expect(added).toEqual(expected);
      await db.delete(schema.projects).where(sql`id = ${projectId}`);
    } finally {
      await conn.close();
    }
  });
});
