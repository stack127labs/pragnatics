import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { politeFetcher } from "./fetcher.ts";
import { applyGroups, GONE_READS, type ReadOptions, readSite, readSitemapFiles } from "./reader.ts";

// Sitemap groups follow their sitemap, each group on its own: after a daily
// read that went to the end, a group whose sitemap files all read cleanly
// drops the pages they no longer list (and old URLs that joined through
// them). A broken file holds back only the groups whose rules lead to it,
// until it is gone (404, 410, no pages) on GONE_READS full reads in a row.
// Every site here is a local test server (ReadOptions.routes).

type Reply = { status?: number; body?: string; location?: string };
const urlset = (...paths: string[]) =>
  `<urlset>${paths.map((p) => `<url><loc>https://example.com${p}</loc></url>`).join("")}</urlset>`;
const index = (...files: string[]) =>
  `<sitemapindex>${files.map((f) => `<sitemap><loc>https://example.com/${f}</loc></sitemap>`).join("")}</sitemapindex>`;

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("sitemap groups prune each group on its own", () => {
  let conn: ReturnType<typeof createDb>;
  const servers: Server[] = [];
  const DAY = 86_400_000;

  /** A local site answering by path (404 for anything else). */
  const site = async (
    answer: (path: string) => Reply | undefined | Promise<Reply | undefined>,
    host = "https://example.com",
  ) => {
    const server = createServer(async (req, res) => {
      const reply = await answer(req.url ?? "/");
      res.writeHead(
        reply?.status ?? (reply ? 200 : 404),
        reply?.location ? { location: reply.location } : {},
      );
      res.end(reply?.body ?? (reply ? "" : "not found"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    return { [host]: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const clock = () => {
    let at = Date.now();
    return {
      now: () => new Date(at),
      nextDay: () => {
        at += DAY + 1000;
      },
      later: (ms: number) => {
        at += ms;
      },
    };
  };
  /** A project on example.com (and other hostnames) with one group per entry: its sitemap rule values. */
  const project = async (rules: (string | string[])[], hostnames = ["example.com"]) => {
    const { db } = conn;
    const [made] = await db
      .insert(schema.projects)
      .values({ name: `Site ${Math.random()}`, breadcrumbLevels: [] })
      .returning();
    if (!made) throw new Error("No project");
    await addTestConnector(db, made.id, {
      name: `umami ${made.id}`,
      type: "umami",
      hostnames,
    });
    const groups: string[] = [];
    for (const values of rules) {
      const [group] = await db
        .insert(schema.pageGroups)
        .values({ projectId: made.id, name: `Group ${values}` })
        .returning();
      if (!group) throw new Error("No group");
      for (const value of [values].flat())
        await db
          .insert(schema.pageGroupRules)
          .values({ groupId: group.id, kind: "sitemap", value });
      groups.push(group.id);
    }
    return { id: made.id, groups };
  };
  const members = async (groupId: string) =>
    (
      await conn.db.execute<{ page_key: string; source: string }>(
        sql`select page_key, source from page_group_pages where group_id = ${groupId} order by page_key collate "C", source collate "C"`,
      )
    ).map((r) => `${r.page_key} ${r.source}`);
  const listed = async (projectId: string) =>
    (
      await conn.db.execute<{ page_key: string }>(
        sql`select page_key from site_pages where project_id = ${projectId} and in_sitemap order by page_key collate "C"`,
      )
    ).map((r) => r.page_key);
  const goneReads = async (projectId: string, file: string) => {
    const [row] = await conn.db.execute<{ n: number }>(
      sql`select gone_reads as n from site_sitemap_files where project_id = ${projectId} and url = ${`https://example.com/${file}`}`,
    );
    return row?.n;
  };
  const read = (
    projectId: string,
    routes: ReadOptions["routes"],
    time: ReturnType<typeof clock>,
    more: Partial<ReadOptions> = {},
  ) =>
    readSite(conn.db, projectId, {
      deadline: new Date(time.now().getTime() + 3_600_000),
      fetcher: politeFetcher(0),
      routes,
      now: time.now,
      ...more,
    });
  const run = async (
    projectId: string,
    routes: ReadOptions["routes"],
    time: ReturnType<typeof clock>,
  ) => {
    const result = await read(projectId, routes, time);
    expect(result.status).toBe("done");
    return result;
  };
  const readNow = (
    projectId: string,
    files: string[],
    routes: ReadOptions["routes"],
    time: ReturnType<typeof clock>,
  ) =>
    readSitemapFiles(conn.db, projectId, files, {
      deadline: new Date(time.now().getTime() + 60_000),
      now: time.now,
      routes,
      fetcher: politeFetcher(0),
    });

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  });

  it("a broken file holds back only its own group; pages that joined another way stay; a page that comes back rejoins", async () => {
    let a = ["/a1", "/a2"];
    let b: Reply = { body: urlset("/b1", "/b2") };
    const routes = await site((path) => {
      if (path === "/robots.txt")
        return { body: "Sitemap: https://example.com/a.xml\nSitemap: https://example.com/b.xml" };
      if (path === "/a.xml") return { body: urlset(...a) };
      if (path === "/b.xml") return b;
    });
    const p = await project(["a.xml", "b.xml"]);
    const [groupA, groupB] = p.groups as [string, string];
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual(["/a1 sitemap", "/a2 sitemap"]);
    expect(await members(groupB)).toEqual(["/b1 sitemap", "/b2 sitemap"]);
    await conn.db.execute(sql`
      insert into page_group_pages (group_id, page_key, source) values
        (${groupA}, '/a2', 'manual'), (${groupA}, '/imp', 'import'), (${groupA}, '/crumb', 'breadcrumb'),
        (${groupA}, '/hand', 'redirect')`);

    // /a2 leaves a.xml and /b2 leaves b.xml, but b.xml fails (a server error).
    a = ["/a1"];
    b = { status: 500 };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual([
      "/a1 sitemap",
      "/a2 manual",
      "/crumb breadcrumb",
      "/hand redirect",
      "/imp import",
    ]);
    expect(await members(groupB)).toEqual(["/b1 sitemap", "/b2 sitemap"]);
    // The project's read isn't complete, so pages stay on the list as before.
    expect(await listed(p.id)).toEqual(["/a1", "/a2", "/b1", "/b2"]);
    // Groups applied again (another run, a rule saved) don't take /a2 back.
    await applyGroups(conn.db, p.id, []);
    await applyGroups(conn.db, p.id, [], { groups: [groupA] });
    expect(await members(groupA)).not.toContain("/a2 sitemap");

    // b.xml reads again: its group drops /b2 too.
    b = { body: urlset("/b1") };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupB)).toEqual(["/b1 sitemap"]);
    expect(await listed(p.id)).toEqual(["/a1", "/b1"]);

    // Back in the sitemap: back in the group.
    a = ["/a1", "/a2"];
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupA)).toContain("/a2 sitemap");
  });

  for (const [how, reply] of [
    ["answers 404", { status: 404 }],
    ["answers 410", { status: 410 }],
    ["lists no pages", { body: urlset() }],
  ] as const)
    it(`a rule's file that ${how} on ${GONE_READS} full reads in a row counts as gone`, async () => {
      let b: Reply = { body: urlset("/b1", "/b2") };
      const routes = await site((path) => {
        if (path === "/robots.txt")
          return { body: "Sitemap: https://example.com/a.xml\nSitemap: https://example.com/b.xml" };
        if (path === "/a.xml") return { body: urlset("/a1") };
        if (path === "/b.xml") return b;
      });
      const p = await project(["a.xml", "b.xml"]);
      const groupB = p.groups[1] as string;
      const time = clock();
      await run(p.id, routes, time);
      await conn.db.execute(
        sql`insert into page_group_pages (group_id, page_key, source) values (${groupB}, '/b9', 'manual')`,
      );
      b = reply;
      for (let day = 1; day < GONE_READS; day++) {
        time.nextDay();
        await run(p.id, routes, time);
        expect(await goneReads(p.id, "b.xml")).toBe(day);
        expect(await members(groupB)).toEqual(["/b1 sitemap", "/b2 sitemap", "/b9 manual"]);
      }
      time.nextDay();
      await run(p.id, routes, time);
      expect(await goneReads(p.id, "b.xml")).toBe(GONE_READS);
      expect(await members(groupB)).toEqual(["/b9 manual"]);

      // It comes back: its pages rejoin, and the count starts again.
      b = { body: urlset("/b1") };
      time.nextDay();
      await run(p.id, routes, time);
      expect(await goneReads(p.id, "b.xml")).toBe(0);
      expect(await members(groupB)).toEqual(["/b1 sitemap", "/b9 manual"]);
    });

  it("a web page served where a sitemap with pages was is a failed read, never gone", async () => {
    let b: Reply = { body: urlset("/b1", "/b2") };
    const routes = await site((path) => {
      if (path === "/robots.txt")
        return { body: "Sitemap: https://example.com/a.xml\nSitemap: https://example.com/b.xml" };
      if (path === "/a.xml") return { body: urlset("/a1") };
      if (path === "/b.xml") return b;
    });
    const p = await project(["a.xml", "b.xml"]);
    const groupB = p.groups[1] as string;
    const time = clock();
    await run(p.id, routes, time);
    b = {
      body: "<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>",
    };
    for (let day = 1; day <= GONE_READS + 1; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      expect(await goneReads(p.id, "b.xml")).toBe(0);
      expect(await members(groupB)).toEqual(["/b1 sitemap", "/b2 sitemap"]);
    }
  });

  it("a 5xx never counts toward a file being gone, and breaks the run of reads", async () => {
    let b: Reply = { body: urlset("/b1", "/b2") };
    const routes = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/b.xml" };
      if (path === "/b.xml") return b;
    });
    const p = await project(["b.xml"]);
    const groupB = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    const day = async (reply: Reply, count: number) => {
      b = reply;
      time.nextDay();
      await run(p.id, routes, time);
      expect(await goneReads(p.id, "b.xml")).toBe(count);
    };
    await day({ status: 404 }, 1);
    await day({ status: 404 }, 2);
    await day({ status: 503 }, 0);
    await day({ status: 404 }, 1);
    await day({ status: 502 }, 0);
    await day({ status: 500 }, 0);
    await day({ status: 500 }, 0);
    expect(await members(groupB)).toEqual(["/b1 sitemap", "/b2 sitemap"]);
    await day({ status: 404 }, 1);
    await day({ status: 404 }, 2);
    expect(await members(groupB)).toEqual(["/b1 sitemap", "/b2 sitemap"]);
    await day({ status: 404 }, 3);
    expect(await members(groupB)).toEqual([]);
  });

  it("a file below an index holds back the index's group until it is gone for good", async () => {
    let c2: Reply = { body: urlset("/c2") };
    const routes = await site((path) => {
      if (path === "/robots.txt")
        return {
          body: "Sitemap: https://example.com/index.xml\nSitemap: https://example.com/a.xml",
        };
      if (path === "/index.xml") return { body: index("c1.xml", "c2.xml") };
      if (path === "/c1.xml") return { body: urlset("/c1") };
      if (path === "/c2.xml") return c2;
      if (path === "/a.xml") return { body: urlset("/a1") };
    });
    const p = await project(["index.xml", "a.xml"]);
    const [groupC, groupA] = p.groups as [string, string];
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(groupC)).toEqual(["/c1 sitemap", "/c2 sitemap"]);
    c2 = { status: 404 };
    for (let day = 1; day < GONE_READS; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      expect(await members(groupC)).toEqual(["/c1 sitemap", "/c2 sitemap"]);
      expect(await members(groupA)).toEqual(["/a1 sitemap"]);
    }
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupC)).toEqual(["/c1 sitemap"]);
  });

  it("old URLs leave with the page they redirect to (up to three redirects in a row)", async () => {
    let a = ["/a1", "/a2"];
    const routes = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/a.xml" };
      if (path === "/a.xml") return { body: urlset(...a) };
    });
    const p = await project(["a.xml"]);
    const groupA = p.groups[0] as string;
    await conn.db.insert(schema.pageGroupRules).values({
      groupId: groupA,
      kind: "starts_with",
      value: "/keep",
    });
    // Old URLs: /old-a2 -> /a2, /older -> /old-a2, /oldest -> /older; /old-a1 -> /a1;
    // /old-k -> /keep/x (in the group by its include rule).
    await conn.db.execute(sql`
      insert into site_pages (project_id, page_key, url, redirect_to) values
        (${p.id}, '/old-a2', 'https://example.com/old-a2', '/a2'),
        (${p.id}, '/older', 'https://example.com/older', '/old-a2'),
        (${p.id}, '/oldest', 'https://example.com/oldest', '/older'),
        (${p.id}, '/old-a1', 'https://example.com/old-a1', '/a1'),
        (${p.id}, '/old-k', 'https://example.com/old-k', '/keep/x')`);
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual([
      "/a1 sitemap",
      "/a2 sitemap",
      "/old-a1 redirect",
      "/old-a2 redirect",
      "/old-k redirect",
      "/older redirect",
      "/oldest redirect",
    ]);
    // /older also joined by hand: that stays.
    await conn.db.execute(
      sql`insert into page_group_pages (group_id, page_key, source) values (${groupA}, '/older', 'manual')`,
    );

    a = ["/a1"];
    time.nextDay();
    await run(p.id, routes, time);
    // /old-a2 left with /a2; /older's new page left, but /older stays by hand,
    // so /oldest (which redirects to it) stays too.
    expect(await members(groupA)).toEqual([
      "/a1 sitemap",
      "/old-a1 redirect",
      "/old-k redirect",
      "/older manual",
      "/oldest redirect",
    ]);

    // Without the hand-added row, the whole chain leaves.
    await conn.db.execute(
      sql`delete from page_group_pages where group_id = ${groupA} and page_key = '/older' and source = 'manual'`,
    );
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual(["/a1 sitemap", "/old-a1 redirect", "/old-k redirect"]);

    // /a2 comes back: its old URLs join again.
    a = ["/a1", "/a2"];
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual([
      "/a1 sitemap",
      "/a2 sitemap",
      "/old-a1 redirect",
      "/old-a2 redirect",
      "/old-k redirect",
      "/older redirect",
      "/oldest redirect",
    ]);
  });

  it("a read on demand (only some groups) never takes pages out", async () => {
    let a = ["/a1", "/a2"];
    const routes = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/a.xml" };
      if (path === "/a.xml") return { body: urlset(...a) };
    });
    const p = await project(["a.xml"]);
    const groupA = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    a = ["/a1"];
    time.nextDay();
    const now = await readSitemapFiles(conn.db, p.id, ["a.xml"], {
      deadline: new Date(time.now().getTime() + 60_000),
      now: time.now,
      routes,
      fetcher: politeFetcher(0),
    });
    expect(now.files[0]).toMatchObject({ status: "read" });
    await applyGroups(conn.db, p.id, [], { groups: [groupA] });
    expect(await members(groupA)).toEqual(["/a1 sitemap", "/a2 sitemap"]);
    // The next daily read does.
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual(["/a1 sitemap"]);
  });

  it("a bare file name with several files: a file no longer reached leaves only when nothing else could list it, and pages never flap back", async () => {
    let files = ["a/blog.xml", "b/blog.xml"];
    let x: Reply = { status: 500 };
    const routes = await site((path) => {
      if (path === "/robots.txt")
        return {
          body: "Sitemap: https://example.com/index.xml\nSitemap: https://example.com/x.xml",
        };
      if (path === "/index.xml") return { body: index(...files) };
      if (path === "/a/blog.xml") return { body: urlset("/p1") };
      if (path === "/b/blog.xml") return { body: urlset("/p2") };
      if (path === "/x.xml") return x;
    });
    const p = await project(["blog.xml"]);
    const group = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);

    // index.xml drops b/blog.xml, but x.xml (which might list it now) fails:
    // the group keeps /p2, and keeps it when groups are applied again.
    files = ["a/blog.xml"];
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
    await applyGroups(conn.db, p.id, []);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);

    // x.xml reads again: nothing lists b/blog.xml, so /p2 leaves, and stays out.
    x = { body: urlset("/x1") };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap"]);
    await applyGroups(conn.db, p.id, []);
    await applyGroups(conn.db, p.id, [], { groups: [group] });
    expect(await members(group)).toEqual(["/p1 sitemap"]);

    // Listed again: back in the group.
    files = ["a/blog.xml", "b/blog.xml"];
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
  });

  it("an index that fails holds back a bare name's files below it", async () => {
    let top: Reply = { body: index("a/blog.xml", "b/blog.xml") };
    const routes = await site((path) => {
      if (path === "/robots.txt")
        return {
          body: "Sitemap: https://example.com/index.xml\nSitemap: https://example.com/c/blog.xml",
        };
      if (path === "/index.xml") return top;
      if (path === "/a/blog.xml") return { body: urlset("/p1") };
      if (path === "/b/blog.xml") return { body: urlset("/p2") };
      if (path === "/c/blog.xml") return { body: urlset("/p3") };
    });
    const p = await project(["blog.xml"]);
    const group = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap", "/p3 sitemap"]);
    top = { status: 500 };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap", "/p3 sitemap"]);
    await applyGroups(conn.db, p.id, []);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap", "/p3 sitemap"]);
  });

  it("a bare file name is read where reads on demand find it", async () => {
    let a = ["/s1", "/s2"];
    const routes = await site((path) => {
      if (path === "/robots.txt") return { body: "" };
      if (path === "/sitemap.xml") return { body: urlset("/home") };
      if (path === "/sub/blog.xml") return { body: urlset(...a) };
    });
    // Nothing leads to sub/blog.xml: the rule names it, and the daily read reads it.
    const p = await project(["sub/blog.xml"]);
    const group = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/s1 sitemap", "/s2 sitemap"]);
    // Then the rule is the bare name: a read on demand and the daily read
    // both read that file (not /blog.xml at the site's root).
    await conn.db.execute(
      sql`update page_group_rules set value = 'blog.xml' where group_id = ${group}`,
    );
    expect((await readNow(p.id, ["blog.xml"], routes, time)).files[0]).toMatchObject({
      status: "read",
      url: "https://example.com/sub/blog.xml",
    });
    a = ["/s1"];
    for (let day = 0; day < 2; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      await applyGroups(conn.db, p.id, []);
      expect(await members(group)).toEqual(["/s1 sitemap"]);
    }
    expect(await goneReads(p.id, "blog.xml")).toBeUndefined();
  });

  /**
   * A site whose index first lists old/blog.xml (/p1, /p2), and a project
   * with one group on the bare name `blog.xml`. Then the index drops it.
   */
  const movedSite = async () => {
    const state = {
      listed: true,
      old: { body: urlset("/p1", "/p2") } as Reply,
      root: undefined as Reply | undefined,
    };
    const routes = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/index.xml" };
      if (path === "/index.xml") return { body: state.listed ? index("old/blog.xml") : index() };
      if (path === "/old/blog.xml") return state.old;
      if (path === "/blog.xml") return state.root;
      if (path === "/") return { body: "<!doctype html><html><body>Home</body></html>" };
    });
    const p = await project(["blog.xml"]);
    const group = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
    state.listed = false;
    return { state, routes, p, group, time };
  };

  it("a bare name's file that moves to the root and answers 404 where it was: the group follows the root file", async () => {
    const { state, routes, p, group, time } = await movedSite();
    state.old = { status: 404 };
    state.root = { body: urlset("/p1", "/p2", "/p3") };
    for (let day = 0; day <= GONE_READS; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap", "/p3 sitemap"]);
    }
    // Then it follows the root file.
    state.root = { body: urlset("/p1", "/p3") };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p3 sitemap"]);
  });

  it("a bare name's file that only moved keeps its group", async () => {
    const { state, routes, p, group, time } = await movedSite();
    state.old = { status: 404 };
    state.root = { body: urlset("/p1", "/p2") };
    for (let day = 0; day <= GONE_READS; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      await applyGroups(conn.db, p.id, []);
      expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
      expect(await listed(p.id)).toEqual(["/p1", "/p2"]);
    }
  });

  it("a bare name's old file that still answers doesn't keep the root file from being read", async () => {
    const { state, routes, p, group, time } = await movedSite();
    state.root = { body: urlset("/p1", "/p2", "/p3") };
    for (let day = 0; day < 2; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap", "/p3 sitemap"]);
    }
    state.root = { body: urlset("/p1", "/p2") };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
  });

  it("a bare name's file that is gone, with none at the root, empties its group in time", async () => {
    const { state, routes, p, group, time } = await movedSite();
    state.old = { status: 404 };
    for (let day = 1; day <= GONE_READS; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      expect(await goneReads(p.id, "old/blog.xml")).toBe(day);
      // The root is only a guess: its 404 isn't a file that failed.
      expect(await goneReads(p.id, "blog.xml")).toBeUndefined();
      expect(await members(group)).toEqual(day < GONE_READS ? ["/p1 sitemap", "/p2 sitemap"] : []);
    }
  });

  it("a gone count a read on demand set back to 0 isn't put back by a read that goes on", async () => {
    let x: Reply = { body: urlset("/x1", "/x2") };
    const routes = await site((path) => {
      if (path === "/robots.txt")
        return {
          body: "Sitemap: https://example.com/x.xml\nSitemap: https://example.com/a.xml\nSitemap: https://example.com/b.xml",
        };
      if (path === "/x.xml") return x;
      if (path === "/a.xml") return { body: urlset("/a1") };
      if (path === "/b.xml") return { body: urlset("/b1") };
    });
    const p = await project(["x.xml"]);
    const group = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    x = { status: 404 };
    for (let day = 1; day < GONE_READS; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      expect(await goneReads(p.id, "x.xml")).toBe(day);
    }
    // The last count is taken in a read that pauses at the daily limit.
    time.nextDay();
    const limited = () => read(p.id, routes, time, { sitemapLimits: { files: 2 } });
    expect((await limited()).status).toBe("more");
    // Before it goes on, x.xml answers a read on demand: its count is 0.
    x = { body: urlset("/x1") };
    expect((await readNow(p.id, ["x.xml"], routes, time)).files[0]).toMatchObject({
      status: "read",
    });
    expect(await goneReads(p.id, "x.xml")).toBe(0);
    time.nextDay();
    expect((await limited()).status).toBe("done");
    // The read's end doesn't count it gone again, and the group keeps /x2.
    expect(await goneReads(p.id, "x.xml")).toBe(0);
    expect(await members(group)).toEqual(["/x1 sitemap", "/x2 sitemap"]);
  });

  const fileRows = async (projectId: string) =>
    (
      await conn.db.execute<{ url: string }>(
        sql`select url from site_sitemap_files where project_id = ${projectId} order by url`,
      )
    ).map((r) => r.url);
  const notFound = "<!doctype html><html><body>Page not found</body></html>";

  for (const [how, root] of [
    ["answers a page of HTML (200)", { body: notFound }],
    ["redirects to the home page", { status: 301, location: "https://example.com/" }],
    ["answers an empty file (200)", { body: "" }],
  ] as [string, Reply][])
    it(`a bare name's root guess that ${how} is no file: the group follows the old file`, async () => {
      const { state, routes, p, group, time } = await movedSite();
      state.root = root;
      for (let day = 0; day < GONE_READS + 1; day++) {
        time.nextDay();
        await run(p.id, routes, time);
        expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
        expect(await listed(p.id)).toEqual(["/p1", "/p2"]);
      }
      // No record at the root, so reads on demand and previews find the old file.
      expect(await fileRows(p.id)).toEqual([
        "https://example.com/index.xml",
        "https://example.com/old/blog.xml",
      ]);
      expect((await readNow(p.id, ["blog.xml"], routes, time)).files[0]).toMatchObject({
        status: "read",
        url: "https://example.com/old/blog.xml",
      });
      // The old file drops /p2: so does the group.
      state.old = { body: urlset("/p1") };
      time.nextDay();
      await run(p.id, routes, time);
      expect(await members(group)).toEqual(["/p1 sitemap"]);
    });

  it("a bare name's old file that answers 404 once, with a soft-404 root, keeps its group", async () => {
    const { state, routes, p, group, time } = await movedSite();
    state.root = { body: notFound };
    state.old = { status: 404 };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
    state.old = { body: urlset("/p1", "/p2") };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
    expect(await goneReads(p.id, "old/blog.xml")).toBe(0);
  });

  it("a bare name's file with no pages never shadows one that lists pages", async () => {
    const { state, routes, p, group, time } = await movedSite();
    // A root file recorded earlier with 0 pages (it ranks first by address).
    await conn.db.execute(sql`
      insert into site_sitemap_files (project_id, url, status, pages, last_attempt_at, last_ok_at)
      values (${p.id}, 'https://example.com/blog.xml', 'ok', 0, now(), now())`);
    state.root = { body: notFound };
    expect((await readNow(p.id, ["blog.xml"], routes, time)).files[0]).toMatchObject({
      status: "read",
      url: "https://example.com/old/blog.xml",
    });
    for (let day = 0; day < 2; day++) {
      time.nextDay();
      await run(p.id, routes, time);
      expect(await members(group)).toEqual(["/p1 sitemap", "/p2 sitemap"]);
    }
    state.old = { body: urlset("/p1") };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/p1 sitemap"]);
  });

  it("a bare name's root guess that answers 5xx holds back only its own group", async () => {
    const st = {
      listed: true,
      a: urlset("/a1", "/a2"),
      b: urlset("/b1", "/b2"),
      rootA: { status: 503, body: "busy" } as Reply,
    };
    const routes = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/index.xml" };
      if (path === "/index.xml")
        return { body: st.listed ? index("old/a.xml", "old/b.xml") : index() };
      if (path === "/old/a.xml") return { body: st.a };
      if (path === "/old/b.xml") return { body: st.b };
      if (path === "/a.xml") return st.rootA;
    });
    const p = await project(["a.xml", "b.xml"]);
    const [groupA, groupB] = p.groups as [string, string];
    const time = clock();
    await run(p.id, routes, time);
    st.listed = false;
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual(["/a1 sitemap", "/a2 sitemap"]);
    expect(await members(groupB)).toEqual(["/b1 sitemap", "/b2 sitemap"]);
    // Both old files drop a page: B (its root guess 404s) prunes, and the
    // pages no file lists leave the list; A (its root guess 503s) keeps /a2.
    st.a = urlset("/a1");
    st.b = urlset("/b1");
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual(["/a1 sitemap", "/a2 sitemap"]);
    expect(await members(groupB)).toEqual(["/b1 sitemap"]);
    expect(await listed(p.id)).toEqual(["/a1", "/b1"]);
    // The root answers again (404): A prunes too.
    st.rootA = { status: 404 };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupA)).toEqual(["/a1 sitemap"]);
  });

  it("a file is counted gone at most once a day, and a read on demand that works starts the count again", async () => {
    let c2: Reply = { body: urlset("/c2") };
    let top: Reply = { body: index("c1.xml", "c2.xml") };
    const routes = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/index.xml" };
      if (path === "/index.xml") return top;
      if (path === "/c1.xml") return { body: urlset("/c1") };
      if (path === "/c2.xml") return c2;
    });
    const p = await project(["index.xml"]);
    const time = clock();
    await run(p.id, routes, time);
    c2 = { status: 404 };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await goneReads(p.id, "c2.xml")).toBe(1);
    // A re-count asks for another read the same day: it doesn't count again.
    for (let i = 0; i < 3; i++) {
      time.later(3_600_000);
      await conn.db.execute(
        sql`update site_reader_state set sitemaps_read_at = null where project_id = ${p.id}`,
      );
      await run(p.id, routes, time);
      expect(await goneReads(p.id, "c2.xml")).toBe(1);
    }
    time.nextDay();
    await run(p.id, routes, time);
    expect(await goneReads(p.id, "c2.xml")).toBe(2);

    // It works when read on demand: the count starts again.
    c2 = { body: urlset("/c2") };
    expect((await readNow(p.id, ["c2.xml"], routes, time)).files[0]).toMatchObject({
      status: "read",
    });
    expect(await goneReads(p.id, "c2.xml")).toBe(0);
    c2 = { status: 404 };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await goneReads(p.id, "c2.xml")).toBe(1);

    // Its index fails: c2.xml isn't reached, so its count stays as it is.
    top = { status: 500 };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await goneReads(p.id, "c2.xml")).toBe(1);
    top = { body: index("c1.xml", "c2.xml") };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await goneReads(p.id, "c2.xml")).toBe(2);
  });

  it("a read paused over several days prunes only on the day it finishes", async () => {
    let a = ["/a1", "/a2"];
    const routes = await site((path) => {
      if (path === "/robots.txt")
        return {
          body: "Sitemap: https://example.com/a.xml\nSitemap: https://example.com/b.xml\nSitemap: https://example.com/c.xml",
        };
      if (path === "/a.xml") return { body: urlset(...a) };
      if (path === "/b.xml") return { body: urlset("/b1") };
      if (path === "/c.xml") return { body: urlset("/c1") };
    });
    const p = await project(["a.xml"]);
    const group = p.groups[0] as string;
    const time = clock();
    const day = async (status: string) => {
      const result = await read(p.id, routes, time, { sitemapLimits: { files: 2 } });
      expect(result.status).toBe(status);
    };
    await day("more");
    time.nextDay();
    await day("done");
    expect(await members(group)).toEqual(["/a1 sitemap", "/a2 sitemap"]);

    a = ["/a1"];
    time.nextDay();
    await day("more");
    // Read today, but the read isn't done: nothing leaves.
    expect(await members(group)).toEqual(["/a1 sitemap", "/a2 sitemap"]);
    time.later(3_600_000);
    await day("more");
    expect(await members(group)).toEqual(["/a1 sitemap", "/a2 sitemap"]);
    time.nextDay();
    await day("done");
    expect(await members(group)).toEqual(["/a1 sitemap"]);
  });

  it("two groups share a file: the one that also has a broken file keeps its pages", async () => {
    let a = ["/a1", "/a2"];
    let b: Reply = { body: urlset("/b1") };
    const routes = await site((path) => {
      if (path === "/robots.txt")
        return { body: "Sitemap: https://example.com/a.xml\nSitemap: https://example.com/b.xml" };
      if (path === "/a.xml") return { body: urlset(...a) };
      if (path === "/b.xml") return b;
    });
    const p = await project(["a.xml", ["a.xml", "b.xml"]]);
    const [one, both] = p.groups as [string, string];
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(both)).toEqual(["/a1 sitemap", "/a2 sitemap", "/b1 sitemap"]);
    a = ["/a1"];
    b = { status: 500 };
    time.nextDay();
    await run(p.id, routes, time);
    await applyGroups(conn.db, p.id, []);
    expect(await members(one)).toEqual(["/a1 sitemap"]);
    expect(await members(both)).toEqual(["/a1 sitemap", "/a2 sitemap", "/b1 sitemap"]);
    b = { body: urlset("/b1") };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(one)).toEqual(["/a1 sitemap"]);
    expect(await members(both)).toEqual(["/a1 sitemap", "/b1 sitemap"]);
  });

  it("page rules that change during the read turn pruning off for it", async () => {
    let a = ["/a1", "/a2"];
    let change = false;
    let projectId = "";
    const routes = await site(async (path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/a.xml" };
      if (path === "/a.xml") {
        if (change) {
          change = false;
          await conn.db.execute(sql`
            update connectors set lowercase_paths = not lowercase_paths
            where id in (select connector_id from project_connectors where project_id = ${projectId})`);
        }
        return { body: urlset(...a) };
      }
    });
    const p = await project(["a.xml"]);
    projectId = p.id;
    const group = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    a = ["/a1"];
    change = true;
    time.nextDay();
    const stopped = await read(p.id, routes, time);
    expect(stopped.status).toBe("stopped");
    expect(await members(group)).toEqual(["/a1 sitemap", "/a2 sitemap"]);
    // The next read, with the new rules, does.
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/a1 sitemap"]);
  });

  it("a hostname whose robots.txt can't be read holds back the group of its sitemap", async () => {
    let a = ["/a1", "/a2"];
    let docs = ["/d1", "/d2"];
    let robots: Reply = { body: "Sitemap: https://docs.example.com/docs.xml" };
    const docsUrlset = (...paths: string[]) =>
      `<urlset>${paths.map((x) => `<url><loc>https://docs.example.com${x}</loc></url>`).join("")}</urlset>`;
    const routes = {
      ...(await site((path) => {
        if (path === "/robots.txt") return { body: "Sitemap: https://example.com/a.xml" };
        if (path === "/a.xml") return { body: urlset(...a) };
      })),
      ...(await site((path) => {
        if (path === "/robots.txt") return robots;
        if (path === "/docs.xml") return { body: docsUrlset(...docs) };
      }, "https://docs.example.com")),
    };
    const p = await project(["a.xml", "docs.xml"], ["example.com", "docs.example.com"]);
    const [groupA, groupD] = p.groups as [string, string];
    const time = clock();
    await run(p.id, routes, time);
    expect(await members(groupD)).toEqual([
      "docs.example.com/d1 sitemap",
      "docs.example.com/d2 sitemap",
    ]);
    a = ["/a1"];
    docs = ["/d1"];
    robots = { status: 503 };
    time.nextDay();
    await run(p.id, routes, time);
    await applyGroups(conn.db, p.id, []);
    // a.xml was read cleanly: its group is checked on its own.
    expect(await members(groupA)).toEqual(["/a1 sitemap"]);
    expect(await members(groupD)).toEqual([
      "docs.example.com/d1 sitemap",
      "docs.example.com/d2 sitemap",
    ]);
    robots = { body: "Sitemap: https://docs.example.com/docs.xml" };
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(groupD)).toEqual(["docs.example.com/d1 sitemap"]);
  });

  it("a prune that fails is logged and undone, and new pages still join", async () => {
    let a = ["/a1", "/a2"];
    const routes = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://example.com/a.xml" };
      if (path === "/a.xml") return { body: urlset(...a) };
    });
    const p = await project(["a.xml"]);
    const group = p.groups[0] as string;
    const time = clock();
    await run(p.id, routes, time);
    await conn.db.execute(sql`
      create or replace function test_no_group_delete() returns trigger language plpgsql as $$
      begin raise exception 'no deletes in this test'; end $$`);
    await conn.db.execute(
      sql.raw(`
      create trigger test_no_group_delete before delete on page_group_pages
      for each row when (old.group_id = '${group}') execute function test_no_group_delete()`),
    );
    try {
      a = ["/a1", "/a3"];
      time.nextDay();
      const logs: string[] = [];
      const result = await read(p.id, routes, time, { log: (m) => logs.push(m) });
      expect(result.status).toBe("done");
      expect(logs.filter((m) => /could not/.test(m))).toEqual([
        "Site reader: could not take pages that left their sitemap out of groups (no deletes in this test)",
      ]);
      expect(result.groupPagesAdded).toBe(1);
      expect(await members(group)).toEqual(["/a1 sitemap", "/a2 sitemap", "/a3 sitemap"]);
    } finally {
      await conn.db.execute(sql`drop trigger test_no_group_delete on page_group_pages`);
    }
    time.nextDay();
    await run(p.id, routes, time);
    expect(await members(group)).toEqual(["/a1 sitemap", "/a3 sitemap"]);
  });
});
