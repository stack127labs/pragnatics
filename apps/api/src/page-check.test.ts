// The page report's live check limits (page-check.ts): one answer per project and page
// for 10 seconds, one check running per project, a few on the server, refused addresses
// cost nothing. Pages come from a local server.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPageChecker } from "./page-check.ts";
import { TagCheckBusy } from "./tag-check.ts";

const project = (id = "p1") => ({ id, hostnames: ["example.com"] });

describe("the page check's limits", () => {
  let server: Server;
  let origin = "";
  const opened: string[] = [];
  let release: () => void = () => {};
  let held: Promise<void> = Promise.resolve();
  const hold = () => {
    held = new Promise<void>((r) => {
      release = r;
    });
  };

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      opened.push(String(req.url));
      if (String(req.url).startsWith("/slow")) await held;
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<title>${String(req.url)}</title>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server?.close());

  it("keeps one answer per project and page for 10 seconds", async () => {
    let now = new Date("2026-12-07T12:00:00.000Z");
    const check = createPageChecker("https://pragnatics.example.org", {
      routes: { "https://example.com": origin },
      now: () => now,
    });
    opened.length = 0;
    const first = await check(project(), "https://example.com/a");
    expect(first).toMatchObject({ cached: false, title: "/a", status: 200 });
    // The same page however it is written (a path, a #hash): cached.
    expect(await check(project(), "/a")).toEqual({ ...first, cached: true });
    expect((await check(project(), "https://example.com/a#x")).cached).toBe(true);
    // Another page, or another project: opened.
    expect((await check(project(), "/b")).cached).toBe(false);
    expect((await check(project("p2"), "/a")).cached).toBe(false);
    expect(opened).toEqual(["/a", "/b", "/a"]);
    now = new Date("2026-12-07T12:00:10.000Z");
    expect((await check(project(), "/a")).cached).toBe(false);
  });

  it("runs one check per project and a few on the server; more asks are busy (429)", async () => {
    const check = createPageChecker("https://pragnatics.example.org", {
      routes: { "https://example.com": origin },
      maxRunning: 2,
    });
    hold();
    const first = check(project(), "/slow1");
    await expect(check(project(), "/slow2")).rejects.toBeInstanceOf(TagCheckBusy);
    const same = check(project(), "/slow1");
    const second = check(project("p2"), "/slow3");
    await expect(check(project("p3"), "/slow4")).rejects.toThrow(/busy checking other sites/);
    release();
    await Promise.all([first, second]);
    expect((await same).cached).toBe(true);
    expect((await check(project(), "/next")).cached).toBe(false);
  });

  it("keeps at most maxKept answers", async () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const check = createPageChecker("https://pragnatics.example.org", {
      routes: { "https://example.com": origin },
      now: () => now,
      maxKept: 2,
    });
    opened.length = 0;
    for (const p of ["/k1", "/k2", "/k3", "/k2", "/k3", "/k1"]) await check(project(), p);
    expect(opened).toEqual(["/k1", "/k2", "/k3", "/k1"]);
  });

  it("refuses an address off the project's sites without opening anything", async () => {
    const check = createPageChecker("https://pragnatics.example.org", {
      routes: { "https://example.com": origin },
    });
    opened.length = 0;
    await expect(check(project(), "https://other.example/")).rejects.toThrow(
      /isn't one of this project's sites/,
    );
    await expect(check(project(), 5)).rejects.toThrow(/as text/);
    await expect(check({ id: "p9", hostnames: [] }, "/a")).rejects.toThrow(/no domains yet/);
    expect(opened).toEqual([]);
  });
});
