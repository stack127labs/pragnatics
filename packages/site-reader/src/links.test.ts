// Internal links: read from each page the site reader reads, kept as page
// keys of the project's own pages (site_links), replaced on each read.

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ingestBatch } from "@pragnatics/core";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { politeFetcher } from "./fetcher.ts";
import { MAX_PAGE_LINKS, parseLinks } from "./parse.ts";
import { LINK_KEY_BYTES, linkKeys, readableSites, readSite } from "./reader.ts";

describe("parseLinks", () => {
  const page = "https://example.com/blog/post?x=1";

  it("reads a and area links against the page, without fragments, each once", () => {
    const html = `<html><body>
      <a href="/docs">Docs</a>
      <a class="x" href='../about#team'>About</a>
      <A HREF=contact>Contact</A>
      <area href="https://example.com/docs#top">
      <a href="/docs">Docs again</a>
      <a href="https://other.com/x">Other</a>
      <a href="/a?b=1&amp;c=2">Entities</a>
    </body></html>`;
    expect(parseLinks(html, page)).toEqual([
      "https://example.com/docs",
      "https://example.com/about",
      "https://example.com/blog/contact",
      "https://other.com/x",
      "https://example.com/a?b=1&c=2",
    ]);
  });

  it("leaves out non-page schemes, fragments alone, the page itself and hidden markup", () => {
    const html = `
      <a href="#top">Top</a><a href="mailto:a@example.com">Mail</a>
      <a href="javascript:void(0)">JS</a><a href="tel:+100">Call</a><a href="">Empty</a>
      <a href="?x=1">Self</a><a href="/blog/post?x=1#c">Self again</a>
      <!-- <a href="/commented">C</a> -->
      <script>var s = '<a href="/scripted">S</a>';</script>
      <style>a[href="/styled"] {}</style>
      <template><a href="/templated">T</a></template>
      <a href="/kept">Kept</a>`;
    expect(parseLinks(html, page)).toEqual(["https://example.com/kept"]);
  });

  it("follows <base href> and survives broken addresses", () => {
    const html = `<head><base href="https://example.com/docs/"></head>
      <a href="setup">Setup</a><a href="http://[bad">Bad</a><a href="ftp://example.com/x">FTP</a>`;
    expect(parseLinks(html, page)).toEqual(["https://example.com/docs/setup"]);
    expect(parseLinks("<a href='/x'>", "not a url")).toEqual([]);
  });

  it("reads every link: the cap is on the site's own pages only (linkKeys)", () => {
    const html = Array.from({ length: MAX_PAGE_LINKS + 10 }, (_, i) => `<a href="/p${i}">`).join(
      "",
    );
    expect(parseLinks(html, page)).toHaveLength(MAX_PAGE_LINKS + 10);
  });
});

describe("linkKeys", () => {
  const rules = {
    hostnames: ["example.com", "docs.example.com"],
    mergeHostnames: false,
    mergeSlashes: true,
    lowercasePaths: true,
    queryAllowlist: ["lang"],
  };

  it("keeps the site's own pages as page keys with the project's page rules", () => {
    const html = `
      <a href="/Blog/Post/">Same page, other spelling</a>
      <a href="https://www.example.com/Docs/?utm_source=x">www, tracking query</a>
      <a href="/docs?lang=fr">Allowed query</a>
      <a href="https://docs.example.com/Help">Second hostname</a>
      <a href="/caf%C3%A9">Encoded</a>
      <a href="https://other.com/x">Other site</a>`;
    expect(linkKeys(html, "https://example.com/blog/post", rules, "/blog/post")).toEqual({
      keys: ["/docs", "/docs?lang=fr", "docs.example.com/help", "/café"],
      leftOut: 0,
    });
  });

  it("caps the site's own pages, not every link: other sites' links never crowd them out", () => {
    const external = Array.from(
      { length: MAX_PAGE_LINKS },
      (_, i) => `<a href="https://other.com/${i}">`,
    ).join("");
    expect(linkKeys(`${external}<a href="/kept">`, "https://example.com/", rules, "/")).toEqual({
      keys: ["/kept"],
      leftOut: 0,
    });
    // More internal links than kept: the first ones, the rest counted.
    const internal = Array.from({ length: MAX_PAGE_LINKS + 5 }, (_, i) => `<a href="/p${i}">`).join(
      "",
    );
    const many = linkKeys(internal, "https://example.com/", rules, "/");
    expect(many.keys).toHaveLength(MAX_PAGE_LINKS);
    expect(many.leftOut).toBe(5);
  });

  it("leaves out and counts a key too long for the index, and every link of a page whose own key is", () => {
    const long = `/${"x".repeat(3200)}`;
    expect(
      linkKeys(`<a href="${long}"><a href="/ok">`, "https://example.com/", rules, "/"),
    ).toEqual({ keys: ["/ok"], leftOut: 1 });
    expect(Buffer.byteLength(long)).toBeGreaterThan(LINK_KEY_BYTES);
    expect(
      linkKeys(`<a href="/a"><a href="/b">`, `https://example.com${long}`, rules, long),
    ).toEqual({ keys: [], leftOut: 2 });
  });
});

/** A 3,200-character path that doesn't compress, as a real long address (an index entry can't hold it). */
const LONG = randomBytes(2400).toString("base64url");

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("the site reader saves internal links", () => {
  let conn: ReturnType<typeof createDb>;
  let server: Server;
  let origin = "";
  let projectId = "";
  /** What /b answers: a page, then a redirect. */
  let bMoved = false;
  let aDown = false;
  const hits: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? "/";
      hits.push(path);
      const send = (status: number, body: string, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "text/html", ...headers });
        res.end(body);
      };
      if (path === "/robots.txt") return send(200, `User-agent: *\nSitemap: ${origin}/sitemap.xml`);
      if (path === "/sitemap.xml")
        return send(
          200,
          `<urlset>${["/a", "/b", "/c", "/d"].map((p) => `<url><loc>${origin}${p}</loc></url>`).join("")}</urlset>`,
        );
      if (path === "/a" && aDown) return send(503, "down");
      // With a link whose path is 3,201 characters: too long to keep, counted as left out.
      if (path === "/a")
        return send(
          200,
          `<a href="/b">B</a><a href="/C/">C</a><a href="https://other.com/">x</a><a href="/${LONG}">Long</a>`,
        );
      if (path === "/b" && bMoved) return send(301, "", { location: "/c" });
      if (path === "/b")
        return send(200, `<a href="/c">C</a><a href="/a">A</a><a href="/b">self</a>`);
      // With breadcrumbs: a project with breadcrumb levels makes groups from them.
      if (path === "/c")
        return send(
          200,
          `<script type="application/ld+json">${JSON.stringify({
            "@type": "BreadcrumbList",
            itemListElement: ["Home", "Guides", "C"].map((name, i) => ({
              "@type": "ListItem",
              position: i + 1,
              name,
            })),
          })}</script><a href="/a">A</a>`,
        );
      if (path === "/d") return send(404, `<a href="/a">A</a>`);
      return send(404, "not found");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    const [project] = await conn.db
      .insert(schema.projects)
      .values({ name: "Site", breadcrumbLevels: [2] })
      .returning();
    projectId = project?.id as string;
    await addTestConnector(conn.db, projectId, {
      name: "Umami",
      type: "umami",
      hostnames: ["127.0.0.1"],
      lowercasePaths: true,
    });
  });
  afterAll(async () => {
    await conn?.close();
    server?.close();
  });

  const links = async () =>
    (
      await conn.db.execute<{ l: string }>(sql`
        select from_key || ' > ' || to_key as l from site_links where project_id = ${projectId}
        order by 1`)
    ).map((r) => r.l);
  const read = (id = projectId) =>
    readSite(conn.db, id, {
      deadline: new Date(Date.now() + 60_000),
      origin,
      fetcher: politeFetcher(0),
    });

  it("saves each page's links to the site's own pages, as page keys", async () => {
    // A link too long for the index neither stops the run nor the page's other links.
    expect(await read()).toMatchObject({ status: "done", pagesRead: 4 });
    expect(await links()).toEqual(["/a > /b", "/a > /c", "/b > /a", "/b > /c", "/c > /a"]);
    const leftOut = await conn.db.execute<{ key: string; n: number }>(sql`
      select page_key as key, links_left_out as n from site_pages
      where project_id = ${projectId} and links_left_out > 0`);
    expect(leftOut).toEqual([{ key: "/a", n: 1 }]);
    // Every sitemap page has its links saved (the 404 page with none).
    const [n] = await conn.db.execute<{ saved: number }>(sql`
      select count(*)::int as saved from site_pages where project_id = ${projectId} and links_read_at is not null`);
    expect(n?.saved).toBe(4);
  });

  it("replaces a page's links when read again; a redirect has none, a failed read keeps them", async () => {
    bMoved = true;
    aDown = true;
    // Due again: read before (as after a deploy, links_read_at is null).
    await conn.db.execute(
      sql`update site_pages set links_read_at = null where project_id = ${projectId}`,
    );
    await read();
    expect(await links()).toEqual(["/a > /b", "/a > /c", "/c > /a"]);
    const [a] = await conn.db.execute<{ saved: string | null; failures: number }>(sql`
      select links_read_at as saved, read_failures as failures from site_pages
      where project_id = ${projectId} and page_key = '/a'`);
    expect(a).toEqual({ saved: null, failures: 1 });
  });

  it("reads links for a project without breadcrumb levels or groups, and makes no groups", async () => {
    bMoved = false;
    aDown = false;
    const [plain] = await conn.db
      .insert(schema.projects)
      .values({ name: "Plain site", breadcrumbLevels: [] })
      .returning();
    const plainId = plain?.id as string;
    const umami = await addTestConnector(conn.db, plainId, {
      name: "Umami 2",
      type: "umami",
      hostnames: ["127.0.0.1"],
      lowercasePaths: true,
    });
    // An old URL with traffic: checked only for projects with page groups from the site.
    const at = new Date("2026-11-20T10:00:00Z");
    await conn.db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: umami.id,
          pageKeys: { hostnames: ["127.0.0.1"], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: [{ sourceVisitorId: "v", firstSeenAt: at, lastSeenAt: at }],
          visits: [{ sourceVisitId: "v", sourceVisitorId: "v", startedAt: at, endedAt: at }],
          pageviews: [
            {
              sourcePageviewId: "1",
              sourceVisitId: "v",
              sourceVisitorId: "v",
              viewedAt: at,
              hostname: "127.0.0.1",
              urlPath: "/old",
            },
          ],
          events: [],
        },
      ),
    );
    // A GitHub project and a website without a hostname have no site to read.
    const [repo] = await conn.db
      .insert(schema.projects)
      .values({ name: "Repo", type: "github" })
      .returning();
    const [bare] = await conn.db.insert(schema.projects).values({ name: "No host" }).returning();
    const sites = (await readableSites(conn.db)).map((s) => s.id);
    expect(sites).toContain(plainId);
    expect(sites).toContain(projectId);
    expect(sites).not.toContain(repo?.id);
    expect(sites).not.toContain(bare?.id);

    hits.length = 0;
    const run = await read(plainId);
    expect(run).toMatchObject({ status: "done", pagesRead: 4, oldUrlsChecked: 0 });
    // robots.txt, the sitemap and its pages only: the old URL isn't asked.
    expect([...hits].sort()).toEqual(["/a", "/b", "/c", "/d", "/robots.txt", "/sitemap.xml"]);
    const plainLinks = await conn.db.execute<{ l: string }>(sql`
      select from_key || ' > ' || to_key as l from site_links where project_id = ${plainId}
      order by 1`);
    expect(plainLinks.map((r) => r.l)).toEqual([
      "/a > /b",
      "/a > /c",
      "/b > /a",
      "/b > /c",
      "/c > /a",
    ]);
    // The breadcrumbs are kept on the page, but no group is made from them.
    const groups = await conn.db.execute(
      sql`select 1 from page_groups where project_id = ${plainId}`,
    );
    expect(groups).toEqual([]);
    const [c] = await conn.db.execute<{ breadcrumbs: string[] | null }>(sql`
      select breadcrumbs from site_pages where project_id = ${plainId} and page_key = '/c'`);
    expect(c?.breadcrumbs).toEqual(["Home", "Guides", "C"]);

    // After the first pass, a second run the same day reads nothing again.
    hits.length = 0;
    expect(await read(plainId)).toMatchObject({ status: "done", pagesRead: 0 });
    expect(hits).toEqual([]);
  });
});
