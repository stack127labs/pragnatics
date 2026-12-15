import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { ingestBatch, type PageviewRecord } from "@pragnatics/core";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { politeFetcher } from "./fetcher.ts";
import { allowed, parseBreadcrumbs, parseRobots, parseSitemap, robotsMatch } from "./parse.ts";
import { readSite, siteStatus } from "./reader.ts";

const crumbs = (...names: string[]) =>
  `<html><head><script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebPage", name: "x" },
      {
        "@type": "BreadcrumbList",
        itemListElement: names.map((name, i) => ({ "@type": "ListItem", position: i + 1, name })),
      },
    ],
  })}</script></head><body></body></html>`;

describe("parsers", () => {
  it("follows robots.txt: Pragnatics' own group first, longest rule wins, wildcards", () => {
    const robots = parseRobots(
      "User-agent: *\nDisallow: /\n\nUser-agent: Pragnatics\nUser-agent: other\nDisallow: /api/\nAllow: /api/public$\nDisallow: /*.pdf\nCrawl-delay: 2\nSitemap: https://x.com/s.xml",
    );
    expect(robots.sitemaps).toEqual(["https://x.com/s.xml"]);
    expect(robots.crawlDelay).toBe(2);
    expect(allowed(robots, "/docs/a")).toBe(true);
    expect(allowed(robots, "/api/x")).toBe(false);
    expect(allowed(robots, "/api/public")).toBe(true);
    expect(allowed(robots, "/files/a.pdf")).toBe(false);
    expect(allowed(parseRobots("User-agent: *\nDisallow: /"), "/a")).toBe(false);
    expect(allowed(parseRobots(""), "/a")).toBe(true);
  });

  it("obeys rules for Pragnatics' own name, and hostile patterns finish at once", () => {
    const named = parseRobots(
      "User-agent: PragnaticsSiteReader\nDisallow: /\n\nUser-agent: *\nAllow: /",
    );
    expect(allowed(named, "/a")).toBe(false);
    const started = Date.now();
    expect(robotsMatch(`/${"*a".repeat(25)}b`, `/${"a".repeat(60)}`)).toBe(false);
    expect(Date.now() - started).toBeLessThan(100);
    expect(robotsMatch("/a*c$", "/abc")).toBe(true);
    expect(robotsMatch("/a*c$", "/abcd")).toBe(false);
  });

  it("survives broken data in sitemaps and breadcrumbs", () => {
    expect(
      parseSitemap("<urlset><url><loc>https://x.com/&#1114112;</loc></url></urlset>").entries[0]
        ?.loc,
    ).toBe("https://x.com/&#1114112;");
    expect(
      parseBreadcrumbs(
        '<script type="application/ld+json">{"@type":"BreadcrumbList","itemListElement":[null,{"position":2,"name":"Setup"}]}</script>',
      ),
    ).toEqual(["Setup"]);
  });

  it("reads sitemap pages, indexes, entities and namespaces", () => {
    expect(
      parseSitemap(
        `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://x.com/a?b=1&amp;c=2</loc><lastmod>2026-11-01</lastmod></url><url><loc><![CDATA[https://x.com/b]]></loc></url></urlset>`,
      ),
    ).toEqual({
      kind: "pages",
      entries: [
        { loc: "https://x.com/a?b=1&c=2", lastmod: new Date("2026-11-01T00:00:00Z") },
        { loc: "https://x.com/b", lastmod: null },
      ],
    });
    expect(
      parseSitemap(
        "<sm:sitemapindex><sm:sitemap><sm:loc>https://x.com/1.xml</sm:loc></sm:sitemap></sm:sitemapindex>",
      ),
    ).toEqual({
      kind: "index",
      entries: [{ loc: "https://x.com/1.xml", lastmod: null }],
    });
  });

  it("finds breadcrumbs in JSON-LD, including inside @graph", () => {
    expect(parseBreadcrumbs(crumbs("Home", "Setup", "Setup guide"))).toEqual([
      "Home",
      "Setup",
      "Setup guide",
    ]);
    expect(parseBreadcrumbs("<html>no data</html>")).toBeNull();
    expect(parseBreadcrumbs('<script type="application/ld+json">{bad json</script>')).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("site reader", () => {
  let conn: ReturnType<typeof createDb>;
  let server: Server;
  let origin = "";
  let projectId = "";
  const hits = new Map<string, number>();
  let robotsDown = false;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? "/";
      hits.set(path, (hits.get(path) ?? 0) + 1);
      const send = (
        status: number,
        body: string | Buffer,
        headers: Record<string, string> = {},
      ) => {
        res.writeHead(status, headers);
        res.end(body);
      };
      if (path === "/robots.txt" && robotsDown) return send(503, "down");
      if (path === "/robots.txt")
        return send(200, `User-agent: *\nDisallow: /private\nSitemap: ${origin}/sitemap.xml`);
      if (path === "/sitemap.xml")
        return send(
          200,
          `<sitemapindex><sitemap><loc>${origin}/sitemaps/docs.xml</loc></sitemap><sitemap><loc>${origin}/sitemaps/blog.xml.gz</loc></sitemap><sitemap><loc>http://169.254.169.254/sitemap.xml</loc></sitemap></sitemapindex>`,
        );
      if (path === "/sitemaps/docs.xml")
        return send(
          200,
          `<urlset><url><loc>${origin}/docs/setup</loc><lastmod>2026-11-01</lastmod></url><url><loc>${origin}/private/x</loc></url><url><loc>https://elsewhere.com/x</loc></url></urlset>`,
        );
      if (path === "/sitemaps/blog.xml.gz")
        return send(
          200,
          gzipSync(
            `<urlset><url><loc>${origin}/blog/first-post</loc></url><url><loc>${origin}/docs/setup</loc></url></urlset>`,
          ),
        );
      if (path === "/docs/setup") return send(200, crumbs("Home", "Setup", "Setup guide"));
      if (path === "/blog/first-post") return send(200, crumbs("Home", "Blog", "First Post"));
      if (path === "/setup/old") return send(301, "", { location: "/docs/setup" });
      if (path === "/setup/away") return send(302, "", { location: "http://169.254.169.254/x" });
      return send(404, "not found");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    conn = createDb(url as string);
    await resetDatabase(conn.db);
    const { db } = conn;
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", breadcrumbLevels: [2, 3] })
      .returning();
    if (!project) throw new Error("No project");
    projectId = project.id;
    // The site reader uses the page rules of the project's primary connector.
    const connector = await addTestConnector(db, projectId, {
      name: "Umami",
      type: "umami",
      hostnames: ["127.0.0.1"],
    });
    const at = new Date("2026-11-20T10:00:00Z");
    const view = (id: string, path: string): PageviewRecord => ({
      sourcePageviewId: id,
      sourceVisitId: "v",
      sourceVisitorId: "a",
      viewedAt: at,
      hostname: "127.0.0.1",
      urlPath: path,
    });
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: connector.id,
          pageKeys: { hostnames: ["127.0.0.1"], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: [{ sourceVisitorId: "a", firstSeenAt: at, lastSeenAt: at }],
          visits: [{ sourceVisitId: "v", sourceVisitorId: "a", startedAt: at, endedAt: at }],
          pageviews: [
            view("1", "/setup/old"),
            view("2", "/docs/setup"),
            view("3", "/gone"),
            view("4", "/setup/away"),
          ],
          events: [],
        },
      ),
    );
    const [group] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Blog sitemap" })
      .returning();
    if (!group) throw new Error("No group");
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: group.id, kind: "sitemap", value: "blog.xml.gz" });
    const [docs] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Docs" })
      .returning();
    if (!docs) throw new Error("No group");
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: docs.id, kind: "starts_with", value: "/docs" });
    // Exclude rules: the old URL never joins through a page they remove.
    const [noSetup] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Docs without Setup guide" })
      .returning();
    const [blogNoDocs] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Blog sitemap without docs" })
      .returning();
    if (!noSetup || !blogNoDocs) throw new Error("No group");
    await db.insert(schema.pageGroupRules).values([
      { groupId: noSetup.id, kind: "starts_with", value: "/docs" },
      { groupId: noSetup.id, kind: "exclude_exact", value: "/docs/setup" },
      { groupId: blogNoDocs.id, kind: "sitemap", value: "blog.xml.gz" },
      { groupId: blogNoDocs.id, kind: "exclude_starts_with", value: "/docs" },
    ]);
  });
  afterAll(async () => {
    await conn?.close();
    server?.close();
  });

  it("fills groups from sitemaps, breadcrumbs and redirects, gently and only once", async () => {
    const { db } = conn;
    const deadline = new Date(Date.now() + 60_000);
    const first = await readSite(db, projectId, { deadline, origin, fetcher: politeFetcher(0) });
    expect(first).toMatchObject({
      status: "done",
      sitemapPages: 4,
      pagesRead: 3,
      oldUrlsChecked: 3,
    });
    expect(hits.get("/private/x")).toBeUndefined();
    // A redirect to another host is recorded, never followed, and joins no group.
    const [away] = await db.execute<{ status: number; redirect_to: string | null }>(
      sql`select status, redirect_to from site_pages where page_key = '/setup/away'`,
    );
    expect(away).toEqual({ status: 302, redirect_to: null });

    const members = await db.execute<{ name: string; pages: string[] }>(sql`
      select g.name, array_agg(p.page_key || ' ' || p.source order by p.page_key) as pages
      from page_groups g join page_group_pages p on p.group_id = g.id group by g.name order by g.name`);
    expect(members).toEqual([
      { name: "Blog", pages: ["/blog/first-post breadcrumb"] },
      // /docs/setup is in two sitemap files and keeps both.
      {
        name: "Blog sitemap",
        pages: ["/blog/first-post sitemap", "/docs/setup sitemap", "/setup/old redirect"],
      },
      // The sitemap lists /docs/setup (left out when counting); /setup/old,
      // which moved to it, does not join.
      {
        name: "Blog sitemap without docs",
        pages: ["/blog/first-post sitemap", "/docs/setup sitemap"],
      },
      // The old URL joins a path-rule group through the page it moved to.
      { name: "Docs", pages: ["/setup/old redirect"] },
      { name: "First Post", pages: ["/blog/first-post breadcrumb"] },
      { name: "Setup", pages: ["/docs/setup breadcrumb", "/setup/old redirect"] },
      { name: "Setup guide", pages: ["/docs/setup breadcrumb", "/setup/old redirect"] },
    ]);
    const status = await siteStatus(db, projectId);
    expect(status).toMatchObject({
      in_sitemap: 3,
      read: 3,
      waiting: 0,
      old_urls: 3,
      redirects: 1,
      blocked: 1,
      last_error: null,
    });
    expect(
      [...(status?.sitemaps ?? [])].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0)),
    ).toEqual([
      { url: `${origin}/sitemap.xml`, pages: 4 },
      { url: `${origin}/sitemaps/blog.xml.gz`, pages: 2 },
      { url: `${origin}/sitemaps/docs.xml`, pages: 2 },
    ]);

    // A second run the same day has nothing to read.
    const before = [...hits.values()].reduce((a, b) => a + b, 0);
    const second = await readSite(db, projectId, { deadline, origin, fetcher: politeFetcher(0) });
    expect(second).toMatchObject({
      status: "done",
      sitemapPages: null,
      pagesRead: 0,
      oldUrlsChecked: 0,
      groupPagesAdded: 0,
    });
    // Not even robots.txt: it is kept a day.
    expect([...hits.values()].reduce((a, b) => a + b, 0) - before).toBe(0);
  });

  it("reads big sitemaps over several runs, and pauses when robots.txt is down", async () => {
    const { db } = conn;
    await db.execute(
      sql`update site_reader_state set sitemaps_read_at = null, sitemap_progress = null`,
    );
    // A clock that moves 10 seconds per request, with a 25 second budget.
    let clock = Date.now();
    const inner = politeFetcher(0);
    const slow = {
      setGap: inner.setGap,
      get: async (u: string, o: { follow: boolean; maxBytes: number }) => {
        clock += 10_000;
        return inner.get(u, o);
      },
    };
    const deadline = () => new Date(clock + 25_000);
    const first = await readSite(db, projectId, {
      deadline: deadline(),
      origin,
      fetcher: slow,
      now: () => new Date(clock),
    });
    expect(first.status).toBe("more");
    const [saved] = await db.execute<{ queue: number }>(
      sql`select jsonb_array_length(sitemap_progress -> 'queue') as queue from site_reader_state`,
    );
    expect(saved?.queue).toBeGreaterThan(0);
    for (let run = 0; run < 5; run++)
      await readSite(db, projectId, {
        deadline: deadline(),
        origin,
        fetcher: slow,
        now: () => new Date(clock),
      });
    const [state] = await db.execute<{ done: boolean; progress: unknown }>(
      sql`select sitemaps_read_at is not null as done, sitemap_progress as progress from site_reader_state`,
    );
    expect(state).toEqual({ done: true, progress: null });
    expect((await siteStatus(db, projectId))?.in_sitemap).toBe(3);

    robotsDown = true;
    await db.execute(sql`update site_reader_state set robots = null`);
    const paused = await readSite(db, projectId, {
      deadline: new Date(Date.now() + 60_000),
      origin,
      fetcher: politeFetcher(0),
    });
    expect(paused).toMatchObject({
      status: "stopped",
      reason: "robots.txt could not be read (HTTP 503)",
    });
    robotsDown = false;
  });

  it("with only sitemap rules, reads pages for links but makes no breadcrumb groups", async () => {
    const { db } = conn;
    await db.execute(sql`update projects set breadcrumb_levels = '{}'`);
    // Groups made from breadcrumbs before go, so none made now would show.
    await db.execute(sql`delete from page_groups where breadcrumb_level is not null`);
    await db.execute(sql`update site_pages set read_at = null where in_sitemap`);
    await db.execute(sql`update site_reader_state set sitemaps_read_at = null, robots = null`);
    hits.clear();
    const run = await readSite(db, projectId, {
      deadline: new Date(Date.now() + 60_000),
      origin,
      fetcher: politeFetcher(0),
    });
    // The sitemap's pages are read (one blocked by robots.txt), for their links.
    expect(run).toMatchObject({ status: "done", pagesRead: 3 });
    expect(hits.get("/docs/setup")).toBe(1);
    expect(hits.get("/blog/first-post")).toBe(1);
    const [read] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from site_pages
      where project_id = ${projectId} and in_sitemap and links_read_at is not null`);
    expect(read?.n).toBe(3);
    const made = await db.execute(sql`
      select 1 from page_groups where breadcrumb_level is not null
      union all select 1 from page_group_pages where source = 'breadcrumb'`);
    expect(made).toEqual([]);
  });

  it("never runs twice at once, and skips projects without a site", async () => {
    const { db } = conn;
    await db.execute(sql`update site_reader_state set claimed_until = now() + interval '1 hour'`);
    const busy = await readSite(db, projectId, { deadline: new Date(Date.now() + 1000), origin });
    expect(busy).toMatchObject({ status: "skipped", reason: "Another run is reading this site" });
    await db.execute(sql`update site_reader_state set claimed_until = now() - interval '1 second'`);
    await db.execute(sql`update projects set type = 'github' where id = ${projectId}`);
    const github = await readSite(db, projectId, { deadline: new Date(Date.now() + 1000), origin });
    expect(github).toMatchObject({
      status: "skipped",
      reason: "Only website projects have a site to read",
    });
    await db.execute(sql`update projects set type = 'website' where id = ${projectId}`);
  });
});
