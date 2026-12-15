import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildPageKey, ingestBatch } from "@pragnatics/core";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Fetcher, politeFetcher } from "./fetcher.ts";
import { parseSitemap } from "./parse.ts";
import {
  crawlDelayNote,
  keyFor,
  type ReadOptions,
  readSite,
  readSitemapFiles,
  siteStatus,
  urlForKey,
} from "./reader.ts";

// The site reader on sites of many shapes: a huge sitemap read over days,
// sitemaps spelled in other ways, sitemaps kept on another host, several
// hostnames with their own robots.txt, a site only on plain http, a long
// Crawl-delay, pages read again, GA4-only traffic and paths outside ASCII.
// Every site here is served by local test servers (ReadOptions.routes).

const rules = {
  hostnames: ["example.com"],
  lowercasePaths: true,
  queryAllowlist: [],
  mergeSlashes: true,
  mergeHostnames: false,
};

describe("sitemaps however they are spelled", () => {
  it("reads tags with spaces, attributes and namespace prefixes", () => {
    expect(
      parseSitemap(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <url ><loc >https://example.com/a</loc ><lastmod >2026-11-01</lastmod></url>
          <url><loc xml:lang="en">
            https://example.com/b?x=1&amp;y=2
          </loc></url>
          <url><loc><![CDATA[https://example.com/c]]></loc></url>
        </urlset>`,
      ).entries,
    ).toEqual([
      { loc: "https://example.com/a", lastmod: new Date("2026-11-01T00:00:00Z") },
      { loc: "https://example.com/b?x=1&y=2", lastmod: null },
      { loc: "https://example.com/c", lastmod: null },
    ]);
    expect(
      parseSitemap(
        `<ns-1:urlset xmlns:ns-1="http://www.sitemaps.org/schemas/sitemap/0.9"><ns-1:url><ns-1:loc>https://example.com/d</ns-1:loc></ns-1:url></ns-1:urlset>`,
      ),
    ).toEqual({ kind: "pages", entries: [{ loc: "https://example.com/d", lastmod: null }] });
    expect(
      parseSitemap(
        `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" ><sitemap ><loc >https://example.com/1.xml</loc></sitemap></sitemapindex >`,
      ),
    ).toEqual({ kind: "index", entries: [{ loc: "https://example.com/1.xml", lastmod: null }] });
  });

  it("takes a page's own loc, not its image's, and reads text sitemaps and feeds", () => {
    expect(
      parseSitemap(
        `<urlset xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"><url><image:image><image:loc>https://cdn.example.com/a.jpg</image:loc></image:image><loc>https://example.com/a</loc></url><url><image:image><image:loc>https://cdn.example.com/b.jpg</image:loc></image:image></url></urlset>`,
      ).entries.map((e) => e.loc),
    ).toEqual(["https://example.com/a"]);
    expect(parseSitemap("﻿https://example.com/a\r\n\r\nnot a url\nhttps://example.com/b\n")).toEqual(
      {
        kind: "pages",
        entries: [
          { loc: "https://example.com/a", lastmod: null },
          { loc: "https://example.com/b", lastmod: null },
        ],
      },
    );
    expect(
      parseSitemap(
        `<rss version="2.0"><channel><link>https://example.com/</link><item><link>https://example.com/blog/a</link><pubDate>Mon, 02 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>`,
      ).entries,
    ).toEqual([{ loc: "https://example.com/blog/a", lastmod: new Date("2026-11-02T10:00:00Z") }]);
    expect(
      parseSitemap(
        `<feed xmlns="http://www.w3.org/2005/Atom"><entry><link rel="alternate" href="https://example.com/blog/b"/><updated>2026-11-03T00:00:00Z</updated></entry></feed>`,
      ).entries,
    ).toEqual([{ loc: "https://example.com/blog/b", lastmod: new Date("2026-11-03T00:00:00Z") }]);
  });
});

describe("page keys and addresses", () => {
  it("makes an address for a page key on any of the site's hostnames", () => {
    const two = { ...rules, hostnames: ["example.com", "docs.example.com"] };
    expect(urlForKey("/blog/a?id=1", two, "https://example.com")).toBe(
      "https://example.com/blog/a?id=1",
    );
    expect(urlForKey("docs.example.com/help", two, "https://example.com")).toBe(
      "https://docs.example.com/help",
    );
    expect(urlForKey("other.example.org/x", two, "https://example.com")).toBeNull();
  });

  it("hands the builder the path as the URL spells it, so keys match pageviews", () => {
    const pageview = (path: string) => buildPageKey({ hostname: "example.com", path }, rules);
    expect(keyFor("https://example.com/café/", rules)).toBe(pageview("/café").pageKey);
    expect(keyFor("https://www.example.com/blog?id=3", rules)).toBe("/blog");
    expect(keyFor("https://other.example.org/blog", rules)).toBeNull();
  });

  // The page-key builder stores one decoded spelling of every path.
  it("matches an encoded sitemap path to the pageview's", () => {
    expect(buildPageKey({ path: "/caf%C3%A9" }, rules).pageKey).toBe(
      buildPageKey({ path: "/café" }, rules).pageKey,
    );
    expect(keyFor("https://example.com/caf%C3%A9", rules)).toBe(
      buildPageKey({ hostname: "example.com", path: "/café" }, rules).pageKey,
    );
  });

  it("writes the quiet note for a long Crawl-delay", () => {
    expect(crawlDelayNote(30)).toBe(
      "This site asks for a 30-second wait between requests, so pages are read slowly.",
    );
    expect(crawlDelayNote(600)).toContain("10-minute");
    expect(crawlDelayNote(1)).toBeNull();
    expect(crawlDelayNote(null)).toBeNull();
  });
});

type Reply = { status?: number; body?: string; location?: string };
/** A local test server answering by path; every path asked is kept in `hits`. */
async function serve(answer: (path: string) => Reply | undefined) {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = req.url ?? "/";
    hits.push(path);
    const reply = answer(path);
    res.writeHead(
      reply?.status ?? (reply ? 200 : 404),
      reply?.location ? { location: reply.location } : {},
    );
    res.end(reply?.body ?? (reply ? "" : "not found"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const urlset = (...urls: string[]) =>
  `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
const index = (...urls: string[]) =>
  `<sitemapindex>${urls.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join("")}</sitemapindex>`;
const crumbs = (...names: string[]) =>
  `<script type="application/ld+json">${JSON.stringify({
    "@type": "BreadcrumbList",
    itemListElement: names.map((name, i) => ({ position: i + 1, name })),
  })}</script>`;

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("the site reader on sites of many shapes", () => {
  let conn: ReturnType<typeof createDb>;
  const servers: { close: () => Promise<void> }[] = [];
  const site = async (answer: (path: string) => Reply | undefined) => {
    const s = await serve(answer);
    servers.push(s);
    return s;
  };

  /** A project for `hostnames` (its primary connector's page rules), with optional groups. */
  const project = async (
    hostnames: string[],
    options: { levels?: number[]; type?: string; sitemapRule?: string } = {},
  ) => {
    const { db } = conn;
    const [made] = await db
      .insert(schema.projects)
      .values({ name: `Site ${Math.random()}`, breadcrumbLevels: options.levels ?? [] })
      .returning();
    if (!made) throw new Error("No project");
    const connector = await addTestConnector(db, made.id, {
      name: `${options.type ?? "umami"} ${made.id}`,
      type: options.type ?? "umami",
      hostnames,
    });
    const [group] = await db
      .insert(schema.pageGroups)
      .values({ projectId: made.id, name: "Sitemap group" })
      .returning();
    if (!group) throw new Error("No group");
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: group.id, kind: "sitemap", value: options.sitemapRule ?? "sitemap.xml" });
    return { id: made.id, connectorId: connector.id, groupId: group.id };
  };
  const listed = async (projectId: string) =>
    (
      await conn.db.execute<{ url: string }>(
        sql`select url from site_pages where project_id = ${projectId} and in_sitemap order by url`,
      )
    ).map((r) => r.url);
  const pageRow = async (projectId: string, pageUrl: string) => {
    const [row] = await conn.db.execute<{
      status: number | null;
      read_failures: number;
      breadcrumbs: string[] | null;
      redirect_to: string | null;
    }>(sql`select status, read_failures, breadcrumbs, redirect_to from site_pages
      where project_id = ${projectId} and url = ${pageUrl}`);
    return row;
  };
  /** A clock the test moves (days pass in a moment). */
  const clock = (start = Date.now()) => {
    let at = start;
    return {
      now: () => new Date(at),
      ms: () => at,
      add: (ms: number) => {
        at += ms;
      },
    };
  };
  const DAY = 86_400_000;
  const run = (
    projectId: string,
    options: Partial<ReadOptions> & { routes: ReadOptions["routes"] },
  ) =>
    readSite(conn.db, projectId, {
      deadline: new Date((options.now?.() ?? new Date()).getTime() + 3_600_000),
      fetcher: politeFetcher(0),
      ...options,
    });

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
    for (const s of servers) await s.close();
  });

  it("reads 2,500 sitemap files over several days, on from where it stopped, and takes pages off only then", async () => {
    const files = Array.from({ length: 2500 }, (_, i) => `https://example.com/s/${i + 1}.xml`);
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/sitemap.xml" };
      if (path === "/sitemap.xml") return { body: index(...files) };
      const file = /^\/s\/(\d+)\.xml$/.exec(path);
      if (file) return { body: urlset(`https://example.com/p/${file[1]}`) };
    });
    const p = await project(["example.com"]);
    const routes = { "https://example.com": host.origin };
    const time = clock();
    // A page an earlier complete read listed, which the sitemap no longer has.
    await conn.db.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, sitemap_seen_at, in_sitemap)
      values (${p.id}, '/p/gone', 'https://example.com/p/gone', '{https://example.com/s/0.xml}', ${new Date(time.ms() - 2 * DAY).toISOString()}::timestamptz, true)`);

    const sitemapHits = () => host.hits.filter((h) => h.startsWith("/s/")).length;
    await run(p.id, { routes, now: time.now });
    // 1,000 files a day: the index and 999 of its files.
    expect(sitemapHits()).toBe(999);
    expect((await siteStatus(conn.db, p.id, time.now()))?.sitemaps_paused_until).toBeTruthy();
    // Later the same day: nothing more is read, and nothing is taken off.
    time.add(3_600_000);
    await run(p.id, { routes, now: time.now });
    expect(sitemapHits()).toBe(999);
    expect(await listed(p.id)).toContain("https://example.com/p/gone");

    // The next day goes on from the saved queue (no file is read twice).
    time.add(DAY);
    await run(p.id, { routes, now: time.now });
    expect(sitemapHits()).toBe(1999);
    expect(new Set(host.hits.filter((h) => h.startsWith("/s/"))).size).toBe(1999);
    expect(await listed(p.id)).toContain("https://example.com/p/gone");
    time.add(DAY);
    const last = await run(p.id, { routes, now: time.now });
    expect(last.status).toBe("done");
    expect(sitemapHits()).toBe(2500);
    expect(host.hits.filter((h) => h === "/sitemap.xml")).toHaveLength(1);
    // Complete: every page is on the list, and the one gone from the sitemap leaves it.
    const pages = await listed(p.id);
    expect(pages).toHaveLength(2500);
    expect(pages).not.toContain("https://example.com/p/gone");
    const status = await siteStatus(conn.db, p.id, time.now());
    expect(status?.sitemaps_read_at).toBeTruthy();
    expect(status?.sitemaps_paused_until).toBeNull();
  }, 120_000);

  it("reads `<loc >` and namespaced sitemaps, and keeps a file's pages when it suddenly reads as 0", async () => {
    let broken = false;
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "User-agent: *\nAllow: /" };
      if (path === "/sitemap.xml")
        return {
          body: `<sm:sitemapindex xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9"><sm:sitemap><sm:loc >https://example.com/a.xml</sm:loc></sm:sitemap><sm:sitemap><sm:loc>https://example.com/b.xml</sm:loc></sm:sitemap></sm:sitemapindex>`,
        };
      if (path === "/a.xml")
        return {
          body: broken
            ? "<html><body>Something went wrong</body></html>"
            : `<urlset><url><loc >https://example.com/one</loc ></url><url><loc xml:lang="en">https://example.com/two</loc></url></urlset>`,
        };
      if (path === "/b.xml") return { body: urlset("https://example.com/three") };
    });
    const p = await project(["example.com"]);
    const routes = { "https://example.com": host.origin };
    const time = clock();
    await run(p.id, { routes, now: time.now });
    expect(await listed(p.id)).toEqual([
      "https://example.com/one",
      "https://example.com/three",
      "https://example.com/two",
    ]);
    broken = true;
    time.add(DAY + 1000);
    await run(p.id, { routes, now: time.now });
    // A failed read, not "every page left": the pages stay on the list.
    expect(await listed(p.id)).toEqual([
      "https://example.com/one",
      "https://example.com/three",
      "https://example.com/two",
    ]);
    const [file] = await conn.db.execute<{ status: string; error: string }>(
      sql`select status, error from site_sitemap_files where project_id = ${p.id} and url = 'https://example.com/a.xml'`,
    );
    expect(file).toMatchObject({ status: "failed" });
    expect(file?.error).toContain("listed pages before");
  });

  it("reads sitemap files kept on another host when robots.txt or Search Console points there", async () => {
    const news = await site((path) => {
      if (path === "/robots.txt")
        return { body: "User-agent: *\nSitemap: https://sitemaps.cdn.example.net/news.xml" };
    });
    const cdn = await site((path) => {
      if (path === "/news.xml")
        return {
          body: index(
            "https://sitemaps.cdn.example.net/news-1.xml",
            "https://unrelated.example.org/x.xml",
          ),
        };
      if (path === "/news-1.xml")
        return {
          body: urlset(
            "https://news.example.com/a",
            "https://news.example.com/b",
            "https://other.example.org/c",
          ),
        };
      if (path === "/gsc.xml") return { body: urlset("https://news.example.com/from-gsc") };
    });
    const elsewhere = await site(() => ({ body: urlset("https://news.example.com/never") }));
    const p = await project(["news.example.com"], {
      sitemapRule: "https://static.example.net/gsc.xml",
    });
    // Search Console knows a sitemap on a third host.
    const gsc = await addTestConnector(conn.db, p.id, {
      name: `gsc ${p.id}`,
      type: "gsc",
      hostnames: [],
    });
    await conn.db.execute(sql`
      insert into gsc_sitemaps (connector_id, path, day) values (${gsc.id}, 'https://static.example.net/gsc.xml', '2026-12-01')`);
    const routes = {
      "https://news.example.com": news.origin,
      "https://sitemaps.cdn.example.net": cdn.origin,
      "https://static.example.net": cdn.origin,
      "https://unrelated.example.org": elsewhere.origin,
    };
    const read = await run(p.id, { routes });
    expect(read.status).toBe("done");
    // Only pages on the site's own hostname count.
    expect(await listed(p.id)).toEqual([
      "https://news.example.com/a",
      "https://news.example.com/b",
      "https://news.example.com/from-gsc",
    ]);
    // A host the site never pointed to isn't asked.
    expect(elsewhere.hits).toEqual([]);
    // The rule's file is read on demand too.
    const now = await readSitemapFiles(conn.db, p.id, ["https://static.example.net/gsc.xml"], {
      deadline: new Date(Date.now() + 60_000),
      routes,
      fetcher: politeFetcher(0),
    });
    expect(now.files[0]).toMatchObject({ status: "read", pages: 1 });
  });

  it("reads each hostname's own robots.txt and sitemaps", async () => {
    const www = await site((path) => {
      if (path === "/robots.txt")
        return {
          body: "User-agent: *\nDisallow: /private\nSitemap: https://www.example.com/sitemap.xml",
        };
      if (path === "/sitemap.xml")
        return {
          body: urlset("https://www.example.com/home", "https://www.example.com/private/y"),
        };
      if (path === "/home") return { body: crumbs("Home") };
    });
    const docs = await site((path) => {
      // No sitemap line: its /sitemap.xml is read.
      if (path === "/robots.txt") return { body: "User-agent: *\nDisallow: /internal" };
      if (path === "/sitemap.xml")
        return {
          body: urlset(
            "https://docs.example.com/guide",
            "https://docs.example.com/private/ok",
            "https://docs.example.com/internal/x",
          ),
        };
      if (path === "/guide") return { body: crumbs("Docs") };
      if (path === "/private/ok") return { body: crumbs("Docs") };
    });
    const p = await project(["www.example.com", "docs.example.com"], { levels: [1] });
    const read = await run(p.id, {
      routes: { "https://www.example.com": www.origin, "https://docs.example.com": docs.origin },
    });
    expect(read.status).toBe("done");
    expect(docs.hits).toContain("/robots.txt");
    expect(docs.hits).toContain("/sitemap.xml");
    // www's rules don't apply to docs, and docs' own rules do.
    expect((await pageRow(p.id, "https://docs.example.com/private/ok"))?.status).toBe(200);
    expect((await pageRow(p.id, "https://docs.example.com/internal/x"))?.status).toBe(-1);
    expect((await pageRow(p.id, "https://www.example.com/private/y"))?.status).toBe(-1);
    expect(docs.hits).not.toContain("/internal/x");
    expect(www.hits).not.toContain("/private/y");
  });

  it("reads a site served only over plain http", async () => {
    const closed = await serve(() => undefined);
    await closed.close();
    const plain = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: http://plain.example.com/sitemap.xml" };
      if (path === "/sitemap.xml")
        return { body: urlset("http://plain.example.com/a", "https://plain.example.com/b") };
      if (path === "/a" || path === "/b") return { body: crumbs("Plain") };
    });
    const p = await project(["plain.example.com"], { levels: [1] });
    const read = await run(p.id, {
      routes: {
        // https doesn't answer at all.
        "https://plain.example.com": closed.origin,
        "http://plain.example.com": plain.origin,
      },
    });
    expect(read.status).toBe("done");
    expect(read.pagesRead).toBe(2);
    expect((await pageRow(p.id, "http://plain.example.com/a"))?.breadcrumbs).toEqual(["Plain"]);
    expect((await pageRow(p.id, "https://plain.example.com/b"))?.breadcrumbs).toEqual(["Plain"]);
  });

  it("waits the full Crawl-delay of 30 seconds, across runs, and says so", async () => {
    const host = await site((path) => {
      if (path === "/robots.txt")
        return { body: "User-agent: *\nCrawl-delay: 30\nSitemap: https://example.com/sitemap.xml" };
      if (path === "/sitemap.xml")
        return { body: urlset(...[1, 2, 3, 4, 5, 6].map((n) => `https://example.com/p${n}`)) };
      if (path.startsWith("/p")) return { body: crumbs("Slow") };
    });
    const p = await project(["example.com"], { levels: [1] });
    const time = clock();
    const asked: number[] = [];
    const fetcher = (): Fetcher => {
      const inner = politeFetcher(1, { now: time.ms, sleep: async (ms) => time.add(ms) });
      return {
        ...inner,
        get: async (u, o) => {
          const response = await inner.get(u, o);
          // When the request started, after the fetcher's wait.
          asked.push(inner.lastAt?.() ?? 0);
          return response;
        },
      };
    };
    const routes = { "https://example.com": host.origin };
    const first = await run(p.id, {
      routes,
      now: time.now,
      fetcher: fetcher(),
      deadline: new Date(time.ms() + 100_000),
    });
    // robots.txt, the sitemap and 2 pages fit in 100 seconds; the rest waits.
    expect(first.status).toBe("more");
    expect(asked).toHaveLength(4);
    expect(asked.slice(1).map((t, i) => t - (asked[i] as number))).toEqual([
      30_000, 30_000, 30_000,
    ]);
    expect(first.note).toBe(
      "This site asks for a 30-second wait between requests, so pages are read slowly.",
    );
    expect((await siteStatus(conn.db, p.id))?.note).toBe(first.note);
    // The next run (a new fetcher) still waits 30 seconds after the last request.
    const lastOfFirst = asked.at(-1) as number;
    time.add(5_000);
    await run(p.id, {
      routes,
      now: time.now,
      fetcher: fetcher(),
      deadline: new Date(time.ms() + 100_000),
    });
    expect(asked[4]).toBe(lastOfFirst + 30_000);
    expect(host.hits.filter((h) => h === "/robots.txt")).toHaveLength(1);
  });

  it("reads pages without a last-changed date again after about 30 days, and retries failed reads", async () => {
    let flaky = 0;
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/sitemap.xml" };
      if (path === "/sitemap.xml")
        return {
          body: `<urlset><url><loc>https://example.com/nodate</loc></url><url><loc>https://example.com/dated</loc><lastmod>2026-01-01</lastmod></url><url><loc>https://example.com/flaky</loc></url></urlset>`,
        };
      if (path === "/flaky") return ++flaky <= 2 ? { status: 503 } : { body: crumbs("Back") };
      return { body: crumbs("Page") };
    });
    const p = await project(["example.com"], { levels: [1] });
    const routes = { "https://example.com": host.origin };
    const time = clock();
    const pageHits = (page: string) => host.hits.filter((h) => h === page).length;
    await run(p.id, { routes, now: time.now });
    expect([pageHits("/nodate"), pageHits("/dated"), pageHits("/flaky")]).toEqual([1, 1, 1]);
    // A failed read isn't taken as read: it counts a failure.
    expect(await pageRow(p.id, "https://example.com/flaky")).toMatchObject({ read_failures: 1 });
    expect((await siteStatus(conn.db, p.id, time.now()))?.failing).toBe(1);

    // Tried again after a day; then after 3 days more.
    time.add(DAY / 2);
    await run(p.id, { routes, now: time.now });
    expect(pageHits("/flaky")).toBe(1);
    time.add(DAY / 2 + 60_000);
    await run(p.id, { routes, now: time.now });
    expect(pageHits("/flaky")).toBe(2);
    expect(await pageRow(p.id, "https://example.com/flaky")).toMatchObject({ read_failures: 2 });
    time.add(2 * DAY);
    await run(p.id, { routes, now: time.now });
    expect(pageHits("/flaky")).toBe(2);
    time.add(DAY + 60_000);
    await run(p.id, { routes, now: time.now });
    expect(pageHits("/flaky")).toBe(3);
    expect(await pageRow(p.id, "https://example.com/flaky")).toMatchObject({
      read_failures: 0,
      status: 200,
      breadcrumbs: ["Back"],
    });

    // 4 days in: nothing is read again yet.
    expect([pageHits("/nodate"), pageHits("/dated")]).toEqual([1, 1]);
    // 34 days in: the page without a date is read again; the dated one isn't.
    time.add(30 * DAY);
    await run(p.id, { routes, now: time.now });
    expect([pageHits("/nodate"), pageHits("/dated")]).toEqual([2, 1]);
  });

  it("finds old URLs in daily page totals (GA4 only), on each URL's own hostname", async () => {
    const shop = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://shop.example.com/news.xml" };
      if (path === "/news.xml") return { body: urlset("https://shop.example.com/blog/new-post") };
      if (path === "/blog/old-post") return { status: 301, location: "/blog/new-post" };
    });
    const docs = await site((path) => {
      if (path === "/robots.txt") return { status: 404 };
      if (path === "/old-doc") return { status: 301, location: "/new-doc" };
    });
    const p = await project(["shop.example.com", "docs.shop.example.com"], {
      type: "ga4",
      sitemapRule: "news.xml",
    });
    // GA4 has no single pageviews: only daily page totals.
    await conn.db.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, path, page_key, pageviews) values
        (${p.connectorId}, '2026-12-01', 'page', '/blog/old-post', '/blog/old-post', 50),
        (${p.connectorId}, '2026-12-01', 'page', '/old-doc', 'docs.shop.example.com/old-doc', 5),
        (${p.connectorId}, '2026-12-01', 'page', '/x', 'elsewhere.example.org/x', 9)`);
    const read = await run(p.id, {
      routes: {
        "https://shop.example.com": shop.origin,
        "https://docs.shop.example.com": docs.origin,
      },
    });
    expect(read.oldUrlsChecked).toBe(2);
    expect(await pageRow(p.id, "https://shop.example.com/blog/old-post")).toMatchObject({
      status: 301,
      redirect_to: "/blog/new-post",
    });
    // Read on its own hostname, not the first one.
    expect(docs.hits).toContain("/old-doc");
    expect(shop.hits).not.toContain("/old-doc");
    expect((await pageRow(p.id, "https://docs.shop.example.com/old-doc"))?.status).toBe(301);
    // The old URL joins the group of the page it moved to.
    const members = await conn.db.execute<{ page_key: string; source: string }>(sql`
      select page_key, source from page_group_pages where group_id = ${p.groupId} order by page_key`);
    expect(members).toEqual([
      { page_key: "/blog/new-post", source: "sitemap" },
      { page_key: "/blog/old-post", source: "redirect" },
    ]);
  });

  it("finds old URLs whose stored key keeps a port, on the site's hostnames", async () => {
    const docs = await site((path) => {
      if (path === "/robots.txt") return { status: 404 };
      if (path === "/old-doc") return { status: 301, location: "/new-doc" };
    });
    const p = await project(["shop.example.com", "docs.shop.example.com"], {
      type: "ga4",
      sitemapRule: "news.xml",
    });
    await conn.db.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, path, page_key, pageviews) values
        (${p.connectorId}, '2026-12-01', 'page', '/old-doc', 'docs.shop.example.com:8443/old-doc', 5),
        (${p.connectorId}, '2026-12-01', 'page', '/x', 'elsewhere.example.org:8443/x', 9)`);
    const read = await run(p.id, {
      routes: {
        "https://shop.example.com": docs.origin,
        "https://docs.shop.example.com:8443": docs.origin,
      },
    });
    expect(read.oldUrlsChecked).toBe(1);
    expect(docs.hits).toContain("/old-doc");
    const rows = await conn.db.execute<{ page_key: string }>(sql`
      select page_key from site_pages where project_id = ${p.id} order by page_key`);
    expect(rows.map((r) => r.page_key)).toEqual(["docs.shop.example.com:8443/old-doc"]);
  });

  it("puts a sitemap page outside ASCII in the group under the pageview's key", async () => {
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/sitemap.xml" };
      if (path === "/sitemap.xml") return { body: urlset("https://example.com/café/") };
    });
    const p = await project(["example.com"]);
    const at = new Date("2026-12-01T10:00:00Z");
    await conn.db.transaction((tx) =>
      ingestBatch(
        tx,
        { connectorId: p.connectorId, pageKeys: rules },
        {
          visitors: [{ sourceVisitorId: "u", firstSeenAt: at, lastSeenAt: at }],
          visits: [{ sourceVisitId: "v", sourceVisitorId: "u", startedAt: at, endedAt: at }],
          pageviews: [
            {
              sourcePageviewId: "1",
              sourceVisitId: "v",
              sourceVisitorId: "u",
              viewedAt: at,
              hostname: "example.com",
              urlPath: "/café",
            },
          ],
          events: [],
        },
      ),
    );
    await run(p.id, { routes: { "https://example.com": host.origin } });
    const [match] = await conn.db.execute<{ n: number }>(sql`
      select count(*)::int as n from page_group_pages g join pageviews v on v.page_key = g.page_key
      where g.group_id = ${p.groupId} and v.connector_id = ${p.connectorId}`);
    expect(match?.n).toBe(1);
  });
});
