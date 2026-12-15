import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import {
  addTestConnector,
  createDb,
  resetDatabase,
  schema,
  sitemapFilesNamed,
  sitemapRuleValue,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Fetcher, politeFetcher } from "./fetcher.ts";
import {
  applyGroups,
  applyProjectGroups,
  normalFileUrl,
  readSite,
  readSitemapFiles,
  ruleFileUrls,
  SITEMAP_PROGRESS_VERSION,
} from "./reader.ts";
import { SitemapReads, TOO_MANY } from "./sitemap-reads.ts";

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("sitemap files read on demand", () => {
  let conn: ReturnType<typeof createDb>;
  let server: Server;
  let origin = "";
  let projectId = "";
  let groupId = "";
  const hits = new Map<string, number>();
  /** Every path asked for, in order. */
  const asked: string[] = [];
  /** Milliseconds each child sitemap of /sitemaps/slow.xml takes to answer. */
  let slowMs = 0;
  const hitsOf = (path: string) => hits.get(path) ?? 0;
  const urlset = (...paths: string[]) =>
    `<urlset>${paths.map((p) => `<url><loc>${p.startsWith("http") ? p : `${origin}${p}`}</loc></url>`).join("")}</urlset>`;
  const index = (...paths: string[]) =>
    `<sitemapindex>${paths.map((p) => `<sitemap><loc>${p.startsWith("http") ? p : `${origin}${p}`}</loc></sitemap>`).join("")}</sitemapindex>`;
  const r0 = () => reads();
  const reads = (options: ConstructorParameters<typeof SitemapReads>[1] = {}) =>
    new SitemapReads(conn.db, { origin, fetcher: () => politeFetcher(0), ...options });
  /** Forgets every page and file read, so files are read again. */
  const forget = async () => {
    await conn.db.execute(sql`delete from site_pages`);
    await conn.db.execute(sql`delete from site_sitemap_files`);
  };
  const pagesIn = async (file: string) =>
    (
      await conn.db.execute<{ page_key: string }>(sql`
        select page_key from site_pages where in_sitemap
          and exists (select 1 from unnest(sitemaps) f where right(f, ${file.length + 1}) = ${`/${file}`})
        order by page_key`)
    ).map((r) => r.page_key);
  let exBPaths = ["/ex/b1", "/ex/both"];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? "/";
      hits.set(path, (hits.get(path) ?? 0) + 1);
      asked.push(path);
      const send = (status: number, body: string | Buffer) => {
        res.writeHead(status);
        res.end(body);
      };
      if (path === "/robots.txt")
        return send(200, `User-agent: *\nDisallow: /private\nSitemap: ${origin}/sitemaps/all.xml`);
      if (path === "/sitemaps/blog.xml") return send(200, urlset("/blog/a", "/blog/b", "/Blog/C"));
      if (path === "/sitemaps/all.xml")
        return send(200, index("/sitemaps/part-1.xml", "/sitemaps/part-2.xml.gz"));
      if (path === "/sitemaps/part-1.xml") return send(200, urlset("/docs/one", "/docs/two"));
      if (path === "/sitemaps/part-2.xml.gz")
        return send(200, gzipSync(urlset("/docs/three", "https://elsewhere.example/x")));
      if (path === "/sitemaps/slow.xml")
        return send(200, index(...[1, 2, 3, 4].map((n) => `/sitemaps/slow-${n}.xml`)));
      const slow = /^\/sitemaps\/slow-(\d)\.xml$/.exec(path);
      if (slow) {
        setTimeout(() => send(200, urlset(`/slow/${slow[1]}`)), slowMs);
        return;
      }
      if (path === "/sitemaps/later.xml") return send(200, urlset("/later/page"));
      if (path === "/private/pages.xml") return send(200, urlset("/private/a"));
      if (path === "/sitemaps/news.xml") return send(200, urlset("/news/a", "/news/b"));
      // Only this spelling of café.xml is answered: the reader asks for one spelling.
      if (path === "/sitemaps/caf%C3%A9.xml") return send(200, urlset("/cafe/1"));
      if (path === "/sitemaps/mixed.xml")
        return send(200, index("/sitemaps/news.xml", "https://elsewhere.example/x.xml"));
      // One file listed by two indexes: read first from root-a, then reached
      // again from second.xml; and listed by first.xml and second-b.xml before
      // either path reads it.
      if (path === "/sitemaps/root-a.xml")
        return send(200, index("/sitemaps/shared.xml", "/sitemaps/second.xml"));
      if (path === "/sitemaps/second.xml") return send(200, index("/sitemaps/shared.xml"));
      if (path === "/sitemaps/shared.xml") return send(200, urlset("/shared/1", "/shared/2"));
      if (path === "/sitemaps/root-b.xml")
        return send(200, index("/sitemaps/first.xml", "/sitemaps/second-b.xml"));
      if (path === "/sitemaps/first.xml" || path === "/sitemaps/second-b.xml")
        return send(200, index("/sitemaps/shared-b.xml"));
      if (path === "/sitemaps/shared-b.xml") return send(200, urlset("/shared-b/1"));
      // Files of site.example (served here with the origin override): full
      // URLs of that site everywhere.
      const ex = (...paths: string[]) => paths.map((p) => `https://site.example${p}`);
      if (path === "/ex/index-a.xml") return send(200, index(...ex("/ex/shared.xml", "/ex/a.xml")));
      if (path === "/ex/index-b.xml") return send(200, index(...ex("/ex/shared.xml", "/ex/b.xml")));
      if (path === "/ex/shared.xml") return send(200, urlset(...ex("/ex/s1", "/ex/both")));
      if (path === "/ex/a.xml") return send(200, urlset(...ex("/ex/a1", "/ex/both")));
      if (path === "/ex/b.xml") return send(200, urlset(...ex(...exBPaths)));
      if (path === "/ex/broken-index.xml")
        return send(200, index(...ex("/ex/a.xml", "/ex/nope.xml")));
      return send(404, "not found");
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
      .values({ projectId, name: "Docs" })
      .returning();
    groupId = group?.id ?? "";
  });
  beforeEach(() => {
    hits.clear();
    asked.length = 0;
    slowMs = 0;
  });
  afterAll(async () => {
    await conn?.close();
    server?.close();
  });

  it("reads a file nobody has read yet, counts its pages and doesn't fetch it again", async () => {
    const r = reads();
    const [blog] = await r.files(projectId, ["/sitemaps/blog.xml"], { wait: true });
    expect(blog).toEqual({ file: "sitemaps/blog.xml", state: "read", pages: 3, note: null });
    // Page keys follow the page rules (paths lowercased).
    expect(await pagesIn("sitemaps/blog.xml")).toEqual(["/blog/a", "/blog/b", "/blog/c"]);
    expect(hitsOf("/robots.txt")).toBe(1);
    expect(hitsOf("/sitemaps/blog.xml")).toBe(1);
    // Read in the last day: no request at all, even from a new reader.
    for (const again of [r, reads()])
      expect(await again.files(projectId, ["sitemaps/blog.xml"], { wait: true })).toEqual([blog]);
    expect(hitsOf("/sitemaps/blog.xml")).toBe(1);
    // The claim is given back.
    const [state] = await conn.db.execute<{ claimed_until: string | null }>(
      sql`select claimed_until from site_reader_state where project_id = ${projectId}`,
    );
    expect(state?.claimed_until).toBeNull();
  });

  it("follows a sitemap index below the file, and a saved rule on it fills the group", async () => {
    await conn.db
      .insert(schema.pageGroupRules)
      .values({ groupId, kind: "sitemap", value: "sitemaps/all.xml" });
    const [all] = await reads().files(projectId, ["sitemaps/all.xml"], { wait: true });
    expect(all).toMatchObject({ state: "read", pages: 3, note: null });
    // Pages keep their file and the index that led to it; other sites' pages are left out.
    expect(await pagesIn("sitemaps/all.xml")).toEqual(["/docs/one", "/docs/three", "/docs/two"]);
    expect(await pagesIn("sitemaps/part-1.xml")).toEqual(["/docs/one", "/docs/two"]);
    const listed = await conn.db.execute<{ page_key: string; source: string }>(sql`
      select page_key, source from page_group_pages where group_id = ${groupId} order by page_key`);
    expect(listed).toEqual([
      { page_key: "/docs/one", source: "sitemap" },
      { page_key: "/docs/three", source: "sitemap" },
      { page_key: "/docs/two", source: "sitemap" },
    ]);
  });

  it("says plainly when robots.txt blocks a file, it is on another site or missing", async () => {
    const r = reads({ cooldownMs: 500 });
    const states = await r.files(
      projectId,
      ["private/pages.xml", "https://elsewhere.example/sitemap.xml", "sitemaps/gone.xml"],
      { wait: true },
    );
    expect(states).toEqual([
      {
        file: "private/pages.xml",
        state: "failed",
        pages: 0,
        note: "The site's robots.txt asks Pragnatics not to read /private/pages.xml, so its pages can't be counted.",
      },
      {
        file: "https://elsewhere.example/sitemap.xml",
        state: "failed",
        code: "other_domain",
        pages: 0,
        note: "https://elsewhere.example/sitemap.xml is on another domain (elsewhere.example), so Pragnatics won't read it. Use a sitemap on this project's domain, or add elsewhere.example in Project settings.",
      },
      {
        file: "sitemaps/gone.xml",
        state: "failed",
        pages: 0,
        note: `Couldn't read /sitemaps/gone.xml (HTTP 404), so its pages can't be counted yet. Check that ${origin}/sitemaps/gone.xml opens in a browser.`,
      },
    ]);
    expect(hitsOf("/private/pages.xml")).toBe(0);
    expect(hitsOf("/sitemaps/gone.xml")).toBe(1);
    // Within the cooldown (a minute by default), asking again fetches nothing and says the same.
    expect(await r.files(projectId, ["sitemaps/gone.xml"], { wait: true })).toEqual([states[2]]);
    expect(hitsOf("/sitemaps/gone.xml")).toBe(1);
    // After it, the file is tried again.
    await new Promise((done) => setTimeout(done, 550));
    await r.files(projectId, ["sitemaps/gone.xml"], { wait: true });
    expect(hitsOf("/sitemaps/gone.xml")).toBe(2);
  });

  it("answers what it has after the wait and goes on reading in the background", async () => {
    slowMs = 300;
    const r = reads({ waitMs: 100 });
    const [first] = await r.files(projectId, ["sitemaps/slow.xml"], { wait: true });
    expect(first?.state).toBe("reading");
    expect(first?.note).toMatch(/^Still reading \/sitemaps\/slow\.xml: \d pages? so far\.$/);
    // A second preview while it reads doesn't start another read.
    const [second] = await r.files(projectId, ["sitemaps/slow.xml"], { wait: false });
    expect(second?.state).toBe("reading");
    await r.idle(projectId);
    const [done] = await r.files(projectId, ["sitemaps/slow.xml"], { wait: true });
    expect(done).toEqual({ file: "sitemaps/slow.xml", state: "read", pages: 4, note: null });
    expect(hitsOf("/sitemaps/slow.xml")).toBe(1);
    expect(hitsOf("/sitemaps/slow-4.xml")).toBe(1);
  });

  it("says when the read runs out of time or reaches its limits", async () => {
    await forget();
    slowMs = 200;
    const timed = await readSitemapFiles(conn.db, projectId, ["sitemaps/slow.xml"], {
      deadline: new Date(Date.now() + 300),
      origin,
      fetcher: politeFetcher(0),
    });
    expect(timed.files[0]).toMatchObject({ status: "partial", reason: "out of time" });
    expect(timed.files[0]?.pages).toBeLessThan(4);
    slowMs = 0;
    const capped = await readSitemapFiles(conn.db, projectId, ["sitemaps/slow.xml"], {
      deadline: new Date(Date.now() + 10_000),
      origin,
      fetcher: politeFetcher(0),
      limits: { files: 3 },
    });
    expect(capped.files[0]).toMatchObject({
      status: "partial",
      pages: 2,
      files: 3,
      reason: "only its first 3 sitemap files are read now",
    });
  });

  it("waits while another run reads the site", async () => {
    await conn.db.execute(
      sql`update site_reader_state set claimed_until = now() + interval '1 hour' where project_id = ${projectId}`,
    );
    const [busy] = await reads().files(projectId, ["sitemaps/later.xml"], { wait: true });
    expect(busy).toMatchObject({ state: "busy", pages: 0 });
    expect(busy?.note).toContain("The site reader is reading this site right now");
    expect(hitsOf("/robots.txt")).toBe(0);
    await conn.db.execute(
      sql`update site_reader_state set claimed_until = null where project_id = ${projectId}`,
    );
  });

  it("reads at most 5 files at once; the others are read right after", async () => {
    await conn.db.execute(sql`update site_reader_state set robots = null`);
    const r = reads({ previewFiles: 10 });
    const files = [1, 2, 3, 4, 5, 6].map((n) => `missing/${n}.xml`);
    const first = await r.files(projectId, files, { wait: true });
    expect(first.map((f) => f.state)).toEqual(Array(6).fill("failed"));
    expect(files.map((f) => hitsOf(`/${f}`))).toEqual(Array(6).fill(1));
    // Two reads, one after the other: robots.txt is read once and kept a day.
    expect(hitsOf("/robots.txt")).toBe(1);
  });

  it("queues a file asked for while another read goes on, and reads it next", async () => {
    await forget();
    slowMs = 200;
    const r = reads({ waitMs: 50 });
    const [slow] = await r.files(projectId, ["sitemaps/slow.xml"], { wait: false });
    expect(slow?.state).toBe("reading");
    const [news] = await r.files(projectId, ["sitemaps/news.xml"], { wait: false });
    expect(news).toMatchObject({
      state: "reading",
      note: "Waiting to read /sitemaps/news.xml: another sitemap file of this site is read first.",
    });
    expect(hitsOf("/sitemaps/news.xml")).toBe(0);
    await r.idle(projectId);
    expect(hitsOf("/sitemaps/news.xml")).toBe(1);
    expect(await r.files(projectId, ["sitemaps/news.xml"], { wait: false })).toEqual([
      { file: "sitemaps/news.xml", state: "read", pages: 2, note: null },
    ]);
  });

  it("reads one file once, however its address is spelled", async () => {
    await forget();
    const r = reads();
    const spellings = [
      "sitemaps/news.xml",
      "sitemaps/news.xml#one",
      "sitemaps/a/../news.xml",
      `${origin}/sitemaps/./news.xml#two`,
    ];
    const states = await r.files(projectId, spellings, { wait: true });
    // One value for the paths (as a rule stores them), and the full URL.
    expect(states.map((f) => [f.file, f.state, f.pages])).toEqual([
      ["sitemaps/news.xml", "read", 2],
      [`${origin}/sitemaps/news.xml`, "read", 2],
    ]);
    expect(hitsOf("/sitemaps/news.xml")).toBe(1);
    // robots.txt is kept from an earlier read (a day).
    expect(hitsOf("/robots.txt")).toBe(0);
    // Asked again in any spelling: known, not read again.
    await r.files(projectId, ["/sitemaps/news.xml#three"], { wait: true });
    expect(hitsOf("/sitemaps/news.xml")).toBe(1);
    expect(normalFileUrl("https://SITE.example/a/../news.xml#x")).toBe(
      "https://site.example/news.xml",
    );
  });

  it("spells a file name with letters outside ASCII one way: read once, and it fills its group", async () => {
    await forget();
    await conn.db.execute(sql`delete from page_group_rules`);
    await conn.db.execute(sql`delete from page_group_pages`);
    // Encoded like a browser sends it, escapes in upper case.
    expect(sitemapRuleValue("/sitemaps/./café.xml")).toBe("sitemaps/caf%C3%A9.xml");
    expect(sitemapRuleValue("sitemaps/caf%c3%a9.xml")).toBe("sitemaps/caf%C3%A9.xml");
    expect(sitemapRuleValue("sitemaps/caf%C3%A9.xml")).toBe("sitemaps/caf%C3%A9.xml");
    expect(sitemapRuleValue("https://SITE.example/Caf%c3%A9.xml#x")).toBe(
      "https://site.example/Caf%C3%A9.xml",
    );
    expect(normalFileUrl("https://site.example/a/../café.xml")).toBe(
      "https://site.example/caf%C3%A9.xml",
    );
    const r = reads();
    const states = await r.files(
      projectId,
      [
        "sitemaps/café.xml",
        "sitemaps/caf%c3%a9.xml",
        "sitemaps/caf%C3%A9.xml",
        `${origin}/sitemaps/café.xml`,
      ],
      { wait: true },
    );
    expect(states.map((f) => [f.file, f.state, f.pages])).toEqual([
      ["sitemaps/caf%C3%A9.xml", "read", 1],
      [`${origin}/sitemaps/caf%C3%A9.xml`, "read", 1],
    ]);
    expect(hitsOf("/sitemaps/caf%C3%A9.xml")).toBe(1);
    const files = await conn.db.execute<{ url: string; status: string }>(
      sql`select url, status from site_sitemap_files where url like '%caf%'`,
    );
    expect(files).toEqual([{ url: `${origin}/sitemaps/caf%C3%A9.xml`, status: "ok" }]);
    // A rule stored in the old spelling (not encoded) fills its group.
    await conn.db
      .insert(schema.pageGroupRules)
      .values({ groupId, kind: "sitemap", value: "café.xml" });
    await applyProjectGroups(conn.db, projectId);
    const listed = await conn.db.execute<{ page_key: string }>(
      sql`select page_key from page_group_pages where group_id = ${groupId}`,
    );
    expect(listed).toEqual([{ page_key: "/cafe/1" }]);
    // Read lately in any spelling, also from a new reader: nothing is fetched.
    for (const value of ["café.xml", "caf%c3%a9.xml", "sitemaps/caf%c3%a9.xml"])
      expect((await reads().files(projectId, [value], { wait: true }))[0]).toMatchObject({
        state: "read",
        pages: 1,
      });
    expect(hitsOf("/sitemaps/caf%C3%A9.xml")).toBe(1);
    await conn.db.execute(sql`delete from page_group_rules`);
    await conn.db.execute(sql`delete from page_group_pages`);
  });

  it("matches files an older read stored in another spelling (not encoded)", async () => {
    await forget();
    await conn.db.execute(sql`delete from page_group_rules`);
    await conn.db.execute(sql`delete from page_group_pages`);
    // Recorded by an older reader: unencoded, host in upper case.
    const old = "https://SITE.example/nested/café.xml";
    await conn.db.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, in_sitemap) values
        (${projectId}, '/cafe/old', 'x', array[${old}], true),
        (${projectId}, '/root/1', 'x', array['https://site.example/sitemap.xml'], true)`);
    // A bare name finds that file, not the site's root.
    const urls = await ruleFileUrls(conn.db, projectId, ["café.xml", "caf%c3%a9.xml"], origin);
    expect([...(urls?.values() ?? [])]).toEqual([
      "https://site.example/nested/caf%C3%A9.xml",
      "https://site.example/nested/caf%C3%A9.xml",
    ]);
    expect(await sitemapFilesNamed(conn.db, projectId, ["café.xml", "nested/café.xml"])).toEqual([
      { value: "café.xml", file: old },
      { value: "nested/café.xml", file: old },
    ]);
    // Its group takes the page, the whole project's way and one group's way.
    await conn.db
      .insert(schema.pageGroupRules)
      .values({ groupId, kind: "sitemap", value: sitemapRuleValue("café.xml") });
    const listed = async () =>
      conn.db.execute<{ page_key: string }>(
        sql`select page_key from page_group_pages where group_id = ${groupId}`,
      );
    await applyGroups(conn.db, projectId, [], { groups: [groupId] });
    expect(await listed()).toEqual([{ page_key: "/cafe/old" }]);
    await conn.db.execute(sql`delete from page_group_pages`);
    await applyProjectGroups(conn.db, projectId);
    expect(await listed()).toEqual([{ page_key: "/cafe/old" }]);
    await conn.db.execute(sql`delete from page_group_rules`);
    await conn.db.execute(sql`delete from page_group_pages`);
    await forget();
  });

  it("says when an index lists a file on another site, which isn't read", async () => {
    await forget();
    const [mixed] = await reads().files(projectId, ["sitemaps/mixed.xml"], { wait: true });
    expect(mixed).toEqual({
      file: "sitemaps/mixed.xml",
      state: "read",
      pages: 2,
      note: "/sitemaps/mixed.xml: 2 pages read; it lists a sitemap file on another site, which isn't read.",
    });
    const [row] = await conn.db.execute<{ status: string; error: string; ok: boolean }>(sql`
      select status, error, last_ok_at is not null as ok from site_sitemap_files
      where url = ${`${origin}/sitemaps/mixed.xml`}`);
    expect(row).toEqual({
      status: "partial",
      error: "it lists a sitemap file on another site, which isn't read",
      ok: false,
    });
  });

  it("keeps every index that led to a file listed by two indexes", async () => {
    await forget();
    for (const root of ["sitemaps/root-a.xml", "sitemaps/root-b.xml"]) {
      const read = await readSitemapFiles(conn.db, projectId, [root], {
        deadline: new Date(Date.now() + 10_000),
        origin,
        fetcher: politeFetcher(0),
      });
      expect(read.files[0]?.status).toBe("read");
    }
    // Read once each, and their pages count for every index above them.
    expect(hitsOf("/sitemaps/shared.xml")).toBe(1);
    expect(hitsOf("/sitemaps/shared-b.xml")).toBe(1);
    expect(await pagesIn("sitemaps/second.xml")).toEqual(["/shared/1", "/shared/2"]);
    expect(await pagesIn("sitemaps/root-a.xml")).toEqual(["/shared/1", "/shared/2"]);
    expect(await pagesIn("sitemaps/first.xml")).toEqual(["/shared-b/1"]);
    expect(await pagesIn("sitemaps/second-b.xml")).toEqual(["/shared-b/1"]);
    const [second] = await reads().files(projectId, ["sitemaps/second.xml"], { wait: true });
    expect(second).toMatchObject({ state: "read", pages: 2 });
  });

  it("says when files deeper than the depth limit are left unread", async () => {
    const read = await readSitemapFiles(conn.db, projectId, ["sitemaps/root-a.xml"], {
      deadline: new Date(Date.now() + 10_000),
      origin,
      fetcher: politeFetcher(0),
      limits: { depth: 0 },
    });
    expect(read.files[0]).toMatchObject({
      status: "partial",
      reason: "only sitemap files up to 0 levels below it are read now",
    });
  });

  it("reads a file again when only a failed daily read was recent", async () => {
    await forget();
    const r = reads();
    await r.files(projectId, ["sitemaps/news.xml"], { wait: true });
    expect(hitsOf("/sitemaps/news.xml")).toBe(1);
    // It was last read in full two days ago; the daily read since then
    // finished without reading it (sitemaps_read_at is recent).
    await conn.db.execute(
      sql`update site_sitemap_files set last_ok_at = now() - interval '2 days', status = 'failed' where project_id = ${projectId}`,
    );
    await conn.db.execute(
      sql`update site_reader_state set sitemaps_read_at = now() where project_id = ${projectId}`,
    );
    const [news] = await reads().files(projectId, ["sitemaps/news.xml"], { wait: true });
    expect(news).toMatchObject({ state: "read", pages: 2 });
    expect(hitsOf("/sitemaps/news.xml")).toBe(2);
  });

  it("remembers a bounded number of reads, forgetting the oldest", async () => {
    const r = reads({ maxOutcomes: 2 });
    for (const n of [1, 2, 3]) await r.files(projectId, [`gone/${n}.xml`], { wait: true });
    await r.files(projectId, ["gone/3.xml", "gone/1.xml"], { wait: true });
    // gone/1.xml was forgotten, so it is read again; gone/3.xml isn't.
    expect(hitsOf("/gone/1.xml")).toBe(2);
    expect(hitsOf("/gone/3.xml")).toBe(1);
  });

  it("a saved rule's group takes known pages at once, and its file is read after the worker", async () => {
    await forget();
    await conn.db.execute(sql`delete from page_group_rules`);
    await conn.db.execute(sql`delete from page_group_pages`);
    const r = reads({ retryMs: 100 });
    // Read by a preview first: saving the rule reads nothing, the group still fills.
    await r.files(projectId, ["sitemaps/news.xml"], { wait: true });
    await conn.db
      .insert(schema.pageGroupRules)
      .values({ groupId, kind: "sitemap", value: "sitemaps/news.xml" });
    await r.ruleSaved(projectId, "sitemaps/news.xml");
    const listed = async () =>
      (
        await conn.db.execute<{ page_key: string }>(sql`
          select page_key from page_group_pages where group_id = ${groupId} order by page_key`)
      ).map((x) => x.page_key);
    expect(await listed()).toEqual(["/news/a", "/news/b"]);
    expect(hitsOf("/sitemaps/news.xml")).toBe(1);

    // The worker holds the site: the rule's file is tried again until it is read.
    await conn.db
      .insert(schema.pageGroupRules)
      .values({ groupId, kind: "sitemap", value: "sitemaps/blog.xml" });
    await conn.db.execute(
      sql`update site_reader_state set claimed_until = now() + interval '1 hour' where project_id = ${projectId}`,
    );
    await r.ruleSaved(projectId, "sitemaps/blog.xml");
    await r.idle(projectId);
    expect(hitsOf("/sitemaps/blog.xml")).toBe(0);
    await conn.db.execute(
      sql`update site_reader_state set claimed_until = null where project_id = ${projectId}`,
    );
    for (let i = 0; i < 50 && hitsOf("/sitemaps/blog.xml") === 0; i++)
      await new Promise((done) => setTimeout(done, 50));
    await r.idle(projectId);
    expect(hitsOf("/sitemaps/blog.xml")).toBe(1);
    expect(await listed()).toEqual(["/blog/a", "/blog/b", "/blog/c", "/news/a", "/news/b"]);
    r.close();
    await conn.db.execute(sql`delete from page_group_rules`);
  });

  it("saving a rule fills only its group, and a read fills only the groups of the files it reached", async () => {
    await forget();
    await conn.db.execute(sql`delete from page_group_rules`);
    await conn.db.execute(sql`delete from page_group_pages`);
    const r = reads();
    await r.files(projectId, ["sitemaps/news.xml"], { wait: true });
    const [other] = await conn.db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Other" })
      .returning();
    const otherId = other?.id as string;
    // Both groups take news.xml (the other group's rule was saved before
    // its pages were known); saving it for Docs fills Docs only.
    await conn.db.insert(schema.pageGroupRules).values([
      { groupId, kind: "sitemap", value: "sitemaps/news.xml" },
      { groupId: otherId, kind: "sitemap", value: "sitemaps/news.xml" },
      { groupId: otherId, kind: "sitemap", value: "sitemaps/blog.xml" },
    ]);
    await r.ruleSaved(projectId, "sitemaps/news.xml", groupId);
    await r.idle(projectId);
    const counts = async () =>
      Object.fromEntries(
        (
          await conn.db.execute<{ group_id: string; n: number }>(sql`
            select group_id, count(*)::int as n from page_group_pages group by group_id`)
        ).map((x) => [x.group_id === groupId ? "docs" : "other", x.n]),
      );
    expect(await counts()).toEqual({ docs: 2 });
    // Reading blog.xml fills the group whose rule names it (Other), and
    // takes only that group's sitemap pages: its news.xml pages too.
    await r.files(projectId, ["sitemaps/blog.xml"], { wait: true });
    expect(await counts()).toEqual({ docs: 2, other: 5 });
    r.close();
    await conn.db.execute(sql`delete from page_groups where id = ${otherId}`);
    await conn.db.execute(sql`delete from page_group_rules`);
    await conn.db.execute(sql`delete from page_group_pages`);
  });

  it("the daily read also reads rule files robots.txt doesn't lead to, and keeps a file once", async () => {
    await conn.db.insert(schema.pageGroupRules).values([
      { groupId, kind: "sitemap", value: "sitemaps/later.xml" },
      { groupId, kind: "sitemap", value: "sitemaps/blog.xml" },
    ]);
    await conn.db.execute(sql`update site_reader_state set sitemaps_read_at = null`);
    const run = await readSite(conn.db, projectId, {
      deadline: new Date(Date.now() + 30_000),
      origin,
      fetcher: politeFetcher(0),
    });
    expect(run.status).toBe("done");
    for (const file of ["/sitemaps/later.xml", "/sitemaps/blog.xml", "/sitemaps/all.xml"])
      expect(hitsOf(file)).toBe(1);
    expect(await pagesIn("sitemaps/later.xml")).toEqual(["/later/page"]);
    const listed = await conn.db.execute<{ page_key: string }>(sql`
      select page_key from page_group_pages where group_id = ${groupId} and page_key like '/later%'`);
    expect(listed).toEqual([{ page_key: "/later/page" }]);
  });

  it("a preview reads at most 5 files, within the project's budget; the others say why", async () => {
    await forget();
    await conn.db.execute(sql`delete from page_group_rules`);
    const r = reads({ previewBudget: 7 });
    const files = [1, 2, 3, 4, 5, 6, 7].map((n) => `many/${n}.xml`);
    const first = await r.files(projectId, files, { wait: true });
    expect(files.map((f) => hitsOf(`/${f}`))).toEqual([1, 1, 1, 1, 1, 0, 0]);
    expect(first[5]).toEqual({
      file: "many/6.xml",
      state: "failed",
      pages: 0,
      note: "Too many sitemap files to read now, so some aren't read yet: ask again in a few minutes. Once their rules are saved, the site reader reads them in its daily read.",
    });
    // The next preview may read 2 more (7 in 10 minutes), then nothing.
    const second = await r.files(projectId, ["many/6.xml", "many/7.xml", "many/8.xml"], {
      wait: true,
    });
    expect(second.map((f) => f.note?.startsWith("Too many"))).toEqual([false, false, true]);
    expect(hitsOf("/many/8.xml")).toBe(0);
    // A saved rule's file isn't held to a preview's budget.
    await r.ruleSaved(projectId, "many/9.xml");
    await r.idle(projectId);
    expect(hitsOf("/many/9.xml")).toBe(1);
  });

  it("forgets the preview budgets of idle projects, and keeps a bounded number", async () => {
    const [other] = await conn.db.insert(schema.projects).values({ name: "Other" }).returning();
    if (!other) throw new Error("No project");
    await addTestConnector(conn.db, other.id, {
      name: "Umami",
      type: "umami",
      hostnames: ["127.0.0.1"],
    });
    const r = reads({ budgetMs: 100 });
    await r.files(projectId, ["budget/1.xml"], { wait: true });
    await r.files(other.id, ["budget/2.xml"], { wait: true });
    expect(r.budgets).toBe(2);
    // Both windows are over: the next preview forgets them.
    await new Promise((done) => setTimeout(done, 150));
    await r.files(projectId, ["budget/3.xml"], { wait: true });
    expect(r.budgets).toBe(1);
    // At most maxBudgets are kept, the least used going first.
    const capped = reads({ maxBudgets: 1 });
    await capped.files(projectId, ["budget/4.xml"], { wait: true });
    await capped.files(other.id, ["budget/5.xml"], { wait: true });
    expect(capped.budgets).toBe(1);
    await conn.db.delete(schema.projects).where(sql`id = ${other.id}`);
  });

  it("keeps the queue short, and a saved rule's file goes before previews' files", async () => {
    await forget();
    slowMs = 200;
    const r = reads({ queuedPerProject: 2, waitMs: 20 });
    await r.files(projectId, ["sitemaps/slow.xml"], { wait: false });
    // While that read goes on, two files may wait; the third may not.
    const states = await r.files(projectId, ["q/1.xml", "q/2.xml", "q/3.xml"], { wait: false });
    expect(states.map((f) => f.state)).toEqual(["reading", "reading", "failed"]);
    expect(states[2]?.note).toMatch(/^Too many sitemap files to read now/);
    // A saved rule's file takes the newest preview file's place, and is read first.
    await r.ruleSaved(projectId, "q/saved.xml");
    // The file put out of the queue says so (it isn't waiting any more).
    const [out] = await r.files(projectId, ["q/2.xml"], { wait: false });
    expect(out).toEqual({ file: "q/2.xml", state: "failed", pages: 0, note: TOO_MANY });
    await r.idle(projectId);
    expect(hitsOf("/q/saved.xml")).toBe(1);
    expect(hitsOf("/q/1.xml")).toBe(1);
    expect(hitsOf("/q/2.xml")).toBe(0);
    expect(asked.indexOf("/q/saved.xml")).toBeLessThan(asked.indexOf("/q/1.xml"));
  });

  it("a rule saved while a preview's busy answer is remembered is still read once the site is free", async () => {
    await forget();
    const r = reads({ retryMs: 100 });
    await conn.db.execute(
      sql`update site_reader_state set claimed_until = now() + interval '1 hour' where project_id = ${projectId}`,
    );
    const [busy] = await r.files(projectId, ["sitemaps/news.xml"], { wait: true });
    expect(busy?.state).toBe("busy");
    // Saved within the cooldown: the busy answer is remembered, the retry still comes.
    await r.ruleSaved(projectId, "sitemaps/news.xml");
    await conn.db.execute(
      sql`update site_reader_state set claimed_until = null where project_id = ${projectId}`,
    );
    for (let i = 0; i < 50 && hitsOf("/sitemaps/news.xml") === 0; i++)
      await new Promise((done) => setTimeout(done, 50));
    await r.idle(projectId);
    expect(hitsOf("/sitemaps/news.xml")).toBe(1);
    r.close();
  });

  it("knows a file is read lately by its own read, not by another file listing its pages", async () => {
    await forget();
    await r0().files(projectId, ["sitemaps/blog.xml"], { wait: true });
    // A page of blog.xml was in another file, read today: blog.xml isn't fresh for it.
    await conn.db.execute(sql`delete from site_sitemap_files`);
    await conn.db.execute(
      sql`update site_pages set sitemaps = sitemaps || ${`${origin}/sitemaps/other.xml`}::text, sitemap_seen_at = now()`,
    );
    await conn.db.execute(sql`
      insert into site_sitemap_files (project_id, url, status, pages, last_attempt_at, last_ok_at)
      values (${projectId}, ${`${origin}/sitemaps/other.xml`}, 'ok', 3, now(), now())`);
    await r0().files(projectId, ["sitemaps/blog.xml"], { wait: true });
    expect(hitsOf("/sitemaps/blog.xml")).toBe(2);
    // A read cut short (out of time) isn't fresh either: asked again, it is read again.
    slowMs = 200;
    await readSitemapFiles(conn.db, projectId, ["sitemaps/slow.xml"], {
      deadline: new Date(Date.now() + 300),
      origin,
      fetcher: politeFetcher(0),
    });
    const [row] = await conn.db.execute<{ status: string; last_ok_at: string | null }>(sql`
      select status, last_ok_at from site_sitemap_files where url = ${`${origin}/sitemaps/slow.xml`}`);
    expect(row).toEqual({ status: "partial", last_ok_at: null });
    slowMs = 0;
    const [slow] = await r0().files(projectId, ["sitemaps/slow.xml"], { wait: true });
    expect(slow).toMatchObject({ state: "read", pages: 4 });
    expect(hitsOf("/sitemaps/slow.xml")).toBe(2);
  });

  it("the daily read keeps how each file went, and a bare file name finds a file below an index", async () => {
    await forget();
    await conn.db.execute(sql`delete from page_group_rules`);
    await conn.db
      .insert(schema.pageGroupRules)
      .values({ groupId, kind: "sitemap", value: "sitemaps/gone.xml" });
    await conn.db.execute(
      sql`update site_reader_state set sitemaps_read_at = null, sitemap_progress = null`,
    );
    await readSite(conn.db, projectId, {
      deadline: new Date(Date.now() + 30_000),
      origin,
      fetcher: politeFetcher(0),
    });
    const files = await conn.db.execute<{
      url: string;
      status: string;
      pages: number;
      fresh: boolean;
    }>(sql`
      select url, status, pages, last_ok_at is not null as fresh from site_sitemap_files
      where project_id = ${projectId} order by url`);
    expect(files).toEqual([
      { url: `${origin}/sitemaps/all.xml`, status: "ok", pages: 3, fresh: true },
      { url: `${origin}/sitemaps/gone.xml`, status: "failed", pages: 0, fresh: false },
      { url: `${origin}/sitemaps/part-1.xml`, status: "ok", pages: 2, fresh: true },
      { url: `${origin}/sitemaps/part-2.xml.gz`, status: "ok", pages: 1, fresh: true },
    ]);
    // part-1.xml (only an index lists it) is the file a bare name means: read today, not again.
    hits.clear();
    const [part] = await reads().files(projectId, ["part-1.xml"], { wait: true });
    expect(part).toEqual({ file: "part-1.xml", state: "read", pages: 2, note: null });
    expect(hits.size).toBe(0);
    await conn.db.execute(sql`delete from page_group_rules`);
  });

  describe("a site served elsewhere (the origin override)", () => {
    let exProject = "";
    let exGroup = "";
    /** Requests that would have left this machine. */
    const outside: string[] = [];
    // A network guard: only the local server may be asked.
    const guarded = (): Fetcher => {
      const inner = politeFetcher(0);
      return {
        setGap: (s) => inner.setGap(s),
        get: (u, o) => {
          if (new URL(u).hostname !== "127.0.0.1") {
            outside.push(u);
            throw new Error(`not allowed in tests: ${u}`);
          }
          return inner.get(u, o);
        },
      };
    };
    const read = (files: string[]) =>
      readSitemapFiles(conn.db, exProject, files, {
        deadline: new Date(Date.now() + 10_000),
        origin,
        fetcher: guarded(),
      });
    const exPages = async (file: string) =>
      (
        await conn.db.execute<{ page_key: string }>(sql`
          select page_key from site_pages where project_id = ${exProject} and ${file} = any(sitemaps)
          order by page_key`)
      ).map((r) => r.page_key);

    beforeAll(async () => {
      const [project] = await conn.db
        .insert(schema.projects)
        .values({ name: "Example" })
        .returning();
      exProject = project?.id ?? "";
      await addTestConnector(conn.db, exProject, {
        name: "Umami example",
        type: "umami",
        hostnames: ["site.example"],
      });
      const [group] = await conn.db
        .insert(schema.pageGroups)
        .values({ projectId: exProject, name: "Legacy" })
        .returning();
      exGroup = group?.id ?? "";
    });
    beforeEach(() => {
      outside.length = 0;
    });

    it("asks the override for the site's full URLs, never the site itself", async () => {
      const done = await read(["https://site.example/ex/index-a.xml"]);
      expect(done.files[0]).toMatchObject({ status: "read", pages: 3 });
      expect(outside).toEqual([]);
      expect(hitsOf("/ex/index-a.xml")).toBe(1);
      expect(hitsOf("/ex/a.xml")).toBe(1);
      // Recorded by the site's own addresses.
      expect(await exPages("https://site.example/ex/a.xml")).toEqual(["/ex/a1", "/ex/both"]);
    });

    it("fetches a file two rules' indexes share once, and its pages keep both", async () => {
      await conn.db.execute(sql`delete from site_pages where project_id = ${exProject}`);
      const done = await read([
        "https://site.example/ex/index-a.xml",
        "https://site.example/ex/index-b.xml",
        "https://site.example/ex/shared.xml",
      ]);
      expect(done.files.map((f) => [f.status, f.pages])).toEqual([
        ["read", 3],
        ["read", 3],
        ["read", 2],
      ]);
      expect(outside).toEqual([]);
      expect(hitsOf("/ex/shared.xml")).toBe(1);
      // robots.txt is kept from the read before (a day).
      expect(hitsOf("/robots.txt")).toBe(0);
      expect(await exPages("https://site.example/ex/index-b.xml")).toEqual([
        "/ex/b1",
        "/ex/both",
        "/ex/s1",
      ]);
    });

    it("an index whose file failed is partial, not fresh", async () => {
      const done = await read(["https://site.example/ex/broken-index.xml"]);
      expect(done.files[0]).toMatchObject({
        status: "partial",
        reason: "some of its sitemap files couldn't be read",
      });
      const [row] = await conn.db.execute<{ status: string; last_ok_at: string | null }>(sql`
        select status, last_ok_at from site_sitemap_files
        where project_id = ${exProject} and url = 'https://site.example/ex/broken-index.xml'`);
      expect(row).toEqual({ status: "partial", last_ok_at: null });
    });

    it("a rule stored in an old spelling still takes its file's pages", async () => {
      await conn.db.insert(schema.pageGroupRules).values({
        groupId: exGroup,
        kind: "sitemap",
        value: "https://SITE.example/ex/./b.xml#old",
      });
      await applyProjectGroups(conn.db, exProject);
      const listed = await conn.db.execute<{ page_key: string }>(sql`
        select page_key from page_group_pages where group_id = ${exGroup} order by page_key`);
      expect(listed.map((x) => x.page_key)).toEqual(["/ex/b1", "/ex/both"]);
      // And a read on demand knows it as the file read today.
      hits.clear();
      const [b] = await new SitemapReads(conn.db, { origin, fetcher: guarded }).files(
        exProject,
        ["https://SITE.example/ex/./b.xml#old"],
        { wait: true },
      );
      expect(b).toEqual({
        file: "https://site.example/ex/b.xml",
        state: "read",
        pages: 2,
        note: null,
      });
      expect(hits.size).toBe(0);
      expect(outside).toEqual([]);
    });

    it("forced reload re-reads a fresh sitemap and prunes removed pages from saved groups", async () => {
      const [reloadGroup] = await conn.db
        .insert(schema.pageGroups)
        .values({ projectId: exProject, name: "Reloaded" })
        .returning();
      if (!reloadGroup) throw new Error("No group");
      await conn.db.insert(schema.pageGroupRules).values({
        groupId: reloadGroup.id,
        kind: "sitemap",
        value: "https://site.example/ex/b.xml",
      });
      try {
        const reader = new SitemapReads(conn.db, {
          origin,
          fetcher: guarded,
          reloadCooldownMs: 15_000,
        });
        // Initially /ex/b.xml has /ex/b1 and /ex/both (already fresh from earlier test).
        // Even right after a normal preview read, the first manual reload still runs immediately.
        await reader.files(exProject, ["https://site.example/ex/b.xml"], { wait: true });
        await applyProjectGroups(conn.db, exProject);
        // Change /ex/b.xml on the server: remove /ex/b1, add /ex/b2.
        exBPaths = ["/ex/both", "/ex/b2"];
        try {
          hits.clear();
          const [reloaded] = await reader.files(exProject, ["https://site.example/ex/b.xml"], {
            wait: true,
            force: true,
          });
          expect(reloaded).toEqual({
            file: "https://site.example/ex/b.xml",
            state: "read",
            pages: 2,
            note: null,
          });
          expect(hitsOf("/ex/b.xml")).toBe(1);
          const listed = await conn.db.execute<{ page_key: string }>(sql`
            select page_key from page_group_pages where group_id = ${reloadGroup.id} order by page_key`);
          expect(listed.map((x) => x.page_key)).toEqual(["/ex/b2", "/ex/both"]);
          // A second forced reload right away hits the reload cooldown and explains honestly.
          const [again] = await reader.files(exProject, ["https://site.example/ex/b.xml"], {
            wait: true,
            force: true,
          });
          expect(again).toMatchObject({
            file: "https://site.example/ex/b.xml",
            state: "read",
            note: "Just reloaded — wait a few seconds before reloading again.",
          });
          expect(hitsOf("/ex/b.xml")).toBe(1);
          // When a daily read is in progress, forced reload explains that removed pages wait for it.
          const reader2 = new SitemapReads(conn.db, {
            origin,
            fetcher: guarded,
            reloadCooldownMs: 0,
          });
          await conn.db.execute(sql`
            insert into site_reader_state (project_id, sitemap_progress)
            values (${exProject}, ${JSON.stringify({
              version: SITEMAP_PROGRESS_VERSION,
              started: new Date().toISOString(),
              queue: [{ url: `${origin}/ex/a.xml`, depth: 0 }],
              seen: [],
              failed: false,
            })}::jsonb)
            on conflict (project_id) do update set sitemap_progress = excluded.sitemap_progress`);
          try {
            const [duringDaily] = await reader2.files(
              exProject,
              ["https://site.example/ex/b.xml"],
              { wait: true, force: true },
            );
            expect(duringDaily).toMatchObject({
              file: "https://site.example/ex/b.xml",
              state: "read",
              note: "Pages checked. Removed pages will update once the site's daily read finishes.",
            });
          } finally {
            await conn.db.execute(
              sql`update site_reader_state set sitemap_progress = null where project_id = ${exProject}`,
            );
          }
        } finally {
          exBPaths = ["/ex/b1", "/ex/both"];
        }
      } finally {
        await conn.db.execute(sql`delete from page_groups where id = ${reloadGroup.id}`);
      }
    });
  });
});
