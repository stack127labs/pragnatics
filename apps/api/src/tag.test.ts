// Pragnatics' own tag, through the server (docs/script-tracker.md):
// adding and editing a `pragnatics` connector, the receiving end (every answer,
// every drop reason, the rate limit, the visitor's address behind a proxy),
// the script file, the tag's status, and hits all the way to the stats
// layer's numbers.

import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, refreshAnalytics } from "@pragnatics/analytics";
import { createAuth, setupCode } from "@pragnatics/auth";
import {
  GEO_CREDITS,
  GEO_FILE,
  GEO_INFO,
  GeoLookup,
  newSiteId,
  TagCollector,
} from "@pragnatics/core";
import { buildMmdb, cityRecord } from "@pragnatics/core/tag-testing";
import { createDb, eq, resetDatabase, schema, sql } from "@pragnatics/db";
import { overview, top } from "@pragnatics/stats";
import { TRACKER_JS } from "@pragnatics/tracker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseTrustProxy } from "./client-ip.ts";
import { createApi } from "./server.ts";
import { readServerSettings, tagPath } from "./settings.ts";
import {
  allowedHost,
  allowedOrigin,
  createTagHandler,
  PROXY_NOTE,
  PROXY_WARNING,
  type TagScript,
} from "./tag.ts";

// biome-ignore lint/suspicious/noExplicitAny: JSON answers are checked by the tests themselves.
type Json = Record<string, any>;

const url = process.env.TEST_DATABASE_URL;
const SECRET = "test-secret-that-is-long-enough-123456";
// The key that encrypts connector keys: given here, so the tests never need PRAGNATICS_SECRET_KEY.
const SECRET_KEY = randomBytes(32).toString("base64");
const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const SCRIPT: TagScript = { js: "(()=>{/*tag*/})();", sri: "sha384-test" };

describe("tag addresses (settings)", () => {
  it("defaults to /p.js and /api/p, and refuses unsafe or taken paths", () => {
    const s = readServerSettings({});
    expect([s.scriptPath, s.collectPath]).toEqual(["/p.js", "/api/p"]);
    expect(
      readServerSettings({ PRAGNATICS_SCRIPT_PATH: "/js/site.js", PRAGNATICS_COLLECT_PATH: "/e" }),
    ).toMatchObject({ scriptPath: "/js/site.js", collectPath: "/e" });
    for (const bad of [
      "p.js",
      "/",
      "/a//b",
      "/a/../b",
      "/a/",
      "/mcp",
      "/api/auth/x",
      "/.well-known/x",
      "/a b",
      "/a?x",
      "/setup",
      "/sign-in",
      "/sign-out",
      "/change-password",
      "/api/sign-in",
      "/api/setup",
    ])
      expect(() => tagPath("PRAGNATICS_SCRIPT_PATH", bad, "/p.js"), bad).toThrow(
        /PRAGNATICS_SCRIPT_PATH/,
      );
    expect(() =>
      readServerSettings({ PRAGNATICS_SCRIPT_PATH: "/x", PRAGNATICS_COLLECT_PATH: "/x" }),
    ).toThrow(/must differ/);
  });

  it("refuses a tag address that is one of the server's own addresses", () => {
    // Given straight to createApi, past the settings' own check.
    for (const collectPath of ["/api/projects", "/sign-out", "/setup", "/sign-in", "/api/sign-in"])
      expect(
        () =>
          createApi(
            { db: {} as never, analytics: {} as never },
            {
              auth: {} as never,
              publicUrl: "http://x",
              tag: { collectPath, collector: {} as never },
            },
          ),
        collectPath,
      ).toThrow(/one of the server's own addresses/);
  });

  it("accepts an Origin only when it is one of the site's hosts", () => {
    expect(allowedOrigin(undefined, ["example.com"])).toBe(true);
    expect(allowedOrigin("https://www.example.com", ["example.com"])).toBe(true);
    expect(allowedOrigin("http://example.com:8080", ["www.example.com"])).toBe(true);
    expect(allowedOrigin("https://evil.example", ["example.com"])).toBe(false);
    // "null" is what a no-referrer page sends for the script's no-cors POST: not refused.
    expect(allowedOrigin("null", ["example.com"])).toBe(true);
    expect(allowedOrigin("chrome-extension://abc", ["example.com"])).toBe(false);
  });

  it("matches the site's hostnames with and without www.", () => {
    expect(allowedHost("www.example.com", ["example.com"])).toBe(true);
    expect(allowedHost("EXAMPLE.com", ["www.example.com"])).toBe(true);
    expect(allowedHost("shop.example.com", ["example.com"])).toBe(false);
    expect(allowedHost("example.com.evil.test", ["example.com"])).toBe(false);
  });
});

describe.skipIf(!url)("Pragnatics' tag through the server", () => {
  let conn: ReturnType<typeof createDb>;
  let server: Server;
  let base = "";
  let dir = "";
  let geoDir = "";
  let analytics: AnalyticsEngine;
  let timeShiftMs = 0;
  let collector: TagCollector;
  let adminCookie = "";
  let viewerCookie = "";
  let site = "";
  let other = "";
  let script: TagScript | null = null;
  // The site the tag check opens (https://example.com routed here), and the check's clock.
  let siteServer: Server;
  let sitePage = "";
  let siteHits = 0;
  let checkNow = new Date("2026-12-07T12:00:00.000Z");

  const call = async (
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: Json }> => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, json: text ? (JSON.parse(text) as Json) : {} };
  };
  const signIn = async (email: string, password: string) => {
    const r = await fetch(`${base}/api/sign-in`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    expect(r.status).toBe(200);
    return r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  };
  /** Sends one hit as a browser would (text/plain, no cookies), from `ip` behind the proxy. */
  const send = (
    body: unknown,
    options: { ip?: string; ua?: string; headers?: Record<string, string> } = {},
  ) =>
    fetch(`${base}/api/p`, {
      method: "POST",
      headers: {
        "content-type": "text/plain;charset=UTF-8",
        "user-agent": options.ua ?? CHROME,
        "x-forwarded-for": options.ip ?? "203.0.113.10",
        ...options.headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  let siteId = "";
  let connectorId = "";
  const pageview = (path: string, extra: Json = {}) => ({
    v: 1,
    site: siteId,
    type: "pageview",
    url: `https://example.com${path}`,
    ...extra,
  });
  const counts = async () => {
    await collector.flush();
    const [c] = await conn.db
      .select({
        kept: sql<number>`sum(kept)::int`,
        bots: sql<number>`sum(bots)::int`,
        domains: sql<number>`sum(domains)::int`,
        optOut: sql<number>`sum(opt_out)::int`,
        rateLimited: sql<number>`sum(rate_limited)::int`,
      })
      .from(schema.tagHitCounts)
      .where(eq(schema.tagHitCounts.connectorId, connectorId));
    return c;
  };

  beforeAll(async () => {
    conn = createDb(url as string, { max: 6 });
    await resetDatabase(conn.db);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-tag-"));
    geoDir = await mkdtemp(join(tmpdir(), "pragnatics-tag-geo-"));
    await writeFile(
      join(geoDir, GEO_FILE),
      buildMmdb({
        "203.0.113.0/24": cityRecord("DE", "Berlin", { name: "Land Berlin" }),
        "198.51.100.0/24": cityRecord("US", "Austin", { code: "TX", name: "Texas" }),
      }),
    );
    await writeFile(
      join(geoDir, GEO_INFO),
      JSON.stringify({
        source: "dbip",
        updatedAt: "2026-12-01T03:00:00.000Z",
        builtAt: "2026-12-01T00:00:00.000Z",
        month: "2026-12",
      }),
    );
    const geo = new GeoLookup({ source: "dbip", dir: geoDir });
    await geo.load();
    analytics = new AnalyticsEngine(dir);
    collector = new TagCollector({
      db: conn.db,
      geo,
      now: () => new Date(Date.now() + timeShiftMs),
    });
    siteServer = createServer((_req, res) => {
      siteHits++;
      res.writeHead(200, { "content-type": "text/html" });
      res.end(sitePage);
    });
    await new Promise<void>((r) => siteServer.listen(0, "127.0.0.1", r));
    const siteOrigin = `http://127.0.0.1:${(siteServer.address() as AddressInfo).port}`;
    server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = createAuth({ db: conn.db, secret: SECRET, publicUrl: base });
    server.on(
      "request",
      createApi(
        { db: conn.db, analytics },
        {
          auth,
          publicUrl: base,
          trustProxy: parseTrustProxy("loopback"),
          secretKey: SECRET_KEY,
          tag: {
            collector,
            script: () => script,
            geo: () => geo.status(),
            rate: { max: 20, windowMs: 60_000 },
            check: {
              routes: { "https://example.com": siteOrigin, "https://www.example.com": siteOrigin },
              now: () => checkNow,
            },
          },
        },
      ),
    );
    const code = (await setupCode(conn.db)) ?? "";
    const setup = await fetch(`${base}/api/setup`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({
        code,
        name: "Admin",
        email: "admin@example.com",
        password: "admin password 1",
      }),
    });
    expect(setup.status).toBe(200);
    adminCookie = await signIn("admin@example.com", "admin password 1");
    site = (await call(adminCookie, "POST", "/api/projects", { name: "Site", type: "website" }))
      .json.id;
    other = (await call(adminCookie, "POST", "/api/projects", { name: "Other", type: "website" }))
      .json.id;
    await call(adminCookie, "PATCH", `/api/projects/${site}`, { timeZone: "UTC" });
    const made = await call(adminCookie, "POST", `/api/projects/${site}/members`, {
      email: "viewer@example.com",
      role: "viewer",
      name: "Viewer",
      password: "starting password 1",
    });
    expect(made.status).toBe(200);
    viewerCookie = await signIn("viewer@example.com", "starting password 1");
    await call(viewerCookie, "POST", "/api/account/password", { keep: true });
  });

  afterAll(async () => {
    server?.close();
    siteServer?.close();
    await collector?.stop();
    await conn?.close();
    for (const d of [dir, geoDir]) if (d) await rm(d, { recursive: true, force: true });
  });

  it("adds a tag only with its site's hostnames and valid settings, and makes its site ID", async () => {
    const add = (body: Json, cookie = adminCookie, project = site) =>
      call(cookie, "POST", `/api/projects/${project}/connectors`, { type: "pragnatics", ...body });
    expect((await add({}, viewerCookie)).status).toBe(403);
    const none = await add({});
    expect(none.status).toBe(400);
    expect(none.json.error).toMatch(/hostnames/);
    expect((await add({ hostnames: ["example.com"], saltPeriod: "hourly" })).status).toBe(400);
    expect((await add({ hostnames: ["example.com"], respectDnt: "yes" })).status).toBe(400);
    expect((await add({ hostnames: ["not a host"] })).status).toBe(400);
    const ok = await add({ hostnames: ["example.com"], respectGpc: true, name: "Example tag" });
    expect(ok.status).toBe(201);
    expect(ok.json.connector).toMatchObject({
      type: "pragnatics",
      name: "Example tag",
      primary: true,
      status: "ok",
      firstSync: null,
      schedule: { nextAt: null },
      key: { has: false },
    });
    connectorId = ok.json.connector.id;
    const [row] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    siteId = String(row?.config.siteId);
    expect(siteId).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(row).toMatchObject({
      status: "active",
      sourceKey: siteId,
      hostnames: ["example.com"],
      visitDefinition: "inactivity_30m",
      saltPeriod: "month",
      config: {
        siteId,
        saltPeriod: "monthly",
        filterBots: true,
        respectDnt: false,
        respectGpc: true,
      },
    });
    // A second tag gets its own site ID; nothing to check; no key to set.
    const second = await add({ hostnames: ["other.example"] }, adminCookie, other);
    expect(second.status).toBe(201);
    const [secondRow] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, second.json.connector.id));
    expect(secondRow?.config.siteId).not.toBe(siteId);
    expect(
      (
        await call(adminCookie, "POST", `/api/projects/${site}/connectors/check`, {
          type: "pragnatics",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(adminCookie, "PUT", `/api/projects/${site}/connectors/${connectorId}/key`, {
          token: "x",
        })
      ).status,
    ).toBe(400);
  });

  it("edits the tag's settings, and refuses wrong values and the site ID", async () => {
    const path = `/api/projects/${site}/connectors/${connectorId}/settings`;
    const read = await call(viewerCookie, "GET", path);
    expect(read.status).toBe(200);
    expect(
      read.json.settings.filter((s: Json) => s.editable).map((s: Json) => [s.key, s.value]),
    ).toEqual([
      ["saltPeriod", "monthly"],
      ["filterBots", true],
      ["respectDnt", false],
      ["respectGpc", true],
    ]);
    expect((await call(viewerCookie, "PATCH", path, { respectDnt: true })).status).toBe(403);
    for (const body of [
      { saltPeriod: "yearly" },
      { filterBots: "no" },
      { respectDnt: 1 },
      { siteId: "abcdefghijklmnop" },
      { hostnames: ["x.example"] },
    ])
      expect((await call(adminCookie, "PATCH", path, body)).status, JSON.stringify(body)).toBe(400);
    const changed = await call(adminCookie, "PATCH", path, {
      saltPeriod: "weekly",
      respectGpc: false,
    });
    expect(changed.status).toBe(200);
    const [row] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(row).toMatchObject({
      saltPeriod: "week",
      config: { siteId, saltPeriod: "weekly", respectGpc: false },
    });
    await call(adminCookie, "PATCH", path, { saltPeriod: "monthly" });
  });

  it("answers OPTIONS and other methods, and refuses broken and large hits", async () => {
    const pre = await fetch(`${base}/api/p`, { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
    expect((await fetch(`${base}/api/p`)).status).toBe(405);
    const broken = await send("{not json", { ip: "192.0.2.1" });
    expect(broken.status).toBe(400);
    expect(broken.headers.get("access-control-allow-origin")).toBe("*");
    expect((await send({ ...pageview("/"), v: 2 }, { ip: "192.0.2.1" })).status).toBe(400);
    const large = await send(pageview("/", { title: "x".repeat(17_000) }), { ip: "192.0.2.1" });
    expect(large.status).toBe(413);
    expect(await large.text()).toBe("A hit can be at most 16384 bytes.");
    // Up to 16 KB is fine (a long title is cut, not refused); a url over 2,000 characters isn't.
    const long = { ...pageview("/"), site: "unknown-site-1234" };
    expect((await send({ ...long, title: "x".repeat(15_000) }, { ip: "192.0.2.1" })).status).toBe(
      204,
    );
    const tooLong = await send(
      { ...long, url: `https://example.com/${"a".repeat(2000)}` },
      { ip: "192.0.2.1" },
    );
    expect(tooLong.status).toBe(400);
    expect(await tooLong.text()).toBe('"url" can be at most 2000 characters');
    // A site ID that can't be one: the same 204.
    expect((await send({ ...pageview("/"), site: "bad id!" }, { ip: "192.0.2.1" })).status).toBe(
      204,
    );
    // An unknown site: the same 204 as any hit, and nothing stored or counted.
    expect(
      (await send({ ...pageview("/"), site: "unknown-site-1234" }, { ip: "192.0.2.1" })).status,
    ).toBe(204);
    await collector.flush();
    expect(await conn.db.$count(schema.pageviews)).toBe(0);
  });

  it("drops bots, other domains, and opt-outs only when the tag respects them", async () => {
    const ip = "192.0.2.20";
    expect(
      (await send(pageview("/"), { ip, ua: "Mozilla/5.0 (compatible; Googlebot/2.1)" })).status,
    ).toBe(204);
    expect((await send(pageview("/"), { ip, ua: "" })).status).toBe(204);
    expect(
      (await send({ ...pageview("/"), url: "https://elsewhere.example/" }, { ip })).status,
    ).toBe(204);
    expect(
      (await send({ ...pageview("/"), url: "https://shop.example.com/" }, { ip })).status,
    ).toBe(204);
    // The page says example.com, but the browser says another site sent it.
    expect(
      (await send(pageview("/"), { ip, headers: { origin: "https://evil.example" } })).status,
    ).toBe(204);
    // Origin: null (a no-referrer page) isn't refused on its own (allowedOrigin, above), but the
    // page's address is still checked: another site's address with it is dropped.
    expect(
      (
        await send(
          { ...pageview("/"), url: "https://evil.example/" },
          { ip, headers: { origin: "null" } },
        )
      ).status,
    ).toBe(204);
    expect(await counts()).toMatchObject({ kept: 0, bots: 2, domains: 4, optOut: 0 });
    // Off (the default): DNT and GPC hits are counted.
    const optOut = { dnt: "1", "sec-gpc": "1" };
    expect((await send(pageview("/dnt"), { ip, headers: optOut })).status).toBe(204);
    // www. is the same site, in the page's address and in the Origin.
    expect(
      (
        await send(
          { ...pageview("/www"), url: "https://www.example.com/www" },
          { ip, headers: { origin: "https://example.com" } },
        )
      ).status,
    ).toBe(204);
    expect(await counts()).toMatchObject({ kept: 2, optOut: 0 });
    const path = `/api/projects/${site}/connectors/${connectorId}/settings`;
    // Settings reach the receiving end within 30 seconds: here at once.
    await call(adminCookie, "PATCH", path, { respectDnt: true });
    await conn.db.execute(sql`select 1`);
    const fresh = createApi(
      { db: conn.db, analytics },
      {
        auth: {} as never,
        publicUrl: base,
        trustProxy: parseTrustProxy("loopback"),
        secretKey: SECRET_KEY,
        tag: { collector },
      },
    );
    const s2 = createServer(fresh);
    await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
    const base2 = `http://127.0.0.1:${(s2.address() as AddressInfo).port}`;
    const hit = (headers: Record<string, string>) =>
      fetch(`${base2}/api/p`, {
        method: "POST",
        headers: { "user-agent": CHROME, "x-forwarded-for": ip, ...headers },
        body: JSON.stringify(pageview("/opt")),
      });
    expect((await hit({ dnt: "1" })).status).toBe(204);
    expect((await hit({ "sec-gpc": "1" })).status).toBe(204); // GPC still off
    await call(adminCookie, "PATCH", path, { respectDnt: false, respectGpc: true });
    const s3 = createServer(
      createApi(
        { db: conn.db, analytics },
        {
          auth: {} as never,
          publicUrl: base,
          trustProxy: parseTrustProxy("loopback"),
          secretKey: SECRET_KEY,
          tag: { collector },
        },
      ),
    );
    await new Promise<void>((r) => s3.listen(0, "127.0.0.1", r));
    const base3 = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;
    const hit3 = (headers: Record<string, string>) =>
      fetch(`${base3}/api/p`, {
        method: "POST",
        headers: { "user-agent": CHROME, "x-forwarded-for": ip, ...headers },
        body: JSON.stringify(pageview("/opt")),
      });
    expect((await hit3({ "sec-gpc": "1" })).status).toBe(204);
    expect((await hit3({ dnt: "1" })).status).toBe(204); // DNT off again
    s2.close();
    s3.close();
    await call(adminCookie, "PATCH", path, { respectGpc: false });
    expect(await counts()).toMatchObject({ kept: 4, optOut: 2 });
    await conn.db.execute(sql`delete from tag_hit_counts`);
    await conn.db.execute(sql`delete from pageviews`);
    await conn.db.execute(sql`delete from visits`);
    await conn.db.execute(sql`delete from visitors`);
  });

  it("limits hits per address, and counts the refused ones", async () => {
    const ip = "192.0.2.99";
    const answers: number[] = [];
    for (let i = 0; i < 22; i++) answers.push((await send(pageview(`/r${i}`), { ip })).status);
    expect(answers.filter((s) => s === 204)).toHaveLength(20);
    expect(answers.slice(20)).toEqual([429, 429]);
    // Another address is not limited.
    expect((await send(pageview("/r"), { ip: "192.0.2.100" })).status).toBe(204);
    expect(await counts()).toMatchObject({ kept: 21, rateLimited: 2 });
    await conn.db.execute(sql`delete from tag_hit_counts`);
    await conn.db.execute(sql`delete from pageviews`);
    await conn.db.execute(sql`delete from visits`);
    await conn.db.execute(sql`delete from visitors`);
  });

  it("takes engagement pings as visit time, never as hits or drops, with their own rate limit", async () => {
    const ip = "192.0.2.150";
    const ping = (engagedMs: unknown, url = "https://example.com/long") => ({
      v: 1,
      site: siteId,
      type: "engage",
      url,
      engagedMs,
    });
    try {
      // Pageview arrived 45 seconds ago; leave ping arrives now.
      timeShiftMs = -45_000;
      expect((await send(pageview("/long"), { ip })).status).toBe(204);
      timeShiftMs = 0;
      expect((await send(ping(45_000), { ip })).status).toBe(204);
    } finally {
      timeShiftMs = 0;
    }
    expect((await send(ping(0), { ip })).status).toBe(400);
    expect((await send(ping(1_800_001), { ip })).status).toBe(400);
    // Dropped pings are not counted either: a bot, another site, a visitor with no visit.
    expect(
      (await send(ping(5_000), { ip, ua: "Mozilla/5.0 (compatible; Googlebot/2.1)" })).status,
    ).toBe(204);
    expect((await send(ping(5_000, "https://elsewhere.example/"), { ip })).status).toBe(204);
    expect((await send(ping(5_000), { ip: "192.0.2.151" })).status).toBe(204);
    expect(await counts()).toMatchObject({ kept: 1, bots: 0, domains: 0 });
    // A single-page visit of 45 visible seconds: engaged, and no custom event.
    const visits = await conn.db.select().from(schema.visits);
    expect(
      visits.map((v) => [v.pageviewCount, v.eventCount, v.durationSeconds, v.engaged]),
    ).toEqual([[1, 0, 45, true]]);
    expect(await conn.db.$count(schema.visitors)).toBe(1);
    const events = await conn.db.select().from(schema.events);
    expect(events.map((e) => [e.engagementOnly, e.engagementMs, e.pageKey])).toEqual([
      [true, 45_000, "/long"],
    ]);
    // Tag status lastHitAt reflects the pageview, not the later engagement ping.
    const [pv] = await conn.db.select().from(schema.pageviews);
    const statusRes = await call(
      viewerCookie,
      "GET",
      `/api/projects/${site}/connectors/${connectorId}/tag-status`,
    );
    expect((statusRes.json as { lastHitAt: string }).lastHitAt).toBe(pv?.viewedAt.toISOString());
    // Pings have their own per-address budget (2x hits): flooding pings never starves pageviews
    // or records rateLimited drops, and excess pings drop quietly with 204.
    const floodIp = "192.0.2.152";
    expect((await send(pageview("/nat"), { ip: floodIp })).status).toBe(204);
    for (let i = 0; i < 45; i++)
      expect((await send(ping(1_000, "https://example.com/nat"), { ip: floodIp })).status).toBe(
        204,
      );
    expect((await send(pageview("/nat-2"), { ip: floodIp })).status).toBe(204);
    expect(await counts()).toMatchObject({ kept: 3, rateLimited: 0 });
    await conn.db.execute(sql`delete from tag_hit_counts`);
    await conn.db.execute(sql`delete from events`);
    await conn.db.execute(sql`delete from pageviews`);
    await conn.db.execute(sql`delete from visits`);
    await conn.db.execute(sql`delete from visitors`);
  });

  it("serves the script with caching, once it is built", async () => {
    script = null;
    expect((await fetch(`${base}/p.js`)).status).toBe(404);
    script = SCRIPT;
    const r = await fetch(`${base}/p.js`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("public, max-age=600");
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("content-security-policy")).toBeNull();
    const etag = r.headers.get("etag") ?? "";
    expect(etag).toMatch(/^".+"$/);
    expect(await r.text()).toBe(SCRIPT.js);
    const again = await fetch(`${base}/p.js`, { headers: { "if-none-match": etag } });
    expect(again.status).toBe(304);
    script = { js: "(()=>{/*new*/})();", sri: "sha384-new" };
    const changed = await fetch(`${base}/p.js`, { headers: { "if-none-match": etag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
    expect((await fetch(`${base}/p.js`, { method: "POST" })).status).toBe(405);
  });

  it("serves the tracker package's script by default", async () => {
    const s4 = createServer(
      createApi(
        { db: conn.db, analytics },
        { auth: {} as never, publicUrl: base, secretKey: SECRET_KEY, tag: { collector } },
      ),
    );
    await new Promise<void>((r) => s4.listen(0, "127.0.0.1", r));
    try {
      const r = await fetch(`http://127.0.0.1:${(s4.address() as AddressInfo).port}/p.js`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      expect(await r.text()).toBe(TRACKER_JS);
    } finally {
      s4.close();
    }
  });

  it("stores a hit with NUL characters (removed), never failing the batch", async () => {
    const nul = "\u0000";
    expect(
      (
        await send(
          pageview(`/n${nul}`, { title: `T${nul}`, referrer: `https://ref.example/${nul}` }),
          { ip: "192.0.2.60" },
        )
      ).status,
    ).toBe(204);
    expect(
      (
        await send(
          {
            v: 1,
            site: siteId,
            type: "event",
            url: "https://example.com/e",
            name: `e${nul}`,
            props: { [`k${nul}`]: `v${nul}` },
          },
          { ip: "192.0.2.60" },
        )
      ).status,
    ).toBe(204);
    expect(await counts()).toMatchObject({ kept: 2 });
    const [p] = await conn.db.select().from(schema.pageviews);
    expect(p).toMatchObject({ urlPath: "/n", pageTitle: "T" });
    await conn.db.execute(sql`delete from tag_hit_counts`);
    await conn.db.execute(sql`delete from events`);
    await conn.db.execute(sql`delete from pageviews`);
    await conn.db.execute(sql`delete from visits`);
    await conn.db.execute(sql`delete from visitors`);
  });

  it("counts hits all the way to the stats layer", async () => {
    // Two visitors behind the proxy (their own addresses from X-Forwarded-For).
    const berlin = { ip: "203.0.113.10" };
    const austin = { ip: "198.51.100.20", ua: IPHONE };
    const hits: [Json, { ip: string; ua?: string }][] = [
      [
        pageview("/", {
          referrer: "https://www.google.com/",
          title: "Home",
          screen: "1440x900",
          lang: "de-DE",
        }),
        berlin,
      ],
      [pageview("/pricing", { referrer: "https://example.com/" }), berlin],
      [
        {
          v: 1,
          site: siteId,
          type: "event",
          url: "https://example.com/pricing",
          name: "signup",
          props: { plan: "pro" },
        },
        berlin,
      ],
      [
        pageview("/?utm_source=newsletter&utm_medium=email&token=SECRET", { screen: "390x844" }),
        austin,
      ],
      [pageview("/pricing"), austin],
      [pageview("/docs"), austin],
    ];
    for (const [body, from] of hits) expect((await send(body, from)).status).toBe(204);
    await collector.flush();

    // Raw rows: no address, user agent or unkept query parameter anywhere.
    const visitors = await conn.db.select().from(schema.visitors).orderBy(schema.visitors.country);
    expect(visitors.map((v) => [v.country, v.region, v.city, v.device, v.browser, v.os])).toEqual([
      ["DE", "Land Berlin", "Berlin", "laptop", "chrome", "Mac OS"],
      ["US", "US-TX", "Austin", "mobile", "ios", "iOS"],
    ]);
    const raw = JSON.stringify(
      await conn.db.execute(sql`select row_to_json(t) from (select * from pageviews) t
        union all select row_to_json(t) from (select * from visitors) t`),
    );
    for (const secret of ["203.0.113.10", "198.51.100.20", "Chrome/131", "SECRET"])
      expect(raw).not.toContain(secret);
    const visits = await conn.db.select().from(schema.visits).orderBy(schema.visits.channel);
    expect(visits.map((v) => [v.channel, v.pageviewCount, v.entryPageKey, v.exitPageKey])).toEqual([
      ["Email", 3, "/", "/docs"],
      ["Organic search", 2, "/", "/pricing"],
    ]);
    expect(await conn.db.$count(schema.events)).toBe(1);

    // The counting copy picks up the new rows on its normal refresh.
    await refreshAnalytics(conn, connectorId, { dir });
    const today = new Date().toISOString().slice(0, 10);
    const q = { projectId: site, range: { from: today, to: today } };
    const s = { db: conn.db, analytics };
    const o = await overview(s, q);
    expect(o.current).toMatchObject({ visitors: 2, visits: 2, pageviews: 5 });
    expect(o.meta.copy?.mainData.ready).toBe(true);
    const pages = await top(s, { ...q, by: "page" });
    expect(pages.rows.map((r) => [r.value, r.pageviews])).toEqual([
      ["/", 2],
      ["/pricing", 2],
      ["/docs", 1],
    ]);
    const channels = await top(s, { ...q, by: "channel" });
    expect(channels.rows.map((r) => [r.value, r.visits]).sort()).toEqual([
      ["Email", 1],
      ["Organic search", 1],
    ]);
    const countries = await top(s, { ...q, by: "country" });
    expect(countries.rows.map((r) => [r.value, r.visitors]).sort()).toEqual([
      ["DE", 1],
      ["US", 1],
    ]);
  });

  it("says the tag's status to members of the project", async () => {
    const path = `/api/projects/${site}/connectors/${connectorId}/tag-status`;
    expect(
      (
        await call(
          viewerCookie,
          "GET",
          `/api/projects/${other}/connectors/${connectorId}/tag-status`,
        )
      ).status,
    ).toBe(404);
    await send(pageview("/"), { ip: "192.0.2.50", ua: "curl/8.4.0" });
    await collector.flush();
    const r = await call(viewerCookie, "GET", path);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      siteId,
      scriptUrl: `${base}/p.js`,
      collectUrl: `${base}/api/p`,
      snippet: `<script defer referrerpolicy="no-referrer" src="${base}/p.js" data-site="${siteId}"></script>`,
      lastHitAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      hitsLast24h: 6,
      dropped24h: { bots: 1, domains: 0, optOut: 0, rateLimited: 0, invalid: 0, lost: 0 },
      geo: {
        source: "dbip",
        updatedAt: "2026-12-01T03:00:00.000Z",
        credit: { text: "IP Geolocation by DB-IP", url: "https://db-ip.com" },
      },
      // Every hit came through the trusted proxy (loopback) with X-Forwarded-For.
      proxyWarning: null,
      proxyNote: null,
    });
    // Bot hits are stored tagged as bots: hidden while filterBots is on (default),
    // and combined with human traffic as soon as filterBots is turned off.
    await refreshAnalytics(conn, connectorId, { dir });
    const today = new Date().toISOString().slice(0, 10);
    const q = {
      projectId: site,
      connector: connectorId,
      range: { from: today, to: today },
    };
    const filteredStats = await overview({ db: conn.db, analytics }, q);
    expect(filteredStats.current.pageviews).toBe(5);
    const settingsPath = `/api/projects/${site}/connectors/${connectorId}/settings`;
    expect((await call(adminCookie, "PATCH", settingsPath, { filterBots: false })).status).toBe(
      200,
    );
    const unfilteredStats = await overview({ db: conn.db, analytics }, q);
    expect(unfilteredStats.current.pageviews).toBe(6);
    expect(unfilteredStats.current.visitors).toBe((filteredStats.current.visitors ?? 0) + 1);
    const combinedStatus = await call(viewerCookie, "GET", path);
    expect(combinedStatus.json).toMatchObject({
      hitsLast24h: 7,
      dropped24h: { bots: 0 },
    });
    expect((await call(adminCookie, "PATCH", settingsPath, { filterBots: true })).status).toBe(200);
    expect((await overview({ db: conn.db, analytics }, q)).current.pageviews).toBe(5);
    expect(GEO_CREDITS.dbip).toEqual(r.json.geo.credit);
    // Not a tag: no tag status.
    const umami = await conn.db
      .insert(schema.connectors)
      .values({ type: "umami", name: "Umami", sourceKey: "u|1" })
      .returning();
    await conn.db
      .insert(schema.projectConnectors)
      .values({ projectId: site, connectorId: umami[0]?.id as string });
    expect(
      (
        await call(
          viewerCookie,
          "GET",
          `/api/projects/${site}/connectors/${umami[0]?.id}/tag-status`,
        )
      ).status,
    ).toBe(400);
  });

  it("checks the tag's site for members, each page at most once every 10 seconds", async () => {
    const path = `/api/projects/${site}/connectors/${connectorId}/tag-check`;
    // Not a member of the project (as tag-status): 404, nothing opened.
    expect(
      (
        await call(
          viewerCookie,
          "POST",
          `/api/projects/${other}/connectors/${connectorId}/tag-check`,
        )
      ).status,
    ).toBe(404);
    // The page to check must be http(s) on the tag's hostnames.
    for (const body of [
      { url: "https://other.example/" },
      { url: "ftp://example.com/" },
      { url: "not an address" },
      { url: 5 },
      { page: "https://example.com/" },
    ]) {
      const r = await call(viewerCookie, "POST", path, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error).toEqual(expect.any(String));
    }
    expect(siteHits).toBe(0);
    sitePage = `<html><head><script defer src="${base}/p.js" data-site="${siteId}"></script></head></html>`;
    const first = await call(viewerCookie, "POST", path);
    expect(first.status).toBe(200);
    expect(first.json).toEqual({
      checkedAt: "2026-12-07T12:00:00.000Z",
      url: "https://example.com/",
      domain: "example.com",
      cached: false,
      result: "ok",
      message: expect.stringMatching(/^The script is on example\.com and set up correctly/),
      detail: { status: 200 },
    });
    expect(siteHits).toBe(1);
    // Within 10 seconds: the same page's answer again, without opening it.
    sitePage = "<html><head></head></html>";
    checkNow = new Date("2026-12-07T12:00:09.000Z");
    const again = await call(viewerCookie, "POST", path);
    expect(again.json).toEqual({ ...first.json, cached: true });
    expect(siteHits).toBe(1);
    // Another page is opened, not answered with the first page's result.
    const elsewhere = await call(viewerCookie, "POST", path, { url: "https://www.example.com/x" });
    expect(elsewhere.json).toMatchObject({
      cached: false,
      result: "not_found",
      url: "https://www.example.com/x",
      domain: "www.example.com",
      checkedAt: "2026-12-07T12:00:09.000Z",
    });
    expect(siteHits).toBe(2);
    // After 10 seconds: the first page is checked again.
    checkNow = new Date("2026-12-07T12:00:10.000Z");
    const later = await call(viewerCookie, "POST", path);
    expect(later.json).toMatchObject({
      cached: false,
      result: "not_found",
      checkedAt: "2026-12-07T12:00:10.000Z",
    });
    expect(siteHits).toBe(3);
    // A wrong site ID.
    checkNow = new Date("2026-12-07T12:00:30.000Z");
    sitePage = `<script src="${base}/p.js" data-site="zzzzzzzzzzzzzzzz"></script>`;
    expect((await call(viewerCookie, "POST", path, {})).json).toMatchObject({
      result: "wrong_site_id",
      detail: { foundSiteId: "zzzzzzzzzzzzzzzz" },
    });
    // Not a tag: 400.
    const [umami] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.type, "umami"));
    expect(
      (await call(viewerCookie, "POST", `/api/projects/${site}/connectors/${umami?.id}/tag-check`))
        .status,
    ).toBe(400);
  });

  it("stops counting a tag removed from its project", async () => {
    const removed = await call(
      adminCookie,
      "DELETE",
      `/api/projects/${other}/connectors/${(await conn.db.select().from(schema.connectors).where(sql`type = 'pragnatics' and id <> ${connectorId}`))[0]?.id}`,
    );
    expect(removed.status).toBe(200);
    const [row] = await conn.db
      .select()
      .from(schema.connectors)
      .where(sql`type = 'pragnatics' and id <> ${connectorId}`);
    expect(row?.status).toBe("paused");
  });
});

describe("the receiving end without a database", () => {
  /** A database that only answers the tag list (loadTagSites), counting reads. */
  const stubDb = (rows: () => Json[]) => {
    const reads = { n: 0 };
    const db = {
      select: () => ({
        from: () => ({
          where: async () => {
            reads.n++;
            return rows();
          },
        }),
      }),
    };
    return { db: db as never, reads };
  };
  const siteId = newSiteId();
  const row = {
    id: "00000000-0000-0000-0000-000000000001",
    siteId,
    config: { siteId },
    hostnames: ["example.com"],
    queryAllowlist: [],
  };
  const serve = async (
    db: never,
    options: { trustProxy?: ReturnType<typeof parseTrustProxy>; logs?: string[] } = {},
  ) => {
    const accepted: string[] = [];
    const dropped: string[] = [];
    const collector = {
      accept: async (_site: unknown, hit: { url: URL }) => {
        accepted.push(hit.url.pathname);
      },
      drop: (_id: string, reason: string) => {
        dropped.push(reason);
      },
    } as unknown as TagCollector;
    const handler = createTagHandler({
      db,
      collector,
      scriptPath: "/p.js",
      collectPath: "/api/p",
      script: () => null,
      trustProxy: options.trustProxy,
      log: (m) => options.logs?.push(m),
    });
    const server = createServer((req, res) => {
      void handler.handle(req, res, new URL(req.url ?? "/", "http://x"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/p`;
    const send = (body: Json, headers: Record<string, string> = {}) =>
      fetch(at, {
        method: "POST",
        headers: { "user-agent": CHROME, ...headers },
        body: JSON.stringify({ v: 1, type: "pageview", url: "https://example.com/a", ...body }),
      });
    return {
      send,
      handler,
      accepted,
      dropped,
      close: () => {
        handler.close();
        server.close();
      },
    };
  };

  it("never reads the database for unknown or malformed site IDs", async () => {
    const { db, reads } = stubDb(() => [row]);
    const t = await serve(db);
    try {
      expect((await t.send({ site: siteId })).status).toBe(204);
      expect(reads.n).toBe(1);
      for (let i = 0; i < 50; i++) {
        expect((await t.send({ site: `unknown-site-${i}0000` })).status).toBe(204);
        expect((await t.send({ site: "bad id!" })).status).toBe(204);
      }
      // The list is read again at most every 5 seconds for an unknown ID.
      expect(reads.n).toBe(1);
      expect(t.accepted).toEqual(["/a"]);
    } finally {
      t.close();
    }
  });

  it("keeps counting known sites when the database can't be read", async () => {
    let down = false;
    const { db, reads } = stubDb(() => {
      if (down)
        throw Object.assign(new Error("connect ECONNREFUSED 10.9.9.9:5432"), {
          code: "ECONNREFUSED",
        });
      return [row];
    });
    const logs: string[] = [];
    const t = await serve(db, { logs });
    const realNow = Date.now;
    try {
      expect((await t.send({ site: siteId })).status).toBe(204);
      down = true;
      // 31 seconds later the list is due again, and the read fails.
      const start = realNow();
      Date.now = () => start + 31_000;
      for (let i = 0; i < 5; i++) expect((await t.send({ site: siteId })).status).toBe(204);
      expect(t.accepted).toHaveLength(6);
      expect(reads.n).toBe(2); // tried once, then again only after 5 seconds
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("the ones already known keep counting");
      expect(logs[0]).not.toContain("10.9.9.9");
    } finally {
      Date.now = realNow;
      t.close();
    }
  });

  it("drops a hit whose Origin is another site's, as domains", async () => {
    const { db } = stubDb(() => [row]);
    const t = await serve(db);
    try {
      await t.send({ site: siteId }, { origin: "https://evil.example" });
      await t.send({ site: siteId }, { origin: "https://www.example.com" });
      expect(t.dropped).toEqual(["domains"]);
      expect(t.accepted).toEqual(["/a"]);
    } finally {
      t.close();
    }
  });

  it("warns once when hits come through a proxy that isn't trusted", async () => {
    const { db } = stubDb(() => [row]);
    const logs: string[] = [];
    const t = await serve(db, { logs });
    try {
      // From this machine without any forwarding header: the softer note.
      await t.send({ site: siteId });
      expect(t.handler.proxyStatus()).toEqual({ proxyWarning: null, proxyNote: PROXY_NOTE });
      // With X-Forwarded-For, and PRAGNATICS_TRUST_PROXY=none: the warning, logged once.
      for (const h of [
        { "x-forwarded-for": "198.51.100.7" } as Record<string, string>,
        { "cf-connecting-ip": "198.51.100.8" },
        { forwarded: "for=198.51.100.9" },
      ])
        await t.send({ site: siteId }, h);
      expect(t.handler.proxyStatus()).toEqual({ proxyWarning: PROXY_WARNING, proxyNote: null });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/PRAGNATICS_TRUST_PROXY/);
      expect(logs[0]).not.toMatch(/198\.51|127\.0/);
    } finally {
      t.close();
    }
    // A trusted proxy: neither.
    const trusted = await serve(db, { trustProxy: parseTrustProxy("loopback") });
    try {
      await trusted.send({ site: siteId }, { "x-forwarded-for": "198.51.100.7" });
      expect(trusted.handler.proxyStatus()).toEqual({ proxyWarning: null, proxyNote: null });
    } finally {
      trusted.close();
    }
  });
});
