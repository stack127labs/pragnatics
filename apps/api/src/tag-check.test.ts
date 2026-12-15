import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTagChecker, TagCheckBusy } from "./tag-check.ts";

const SITE = "abcdefghijklmnop";
const addresses = {
  publicUrl: "https://pragnatics.example.org",
  scriptPath: "/p.js",
  collectPath: "/api/p",
};
const row = (id = "c1") => ({
  id,
  type: "pragnatics" as const,
  name: "Tag",
  config: { siteId: SITE },
  hostnames: ["example.com"],
});
const SNIPPET = `<script defer src="https://pragnatics.example.org/p.js" data-site="${SITE}"></script>`;

describe("the tag check's window", () => {
  let server: Server;
  let origin = "";
  /** Pages opened, by path. */
  const opened: string[] = [];
  const pages: Record<string, string> = {};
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
      // /slow waits until the test lets it answer.
      if (String(req.url).startsWith("/slow")) await held;
      res.writeHead(200, { "content-type": "text/html" });
      res.end(pages[String(req.url)] ?? "<html></html>");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server?.close());

  it("keeps one answer per connector and page for 10 seconds, the default page apart", async () => {
    let now = new Date("2026-12-07T12:00:00.000Z");
    const check = createTagChecker(addresses as never, {
      routes: { "https://example.com": origin },
      now: () => now,
    });
    opened.length = 0;
    pages["/"] = `<html>${SNIPPET}</html>`;
    pages["/pricing"] = "<html></html>";
    const home = await check(row() as never, undefined);
    expect(home).toMatchObject({ result: "ok", cached: false, url: "https://example.com/" });
    // Another page within 10 seconds is checked, not answered with the first page's result.
    now = new Date("2026-12-07T12:00:02.000Z");
    const pricing = await check(row() as never, "https://example.com/pricing");
    expect(pricing).toMatchObject({
      result: "not_found",
      cached: false,
      url: "https://example.com/pricing",
    });
    // The same page again: cached, whether named the same way or not (#hash, user info).
    const again = await check(row() as never, "https://user@example.com/pricing#top");
    expect(again).toEqual({ ...pricing, cached: true });
    expect(await check(row() as never, null)).toEqual({ ...home, cached: true });
    // The default page and the same address named are kept apart.
    expect((await check(row() as never, "https://example.com/")).cached).toBe(false);
    // Another connector has its own window.
    expect((await check(row("c2") as never, undefined)).cached).toBe(false);
    expect(opened).toEqual(["/", "/pricing", "/", "/"]);
    // After 10 seconds: opened again.
    now = new Date("2026-12-07T12:00:10.000Z");
    expect((await check(row() as never, undefined)).cached).toBe(false);
    expect((await check(row() as never, "https://example.com/pricing")).cached).toBe(true);
    now = new Date("2026-12-07T12:00:12.000Z");
    expect((await check(row() as never, "https://example.com/pricing")).cached).toBe(false);
  });

  it("keeps at most maxKept answers, dropping the oldest", async () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const check = createTagChecker(addresses as never, {
      routes: { "https://example.com": origin },
      now: () => now,
      maxKept: 2,
    });
    opened.length = 0;
    for (const p of ["/a", "/b", "/c"]) await check(row() as never, `https://example.com${p}`);
    // /a was dropped to keep /c: opened again; /b and /c are still answered from memory.
    for (const p of ["/b", "/c", "/a"]) await check(row() as never, `https://example.com${p}`);
    expect(opened).toEqual(["/a", "/b", "/c", "/a"]);
  });

  it("runs one check per connector and a few on the whole server; more asks are busy (429)", async () => {
    const check = createTagChecker(addresses as never, {
      routes: { "https://example.com": origin },
      maxRunning: 2,
    });
    hold();
    const first = check(row() as never, "https://example.com/slow1");
    // The same connector, another page, while the first runs: busy, nothing opened.
    await expect(check(row() as never, "https://example.com/slow2")).rejects.toBeInstanceOf(
      TagCheckBusy,
    );
    // The same page while it runs: waits for that answer (cached), no second fetch.
    const same = check(row() as never, "https://example.com/slow1");
    const second = check(row("c2") as never, "https://example.com/slow3");
    // Two run on the server: a third connector is busy.
    await expect(check(row("c3") as never, "https://example.com/slow4")).rejects.toThrow(
      /busy checking other sites/,
    );
    release();
    await Promise.all([first, second]);
    expect((await same).cached).toBe(true);
    // Done: the connector can check again.
    expect((await check(row() as never, "https://example.com/next")).cached).toBe(false);
  });

  it("checks the default page again when the tag's first hostname or site ID changes", async () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    const check = createTagChecker(addresses as never, {
      routes: { "https://example.com": origin, "https://example.net": origin },
      now: () => now,
    });
    expect((await check(row() as never, undefined)).cached).toBe(false);
    expect((await check(row() as never, undefined)).cached).toBe(true);
    const moved = { ...row(), hostnames: ["example.net"] };
    expect((await check(moved as never, undefined)).cached).toBe(false);
    const newId = { ...row(), config: { siteId: "qrstuvwxyzabcdef" } };
    expect((await check(newId as never, undefined)).cached).toBe(false);
  });

  it("refuses a bad address without using up the window", async () => {
    const check = createTagChecker(addresses as never, {
      routes: { "https://example.com": origin },
    });
    await expect(check(row() as never, "https://other.example/")).rejects.toThrow(
      /isn't one of this tag's sites/,
    );
    await expect(check(row() as never, 5)).rejects.toThrow(/as text/);
    await expect(check({ ...row(), type: "umami" } as never, undefined)).rejects.toThrow(
      /not a Pragnatics tag/,
    );
  });
});
