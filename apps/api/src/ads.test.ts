// Ad connectors over the API: AdSense's "Sign in with
// Google" (start, Google's callback with state and PKCE, the accounts list,
// the add), a pasted key (Mediavine, MGID), and the ads stats routes. Google,
// AdSense and Mediavine are a local server answering from the saved answers.

import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine } from "@pragnatics/analytics";
import { createAuth, setupCode } from "@pragnatics/auth";
import { createAdClient, gamReportName } from "@pragnatics/connectors";
import { decryptSecret } from "@pragnatics/core";
import { createDb, eq, resetDatabase, schema } from "@pragnatics/db";
import type { SetupClients } from "@pragnatics/sync";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { returnPath, withQuery } from "./ads.ts";
import { createApi } from "./server.ts";

vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

// biome-ignore lint/suspicious/noExplicitAny: JSON answers are checked by the tests themselves.
type Json = Record<string, any>;

const url = process.env.TEST_DATABASE_URL;
const SECRET = "test-secret-that-is-long-enough-123456";
const SECRET_KEY = randomBytes(32).toString("base64");
const OAUTH = { clientId: "test-client.apps", clientSecret: "test-client-secret-xyz" };
const REFRESH = "refresh-token-from-google-abc";
const MV_TOKEN = "mv_pat_test_token_123";
const MGID_TOKEN = "mgid_test_token_0123456789abcdef";
const GAM_KEY = JSON.stringify({
  type: "service_account",
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
});
const GAM = "/gam/v1/networks/21700000";
const ACCOUNT = "pub-1234567890123456";
const SITE = `${ACCOUNT}/ca-pub-1234567890123456:1111`;

describe("AdSense sign-in return path", () => {
  it("keeps the redirect on Pragnatics after the browser normalizes it", () => {
    expect(returnPath("/p/site/settings?tab=ads")).toBe("/p/site/settings?tab=ads");
    expect(returnPath("/a/./b/../c")).toBe("/a/c");
    for (const path of [
      "/.//evil.example",
      "/a/..//evil.example",
      "//evil",
      "/\\evil",
      "https://x/",
    ])
      expect(() => returnPath(path)).toThrow(/path on Pragnatics/);
    // A path saved before this check still can't leave Pragnatics.
    expect(withQuery("/.//evil.example", { adsenseFlow: "1" })).toBe("/?adsenseFlow=1");
    expect(withQuery("/p/site", { adsenseFlow: "1" })).toBe("/p/site?adsenseFlow=1");
  });
});

const fixture = (path: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../../packages/connectors/src/${path}.json`, import.meta.url), "utf8"),
  );

/** The PKCE challenge Google was sent, by state, to check the verifier at the token call. */
const challenges = new Map<string, string>();
let lastChallenge = "";
/** Display names of the Ad Manager reports the fake network was asked to make. */
const gamMade: string[] = [];

function services() {
  return createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://x");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (u.pathname === "/token") {
        const form = new URLSearchParams(text);
        // A service account's signed request (Ad Manager).
        if (form.get("grant_type") === "urn:ietf:params:oauth:grant-type:jwt-bearer")
          return send(200, { access_token: "gam-access", expires_in: 3600 });
        if (form.get("client_secret") !== OAUTH.clientSecret)
          return send(401, { error: "invalid_client" });
        if (form.get("grant_type") === "authorization_code") {
          const verifier = form.get("code_verifier") ?? "";
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          if (form.get("code") !== "good-code" || challenge !== lastChallenge)
            return send(400, { error: "invalid_grant" });
          return send(200, {
            access_token: "access-1",
            refresh_token: REFRESH,
            scope: "https://www.googleapis.com/auth/adsense.readonly",
          });
        }
        if (form.get("refresh_token") !== REFRESH) return send(400, { error: "invalid_grant" });
        return send(200, { access_token: "access-2", expires_in: 3600 });
      }
      if (u.pathname.startsWith("/gam/v1/")) {
        if (req.headers.authorization !== "Bearer gam-access")
          return send(401, { error: { status: "UNAUTHENTICATED" } });
        if (u.pathname === "/gam/v1/networks") return send(200, fixture("gam/fixtures/networks"));
        if (u.pathname === GAM) return send(200, fixture("gam/fixtures/network"));
        if (u.pathname === `${GAM}/reports`) {
          if (req.method === "POST") gamMade.push(JSON.parse(text).displayName);
          return send(200, req.method === "GET" ? { reports: [] } : fixture("gam/fixtures/report"));
        }
        if (u.pathname === `${GAM}/reports/555`) return send(200, fixture("gam/fixtures/report"));
        if (u.pathname === `${GAM}/reports/555:run`)
          return send(200, fixture("gam/fixtures/run-done"));
        if (u.pathname === `${GAM}/reports/555/results/999:fetchRows`)
          return send(200, { rows: [] });
      }
      if (u.pathname === "/v2/pub/account/700001/website-custom-report") {
        if (req.headers.authorization !== `Bearer ${MGID_TOKEN}`)
          return send(401, { errors: ["Missing or invalid authorization token"] });
        return send(200, fixture("mgid/fixtures/days"));
      }
      if (u.pathname.startsWith("/v2/")) {
        if (req.headers.authorization !== "Bearer access-2")
          return send(401, { error: { status: "UNAUTHENTICATED" } });
        if (u.pathname === "/v2/accounts") return send(200, fixture("adsense/fixtures/accounts"));
        if (u.pathname === `/v2/accounts/${ACCOUNT}/sites`)
          return send(200, fixture("adsense/fixtures/sites"));
        if (u.pathname === `/v2/accounts/${ACCOUNT}/reports:generate`)
          return send(200, fixture("adsense/fixtures/report-days"));
      }
      if (u.pathname.startsWith("/v1/")) {
        if (req.headers.authorization !== `Bearer ${MV_TOKEN}`)
          return send(401, { error: "Unauthorized" });
        if (u.pathname === "/v1/me") return send(200, fixture("mediavine/fixtures/me"));
        if (u.pathname === "/v1/site-reports/9367/earnings")
          return send(200, fixture("mediavine/fixtures/earnings"));
      }
      send(404, { error: `No fake for ${u.pathname}` });
    });
  });
}

describe.skipIf(!url)("Ad connectors API", () => {
  let conn: ReturnType<typeof createDb>;
  let server: Server;
  let fake: Server;
  let base = "";
  let fakeBase = "";
  let dir = "";
  let site = "";
  let adminCookie = "";
  let managerCookie = "";
  const answers: string[] = [];

  const call = async (cookie: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    const text = await r.text();
    answers.push(text);
    return {
      status: r.status,
      json: (text ? JSON.parse(text) : {}) as Json,
      location: r.headers.get("location"),
    };
  };
  const signIn = async (email: string, password: string) => {
    const r = await fetch(`${base}/api/sign-in`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    expect(r.status).toBe(200);
    return r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  };

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-ads-"));
    fake = services();
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    fakeBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    const clients = {
      ads: (type, secret, config, report) =>
        createAdClient(type, config, secret, {
          ...report,
          baseUrl:
            type === "adsense"
              ? `${fakeBase}/v2`
              : type === "gam"
                ? `${fakeBase}/gam/v1`
                : fakeBase,
          tokenUrl: `${fakeBase}/token`,
          oauth: OAUTH,
          spacingMs: 0,
        }),
    } as SetupClients;
    server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = createAuth({ db: conn.db, secret: SECRET, publicUrl: base });
    server.on(
      "request",
      createApi(
        { db: conn.db, analytics: new AnalyticsEngine(dir) },
        {
          auth,
          publicUrl: base,
          secretKey: SECRET_KEY,
          setupClients: clients,
          googleOAuth: OAUTH,
          googleTokenUrl: `${fakeBase}/token`,
        },
      ),
    );
    const code = (await setupCode(conn.db)) ?? "";
    const setup = await fetch(`${base}/api/setup`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({
        code,
        name: "Admin",
        email: "admin@example.com",
        password: "admin password 1",
      }),
    });
    expect(setup.status).toBe(200);
    adminCookie = await signIn("admin@example.com", "admin password 1");
    site = (await call(adminCookie, "POST", "/api/projects", { name: "Site" })).json.id;
    const made = await call(adminCookie, "POST", `/api/projects/${site}/members`, {
      email: "manager@example.com",
      role: "manager",
      name: "Manager",
      password: "starting password 1",
    });
    expect(made.status).toBe(200);
    managerCookie = await signIn("manager@example.com", "starting password 1");
    await call(managerCookie, "POST", "/api/account/password", { keep: true });
  });
  afterAll(async () => {
    server?.close();
    fake?.close();
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const start = async (cookie = adminCookie, returnTo: unknown = "/p/site/settings") => {
    const r = await call(cookie, "POST", `/api/projects/${site}/ads/adsense/oauth/start`, {
      returnTo,
    });
    if (r.status !== 201) return { ...r, state: "", consent: null };
    const consent = new URL(r.json.url);
    lastChallenge = consent.searchParams.get("code_challenge") ?? "";
    challenges.set(consent.searchParams.get("state") ?? "", lastChallenge);
    return { ...r, state: consent.searchParams.get("state") ?? "", consent };
  };
  const callback = (cookie: string, query: string) =>
    call(cookie, "GET", `/api/oauth/google/callback?${query}`);

  it("signs in with Google, lists AdSense sites and adds one", async () => {
    const s = await start();
    expect(s.status).toBe(201);
    expect(s.consent?.origin).toBe("https://accounts.google.com");
    expect(s.consent?.searchParams.get("redirect_uri")).toBe(`${base}/api/oauth/google/callback`);
    expect(s.consent?.searchParams.get("access_type")).toBe("offline");
    expect(s.consent?.searchParams.get("prompt")).toBe("consent");
    expect(s.consent?.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/adsense.readonly",
    );
    // Before the callback: waiting.
    const waiting = await call(
      adminCookie,
      "GET",
      `/api/projects/${site}/ads/adsense/oauth/${s.json.flowId}`,
    );
    expect(waiting.json).toMatchObject({ status: "waiting", sites: [] });

    const back = await callback(adminCookie, `state=${s.state}&code=good-code`);
    expect(back.status).toBe(302);
    expect(back.location).toBe(`/p/site/settings?adsenseFlow=${s.json.flowId}`);
    // The state is used once.
    expect((await callback(adminCookie, `state=${s.state}&code=good-code`)).location).toBe(
      `/p/site/settings?adsenseFlow=${s.json.flowId}`,
    );

    const listed = await call(
      adminCookie,
      "GET",
      `/api/projects/${site}/ads/adsense/oauth/${s.json.flowId}`,
    );
    expect(listed.status).toBe(200);
    expect(listed.json.status).toBe("signed_in");
    expect(listed.json.sites.map((x: Json) => [x.id, x.wholeAccount])).toEqual([
      [ACCOUNT, true],
      [SITE, false],
      [`${ACCOUNT}/ca-pub-1234567890123456:2222`, false],
    ]);

    const added = await call(adminCookie, "POST", `/api/projects/${site}/connectors`, {
      type: "adsense",
      flow: s.json.flowId,
      site: SITE,
    });
    expect(added.status).toBe(201);
    expect(added.json.connector).toMatchObject({ type: "adsense", label: `example.com (${SITE})` });
    const [row] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, added.json.connector.id));
    expect(row?.config).toMatchObject({
      accountId: ACCOUNT,
      siteId: "ca-pub-1234567890123456:1111",
      domain: "example.com",
      timeZone: "America/New_York",
    });
    const [key] = await conn.db
      .select()
      .from(schema.connectorCredentials)
      .where(eq(schema.connectorCredentials.connectorId, row?.id ?? ""));
    expect(JSON.parse(decryptSecret(key?.secretEncrypted ?? "", SECRET_KEY))).toEqual({
      refreshToken: REFRESH,
    });
    // The sign-in is used up.
    const gone = await call(
      adminCookie,
      "GET",
      `/api/projects/${site}/ads/adsense/oauth/${s.json.flowId}`,
    );
    expect(gone.status).toBe(400);
    expect(await conn.db.$count(schema.adOauthFlows)).toBe(0);
  });

  it("refuses a wrong state, another person's sign-in, a bad return path and a wrong code", async () => {
    expect((await callback(adminCookie, "state=nope&code=good-code")).status).toBe(400);
    const s = await start();
    expect((await callback(managerCookie, `state=${s.state}&code=good-code`)).status).toBe(403);
    expect((await start(adminCookie, "//evil.example/x")).status).toBe(400);
    expect((await start(adminCookie, "https://evil.example/")).status).toBe(400);
    // Paths that a browser normalizes to another site ("//evil.example").
    for (const path of [
      "/.//evil.example",
      "/a/..//evil.example",
      "/%2e//evil.example",
      "/./\\evil",
    ])
      expect((await start(adminCookie, path)).status).toBe(400);
    const bad = await callback(adminCookie, `state=${s.state}&code=wrong-code`);
    expect(bad.location).toBe(`/p/site/settings?adsenseFlow=${s.json.flowId}&adsenseError=1`);
    const failed = await call(
      adminCookie,
      "GET",
      `/api/projects/${site}/ads/adsense/oauth/${s.json.flowId}`,
    );
    expect(failed.json).toMatchObject({ status: "failed" });
    const s2 = await start();
    const denied = await callback(adminCookie, `state=${s2.state}&error=access_denied`);
    expect(denied.location).toContain("adsenseError=1");
  });

  it("adds Mediavine with a pasted token, after listing its sites", async () => {
    const checked = await call(adminCookie, "POST", `/api/projects/${site}/connectors/check`, {
      type: "mediavine",
      token: MV_TOKEN,
    });
    expect(checked.status).toBe(200);
    expect(checked.json.sites[0]).toMatchObject({
      id: "9367",
      domain: "example.com",
      alreadyInProject: false,
    });
    const refused = await call(adminCookie, "POST", `/api/projects/${site}/connectors/check`, {
      type: "mediavine",
      token: "wrong",
    });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/(didn't accept|refused) this key/);
    const added = await call(adminCookie, "POST", `/api/projects/${site}/connectors`, {
      type: "mediavine",
      token: MV_TOKEN,
      site: "9367",
    });
    expect(added.status).toBe(201);
    expect(added.json.connector).toMatchObject({ type: "mediavine", label: "example.com (9367)" });
    // Its settings: the page limit can change.
    const settings = await call(
      adminCookie,
      "GET",
      `/api/projects/${site}/connectors/${added.json.connector.id}/settings`,
    );
    expect(settings.json.settings.find((x: Json) => x.key === "pageLimit")).toMatchObject({
      value: 1_000_000,
      editable: true,
    });
  });

  it("adds MGID with a pasted client ID and token; it has no page setting", async () => {
    // MGID does not say its currency: the owner must give a real ISO 4217 code.
    for (const [currency, error] of [
      [undefined, /MGID's API does not say which currency its revenue is in: send "currency"/],
      ["XYZ", /"currency" must be a 3-letter ISO 4217 currency code/],
      ["dollars", /"currency" must be a 3-letter ISO 4217 currency code/],
    ] as const) {
      for (const path of ["connectors/check", "connectors"]) {
        const missing = await call(adminCookie, "POST", `/api/projects/${site}/${path}`, {
          type: "mgid",
          clientId: "700001",
          token: MGID_TOKEN,
          site: "example.com",
          ...(currency ? { currency } : {}),
        });
        expect(missing.status).toBe(400);
        expect(missing.json.error).toMatch(error);
      }
    }
    const checked = await call(adminCookie, "POST", `/api/projects/${site}/connectors/check`, {
      type: "mgid",
      clientId: "700001",
      token: MGID_TOKEN,
      currency: "EUR",
    });
    expect(checked.status).toBe(200);
    expect(checked.json.sites).toEqual([
      {
        id: "example.com",
        name: "example.com",
        domain: "example.com",
        label: "example.com",
        alreadyInProject: false,
      },
    ]);
    const refused = await call(adminCookie, "POST", `/api/projects/${site}/connectors/check`, {
      type: "mgid",
      clientId: "700001",
      token: "wrong",
      currency: "EUR",
    });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/MGID (didn't accept|refused) this key/);
    const added = await call(adminCookie, "POST", `/api/projects/${site}/connectors`, {
      type: "mgid",
      clientId: "700001",
      token: MGID_TOKEN,
      site: "example.com",
      currency: "eur",
    });
    expect(added.status).toBe(201);
    expect(added.json.connector).toMatchObject({ type: "mgid" });
    const settings = await call(
      adminCookie,
      "GET",
      `/api/projects/${site}/connectors/${added.json.connector.id}/settings`,
    );
    expect(settings.json.settings.find((x: Json) => x.key === "pageLimit")).toBeUndefined();
    const [row] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.type, "mgid"));
    // Stored upper case, in the settings (never in the secret).
    expect(row?.config).toMatchObject({
      siteId: "example.com",
      domain: "example.com",
      currency: "EUR",
    });
    const [key] = await conn.db
      .select()
      .from(schema.connectorCredentials)
      .where(eq(schema.connectorCredentials.connectorId, row?.id ?? ""));
    expect(JSON.parse(decryptSecret(key?.secretEncrypted ?? "", SECRET_KEY))).toEqual({
      clientId: "700001",
      token: MGID_TOKEN,
    });
    // A key change keeps the connector's currency: none given, or the same one.
    const keyPath = `/api/projects/${site}/connectors/${added.json.connector.id}/key`;
    const otherCurrency = await call(adminCookie, "PUT", keyPath, {
      clientId: "700001",
      token: MGID_TOKEN,
      currency: "USD",
    });
    expect(otherCurrency.status).toBe(400);
    expect(otherCurrency.json.error).toMatch(/stores revenue in EUR, so "currency" must be EUR/);
    expect(
      (await call(adminCookie, "PUT", keyPath, { clientId: "700001", token: MGID_TOKEN })).status,
    ).toBe(200);
    expect(
      (
        await call(adminCookie, "PUT", keyPath, {
          clientId: "700001",
          token: MGID_TOKEN,
          currency: "eur",
        })
      ).status,
    ).toBe(200);
  });

  it("adds Google Ad Manager with a service account key, in the network's time zone", async () => {
    const checked = await call(adminCookie, "POST", `/api/projects/${site}/connectors/check`, {
      type: "gam",
      key: GAM_KEY,
    });
    expect(checked.status).toBe(200);
    expect(checked.json).toEqual({
      email: "pragnatics@example.iam.gserviceaccount.com",
      sites: [
        {
          id: "21700000",
          name: "Example Media",
          domain: null,
          label: "Example Media (21700000, every site)",
          alreadyInProject: false,
        },
      ],
    });
    const bad = await call(adminCookie, "POST", `/api/projects/${site}/connectors/check`, {
      type: "gam",
      key: "{}",
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/not a service account key/);
    const added = await call(adminCookie, "POST", `/api/projects/${site}/connectors`, {
      type: "gam",
      key: GAM_KEY,
      site: "21700000",
    });
    expect(added.status).toBe(201);
    const [row] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.type, "gam"));
    expect(row?.config).toMatchObject({
      networkCode: "21700000",
      domain: "Example Media",
      timeZone: "America/New_York",
    });
    // The setup proof made the connector's own hidden report: named after the
    // ID the connector was then saved with, so the sync reuses it.
    expect(gamMade).toEqual([gamReportName(row?.id ?? "")]);
    // A key change proves access with the same report (the fake never lists it, so it is made again).
    const changed = await call(
      adminCookie,
      "PUT",
      `/api/projects/${site}/connectors/${added.json.connector.id}/key`,
      { key: GAM_KEY },
    );
    expect(changed.status).toBe(200);
    expect(gamMade).toEqual([gamReportName(row?.id ?? ""), gamReportName(row?.id ?? "")]);
  });

  it("answers the ads stats routes", async () => {
    const [mv] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.type, "mediavine"));
    await conn.db.insert(schema.adDaily).values({
      connectorId: mv?.id ?? "",
      date: "2026-11-02",
      currency: "USD",
      revenue: "4.5",
      impressions: 10,
      pageviews: 300,
    });
    await conn.db
      .insert(schema.adDayState)
      .values({ connectorId: mv?.id ?? "", date: "2026-11-02", state: "final", pages: true });
    const totals = await call(
      adminCookie,
      "GET",
      `/api/projects/${site}/ads/totals?connector=${mv?.id}&from=2026-11-01&to=2026-11-03`,
    );
    expect(totals.status).toBe(200);
    expect(totals.json.totals).toMatchObject({ revenue: "4.5", networkPageviews: 300, rpm: 15 });
    for (const path of ["over-time", "pages"])
      expect((await call(adminCookie, "GET", `/api/projects/${site}/ads/${path}`)).status).toBe(
        200,
      );
    expect((await call(adminCookie, "GET", `/api/projects/${site}/ads/page`)).status).toBe(400);
  });

  it("never answers a secret", () => {
    const all = answers.join("\n");
    for (const secret of [REFRESH, OAUTH.clientSecret, MV_TOKEN, MGID_TOKEN, "PRIVATE KEY"])
      expect(all).not.toContain(secret);
  });
});
