import { createDb, resetDatabase } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Auth, createAuth } from "./auth.ts";

const url = process.env.TEST_DATABASE_URL;
const BASE = "http://127.0.0.1:3999";

describe.skipIf(!url)("Better Auth 1.7.18 as Pragnatics uses it", () => {
  let conn: ReturnType<typeof createDb>;
  let auth: Auth;
  const call = (path: string, init: RequestInit = {}) =>
    auth.handler(new Request(`${BASE}${path}`, init));

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    auth = createAuth({ db: conn.db, secret: "s".repeat(16) + "t".repeat(16), publicUrl: BASE });
  });
  afterAll(async () => {
    await conn?.close();
  });

  it("makes an account, signs in and keeps the admin flag server-only", async () => {
    const made = await auth.api.signUpEmail({
      body: { email: "a@example.com", password: "correct horse 1", name: "A" },
    });
    expect(made.user.email).toBe("a@example.com");
    const signIn = await call("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ email: "a@example.com", password: "correct horse 1" }),
    });
    expect(signIn.status).toBe(200);
    const cookie = signIn.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("pragnatics.session_token");
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: cookie.split(";")[0] ?? "" }),
    });
    expect(session?.user.email).toBe("a@example.com");
    expect((session?.user as { isAdmin?: boolean } | undefined)?.isAdmin).toBe(false);
  });

  it("makes API keys that are verified and carry their limits", async () => {
    const user = (
      await auth.api.signUpEmail({
        body: { email: "b@example.com", password: "correct horse 2", name: "B" },
      })
    ).user;
    const made = await auth.api.createApiKey({
      body: { userId: user.id, name: "script", metadata: { projects: "all", access: "read" } },
    });
    expect(made.key.startsWith("prg_")).toBe(true);
    const ok = await auth.api.verifyApiKey({ body: { key: made.key } });
    expect(ok.valid).toBe(true);
    expect(ok.key?.referenceId).toBe(user.id);
    expect(ok.key?.metadata).toEqual({ projects: "all", access: "read" });
    const bad = await auth.api.verifyApiKey({ body: { key: `${made.key}x` } });
    expect(bad.valid).toBe(false);
  });

  it("publishes OAuth discovery for the MCP", async () => {
    const prm = await call("/.well-known/oauth-protected-resource/mcp");
    expect(prm.status).toBe(200);
    const body = (await prm.json()) as Record<string, unknown>;
    expect(body.resource).toBe(`${BASE}/mcp`);
    expect(body.scopes_supported).toEqual(["pragnatics:read"]);
    const as = await call("/.well-known/oauth-authorization-server/api/auth");
    expect(((await as.json()) as { issuer: string }).issuer).toBe(`${BASE}/api/auth`);
  });
});
