// Pragnatics' own tag in the worker: the monthly location database download
// (never from the network here: fetch is a stub), the clean-up of salts and
// hour counts, no sync for a tag, and raw retention of its rows.

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  GEO_FILE,
  GEO_INFO,
  GeoLookup,
  newSiteId,
  parseTagHit,
  TagCollector,
  tagConfig,
} from "@pragnatics/core";
import { buildMmdb, cityRecord } from "@pragnatics/core/tag-testing";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DBIP_URL, fileFromTar, MAXMIND_URL, updateGeoDatabase } from "./geo-update.ts";
import { runRawRetention } from "./retention.ts";
import { runDueConnectors } from "./schedule.ts";
import { listConnectors } from "./setup.ts";
import { tagChores, tagSnippet } from "./tag.ts";

const NOW = new Date("2026-12-03T04:00:00Z");
const db = (country: string, type = "DBIP-City-Lite") =>
  buildMmdb({ "203.0.113.0/24": cityRecord(country, "Somewhere") }, { databaseType: type });

/** A one-file ustar archive, as MaxMind's download is. */
function tar(name: string, body: Buffer): Buffer {
  const head = Buffer.alloc(512);
  head.write(name, 0, "utf8");
  head.write("0000644\0", 100);
  head.write("0000000\0", 108);
  head.write("0000000\0", 116);
  head.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  head.write("00000000000\0", 136);
  head.write("        ", 148);
  head.write("0", 156);
  head.write("ustar\0", 257);
  head.write("00", 263);
  let sum = 0;
  for (const b of head) sum += b;
  head.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([head, body, pad, Buffer.alloc(1024)]);
}

/** A fetch that answers from a table of addresses, and records what was asked. */
function fakeFetch(answers: Record<string, () => Response>) {
  const asked: { url: string; auth: string | null; method: string }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input);
    asked.push({
      url: u,
      auth: new Headers(init?.headers).get("authorization"),
      method: init?.method ?? "GET",
    });
    const answer = answers[u];
    return answer ? answer() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { f, asked };
}

describe("location database download", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pragnatics-geo-update-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const dbip = { source: "dbip" as const, dir: "", maxmind: null };

  it("downloads DB-IP Lite (last month's until this month's is out), checks it and swaps it in", async () => {
    const { f, asked } = fakeFetch({
      [DBIP_URL("2026-11")]: () => new Response(gzipSync(db("DE"))),
    });
    const r = await updateGeoDatabase({ settings: { ...dbip, dir }, fetch: f, now: NOW });
    expect(r).toMatchObject({
      status: "updated",
      message: "location database updated (DB-IP Lite 2026-11)",
    });
    expect(asked.map((a) => a.url)).toEqual([DBIP_URL("2026-12"), DBIP_URL("2026-11")]);
    const info = JSON.parse(await readFile(join(dir, GEO_INFO), "utf8"));
    expect(info).toMatchObject({ source: "dbip", updatedAt: NOW.toISOString(), month: "2026-11" });
    const geo = new GeoLookup({ source: "dbip", dir });
    await geo.load();
    expect(geo.lookup("203.0.113.1")?.country).toBe("DE");
    // Last month's file is not this month's: this month's is tried again on
    // a later run, and last month's (installed) is never downloaded again.
    const later = await updateGeoDatabase({
      settings: { ...dbip, dir },
      fetch: f,
      now: new Date("2026-12-03T10:00:00Z"),
    });
    expect(later).toMatchObject({
      status: "waiting",
      message: "DB-IP Lite for 2026-12 is not out yet; 2026-11 stays, tried again in 6 hours",
    });
    expect(asked.map((a) => a.url)).toEqual([
      DBIP_URL("2026-12"),
      DBIP_URL("2026-11"),
      DBIP_URL("2026-12"),
    ]);
    // Within 6 hours: not asked again.
    const soon = await updateGeoDatabase({
      settings: { ...dbip, dir },
      fetch: f,
      now: new Date("2026-12-03T12:00:00Z"),
    });
    expect(soon.status).toBe("waiting");
    expect(asked).toHaveLength(3);
    // December's file is out: it replaces November's.
    const { f: dec, asked: decAsked } = fakeFetch({
      [DBIP_URL("2026-12")]: () => new Response(gzipSync(db("IT"))),
    });
    const out = await updateGeoDatabase({
      settings: { ...dbip, dir },
      fetch: dec,
      now: new Date("2026-12-04T00:00:00Z"),
    });
    expect(out).toMatchObject({
      status: "updated",
      message: "location database updated (DB-IP Lite 2026-12)",
    });
    await geo.load();
    expect(geo.lookup("203.0.113.1")?.country).toBe("IT");
    // Once a month, judged by the file's month: nothing more this month.
    const again = await updateGeoDatabase({
      settings: { ...dbip, dir },
      fetch: dec,
      now: new Date("2026-12-31T23:00:00Z"),
    });
    expect(again.status).toBe("current");
    expect(decAsked).toHaveLength(1);
    // Next month: this month's file.
    const { f: f2 } = fakeFetch({ [DBIP_URL("2027-01")]: () => new Response(gzipSync(db("FR"))) });
    const jan = await updateGeoDatabase({
      settings: { ...dbip, dir },
      fetch: f2,
      now: new Date("2027-01-05T00:00:00Z"),
    });
    expect(jan.status).toBe("updated");
    await geo.load();
    expect(geo.lookup("203.0.113.1")?.country).toBe("FR");
  });

  it("keeps the database there is when a download is broken, and waits 6 hours to try again", async () => {
    await writeFile(join(dir, GEO_FILE), db("DE"));
    const cut = gzipSync(db("NL")).subarray(0, 200);
    const { f, asked } = fakeFetch({ [DBIP_URL("2026-12")]: () => new Response(cut) });
    const r = await updateGeoDatabase({ settings: { ...dbip, dir }, fetch: f, now: NOW });
    expect(r.status).toBe("failed");
    expect(r.message).toMatch(/not a whole gzip file/);
    const geo = new GeoLookup({ source: "dbip", dir });
    await geo.load();
    expect(geo.lookup("203.0.113.1")?.country).toBe("DE");
    const soon = await updateGeoDatabase({
      settings: { ...dbip, dir },
      fetch: f,
      now: new Date(NOW.getTime() + 3_600_000),
    });
    expect(soon.status).toBe("waiting");
    expect(asked).toHaveLength(1);
    // Not a city database: refused too.
    const { f: country } = fakeFetch({
      [DBIP_URL("2026-12")]: () => new Response(gzipSync(db("NL", "DBIP-Country-Lite"))),
    });
    const wrong = await updateGeoDatabase({
      settings: { ...dbip, dir },
      fetch: country,
      now: new Date(NOW.getTime() + 7 * 3_600_000),
    });
    expect(wrong).toMatchObject({ status: "failed" });
    expect(wrong.message).toMatch(/not a city database/);
    await geo.load();
    expect(geo.lookup("203.0.113.1")?.country).toBe("DE");
  });

  it("downloads MaxMind GeoLite with the account, only when it matches MaxMind's SHA-256", async () => {
    const settings = {
      source: "maxmind" as const,
      dir,
      maxmind: { accountId: "12345", licenseKey: "test-licence" },
    };
    const archive = gzipSync(
      tar("GeoLite2-City_20261202/GeoLite2-City.mmdb", db("US", "GeoLite2-City")),
    );
    const sum = createHash("sha256").update(archive).digest("hex");
    const bad = fakeFetch({
      [MAXMIND_URL]: () => new Response(archive),
      [`${MAXMIND_URL}.sha256`]: () =>
        new Response(`${"0".repeat(64)}  GeoLite2-City_20261202.tar.gz\n`),
    });
    const refused = await updateGeoDatabase({ settings, fetch: bad.f, now: NOW });
    expect(refused.status).toBe("failed");
    expect(refused.message).toMatch(/SHA-256/);
    const good = fakeFetch({
      [MAXMIND_URL]: () => new Response(archive),
      [`${MAXMIND_URL}.sha256`]: () => new Response(`${sum}  GeoLite2-City_20261202.tar.gz\n`),
    });
    const r = await updateGeoDatabase({ settings, fetch: good.f, now: NOW, force: true });
    expect(r.status).toBe("updated");
    expect(good.asked[0]?.auth).toBe(
      `Basic ${Buffer.from("12345:test-licence").toString("base64")}`,
    );
    const geo = new GeoLookup({ source: "maxmind", dir });
    await geo.load();
    expect(geo.status().source).toBe("maxmind");
    expect(geo.lookup("203.0.113.1")?.country).toBe("US");
    const locked = fakeFetch({ [MAXMIND_URL]: () => new Response("no", { status: 401 }) });
    const no = await updateGeoDatabase({ settings, fetch: locked.f, now: NOW, force: true });
    expect(no.message).toMatch(/refused the account ID or licence key/);
    expect(no.message).not.toContain("test-licence");
  });

  it("checks MaxMind once a week with HEAD, and downloads only a newer file", async () => {
    const settings = {
      source: "maxmind" as const,
      dir,
      maxmind: { accountId: "12345", licenseKey: "test-licence" },
    };
    const archive = (country: string) =>
      gzipSync(tar("GeoLite2-City_1/GeoLite2-City.mmdb", db(country, "GeoLite2-City")));
    const serve = (body: Buffer, modified: string) =>
      fakeFetch({
        [MAXMIND_URL]: () => new Response(body, { headers: { "last-modified": modified } }),
        [`${MAXMIND_URL}.sha256`]: () =>
          new Response(`${createHash("sha256").update(body).digest("hex")}  x.tar.gz\n`),
      });
    const tue = "Tue, 01 Dec 2026 12:00:00 GMT";
    const first = serve(archive("US"), tue);
    expect((await updateGeoDatabase({ settings, fetch: first.f, now: NOW })).status).toBe(
      "updated",
    );
    expect(first.asked.map((a) => a.method)).toEqual(["HEAD", "GET", "GET"]);
    // Within a week: not asked.
    const quiet = serve(archive("US"), tue);
    const r1 = await updateGeoDatabase({
      settings,
      fetch: quiet.f,
      now: new Date("2026-12-08T03:00:00Z"),
    });
    expect(r1.status).toBe("current");
    expect(quiet.asked).toHaveLength(0);
    // A week later, the same file: one HEAD request, no download.
    const same = serve(archive("US"), tue);
    const r2 = await updateGeoDatabase({
      settings,
      fetch: same.f,
      now: new Date("2026-12-10T05:00:00Z"),
    });
    expect(r2.status).toBe("current");
    expect(same.asked.map((a) => a.method)).toEqual(["HEAD"]);
    // The next check is a week after that one.
    const r3 = await updateGeoDatabase({
      settings,
      fetch: same.f,
      now: new Date("2026-12-16T05:00:00Z"),
    });
    expect(r3.status).toBe("current");
    expect(same.asked).toHaveLength(1);
    // A newer file: downloaded.
    const newer = serve(archive("CA"), "Fri, 18 Dec 2026 12:00:00 GMT");
    const r4 = await updateGeoDatabase({
      settings,
      fetch: newer.f,
      now: new Date("2026-12-18T06:00:00Z"),
    });
    expect(r4.status).toBe("updated");
    expect(newer.asked.map((a) => a.method)).toEqual(["HEAD", "GET", "GET"]);
    const geo = new GeoLookup({ source: "maxmind", dir });
    await geo.load();
    expect(geo.lookup("203.0.113.1")?.country).toBe("CA");
  });

  it("does nothing when lookups are off, and reads a file out of a tar archive", async () => {
    const { f, asked } = fakeFetch({});
    expect(
      (await updateGeoDatabase({ settings: { source: "none", dir, maxmind: null }, fetch: f }))
        .status,
    ).toBe("skipped");
    expect(asked).toHaveLength(0);
    const body = Buffer.from("x".repeat(600));
    const t = Buffer.concat([
      tar("a/other.txt", Buffer.from("no")).subarray(0, 1024),
      tar("a/GeoLite2-City.mmdb", body),
    ]);
    expect(fileFromTar(t, "GeoLite2-City.mmdb")?.toString()).toBe(body.toString());
    expect(fileFromTar(t, "missing.mmdb")).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("the tag in the worker", () => {
  let conn: ReturnType<typeof createDb>;
  beforeAll(() => {
    conn = createDb(url as string, { max: 4 });
  });
  afterAll(async () => {
    await conn?.close();
  });

  const setUp = async (rawKeepMonths: number | null = null) => {
    await resetDatabase(conn.db);
    const [project] = await conn.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC", rawKeepMonths })
      .returning();
    if (!project) throw new Error("No project");
    const siteId = newSiteId();
    const c = await addTestConnector(conn.db, project.id, {
      name: "Tag",
      type: "pragnatics",
      sourceKey: siteId,
      config: { siteId },
      hostnames: ["example.com"],
      visitDefinition: "inactivity_30m",
      saltPeriod: "month",
    });
    return {
      projectId: project.id,
      connector: c,
      site: {
        connectorId: c.id,
        config: tagConfig(c.config),
        hostnames: ["example.com"],
        queryAllowlist: [],
      },
    };
  };

  it("never syncs a tag, and lists it as ready with no next sync", async () => {
    const { projectId, connector } = await setUp();
    const all = await runDueConnectors(
      { db: conn.db, sql: conn.sql },
      { trigger: "schedule", deadline: new Date(Date.now() + 10_000), secretKey: "unused" },
    );
    expect(all).toEqual([]);
    const one = await runDueConnectors(
      { db: conn.db, sql: conn.sql },
      {
        trigger: "manual",
        deadline: new Date(Date.now() + 10_000),
        secretKey: "unused",
        connectorId: connector.id,
      },
    );
    expect(one[0]?.outcome).toEqual({
      status: "skipped",
      reason: "Pragnatics' own tag has no sync: its hits are counted as they arrive",
    });
    expect(await conn.db.$count(schema.syncRuns)).toBe(0);
    const [item] = await listConnectors(conn.db, projectId);
    expect(item).toMatchObject({
      type: "pragnatics",
      status: "ok",
      firstSync: null,
      schedule: { nextAt: null },
      label: `Site ID ${connector.config.siteId}`,
    });
  });

  it("deletes expired salts and old hour counts", async () => {
    const { connector } = await setUp();
    await conn.db.insert(schema.tagSalts).values([
      { connectorId: connector.id, period: "month:2026-11-01", salt: "old" },
      { connectorId: connector.id, period: "month:2026-12-01", salt: "now" },
    ]);
    await conn.db.insert(schema.tagHitCounts).values([
      { connectorId: connector.id, hour: new Date("2026-11-20T00:00:00Z"), kept: 5 },
      { connectorId: connector.id, hour: new Date("2026-12-02T00:00:00Z"), kept: 7 },
    ]);
    expect(await tagChores(conn.db, NOW)).toEqual({ salts: 1 });
    expect((await conn.db.select().from(schema.tagSalts)).map((s) => s.period)).toEqual([
      "month:2026-12-01",
    ]);
    expect((await conn.db.select().from(schema.tagHitCounts)).map((c) => c.kept)).toEqual([7]);
  });

  it("saves and removes a tag's old raw rows like Umami's", async () => {
    const { connector, site } = await setUp(3);
    let clock = new Date("2026-07-10T10:00:00Z");
    const collector = new TagCollector({ db: conn.db, now: () => clock });
    const view = (path: string) =>
      parseTagHit(
        JSON.stringify({
          v: 1,
          site: "x".repeat(12),
          type: "pageview",
          url: `https://example.com${path}`,
        }),
      );
    const visitor = {
      ip: "203.0.113.5",
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0",
    };
    await collector.accept(site, view("/old"), visitor);
    clock = new Date("2026-12-02T10:00:00Z");
    await collector.accept(site, view("/new"), visitor);
    await collector.stop();
    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now: NOW },
    );
    expect(done).toEqual([
      {
        id: connector.id,
        name: "Tag",
        saved: ["2026-07", "2026-08"],
        removed: { pageviews: 1, events: 0, visits: 1 },
        more: false,
      },
    ]);
    const saved = await conn.db.execute<{ date: string; pageviews: number }>(
      sql`select date::text, pageviews from totals_days where connector_id = ${connector.id}`,
    );
    expect(saved).toEqual([{ date: "2026-07-10", pageviews: 1 }]);
    expect(await conn.db.$count(schema.pageviews)).toBe(1);
  }, 30_000);
});

describe("the snippet", () => {
  it("names the receiving address only when it isn't the script's default", () => {
    expect(
      tagSnippet("https://stats.example.com/p.js", "abc", "https://stats.example.com/api/p"),
    ).toBe(
      '<script defer referrerpolicy="no-referrer" src="https://stats.example.com/p.js" data-site="abc"></script>',
    );
    expect(
      tagSnippet("https://stats.example.com/p.js", "abc", "https://stats.example.com/api/collect"),
    ).toBe(
      '<script defer referrerpolicy="no-referrer" src="https://stats.example.com/p.js" data-site="abc" data-api="https://stats.example.com/api/collect"></script>',
    );
  });
  it("omits click IDs from the kept parameters of existing settings", () => {
    expect(
      tagSnippet("https://stats.example.com/p.js", "abc", undefined, ["gclid", "id", "FBCLID"]),
    ).toContain('data-keep-params="id"');
  });
  it("lists the project's kept query parameters in data-keep-params, only when there are some", () => {
    const own = "https://stats.example.com/api/p";
    expect(tagSnippet("https://stats.example.com/p.js", "abc", own, [])).toBe(
      '<script defer referrerpolicy="no-referrer" src="https://stats.example.com/p.js" data-site="abc"></script>',
    );
    expect(tagSnippet("https://stats.example.com/p.js", "abc", own, ["id", "page"])).toBe(
      '<script defer referrerpolicy="no-referrer" src="https://stats.example.com/p.js" data-site="abc" data-keep-params="id,page"></script>',
    );
    // A comma or % in a name is encoded for the script; quotes and < > are escaped for HTML.
    expect(tagSnippet("https://stats.example.com/p.js", "abc", own, ["a,b", "50%", 'x"<y>'])).toBe(
      '<script defer referrerpolicy="no-referrer" src="https://stats.example.com/p.js" data-site="abc" data-keep-params="a%2Cb,50%25,x&quot;&lt;y&gt;"></script>',
    );
  });
});
