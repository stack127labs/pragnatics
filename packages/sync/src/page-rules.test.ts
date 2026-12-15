// Page rules for sites of every shape: rows are stored with the rules in force, and a change
// re-counts every stored page key from what the service gave.

import { generateKeyPairSync, randomUUID } from "node:crypto";
import { adPageKey, encryptSecret, ingestBatch, pageKeyOf, type RawBatch } from "@pragnatics/core";
import {
  addTestConnector,
  and,
  createDb,
  eq,
  inGroupSql,
  MAINTENANCE_LOCK,
  pageRulesKey,
  pageRulesOf,
  projectPageRules,
  resetDatabase,
  schema,
  sql,
} from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  changeProjectPageRules,
  checkPageRules,
  forgetOldSitemapReads,
  hostnameOf,
  projectPageSettings,
  recountPageKeys,
  runPageKeyRecounts,
  siteHost,
} from "./page-rules.ts";
import { addConnector, PageRulesDiffer, type SetupClients, suggestPageRules } from "./setup.ts";

const url = process.env.TEST_DATABASE_URL;
const SECRET_KEY = Buffer.alloc(32, 7).toString("base64");
/** A throwaway service account key made for the test; never a real one. */
const KEY_FILE = JSON.stringify({
  type: "service_account",
  client_email: "reader@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
});

describe("page rules as sent", () => {
  it("reads hostnames as typed, and refuses what isn't one", () => {
    expect(hostnameOf("https://WWW.Example.com/blog")).toBe("www.example.com");
    expect(hostnameOf("docs.example.com")).toBe("docs.example.com");
    expect(() => hostnameOf("not a host")).toThrow(/is not a hostname/);
    expect(siteHost("sc-domain:example.com")).toBe("example.com");
    expect(siteHost("https://www.example.com/")).toBe("www.example.com");
  });

  it("checks every rule, and keeps each hostname once (www. is the same site)", () => {
    expect(
      checkPageRules({
        hostnames: ["example.com", "https://www.example.com/", "docs.example.com"],
        queryAllowlist: ["id", "id", "page"],
        mergeSlashes: false,
      }),
    ).toEqual({
      hostnames: ["example.com", "docs.example.com"],
      queryAllowlist: ["id", "page"],
      mergeSlashes: false,
    });
    expect(() => checkPageRules({ lowercase: true })).toThrow(/Unknown page rule "lowercase"/);
    expect(() => checkPageRules({ lowercasePaths: "yes" })).toThrow(/true or false/);
    expect(() => checkPageRules({ hostnames: "example.com" })).toThrow(/as a list/);
    expect(() => checkPageRules({ queryAllowlist: ["a&b"] })).toThrow(/Query parameters/);
    // A % is kept as typed (`q%41` is the name `q%41`, which `q%4%31` also spells).
    expect(checkPageRules({ queryAllowlist: ["q%41"] })).toEqual({ queryAllowlist: ["q%41"] });
    // Never a name that broken UTF-8 also reads as.
    expect(() => checkPageRules({ queryAllowlist: ["a\uFFFD"] })).toThrow(/whole characters/);
    expect(() => checkPageRules({ queryAllowlist: ["a\uD800"] })).toThrow(/whole characters/);
    // Ad click IDs are reserved: Pragnatics masks their values, never stores them.
    for (const key of [
      "gclid",
      "GCLID",
      "dclid",
      "gbraid",
      "wbraid",
      "msclkid",
      "ttclid",
      "li_fat_id",
      "twclid",
      "fbclid",
    ]) {
      expect(() => checkPageRules({ queryAllowlist: [key] }), key).toThrow(/ad click ID/);
    }
  });
});

describe.skipIf(!url)("page rules on stored data", () => {
  let conn: ReturnType<typeof createDb>;
  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  type Rules = Partial<ReturnType<typeof pageRulesOf>>;
  /** A project with a Umami connector made with these rules. */
  const site = async (name: string, rules: Rules = {}, type = "umami") => {
    const [project] = await conn.db.insert(schema.projects).values({ name }).returning();
    if (!project) throw new Error("No project");
    const connector = await addTestConnector(conn.db, project.id, { name, type, ...rules });
    return { projectId: project.id, connectorId: connector.id };
  };
  const rulesOf = async (connectorId: string) => {
    const [c] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    if (!c) throw new Error("No connector");
    return pageRulesOf(c);
  };
  let n = 0;
  /** Each page is its own visit; events are on the visit of the page given. */
  const ingest = async (
    connectorId: string,
    pages: { host?: string; path: string; query?: string }[],
    events: { page: number; name: string; query?: string }[] = [],
  ) => {
    const at = new Date("2026-11-10T10:00:00Z");
    const ids = pages.map(() => `v${n++}`);
    const batch: RawBatch = {
      visitors: ids.map((id) => ({ sourceVisitorId: id, firstSeenAt: at, lastSeenAt: at })),
      visits: ids.map((id) => ({
        sourceVisitId: id,
        sourceVisitorId: id,
        startedAt: at,
        endedAt: at,
      })),
      pageviews: pages.map((p, i) => ({
        sourcePageviewId: `${ids[i]}-p`,
        sourceVisitId: ids[i] as string,
        sourceVisitorId: ids[i] as string,
        viewedAt: at,
        hostname: p.host ?? "example.com",
        urlPath: p.path,
        urlQuery: p.query ?? null,
      })),
      events: events.map((e, i) => ({
        sourceEventId: `${ids[e.page]}-e${i}`,
        sourceVisitId: ids[e.page] as string,
        sourceVisitorId: ids[e.page] as string,
        occurredAt: at,
        name: e.name,
        hostname: pages[e.page]?.host ?? "example.com",
        urlPath: pages[e.page]?.path,
        urlQuery: e.query ?? null,
        hasProperties: false,
      })),
    };
    await conn.db.transaction((tx) =>
      rulesOf(connectorId).then((pageKeys) => ingestBatch(tx, { connectorId, pageKeys }, batch)),
    );
  };
  const keys = async (table: "pageviews" | "events" | "visits", connectorId: string) =>
    (
      await conn.db.execute<{ k: string }>(
        sql`select ${sql.raw(table === "visits" ? "entry_page_key" : "page_key")} as k
          from ${sql.raw(table)} where connector_id = ${connectorId}`,
      )
    )
      .map((r) => r.k)
      .sort();
  /** Changes the project's rules and runs the re-count of each connector it asked for. */
  const change = async (projectId: string, changes: Record<string, unknown>) => {
    const result = await changeProjectPageRules(conn.db, projectId, changes);
    for (const c of result.recount)
      expect((await recountPageKeys(conn.db, c.id)).status).toBe("done");
    return result;
  };

  it("keeps /Guide and /guide apart once a case-sensitive site says so", async () => {
    const { projectId, connectorId } = await site("Docs", { hostnames: ["example.com"] });
    await ingest(connectorId, [{ path: "/Guide" }, { path: "/guide" }, { path: "/API/" }]);
    expect(await keys("pageviews", connectorId)).toEqual(["/api", "/guide", "/guide"]);
    await conn.db.execute(sql`delete from analytics_dirty where connector_id = ${connectorId}`);
    const result = await change(projectId, { lowercasePaths: false });
    expect(result.changed).toEqual({ lowercasePaths: { from: true, to: false } });
    expect(await keys("pageviews", connectorId)).toEqual(["/API", "/Guide", "/guide"]);
    // Visits' entry pages follow their pageviews.
    expect(await keys("visits", connectorId)).toEqual(["/API", "/Guide", "/guide"]);
    // The counting copy rewrites what changed; the re-count is done.
    const dirty = await conn.db.execute<{ kind: string }>(
      sql`select distinct kind from analytics_dirty where connector_id = ${connectorId} order by 1`,
    );
    expect(dirty.map((d) => d.kind)).toEqual(["pageviews", "visits"]);
    expect((await projectPageSettings(conn.db, projectId)).connectors[0]?.recount).toBeNull();
    // New rows get the new rule at once.
    await ingest(connectorId, [{ path: "/Guide" }]);
    expect(await keys("pageviews", connectorId)).toEqual(["/API", "/Guide", "/Guide", "/guide"]);
  });

  it("keeps /report and /report/ apart for an app that shows different pages", async () => {
    const { projectId, connectorId } = await site("App");
    await ingest(connectorId, [
      { path: "/report" },
      { path: "/report/" },
      { path: "/index.html" },
      { path: "/" },
    ]);
    expect(await keys("pageviews", connectorId)).toEqual(["/", "/", "/report", "/report"]);
    await change(projectId, { mergeSlashes: false });
    expect(await keys("pageviews", connectorId)).toEqual([
      "/",
      "/index.html",
      "/report",
      "/report/",
    ]);
  });

  it("keeps two hostnames apart, with the second in the page's name", async () => {
    const { projectId, connectorId } = await site("Two hosts", {
      hostnames: ["shop.example.com", "docs.example.com"],
      mergeHostnames: false,
    });
    await ingest(connectorId, [
      { host: "shop.example.com", path: "/help" },
      { host: "docs.example.com", path: "/help" },
      { host: "www.shop.example.com", path: "/help/" },
      { host: "copy.example.net", path: "/help" },
    ]);
    expect(await keys("pageviews", connectorId)).toEqual([
      "/help",
      "/help",
      "copy.example.net/help",
      "docs.example.com/help",
    ]);
    // A site that wants them as one.
    await change(projectId, { mergeHostnames: true });
    expect(await keys("pageviews", connectorId)).toEqual([
      "/help",
      "/help",
      "/help",
      "copy.example.net/help",
    ]);
  });

  it("treats www and the bare hostname as one site", async () => {
    const { connectorId } = await site("WWW", { hostnames: ["www.example.com"] });
    await ingest(connectorId, [
      { host: "example.com", path: "/a" },
      { host: "www.example.com", path: "/a" },
    ]);
    expect(await keys("pageviews", connectorId)).toEqual(["/a", "/a"]);
  });

  it("files a shop's ?id= events under the same page as its views", async () => {
    const { projectId, connectorId } = await site("Shop", {
      hostnames: ["example.com"],
      queryAllowlist: ["id"],
    });
    await ingest(
      connectorId,
      [
        { path: "/product", query: "id=123&utm_source=mail" },
        { path: "/product", query: "id=7" },
      ],
      [
        { page: 0, name: "add_to_cart", query: "id=123&utm_source=mail" },
        { page: 1, name: "add_to_cart", query: "id=7" },
      ],
    );
    expect(await keys("pageviews", connectorId)).toEqual(["/product?id=123", "/product?id=7"]);
    expect(await keys("events", connectorId)).toEqual(["/product?id=123", "/product?id=7"]);
    const [stored] = await conn.db
      .select({ q: schema.events.urlQuery })
      .from(schema.events)
      .where(eq(schema.events.connectorId, connectorId))
      .limit(1);
    expect(stored?.q).toMatch(/^id=/);
    // A view without a kept parameter is the plain page, and a re-count with
    // the same rules changes nothing.
    await ingest(connectorId, [{ path: "/product", query: "utm_source=mail&fbclid=x" }]);
    await conn.db
      .update(schema.connectors)
      .set({ pageKeysRecount: { requestedAt: new Date().toISOString() } })
      .where(eq(schema.connectors.id, connectorId));
    expect(await recountPageKeys(conn.db, connectorId)).toEqual({ status: "done", rows: 0 });
    expect(await keys("pageviews", connectorId)).toEqual([
      "/product",
      "/product?id=123",
      "/product?id=7",
    ]);
    // Without the allowlist, all are one page, events too.
    await change(projectId, { queryAllowlist: [] });
    expect(await keys("pageviews", connectorId)).toEqual(["/product", "/product", "/product"]);
    expect(await keys("events", connectorId)).toEqual(["/product", "/product"]);
  });

  it("writes accented and Unicode paths one way, and re-counts keys stored the old way", async () => {
    const { projectId, connectorId } = await site("Café", { hostnames: ["example.com"] });
    await ingest(connectorId, [
      { path: "/caf%C3%A9" },
      { path: "/café" },
      { path: "/%E0%A4%B9%E0%A4%BF%E0%A4%82%E0%A4%A6%E0%A5%80/" },
      { path: "/हिंदी" },
    ]);
    expect(await keys("pageviews", connectorId)).toEqual(["/café", "/café", "/हिंदी", "/हिंदी"]);
    // Keys stored before (encoded, lowercased hex), as the migration finds them.
    await conn.db.execute(sql`update pageviews set page_key = lower(url_path)
      where connector_id = ${connectorId} and url_path like '%\\%%'`);
    await conn.db
      .update(schema.connectors)
      .set({ pageKeysRecount: { requestedAt: new Date().toISOString() } })
      .where(eq(schema.connectors.id, connectorId));
    expect((await keys("pageviews", connectorId))[0]).toBe(
      "/%e0%a4%b9%e0%a4%bf%e0%a4%82%e0%a4%a6%e0%a5%80/",
    );
    expect((await recountPageKeys(conn.db, connectorId)).status).toBe("done");
    expect(await keys("pageviews", connectorId)).toEqual(["/café", "/café", "/हिंदी", "/हिंदी"]);
    expect((await projectPageSettings(conn.db, projectId)).connectors[0]?.recount).toBeNull();
  });

  it("re-counts GA4's stored pages and Search Console's URLs, and says what GA4 needs again", async () => {
    const { projectId, connectorId: ga4 } = await site(
      "GA4 only",
      { hostnames: ["example.com"], queryAllowlist: ["id"] },
      "ga4",
    );
    const gsc = await addTestConnector(conn.db, projectId, {
      name: "GSC",
      type: "gsc",
      ...(await rulesOf(ga4)),
    });
    const row = (path: string, date = "2026-11-10") => ({
      connectorId: ga4,
      date,
      kind: "page" as const,
      path,
      pageKey: "?",
      pageviews: 1,
    });
    await conn.db.insert(schema.totalsBreakdowns).values([
      // Read with GA4's hostname and query string.
      row("https://example.com/Product?id=1"),
      row("https://example.com/Product?id=2"),
      row("https://docs.example.com/Product"),
      // Read before: a plain path.
      row("/Old-Page/", "2026-10-01"),
      row("(not set)"),
    ]);
    await conn.db.insert(schema.gscPages).values({
      connectorId: gsc.id,
      searchType: "web",
      date: "2026-11-10",
      page: "https://www.example.com/Caf%C3%A9/",
      pageKey: "?",
      clicks: 1,
      impressions: 2,
    });
    await conn.db
      .update(schema.connectors)
      .set({ pageKeysRecount: { requestedAt: new Date().toISOString() } })
      .where(eq(schema.connectors.id, ga4));
    await recountPageKeys(conn.db, ga4);
    const ga4Keys = async () =>
      (
        await conn.db
          .select({ k: schema.totalsBreakdowns.pageKey })
          .from(schema.totalsBreakdowns)
          .where(eq(schema.totalsBreakdowns.connectorId, ga4))
      )
        .map((r) => r.k)
        .sort();
    expect(await ga4Keys()).toEqual([
      "(not set)",
      "/old-page",
      "/product?id=1",
      "/product?id=2",
      "docs.example.com/product",
    ]);
    const settings = await projectPageSettings(conn.db, projectId);
    expect(settings.notes).toEqual([
      expect.stringMatching(
        /^GA4 only: 1 Oct 2026 was copied before Pragnatics kept GA4.s hostnames and query strings\. On those days, pages can.t be split/,
      ),
    ]);
    // The project's change reaches both connectors.
    const result = await change(projectId, { lowercasePaths: false, mergeHostnames: true });
    expect(result.recount.map((r) => r.name).sort()).toEqual(["GA4 only", "GSC"]);
    // docs.example.com isn't one of the site's hostnames: it stays apart.
    expect(await ga4Keys()).toEqual([
      "(not set)",
      "/Old-Page",
      "/Product?id=1",
      "/Product?id=2",
      "docs.example.com/Product",
    ]);
    const [page] = await conn.db
      .select({ k: schema.gscPages.pageKey })
      .from(schema.gscPages)
      .where(eq(schema.gscPages.connectorId, gsc.id));
    expect(page?.k).toBe("/Café");
  });

  it("stops at the deadline and goes on from the last step", async () => {
    const { connectorId } = await site("Big", { hostnames: ["example.com"] });
    await ingest(connectorId, [{ path: "/A" }]);
    await conn.db.execute(
      sql`update pageviews set page_key = 'old' where connector_id = ${connectorId}`,
    );
    await conn.db
      .update(schema.connectors)
      .set({ pageKeysRecount: { requestedAt: new Date().toISOString() } })
      .where(eq(schema.connectors.id, connectorId));
    // Out of time before the first step.
    const stopped = await recountPageKeys(conn.db, connectorId, {
      deadline: new Date(0),
      now: () => new Date(1),
    });
    expect(stopped.status).toBe("stopped");
    expect(await keys("pageviews", connectorId)).toEqual(["old"]);
    // One step, then out of time: the step is kept.
    let calls = 0;
    const one = await recountPageKeys(conn.db, connectorId, {
      deadline: new Date(10),
      now: () => new Date(calls++ === 0 ? 0 : 20),
    });
    expect(one).toEqual({ status: "stopped", rows: 1 });
    expect(await keys("pageviews", connectorId)).toEqual(["/a"]);
    const [c] = await conn.db
      .select({ r: schema.connectors.pageKeysRecount })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(c?.r?.done).toBe("00:2026-11-01");
    expect((await recountPageKeys(conn.db, connectorId)).status).toBe("done");
  });

  it("fills empty hostnames once from the service, for a site added before setup saved them", async () => {
    // Added in the app before: no hostnames, so every hostname was the site.
    const { projectId, connectorId } = await site("Blog", {});
    await conn.db.insert(schema.connectorCredentials).values({
      connectorId,
      projectId,
      secretEncrypted: encryptSecret(JSON.stringify({ apiKey: "k" }), SECRET_KEY),
    });
    await conn.db
      .update(schema.connectors)
      .set({
        config: { baseUrl: "https://umami.example.com", websiteId: randomUUID() },
        pageKeysRecount: { requestedAt: new Date().toISOString(), fillHostnames: true },
      })
      .where(eq(schema.connectors.id, connectorId));
    await ingest(connectorId, [
      { host: "blog.example.com", path: "/post" },
      { host: "www.blog.example.com", path: "/post" },
    ]);
    expect(await keys("pageviews", connectorId)).toEqual(["/post", "/post"]);
    // A GSC-only project: its site gives the hostname (no call needed).
    const other = await site("Notes", {}, "bing");
    await conn.db
      .update(schema.connectors)
      .set({
        config: { siteUrl: "https://notes.example.org/" },
        pageKeysRecount: { requestedAt: new Date().toISOString(), fillHostnames: true },
      })
      .where(eq(schema.connectors.id, other.connectorId));
    const asked: string[] = [];
    const clients = {
      umami: (baseUrl: string) => ({
        website: async (id: string) => {
          asked.push(`${baseUrl} ${id}`);
          return { name: "Blog", domain: "blog.example.com" };
        },
      }),
    } as unknown as SetupClients;
    const done = await runPageKeyRecounts(conn, {
      deadline: new Date(Date.now() + 60_000),
      secretKey: SECRET_KEY,
      clients,
    });
    expect(done.filter((d) => [connectorId, other.connectorId].includes(d.connectorId))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ connectorId, status: "done", rows: 0 }),
        expect.objectContaining({ connectorId: other.connectorId, status: "done" }),
      ]),
    );
    expect(asked).toHaveLength(1);
    expect((await rulesOf(connectorId)).hostnames).toEqual(["blog.example.com"]);
    expect((await rulesOf(other.connectorId)).hostnames).toEqual(["notes.example.org"]);
    // www. and the bare hostname are one site: one hostname, nothing moves.
    expect((await rulesOf(connectorId)).mergeHostnames).toBe(false);
    expect(await keys("pageviews", connectorId)).toEqual(["/post", "/post"]);
    // Once: nothing is waiting any more.
    expect(
      await runPageKeyRecounts(conn, { deadline: new Date(Date.now() + 60_000), clients }),
    ).toEqual([]);
  });

  it("fills a GA4-only site's hostnames from its web streams, and its case rule from its paths", async () => {
    const [project] = await conn.db
      .insert(schema.projects)
      .values({ name: "GA4 shop" })
      .returning();
    const projectId = project?.id as string;
    const ga4 = {
      email: "reader@example.iam.gserviceaccount.com",
      tokensUsed: 1,
      tokensLeftToday: null,
      report: async () => ({ rows: [], quota: null, timeZone: "UTC", currency: "USD" }),
      property: async () => ({
        displayName: "Shop",
        timeZone: "UTC",
        currency: "USD",
        serviceLevel: "GOOGLE_ANALYTICS_STANDARD",
      }),
      webStreamHosts: async () => ["www.example.com", "docs.example.com"],
      pagePaths: async () => ["/Product", "/docs", "/product"],
    };
    const clients = { ga4: () => ga4 } as unknown as SetupClients;
    const input = { type: "ga4" as const, key: KEY_FILE, propertyId: "123456" };
    expect(await suggestPageRules(conn.db, projectId, input, clients)).toEqual({
      fromProject: false,
      rules: {
        hostnames: ["www.example.com", "docs.example.com"],
        queryAllowlist: [],
        lowercasePaths: false,
        mergeSlashes: true,
        mergeHostnames: false,
      },
      sameCase: ["/Product", "/product"],
    });
    const added = await addConnector(
      conn.db,
      projectId,
      input,
      SECRET_KEY,
      { lowercasePaths: false, queryAllowlist: ["id"] },
      clients,
    );
    expect(await rulesOf(added.connector.id)).toEqual({
      hostnames: ["www.example.com", "docs.example.com"],
      queryAllowlist: ["id"],
      lowercasePaths: false,
      mergeSlashes: true,
      mergeHostnames: false,
    });
    // The service can't say: the defaults stay, and the add still works.
    const [other] = await conn.db.insert(schema.projects).values({ name: "Quiet" }).returning();
    const failing = {
      ...ga4,
      webStreamHosts: async () => {
        throw new Error("Admin API off");
      },
      pagePaths: async () => {
        throw new Error("quota");
      },
    };
    const quiet = { ga4: () => failing } as unknown as SetupClients;
    expect(
      (
        await suggestPageRules(
          conn.db,
          other?.id as string,
          { ...input, propertyId: "654321" },
          quiet,
        )
      ).rules,
    ).toMatchObject({ hostnames: [], lowercasePaths: true });
  });

  it("fills the project's empty hostnames from the first service that knows them", async () => {
    // An ad network came first: it knows no hostnames.
    const { projectId, connectorId: ads } = await site("Ads first", {}, "mediavine");
    const umami = {
      website: async () => ({ name: "Blog", domain: "blog.example.com" }),
      stats: async () => ({ pageviews: 1, visitors: 1, visits: 1, bounces: 0, totaltime: 1 }),
    };
    const added = await addConnector(
      conn.db,
      projectId,
      {
        type: "umami",
        url: "https://umami.example.com",
        websiteId: randomUUID(),
        auth: { apiKey: "k" },
      },
      SECRET_KEY,
      {},
      { umami: () => umami } as unknown as SetupClients,
    );
    expect((await rulesOf(added.connector.id)).hostnames).toEqual(["blog.example.com"]);
    expect((await rulesOf(ads)).hostnames).toEqual(["blog.example.com"]);
    const settings = await projectPageSettings(conn.db, projectId);
    // The ad network's stored pages are counted again with them.
    expect(settings.connectors.find((c) => c.id === ads)?.recount).not.toBeNull();
  });

  it("refuses a change for a project without website connectors", async () => {
    const [project] = await conn.db.insert(schema.projects).values({ name: "Empty" }).returning();
    await expect(
      changeProjectPageRules(conn.db, project?.id as string, { mergeSlashes: false }),
    ).rejects.toThrow(/no website connector yet/);
    await expect(changeProjectPageRules(conn.db, project?.id as string, {})).rejects.toThrow(
      /at least one page rule/,
    );
  });
  // -------------------------------------------------------------------------
  // What the project keeps by page key: group lists and rules, site pages
  // -------------------------------------------------------------------------

  /** A group with listed pages and rules, as stored before (rows written as they were). */
  const group = async (
    projectId: string,
    name: string,
    pages: { key: string; source?: "manual" | "sitemap"; at?: string }[],
    rules: { kind: string; value: string; page?: string }[] = [],
  ) => {
    const [g] = await conn.db.insert(schema.pageGroups).values({ projectId, name }).returning();
    const id = g?.id as string;
    if (pages.length)
      await conn.db.insert(schema.pageGroupPages).values(
        pages.map((p) => ({
          groupId: id,
          pageKey: p.key,
          source: p.source ?? "manual",
          ...(p.at ? { addedAt: new Date(p.at) } : {}),
        })),
      );
    if (rules.length)
      await conn.db.insert(schema.pageGroupRules).values(
        rules.map((r) => ({
          groupId: id,
          kind: r.kind as "starts_with",
          value: r.value,
          page: r.page ?? null,
        })),
      );
    return id;
  };
  /** Views of a connector's pages in a group, as counting matches them (inGroupSql). */
  const groupViews = async (connectorId: string, groupId: string) =>
    Number(
      (
        await conn.db.execute<{ n: number }>(sql`
          select count(*)::int as n from pageviews p
          where p.connector_id = ${connectorId}
            and ${inGroupSql(sql`p.page_key`, sql`${groupId}::uuid`)}`)
      )[0]?.n,
    );
  const listed = async (groupId: string) =>
    (
      await conn.db
        .select({ key: schema.pageGroupPages.pageKey, source: schema.pageGroupPages.source })
        .from(schema.pageGroupPages)
        .where(eq(schema.pageGroupPages.groupId, groupId))
    ).sort((a, b) => `${a.key}${a.source}`.localeCompare(`${b.key}${b.source}`));
  const ruleRows = async (groupId: string) =>
    (
      await conn.db
        .select({
          kind: schema.pageGroupRules.kind,
          value: schema.pageGroupRules.value,
          page: schema.pageGroupRules.page,
        })
        .from(schema.pageGroupRules)
        .where(eq(schema.pageGroupRules.groupId, groupId))
    ).sort((a, b) => `${a.kind}${a.value}`.localeCompare(`${b.kind}${b.value}`));
  const askRecount = (connectorId: string) =>
    conn.db
      .update(schema.connectors)
      .set({ pageKeysRecount: { requestedAt: new Date().toISOString() } })
      .where(eq(schema.connectors.id, connectorId));

  it("keeps groups, rules, excludes and site pages on their pages after the upgrade re-count", async () => {
    const { projectId, connectorId } = await site("Upgrade", { hostnames: ["example.com"] });
    await ingest(connectorId, [
      { path: "/caf%C3%A9" },
      { path: "/caf%C3%A9/menu" },
      { path: "/caf%C3%A9/old-menu" },
    ]);
    // As stored before 0034: encoded keys, lowercased hex.
    await conn.db.execute(sql`update pageviews set page_key = lower(url_path)
      where connector_id = ${connectorId}`);
    const listedGroup = await group(projectId, "Listed", [{ key: "/caf%c3%a9" }]);
    const ruleGroup = await group(
      projectId,
      "Rule",
      [],
      [{ kind: "starts_with", value: "/caf%c3%a9" }],
    );
    const excludeGroup = await group(
      projectId,
      "Exclude",
      [],
      [
        { kind: "starts_with", value: "/" },
        { kind: "exclude_exact", value: "/caf%c3%a9/old-menu", page: "/caf%c3%a9/old-menu" },
        { kind: "exclude_contains", value: "%c3%a9/menu" },
      ],
    );
    // Site pages: one key in both spellings (two sitemaps), and a redirect to it.
    await conn.db.insert(schema.sitePages).values([
      {
        projectId,
        pageKey: "/caf%c3%a9",
        url: "https://example.com/caf%C3%A9",
        sitemaps: ["https://example.com/a.xml"],
        inSitemap: true,
        readAt: new Date("2026-11-01T00:00:00Z"),
        status: 200,
        breadcrumbs: ["Home", "Café"],
      },
      {
        projectId,
        pageKey: "/café",
        url: "https://example.com/café",
        sitemaps: ["https://example.com/b.xml"],
        inSitemap: false,
      },
      {
        projectId,
        pageKey: "/cafe-old",
        url: "https://example.com/cafe-old",
        redirectTo: "/caf%c3%a9",
      },
    ]);
    // Before: the stored keys match the old spellings only.
    expect(await groupViews(connectorId, listedGroup)).toBe(1);
    await askRecount(connectorId);
    expect((await recountPageKeys(conn.db, connectorId)).status).toBe("done");
    expect(await keys("pageviews", connectorId)).toEqual(["/café", "/café/menu", "/café/old-menu"]);
    // Each group keeps its pages.
    expect(await listed(listedGroup)).toEqual([{ key: "/café", source: "manual" }]);
    expect(await groupViews(connectorId, listedGroup)).toBe(1);
    expect(await ruleRows(ruleGroup)).toEqual([
      { kind: "starts_with", value: "/café", page: null },
    ]);
    expect(await groupViews(connectorId, ruleGroup)).toBe(3);
    expect(await ruleRows(excludeGroup)).toEqual([
      { kind: "exclude_contains", value: "é/menu", page: null },
      { kind: "exclude_exact", value: "/café/old-menu", page: "/café/old-menu" },
      { kind: "starts_with", value: "/", page: null },
    ]);
    expect(await groupViews(connectorId, excludeGroup)).toBe(1);
    // Site pages: the two spellings are one page, with both sitemaps and the
    // newest read; the redirect points at the page's new key.
    const pages = await conn.db
      .select()
      .from(schema.sitePages)
      .where(eq(schema.sitePages.projectId, projectId));
    expect(pages.map((p) => p.pageKey).sort()).toEqual(["/cafe-old", "/café"]);
    const cafe = pages.find((p) => p.pageKey === "/café");
    expect(cafe).toMatchObject({
      inSitemap: true,
      status: 200,
      breadcrumbs: ["Home", "Café"],
    });
    expect([...(cafe?.sitemaps ?? [])].sort()).toEqual([
      "https://example.com/a.xml",
      "https://example.com/b.xml",
    ]);
    expect(pages.find((p) => p.pageKey === "/cafe-old")?.redirectTo).toBe("/café");
    // Running it again changes nothing.
    await askRecount(connectorId);
    expect(await recountPageKeys(conn.db, connectorId)).toEqual({ status: "done", rows: 0 });
  });

  it("makes /Guide and /guide one listed page once case is ignored, keeping how each got in", async () => {
    const { projectId, connectorId } = await site("Manual", {
      hostnames: ["example.com"],
      lowercasePaths: false,
    });
    await ingest(connectorId, [{ path: "/Guide" }, { path: "/guide" }]);
    const g = await group(projectId, "Guides", [
      { key: "/Guide", at: "2026-10-01T00:00:00Z" },
      { key: "/guide", at: "2026-11-01T00:00:00Z" },
      { key: "/Guide", source: "sitemap" },
    ]);
    await change(projectId, { lowercasePaths: true });
    expect(await listed(g)).toEqual([
      { key: "/guide", source: "manual" },
      { key: "/guide", source: "sitemap" },
    ]);
    const [manual] = await conn.db
      .select({ at: schema.pageGroupPages.addedAt })
      .from(schema.pageGroupPages)
      .where(and(eq(schema.pageGroupPages.groupId, g), eq(schema.pageGroupPages.source, "manual")));
    expect(manual?.at.toISOString()).toBe("2026-10-01T00:00:00.000Z");
    expect(await groupViews(connectorId, g)).toBe(2);
  });

  it("decodes query parameter names as the builder does (%69d is id)", async () => {
    const { connectorId } = await site("Encoded names", {
      hostnames: ["example.com"],
      queryAllowlist: ["id"],
    });
    await ingest(connectorId, [
      { path: "/product", query: "%69d=1" },
      { path: "/product", query: "utm_source=x" },
    ]);
    expect(await keys("pageviews", connectorId)).toEqual(["/product", "/product?id=1"]);
    await conn.db.execute(
      sql`update pageviews set page_key = 'old' where connector_id = ${connectorId}`,
    );
    await askRecount(connectorId);
    expect((await recountPageKeys(conn.db, connectorId)).status).toBe("done");
    expect(await keys("pageviews", connectorId)).toEqual(["/product", "/product?id=1"]);
  });

  it("reads a % in a kept name the same way in the page key and the re-count (q%4%31 is q%41)", async () => {
    const { connectorId } = await site("Percent names", {
      hostnames: ["example.com"],
      queryAllowlist: ["q%41"],
    });
    await ingest(connectorId, [
      { path: "/find", query: "q%4%31=1" },
      { path: "/find", query: "q%2541=2" },
      // `q%41` is the name qA: not kept.
      { path: "/find", query: "q%41=3" },
    ]);
    const stored = await keys("pageviews", connectorId);
    expect(stored).toEqual(["/find", "/find?q%2541=1", "/find?q%2541=2"]);
    await conn.db.execute(
      sql`update pageviews set page_key = 'old' where connector_id = ${connectorId}`,
    );
    await askRecount(connectorId);
    expect((await recountPageKeys(conn.db, connectorId)).status).toBe("done");
    expect(await keys("pageviews", connectorId)).toEqual(stored);
  });

  it("re-counts a big month in batches, stopping and going on within it", async () => {
    const { connectorId } = await site("Batches", { hostnames: ["example.com"] });
    await ingest(
      connectorId,
      ["/A", "/B", "/C", "/D", "/E"].map((path) => ({ path })),
    );
    await conn.db.execute(
      sql`update pageviews set page_key = 'old' where connector_id = ${connectorId}`,
    );
    await askRecount(connectorId);
    // Two batches of 2, then out of time inside the month.
    let calls = 0;
    const first = await recountPageKeys(conn.db, connectorId, {
      batchSize: 2,
      deadline: new Date(10),
      now: () => new Date(calls++ < 2 ? 0 : 20),
    });
    expect(first).toEqual({ status: "stopped", rows: 4 });
    expect(await keys("pageviews", connectorId)).toEqual(["/a", "/b", "/c", "/d", "old"]);
    const [state] = await conn.db
      .select({ r: schema.connectors.pageKeysRecount })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(state?.r?.cursor).toEqual({ step: "00:2026-11-01", after: ["/D", "", "example.com"] });
    expect(state?.r?.done).toBeUndefined();
    expect((await recountPageKeys(conn.db, connectorId, { batchSize: 2 })).status).toBe("done");
    expect(await keys("pageviews", connectorId)).toEqual(["/a", "/b", "/c", "/d", "/e"]);
    expect(await keys("visits", connectorId)).toEqual(["/a", "/b", "/c", "/d", "/e"]);
  });

  it("runs only through the locks: busy while a sync or maintenance holds them", async () => {
    const { connectorId } = await site("Locked", { hostnames: ["example.com"] });
    await ingest(connectorId, [{ path: "/A" }]);
    await conn.db.execute(
      sql`update pageviews set page_key = 'old' where connector_id = ${connectorId}`,
    );
    await askRecount(connectorId);
    const other = await conn.sql.reserve();
    try {
      await other`select pg_advisory_lock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0))`;
      const busy = await runPageKeyRecounts(conn, {
        deadline: new Date(Date.now() + 60_000),
        connectorIds: [connectorId],
      });
      expect(busy).toEqual([expect.objectContaining({ connectorId, status: "busy" })]);
      await other`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0))`;
      await other`select pg_advisory_lock(hashtextextended(${MAINTENANCE_LOCK}, 0))`;
      const maintenance = await runPageKeyRecounts(conn, {
        deadline: new Date(Date.now() + 60_000),
        connectorIds: [connectorId],
      });
      expect(maintenance).toEqual([expect.objectContaining({ connectorId, status: "busy" })]);
      expect(await keys("pageviews", connectorId)).toEqual(["old"]);
      await other`select pg_advisory_unlock(hashtextextended(${MAINTENANCE_LOCK}, 0))`;
    } finally {
      other.release();
    }
    const done = await runPageKeyRecounts(conn, {
      deadline: new Date(Date.now() + 60_000),
      connectorIds: [connectorId],
    });
    expect(done).toEqual([expect.objectContaining({ connectorId, status: "done", rows: 1 })]);
    expect(await keys("pageviews", connectorId)).toEqual(["/a"]);
  });

  it("keeps a shared connector's projects on one set of rules", async () => {
    const a = await site("Shared A", { hostnames: ["example.com"] });
    const [projectB] = await conn.db
      .insert(schema.projects)
      .values({ name: "Shared B" })
      .returning();
    const b = projectB?.id as string;
    // B has its own Search Console connector, and uses A's Umami too.
    const gsc = await addTestConnector(conn.db, b, {
      name: "Shared B GSC",
      type: "gsc",
      hostnames: ["example.com"],
    });
    await conn.db
      .insert(schema.projectConnectors)
      .values({ projectId: b, connectorId: a.connectorId });
    // Refused when the caller may not change every project that uses them.
    const seen: string[][] = [];
    await expect(
      changeProjectPageRules(
        conn.db,
        a.projectId,
        { mergeSlashes: false },
        {
          check: async (_tx, ids) => {
            seen.push([...ids].sort());
            throw new Error("not a manager of Shared B");
          },
        },
      ),
    ).rejects.toThrow(/not a manager/);
    expect(seen).toEqual([[a.connectorId, gsc.id].sort()]);
    expect((await rulesOf(gsc.id)).mergeSlashes).toBe(true);
    const result = await changeProjectPageRules(conn.db, a.projectId, { mergeSlashes: false });
    expect(result.recount.map((r) => r.id).sort()).toEqual([a.connectorId, gsc.id].sort());
    expect((await rulesOf(gsc.id)).mergeSlashes).toBe(false);
    expect((await rulesOf(a.connectorId)).mergeSlashes).toBe(false);
  });

  it("fills hostnames only on connectors the caller may change in every project", async () => {
    // An ad network came first, and another project uses it too.
    const { projectId, connectorId: ads } = await site("Ads shared", {}, "mediavine");
    const [sister] = await conn.db.insert(schema.projects).values({ name: "Sister" }).returning();
    await conn.db
      .insert(schema.projectConnectors)
      .values({ projectId: sister?.id as string, connectorId: ads });
    const umami = {
      website: async () => ({ name: "Blog", domain: "blog.example.com" }),
      stats: async () => ({ pageviews: 1, visitors: 1, visits: 1, bounces: 0, totaltime: 1 }),
    };
    const add = (options: Parameters<typeof addConnector>[4]) =>
      addConnector(
        conn.db,
        projectId,
        {
          type: "umami",
          url: "https://umami.example.com",
          websiteId: randomUUID(),
          auth: { apiKey: "k" },
        },
        SECRET_KEY,
        options,
        { umami: () => umami } as unknown as SetupClients,
      );
    // Not allowed (or not asked): nothing is filled, and the new one keeps the
    // project's rules, so all its connectors still match.
    const refused = await add({ mayChangeShared: async () => false });
    expect(refused.hostnamesFilled).toBeUndefined();
    expect((await rulesOf(refused.connector.id)).hostnames).toEqual([]);
    expect((await rulesOf(ads)).hostnames).toEqual([]);
    // Allowed: every empty one, and the projects concerned, for the audit log.
    let asked: string[] = [];
    const filled = await add({
      mayChangeShared: async (_tx, ids) => {
        asked = ids;
        return true;
      },
    });
    expect(asked).toEqual(expect.arrayContaining([ads, refused.connector.id]));
    expect(filled.hostnamesFilled).toEqual({
      hostnames: ["blog.example.com"],
      connectorIds: expect.arrayContaining([ads, refused.connector.id]),
      projectIds: expect.arrayContaining([projectId, sister?.id]),
    });
    expect((await rulesOf(ads)).hostnames).toEqual(["blog.example.com"]);
    expect((await rulesOf(refused.connector.id)).hostnames).toEqual(["blog.example.com"]);
    expect((await rulesOf(filled.connector.id)).hostnames).toEqual(["blog.example.com"]);
  });

  it("asks which page rules to keep when a shared connector joins a project with other rules", async () => {
    // A case-sensitive Umami site in one project, kept slashes too.
    const [made] = await conn.db
      .insert(schema.projects)
      .values({ name: "Linked first" })
      .returning();
    const first = made?.id as string;
    const input = {
      type: "umami" as const,
      url: "https://umami.example.com",
      websiteId: randomUUID(),
      auth: { apiKey: "k" },
    };
    const clients = {
      umami: () => ({
        website: async () => ({ name: "Site", domain: "example.com" }),
        stats: async () => ({ pageviews: 1, visitors: 1, visits: 1, bounces: 0, totaltime: 1 }),
      }),
    } as unknown as SetupClients;
    const umami = await addConnector(
      conn.db,
      first,
      input,
      SECRET_KEY,
      { lowercasePaths: false, mergeSlashes: false },
      clients,
    );
    // Another project whose Search Console connector lowercases and merges slashes.
    const [other] = await conn.db
      .insert(schema.projects)
      .values({ name: "Linked second" })
      .returning();
    const second = other?.id as string;
    const gsc = await addTestConnector(conn.db, second, {
      name: "Linked search",
      type: "gsc",
      hostnames: ["example.com"],
    });
    const links = async () =>
      (
        await conn.db
          .select({ id: schema.projectConnectors.connectorId })
          .from(schema.projectConnectors)
          .where(eq(schema.projectConnectors.projectId, second))
      ).length;
    // Not chosen: refused, saying what differs; nothing is linked.
    const refused = await addConnector(conn.db, second, input, SECRET_KEY, {}, clients).catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(PageRulesDiffer);
    expect((refused as PageRulesDiffer).differences.map((d) => d.rule)).toEqual([
      "lowercasePaths",
      "mergeSlashes",
    ]);
    expect((refused as Error).message).toMatch(/--page-rules project or connector/);
    expect(await links()).toBe(1);
    // Keeping this project's rules changes the connector, which the first
    // project uses too: only with the rights to change it there.
    await expect(
      addConnector(
        conn.db,
        second,
        input,
        SECRET_KEY,
        { pageRules: "project", mayChangeShared: async () => false },
        clients,
      ),
    ).rejects.toThrow(/other projects use too/);
    expect(await links()).toBe(1);
    const linked = await addConnector(
      conn.db,
      second,
      input,
      SECRET_KEY,
      { pageRules: "project", mayChangeShared: async () => true },
      clients,
    );
    expect(linked.linked).toBe(true);
    expect(linked.pageRulesAligned).toEqual({
      kept: "project",
      changed: {
        lowercasePaths: { from: false, to: true },
        mergeSlashes: { from: false, to: true },
      },
      connectorIds: [umami.connector.id],
      projectIds: [first],
    });
    // One page in both: the same key from both connectors.
    const umamiRules = await rulesOf(umami.connector.id);
    expect(umamiRules).toEqual(await rulesOf(gsc.id));
    expect(pageKeyOf("https://example.com/Guide/", umamiRules)).toBe("/guide");
    const [row] = await conn.db
      .select({ recount: schema.connectors.pageKeysRecount })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, umami.connector.id));
    expect(row?.recount?.requestedAt).toBeTruthy();
  });

  it("uses the connector's page rules for the project when asked", async () => {
    const [made] = await conn.db.insert(schema.projects).values({ name: "Kept first" }).returning();
    const first = made?.id as string;
    const input = {
      type: "umami" as const,
      url: "https://umami.example.com",
      websiteId: randomUUID(),
      auth: { apiKey: "k" },
    };
    const clients = {
      umami: () => ({
        website: async () => ({ name: "Site", domain: "example.com" }),
        stats: async () => ({ pageviews: 1, visitors: 1, visits: 1, bounces: 0, totaltime: 1 }),
      }),
    } as unknown as SetupClients;
    const umami = await addConnector(
      conn.db,
      first,
      input,
      SECRET_KEY,
      { lowercasePaths: false },
      clients,
    );
    const { projectId: second, connectorId: gsc } = await site(
      "Kept second",
      { hostnames: ["example.com"] },
      "gsc",
    );
    const linked = await addConnector(
      conn.db,
      second,
      input,
      SECRET_KEY,
      { pageRules: "connector" },
      clients,
    );
    expect(linked.pageRulesAligned).toMatchObject({
      kept: "connector",
      connectorIds: [gsc],
      projectIds: [second],
    });
    expect((await rulesOf(gsc)).lowercasePaths).toBe(false);
    expect(await rulesOf(gsc)).toEqual(await rulesOf(umami.connector.id));
  });

  it("rebuilds each project's keys in its own step, and goes on from the next project after a stop", async () => {
    const a = await site("Steps A", { hostnames: ["example.com"], lowercasePaths: false });
    const [projectB] = await conn.db
      .insert(schema.projects)
      .values({ name: "Steps B" })
      .returning();
    const b = projectB?.id as string;
    await conn.db
      .insert(schema.projectConnectors)
      .values({ projectId: b, connectorId: a.connectorId });
    const ga = await group(a.projectId, "A guides", [{ key: "/Guide" }]);
    const gb = await group(b, "B guides", [{ key: "/Guide" }]);
    await changeProjectPageRules(conn.db, a.projectId, { lowercasePaths: true });
    // The connector has no stored rows: its steps are the two projects', in
    // project ID order. Time runs out after the first.
    const [firstId, secondId] = [a.projectId, b].sort();
    const firstGroup = firstId === a.projectId ? ga : gb;
    const secondGroup = firstId === a.projectId ? gb : ga;
    let calls = 0;
    const deadline = new Date("2030-01-01T00:00:00Z");
    const stopped = await recountPageKeys(conn.db, a.connectorId, {
      deadline,
      now: () => (++calls >= 2 ? deadline : new Date("2029-01-01T00:00:00Z")),
    });
    expect(stopped.status).toBe("stopped");
    expect(await listed(firstGroup)).toEqual([{ key: "/guide", source: "manual" }]);
    expect(await listed(secondGroup)).toEqual([{ key: "/Guide", source: "manual" }]);
    const [state] = await conn.db
      .select({ recount: schema.connectors.pageKeysRecount })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, a.connectorId));
    expect(state?.recount?.done).toMatch(new RegExp(`references:${firstId}$`));
    expect(secondId).toBeTruthy();
    expect((await recountPageKeys(conn.db, a.connectorId)).status).toBe("done");
    expect(await listed(secondGroup)).toEqual([{ key: "/guide", source: "manual" }]);
  });

  it("rebuilds a big project's keys in batches, each its own transaction, going on after a stop", async () => {
    const { projectId, connectorId } = await site("Batches", {
      hostnames: ["example.com"],
      lowercasePaths: false,
    });
    const g = await group(
      projectId,
      "Guides",
      ["/K1", "/K2", "/K3", "/K4", "/K5"].map((key) => ({ key })),
      [{ kind: "starts_with", value: "/Blog" }],
    );
    await changeProjectPageRules(conn.db, projectId, { lowercasePaths: true });
    // Two keys a batch; time runs out after the first batch.
    let calls = 0;
    const deadline = new Date("2030-01-01T00:00:00Z");
    const stopped = await recountPageKeys(conn.db, connectorId, {
      deadline,
      batchSize: 2,
      now: () => (++calls >= 2 ? deadline : new Date("2029-01-01T00:00:00Z")),
    });
    expect(stopped).toEqual({ status: "stopped", rows: 2 });
    expect((await listed(g)).map((r) => r.key)).toEqual(["/k1", "/k2", "/K3", "/K4", "/K5"]);
    // The group's rules wait for the project's last batch.
    expect((await ruleRows(g)).map((r) => r.value)).toEqual(["/Blog"]);
    const [state] = await conn.db
      .select({ recount: schema.connectors.pageKeysRecount })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(state?.recount?.cursor).toEqual({
      step: expect.stringMatching(new RegExp(`references:${projectId}$`)),
      after: ["/K2"],
    });
    // A writer between batches saves keys with the new rules; they stay.
    await conn.db
      .insert(schema.pageGroupPages)
      .values({ groupId: g, pageKey: "/k9", source: "manual" });
    let batches = 0;
    const done = await recountPageKeys(conn.db, connectorId, {
      batchSize: 2,
      deadline,
      now: () => {
        batches++;
        return new Date("2029-01-01T00:00:00Z");
      },
    });
    expect(done.status).toBe("done");
    // The rest of the project took more than one batch (plus the events note).
    expect(batches).toBeGreaterThanOrEqual(3);
    expect((await listed(g)).map((r) => r.key)).toEqual(["/k1", "/k2", "/k3", "/k4", "/k5", "/k9"]);
    expect((await ruleRows(g)).map((r) => r.value)).toEqual(["/blog"]);
  });

  it("changes a group's rules in place, each keeping its ID and added time", async () => {
    const { projectId } = await site("In place", {
      hostnames: ["example.com"],
      lowercasePaths: false,
    });
    const g = await group(
      projectId,
      "Blog",
      [],
      [
        { kind: "starts_with", value: "/Blog" },
        { kind: "contains", value: "News" },
      ],
    );
    // An older rule that becomes the same as another: one is kept, the older.
    await conn.db.execute(sql`update page_group_rules set created_at = now() - interval '1 day'
      where group_id = ${g} and value = '/Blog'`);
    await conn.db
      .insert(schema.pageGroupRules)
      .values({ groupId: g, kind: "starts_with", value: "/BLOG" });
    const before = await conn.db
      .select()
      .from(schema.pageGroupRules)
      .where(eq(schema.pageGroupRules.groupId, g));
    await change(projectId, { lowercasePaths: true });
    const after = await conn.db
      .select()
      .from(schema.pageGroupRules)
      .where(eq(schema.pageGroupRules.groupId, g));
    const old = before.find((r) => r.value === "/Blog");
    expect(after.map((r) => [r.kind, r.value]).sort()).toEqual([
      ["contains", "news"],
      ["starts_with", "/blog"],
    ]);
    const blog = after.find((r) => r.kind === "starts_with");
    expect(blog?.id).toBe(old?.id);
    expect(blog?.createdAt.toISOString()).toBe(old?.createdAt.toISOString());
    const news = after.find((r) => r.kind === "contains");
    expect(news?.id).toBe(before.find((r) => r.value === "News")?.id);
  });

  it("rebuilds many groups' rules in batches, going on after a stop", async () => {
    const { projectId, connectorId } = await site("Rule batches", {
      hostnames: ["example.com"],
      lowercasePaths: false,
    });
    const groups: string[] = [];
    for (const name of ["G1", "G2", "G3"])
      groups.push(
        await group(
          projectId,
          name,
          [],
          [
            { kind: "starts_with", value: `/${name}` },
            // Becomes the same rule as the one above: one goes, in its own group only.
            { kind: "starts_with", value: `/${name.toLowerCase()}` },
          ],
        ),
      );
    groups.sort();
    await changeProjectPageRules(conn.db, projectId, { lowercasePaths: true });
    // Batches of 2 rules: one group each. Time runs out at the fourth batch:
    // the keys (none), then two groups' rules.
    let calls = 0;
    const deadline = new Date("2030-01-01T00:00:00Z");
    const stopped = await recountPageKeys(conn.db, connectorId, {
      deadline,
      batchSize: 2,
      now: () => (++calls >= 4 ? deadline : new Date("2029-01-01T00:00:00Z")),
    });
    expect(stopped.status).toBe("stopped");
    const [state] = await conn.db
      .select({ recount: schema.connectors.pageKeysRecount })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(state?.recount?.cursor).toEqual({
      step: expect.stringMatching(new RegExp(`references:${projectId}:rules$`)),
      // The last rule done: its group, added time and ID.
      after: [groups[1], expect.any(String), expect.any(String)],
    });
    // The first two groups (in ID order) are done, the third not yet.
    const values = async (g: string) => (await ruleRows(g)).map((r) => r.value);
    expect((await values(groups[0] as string)).length).toBe(1);
    expect((await values(groups[1] as string)).length).toBe(1);
    expect((await values(groups[2] as string)).length).toBe(2);
    expect((await recountPageKeys(conn.db, connectorId, { batchSize: 2 })).status).toBe("done");
    expect((await Promise.all(groups.map(values))).flat().sort()).toEqual(["/g1", "/g2", "/g3"]);
  });

  it("rebuilds one group of 20,000 rules in small batches, merging rules across batches", async () => {
    const { projectId, connectorId } = await site("Big group", {
      hostnames: ["example.com"],
      lowercasePaths: false,
    });
    const g = await group(projectId, "Big", []);
    // 9,000 pairs `/Xi` and `/xi`: `/xi` stays as it is and is kept, older
    // (odd i) or not. 1,000 pairs `/Ai` and `/aI` (i written with a letter):
    // both change into one, the older is kept. Added times spread the two
    // of a pair far apart, so they are in different batches.
    await conn.db.execute(sql`
      insert into page_group_rules (group_id, kind, value, created_at)
      select ${g}::uuid, 'starts_with', '/X' || i, timestamptz '2026-01-01' + i * interval '1 second'
        + case when i % 2 = 1 then interval '0' else interval '1 day' end
      from generate_series(1, 9000) i
      union all
      select ${g}::uuid, 'starts_with', '/x' || i, timestamptz '2026-01-01' + i * interval '1 second'
        + case when i % 2 = 1 then interval '1 day' else interval '0' end
      from generate_series(1, 9000) i
      union all
      select ${g}::uuid, 'starts_with', '/A' || i || 'z', timestamptz '2026-01-01' + i * interval '1 second'
      from generate_series(1, 1000) i
      union all
      select ${g}::uuid, 'starts_with', '/a' || i || 'Z', timestamptz '2026-01-02' + i * interval '1 second'
      from generate_series(1, 1000) i`);
    const ids = new Map(
      (
        await conn.db.execute<{ id: string; value: string }>(
          sql`select id::text as id, value from page_group_rules where group_id = ${g}`,
        )
      ).map((r) => [r.value, r.id]),
    );
    expect(ids.size).toBe(20_000);
    await changeProjectPageRules(conn.db, projectId, { lowercasePaths: true });
    // Batches of 2 rules: time runs out after 40 batches.
    let calls = 0;
    const deadline = new Date("2030-01-01T00:00:00Z");
    const run = (batchSize: number, batches: number | null) => {
      calls = 0;
      return recountPageKeys(conn.db, connectorId, {
        deadline,
        batchSize,
        now: () =>
          batches !== null && ++calls > batches ? deadline : new Date("2029-01-01T00:00:00Z"),
      });
    };
    const count = async () =>
      Number(
        (
          await conn.db.execute<{ n: number }>(
            sql`select count(*)::int as n from page_group_rules where group_id = ${g}`,
          )
        )[0]?.n,
      );
    const changedCount = async () =>
      Number(
        (
          await conn.db.execute<{ n: number }>(
            sql`select count(*)::int as n from page_group_rules
              where group_id = ${g} and value <> lower(value)`,
          )
        )[0]?.n,
      );
    expect((await run(2, 40)).status).toBe("stopped");
    const cursor = async () =>
      (
        await conn.db
          .select({ recount: schema.connectors.pageKeysRecount })
          .from(schema.connectors)
          .where(eq(schema.connectors.id, connectorId))
      )[0]?.recount?.cursor;
    const first = await cursor();
    expect(first?.step).toMatch(new RegExp(`references:${projectId}:rules$`));
    expect(first?.after).toEqual([g, expect.any(String), expect.any(String)]);
    // Only the batches done so far: at most 2 rules each.
    const left = await changedCount();
    expect(left).toBeLessThan(11_000);
    expect(left).toBeGreaterThanOrEqual(11_000 - 2 * 40);
    // Going on, still in batches of 2, from where it stopped.
    expect((await run(2, 40)).status).toBe("stopped");
    expect((await cursor())?.after).not.toEqual(first?.after);
    expect(await changedCount()).toBeLessThan(left);
    expect(await changedCount()).toBeGreaterThanOrEqual(left - 2 * 40);
    // The rest in larger batches (still many).
    expect((await run(500, null)).status).toBe("done");
    expect(await changedCount()).toBe(0);
    expect(await count()).toBe(10_000);
    const after = new Map(
      (
        await conn.db.execute<{ id: string; value: string }>(
          sql`select id::text as id, value from page_group_rules where group_id = ${g}`,
        )
      ).map((r) => [r.value, r.id]),
    );
    for (const i of [1, 2, 4_501, 9_000]) expect(after.get(`/x${i}`)).toBe(ids.get(`/x${i}`));
    for (const i of [1, 500, 1_000]) expect(after.get(`/a${i}z`)).toBe(ids.get(`/A${i}z`));
  }, 120_000);

  it("keeps a merged site page's newest redirect, none when it has none, and never one to itself", async () => {
    const { projectId, connectorId } = await site("Redirects", {
      hostnames: ["example.com"],
      lowercasePaths: false,
    });
    const page = (
      key: string,
      readAt: string | null,
      redirectTo: string | null,
    ): typeof schema.sitePages.$inferInsert => ({
      projectId,
      pageKey: key,
      url: `https://example.com${key}`,
      readAt: readAt ? new Date(readAt) : null,
      redirectTo,
    });
    await conn.db.insert(schema.sitePages).values([
      // The newest read of /a (as /A) has no redirect: the older one's goes.
      page("/A", "2026-11-05T00:00:00Z", null),
      page("/a", "2026-11-01T00:00:00Z", "/z"),
      // /B redirects to /b: once one page, it redirects nowhere.
      page("/B", "2026-11-05T00:00:00Z", "/b"),
      page("/b", "2026-11-01T00:00:00Z", null),
      // /c redirects to /C, which becomes /c.
      page("/c", "2026-11-05T00:00:00Z", "/C"),
      // Neither read yet: the redirect one was found with stays.
      page("/D", null, "/z"),
      page("/d", null, null),
      // A redirect elsewhere is kept, under the new key.
      page("/E", "2026-11-05T00:00:00Z", "/Z"),
    ]);
    await change(projectId, { lowercasePaths: true });
    const rows = await conn.db
      .select({ key: schema.sitePages.pageKey, to: schema.sitePages.redirectTo })
      .from(schema.sitePages)
      .where(eq(schema.sitePages.projectId, projectId));
    expect(Object.fromEntries(rows.map((r) => [r.key, r.to]))).toEqual({
      "/a": null,
      "/b": null,
      "/c": null,
      "/d": "/z",
      "/e": "/z",
    });
    expect(connectorId).toBeTruthy();
  });

  it("moves internal links with their pages: both ends, merged, never a page to itself", async () => {
    const { projectId } = await site("Links", {
      hostnames: ["example.com"],
      lowercasePaths: false,
    });
    const at = new Date("2026-11-05T00:00:00Z");
    await conn.db.insert(schema.sitePages).values(
      ["/A", "/a", "/B"].map((key) => ({
        projectId,
        pageKey: key,
        url: `https://example.com${key}`,
        readAt: at,
        linksReadAt: at,
        status: 200,
        // /B's read left a link out: still counted after it moves.
        linksLeftOut: key === "/B" ? 2 : 0,
      })),
    );
    await conn.db.insert(schema.siteLinks).values([
      { projectId, fromKey: "/A", toKey: "/B" },
      { projectId, fromKey: "/a", toKey: "/B" },
      // /a and /A become one page: no link to itself.
      { projectId, fromKey: "/A", toKey: "/a" },
      // A linked page the reader doesn't know (not in site_pages) moves too.
      { projectId, fromKey: "/B", toKey: "/Unknown" },
    ]);
    await change(projectId, { lowercasePaths: true });
    const links = await conn.db
      .select({ from: schema.siteLinks.fromKey, to: schema.siteLinks.toKey })
      .from(schema.siteLinks)
      .where(eq(schema.siteLinks.projectId, projectId));
    expect(links.map((l) => `${l.from} > ${l.to}`).sort()).toEqual(["/a > /b", "/b > /unknown"]);
    const pages = await conn.db
      .select({
        key: schema.sitePages.pageKey,
        saved: schema.sitePages.linksReadAt,
        leftOut: schema.sitePages.linksLeftOut,
      })
      .from(schema.sitePages)
      .where(eq(schema.sitePages.projectId, projectId));
    expect(pages.map((p) => [p.key, p.saved?.toISOString(), p.leftOut]).sort()).toEqual([
      ["/a", at.toISOString(), 0],
      ["/b", at.toISOString(), 2],
    ]);
  });

  it("keeps asking for hostnames later when the service can't be reached, and counts again once found", async () => {
    const { projectId, connectorId } = await site("Unreachable", {});
    await conn.db.insert(schema.connectorCredentials).values({
      connectorId,
      projectId,
      secretEncrypted: encryptSecret(JSON.stringify({ apiKey: "k" }), SECRET_KEY),
    });
    await conn.db
      .update(schema.connectors)
      .set({
        config: { baseUrl: "https://umami.example.com", websiteId: randomUUID() },
        pageKeysRecount: { requestedAt: new Date().toISOString(), fillHostnames: true },
      })
      .where(eq(schema.connectors.id, connectorId));
    await ingest(connectorId, [
      { host: "blog.example.com", path: "/caf%C3%A9" },
      { host: "blog.example.com", path: "/Post" },
    ]);
    let up = false;
    let asked = 0;
    const clients = {
      umami: () => ({
        website: async () => {
          asked++;
          if (!up) throw new Error("connect ECONNREFUSED");
          return { name: "Blog", domain: "blog.example.com" };
        },
      }),
    } as unknown as SetupClients;
    const t0 = new Date("2026-12-01T00:00:00Z");
    const run = (at: Date) =>
      runPageKeyRecounts(conn, {
        deadline: new Date(at.getTime() + 60_000),
        secretKey: SECRET_KEY,
        clients,
        connectorIds: [connectorId],
        now: () => at,
      });
    // Down: the keys are counted anyway, and the hostnames wait an hour.
    expect(await run(t0)).toEqual([expect.objectContaining({ status: "done" })]);
    expect(await keys("pageviews", connectorId)).toEqual(["/café", "/post"]);
    const state = async () =>
      (
        await conn.db
          .select({ r: schema.connectors.pageKeysRecount })
          .from(schema.connectors)
          .where(eq(schema.connectors.id, connectorId))
      )[0]?.r;
    expect(await state()).toMatchObject({
      counted: true,
      fillHostnames: true,
      hostnameTries: 1,
      hostnamesRetryAt: "2026-12-01T01:00:00.000Z",
    });
    const settings = await projectPageSettings(conn.db, projectId);
    expect(settings.connectors[0]?.recount).toBeNull();
    expect(settings.notes.join(" ")).toMatch(/could not ask the service for the site's hostnames/);
    // Not before the hour; then down again: two hours.
    expect(await run(new Date("2026-12-01T00:30:00Z"))).toEqual([]);
    expect(asked).toBe(1);
    await run(new Date("2026-12-01T01:00:00Z"));
    expect(await state()).toMatchObject({
      hostnameTries: 2,
      hostnamesRetryAt: "2026-12-01T03:00:00.000Z",
    });
    // Up: filled, and the stored pages counted again with them.
    up = true;
    const back = await run(new Date("2026-12-01T03:00:00Z"));
    expect(back).toEqual([expect.objectContaining({ status: "done" })]);
    expect((await rulesOf(connectorId)).hostnames).toEqual(["blog.example.com"]);
    expect(await keys("pageviews", connectorId)).toEqual(["/café", "/post"]);
    expect(await state()).toBeNull();
  });

  it("asks to copy a tag's snippet again only while query parameters are kept", async () => {
    const { projectId } = await site("Tag site", { hostnames: ["example.com"] }, "pragnatics");
    expect((await projectPageSettings(conn.db, projectId)).notes).toEqual([]);
    await change(projectId, { queryAllowlist: ["id"] });
    expect((await projectPageSettings(conn.db, projectId)).notes).toEqual([
      "Tag site: copy its snippet again from its connector page. A snippet copied before you last changed these query parameters, or before Pragnatics started listing them in it, doesn't send them.",
    ]);
    await change(projectId, { queryAllowlist: [] });
    expect((await projectPageSettings(conn.db, projectId)).notes).toEqual([]);
  });

  it("says which events need a fresh import to be split by query parameter", async () => {
    const { projectId, connectorId } = await site("Events", {
      hostnames: ["example.com"],
      queryAllowlist: ["id"],
    });
    await ingest(
      connectorId,
      [{ path: "/product", query: "id=1" }, { path: "/product" }],
      [
        { page: 0, name: "add_to_cart", query: "id=1" },
        { page: 1, name: "add_to_cart" },
      ],
    );
    // New events keep their query string ('' when none).
    const stored = async () =>
      (
        await conn.db.execute<{ q: string | null }>(
          sql`select url_query as q from events where connector_id = ${connectorId} order by 1`,
        )
      ).map((r) => r.q);
    expect(await stored()).toEqual(["", "id=1"]);
    await askRecount(connectorId);
    await recountPageKeys(conn.db, connectorId);
    expect((await projectPageSettings(conn.db, projectId)).notes).toEqual([]);
    // An event stored before url_query existed.
    await conn.db.execute(
      sql`update events set url_query = null where connector_id = ${connectorId} and url_query = ''`,
    );
    await askRecount(connectorId);
    await recountPageKeys(conn.db, connectorId);
    const note = (await projectPageSettings(conn.db, projectId)).notes;
    expect(note).toEqual([
      expect.stringMatching(
        /events on 10 Nov 2026 were stored before .*\?id=\.( Copy its history again)?/,
      ),
    ]);
    // Only for a project that keeps query parameters.
    await change(projectId, { queryAllowlist: [] });
    expect((await projectPageSettings(conn.db, projectId)).notes).toEqual([]);
    await change(projectId, { queryAllowlist: ["id"] });
    expect((await projectPageSettings(conn.db, projectId)).notes).toHaveLength(1);
    // A fresh import fills them: the note goes, and so does its record.
    await conn.db.execute(
      sql`update events set url_query = '' where connector_id = ${connectorId} and url_query is null`,
    );
    expect((await projectPageSettings(conn.db, projectId)).notes).toEqual([]);
    const [left] = await conn.db.execute<{ n: number }>(
      sql`select count(*)::int as n from sync_window_work where connector_id = ${connectorId} and scope = 'page-rules'`,
    );
    expect(left?.n).toBe(0);
  });

  it("stops a batch that would run long past the deadline, and goes on smaller in the next run", async () => {
    const { connectorId } = await site("Slow", { hostnames: ["example.com"] });
    await ingest(connectorId, [{ path: "/A" }]);
    await conn.db.execute(
      sql`update pageviews set page_key = 'old' where connector_id = ${connectorId}`,
    );
    await askRecount(connectorId);
    const blocker = await conn.sql.reserve();
    try {
      await blocker`begin`;
      // Writes to pageviews wait: the batch's update can't end by itself.
      await blocker`lock table pageviews in exclusive mode`;
      const started = Date.now();
      const out = await recountPageKeys(conn.db, connectorId, {
        batchSize: 400,
        deadline: new Date(Date.now() + 500),
        graceMs: 0,
      });
      expect(out.status).toBe("stopped");
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await blocker`rollback`;
      blocker.release();
    }
    const [state] = await conn.db
      .select({ r: schema.connectors.pageKeysRecount })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(state?.r).toMatchObject({ batchSize: 200 });
    expect(state?.r?.error).toBeUndefined();
    expect(await keys("pageviews", connectorId)).toEqual(["old"]);
    // The next run goes on (from that size) and ends.
    expect((await recountPageKeys(conn.db, connectorId, { batchSize: 400 })).status).toBe("done");
    expect(await keys("pageviews", connectorId)).toEqual(["/a"]);
  });

  it("re-counts ad network pages as the ad sync built them, so stored rows keep their keys", async () => {
    const { connectorId } = await site("Ad pages", { hostnames: ["example.com"] }, "ezoic");
    const pages = [
      "example.com/x",
      "slug/x",
      "//example.com/z",
      "//cdn.example.org/z",
      "https://www.example.com/A/",
      "/a b",
      "/a/../b",
    ];
    const rules = await rulesOf(connectorId);
    // The two functions read pages without a scheme differently: the ad sync's way counts.
    expect(adPageKey("slug/x", rules)).not.toBe(pageKeyOf("slug/x", rules));
    for (const table of ["ad_pages", "ad_pages_next"])
      for (const page of pages)
        await conn.db.execute(sql`
          insert into ${sql.raw(table)} (connector_id, date, page, page_key, currency)
          values (${connectorId}, '2026-11-10', ${page}, ${adPageKey(page, rules)}, 'USD')`);
    const stored = async (table: string) =>
      (
        await conn.db.execute<{ page: string; k: string }>(sql`
          select page, page_key as k from ${sql.raw(table)} where connector_id = ${connectorId}
          order by page`)
      ).map((r) => [r.page, r.k]);
    const before = await stored("ad_pages");
    expect(Object.fromEntries(before)).toEqual({
      "example.com/x": "/example.com/x",
      "slug/x": "/slug/x",
      "//example.com/z": "/z",
      "//cdn.example.org/z": "cdn.example.org/z",
      "https://www.example.com/A/": "/a",
      "/a b": "/a%20b",
      "/a/../b": "/b",
    });
    await askRecount(connectorId);
    expect(await recountPageKeys(conn.db, connectorId)).toEqual({ status: "done", rows: 0 });
    expect(await stored("ad_pages")).toEqual(before);
    expect(await stored("ad_pages_next")).toEqual(before);
    // A rule change moves them the ad sync's way too.
    await change((await linkedProject(connectorId)) as string, { lowercasePaths: false });
    expect(Object.fromEntries(await stored("ad_pages"))["https://www.example.com/A/"]).toBe("/A");
  });

  const linkedProject = async (connectorId: string) =>
    (
      await conn.db
        .select({ id: schema.projectConnectors.projectId })
        .from(schema.projectConnectors)
        .where(eq(schema.projectConnectors.connectorId, connectorId))
    )[0]?.id;

  it("starts a sitemap read over only where it was made with other page rules", async () => {
    const since = "2026-11-15T00:00:00.000Z";
    const progress = (rules: string | undefined) => ({
      version: 2,
      started: "2026-11-20T00:00:00.000Z",
      ...(rules === undefined ? {} : { rules }),
      queue: ["https://example.com/sitemap-2.xml"],
      seen: [],
      failed: false,
      pausedUntil: "2026-11-21T00:00:00.000Z",
    });
    const made: Record<string, string> = {};
    const connectorOf: Record<string, string> = {};
    const state = async (projectId: string) =>
      (
        await conn.db.execute<{ read: string | null; progress: { pausedUntil?: string } | null }>(
          sql`select sitemaps_read_at::text as read, sitemap_progress as progress
            from site_reader_state where project_id = ${projectId}`,
        )
      )[0];
    for (const name of [
      "Same rules",
      "Other rules",
      "No rules kept",
      "Read after",
      "Read before",
    ]) {
      const { projectId, connectorId } = await site(`Reader ${name}`, {
        hostnames: ["example.com"],
      });
      made[name] = projectId;
      connectorOf[name] = connectorId;
      const now = pageRulesKey(await projectPageRules(conn.db, projectId));
      const saved =
        name === "Same rules"
          ? progress(now)
          : name === "Other rules"
            ? progress(
                pageRulesKey({
                  ...pageRulesOf(await rulesOf(connectorOf[name] as string)),
                  hostnames: ["other.example.org"],
                }),
              )
            : name === "No rules kept"
              ? progress(undefined)
              : null;
      const read = name === "Read after" ? "2026-11-16 00:00:00+00" : "2026-11-01 00:00:00+00";
      await conn.db.execute(sql`
        insert into site_reader_state (project_id, sitemaps_read_at, sitemap_progress)
        values (${projectId}, ${read}::timestamptz, ${saved ? JSON.stringify(saved) : null}::jsonb)`);
      await forgetOldSitemapReads(conn.db, projectId, since);
    }
    // Made with the rules now: kept, with its pause for the day and its last read.
    expect(await state(made["Same rules"] as string)).toMatchObject({
      read: "2026-11-01 00:00:00+00",
      progress: { pausedUntil: "2026-11-21T00:00:00.000Z" },
    });
    // Finished after the rules changed: kept.
    expect(await state(made["Read after"] as string)).toMatchObject({
      read: "2026-11-16 00:00:00+00",
      progress: null,
    });
    // The others start over.
    for (const name of ["Other rules", "No rules kept", "Read before"])
      expect(await state(made[name] as string), name).toEqual({ read: null, progress: null });

    // At the end of a re-count: progress made with the rules now is kept.
    const { projectId, connectorId } = await site("Reader recount", { hostnames: ["example.com"] });
    const rules = pageRulesKey(await projectPageRules(conn.db, projectId));
    await conn.db.execute(sql`
      insert into site_reader_state (project_id, sitemaps_read_at, sitemap_progress)
      values (${projectId}, '2026-11-01', ${JSON.stringify(progress(rules))}::jsonb)`);
    await askRecount(connectorId);
    expect((await recountPageKeys(conn.db, connectorId)).status).toBe("done");
    expect((await state(projectId))?.progress).toMatchObject({ rules });
  });

  /** A Umami connector added before setup saved hostnames: none, a key, a fill asked for. */
  const oldUmami = async (name: string, merge: boolean, key = true) => {
    const { projectId, connectorId } = await site(name, { mergeHostnames: merge });
    if (key)
      await conn.db.insert(schema.connectorCredentials).values({
        connectorId,
        projectId,
        secretEncrypted: encryptSecret(JSON.stringify({ apiKey: "k" }), SECRET_KEY),
      });
    await conn.db
      .update(schema.connectors)
      .set({
        config: { baseUrl: "https://umami.example.com", websiteId: randomUUID() },
        pageKeysRecount: { requestedAt: new Date().toISOString(), fillHostnames: true },
      })
      .where(eq(schema.connectors.id, connectorId));
    return { projectId, connectorId };
  };
  const umamiSays = (domain: string, asked = { n: 0 }) =>
    ({
      umami: () => ({
        website: async () => {
          asked.n++;
          return { name: "Site", domain };
        },
      }),
    }) as unknown as SetupClients;

  it("keeps an upgraded site's pages where they were when they are on more than one hostname", async () => {
    // Pages on hostnames the service doesn't list: hostnames stay empty, one site.
    const old = await oldUmami("Moved domain", true);
    await ingest(old.connectorId, [
      { host: "blog.example.com", path: "/post" },
      { host: "old-blog.example.org", path: "/post" },
      { host: "localhost", path: "/x" },
    ]);
    // Pages on the service's hostname and its subdomains: all saved, as one site.
    const subs = await oldUmami("Subdomains", false);
    await ingest(subs.connectorId, [
      { host: "example.com", path: "/a" },
      { host: "docs.example.com", path: "/b" },
    ]);
    for (const [c, domain] of [
      [old.connectorId, "blog.example.com"],
      [subs.connectorId, "example.com"],
    ] as const) {
      const out = await runPageKeyRecounts(conn, {
        deadline: new Date(Date.now() + 60_000),
        secretKey: SECRET_KEY,
        clients: umamiSays(domain),
        connectorIds: [c],
      });
      expect(out).toEqual([expect.objectContaining({ status: "done", rows: 0 })]);
    }
    expect(await rulesOf(old.connectorId)).toMatchObject({ hostnames: [], mergeHostnames: true });
    expect(await keys("pageviews", old.connectorId)).toEqual(["/post", "/post", "/x"]);
    expect(await rulesOf(subs.connectorId)).toMatchObject({
      hostnames: ["example.com", "docs.example.com"],
      mergeHostnames: true,
    });
    expect(await keys("pageviews", subs.connectorId)).toEqual(["/a", "/b"]);
    // Nothing waits any more.
    for (const c of [old.connectorId, subs.connectorId]) expect(await recountState(c)).toBeNull();
  });

  const recountState = async (connectorId: string) =>
    (
      await conn.db
        .select({ r: schema.connectors.pageKeysRecount })
        .from(schema.connectors)
        .where(eq(schema.connectors.id, connectorId))
    )[0]?.r ?? null;

  it("asks for hostnames again later when there is no key to ask the service with", async () => {
    const t0 = new Date("2026-12-01T00:00:00Z");
    const asked = { n: 0 };
    // No key saved.
    const { connectorId } = await oldUmami("No key", false, false);
    await ingest(connectorId, [{ host: "blog.example.com", path: "/post" }]);
    const run = (at: Date, secretKey?: string) =>
      runPageKeyRecounts(conn, {
        deadline: new Date(at.getTime() + 60_000),
        secretKey,
        clients: umamiSays("blog.example.com", asked),
        connectorIds: [connectorId],
        now: () => at,
      });
    await run(t0, SECRET_KEY);
    expect(asked.n).toBe(0);
    expect(await recountState(connectorId)).toMatchObject({
      counted: true,
      fillHostnames: true,
      hostnameTries: 1,
      hostnamesRetryAt: "2026-12-01T01:00:00.000Z",
    });
    expect((await rulesOf(connectorId)).hostnames).toEqual([]);
    // A key saved, but PRAGNATICS_SECRET_KEY not set: a failure too.
    const [project] = await conn.db
      .select({ id: schema.projectConnectors.projectId })
      .from(schema.projectConnectors)
      .where(eq(schema.projectConnectors.connectorId, connectorId));
    await conn.db.insert(schema.connectorCredentials).values({
      connectorId,
      projectId: project?.id as string,
      secretEncrypted: encryptSecret(JSON.stringify({ apiKey: "k" }), SECRET_KEY),
    });
    await run(new Date("2026-12-01T01:00:00Z"));
    expect(await recountState(connectorId)).toMatchObject({
      hostnameTries: 2,
      hostnamesRetryAt: "2026-12-01T03:00:00.000Z",
    });
    // Both there: filled.
    await run(new Date("2026-12-01T03:00:00Z"), SECRET_KEY);
    expect(asked.n).toBe(1);
    expect((await rulesOf(connectorId)).hostnames).toEqual(["blog.example.com"]);
    expect(await recountState(connectorId)).toBeNull();
  });
});
