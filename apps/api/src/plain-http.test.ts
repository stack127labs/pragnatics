// Pragnatics at a plain http address that isn't this machine (a LAN or
// Tailscale address, as docs/self-host.md allows): the server starts, people
// sign in and use the app, MCP keys work, and only AI app sign-in (OAuth) is
// off, with the reason in every place that would have offered it. At an
// https address, AI app sign-in is on.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine } from "@pragnatics/analytics";
import { AI_SIGN_IN_NEEDS_HTTPS, aiSignInAllowed, createAuth, setupCode } from "@pragnatics/auth";
import { createDb, resetDatabase } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "./server.ts";

const url = process.env.TEST_DATABASE_URL;
const SECRET = "p".repeat(32);

describe("aiSignInAllowed", () => {
  it("allows https and this machine's own http addresses only", () => {
    for (const ok of [
      "https://analytics.example.com",
      "https://100.64.1.2:8443",
      "http://localhost:3100",
      "http://127.0.0.1:3100",
      "http://127.8.9.10",
      "http://[::1]:3100",
    ])
      expect(aiSignInAllowed(ok), ok).toBe(true);
    for (const no of [
      "http://192.168.1.5:3100",
      "http://100.64.10.20:3100",
      "http://my-server:3100",
      "http://localhost.example.com",
      "not an address",
    ])
      expect(aiSignInAllowed(no), no).toBe(false);
  });
});

/** A server whose public address is `publicFor(port)`, reached at 127.0.0.1. */
async function startServer(conn: ReturnType<typeof createDb>, publicFor: (port: number) => string) {
  const dir = await mkdtemp(join(tmpdir(), "pragnatics-plain-http-"));
  const server: Server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const local = `http://127.0.0.1:${port}`;
  const publicUrl = publicFor(port);
  // Throws "MCP resource URL must use HTTPS" if OAuth is set up on plain http.
  const auth = createAuth({ db: conn.db, secret: SECRET, publicUrl });
  server.on(
    "request",
    createApi(
      { db: conn.db, analytics: new AnalyticsEngine(dir) },
      { auth, publicUrl, webDist: dir },
    ),
  );
  const stop = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  };
  return { local, publicUrl, origin: new URL(publicUrl).origin, stop };
}

describe.skipIf(!url)("a plain http address", () => {
  let conn: ReturnType<typeof createDb>;
  let s: Awaited<ReturnType<typeof startServer>>;
  let cookie = "";

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    s = await startServer(conn, (port) => `http://192.168.50.7:${port}`);
    const setup = await fetch(`${s.local}/api/setup`, {
      method: "POST",
      headers: { origin: s.origin, "content-type": "application/json" },
      body: JSON.stringify({
        code: (await setupCode(conn.db)) ?? "",
        name: "Admin",
        email: "admin@example.com",
        password: "admin password 1",
      }),
    });
    expect(setup.status).toBe(200);
    cookie = setup.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  });
  afterAll(async () => {
    await s?.stop();
    await conn?.close();
  });

  const api = (method: string, path: string, body?: unknown) =>
    fetch(`${s.local}${path}`, {
      method,
      headers: { origin: s.origin, cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("signs people in and runs the app", async () => {
    const me = await api("GET", "/api/me");
    expect(me.status).toBe(200);
    expect(((await me.json()) as { email: string }).email).toBe("admin@example.com");
    const health = await fetch(`${s.local}/api/health`);
    expect(health.status).toBe(200);
  });

  it("tells the app AI sign-in is off, and why", async () => {
    const r = await api("GET", "/api/approvals");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      approvals: [],
      aiSignIn: false,
      aiSignInNote: AI_SIGN_IN_NEEDS_HTTPS,
      // The server's own address, whatever address the page was opened at.
      mcpUrl: `${s.publicUrl}/mcp`,
    });
  });

  it("answers the MCP with an MCP key", async () => {
    const made = await api("POST", "/api/keys", { name: "cli", projects: "all", purpose: "mcp" });
    expect(made.status).toBe(200);
    const { key } = (await made.json()) as { key: string };
    const r = await fetch(`${s.local}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      }),
    });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("Pragnatics");
  });

  it("refuses the MCP without a key, naming HTTPS and MCP keys, not a sign-in", async () => {
    const r = await fetch(`${s.local}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBeNull();
    const body = (await r.json()) as { error: { message: string } };
    expect(body.error.message).toBe(AI_SIGN_IN_NEEDS_HTTPS);
  });

  it("has no OAuth addresses, and says why", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/api/auth/oauth2/authorize?client_id=x",
    ]) {
      const r = await fetch(`${s.local}${path}`);
      expect(r.status, path).toBe(404);
      expect(((await r.json()) as { error: string }).error, path).toBe(AI_SIGN_IN_NEEDS_HTTPS);
    }
    const register = await fetch(`${s.local}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:9/cb"] }),
    });
    expect(register.status).toBe(404);
  });
});

describe.skipIf(!url)("an https address", () => {
  let conn: ReturnType<typeof createDb>;
  let s: Awaited<ReturnType<typeof startServer>>;

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    s = await startServer(conn, () => "https://analytics.example.com");
  });
  afterAll(async () => {
    await s?.stop();
    await conn?.close();
  });

  it("offers AI app sign-in: the MCP points to its sign-in details", async () => {
    const meta = await fetch(`${s.local}/.well-known/oauth-protected-resource/mcp`);
    expect(meta.status).toBe(200);
    expect(((await meta.json()) as { resource: string }).resource).toBe(
      "https://analytics.example.com/mcp",
    );
    const r = await fetch(`${s.local}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("resource_metadata");
  });
});
