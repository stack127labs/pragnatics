import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  FetchError,
  type Fetcher,
  failureKind,
  pause,
  politeFetcher,
  privateAddress,
  type Resolve,
} from "./fetcher.ts";
import { MAX_CRAWL_DELAY, parseRobots } from "./parse.ts";
import { type ReadOptions, readSite, readSitemapFiles, siteStatus } from "./reader.ts";

// The site reader reads only what it should, however a site or its DNS
// answers: never a private address (checked when connecting, on every
// redirect), never plain http after an HTTPS certificate problem, robots.txt
// redirects as RFC 9309 says, the 5th failure recorded, big sitemap indexes
// within the deadline, and very long Crawl-delays never cut short.
// Every site here is a local test server (ReadOptions.routes).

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
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  return { origin, port, hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const urlset = (...urls: string[]) =>
  `<urlset>${urls.map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`;
const crumbs = (...names: string[]) =>
  `<script type="application/ld+json">${JSON.stringify({
    "@type": "BreadcrumbList",
    itemListElement: names.map((name, i) => ({ position: i + 1, name })),
  })}</script>`;
const index = (...urls: string[]) =>
  `<sitemapindex>${urls.map((u) => `<sitemap><loc>${u}</loc></sitemap>`).join("")}</sitemapindex>`;

/** A self-signed certificate for 127.0.0.1, made with openssl (null without it). */
function selfSigned() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-cert-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    return {
      key: readFileSync(join(dir, "key.pem")),
      cert: readFileSync(join(dir, "cert.pem")),
    };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("private addresses (item 1)", () => {
  it("knows private, loopback, link-local, CGNAT, unique-local, multicast and unspecified addresses", () => {
    for (const a of [
      "127.0.0.1",
      "127.8.9.10",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.255",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fe80::1",
      "fc00::1",
      "fd12:3456::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:10.0.0.1",
      "::ffff:169.254.169.254",
      "64:ff9b::a9fe:a9fe",
      "2002:7f00:1::",
      "[::1]",
    ])
      expect([a, privateAddress(a)]).toEqual([a, true]);
    for (const a of ["93.184.216.34", "8.8.8.8", "100.128.0.1", "172.32.0.1", "2606:4700::1111"])
      expect([a, privateAddress(a)]).toEqual([a, false]);
    expect(privateAddress("not an address")).toBe(true);
  });

  it("never connects to a private address, however the URL or the DNS spells it", async () => {
    const local = await serve(() => ({ body: "secret" }));
    try {
      // A fake DNS: these names point at this machine.
      const resolve: Resolve = async (name) => {
        if (name === "cdn.attacker.example" || name === "rebind.example")
          return [{ address: "127.0.0.1", family: 4 }];
        if (name === "mapped.example") return [{ address: "::ffff:127.0.0.1", family: 6 }];
        throw Object.assign(new Error(`no such name ${name}`), { code: "ENOTFOUND" });
      };
      const fetcher = politeFetcher(0, { resolve });
      const blocked = async (address: string) => {
        const error = await fetcher.get(address, { follow: false, maxBytes: 1000 }).then(
          () => null,
          (e: unknown) => e,
        );
        expect([address, failureKind(error)]).toEqual([address, "blocked"]);
      };
      await blocked(`http://127.0.0.1:${local.port}/x`);
      await blocked(`http://localhost:${local.port}/x`);
      await blocked(`http://localhost.:${local.port}/x`);
      await blocked(`http://[::ffff:127.0.0.1]:${local.port}/x`);
      await blocked(`http://[::1]:${local.port}/x`);
      await blocked(`http://cdn.attacker.example:${local.port}/x`);
      await blocked(`http://cdn.attacker.example.:${local.port}/x`);
      await blocked(`http://mapped.example:${local.port}/x`);
      expect(local.hits).toEqual([]);
      // Only what a test routes on purpose may be private: the address
      // itself, not where it redirects.
      const ok = await fetcher.get(`${local.origin}/x`, {
        follow: false,
        maxBytes: 1000,
        allowPrivate: true,
      });
      expect(ok).toMatchObject({ status: 200, body: "secret" });
      const hop = await serve(() => ({
        status: 302,
        location: `http://rebind.example:${local.port}/y`,
      }));
      const error = await fetcher
        .get(`${hop.origin}/`, { follow: true, maxBytes: 1000, allowPrivate: true })
        .catch((e: unknown) => e);
      expect(failureKind(error)).toBe("blocked");
      expect(local.hits).toEqual(["/x"]);
      await hop.close();
    } finally {
      await local.close();
    }
  });
});

describe("HTTPS certificate problems (item 7)", () => {
  const cert = selfSigned();
  it.skipIf(!cert)("reports a self-signed certificate as a certificate problem", async () => {
    const server = createHttpsServer(cert ?? {}, (_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const error = await politeFetcher(0)
        .get(`https://127.0.0.1:${port}/`, { follow: false, maxBytes: 1000, allowPrivate: true })
        .catch((e: unknown) => e);
      expect(failureKind(error)).toBe("tls");
      expect((error as Error).message).toMatch(/^HTTPS certificate problem \(/);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("reports nothing listening as https being unavailable", async () => {
    const closed = await serve(() => undefined);
    await closed.close();
    const error = await politeFetcher(0)
      .get(`https://127.0.0.1:${closed.port}/`, {
        follow: false,
        maxBytes: 1000,
        allowPrivate: true,
      })
      .catch((e: unknown) => e);
    expect(failureKind(error)).toBe("unavailable");
  });
});

/** A local test server that answers with whatever `handle` writes (headers, raw bytes, slow bodies). */
async function rawServe(handle: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handle);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
const local = { follow: false, maxBytes: 1_000_000, allowPrivate: true };

describe("IPv6 special-purpose addresses (second review, item 1)", () => {
  it("connects only to global unicast, outside every block IANA marks not globally reachable", () => {
    const blocked = [
      // Local-use NAT64 64:ff9b:1::/48: its IPv4 address is checked, any other form refused.
      "64:ff9b:1::7f00:1",
      "64:ff9b:1::a00:1",
      "64:ff9b:1:ab::808:808",
      "64:ff9b:1:0:0:1:808:808",
      // Well-known NAT64 only in its /96 form.
      "64:ff9b::7f00:1",
      "64:ff9b:0:1::808:808",
      "100::1", // discard
      "100::ffff:ffff:ffff:ffff",
      "2001:2::1", // benchmarking
      "2001:2:0:ffff::1",
      "2001::1", // Teredo
      "2001:10::1", // ORCHID (deprecated)
      "2001:1::4", // IETF protocol assignments, not one of the anycast addresses
      "2001:4:113::1",
      "2001:1ff::1",
      "2001:db8::1", // documentation
      "3fff::1",
      "3fff:fff::1",
      "5f00::1", // SRv6 SIDs
      "fc00::1",
      "fdff:ffff::1",
      "fe80::1",
      "febf::1",
      "fec0::1", // site-local
      "feff::1",
      "ff00::1",
      "ff0e::1",
      "::",
      "::1",
      "::8.8.8.8", // IPv4-compatible (deprecated)
      "::ffff:127.0.0.1",
      "::ffff:0:808:808", // ::ffff:0:0:0/96
      "::ffff:0:7f00:1",
      "2002:a00:1::", // 6to4 to a private address
      "2002:c0a8:101::1",
      "4000::1", // outside 2000::/3
      "1000::1",
      "e000::1",
    ];
    const allowed = [
      "2606:4700::1111",
      "2a00:1450:4001::200e",
      "2001:4860:4860::8888",
      "64:ff9b::808:808", // NAT64 to a public address
      "64:ff9b:1::808:808",
      "::ffff:8.8.8.8",
      "2002:808:808::1", // 6to4 to a public address
      "2001:1::1", // PCP anycast
      "2001:1::2",
      "2001:1::3",
      "2001:3::1", // AMT
      "2001:4:112::1", // AS112-v6
      "2001:20::1", // ORCHIDv2
      "2001:30::1", // drone remote ID
      "2001:200::1", // just past 2001::/23
      "2620:4f:8000::1", // AS112 direct delegation
      "3fff:1000::1", // just past 3fff::/20
      "3ffe::1",
    ];
    for (const a of blocked) expect([a, privateAddress(a)]).toEqual([a, true]);
    for (const a of allowed) expect([a, privateAddress(a)]).toEqual([a, false]);
  });
});

describe("redirect and error bodies (second review, item 2)", () => {
  it("answers a redirect or an error from its headers, never waiting for or reading its body", async () => {
    let closed = 0;
    const slow = await rawServe((req, res) => {
      res.on("close", () => closed++);
      if (req.url === "/done") return res.end("here");
      const status = req.url === "/moved" ? 308 : 503;
      res.writeHead(status, status === 308 ? { location: "/done" } : {});
      // A body that never ends: 64 kB every 5 ms.
      const chunk = Buffer.alloc(65_536, 120);
      const timer = setInterval(() => res.write(chunk), 5);
      res.on("close", () => clearInterval(timer));
    });
    try {
      const fetcher = politeFetcher(0);
      const started = Date.now();
      const moved = await fetcher.get(`${slow.origin}/moved`, { ...local, maxBytes: 1000 });
      expect(moved).toMatchObject({ status: 308, location: "/done", body: null });
      const down = await fetcher.get(`${slow.origin}/error`, { ...local, maxBytes: 1000 });
      expect(down).toMatchObject({ status: 503, body: null });
      expect(Date.now() - started).toBeLessThan(2000);
      await vi.waitFor(() => expect(closed).toBe(2));
    } finally {
      await slow.close();
    }
  });
});

describe("compressed bodies (second review, item 3)", () => {
  const text = "<urlset><url><loc>https://example.com/a</loc></url></urlset>";
  it("reads raw deflate whose first bytes look like a zlib header (78 9c)", async () => {
    // One stored block of 156 bytes: header 0x78 (not final, stored), LEN 0x009c,
    // NLEN 0xff63, then an empty final block. 78 9c also passes the zlib check.
    const padded = text.padEnd(156, " ");
    const body = Buffer.concat([
      Buffer.from([0x78, 0x9c, 0x00, 0x63, 0xff]),
      Buffer.from(padded),
      Buffer.from([0x01, 0x00, 0x00, 0xff, 0xff]),
    ]);
    const host = await rawServe((_req, res) => {
      res.writeHead(200, { "content-encoding": "deflate" });
      res.end(body);
    });
    try {
      expect((await politeFetcher(0).get(`${host.origin}/raw`, local)).body).toBe(padded);
    } finally {
      await host.close();
    }
  });
  it("undoes raw and zlib deflate, gzip and br, stacked in any order", async () => {
    const bodies: Record<string, [string, Buffer]> = {
      "/raw": ["deflate", deflateRawSync(text)],
      "/zlib": ["deflate", deflateSync(text)],
      "/gzip": ["gzip", gzipSync(text)],
      "/br": ["br", brotliCompressSync(text)],
      // Applied in the order listed: gzip first, then br.
      "/stacked": ["gzip, br", brotliCompressSync(gzipSync(text))],
      "/three": ["deflate, identity, gzip", gzipSync(deflateRawSync(text))],
    };
    const host = await rawServe((req, res) => {
      const [encoding, body] = bodies[req.url ?? ""] ?? ["", Buffer.from("")];
      res.writeHead(200, { "content-encoding": encoding });
      res.end(body);
    });
    try {
      const fetcher = politeFetcher(0);
      for (const path of Object.keys(bodies))
        expect([path, (await fetcher.get(`${host.origin}${path}`, local)).body]).toEqual([
          path,
          text,
        ]);
    } finally {
      await host.close();
    }
  });

  it("names an encoding it can't read, and a body too big once unpacked, as failures", async () => {
    const bomb = gzipSync(Buffer.alloc(5_000_000));
    const host = await rawServe((req, res) => {
      if (req.url === "/compress") {
        res.writeHead(200, { "content-encoding": "compress" });
        return res.end("\x1f\x9d...");
      }
      if (req.url === "/broken") {
        res.writeHead(200, { "content-encoding": "gzip" });
        return res.end("not gzip at all");
      }
      res.writeHead(200, { "content-encoding": req.url === "/twice" ? "gzip, gzip" : "gzip" });
      res.end(req.url === "/twice" ? gzipSync(bomb) : bomb);
    });
    try {
      const fetcher = politeFetcher(0);
      const failure = (path: string) =>
        fetcher.get(`${host.origin}${path}`, local).then(
          () => null,
          (e: unknown) => e as FetchError,
        );
      expect(await failure("/compress")).toMatchObject({
        code: "EENCODING",
        message: expect.stringContaining("an encoding Pragnatics can't read (compress)"),
      });
      expect(await failure("/broken")).toMatchObject({ code: "EENCODING" });
      expect(bomb.length).toBeLessThan(1_000_000);
      for (const path of ["/bomb", "/twice"])
        expect(await failure(path)).toMatchObject({
          code: "ETOOBIG",
          message: expect.stringContaining("larger than 1 MB once unpacked"),
        });
    } finally {
      await host.close();
    }
  });
});

describe("malformed redirects (second review, item 4)", () => {
  it("returns a redirect whose Location isn't an address as it is, never throwing", async () => {
    const host = await rawServe((_req, res) => {
      res.writeHead(302, { location: "http://[" });
      res.end();
    });
    try {
      const answer = await politeFetcher(0).get(`${host.origin}/`, { ...local, follow: true });
      expect(answer).toMatchObject({ status: 302, location: "http://[", body: null });
    } finally {
      await host.close();
    }
  });
});

describe("character sets (second review, item 5)", () => {
  const latin1 = (s: string) => Buffer.from(s, "latin1");
  it("reads text in the charset its Content-Type, XML declaration or meta tag names", async () => {
    const pages: Record<string, [string, Buffer]> = {
      "/header": ["text/html; charset=ISO-8859-1", latin1("<p>Café</p>")],
      "/quoted": [
        'text/html; charset="windows-1252"',
        Buffer.concat([latin1("<p>Café "), Buffer.from([0x96, 0x20, 0x80]), latin1("</p>")]),
      ],
      "/meta": ["text/html", latin1('<html><head><meta charset="windows-1252"></head>Café</html>')],
      "/http-equiv": [
        "text/html",
        latin1(
          '<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-15"><p>Café</p>',
        ),
      ],
      "/xml": [
        "application/xml",
        latin1('<?xml version="1.0" encoding="ISO-8859-1"?><urlset>Café</urlset>'),
      ],
      "/sjis": ["text/html; charset=shift_jis", Buffer.from([0x93, 0xfa, 0x96, 0x7b])],
      "/utf8": ["text/html", Buffer.from("<p>Café</p>")],
      "/bom": ["text/html; charset=iso-8859-1", Buffer.from("﻿<p>Café</p>")],
      // An unknown charset name: read as UTF-8.
      "/unknown": ["text/html; charset=no-such-charset", Buffer.from("<p>Café</p>")],
      // The header wins over the text.
      "/both": ["text/html; charset=utf-8", Buffer.from('<meta charset="iso-8859-1"><p>Café</p>')],
    };
    const host = await rawServe((req, res) => {
      const [type, body] = pages[req.url ?? ""] ?? ["text/plain", Buffer.from("")];
      res.writeHead(200, { "content-type": type });
      res.end(body);
    });
    try {
      const fetcher = politeFetcher(0);
      const read = async (path: string) =>
        (await fetcher.get(`${host.origin}${path}`, local)).body ?? "";
      expect(await read("/header")).toBe("<p>Café</p>");
      expect(await read("/quoted")).toBe("<p>Café – €</p>");
      expect(await read("/meta")).toContain(">Café<");
      expect(await read("/http-equiv")).toContain("<p>Café</p>");
      expect(await read("/xml")).toContain("<urlset>Café</urlset>");
      expect(await read("/sjis")).toBe("日本");
      expect(await read("/utf8")).toBe("<p>Café</p>");
      expect(await read("/bom")).toBe("<p>Café</p>");
      expect(await read("/unknown")).toBe("<p>Café</p>");
      expect(await read("/both")).toContain("<p>Café</p>");
      for (const path of Object.keys(pages)) expect(await read(path)).not.toContain("�");
    } finally {
      await host.close();
    }
  });
});

describe("very long Crawl-delays (item 13)", () => {
  it("waits in steps a timer can hold, never cut short", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(process, "emitWarning");
    try {
      let done = false;
      const ms = 2_147_484 * 1000;
      const waiting = pause(ms).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2_147_483_647);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(ms - 2_147_483_647 - 10);
      await waiting;
      expect(done).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("keeps a Crawl-delay too long to store as about 31 years", () => {
    expect(parseRobots("User-agent: *\nCrawl-delay: 1e400").crawlDelay).toBe(MAX_CRAWL_DELAY);
    expect(parseRobots("User-agent: *\nCrawl-delay: 2147484").crawlDelay).toBe(2_147_484);
  });
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("safe reads of a site", () => {
  let conn: ReturnType<typeof createDb>;
  const servers: { close: () => Promise<void> }[] = [];
  const site = async (answer: (path: string) => Reply | undefined) => {
    const s = await serve(answer);
    servers.push(s);
    return s;
  };
  const DAY = 86_400_000;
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

  /** A project for `hostnames` with a sitemap rule group (and breadcrumb levels). */
  const project = async (
    hostnames: string[],
    options: { levels?: number[]; sitemapRule?: string } = {},
  ) => {
    const { db } = conn;
    const [made] = await db
      .insert(schema.projects)
      .values({ name: `Site ${Math.random()}`, breadcrumbLevels: options.levels ?? [] })
      .returning();
    if (!made) throw new Error("No project");
    await addTestConnector(db, made.id, {
      name: `umami ${made.id}`,
      type: "umami",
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
    return { id: made.id, groupId: group.id };
  };
  const listed = async (projectId: string) =>
    (
      await conn.db.execute<{ page_key: string }>(
        sql`select page_key from site_pages where project_id = ${projectId} and in_sitemap order by page_key`,
      )
    ).map((r) => r.page_key);
  const members = async (groupId: string) =>
    (
      await conn.db.execute<{ page_key: string; source: string }>(
        sql`select page_key, source from page_group_pages where group_id = ${groupId} order by page_key, source`,
      )
    ).map((r) => `${r.page_key} ${r.source}`);
  const pageRow = async (projectId: string, pageKey: string) => {
    const [row] = await conn.db.execute<{ status: number | null; read_failures: number }>(
      sql`select status, read_failures from site_pages where project_id = ${projectId} and page_key = ${pageKey}`,
    );
    return row;
  };
  const state = async (projectId: string) => {
    const [row] = await conn.db.execute<{
      last_error: string | null;
      crawl_delay: number | null;
      sitemap_progress: { queue: { url: string; offset?: number }[]; sources?: string[] } | null;
    }>(
      sql`select last_error, crawl_delay, sitemap_progress from site_reader_state where project_id = ${projectId}`,
    );
    return row;
  };
  const run = (
    projectId: string,
    options: Partial<ReadOptions> & { routes: ReadOptions["routes"] },
  ) =>
    readSite(conn.db, projectId, {
      deadline: new Date((options.now?.() ?? new Date()).getTime() + 3_600_000),
      fetcher: politeFetcher(0),
      ...options,
    });
  /** A fetcher that keeps every address asked of it. */
  const recording = (inner: Fetcher = politeFetcher(0)) => {
    const asked: string[] = [];
    const fetcher: Fetcher = {
      ...inner,
      get: (u, o) => {
        asked.push(u);
        return inner.get(u, o);
      },
    };
    return { fetcher, asked };
  };

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
    for (const s of servers) await s.close();
  });

  it("item 1: never reads a sitemap the site points to at a private address, by DNS or by name", async () => {
    const privateHost = await site((path) => {
      if (path === "/robots.txt") return { body: "" };
      return { body: urlset("https://victim.example/leaked") };
    });
    const main = await site((path) => {
      if (path === "/robots.txt")
        return {
          body: [
            "User-agent: *",
            `Sitemap: http://cdn.attacker.example:${privateHost.port}/x.xml`,
            `Sitemap: http://localhost.:${privateHost.port}/secret.xml`,
            `Sitemap: http://LOCALHOST.:${privateHost.port}/upper.xml`,
            "Sitemap: https://victim.example/sitemap.xml",
          ].join("\n"),
        };
      if (path === "/sitemap.xml") return { body: urlset("https://victim.example/ok") };
    });
    const resolve: Resolve = async () => [{ address: "127.0.0.1", family: 4 }];
    const p = await project(["victim.example"]);
    const read = await run(p.id, {
      routes: { "https://victim.example": main.origin },
      fetcher: politeFetcher(0, { resolve }),
    });
    expect(read.status).toBe("done");
    expect(privateHost.hits).toEqual([]);
    expect(await listed(p.id)).toEqual(["/ok"]);
  });

  it("item 1: allows a sitemap host elsewhere only on the scheme, hostname and port the site named", async () => {
    const main = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://cdn.example.net/index.xml" };
    });
    const cdn = await site((path) => {
      if (path === "/index.xml")
        return {
          body: index(
            "https://cdn.example.net/a.xml",
            "https://cdn.example.net:8443/b.xml",
            "http://cdn.example.net/c.xml",
          ),
        };
      if (path === "/a.xml") return { body: urlset("https://shop.example.com/a") };
    });
    const p = await project(["shop.example.com"], { sitemapRule: "index.xml" });
    const { fetcher, asked } = recording();
    const read = await run(p.id, {
      routes: { "https://shop.example.com": main.origin, "https://cdn.example.net": cdn.origin },
      fetcher,
    });
    expect(read.status).toBe("done");
    expect(await listed(p.id)).toEqual(["/a"]);
    expect(asked.some((a) => a.includes(":8443") || a.startsWith("http://cdn.example.net"))).toBe(
      false,
    );
    expect(cdn.hits).not.toContain("/b.xml");
    expect(cdn.hits).not.toContain("/c.xml");
  });

  it("item 2: a read that goes on still reads files queued from a sitemap host a second hostname's robots.txt allowed", async () => {
    const main = await site((path) => {
      // No sitemap line, and no /sitemap.xml: a guess that isn't there.
      if (path === "/robots.txt") return { body: "User-agent: *" };
    });
    let docsRobots = true;
    const docs = await site((path) => {
      if (path === "/robots.txt")
        return docsRobots
          ? { body: "Sitemap: https://cdn.example.net/index.xml" }
          : { status: 503 };
    });
    const cdn = await site((path) => {
      if (path === "/robots.txt") return { status: 404 };
      if (path === "/index.xml")
        return { body: index("https://cdn.example.net/1.xml", "https://cdn.example.net/2.xml") };
      if (path === "/1.xml") return { body: urlset("https://main.example/a") };
      if (path === "/2.xml") return { body: urlset("https://docs.main.example/b") };
    });
    const p = await project(["main.example", "docs.main.example"], { sitemapRule: "index.xml" });
    const routes = {
      "https://main.example": main.origin,
      "https://docs.main.example": docs.origin,
      "https://cdn.example.net": cdn.origin,
    };
    const time = clock();
    // 2 files a day: /sitemap.xml (a guess) and the index; its files wait a day.
    const first = await run(p.id, { routes, now: time.now, sitemapLimits: { files: 2 } });
    expect(first.status).toBe("more");
    expect((await state(p.id))?.sitemap_progress?.sources).toEqual(["https://cdn.example.net"]);
    expect(cdn.hits).not.toContain("/1.xml");
    // The next day docs' robots.txt can't be read, but the read goes on with what it allowed.
    docsRobots = false;
    time.add(DAY + 1000);
    const second = await run(p.id, { routes, now: time.now, sitemapLimits: { files: 2 } });
    expect(second.status).toBe("done");
    expect(cdn.hits).toContain("/1.xml");
    expect(cdn.hits).toContain("/2.xml");
    // The second hostname's page keeps its hostname (hostnames aren't merged).
    expect(await listed(p.id)).toEqual(["/a", "docs.main.example/b"]);

    // A read on demand reaches it through docs' robots.txt too.
    docsRobots = true;
    time.add(DAY + 1000);
    const now = await readSitemapFiles(conn.db, p.id, ["https://cdn.example.net/index.xml"], {
      deadline: new Date(time.ms() + 60_000),
      now: time.now,
      routes,
      fetcher: politeFetcher(0),
    });
    expect(now.files[0]).toMatchObject({ status: "read", pages: 2 });
  });

  it("item 3: a page that leaves its group's sitemap leaves the group, even when another file fails", async () => {
    let listing = ["https://example.com/x", "https://example.com/y"];
    let broken = false;
    const host = await site((path) => {
      if (path === "/robots.txt")
        return { body: "Sitemap: https://example.com/a.xml\nSitemap: https://example.com/b.xml" };
      if (path === "/a.xml") return { body: urlset(...listing) };
      if (path === "/b.xml")
        return broken ? { status: 500 } : { body: urlset("https://example.com/z") };
    });
    const p = await project(["example.com"], { sitemapRule: "a.xml" });
    const routes = { "https://example.com": host.origin };
    const time = clock();
    await run(p.id, { routes, now: time.now });
    expect(await members(p.groupId)).toEqual(["/x sitemap", "/y sitemap"]);
    // Pages that joined another way stay whatever the sitemap says.
    await conn.db.execute(sql`
      insert into page_group_pages (group_id, page_key, source) values
        (${p.groupId}, '/y', 'manual'), (${p.groupId}, '/old', 'redirect'), (${p.groupId}, '/imp', 'import')`);

    // /y leaves a.xml and b.xml fails: the project's read isn't complete (/y
    // stays on the list), but a.xml, the group's only file, read in full, so
    // /y's sitemap membership goes; the ways it joined by hand, by redirect
    // (no known new page) and by import stay.
    listing = ["https://example.com/x"];
    broken = true;
    time.add(DAY + 1000);
    await run(p.id, { routes, now: time.now });
    expect(await listed(p.id)).toContain("/y");
    expect(await members(p.groupId)).toEqual([
      "/imp import",
      "/old redirect",
      "/x sitemap",
      "/y manual",
    ]);

    // Back in the sitemap: back in the group.
    listing = ["https://example.com/x", "https://example.com/y"];
    broken = false;
    time.add(DAY + 1000);
    await run(p.id, { routes, now: time.now });
    expect(await members(p.groupId)).toContain("/y sitemap");
  });

  it("item 6: a missing /sitemap.xml on the first hostname is no sitemap there, so the read can complete", async () => {
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "User-agent: *" };
      if (path === "/news.xml") return { body: urlset("https://example.com/current") };
    });
    const p = await project(["example.com"], { sitemapRule: "news.xml" });
    const time = clock();
    await conn.db.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, sitemap_seen_at, in_sitemap)
      values (${p.id}, '/gone', 'https://example.com/gone', '{https://example.com/news.xml}', ${new Date(time.ms() - 2 * DAY).toISOString()}::timestamptz, true)`);
    const read = await run(p.id, { routes: { "https://example.com": host.origin }, now: time.now });
    expect(read.status).toBe("done");
    expect(host.hits).toContain("/sitemap.xml");
    expect(await listed(p.id)).toEqual(["/current"]);
  });

  it("item 6: a /sitemap.xml guess that answers a page of HTML is no sitemap there either", async () => {
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "User-agent: *" };
      if (path === "/sitemap.xml")
        return { body: "<!doctype html><html><body>Not found</body></html>" };
      if (path === "/news.xml") return { body: urlset("https://example.com/current") };
    });
    const p = await project(["example.com"], { sitemapRule: "news.xml" });
    const time = clock();
    await conn.db.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, sitemap_seen_at, in_sitemap)
      values (${p.id}, '/gone', 'https://example.com/gone', '{https://example.com/news.xml}', ${new Date(time.ms() - 2 * DAY).toISOString()}::timestamptz, true)`);
    const read = await run(p.id, { routes: { "https://example.com": host.origin }, now: time.now });
    expect(read.status).toBe("done");
    expect(host.hits).toContain("/sitemap.xml");
    expect(await listed(p.id)).toEqual(["/current"]);
    const files = await conn.db.execute<{ url: string }>(
      sql`select url from site_sitemap_files where project_id = ${p.id} order by url`,
    );
    expect(files.map((f) => f.url)).toEqual(["https://example.com/news.xml"]);
  });

  it("item 7: never falls back to plain http after an HTTPS certificate problem, and says why", async () => {
    const plain = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: http://cert.example/sitemap.xml" };
      if (path === "/sitemap.xml") return { body: urlset("http://cert.example/a") };
    });
    const inner = politeFetcher(0);
    const fetcher: Fetcher = {
      ...inner,
      get: async (u, o) => {
        if (u.startsWith("https://"))
          throw new FetchError(
            "HTTPS certificate problem (DEPTH_ZERO_SELF_SIGNED_CERT): self-signed certificate",
            "DEPTH_ZERO_SELF_SIGNED_CERT",
            "tls",
          );
        return inner.get(u, o);
      },
    };
    const p = await project(["cert.example"]);
    const read = await run(p.id, {
      routes: { "http://cert.example": plain.origin },
      fetcher,
    });
    expect(read.status).toBe("stopped");
    expect(read.reason).toContain("HTTPS certificate problem (DEPTH_ZERO_SELF_SIGNED_CERT)");
    expect(plain.hits).toEqual([]);
    expect((await state(p.id))?.last_error).toContain("HTTPS certificate problem");
  });

  const cert = selfSigned();
  it.skipIf(!cert)("item 7: a real self-signed certificate stops the read too", async () => {
    const tls = createHttpsServer(cert ?? {}, (_req, res) => res.end("User-agent: *"));
    await new Promise<void>((r) => tls.listen(0, "127.0.0.1", r));
    servers.push({ close: () => new Promise<void>((r) => tls.close(() => r())) });
    const plain = await site(() => ({ body: "" }));
    const p = await project(["cert2.example"]);
    const read = await run(p.id, {
      routes: {
        "https://cert2.example": `https://127.0.0.1:${(tls.address() as AddressInfo).port}`,
        "http://cert2.example": plain.origin,
      },
    });
    expect(read.status).toBe("stopped");
    expect(read.reason).toContain("HTTPS certificate problem");
    expect(plain.hits).toEqual([]);
  });

  it("item 11: a site only on plain http keeps no problem from its https attempt", async () => {
    const closed = await serve(() => undefined);
    await closed.close();
    const plain = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: http://plain.example/sitemap.xml" };
      if (path === "/sitemap.xml") return { body: urlset("http://plain.example/a") };
    });
    const p = await project(["plain.example"]);
    const read = await run(p.id, {
      routes: { "https://plain.example": closed.origin, "http://plain.example": plain.origin },
    });
    expect(read.status).toBe("done");
    expect(await listed(p.id)).toEqual(["/a"]);
    expect((await state(p.id))?.last_error).toBeNull();
  });

  it("item 8: follows robots.txt redirects to another host and keeps its rules", async () => {
    const rules = await site((path) => {
      if (path === "/robots.txt")
        return {
          body: "User-agent: *\nDisallow: /private\nSitemap: https://example.com/sitemap.xml",
        };
    });
    const host = await site((path) => {
      if (path === "/robots.txt")
        return { status: 301, location: "https://rules.example.org/robots.txt" };
      if (path === "/sitemap.xml")
        return { body: urlset("https://example.com/private", "https://example.com/open") };
      return { body: "<html></html>" };
    });
    const p = await project(["example.com"], { levels: [1] });
    const read = await run(p.id, {
      routes: { "https://example.com": host.origin, "https://rules.example.org": rules.origin },
    });
    expect(read.status).toBe("done");
    expect(host.hits).not.toContain("/private");
    expect(host.hits).toContain("/open");
    expect((await pageRow(p.id, "/private"))?.status).toBe(-1);
  });

  it("item 8: a robots.txt that redirects in a loop, or to a private address, isn't taken as no rules", async () => {
    const hidden = await site(() => ({ body: "User-agent: *" }));
    const loop = await site((path) => {
      if (path === "/robots.txt") return { status: 302, location: "/robots.txt" };
      return { body: urlset("https://loop.example/a") };
    });
    const toPrivate = await site((path) => {
      if (path === "/robots.txt")
        return { status: 302, location: `http://127.0.0.1:${hidden.port}/robots.txt` };
      return { body: urlset("https://private.example/a") };
    });
    const missing = await site((path) => {
      if (path === "/robots.txt") return { status: 301, location: "/gone.txt" };
      if (path === "/sitemap.xml") return { body: urlset("https://missing.example/a") };
    });
    const a = await project(["loop.example"]);
    const first = await run(a.id, { routes: { "https://loop.example": loop.origin } });
    expect(first.status).toBe("stopped");
    expect(first.reason).toContain("redirects more than 5 times");
    expect(loop.hits.every((h) => h === "/robots.txt")).toBe(true);

    const b = await project(["private.example"]);
    const second = await run(b.id, { routes: { "https://private.example": toPrivate.origin } });
    expect(second.status).toBe("stopped");
    expect(second.reason).toContain("private address");
    expect(hidden.hits).toEqual([]);
    expect(toPrivate.hits.every((h) => h === "/robots.txt")).toBe(true);

    // A redirect to a missing file (404) is a missing robots.txt: everything allowed.
    const c = await project(["missing.example"]);
    const third = await run(c.id, { routes: { "https://missing.example": missing.origin } });
    expect(third.status).toBe("done");
    expect(await listed(c.id)).toEqual(["/a"]);
  });

  it("item 9: handles a 30,000-file index in time that grows with its size, within the deadline", async () => {
    const children = Array.from({ length: 30_000 }, (_, i) => `https://big.example/s/${i}.xml`);
    const body = index(...children);
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://big.example/sitemap.xml" };
      if (path === "/sitemap.xml") return { body };
    });
    const p = await project(["big.example"]);
    const started = Date.now();
    // Only the index today: its files wait in the saved queue.
    const read = await run(p.id, {
      routes: { "https://big.example": host.origin },
      sitemapLimits: { files: 1 },
    });
    const elapsed = Date.now() - started;
    expect(read.status).toBe("more");
    expect((await state(p.id))?.sitemap_progress?.queue).toHaveLength(30_000);
    // Before: 4.5 seconds (the queue was searched for every file).
    expect(elapsed).toBeLessThan(2000);
  });

  it("item 9: stops inside a big index at the deadline and reads on from that entry next time", async () => {
    const children = Array.from({ length: 2_500 }, (_, i) => `https://deep.example/s/${i}.xml`);
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://deep.example/sitemap.xml" };
      if (path === "/sitemap.xml") return { body: index(...children) };
      const m = /^\/s\/(\d+)\.xml$/.exec(path);
      if (m) return { body: urlset(`https://deep.example/p/${m[1]}`) };
    });
    const p = await project(["deep.example"]);
    const routes = { "https://deep.example": host.origin };
    const time = clock();
    const deadline = new Date(time.ms() + 60_000);
    // The clock jumps past the deadline as soon as the index arrives.
    const inner = politeFetcher(0);
    const fetcher: Fetcher = {
      ...inner,
      get: async (u, o) => {
        const response = await inner.get(u, o);
        if (u.endsWith("/sitemap.xml")) time.add(120_000);
        return response;
      },
    };
    const first = await run(p.id, { routes, now: time.now, deadline, fetcher });
    expect(first.status).toBe("more");
    const queue = (await state(p.id))?.sitemap_progress?.queue ?? [];
    // 999 entries handled before the first check; the index is first, to read on from there.
    expect(queue[0]).toMatchObject({ url: "https://deep.example/sitemap.xml", offset: 999 });
    expect(queue).toHaveLength(1000);

    const second = await run(p.id, { routes, now: time.now, sitemapLimits: { files: 5000 } });
    expect(second.status).toBe("done");
    const childHits = host.hits.filter((h) => h.startsWith("/s/"));
    expect(childHits).toHaveLength(2_500);
    expect(new Set(childHits).size).toBe(2_500);
    expect(await listed(p.id)).toHaveLength(2_500);
    // The second run also reads the 2,500 pages for internal links: more time.
  }, 30_000);

  it("item 9: keeps at most the queue limit waiting, and reads the rest of the index after", async () => {
    const children = Array.from({ length: 25 }, (_, i) => `https://queue.example/s/${i}.xml`);
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://queue.example/sitemap.xml" };
      if (path === "/sitemap.xml") return { body: index(...children) };
      const m = /^\/s\/(\d+)\.xml$/.exec(path);
      if (m) return { body: urlset(`https://queue.example/p/${m[1]}`) };
    });
    const p = await project(["queue.example"]);
    const sizes: number[] = [];
    const read = await run(p.id, {
      routes: { "https://queue.example": host.origin },
      sitemapLimits: { queued: 10 },
      log: (m) => {
        const n = /^Site reader: (\d+) sitemap files are queued/.exec(m);
        if (n) sizes.push(Number(n[1]));
      },
    });
    expect(read.status).toBe("done");
    expect(sizes.length).toBeGreaterThan(0);
    expect(await listed(p.id)).toHaveLength(25);
    expect(new Set(host.hits.filter((h) => h.startsWith("/s/"))).size).toBe(25);
  });

  it("item 10: records the 5th failure in a row and tries it again later, not at once", async () => {
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://fail.example/sitemap.xml" };
      if (path === "/sitemap.xml")
        return { body: urlset(...[1, 2, 3, 4, 5, 6].map((n) => `https://fail.example/p${n}`)) };
      return { status: 503 };
    });
    const p = await project(["fail.example"], { levels: [1] });
    const routes = { "https://fail.example": host.origin };
    const time = clock();
    const first = await run(p.id, { routes, now: time.now });
    expect(first.status).toBe("stopped");
    expect(first.reason).toContain("5 requests in a row failed");
    expect(await pageRow(p.id, "/p5")).toMatchObject({ status: 503, read_failures: 1 });
    await run(p.id, { routes, now: time.now });
    expect(host.hits.filter((h) => h === "/p5")).toHaveLength(1);
    expect(host.hits.filter((h) => h === "/p6")).toHaveLength(1);
  });

  it("item 12: a read paused at the daily limit says there is more, every run until it goes on", async () => {
    const host = await site((path) => {
      if (path === "/robots.txt") return { body: "Sitemap: https://pause.example/sitemap.xml" };
      if (path === "/sitemap.xml")
        return { body: index("https://pause.example/a.xml", "https://pause.example/b.xml") };
      if (path === "/a.xml") return { body: urlset("https://pause.example/a") };
      if (path === "/b.xml") return { body: urlset("https://pause.example/b") };
    });
    const p = await project(["pause.example"]);
    const routes = { "https://pause.example": host.origin };
    const time = clock();
    const first = await run(p.id, { routes, now: time.now, sitemapLimits: { files: 2 } });
    expect(first).toMatchObject({ status: "more" });
    expect(first.pausedUntil).toBeTruthy();
    time.add(3_600_000);
    const later = await run(p.id, { routes, now: time.now, sitemapLimits: { files: 2 } });
    expect(later).toMatchObject({ status: "more", pausedUntil: first.pausedUntil });
    time.add(DAY);
    const next = await run(p.id, { routes, now: time.now, sitemapLimits: { files: 2 } });
    expect(next.status).toBe("done");
    expect(next.pausedUntil).toBeUndefined();
  });

  it("item 13: a Crawl-delay too long for a timer stops the run with more to do, never asks sooner", async () => {
    const host = await site((path) => {
      if (path === "/robots.txt")
        return { body: "User-agent: *\nCrawl-delay: 2147484\nSitemap: https://slow.example/s.xml" };
      if (path === "/s.xml") return { body: urlset("https://slow.example/a") };
    });
    const p = await project(["slow.example"]);
    const started = Date.now();
    const read = await run(p.id, { routes: { "https://slow.example": host.origin } });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(read.status).toBe("more");
    expect(host.hits).toEqual(["/robots.txt"]);
    expect((await state(p.id))?.crawl_delay).toBe(2_147_484);
    expect((await siteStatus(conn.db, p.id))?.note).toContain("wait between requests");
  });
  it("second review, item 4: a robots.txt redirect to a Location that isn't an address stops the run and says why", async () => {
    const host = await rawServe((req, res) => {
      if (req.url === "/robots.txt") {
        res.writeHead(301, { location: "http://[" });
        return res.end();
      }
      res.end(urlset("https://broken-redirect.example/a"));
    });
    servers.push(host);
    const p = await project(["broken-redirect.example"]);
    const read = await run(p.id, { routes: { "https://broken-redirect.example": host.origin } });
    expect(read.status).toBe("stopped");
    expect(read.reason).toContain("robots.txt redirects to http://[, not a web address");
    expect((await state(p.id))?.last_error).toContain("not a web address");
  });

  it("second review, item 3: a sitemap in an encoding Pragnatics can't read is a failure with its reason, not 0 pages", async () => {
    const host = await rawServe((req, res) => {
      if (req.url === "/robots.txt") return res.end("Sitemap: https://packed.example/s.xml");
      res.writeHead(200, { "content-encoding": "compress" });
      res.end(urlset("https://packed.example/a"));
    });
    servers.push(host);
    const p = await project(["packed.example"]);
    const read = await run(p.id, { routes: { "https://packed.example": host.origin } });
    expect(read.sitemapPages ?? 0).toBe(0);
    expect((await state(p.id))?.last_error).toContain(
      "an encoding Pragnatics can't read (compress)",
    );
    const files = await readSitemapFiles(conn.db, p.id, ["https://packed.example/s.xml"], {
      routes: { "https://packed.example": host.origin },
      fetcher: politeFetcher(0),
      deadline: new Date(Date.now() + 3_600_000),
    });
    expect(files).toMatchObject({
      files: [
        {
          status: "failed",
          reason: expect.stringContaining("an encoding Pragnatics can't read (compress)"),
        },
      ],
    });
  });

  it("second review, item 5: reads breadcrumbs and sitemaps in the charset the site declares", async () => {
    const host = await rawServe((req, res) => {
      if (req.url === "/robots.txt") return res.end("Sitemap: https://latin.example/s.xml");
      if (req.url === "/s.xml") {
        res.writeHead(200, { "content-type": "application/xml" });
        return res.end(
          Buffer.from(
            `<?xml version="1.0" encoding="ISO-8859-1"?>${urlset("https://latin.example/café")}`,
            "latin1",
          ),
        );
      }
      res.writeHead(200, { "content-type": "text/html; charset=iso-8859-1" });
      res.end(Buffer.from(crumbs("Café", "Crème brûlée"), "latin1"));
    });
    servers.push(host);
    const p = await project(["latin.example"], { levels: [1, 2] });
    const read = await run(p.id, { routes: { "https://latin.example": host.origin } });
    expect(read.status).toBe("done");
    const [page] = await conn.db.execute<{ page_key: string; breadcrumbs: string[] | null }>(
      sql`select page_key, breadcrumbs from site_pages where project_id = ${p.id} and in_sitemap`,
    );
    expect(decodeURIComponent(page?.page_key ?? "")).toBe("/café");
    expect(page?.breadcrumbs).toEqual(["Café", "Crème brûlée"]);
  });
});
