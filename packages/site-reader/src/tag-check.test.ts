import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkTag,
  checkUrl,
  parsePolicies,
  scanTags,
  scriptAllowed,
  sendAllowed,
  sourceMatches,
  type TagCheckInput,
  TagCheckRefused,
  tagCheckAgent,
} from "./tag-check.ts";

const SITE = "abcdefghijklmnop";
const SCRIPT = "https://pragnatics.example.org/p.js";
const SNIPPET = `<script defer src="${SCRIPT}" data-site="${SITE}"></script>`;
const input = (extra: Partial<TagCheckInput> = {}): TagCheckInput => ({
  siteId: SITE,
  hostnames: ["example.com"],
  scriptUrl: SCRIPT,
  collectUrl: "https://pragnatics.example.org/api/p",
  publicUrl: "https://pragnatics.example.org",
  ...extra,
});
const page = (head: string, body = "<p>Hello</p>") =>
  `<!doctype html><html><head><title>Example</title>${head}</head><body>${body}</body></html>`;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const servers: Server[] = [];
/** A local test server; its origin (http://127.0.0.1:port). */
async function serve(handler: Handler): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
/** A server answering every path with this HTML (and headers). */
const html = (body: string, headers: Record<string, string | string[]> = {}, status = 200) =>
  serve((_req, res) => {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
    res.end(body);
  });
/** An address where nothing listens. */
async function closedOrigin() {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((r) => server.close(() => r()));
  return `http://127.0.0.1:${port}`;
}
const NOW = new Date("2026-12-07T12:00:00.000Z");
const run = (routes: Record<string, string>, extra: Partial<TagCheckInput> = {}) =>
  checkTag(input(extra), { routes, now: () => NOW, timeoutMs: 2_000 });

afterAll(async () => {
  for (const s of servers) s.close();
});

describe("the tag check", () => {
  it("says ok for a page with the snippet, sending a named browser-like user agent", async () => {
    let agent = "";
    const origin = await serve((req, res) => {
      agent = String(req.headers["user-agent"]);
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page(SNIPPET));
    });
    const r = await run({ "https://example.com": origin });
    expect(r).toEqual({
      checkedAt: NOW.toISOString(),
      url: "https://example.com/",
      domain: "example.com",
      cached: false,
      result: "ok",
      message: expect.stringMatching(
        /^The script is on example\.com and set up correctly\. .*private window.*pragnatics\.disabled/,
      ),
      detail: { status: 200 },
    });
    expect(agent).toBe(
      "Mozilla/5.0 (compatible; Pragnatics-check/1.0; +https://pragnatics.example.org)",
    );
    expect(tagCheckAgent("https://a.example/")).toContain("+https://a.example)");
  });

  it("matches the script by origin and path, ignoring a query string and relative to <base>", async () => {
    const q = await html(page(`<script src="${SCRIPT}?v=3&amp;x=1" data-site="${SITE}"></script>`));
    expect((await run({ "https://example.com": q })).result).toBe("ok");
    const based = await html(
      page(
        `<base href="https://pragnatics.example.org/"><script src="p.js" data-site="${SITE}"></script>`,
      ),
    );
    expect((await run({ "https://example.com": based })).result).toBe("ok");
    // A copy the site serves itself, with the right site ID, counts too.
    const self = await html(page(`<script src="/js/p.js" data-site="${SITE}"></script>`));
    expect((await run({ "https://example.com": self })).result).toBe("ok");
  });

  it("says not_found without the script, also when it is only in a comment or a script's text", async () => {
    const none = await html(
      page(
        `<!-- ${SNIPPET} --><script>document.write('${SNIPPET.replace("</script>", "<\\/script>")}')</script>`,
        `<script src="https://other.example/p.js"></script>`,
      ),
    );
    const r = await run({ "https://example.com": none });
    expect(r.result).toBe("not_found");
    expect(r.message).toBe(
      "Still could not find the Pragnatics script on example.com. If you just added it, your site's cache or CDN may still be serving the old page. If you add it with a tag manager or your app's own code, this check can't see it; open your site and the status updates when the first visit arrives.",
    );
    expect(r.detail).toEqual({ status: 200 });
  });

  it("says wrong_site_id for another site ID or none", async () => {
    const other = await html(
      page(`<script defer src="${SCRIPT}" data-site="zzzzzzzzzzzzzzzz"></script>`),
    );
    const r = await run({ "https://example.com": other });
    expect(r.result).toBe("wrong_site_id");
    expect(r.message).toBe(
      "The script on example.com has a different site ID (zzzzzzzzzzzzzzzz). Copy the snippet again from this page.",
    );
    expect(r.detail).toEqual({ status: 200, foundSiteId: "zzzzzzzzzzzzzzzz" });
    const missing = await html(page(`<script defer src="${SCRIPT}"></script>`));
    const m = await run({ "https://example.com": missing });
    expect(m.result).toBe("wrong_site_id");
    expect(m.message).toMatch(/has no site ID \(data-site\)/);
    expect(m.detail).toEqual({ status: 200 });
    // Two snippets: the tracker runs once, so the first to run with a data-site wins.
    const both = await html(
      page(`<script src="${SCRIPT}" data-site="zzzzzzzzzzzzzzzz"></script>${SNIPPET}`),
    );
    const b = await run({ "https://example.com": both });
    expect(b).toMatchObject({
      result: "wrong_site_id",
      detail: { status: 200, foundSiteId: "zzzzzzzzzzzzzzzz" },
    });
    expect(b.message).toBe(
      "example.com has more than one Pragnatics snippet, and only the first one runs: it has a different site ID (zzzzzzzzzzzzzzzz). Remove it and keep the snippet copied from this page.",
    );
    // A plain script runs before a defer one, wherever it is on the page.
    const rightFirst = await html(
      page(
        `<script defer src="${SCRIPT}" data-site="zzzzzzzzzzzzzzzz"></script><script src="${SCRIPT}" data-site="${SITE}"></script>`,
      ),
    );
    expect((await run({ "https://example.com": rightFirst })).result).toBe("ok");
    // One without data-site does nothing, so the next one runs.
    const emptyFirst = await html(page(`<script src="${SCRIPT}"></script>${SNIPPET}`));
    expect((await run({ "https://example.com": emptyFirst })).result).toBe("ok");
    // Spaces around the right ID: said so, without showing an ID that looks the same.
    const spaced = await html(page(`<script src="${SCRIPT}" data-site=" ${SITE} "></script>`));
    const sp = await run({ "https://example.com": spaced });
    expect(sp).toMatchObject({ result: "wrong_site_id", detail: { status: 200 } });
    expect(sp.message).toBe(
      "The site ID (data-site) in the script on example.com has extra spaces. Remove them, or copy the snippet again from this page.",
    );
  });

  it("says wont_run for a snippet browsers won't run as a classic script", async () => {
    const check = async (tag: string) => run({ "https://example.com": await html(page(tag)) });
    const consent = await check(
      `<script type="text/plain" data-cookieconsent="statistics" src="${SCRIPT}" data-site="${SITE}"></script>`,
    );
    expect(consent).toMatchObject({
      result: "wont_run",
      detail: { status: 200, reason: "consent" },
    });
    expect(consent.message).toBe(
      `The Pragnatics script on example.com has type="text/plain": a cookie or consent tool is holding it back until the visitor agrees, so it runs only for visitors who accept. If that's what you want, this is expected; otherwise allow the script in your consent tool.`,
    );
    const module = await check(
      `<script type="module" src="${SCRIPT}" data-site="${SITE}"></script>`,
    );
    expect(module).toMatchObject({ result: "wont_run", detail: { reason: "module" } });
    expect(module.message).toBe(
      `The Pragnatics script on example.com has type="module", but it only works as a plain script. Remove type="module" from the snippet.`,
    );
    const other = await check(
      `<script type="text/partytown" src="${SCRIPT}" data-site="${SITE}"></script>`,
    );
    expect(other).toMatchObject({ result: "wont_run", detail: { reason: "type" } });
    expect(other.message).toMatch(/has type="text\/partytown", so browsers don't run it/);
    expect(
      (await check(`<script nomodule src="${SCRIPT}" data-site="${SITE}"></script>`)).detail.reason,
    ).toBe("nomodule");
    // HTML matches the type exactly: a parameter stops it too.
    expect(
      (
        await check(
          `<script type="text/javascript; charset=utf-8" src="${SCRIPT}" data-site="${SITE}"></script>`,
        )
      ).detail.reason,
    ).toBe("type");
    // JavaScript types, in any case, run.
    for (const type of ["text/javascript", " Application/JavaScript ", ""])
      expect(
        (await check(`<script type="${type}" src="${SCRIPT}" data-site="${SITE}"></script>`))
          .result,
        type,
      ).toBe("ok");
    // A copy that runs wins over one held back.
    expect(
      (
        await check(
          `<script type="text/plain" src="${SCRIPT}" data-site="${SITE}"></script>${SNIPPET}`,
        )
      ).result,
    ).toBe("ok");
  });

  it("says domain_not_allowed when data-domains leaves the page's host out", async () => {
    const origin = await html(
      page(
        `<script src="${SCRIPT}" data-site="${SITE}" data-domains="shop.example, other.example"></script>`,
      ),
    );
    const r = await run({ "https://example.com": origin });
    expect(r.result).toBe("domain_not_allowed");
    expect(r.message).toMatch(
      /data-domains="shop\.example,other\.example", which leaves out example\.com/,
    );
    const www = await html(
      page(`<script src="${SCRIPT}" data-site="${SITE}" data-domains="www.example.com"></script>`),
    );
    expect((await run({ "https://example.com": www })).result).toBe("ok");
  });

  it("follows redirects within the tag's hostnames and reports the final page", async () => {
    const final = await html(page(SNIPPET));
    const start = await serve((_req, res) => {
      res.writeHead(301, { location: "https://www.example.com/home" });
      res.end();
    });
    const r = await run({ "https://example.com": start, "https://www.example.com": final });
    expect(r).toMatchObject({
      result: "ok",
      url: "https://www.example.com/home",
      domain: "www.example.com",
    });
  });

  it("says where a redirect off the tag's sites went: unreachable, or domain_not_allowed when the tag is there", async () => {
    const away = await serve((_req, res) => {
      res.writeHead(302, { location: "https://parked.example/" });
      res.end();
    });
    const parked = await html(page(""));
    const r = await run({ "https://example.com": away, "https://parked.example": parked });
    expect(r).toMatchObject({
      result: "unreachable",
      url: "https://parked.example/",
      domain: "parked.example",
    });
    expect(r.message).toBe(
      "https://example.com/ redirects to https://parked.example/, which isn't one of this tag's sites. Check the address, or check a page that stays on your site.",
    );
    const moved = await html(page(SNIPPET));
    const m = await run({ "https://example.com": away, "https://parked.example": moved });
    expect(m.result).toBe("domain_not_allowed");
    expect(m.message).toBe(
      "https://example.com/ redirects to parked.example, which isn't one of this tag's sites, so its visits aren't counted. Add parked.example in Project settings.",
    );
  });

  it("tries http:// when https:// doesn't answer and no page was given, but not for a given page", async () => {
    const plain = await html(page(SNIPPET));
    const closed = await closedOrigin();
    const r = await run({ "https://example.com": closed, "http://example.com": plain });
    expect(r).toMatchObject({ result: "ok", url: "http://example.com/" });
    // A TLS failure (a plain http server where https was expected) falls back too.
    const tls = plain.replace("http:", "https:");
    expect((await run({ "https://example.com": tls, "http://example.com": plain })).url).toBe(
      "http://example.com/",
    );
    const given = await run(
      { "https://example.com": closed, "http://example.com": plain },
      { url: "https://example.com/pricing" },
    );
    expect(given).toMatchObject({ result: "unreachable", url: "https://example.com/pricing" });
    expect(given.message).toBe(
      "Could not open https://example.com/pricing (no answer). Check the address, or try again in a minute.",
    );
    const neither = await run({ "https://example.com": closed, "http://example.com": closed });
    expect(neither.message).toBe(
      "Could not open https://example.com/ (no answer) (http://example.com/ didn't answer either). Check the address, or try again in a minute.",
    );
    const badCert = await run({ "https://example.com": tls }, { url: "https://example.com/" });
    expect(badCert.message).toMatch(
      /^Could not open https:\/\/example\.com\/: its HTTPS certificate isn't valid/,
    );
  });

  it("says unreachable for an error status, a firewall, a page that isn't HTML, and endless redirects", async () => {
    const down = await html("<h1>Down</h1>", {}, 503);
    const r = await run({ "https://example.com": down });
    expect(r).toMatchObject({ result: "unreachable", detail: { status: 503 } });
    expect(r.message).toBe(
      "Could not open https://example.com/ (HTTP 503). Check the address, or try again in a minute.",
    );
    const forbidden = await html("<h1>Forbidden</h1>", {}, 403);
    const f = await run({ "https://example.com": forbidden });
    expect(f).toMatchObject({ result: "unreachable", detail: { status: 403 } });
    expect(f.message).toMatch(
      /^Your site's firewall stopped this check \(HTTP 403\).*real visitors/,
    );
    const challenge = await html(
      "<html><head><title>Just a moment...</title></head><body><script src='/cdn-cgi/challenge-platform/x.js'></script></body></html>",
      {},
      503,
    );
    expect((await run({ "https://example.com": challenge })).message).toMatch(
      /firewall stopped this check \(HTTP 503\)/,
    );
    // Cloudflare's script on an ordinary page is no challenge.
    const protectedPage = await html(
      page(SNIPPET, "<script src='/cdn-cgi/challenge-platform/scripts/jsd/main.js'></script>"),
    );
    expect((await run({ "https://example.com": protectedPage })).result).toBe("ok");
    const mitigated = await html(page(""), { "cf-mitigated": "challenge" });
    expect((await run({ "https://example.com": mitigated })).message).toMatch(/firewall/);
    const json = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const j = await run({ "https://example.com": json });
    expect(j.result).toBe("unreachable");
    expect(j.message).toMatch(/isn't a web page \(application\/json\)/);
    const loop = await serve((req, res) => {
      res.writeHead(302, { location: `/again${req.url}` });
      res.end();
    });
    const l = await run({ "https://example.com": loop });
    expect(l.result).toBe("unreachable");
    expect(l.message).toMatch(/redirects more than 5 times/);
  });

  it("never opens a private address, and gives up on a page that doesn't answer in time", async () => {
    const r = await checkTag(input({ hostnames: ["127.0.0.1"] }), { now: () => NOW });
    expect(r.result).toBe("unreachable");
    expect(r.message).toMatch(/private or local address/);
    const silent = await serve(() => {});
    const t = await checkTag(input({ url: "https://example.com/" }), {
      routes: { "https://example.com": silent },
      timeoutMs: 200,
    });
    expect(t.result).toBe("unreachable");
    expect(t.message).toBe(
      "Could not open https://example.com/ (no answer in 0.2 seconds). Check the address, or try again in a minute.",
    );
  });

  it("gives the whole check one deadline, redirects and the http fallback included", async () => {
    // Each answer is slow but within one request's time; the redirects add up.
    const slow = await serve((req, res) => {
      setTimeout(() => {
        res.writeHead(302, { location: `/next${req.url}` });
        res.end();
      }, 150);
    });
    const started = Date.now();
    const r = await checkTag(input(), {
      routes: { "https://example.com": slow },
      now: () => NOW,
      timeoutMs: 2_000,
      totalMs: 400,
    });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(r.result).toBe("unreachable");
    expect(r.message).toBe(
      "Could not open https://example.com/: the check took longer than 0.4 seconds in all. Check the address, or try again in a minute.",
    );
    // https times out, and the http fallback only gets what is left.
    const silent = await serve(() => {});
    const t0 = Date.now();
    const f = await checkTag(input(), {
      routes: { "https://example.com": silent, "http://example.com": silent },
      now: () => NOW,
      timeoutMs: 300,
      totalMs: 450,
    });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(f.message).toBe(
      "Could not open https://example.com/ (no answer in 0.3 seconds) (http://example.com/ didn't answer either). Check the address, or try again in a minute.",
    );
  });

  it("checks only http(s) pages on the tag's hostnames", () => {
    const hosts = ["example.com", "shop.example"];
    expect(checkUrl(undefined, hosts)).toBe("https://example.com/");
    expect(checkUrl("https://www.example.com/a?b=1#c", hosts)).toBe(
      "https://www.example.com/a?b=1",
    );
    expect(checkUrl("http://SHOP.example:8080/", hosts)).toBe("http://shop.example:8080/");
    expect(checkUrl("https://user:pw@example.com/", hosts)).toBe("https://example.com/");
    for (const bad of [
      "ftp://example.com/",
      "example.com",
      "https://other.example/",
      "https://sub.example.com/",
      "javascript:alert(1)",
      `https://example.com/${"a".repeat(2001)}`,
    ])
      expect(() => checkUrl(bad, hosts), bad).toThrow(TagCheckRefused);
    expect(() => checkUrl(undefined, [])).toThrow(/no site address/);
  });
});

describe("the tag check's Content-Security-Policy", () => {
  const blocked = async (headers: Record<string, string | string[]>, head = "", tag = SNIPPET) =>
    run({ "https://example.com": await html(page(`${head}${tag}`), headers) });

  it("says csp_blocks when connect-src doesn't allow sending, naming the address and directive", async () => {
    const r = await blocked({
      "content-security-policy":
        "default-src 'self'; script-src 'self' https://pragnatics.example.org; connect-src 'self'",
    });
    expect(r).toMatchObject({
      result: "csp_blocks",
      detail: { status: 200, blocked: ["send"], directive: "connect-src" },
    });
    expect(r.message).toBe(
      "Your site's security rules (Content-Security-Policy) don't allow the script to send visits: add https://pragnatics.example.org to connect-src.",
    );
  });

  it("reads <meta http-equiv> policies too, and falls back to default-src", async () => {
    const meta = await blocked(
      {},
      `<meta http-equiv="Content-Security-Policy" content="script-src 'self'; connect-src https:">`,
    );
    expect(meta).toMatchObject({
      result: "csp_blocks",
      detail: { blocked: ["script"], directive: "script-src" },
    });
    expect(meta.message).toBe(
      "Your site's security rules (Content-Security-Policy) don't allow the script to load: add https://pragnatics.example.org to script-src.",
    );
    const both = await blocked({ "content-security-policy": "default-src 'self'" });
    expect(both).toMatchObject({
      result: "csp_blocks",
      detail: { blocked: ["script", "send"], directive: "default-src" },
    });
    expect(both.message).toBe(
      "Your site's security rules (Content-Security-Policy) don't allow the script to load or to send visits: add https://pragnatics.example.org to default-src.",
    );
    expect(
      (
        await blocked({
          "content-security-policy": "default-src https://pragnatics.example.org 'self'",
        })
      ).result,
    ).toBe("ok");
  });

  it("needs every policy to allow it, and ignores Report-Only", async () => {
    const two = await blocked({
      "content-security-policy": [
        "script-src https://pragnatics.example.org; connect-src https://pragnatics.example.org",
        "connect-src 'self'",
      ],
    });
    expect(two).toMatchObject({ result: "csp_blocks", detail: { blocked: ["send"] } });
    // Two policies in one header, separated by a comma.
    expect(
      (await blocked({ "content-security-policy": "img-src *, connect-src 'none'" })).detail
        .blocked,
    ).toEqual(["send"]);
    expect(
      (await blocked({ "content-security-policy-report-only": "default-src 'none'" })).result,
    ).toBe("ok");
  });

  it("matches wildcards, schemes and 'self'", async () => {
    expect(
      (await blocked({ "content-security-policy": "script-src *.example.org; connect-src https:" }))
        .result,
    ).toBe("ok");
    expect((await blocked({ "content-security-policy": "default-src *" })).result).toBe("ok");
    const self = await html(page(`<script src="/p.js" data-site="${SITE}"></script>`), {
      "content-security-policy": "default-src 'self'",
    });
    // A copy on the site itself: 'self' allows loading and sending to /api/p.
    expect((await run({ "https://example.com": self })).result).toBe("ok");
  });

  it("with 'strict-dynamic', needs the page's nonce or a listed hash, and says so", async () => {
    const header = {
      "content-security-policy":
        "script-src 'nonce-r4nd0m' 'strict-dynamic' https://pragnatics.example.org; connect-src https://pragnatics.example.org",
    };
    const matching = await blocked(
      header,
      "",
      `<script nonce="r4nd0m" src="${SCRIPT}" data-site="${SITE}"></script>`,
    );
    expect(matching.message).toMatch(/^The script is on example\.com and set up correctly/);
    // The address in script-src is ignored: no nonce blocks, and the message asks for one.
    const without = await blocked(header);
    expect(without).toMatchObject({
      result: "csp_blocks",
      detail: { status: 200, blocked: ["script"], directive: "script-src" },
    });
    expect(without.message).toBe(
      `Your site's security rules (Content-Security-Policy) don't allow the script to load. The rules use 'strict-dynamic', so the snippet needs your page's nonce: add nonce="…" with the same nonce your site's other scripts use (it changes on every page load), or an integrity hash the rules list.`,
    );
    // Another nonce than this response's is a real block for this page.
    const wrong = await blocked(
      header,
      "",
      `<script nonce="other" src="${SCRIPT}" data-site="${SITE}"></script>`,
    );
    expect(wrong.result).toBe("csp_blocks");
    expect(wrong.message).toMatch(
      /^Your site's security rules \(Content-Security-Policy\) don't allow the script to load\. The snippet's nonce isn't the one this page allows\. The rules use 'strict-dynamic'/,
    );
    expect(wrong.message).not.toMatch(/add https:\/\/pragnatics/);
    // Sending blocked too: the connect-src fix follows.
    const both = await blocked(
      { "content-security-policy": "script-src 'strict-dynamic' 'nonce-x'; connect-src 'self'" },
      "",
    );
    expect(both).toMatchObject({
      detail: { blocked: ["script", "send"], directive: "script-src" },
    });
    expect(both.message).toMatch(
      /don't allow the script to load or to send visits\. The rules use 'strict-dynamic'.*To send visits, add https:\/\/pragnatics\.example\.org to connect-src\.$/,
    );
    // Without a nonce in the policy, a URL source still works.
    const plainNonce = await blocked({
      "content-security-policy": "script-src 'nonce-abc' https://pragnatics.example.org",
    });
    expect(plainNonce.result).toBe("ok");
  });

  it("needs every hash of an integrity value listed", () => {
    const self = new URL("https://example.com/");
    const url = new URL("https://pragnatics.example.org/p.js");
    const [p] = parsePolicies(["script-src 'strict-dynamic' 'sha384-AAA' 'SHA512-BBB'"], []);
    const allowed = (integrity: string) =>
      scriptAllowed(p as never, url, self, { integrity }).allowed;
    expect(allowed("sha384-AAA")).toBe(true);
    expect(allowed("sha384-AAA sha512-BBB")).toBe(true);
    expect(allowed("sha384-AAA sha512-CCC")).toBe(false);
    expect(allowed("sha384-aaa")).toBe(false);
    expect(allowed("sha384-AAA?opt")).toBe(true);
    expect(allowed("")).toBe(false);
    // Without strict-dynamic a hash that fails leaves the address to decide.
    const [q] = parsePolicies(["script-src 'sha384-AAA' https://pragnatics.example.org"], []);
    expect(scriptAllowed(q as never, url, self, { integrity: "sha384-AAA sha512-X" }).allowed).toBe(
      true,
    );
  });

  it("matches source expressions as CSP does", () => {
    const self = new URL("https://example.com/");
    const m = (source: string, url: string, page = self) =>
      sourceMatches(source, new URL(url), page);
    expect(m("*", "https://a.example/x")).toBe(true);
    expect(m("'none'", "https://a.example/")).toBe(false);
    expect(m("https:", "https://a.example/")).toBe(true);
    expect(m("http:", "https://a.example/")).toBe(true);
    expect(m("https:", "http://a.example/")).toBe(false);
    expect(m("'self'", "https://example.com/p.js")).toBe(true);
    expect(m("'self'", "https://www.example.com/p.js")).toBe(false);
    expect(m("'self'", "https://example.com/p.js", new URL("http://example.com/"))).toBe(true);
    // 'self' across http → https keeps a non-default port (CSP Level 3), never the other way.
    const local = new URL("http://example.com:8080/");
    expect(m("'self'", "https://example.com:8080/p.js", local)).toBe(true);
    expect(m("'self'", "https://example.com/p.js", local)).toBe(false);
    expect(m("'self'", "http://example.com:8080/p.js", local)).toBe(true);
    expect(m("'self'", "wss://example.com/", self)).toBe(true);
    expect(m("'self'", "http://example.com/p.js", self)).toBe(false);
    expect(m("'self'", "https://example.com:8443/", self)).toBe(false);
    // Scheme parts (CSP Level 3): ws: allows wss:, http: and https:; wss: allows https:.
    expect(m("ws:", "wss://a.example/")).toBe(true);
    expect(m("ws:", "http://a.example/")).toBe(true);
    expect(m("ws:", "https://a.example/")).toBe(true);
    expect(m("wss:", "https://a.example/")).toBe(true);
    expect(m("wss:", "http://a.example/")).toBe(false);
    expect(m("wss:", "ws://a.example/")).toBe(false);
    expect(m("https:", "wss://a.example/")).toBe(false);
    expect(m("ws://pragnatics.example.org", "https://pragnatics.example.org/p.js")).toBe(true);
    expect(m("wss://pragnatics.example.org", "https://pragnatics.example.org/p.js")).toBe(true);
    expect(m("wss://pragnatics.example.org", "http://pragnatics.example.org/p.js")).toBe(false);
    expect(m("*.example.org", "https://pragnatics.example.org/p.js")).toBe(true);
    expect(m("*.example.org", "https://example.org/p.js")).toBe(false);
    expect(m("https://*.example.org", "http://pragnatics.example.org/p.js")).toBe(false);
    expect(
      m("pragnatics.example.org", "http://pragnatics.example.org/", new URL("http://example.com/")),
    ).toBe(true);
    expect(
      m(
        "pragnatics.example.org",
        "https://pragnatics.example.org/",
        new URL("http://example.com/"),
      ),
    ).toBe(true);
    expect(m("pragnatics.example.org", "http://pragnatics.example.org/", self)).toBe(false);
    expect(m("PRAGNATICS.Example.org", "https://pragnatics.example.org/")).toBe(true);
    expect(m("pragnatics.example.org:8443", "https://pragnatics.example.org:8443/")).toBe(true);
    expect(m("pragnatics.example.org", "https://pragnatics.example.org:8443/")).toBe(false);
    expect(m("pragnatics.example.org:*", "https://pragnatics.example.org:8443/")).toBe(true);
    expect(m("http://pragnatics.example.org:80", "https://pragnatics.example.org/")).toBe(true);
    expect(m("https://pragnatics.example.org/js/", "https://pragnatics.example.org/js/p.js")).toBe(
      true,
    );
    expect(m("https://pragnatics.example.org/js/", "https://pragnatics.example.org/p.js")).toBe(
      false,
    );
    expect(
      m("https://pragnatics.example.org/p.js", "https://pragnatics.example.org/p.js?v=1"),
    ).toBe(true);
    expect(m("https://pragnatics.example.org/p.js", "https://pragnatics.example.org/p.jsx")).toBe(
      false,
    );
    expect(m("'unsafe-inline'", "https://pragnatics.example.org/")).toBe(false);
  });

  it("reads policies and picks the directive that applies", () => {
    const [p] = parsePolicies(
      ["Script-Src a.example; script-src b.example; ; connect-src 'none'"],
      [],
    );
    expect(p?.get("script-src")).toEqual(["a.example"]);
    const self = new URL("https://example.com/");
    const url = new URL("https://b.example/p.js");
    expect(scriptAllowed(p as never, url, self, {}).allowed).toBe(false);
    expect(sendAllowed(p as never, url, self)).toEqual({
      allowed: false,
      directive: "connect-src",
    });
    const [elem] = parsePolicies([], ["script-src 'none'; script-src-elem https://b.example"]);
    expect(scriptAllowed(elem as never, url, self, {})).toEqual({
      allowed: true,
      strictDynamic: false,
      directive: "script-src-elem",
    });
    const [hash] = parsePolicies(["script-src 'sha384-abc'"], []);
    expect(scriptAllowed(hash as never, url, self, { integrity: "sha384-abc" }).allowed).toBe(true);
    expect(parsePolicies([""], ["  "])).toEqual([]);
  });

  it("reads tags as a browser does: first attribute wins, entities decoded, comments and raw text skipped", () => {
    const tags = scanTags(
      `<!-- <script src="a"> --><SCRIPT SRC='b?x=1&amp;y=2' src="c" data-x="a>b"></SCRIPT><style><script src="d"></style><textarea><script src="e"></textarea><script src=f></script>`,
      new Set(["script"]),
    );
    expect(tags.map((t) => t.attrs.get("src"))).toEqual(["b?x=1&y=2", "f"]);
    expect(tags[0]?.attrs.get("data-x")).toBe("a>b");
    // A quote starts a value only right after =, and an unquoted value runs to a space or >.
    const quoted = scanTags(
      `<a title=O'Reilly>x</a><script src="g"></script><a b=c=d e'f="1">x</a><script src=h?a=1&amp;b=2 data-site=x=y></script>`,
      new Set(["script", "a"]),
    );
    expect(quoted.map((t) => [t.name, Object.fromEntries(t.attrs)])).toEqual([
      ["a", { title: "O'Reilly" }],
      ["script", { src: "g" }],
      ["a", { b: "c=d", "e'f": "1" }],
      ["script", { src: "h?a=1&b=2", "data-site": "x=y" }],
    ]);
    // <!--> and <!---> are empty comments; --!> ends one too; <!DOCTYPE> and end tags are skipped.
    const comments = scanTags(
      `<!DOCTYPE html><!--><script src="1"></script><!---><script src="2"></script><!-- x --!><script src="3"></script></p title="<script src=no>"><script src="4"></script>`,
      new Set(["script"]),
    );
    expect(comments.map((t) => t.attrs.get("src"))).toEqual(["1", "2", "3", "4"]);
    // A big page with many scripts is read in one pass.
    const big = "<script>var a = 1;</script>".repeat(40_000);
    const started = performance.now();
    expect(scanTags(big, new Set(["script"]))).toHaveLength(40_000);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
