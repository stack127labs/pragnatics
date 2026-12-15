// The page report's live check (page-check.ts): what it reads from a page's HTML, which
// addresses it opens, and how it answers redirects, errors, slow and huge pages, against
// local servers only.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPage, PAGE_CHECK_TEXT, pageCheckUrl, readPageFacts } from "./page-check.ts";
import { TagCheckRefused } from "./tag-check.ts";

const PAGE = "https://example.com/guide/start";

describe("reading a page's HTML", () => {
  it("reads title, description, canonical, robots, lang, H1s and Open Graph", () => {
    const facts = readPageFacts(
      `<!doctype html><html lang="en-GB"><head>
        <title>  Getting   started &amp; more  </title>
        <meta name="Description" content="How to start &mdash; quickly &#8211; and well">
        <meta name="description" content="second, ignored">
        <link rel="alternate canonical" href="/guide/start/">
        <meta name="robots" content="noindex, follow"><meta name="ROBOTS" content="noarchive">
        <meta property="og:title" content="OG title"><meta name="og:description" content="OG text">
        <meta property="og:image" content="/img/cover.png">
      </head><body><h1>Start <em>here</em><br>now</h1><p>x</p><h1>
        Second   heading</h1></body></html>`,
      PAGE,
    );
    expect(facts).toEqual({
      canonical: "https://example.com/guide/start/",
      robotsMeta: "noindex, follow, noarchive",
      lang: "en-GB",
      title: "Getting started & more",
      description: "How to start &mdash; quickly – and well",
      h1: ["Start here now", "Second heading"],
      schemaTypes: [],
      og: {
        title: "OG title",
        description: "OG text",
        image: "https://example.com/img/cover.png",
      },
    });
  });

  it("skips tags in comments, scripts, templates and SVG, and follows <base href>", () => {
    const facts = readPageFacts(
      `<html><head>
        <!-- <title>Commented</title> <link rel="canonical" href="/no"> -->
        <script>var s = "<title>In a script</title><h1>no</h1>"; if (a < b) {}</script>
        <style>h1::before{content:"<h1>"}</style>
        <template><title>Template</title><meta name="description" content="template"><h1>T</h1></template>
        <base href="https://cdn.example.com/base/">
        <link rel=canonical href=page-a>
      </head><body>
        <svg><title>Icon</title><h1>svg</h1></svg>
        <title>Real <b>title</b></title>
        <h1>One <script>"</h1>"</script>two</h1>
        <textarea><h1>typed</h1></textarea>
      </body></html>`,
      PAGE,
    );
    expect(facts.title).toBe("Real <b>title</b>");
    expect(facts.canonical).toBe("https://cdn.example.com/base/page-a");
    expect(facts.description).toBeNull();
    expect(facts.h1).toEqual(["One two"]);
  });

  it("finds structured data types: JSON-LD @graph, arrays, nested items, and microdata", () => {
    const facts = readPageFacts(
      `<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
          {"@type":"WebPage","breadcrumb":{"@type":"BreadcrumbList"}},
          {"@type":["Article","NewsArticle"],"author":[{"@type":"Person"}]}]}</script>
        <script type="application/ld+json">[{"@type":"https://schema.org/Organization"},{"@type":"Article"}]</script>
        <script type="application/ld+json">{ not json </script>
        <script type="application/ld+json"><!-- {"@type":"FAQPage"} --></script>
        <div itemscope itemtype="https://schema.org/Product http://schema.org/Thing">
          <span itemprop="offers" itemscope itemtype="https://schema.org/Offer"></span>
          <div itemscope itemtype="https://example.org/Custom"></div>
        </div>`,
      PAGE,
    );
    expect(facts.schemaTypes).toEqual([
      "WebPage",
      "BreadcrumbList",
      "Article",
      "NewsArticle",
      "Person",
      "Organization",
      "FAQPage",
      "Product",
      "Thing",
      "Offer",
      "https://example.org/Custom",
    ]);
  });

  it("cuts long text, drops control characters, and leaves odd addresses out", () => {
    const long = "word ".repeat(400);
    const facts = readPageFacts(
      `<title>${long}</title><meta name="description" content="a\u0001b\u0007c">
       <link rel="canonical" href="javascript:alert(1)"><meta property="og:image" content="http://[bad">`,
      PAGE,
    );
    expect(facts.title?.length).toBe(PAGE_CHECK_TEXT.title + 1);
    expect(facts.title?.endsWith("…")).toBe(true);
    expect(facts.description).toBe("abc");
    expect(facts.canonical).toBeNull();
    expect(facts.og.image).toBeNull();
  });

  it("reads a hostile page in time proportional to its size", () => {
    const parts = [
      "<a ".repeat(200_000),
      "<!--".repeat(50_000),
      "<script>".repeat(10_000),
      "<h1>".repeat(100_000),
      `<script type="application/ld+json">${"[".repeat(100_000)}</script>`,
    ];
    for (const html of parts) {
      const started = Date.now();
      readPageFacts(html, PAGE);
      expect(Date.now() - started).toBeLessThan(2_000);
    }
    // Deeply nested JSON-LD that does parse: walked without recursion.
    const deep = `${'{"@type":"A","x":'.repeat(5_000)}1${"}".repeat(5_000)}`;
    expect(
      readPageFacts(`<script type="application/ld+json">${deep}</script>`, PAGE).schemaTypes,
    ).toEqual(["A"]);
  });
});

describe("which page the check opens", () => {
  const hosts = ["example.com", "docs.example.com"];
  it("takes an address, a path or an address without its scheme, on the project's hostnames", () => {
    expect(pageCheckUrl("https://user:pw@www.example.com/a?b=1#top", hosts)).toBe(
      "https://www.example.com/a?b=1",
    );
    expect(pageCheckUrl("/guide", hosts)).toBe("https://example.com/guide");
    expect(pageCheckUrl("docs.example.com/x", hosts)).toBe("https://docs.example.com/x");
    expect(pageCheckUrl("http://example.com/", hosts)).toBe("http://example.com/");
  });
  it("refuses other sites, other schemes and odd input (400)", () => {
    for (const bad of [
      "https://other.example/",
      "ftp://example.com/",
      "",
      5,
      null,
      "x".repeat(2001),
    ])
      expect(() => pageCheckUrl(bad, hosts)).toThrow(TagCheckRefused);
    expect(() => pageCheckUrl("/a", [])).toThrow(
      /no domains yet.*Project settings, under Page addresses/,
    );
    expect(() => pageCheckUrl("https://other.example/", hosts)).toThrow(
      /isn't one of this project's sites/,
    );
  });
});

describe("the live check against a local site", () => {
  let server: Server;
  let origin = "";
  const held: ServerResponse[] = [];
  const routes: Record<string, (req: IncomingMessage, res: ServerResponse) => void> = {
    "/start": (_req, res) => {
      res.writeHead(301, { location: "/middle" });
      res.end();
    },
    "/middle": (_req, res) => {
      res.writeHead(302, { location: "https://example.com/final" });
      res.end();
    },
    "/final": (_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "x-robots-tag": "noindex",
      });
      res.end(
        `<html lang="en"><head><title>Final page</title><link rel="canonical" href="https://example.com/final"></head><body><h1>Hi</h1></body></html>`,
      );
    },
    "/missing": (_req, res) => {
      res.writeHead(404, { "content-type": "text/html" });
      res.end("<title>Not found</title><h1>Gone</h1>");
    },
    "/slow": (_req, res) => {
      held.push(res);
    },
    "/huge": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const chunk = "<p>".padEnd(64 * 1024, "x");
      for (let i = 0; i < 40; i++) res.write(chunk);
      res.end();
    },
    "/loop": (_req, res) => {
      res.writeHead(302, { location: "/loop" });
      res.end();
    },
    "/file.pdf": (_req, res) => {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end("%PDF-1.4");
    },
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const route = routes[String(req.url)];
      if (route) return route(req, res);
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    for (const res of held) res.destroy();
    server?.close();
  });
  const options = () => ({
    publicUrl: "https://pragnatics.example.org",
    routes: { "https://example.com": origin },
    now: () => new Date("2026-12-07T12:00:00.000Z"),
  });

  it("follows a redirect chain and reads the final page and its headers", async () => {
    const check = await checkPage("https://example.com/start", options());
    expect(check).toMatchObject({
      checkedAt: "2026-12-07T12:00:00.000Z",
      cached: false,
      url: "https://example.com/start",
      finalUrl: "https://example.com/final",
      chain: [
        { url: "https://example.com/start", status: 301 },
        { url: "https://example.com/middle", status: 302 },
        { url: "https://example.com/final", status: 200 },
      ],
      status: 200,
      contentType: "text/html; charset=utf-8",
      canonical: "https://example.com/final",
      xRobotsTag: "noindex",
      robotsMeta: null,
      lang: "en",
      title: "Final page",
      h1: ["Hi"],
    });
    expect(check.error).toBeUndefined();
    expect(check.bytes).toBeGreaterThan(100);
    expect(check.responseMs).toBeGreaterThanOrEqual(0);
  });

  it("answers a 404 with its status and what the error page says", async () => {
    const check = await checkPage("https://example.com/missing", options());
    expect(check).toMatchObject({ status: 404, title: "Not found", h1: ["Gone"] });
    expect(check.chain).toEqual([{ url: "https://example.com/missing", status: 404 }]);
  });

  it("gives up on a page that doesn't answer, within the deadline", async () => {
    const started = Date.now();
    const check = await checkPage("https://example.com/slow", {
      ...options(),
      timeoutMs: 300,
      totalMs: 600,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(check).toMatchObject({ status: null, chain: [], responseMs: null, title: null });
    expect(check.error).toMatch(/No answer in 0.3 seconds|took longer/);
  });

  it("stops a page larger than 2 MB without reading it", async () => {
    const check = await checkPage("https://example.com/huge", options());
    expect(check.error).toMatch(/larger than 2 MB/);
    expect(check).toMatchObject({ status: null, bytes: null, title: null });
  });

  it("stops a redirect loop and keeps the chain it saw", async () => {
    const check = await checkPage("https://example.com/loop", options());
    expect(check.error).toMatch(/redirects more than 5 times/);
    expect(check.chain).toHaveLength(6);
    expect(check.status).toBe(302);
  });

  it("says when the address isn't a web page", async () => {
    const check = await checkPage("https://example.com/file.pdf", options());
    expect(check).toMatchObject({ status: 200, contentType: "application/pdf", title: null });
    expect(check.error).toMatch(/isn't a web page \(application\/pdf\)/);
  });

  it("never opens a private address", async () => {
    const check = await checkPage("http://127.0.0.1:1/", {
      publicUrl: "https://pragnatics.example.org",
    });
    expect(check.error).toMatch(/private or local address/);
  });
});
