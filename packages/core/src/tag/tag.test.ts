import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MAX_WAITING, pageParts, TAG_CLICK_IDS, TagCollector, type TagSite } from "./collector.ts";
import { checkTagSettings, filtersBots, newSiteId, SITE_ID, tagConfig } from "./config.ts";
import { detectClient, isBotAgent } from "./detect.ts";
import { GEO_CREDITS, GEO_FILE, GEO_INFO, GeoLookup, readGeoSettings } from "./geo.ts";
import { parseTagHit, TAG_LIMITS, type TagHit, TagHitInvalid, tagHitSite } from "./hit.ts";
import { limitedLog, shortError } from "./log-limit.ts";
import { buildMmdb, cityRecord } from "./mmdb-fixture.ts";
import { deleteExpiredSalts, periodSalt, saltPeriodKey, visitorHash } from "./visitor.ts";

const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

const hit = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 1,
    site: "abcdefghijkl",
    type: "pageview",
    url: "https://example.com/a",
    ...extra,
  });

const invalid = (body: string) => {
  try {
    parseTagHit(body);
  } catch (error) {
    if (error instanceof TagHitInvalid) return { status: error.status, message: error.message };
    throw error;
  }
  return null;
};

describe("tag hits", () => {
  it("keeps campaign kinds but no click ID values from old tags", () => {
    for (const key of TAG_CLICK_IDS) {
      const parts = pageParts(
        new URL(`https://example.com/?${key}=raw&${key}=again&GCLID=another&id=8&utm_source=news`),
        [key, "GCLID", "id"],
      );
      expect(parts.query).toBe("id=8&utm_source=news");
      expect(parts.campaign?.clickIds).toEqual([key]);
    }
  });
  it("reads a pageview with every optional field", () => {
    const h = parseTagHit(
      hit({
        title: "Home",
        referrer: "https://www.search.example/q",
        screen: "1440x900",
        lang: "en-US",
        extra: "ignored",
      }),
    );
    expect(h).toMatchObject({
      site: "abcdefghijkl",
      type: "pageview",
      title: "Home",
      screen: "1440x900",
      lang: "en-US",
      name: null,
      props: [],
    });
    expect(h.url.href).toBe("https://example.com/a");
    expect(h.referrer?.hostname).toBe("www.search.example");
  });

  it("reads an event with its properties", () => {
    const h = parseTagHit(
      hit({ type: "event", name: " signup ", props: { plan: "pro", seats: 3, trial: false } }),
    );
    expect(h.name).toBe("signup");
    expect(h.props).toEqual([
      ["plan", "pro"],
      ["seats", 3],
      ["trial", false],
    ]);
  });

  it("answers 400 for each broken field", () => {
    for (const body of [
      "not json",
      "[]",
      hit({ v: 2 }),
      hit({ site: "" }),
      hit({ site: "x".repeat(65) }),
      hit({ type: "click" }),
      hit({ url: "/relative" }),
      hit({ url: "ftp://example.com/" }),
      hit({ title: 5 }),
      hit({ type: "event" }),
      hit({ type: "event", name: "x".repeat(51) }),
      hit({ type: "event", name: "a", props: [1] }),
      hit({ type: "event", name: "a", props: { k: { nested: 1 } } }),
      hit({ type: "event", name: "a", props: { k: Number.NaN } }),
    ])
      expect(invalid(body)?.status, body).toBe(400);
  });

  it("enforces every limit: 30 properties, 50-character keys, 500-character values, 16 KB", () => {
    expect(TAG_LIMITS).toMatchObject({
      bodyBytes: 16_384,
      props: 30,
      propKey: 50,
      propValue: 500,
      eventName: 50,
      title: 500,
      url: 2000,
    });
    const props = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
    expect(invalid(hit({ type: "event", name: "a", props: props(30) }))).toBeNull();
    expect(invalid(hit({ type: "event", name: "a", props: props(31) }))?.status).toBe(400);
    expect(invalid(hit({ type: "event", name: "a", props: { ["k".repeat(50)]: 1 } }))).toBeNull();
    expect(invalid(hit({ type: "event", name: "a", props: { ["k".repeat(51)]: 1 } }))?.status).toBe(
      400,
    );
    expect(invalid(hit({ type: "event", name: "a", props: { k: "v".repeat(500) } }))).toBeNull();
    expect(invalid(hit({ type: "event", name: "a", props: { k: "v".repeat(501) } }))?.status).toBe(
      400,
    );
    const pad = (target: number) => {
      const base = hit({ title: "" });
      return hit({ title: "t".repeat(target - base.length) });
    };
    expect(Buffer.byteLength(pad(TAG_LIMITS.bodyBytes))).toBe(16_384);
    expect(invalid(pad(TAG_LIMITS.bodyBytes))).toBeNull();
    expect(invalid(pad(TAG_LIMITS.bodyBytes + 1))?.status).toBe(413);
  });

  it("limits url and referrer to 2,000 characters, checked before they are parsed", () => {
    const address = (n: number) => {
      const base = "https://example.com/";
      return base + "a".repeat(n - base.length);
    };
    expect(parseTagHit(hit({ url: address(2000) })).url.href).toHaveLength(2000);
    expect(invalid(hit({ url: address(2001) }))).toEqual({
      status: 400,
      message: '"url" can be at most 2000 characters',
    });
    // Spaces new URL would turn into %20 (longer) count as sent.
    expect(invalid(hit({ url: `https://example.com/${" ".repeat(1970)}x` }))).toBeNull();
    // A referrer over the limit is left out; the hit counts.
    expect(parseTagHit(hit({ referrer: address(2000) })).referrer?.href).toHaveLength(2000);
    expect(parseTagHit(hit({ referrer: address(2001) })).referrer).toBeNull();
    // The title is still cut, not refused.
    expect(parseTagHit(hit({ title: "t".repeat(2500) })).title).toHaveLength(500);
  });

  it("gives an event no referrer", () => {
    const h = parseTagHit(hit({ type: "event", name: "a", referrer: "https://other.example/" }));
    expect(h.referrer).toBeNull();
    expect(parseTagHit(hit({ referrer: "https://other.example/" })).referrer?.hostname).toBe(
      "other.example",
    );
  });

  it("removes NUL and other control characters from every text field", () => {
    const nul = "\u0000";
    const h = parseTagHit(
      hit({
        url: `https://example.com/a${nul}b?q=${nul}`,
        title: `Ti${nul}tle\u0007\tand\nlines`,
        referrer: `https://other.example/${nul}x`,
        lang: `en${nul}-US`,
      }),
    );
    expect(h.url.href).not.toContain("\u0000");
    expect(h.url.pathname).toBe("/ab");
    expect(h.title).toBe("Title\tand\nlines");
    expect(h.referrer?.pathname).toBe("/x");
    expect(h.lang).toBe("en-US");
    const e = parseTagHit(
      hit({
        type: "event",
        name: `sign${nul}up`,
        props: { [`pl${nul}an`]: `p${nul}ro\u001f`, [`n${nul}`]: 3 },
      }),
    );
    expect(e.name).toBe("signup");
    expect(e.props).toEqual([
      ["plan", "pro"],
      ["n", 3],
    ]);
    // Only control characters: as if the field weren't sent.
    expect(parseTagHit(hit({ title: nul })).title).toBeNull();
    expect(invalid(hit({ type: "event", name: nul }))?.status).toBe(400);
    // A key of only control characters is left out; the event is kept.
    expect(parseTagHit(hit({ type: "event", name: "a", props: { [nul]: 1, b: 2 } })).props).toEqual(
      [["b", 2]],
    );
    // Two keys that become one: the later wins, as in JSON.
    expect(
      parseTagHit(hit({ type: "event", name: "a", props: { k: 1, [`k${nul}`]: 2 } })).props,
    ).toEqual([["k", 2]]);
  });

  it("leaves out odd optional fields instead of refusing the hit", () => {
    const h = parseTagHit(
      hit({
        screen: "big",
        lang: "not a language!",
        referrer: "javascript:alert(1)",
        title: "x".repeat(900),
      }),
    );
    expect(h.screen).toBeNull();
    expect(h.lang).toBeNull();
    expect(h.referrer).toBeNull();
    expect(h.title).toHaveLength(TAG_LIMITS.title);
    // Name and properties belong to events only.
    expect(parseTagHit(hit({ name: "x", props: { a: 1 } }))).toMatchObject({
      name: null,
      props: [],
    });
  });

  it("finds the site of a body without checking the rest", () => {
    expect(tagHitSite(hit({ v: 9 }))).toBe("abcdefghijkl");
    expect(tagHitSite("{")).toBeNull();
    // An engagement ping is never counted, so it has no site to count on.
    expect(tagHitSite(hit({ type: "engage" }))).toBeNull();
  });

  it("reads an engagement ping and checks its visible time", () => {
    const h = parseTagHit(
      hit({
        type: "engage",
        engagedMs: 10_000,
        screen: "1440x900",
        lang: "en-US",
        referrer: "https://other.example/",
        name: "x",
        props: { a: 1 },
      }),
    );
    expect(h).toMatchObject({
      type: "engage",
      engagedMs: 10_000,
      screen: "1440x900",
      lang: "en-US",
      referrer: null,
      name: null,
      props: [],
    });
    expect(parseTagHit(hit({ type: "engage", engagedMs: 1 })).engagedMs).toBe(1);
    expect(parseTagHit(hit({ type: "engage", engagedMs: TAG_LIMITS.engagedMs })).engagedMs).toBe(
      1_800_000,
    );
    for (const engagedMs of [undefined, null, 0, -5, 1.5, "10000", TAG_LIMITS.engagedMs + 1, 1e300])
      expect(invalid(hit({ type: "engage", engagedMs }))).toEqual({
        status: 400,
        message: '"engagedMs" must be a whole number of milliseconds from 1 to 1800000',
      });
    // Other hits carry none.
    expect(parseTagHit(hit({ engagedMs: 5000 })).engagedMs).toBeNull();
    expect(invalid(hit({ type: "ping" }))?.message).toBe(
      '"type" must be "pageview", "event" or "engage"',
    );
  });
});

describe("tag settings", () => {
  it("makes 16-character URL-safe site IDs and fills defaults", () => {
    const id = newSiteId();
    expect(id).toMatch(SITE_ID);
    expect(id).toHaveLength(16);
    expect(newSiteId()).not.toBe(id);
    expect(tagConfig({ siteId: id })).toEqual({
      siteId: id,
      saltPeriod: "monthly",
      filterBots: true,
      respectDnt: false,
      respectGpc: false,
    });
    expect(filtersBots({ type: "pragnatics", config: {} })).toBe(true);
    expect(filtersBots({ type: "pragnatics", config: { filterBots: true } })).toBe(true);
    expect(filtersBots({ type: "pragnatics", config: { filterBots: false } })).toBe(false);
    expect(filtersBots({ type: "umami", config: {} })).toBe(false);
  });

  it("refuses wrong values", () => {
    expect(() => checkTagSettings({ saltPeriod: "hourly" })).toThrow(/saltPeriod/);
    expect(() => checkTagSettings({ filterBots: "no" })).toThrow(/filterBots/);
    expect(() => checkTagSettings({ respectDnt: "yes" })).toThrow(/respectDnt/);
    expect(() => tagConfig({ siteId: "short" })).toThrow(/siteId/);
    expect(checkTagSettings({ saltPeriod: "never", filterBots: false, respectGpc: true })).toEqual({
      saltPeriod: "never",
      filterBots: false,
      respectGpc: true,
    });
  });
});

describe("browser, OS, device and bots", () => {
  it("names browsers and systems as Umami does, and finds the device", () => {
    expect(detectClient(CHROME, "1440x900")).toEqual({
      browser: "chrome",
      os: "Mac OS",
      device: "laptop",
    });
    expect(detectClient(CHROME, "2560x1440").device).toBe("desktop");
    expect(detectClient(CHROME, null).device).toBe("desktop");
    expect(detectClient(IPHONE, "390x844")).toEqual({
      browser: "ios",
      os: "iOS",
      device: "mobile",
    });
    expect(
      detectClient(
        "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        null,
      ).device,
    ).toBe("tablet");
  });

  it("recognises bots, and no user agent at all", () => {
    expect(
      isBotAgent("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"),
    ).toBe(true);
    expect(isBotAgent("curl/8.4.0")).toBe(true);
    expect(isBotAgent("")).toBe(true);
    expect(isBotAgent(undefined)).toBe(true);
    expect(isBotAgent(CHROME)).toBe(false);
    expect(isBotAgent(IPHONE)).toBe(false);
  });
});

describe("visitor IDs", () => {
  it("names salt periods in UTC", () => {
    const at = new Date("2026-12-09T23:30:00Z"); // a Wednesday
    expect(saltPeriodKey("daily", at)).toBe("day:2026-12-09");
    expect(saltPeriodKey("weekly", at)).toBe("week:2026-12-07");
    expect(saltPeriodKey("weekly", new Date("2026-12-07T00:00:00Z"))).toBe("week:2026-12-07");
    expect(saltPeriodKey("weekly", new Date("2026-12-06T23:59:59Z"))).toBe("week:2026-11-30");
    expect(saltPeriodKey("monthly", at)).toBe("month:2026-12-01");
    expect(saltPeriodKey("never", at)).toBe("never");
  });

  it("hashes the connector, address, user agent and salt one way", () => {
    const a = visitorHash("c1", "203.0.113.5", CHROME, "salt");
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(visitorHash("c1", "203.0.113.5", CHROME, "salt")).toBe(a);
    expect(visitorHash("c2", "203.0.113.5", CHROME, "salt")).not.toBe(a);
    expect(visitorHash("c1", "203.0.113.6", CHROME, "salt")).not.toBe(a);
    expect(visitorHash("c1", "203.0.113.5", IPHONE, "salt")).not.toBe(a);
    expect(visitorHash("c1", "203.0.113.5", CHROME, "other")).not.toBe(a);
    expect(a).not.toContain("203");
  });
});

describe("location database", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pragnatics-geo-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads the settings: DB-IP by default, MaxMind with an account, none when asked", () => {
    expect(readGeoSettings({ PRAGNATICS_GEO_DIR: "/g" })).toEqual({
      source: "dbip",
      dir: "/g",
      maxmind: null,
    });
    expect(
      readGeoSettings({ PRAGNATICS_MAXMIND_ACCOUNT_ID: "1", PRAGNATICS_MAXMIND_LICENSE_KEY: "k" })
        .source,
    ).toBe("maxmind");
    expect(
      readGeoSettings({
        PRAGNATICS_GEO_DB: "dbip",
        PRAGNATICS_MAXMIND_ACCOUNT_ID: "1",
        PRAGNATICS_MAXMIND_LICENSE_KEY: "k",
      }).source,
    ).toBe("dbip");
    expect(readGeoSettings({ PRAGNATICS_GEO_DB: "none" }).source).toBe("none");
    expect(() => readGeoSettings({ PRAGNATICS_GEO_DB: "maxmind" })).toThrow(
      /PRAGNATICS_MAXMIND_ACCOUNT_ID/,
    );
    expect(() => readGeoSettings({ PRAGNATICS_GEO_DB: "ipinfo" })).toThrow(/PRAGNATICS_GEO_DB/);
    expect(() => readGeoSettings({ PRAGNATICS_MAXMIND_ACCOUNT_ID: "1" })).toThrow(/both/);
  });

  it("answers country, region and city from the file, and says where they come from", async () => {
    const empty = new GeoLookup({ source: "dbip", dir });
    await empty.load();
    expect(empty.lookup("203.0.113.9")).toBeNull();
    expect(empty.status()).toEqual({ source: "none", updatedAt: null, credit: null });

    await writeFile(
      join(dir, GEO_FILE),
      buildMmdb({
        "203.0.113.0/24": cityRecord("DE", "Berlin", { name: "Land Berlin" }),
        "198.51.100.0/24": cityRecord("US", "Austin", { code: "TX", name: "Texas" }),
        "2001:db8::/32": cityRecord("FR", "Paris"),
      }),
    );
    await writeFile(
      join(dir, GEO_INFO),
      JSON.stringify({
        source: "dbip",
        updatedAt: "2026-12-01T03:00:00.000Z",
        builtAt: "2026-12-01T00:00:00.000Z",
        month: "2026-12",
      }),
    );
    const geo = new GeoLookup({ source: "dbip", dir });
    await geo.load();
    expect(geo.lookup("203.0.113.9")).toEqual({
      country: "DE",
      region: "Land Berlin",
      city: "Berlin",
    });
    expect(geo.lookup("198.51.100.200")).toEqual({
      country: "US",
      region: "US-TX",
      city: "Austin",
    });
    expect(geo.lookup("2001:db8::1")).toEqual({ country: "FR", region: null, city: "Paris" });
    expect(geo.lookup("192.0.2.1")).toBeNull();
    expect(geo.lookup("not an address")).toBeNull();
    expect(geo.status()).toEqual({
      source: "dbip",
      updatedAt: "2026-12-01T03:00:00.000Z",
      credit: GEO_CREDITS.dbip,
    });

    // PRAGNATICS_GEO_DB=none: no lookups even with a file there.
    const off = new GeoLookup({ source: "none", dir });
    await off.load();
    expect(off.lookup("203.0.113.9")).toBeNull();
    expect(off.status().source).toBe("none");
  });

  it("notices a new file swapped in, and a file that is gone", async () => {
    const geo = new GeoLookup({ source: "dbip", dir }, { checkEveryMs: 0 });
    await geo.load();
    expect(geo.lookup("203.0.113.9")?.country).toBe("DE");
    const tmp = join(dir, "next.tmp");
    await writeFile(
      tmp,
      buildMmdb(
        { "203.0.113.0/24": cityRecord("NL", "Amsterdam") },
        { databaseType: "GeoLite2-City" },
      ),
    );
    // A new mtime, as a fresh download has.
    await new Promise((r) => setTimeout(r, 20));
    await rename(tmp, join(dir, GEO_FILE));
    await geo.load();
    expect(geo.lookup("203.0.113.9")?.country).toBe("NL");
    await rm(join(dir, GEO_FILE));
    await geo.load();
    expect(geo.lookup("203.0.113.9")).toBeNull();
    expect(geo.status().source).toBe("none");
  });
});

describe("limited logs", () => {
  it("writes each kind of line once a minute, with a count of the ones left out", () => {
    let t = 0;
    const lines: string[] = [];
    const log = limitedLog(
      (m) => lines.push(m),
      60_000,
      () => t,
    );
    log("a", "one");
    log("a", "two");
    log("b", "other");
    t = 30_000;
    log("a", "three");
    t = 61_000;
    log("a", "four");
    expect(lines).toEqual([
      "one",
      "other",
      "four (2 more like this since 1970-01-01T00:00:00.000Z)",
    ]);
  });

  it("describes an error without its query or values", () => {
    const query = Object.assign(new Error('Failed query: insert into "pageviews" params: secret'), {
      name: "DrizzleQueryError",
      cause: Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), {
        name: "PostgresError",
        code: "22021",
      }),
    });
    expect(shortError(query)).toBe(
      'database error: invalid byte sequence for encoding "UTF8": 0x00',
    );
    expect(shortError(Object.assign(new Error("connect 10.0.0.1"), { code: "ECONNREFUSED" }))).toBe(
      "connection error (ECONNREFUSED)",
    );
    expect(MAX_WAITING).toBe(50_000);
  });
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("tag salts and the collector", () => {
  let conn: ReturnType<typeof createDb>;
  let site: TagSite;
  let other: TagSite;
  let clock: Date;
  const now = () => clock;

  beforeAll(() => {
    conn = createDb(url as string);
  });
  afterAll(async () => {
    await conn.close();
  });

  const makeSite = async (projectId: string, name: string, period = "monthly" as const) => {
    const siteId = newSiteId();
    const c = await addTestConnector(conn.db, projectId, {
      name,
      type: "pragnatics",
      sourceKey: siteId,
      config: { siteId, saltPeriod: period },
      hostnames: ["example.com"],
      visitDefinition: "inactivity_30m",
    });
    return {
      connectorId: c.id,
      config: tagConfig(c.config),
      hostnames: ["example.com"],
      queryAllowlist: ["id"],
    } satisfies TagSite;
  };

  beforeEach(async () => {
    await resetDatabase(conn.db);
    const [project] = await conn.db.insert(schema.projects).values({ name: "Site" }).returning();
    if (!project) throw new Error("No project");
    site = await makeSite(project.id, "Tag");
    const [second] = await conn.db.insert(schema.projects).values({ name: "Other" }).returning();
    if (!second) throw new Error("No project");
    other = await makeSite(second.id, "Tag 2");
    clock = new Date("2026-12-07T10:00:00Z");
  });

  const pageview = (path: string, extra: Record<string, unknown> = {}) =>
    parseTagHit(hit({ site: "x".repeat(12), url: `https://example.com${path}`, ...extra }));
  const visitor = { ip: "203.0.113.5", userAgent: CHROME };

  it("keeps one salt per connector and period, and deletes expired ones", async () => {
    const { db } = conn;
    const a = await periodSalt(db, site.connectorId, "month:2026-12-01");
    expect(await periodSalt(db, site.connectorId, "month:2026-12-01")).toBe(a);
    const b = await periodSalt(db, other.connectorId, "month:2026-12-01");
    expect(b).not.toBe(a);
    // A new period: a new salt, and the old one is gone at once.
    const c = await periodSalt(db, site.connectorId, "month:2027-01-01");
    expect(c).not.toBe(a);
    const rows = await db
      .select()
      .from(schema.tagSalts)
      .where(eq(schema.tagSalts.connectorId, site.connectorId));
    expect(rows.map((r) => r.period)).toEqual(["month:2027-01-01"]);
    // The worker's clean-up: other's December salt expires in January.
    expect(await deleteExpiredSalts(db, new Date("2027-01-02T00:00:00Z"))).toBe(1);
    expect(await db.$count(schema.tagSalts)).toBe(1);
  });

  it("never deletes the salt of a later period (a process whose clock runs ahead)", async () => {
    const { db } = conn;
    const next = await periodSalt(db, site.connectorId, "month:2027-01-01");
    // A process still in December makes December's salt: January's stays.
    await periodSalt(db, site.connectorId, "month:2026-12-01");
    expect(await deleteExpiredSalts(db, new Date("2026-12-31T23:59:00Z"))).toBe(0);
    const periods = (await db.select().from(schema.tagSalts)).map((r) => r.period).sort();
    expect(periods).toEqual(["month:2026-12-01", "month:2027-01-01"]);
    expect(await periodSalt(db, site.connectorId, "month:2027-01-01")).toBe(next);
    // In January, December's salt goes; so does another kind of period (the
    // setting changed), whatever its date.
    await db
      .insert(schema.tagSalts)
      .values({ connectorId: site.connectorId, period: "day:2027-02-01", salt: "x" });
    expect(await deleteExpiredSalts(db, new Date("2027-01-02T00:00:00Z"))).toBe(2);
    expect((await db.select().from(schema.tagSalts)).map((r) => r.period).sort()).toEqual([
      "month:2027-01-01",
    ]);
  });

  it("gives a visitor one ID within a period, a new one in the next, and another on each connector", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    await collector.accept(site, pageview("/a"), visitor);
    clock = new Date("2026-12-31T23:00:00Z");
    await collector.accept(site, pageview("/b"), visitor);
    await collector.accept(other, pageview("/a"), visitor);
    clock = new Date("2027-01-01T00:10:00Z");
    await collector.accept(site, pageview("/c"), visitor);
    await collector.flush();
    const ids = await conn.db.execute<{ path: string; connector: string; visitor: string }>(sql`
      select p.url_path as path, p.connector_id::text as connector, v.source_visitor_id as visitor
      from pageviews p join visitors v on v.id = p.visitor_id order by p.viewed_at, p.connector_id`);
    const of = (path: string, connector: string) =>
      ids.find((r) => r.path === path && r.connector === connector)?.visitor;
    expect(of("/a", site.connectorId)).toBe(of("/b", site.connectorId));
    expect(of("/c", site.connectorId)).not.toBe(of("/a", site.connectorId));
    expect(of("/a", other.connectorId)).not.toBe(of("/a", site.connectorId));
    // The address and user agent are not stored anywhere.
    const dump = JSON.stringify(await conn.db.execute(sql`select * from visitors`));
    expect(dump).not.toContain("203.0.113.5");
    expect(dump).not.toContain("Chrome/131");
    await collector.stop();
  });

  it("splits visits after 30 minutes without activity", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    await collector.accept(site, pageview("/1"), visitor);
    clock = new Date("2026-12-07T10:29:00Z");
    await collector.accept(site, pageview("/2"), visitor);
    clock = new Date("2026-12-07T10:59:01Z"); // 30 minutes and 1 second later
    await collector.accept(site, pageview("/3"), visitor);
    await collector.flush();
    const visits = await conn.db.select().from(schema.visits).orderBy(schema.visits.startedAt);
    expect(visits).toHaveLength(2);
    expect(visits[0]).toMatchObject({
      pageviewCount: 2,
      durationSeconds: 29 * 60,
      entryPageKey: "/1",
      exitPageKey: "/2",
    });
    expect(visits[0]?.startedAt.toISOString()).toBe("2026-12-07T10:00:00.000Z");
    expect(visits[0]?.endedAt.toISOString()).toBe("2026-12-07T10:29:00.000Z");
    expect(visits[1]).toMatchObject({ pageviewCount: 1, entryPageKey: "/3" });
    await collector.stop();
  });

  it("makes one visit of hits that arrive at the same time", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => collector.accept(site, pageview(`/p${i}`), visitor)),
    );
    await collector.flush();
    expect(await conn.db.$count(schema.visits)).toBe(1);
    expect(await conn.db.$count(schema.pageviews)).toBe(20);
    await collector.stop();
  });

  it("keeps the order hits arrived in when they share a millisecond", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    for (const path of ["/first", "/second", "/third"])
      await collector.accept(site, pageview(path), visitor);
    await collector.stop();
    const [v] = await conn.db.select().from(schema.visits);
    expect(v).toMatchObject({ entryPageKey: "/first", exitPageKey: "/third", pageviewCount: 3 });
    const times = await conn.db.execute<{ path: string; at: string }>(
      sql`select url_path as path, to_char(viewed_at at time zone 'UTC', 'HH24:MI:SS.MS') as at from pageviews order by viewed_at`,
    );
    expect(times.map((r) => [r.path, r.at])).toEqual([
      ["/first", "10:00:00.000"],
      ["/second", "10:00:00.001"],
      ["/third", "10:00:00.002"],
    ]);
  });

  it("goes on with a visit stored by an earlier process", async () => {
    const first = new TagCollector({ db: conn.db, now });
    await first.accept(site, pageview("/1"), visitor);
    await first.stop();
    clock = new Date("2026-12-07T10:20:00Z");
    const second = new TagCollector({ db: conn.db, now });
    await second.accept(site, pageview("/2"), visitor);
    await second.stop();
    const [v] = await conn.db.select().from(schema.visits);
    expect(await conn.db.$count(schema.visits)).toBe(1);
    expect(v).toMatchObject({ pageviewCount: 2, durationSeconds: 20 * 60 });
  });

  it("waits in memory until flushed, and stop writes everything", async () => {
    const collector = new TagCollector({ db: conn.db, now, flushMs: 60_000 });
    collector.start();
    await collector.accept(site, pageview("/a"), visitor);
    await collector.accept(
      site,
      parseTagHit(
        hit({
          type: "event",
          name: "signup",
          url: "https://example.com/a",
          props: { plan: "pro", seats: 2, trial: true },
        }),
      ),
      visitor,
    );
    collector.drop(site.connectorId, "bots");
    expect(collector.waitingRows()).toBe(2);
    expect(await conn.db.$count(schema.pageviews)).toBe(0);
    await collector.stop();
    expect(collector.waitingRows()).toBe(0);
    expect(await conn.db.$count(schema.pageviews)).toBe(1);
    expect(await conn.db.$count(schema.events)).toBe(1);
    const props = await conn.db.execute<{ key: string; value_type: string }>(
      sql`select key, value_type from event_properties order by key`,
    );
    expect(props.map((p) => [p.key, p.value_type])).toEqual([
      ["plan", "text"],
      ["seats", "number"],
      ["trial", "boolean"],
    ]);
    const [counts] = await conn.db.select().from(schema.tagHitCounts);
    expect(counts).toMatchObject({ kept: 2, bots: 1, domains: 0 });
    expect(counts?.hour.toISOString()).toBe("2026-12-07T10:00:00.000Z");
  });

  it("keeps only UTM tags and kept parameters of the query, and click IDs as kinds", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    await collector.accept(
      site,
      pageview("/p?email=a%40b.example&id=7&utm_source=news&utm_medium=email&gclid=SECRET", {
        referrer: "https://example.com/before",
      }),
      visitor,
    );
    await collector.stop();
    const [p] = await conn.db.select().from(schema.pageviews);
    expect(p).toMatchObject({
      urlPath: "/p",
      urlQuery: "id=7&utm_source=news&utm_medium=email",
      pageKey: "/p",
      referrerDomain: null,
      sourceCampaign: { utmSource: "news", utmMedium: "email", clickIds: ["gclid"] },
    });
    expect(JSON.stringify(p)).not.toContain("SECRET");
    const [v] = await conn.db.select().from(schema.visits);
    expect(v).toMatchObject({ channel: "Paid", clickIdType: "gclid", utmSource: "news" });
  });

  it("stores the same page and referrer for the tag's cleaned hit as for the full one", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    const full = "/p?site=private.example&id=7&utm_source=news&gclid=SECRET&utm_term=a+b#done";
    // What the tag sends for it with data-keep-params="id" (packages/tracker).
    const cleaned = "/p?id=7&utm_source=news&utm_term=a+b&gclid=1";
    await collector.accept(
      site,
      pageview(full, { referrer: "https://search.example.org/r?q=private#x" }),
      visitor,
    );
    await collector.accept(site, pageview(cleaned, { referrer: "https://search.example.org/r" }), {
      ...visitor,
      ip: "203.0.113.6",
    });
    await collector.stop();
    const rows = await conn.db
      .select({
        urlPath: schema.pageviews.urlPath,
        urlQuery: schema.pageviews.urlQuery,
        pageKey: schema.pageviews.pageKey,
        referrerDomain: schema.pageviews.referrerDomain,
        referrerPath: schema.pageviews.referrerPath,
        sourceCampaign: schema.pageviews.sourceCampaign,
      })
      .from(schema.pageviews);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(rows[1]);
    expect(rows[0]).toMatchObject({
      urlQuery: "id=7&utm_source=news&utm_term=a+b",
      referrerDomain: "search.example.org",
      referrerPath: "/r",
      sourceCampaign: { utmSource: "news", utmTerm: "a b", clickIds: ["gclid"] },
    });
  });

  it("holds a connector's rows while a page re-count holds it, then writes them", async () => {
    const lock = createDb(url as string, { max: 1 });
    try {
      await lock.sql`select pg_advisory_lock(hashtextextended(${`pragnatics-sync:${site.connectorId}`}, 0))`;
      const collector = new TagCollector({ db: conn.db, now });
      await collector.accept(site, pageview("/a"), visitor);
      await collector.accept(other, pageview("/a"), visitor);
      await collector.flush();
      // The other connector is written; this one waits.
      expect(await conn.db.$count(schema.pageviews)).toBe(1);
      expect(collector.waitingRows()).toBe(1);
      await lock.sql`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${site.connectorId}`}, 0))`;
      await collector.flush();
      expect(await conn.db.$count(schema.pageviews)).toBe(2);
      await collector.stop();
    } finally {
      await lock.close();
    }
  });

  it("keeps rows when the database fails, and writes them on the next try", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    await collector.accept(site, pageview("/a"), visitor);
    await conn.db.execute(sql`alter table tag_hit_counts rename to tag_hit_counts_away`);
    await collector.flush();
    expect(collector.waitingRows()).toBe(1);
    await conn.db.execute(sql`alter table tag_hit_counts_away rename to tag_hit_counts`);
    await collector.flush();
    expect(collector.waitingRows()).toBe(0);
    expect(await conn.db.$count(schema.pageviews)).toBe(1);
    const [counts] = await conn.db.select().from(schema.tagHitCounts);
    expect(counts?.kept).toBe(1);
    await collector.stop();
  });

  it("stores a hit with NUL in every text field (removed when it is read)", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    const nul = "\u0000";
    await collector.accept(
      site,
      parseTagHit(
        hit({
          url: `https://example.com/n${nul}ul?id=${nul}1`,
          title: `T${nul}`,
          referrer: `https://other.example/r${nul}`,
          lang: `en${nul}`,
        }),
      ),
      visitor,
    );
    await collector.accept(
      site,
      parseTagHit(
        hit({
          type: "event",
          url: "https://example.com/e",
          name: `n${nul}`,
          props: { [`k${nul}`]: `v${nul}` },
        }),
      ),
      visitor,
    );
    await collector.stop();
    const [p] = await conn.db.select().from(schema.pageviews);
    expect(p).toMatchObject({ urlPath: "/nul", pageTitle: "T", referrerPath: "/r" });
    const [e] = await conn.db.select().from(schema.events);
    expect(e?.name).toBe("n");
    const [prop] = await conn.db.execute<{ key: string; text_value: string }>(
      sql`select key, text_value from event_properties`,
    );
    expect(prop).toMatchObject({ key: "k", text_value: "v" });
  });

  it("writes the good rows of a batch and drops only the rows the database refuses", async () => {
    const logs: string[] = [];
    const collector = new TagCollector({ db: conn.db, now, log: (m) => logs.push(m) });
    // Rows that skipped the hit check (as a future bug might): NUL in a title and a property.
    const bad: TagHit = { ...pageview("/bad"), title: "secret\u0000title" };
    const badEvent: TagHit = {
      ...parseTagHit(hit({ type: "event", name: "e", url: "https://example.com/e" })),
      props: [["k", "secret\u0000value"]],
    };
    for (let i = 0; i < 20; i++)
      await collector.accept(site, pageview(`/ok${i}`), { ...visitor, ip: `198.51.100.${i}` });
    await collector.accept(site, bad, visitor);
    await collector.accept(site, badEvent, visitor);
    for (let i = 0; i < 5; i++)
      await collector.accept(
        site,
        parseTagHit(hit({ type: "event", name: `good${i}`, url: "https://example.com/e" })),
        visitor,
      );
    await collector.accept(other, pageview("/other"), visitor);
    await collector.flush();
    expect(collector.waitingRows()).toBe(0);
    expect(await conn.db.$count(schema.pageviews)).toBe(21);
    expect(await conn.db.$count(schema.events)).toBe(5);
    const counts = await conn.db.select().from(schema.tagHitCounts);
    expect(counts.find((c) => c.connectorId === site.connectorId)).toMatchObject({
      kept: 25,
      invalid: 2,
    });
    expect(counts.find((c) => c.connectorId === other.connectorId)).toMatchObject({
      kept: 1,
      invalid: 0,
    });
    // One short line, without the query or any value.
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("refused 2 of 27 rows");
    expect(logs[0]).not.toMatch(/secret|insert|select|params/i);
    await collector.stop();
  });

  it("reads page rules after taking the connector's lock", async () => {
    const lock = createDb(url as string, { max: 1 });
    try {
      await lock.sql`select pg_advisory_lock(hashtextextended(${`pragnatics-sync:${site.connectorId}`}, 0))`;
      const collector = new TagCollector({ db: conn.db, now });
      await collector.accept(site, pageview("/Mixed"), visitor);
      await collector.flush();
      // The re-count saves new rules before it lets go.
      await conn.db
        .update(schema.connectors)
        .set({ lowercasePaths: true })
        .where(eq(schema.connectors.id, site.connectorId));
      await lock.sql`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${site.connectorId}`}, 0))`;
      await collector.stop();
      const [p] = await conn.db.select().from(schema.pageviews);
      expect(p?.pageKey).toBe("/mixed");
    } finally {
      await lock.close();
    }
  });

  describe("engagement pings", () => {
    const ping = (path: string, engagedMs: number) =>
      parseTagHit(
        hit({ site: "x".repeat(12), type: "engage", url: `https://example.com${path}`, engagedMs }),
      );
    const at = (iso: string) => {
      clock = new Date(iso);
    };
    const visitRows = () =>
      conn.db.execute<{
        duration: number;
        engaged: boolean;
        pageviews: number;
        events: number;
      }>(sql`select duration_seconds as duration, engaged, pageview_count as pageviews,
        event_count as events from visits order by started_at`);
    const pingRows = () =>
      conn.db.execute<{ ms: number; key: string; only: boolean; name: string }>(sql`
        select engagement_ms as ms, page_key as key, engagement_only as only, name
        from events order by occurred_at`);
    const hitCounts = async () => {
      const [c] = await conn.db
        .select({
          kept: sql<number>`coalesce(sum(kept), 0)::int`,
          invalid: sql<number>`coalesce(sum(invalid), 0)::int`,
          lost: sql<number>`coalesce(sum(lost), 0)::int`,
        })
        .from(schema.tagHitCounts);
      return c;
    };

    it("makes a single-page visit of 10 seconds engaged, even when the ping arrives early", async () => {
      const collector = new TagCollector({ db: conn.db, now });
      await collector.accept(site, pageview("/read?id=3&x=1"), visitor);
      // The 10-second ping arrives 9.85 seconds after the pageview (network delay).
      at("2026-12-07T10:00:09.850Z");
      await collector.accept(site, ping("/read?id=3&x=1", 10_000), visitor);
      await collector.stop();
      expect(await visitRows()).toEqual([{ duration: 10, engaged: true, pageviews: 1, events: 0 }]);
      const [view] = await conn.db.select().from(schema.pageviews);
      expect(await pingRows()).toEqual([
        { ms: 10_000, key: view?.pageKey, only: true, name: "page_engagement" },
      ]);
      expect(view?.pageKey).toBe("/read");
      // Stored with the page's kept query, as the pageview is.
      const [row] = await conn.db.select().from(schema.events);
      expect([row?.urlPath, row?.urlQuery]).toEqual([view?.urlPath, view?.urlQuery]);
      expect(view?.urlQuery).toBe("id=3");
      // Pings are not hits: only the pageview is kept.
      expect(await hitCounts()).toEqual({ kept: 1, invalid: 0, lost: 0 });
    });

    it("keeps a 4-second single-page visit a bounce, with its time", async () => {
      const collector = new TagCollector({ db: conn.db, now });
      await collector.accept(site, pageview("/a"), visitor);
      at("2026-12-07T10:00:04Z");
      await collector.accept(site, ping("/a", 4_000), visitor);
      await collector.stop();
      expect(await visitRows()).toEqual([{ duration: 4, engaged: false, pageviews: 1, events: 0 }]);
      expect((await pingRows()).map((r) => r.ms)).toEqual([4_000]);
    });

    it("adds the 10-second ping and the leave ping: 45 seconds", async () => {
      const collector = new TagCollector({ db: conn.db, now });
      await collector.accept(site, pageview("/a"), visitor);
      at("2026-12-07T10:00:10Z");
      await collector.accept(site, ping("/a", 10_000), visitor);
      at("2026-12-07T10:00:45Z");
      await collector.accept(site, ping("/a", 35_000), visitor);
      await collector.stop();
      expect(await visitRows()).toEqual([{ duration: 45, engaged: true, pageviews: 1, events: 0 }]);
      expect((await pingRows()).reduce((n, r) => n + r.ms, 0)).toBe(45_000);
      const [v] = await conn.db.select().from(schema.visits);
      expect(v?.endedAt.toISOString()).toBe("2026-12-07T10:00:45.000Z");
      expect(await hitCounts()).toEqual({ kept: 1, invalid: 0, lost: 0 });
    });

    it("counts the longer of first-to-last activity and the visible time", async () => {
      const collector = new TagCollector({ db: conn.db, now });
      await collector.accept(site, pageview("/a"), visitor);
      at("2026-12-07T10:00:03Z");
      await collector.accept(site, ping("/a", 3_000), visitor);
      at("2026-12-07T10:02:00Z");
      await collector.accept(site, pageview("/b"), visitor);
      await collector.stop();
      expect(await visitRows()).toEqual([
        { duration: 120, engaged: true, pageviews: 2, events: 0 },
      ]);
    });

    it("bounds summed ping time to first-to-last activity + 5 seconds (stops forged and dual-window inflation)", async () => {
      const collector = new TagCollector({ db: conn.db, now });
      // Forged flood: 1 pageview + 3 max-size pings within 1 second -> capped at 1 + 5 = 6 s (bounce).
      await collector.accept(site, pageview("/a"), visitor);
      at("2026-12-07T10:00:01Z");
      await collector.accept(site, ping("/a", 1_800_000), visitor);
      await collector.accept(site, ping("/a", 1_800_000), visitor);
      await collector.accept(site, ping("/a", 1_800_000), visitor);
      // Two visible tabs side by side for 10 minutes: wall is 600 s, sum is 1,200 s -> capped at 605 s.
      const otherVisitor = { ip: "198.51.100.77", userAgent: CHROME };
      at("2026-12-07T10:05:00Z");
      await collector.accept(site, pageview("/a"), otherVisitor);
      await collector.accept(site, pageview("/b"), otherVisitor);
      at("2026-12-07T10:15:00Z");
      await collector.accept(site, ping("/a", 600_000), otherVisitor);
      await collector.accept(site, ping("/b", 600_000), otherVisitor);
      await collector.stop();
      expect(await visitRows()).toEqual([
        { duration: 6, engaged: false, pageviews: 1, events: 0 },
        { duration: 605, engaged: true, pageviews: 2, events: 0 },
      ]);
    });

    it("never makes a visitor or visit: a ping with no visit, or after 30 minutes, is dropped uncounted", async () => {
      const collector = new TagCollector({ db: conn.db, now });
      // No pageview before it.
      await collector.accept(site, ping("/a", 5_000), visitor);
      await collector.flush();
      expect(await conn.db.$count(schema.visitors)).toBe(0);
      expect(await conn.db.$count(schema.visits)).toBe(0);
      expect(await conn.db.$count(schema.events)).toBe(0);
      // A pageview, then a ping 30 minutes and 1 second later (a tab left open).
      await collector.accept(site, pageview("/a"), visitor);
      at("2026-12-07T10:30:01Z");
      await collector.accept(site, ping("/a", 5_000), visitor);
      await collector.stop();
      expect(await conn.db.$count(schema.visits)).toBe(1);
      expect(await conn.db.$count(schema.events)).toBe(0);
      expect(await visitRows()).toEqual([{ duration: 0, engaged: false, pageviews: 1, events: 0 }]);
      expect(await hitCounts()).toEqual({ kept: 1, invalid: 0, lost: 0 });
    });

    it("finds a visit stored by an earlier process, and one whose lookup waited for the database", async () => {
      const first = new TagCollector({ db: conn.db, now });
      await first.accept(site, pageview("/a"), visitor);
      await first.stop();
      at("2026-12-07T10:00:20Z");
      const second = new TagCollector({ db: conn.db, now });
      await second.accept(site, ping("/a", 20_000), visitor);
      await second.stop();
      expect(await visitRows()).toEqual([{ duration: 20, engaged: true, pageviews: 1, events: 0 }]);

      // The database is down when the next process gets a ping: it waits, then finds the visit.
      let down = true;
      const db = new Proxy(conn.db, {
        get(target, key) {
          if (down && key === "execute")
            return () => {
              throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
            };
          const v = Reflect.get(target, key, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const third = new TagCollector({ db, now });
      at("2026-12-07T10:00:30Z");
      await third.accept(site, ping("/a", 10_000), visitor);
      // Not in memory, and no stored visit: dropped once the database answers.
      await third.accept(site, ping("/a", 10_000), { ip: "198.51.100.9", userAgent: CHROME });
      expect(third.pendingHits).toBe(2);
      down = false;
      await third.stop();
      expect(third.pendingHits).toBe(0);
      expect(await visitRows()).toEqual([{ duration: 30, engaged: true, pageviews: 1, events: 0 }]);
      expect(await conn.db.$count(schema.visitors)).toBe(1);
      expect(await hitCounts()).toEqual({ kept: 1, invalid: 0, lost: 0 });
    });
  });

  it("while the database is down: known visitors wait, new visits wait for it, a new salt is lost", async () => {
    let down = false;
    const refused = () => {
      throw Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:5432"), {
        code: "ECONNREFUSED",
      });
    };
    const db = new Proxy(conn.db, {
      get(target, key) {
        if (down && ["execute", "transaction", "select", "insert", "delete"].includes(String(key)))
          return refused;
        const v = Reflect.get(target, key, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const logs: string[] = [];
    const collector = new TagCollector({ db, now, log: (m) => logs.push(m) });
    const known = { ip: "203.0.113.5", userAgent: CHROME };
    const fresh = { ip: "198.51.100.77", userAgent: CHROME };
    await collector.accept(site, pageview("/1"), known);
    await collector.flush();
    down = true;
    clock = new Date("2026-12-07T10:05:00Z");
    await collector.accept(site, pageview("/2"), known); // in memory: waits as usual
    await collector.accept(site, pageview("/a"), fresh); // its visit needs the database
    await collector.accept(site, pageview("/b"), fresh); // behind it, in order
    await collector.accept(other, pageview("/x"), known); // no salt in memory: lost
    expect(collector.pendingHits).toBe(2);
    for (let i = 0; i < 5; i++) await collector.flush();
    expect(collector.waitingRows()).toBe(3);
    down = false;
    await collector.flush();
    expect(collector.waitingRows()).toBe(0);
    const rows = await conn.db.execute<{ path: string; visit: string }>(
      sql`select url_path as path, visit_id::text as visit from pageviews order by viewed_at, url_path`,
    );
    expect(rows.map((r) => r.path)).toEqual(["/1", "/2", "/a", "/b"]);
    const visitOf = (path: string) => rows.find((r) => r.path === path)?.visit;
    expect(visitOf("/2")).toBe(visitOf("/1"));
    expect(visitOf("/b")).toBe(visitOf("/a"));
    expect(visitOf("/a")).not.toBe(visitOf("/1"));
    const counts = await conn.db.select().from(schema.tagHitCounts);
    expect(counts.find((c) => c.connectorId === other.connectorId)).toMatchObject({
      kept: 0,
      lost: 1,
    });
    // Each kind of problem at most once a minute, never an address.
    expect(logs.filter((l) => l.includes("writing hits failed"))).toHaveLength(1);
    expect(logs.join("\n")).not.toMatch(/10\.1\.2\.3|198\.51|203\.0/);
    await collector.stop();
  });

  it("cleans up once an hour: old hour counts and expired salts", async () => {
    const collector = new TagCollector({ db: conn.db, now });
    await collector.accept(site, pageview("/a"), visitor);
    await conn.db.insert(schema.tagHitCounts).values({
      connectorId: site.connectorId,
      hour: new Date("2026-11-20T00:00:00Z"),
      kept: 9,
    });
    await collector.flush();
    expect(await conn.db.$count(schema.tagHitCounts)).toBe(2);
    // Last month's salt of the other tag: expired, so the clean-up deletes it.
    await conn.db
      .insert(schema.tagSalts)
      .values({ connectorId: other.connectorId, period: "month:2026-11-01", salt: "old" });
    clock = new Date("2026-12-07T11:30:00Z");
    await collector.flush();
    expect((await conn.db.select().from(schema.tagHitCounts)).map((c) => c.kept)).toEqual([1]);
    expect((await conn.db.select().from(schema.tagSalts)).map((r) => r.period)).toEqual([
      "month:2026-12-01",
    ]);
    await collector.stop();
  });

  it("reads location from the database it is given", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pragnatics-geo-"));
    try {
      await writeFile(
        join(dir, GEO_FILE),
        buildMmdb(
          { "203.0.113.0/24": cityRecord("IN", "Pune", { code: "MH", name: "Maharashtra" }) },
          { databaseType: "GeoLite2-City" },
        ),
      );
      const geo = new GeoLookup({ source: "maxmind", dir });
      await geo.load();
      const collector = new TagCollector({ db: conn.db, now, geo });
      await collector.accept(site, pageview("/a", { screen: "390x844", lang: "hi-IN" }), {
        ip: "203.0.113.5",
        userAgent: IPHONE,
      });
      await collector.stop();
      const [v] = await conn.db.select().from(schema.visitors);
      expect(v).toMatchObject({
        country: "IN",
        region: "IN-MH",
        city: "Pune",
        device: "mobile",
        browser: "ios",
        os: "iOS",
        screen: "390x844",
        language: "hi-IN",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
