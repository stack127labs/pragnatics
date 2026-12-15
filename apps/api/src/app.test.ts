import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_CSP, createAppHandler } from "./app.ts";

describe("dashboard app at the root", () => {
  let dir: string;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pragnatics-web-"));
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "index.html"), "<!doctype html><title>app</title>");
    await writeFile(join(dir, "assets", "index-abc123.js"), "console.log(1)");
    await writeFile(join(dir, "manifest.webmanifest"), "{}");
    await writeFile(`${dir}-secret.txt`, "secret");
    await symlink(`${dir}-secret.txt`, join(dir, "leak.txt"));
    const app = createAppHandler(dir);
    server = createServer((req, res) => void app(req, res, new URL(req.url ?? "/", "http://x")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
    await rm(`${dir}-secret.txt`, { force: true });
  });

  it("answers screens with index.html, never cached", async () => {
    for (const path of ["/", "/account", "/p/example/pages", "/sign-in", "/app/old"]) {
      const r = await fetch(`${base}${path}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(r.headers.get("cache-control")).toBe("no-cache");
      expect(r.headers.get("content-security-policy")).toBe(APP_CSP);
      expect(await r.text()).toContain("<title>app</title>");
    }
  });

  it("serves hashed files for a year with their type", async () => {
    const r = await fetch(`${base}/assets/index-abc123.js`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const m = await fetch(`${base}/manifest.webmanifest`);
    expect(m.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
    expect(m.headers.get("cache-control")).toBe("no-cache");
  });

  it("answers a missing file with 404, not the page", async () => {
    expect((await fetch(`${base}/assets/gone.js`)).status).toBe(404);
    expect((await fetch(`${base}/old.css`)).status).toBe(404);
  });

  it("never serves files outside the app folder", async () => {
    const name = `${dir.split("/").pop()}-secret.txt`;
    const r = await fetch(`${base}/..%2F${name}`);
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain("secret");
    // A symlink inside the folder that points outside it is not followed.
    const link = await fetch(`${base}/leak.txt`);
    expect(link.status).toBe(404);
    expect(await link.text()).not.toContain("secret");
  });

  it("refuses changes", async () => {
    expect((await fetch(`${base}/`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/account`, { method: "DELETE" })).status).toBe(405);
  });

  it("says so when the app is not built", async () => {
    const empty = await mkdtemp(join(tmpdir(), "pragnatics-web-empty-"));
    const app = createAppHandler(empty);
    const s = createServer((req, res) => void app(req, res, new URL(req.url ?? "/", "http://x")));
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/`);
    expect(r.status).toBe(503);
    s.close();
    await rm(empty, { recursive: true, force: true });
  });
});
