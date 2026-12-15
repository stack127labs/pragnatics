import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine } from "@pragnatics/analytics";
import { createAuth, setupCode } from "@pragnatics/auth";
import {
  BingClient,
  createAdClient,
  Ga4Client,
  GithubClient,
  GscClient,
  resetGithubBudgets,
  UmamiClient,
} from "@pragnatics/connectors";
import { decryptSecret } from "@pragnatics/core";
import { createDb, eq, linkConnector, resetDatabase, schema, sql } from "@pragnatics/db";
import type { SetupClients } from "@pragnatics/sync";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApi } from "./server.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

// biome-ignore lint/suspicious/noExplicitAny: JSON answers are checked by the tests themselves.
type Json = Record<string, any>;

const url = process.env.TEST_DATABASE_URL;
const SECRET = "test-secret-that-is-long-enough-123456";
const SECRET_KEY = randomBytes(32).toString("base64");

const fixture = (path: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../../packages/connectors/src/${path}.json`, import.meta.url), "utf8"),
  );

/** Throwaway service account keys made for the test; never real ones. */
const makeKey = (email: string) =>
  JSON.stringify({
    type: "service_account",
    client_email: email,
    private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString(),
  });
const GOOD_KEY = makeKey("pragnatics@example.iam.gserviceaccount.com");
const EMPTY_KEY = makeKey("empty@example.iam.gserviceaccount.com");
const REFUSED_KEY = makeKey("refused@example.iam.gserviceaccount.com");
const BING_KEY = "bing-key-0123456789";
const OTHER_BING_KEY = "bing-key-other-98765";
const GITHUB_TOKEN = "github_pat_test_0123456789";
const UMAMI_KEY = "umami-key-0123456789";
const UMAMI_PASSWORD = "umami password 123";
/** Works only at the capitalised address /UMAMI, not at /umami. */
const UMAMI_UPPER_KEY = "umami-upper-only-key-55555";
/** Longer than the 200 characters of an error answer Pragnatics reads. */
const LONG_UMAMI_KEY = `umami-long-${randomBytes(150).toString("hex")}`;
/** The token a Umami login gives: made by the service, never sent by the person. */
const UMAMI_LOGIN_TOKEN = "umami-login-token-7777777";
const WEBSITE = "7f0d0b9e-1111-4222-8333-944444444444";
/** A second Umami website: a shop whose paths are case-sensitive. */
const SHOP_WEBSITE = "2b3c4d5e-6f70-4a81-9b2c-3d4e5f6a7b8c";
const REPO_ID = 1240679185;
const PROPERTY = "412345678";
const SECRETS = [
  GOOD_KEY,
  EMPTY_KEY,
  REFUSED_KEY,
  // One line of each private key, as it would appear inside any text.
  ...[GOOD_KEY, EMPTY_KEY, REFUSED_KEY].map((k) => JSON.parse(k).private_key.split("\n")[2]),
  BING_KEY,
  OTHER_BING_KEY,
  GITHUB_TOKEN,
  UMAMI_KEY,
  UMAMI_PASSWORD,
  UMAMI_UPPER_KEY,
  LONG_UMAMI_KEY.slice(0, 40),
  UMAMI_LOGIN_TOKEN,
];

/** Requests that reached the address a Umami redirect points at. */
let privateHits = 0;
/** For each Umami client setup made: whether it may connect only to a public address. */
const umamiPublicOnly: boolean[] = [];
/**
 * The fake services run at 127.0.0.1, a private address that managers may
 * not give for Umami. Tests treat it as public unless this is true.
 */
let fakeIsPrivate = false;

/**
 * One local server that answers like Google (token, Search Console, GA4),
 * Bing Webmaster Tools, GitHub and Umami, from the saved answers.
 */
function services() {
  return createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://x");
      const path = decodeURIComponent(u.pathname);
      const auth = req.headers.authorization ?? "";
      const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };
      // Google: the token names the key that asked for it.
      if (path === "/token") {
        const assertion = new URLSearchParams(text).get("assertion") ?? "";
        const { iss } = JSON.parse(
          Buffer.from(assertion.split(".")[1] ?? "", "base64url").toString(),
        ) as { iss: string };
        if (iss.startsWith("refused@"))
          return send(400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
        return send(200, { access_token: `token-for-${iss}`, expires_in: 3599 });
      }
      const google = auth.replace("Bearer token-for-", "");
      if (path === "/webmasters/v3/sites")
        return send(
          200,
          google.startsWith("empty@")
            ? {}
            : {
                siteEntry: [
                  { siteUrl: "sc-domain:example.com", permissionLevel: "siteRestrictedUser" },
                  { siteUrl: "https://other.example/", permissionLevel: "siteOwner" },
                ],
              },
        );
      if (path.endsWith("/searchAnalytics/query"))
        return send(200, { rows: [], responseAggregationType: "byProperty" });
      if (path === "/v1beta/accountSummaries")
        return send(
          200,
          google.startsWith("empty@") ? {} : fixture("ga4/fixtures/account-summaries"),
        );
      if (path === `/v1beta/properties/${PROPERTY}:runReport`)
        return send(200, fixture("ga4/fixtures/daily-rates"));
      if (path === `/v1beta/properties/${PROPERTY}`)
        return send(200, fixture("ga4/fixtures/property"));
      // Bing: the key is in the query string.
      if (path === "/GetUserSites" || path === "/GetRankAndTrafficStats") {
        const key = u.searchParams.get("apikey");
        if (key !== BING_KEY && key !== OTHER_BING_KEY)
          return send(400, { ErrorCode: 3, Message: "ERROR!!! InvalidApiKey" });
        if (path === "/GetRankAndTrafficStats")
          return send(200, fixture("bing/fixtures/GetRankAndTrafficStats"));
        return send(200, {
          d: [
            { Url: "https://example.com/", IsVerified: true },
            { Url: "https://unverified.example/", IsVerified: false },
          ],
        });
      }
      // GitHub: the token may read traffic; without one, only the public repo.
      const token = auth === `Bearer ${GITHUB_TOKEN}`;
      const expiry: Record<string, string> = token
        ? { "github-authentication-token-expiration": "2027-02-21 00:00:00 UTC" }
        : {};
      if (path === "/repos/example-org/example-repo" || path === `/repositories/${REPO_ID}`)
        return send(200, fixture("github/fixtures/repo"), expiry);
      if (path === `/repositories/${REPO_ID}/traffic/views`)
        return token
          ? send(200, fixture("github/fixtures/views"), expiry)
          : send(403, { message: "Must have push access to repository" });
      if (path.startsWith("/repos/")) return send(404, { message: "Not Found" });
      // The same Umami website at an address in capitals, where only its own key works.
      if (path.startsWith(`/UMAMI/api/websites/${WEBSITE.toUpperCase()}`)) {
        if (auth !== `Bearer ${UMAMI_UPPER_KEY}`) return send(401, { error: "Unauthorized" });
        if (path.endsWith("/stats"))
          return send(200, { pageviews: 5, visitors: 2, visits: 3, bounces: 1, totaltime: 40 });
        return send(200, { id: WEBSITE, name: "Example site", domain: "example.org" });
      }
      // A Umami whose API redirects somewhere it should not.
      if (path.startsWith("/redirect/api/")) {
        res.writeHead(302, { location: "/private-endpoint", "content-type": "application/json" });
        return res.end(JSON.stringify({ moved: "/private-endpoint" }));
      }
      if (path === "/private-endpoint") {
        privateHits++;
        return send(200, { name: "PRIVATE internal data", domain: "internal.example" });
      }
      // Umami before 3.5.0: its public settings answer, and no key works.
      if (path === "/legacy/api/config") return send(200, { cloudMode: false });
      if (path.startsWith("/legacy/api/")) return send(401, { error: "Unauthorized" });
      // A Umami that repeats the request's bearer token in its error answers.
      if (path === "/echo/api/auth/login") return send(200, { token: UMAMI_LOGIN_TOKEN });
      if (path.startsWith("/echo/api/"))
        return send(400, { error: `Bad request with ${auth}`, padding: "x".repeat(300) });
      // Umami: an API key, or a login with the username and password.
      if (path === "/umami/api/auth/login") {
        const b = JSON.parse(text || "{}") as { username?: string; password?: string };
        return b.username === "owner" && b.password === UMAMI_PASSWORD
          ? send(200, { token: UMAMI_KEY })
          : send(401, { error: "Incorrect username and/or password." });
      }
      if (path.startsWith(`/umami/api/websites/${SHOP_WEBSITE}`)) {
        if (auth !== `Bearer ${UMAMI_KEY}`) return send(401, { error: "Unauthorized" });
        if (path.endsWith("/stats"))
          return send(200, { pageviews: 5, visitors: 2, visits: 3, bounces: 1, totaltime: 40 });
        // The most viewed paths: the same page in two spellings.
        if (path.endsWith("/metrics"))
          return send(200, [
            { x: "/Guide", y: 9 },
            { x: "/pricing", y: 5 },
            { x: "/guide", y: 2 },
          ]);
        return send(200, { id: SHOP_WEBSITE, name: "Shop", domain: "https://shop.example.com/" });
      }
      // Blog websites (IDs starting with 4): a site with its own domain.
      const blog = /^\/umami\/api\/websites\/(4[0-9a-f]{7}-[0-9a-f-]{27})/.exec(path);
      if (blog) {
        if (auth !== `Bearer ${UMAMI_KEY}`) return send(401, { error: "Unauthorized" });
        if (path.endsWith("/stats"))
          return send(200, { pageviews: 1, visitors: 1, visits: 1, bounces: 0, totaltime: 1 });
        if (path.endsWith("/metrics")) return send(200, []);
        return send(200, { id: blog[1], name: "Blog", domain: "blog.example.com" });
      }
      if (path.startsWith(`/umami/api/websites/${WEBSITE}`)) {
        if (auth !== `Bearer ${UMAMI_KEY}`) return send(401, { error: "Unauthorized" });
        if (path.endsWith("/stats"))
          return send(200, { pageviews: 5, visitors: 2, visits: 3, bounces: 1, totaltime: 40 });
        return send(200, { id: WEBSITE, name: "Example site", domain: "example.org" });
      }
      send(404, { error: `No fake for ${path}` });
    });
  });
}

describe.skipIf(!url)("Connector setup API", () => {
  let conn: ReturnType<typeof createDb>;
  let server: Server;
  let fake: Server;
  let base = "";
  let fakeBase = "";
  let dir = "";
  let site = "";
  let mirror = "";
  let repos = "";
  let adminCookie = "";
  let managerCookie = "";
  let viewerCookie = "";
  /** Every answer's text, checked for secrets at the end. */
  const answers: string[] = [];

  const call = async (
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: Json }> => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    answers.push(text);
    return { status: r.status, json: JSON.parse(text) as Json };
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
  /** An account in the project, made by the admin, signed in with its password changed. */
  const person = async (projectId: string, role: string, email: string) => {
    const made = await call(adminCookie, "POST", `/api/projects/${projectId}/members`, {
      email,
      role,
      name: email,
      password: "starting password 1",
    });
    expect(made.status).toBe(200);
    const cookie = await signIn(email, "starting password 1");
    expect((await call(cookie, "POST", "/api/account/password", { keep: true })).status).toBe(200);
    return cookie;
  };
  const connectors = (projectId: string) => `/api/projects/${projectId}/connectors`;

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    resetGithubBudgets();
    dir = await mkdtemp(join(tmpdir(), "pragnatics-setup-"));
    fake = services();
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    fakeBase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
    const clients: SetupClients = {
      github: (token) => new GithubClient({ token, baseUrl: fakeBase }),
      gsc: (key) =>
        new GscClient({ key, baseUrl: fakeBase, tokenUrl: `${fakeBase}/token`, spacingMs: 0 }),
      ga4: (key) =>
        new Ga4Client({
          key,
          dataUrl: fakeBase,
          adminUrl: fakeBase,
          tokenUrl: `${fakeBase}/token`,
          spacingMs: 0,
          retryMs: 0,
        }),
      bing: (apiKey) => new BingClient({ apiKey, baseUrl: fakeBase, spacingMs: 0 }),
      umami: (baseUrl, auth, options) => {
        umamiPublicOnly.push(options?.publicOnly === true);
        return new UmamiClient({ baseUrl, auth });
      },
      addressLookup: {
        resolve: async (host) => (host === "umami.example.net" ? ["10.1.2.3"] : ["93.184.215.14"]),
        isPrivate: (a) => (a === "127.0.0.1" ? fakeIsPrivate : /^(10\.|127\.|192\.168\.)/.test(a)),
      },
      ads: (type, secret, config) =>
        createAdClient(type, config, secret, { baseUrl: fakeBase, oauth: null, spacingMs: 0 }),
    };
    server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = createAuth({ db: conn.db, secret: SECRET, publicUrl: base });
    server.on(
      "request",
      createApi(
        { db: conn.db, analytics: new AnalyticsEngine(dir) },
        { auth, publicUrl: base, secretKey: SECRET_KEY, setupClients: clients },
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
    const project = async (name: string, type = "website") =>
      (await call(adminCookie, "POST", "/api/projects", { name, type })).json.id as string;
    site = await project("Site");
    mirror = await project("Mirror");
    repos = await project("Repos", "github");
    managerCookie = await person(site, "manager", "manager@example.com");
    viewerCookie = await person(site, "viewer", "viewer@example.com");
  });
  afterAll(async () => {
    server?.close();
    fake?.close();
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("lists no connectors at first, and lets viewers read but not change", async () => {
    expect(await call(viewerCookie, "GET", connectors(site))).toEqual({
      status: 200,
      json: { connectors: [] },
    });
    const body = { type: "bing", apiKey: BING_KEY, siteUrl: "https://example.com/" };
    for (const [method, path] of [
      ["POST", `${connectors(site)}/check`],
      ["POST", connectors(site)],
      ["PUT", `${connectors(site)}/${WEBSITE}/key`],
    ] as const)
      expect((await call(viewerCookie, method, path, body)).status).toBe(403);
    // Not a project the viewer is in.
    expect((await call(viewerCookie, "GET", connectors(mirror))).status).toBe(404);
  });

  it("checks Search Console, GA4, Bing and Umami keys without saving anything", async () => {
    const check = (body: Json) => call(managerCookie, "POST", `${connectors(site)}/check`, body);
    expect(await check({ type: "gsc", key: GOOD_KEY })).toEqual({
      status: 200,
      json: {
        email: "pragnatics@example.iam.gserviceaccount.com",
        sites: [
          {
            siteUrl: "sc-domain:example.com",
            permission: "siteRestrictedUser",
            alreadyInProject: false,
          },
          { siteUrl: "https://other.example/", permission: "siteOwner", alreadyInProject: false },
        ],
      },
    });
    // No sites yet: the email to add, and an empty list.
    expect((await check({ type: "gsc", key: EMPTY_KEY })).json).toEqual({
      email: "empty@example.iam.gserviceaccount.com",
      sites: [],
    });
    const refused = await check({ type: "gsc", key: REFUSED_KEY });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toBe(
      "Google Search Console didn't accept this key (HTTP 401 invalid_grant).",
    );
    const notJson = await check({ type: "gsc", key: "not json" });
    expect([notJson.status, notJson.json.error]).toEqual([
      400,
      "The Google service account key is not valid JSON. Use the whole key file Google Cloud gives (Service accounts → Keys → Add key → JSON).",
    ]);

    expect((await check({ type: "ga4", key: GOOD_KEY })).json).toEqual({
      email: "pragnatics@example.iam.gserviceaccount.com",
      properties: [
        { id: PROPERTY, name: "Example", account: "Example Account", alreadyInProject: false },
      ],
    });
    expect((await check({ type: "ga4", key: EMPTY_KEY })).json.properties).toEqual([]);

    expect((await check({ type: "bing", apiKey: BING_KEY })).json).toEqual({
      sites: [
        { url: "https://example.com/", verified: true, alreadyInProject: false },
        { url: "https://unverified.example/", verified: false, alreadyInProject: false },
      ],
    });
    const badBing = await check({ type: "bing", apiKey: "wrong-key-1234" });
    expect(badBing.status).toBe(400);
    expect(badBing.json.error).toMatch(
      /^Bing Webmaster Tools didn't accept this key \(HTTP 400 InvalidApiKey\)/,
    );

    const umami = { type: "umami", url: `${fakeBase}/umami/`, websiteId: WEBSITE };
    expect((await check({ ...umami, apiKey: UMAMI_KEY })).json).toEqual({
      website: { name: "Example site", domain: "example.org" },
      cloud: false,
      alreadyInProject: false,
    });
    expect(
      (await check({ ...umami, username: "owner", password: UMAMI_PASSWORD })).json.website,
    ).toEqual({ name: "Example site", domain: "example.org" });
    const wrongUmami = await check({ ...umami, apiKey: "nope-nope" });
    expect(wrongUmami.status).toBe(400);
    expect(wrongUmami.json.error).toMatch(/^Umami didn't accept this key/);
    expect(
      (await check({ ...umami, apiKey: UMAMI_KEY, websiteId: "../../admin" })).json.error,
    ).toMatch(/The Umami website ID is the UUID/);
    expect((await check({ ...umami, apiKey: UMAMI_KEY, url: "ftp://x" })).json.error).toBe(
      "The Umami address must start with https:// or http://",
    );
    expect((await check({ ...umami })).json.error).toBe(
      'Send "apiKey", or "username" and "password" (self-hosted Umami)',
    );

    // Bad input, in plain words.
    expect((await check({ type: "nope" })).json.error).toBe(
      'Send "type" as one of umami, ga4, gsc, bing, github, pragnatics, adsense, mediavine, ezoic, raptive, gam, mgid, sovrn, freestar',
    );
    expect((await check({ type: "bing", apiKey: 5 })).json.error).toBe('Send "apiKey" as text');
    expect((await check({ type: "bing", apiKey: "x".repeat(1001) })).json.error).toBe(
      '"apiKey" can be at most 1000 characters',
    );
    // A website project takes no GitHub repo.
    const github = await check({ type: "github", repo: "example-org/example-repo" });
    expect([github.status, github.json.error]).toEqual([
      400,
      '"Site" is a website project. GitHub repos go in a GitHub project: make one with the project type GitHub (pnpm cli project add --name NAME --type github).',
    ]);
    expect(await conn.db.$count(schema.connectors)).toBe(0);
  });

  it("checks a GitHub repo with and without a token", async () => {
    const check = (body: Json) => call(adminCookie, "POST", `${connectors(repos)}/check`, body);
    expect(
      (
        await check({
          type: "github",
          repo: "https://github.com/example-org/example-repo",
          token: GITHUB_TOKEN,
        })
      ).json,
    ).toEqual({
      repo: { fullName: "example-org/example-repo", private: false },
      reads: { traffic: true, discussions: false },
      token: { expiresAt: "2027-02-21T00:00:00.000Z" },
      notes: [
        "The token can read traffic. Its permissions should be read-only: Metadata, Contents, Issues, Pull requests, Actions, Administration (only for traffic) and Discussions.",
        "The token expires on 2027-02-21.",
      ],
      alreadyInProject: false,
    });
    const tokenless = await check({
      type: "github",
      repo: "example-org/example-repo",
      token: null,
    });
    expect(tokenless.json).toMatchObject({
      reads: { traffic: false, discussions: false },
      token: { expiresAt: null },
    });
    expect(tokenless.json.notes[0]).toMatch(/^No token: 60 calls an hour/);
    const missing = await check({ type: "github", repo: "someone/private" });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toBe(
      "someone/private: GitHub couldn't find this repo (HTTP 404). A private repo needs a token that may read it.",
    );
    expect((await check({ type: "github", repo: "not a repo" })).json.error).toBe(
      'Give the GitHub repo as owner/name or its github.com address (got "not a repo")',
    );
    // A GitHub project takes only GitHub repos.
    expect((await check({ type: "bing", apiKey: BING_KEY })).json.error).toBe(
      '"Repos" is a GitHub project, which has only GitHub repos. A Bing connector goes in a website project.',
    );
  });

  it("adds new connectors, refuses one already in the project and lists them", async () => {
    const add = (body: Json) => call(managerCookie, "POST", connectors(site), body);
    const gsc = await add({ type: "gsc", key: GOOD_KEY, siteUrl: "sc-domain:example.com" });
    expect(gsc.status).toBe(201);
    expect(gsc.json).toMatchObject({
      linked: false,
      message:
        "Added Google Search Console for sc-domain:example.com. The first sync copies the last 16 months, newest first.",
      connector: {
        type: "gsc",
        // No name given: the project's and the service's, as the app suggests.
        name: "Site Search Console",
        label: "sc-domain:example.com",
        primary: false,
        status: "waiting",
        lastSyncAt: null,
        lastError: null,
        firstSync: { done: false, detail: "Waiting for the first sync" },
        key: {
          has: true,
          lastWorkedAt: null,
          refusedAt: null,
          refusedReason: null,
          expiresAt: null,
        },
      },
    });
    expect(gsc.json.connector).not.toHaveProperty("github");
    const again = await add({ type: "gsc", key: GOOD_KEY, siteUrl: "sc-domain:example.com" });
    expect(again).toEqual({
      status: 409,
      json: {
        error:
          '"Site" already has Google Search Console for sc-domain:example.com ("Site Search Console")',
        code: "already_in_project",
      },
    });
    // A second Search Console connector is allowed when its property does not
    // overlap this one (example.com and example.de); an overlapping one is
    // refused (packages/db/src/connectors.test.ts, "search properties").
    // A property the key cannot read.
    const unreadable = await add({ type: "gsc", key: GOOD_KEY, siteUrl: "sc-domain:nope.com" });
    expect(unreadable.status).toBe(400);
    expect(unreadable.json.error).toMatch(
      /^This key can't read sc-domain:nope.com. It can read: sc-domain:example.com, https:\/\/other.example\/. Add pragnatics@example.iam.gserviceaccount.com/,
    );
    // The check now says it is in the project.
    expect(
      (
        await call(managerCookie, "POST", `${connectors(site)}/check`, {
          type: "gsc",
          key: GOOD_KEY,
        })
      ).json.sites[0].alreadyInProject,
    ).toBe(true);

    const umami = await add({
      type: "umami",
      url: `${fakeBase}/umami`,
      websiteId: WEBSITE,
      apiKey: UMAMI_KEY,
    });
    expect(umami.status).toBe(201);
    expect(umami.json.connector).toMatchObject({
      type: "umami",
      name: "Site Umami",
      label: `${fakeBase}/umami/websites/${WEBSITE}`,
      primary: true,
    });
    expect(umami.json.message).toBe(
      "Added Umami for example.org. Its whole history copy starts within 5 minutes. It is the project's primary website analytics connector.",
    );
    // A new Umami connector asks for its whole history copy at once.
    expect(umami.json.historyCopy).toBe(true);
    const [copy] = await conn.db
      .select({ mode: schema.historyCopies.mode, status: schema.historyCopies.status })
      .from(schema.historyCopies)
      .where(eq(schema.historyCopies.connectorId, umami.json.connector.id));
    expect(copy).toEqual({ mode: "all", status: "queued" });
    // Event properties for the last 90 days unless the add says otherwise.
    const propertiesDaysOf = async (id: string) =>
      (
        await conn.db
          .select({ config: schema.connectors.config })
          .from(schema.connectors)
          .where(eq(schema.connectors.id, id))
      )[0]?.config.propertiesDays;
    expect(await propertiesDaysOf(umami.json.connector.id)).toBe(90);
    // Added by a manager: every connection the sync makes is checked for a public address.
    const [guarded] = await conn.db
      .select({ config: schema.connectors.config })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, umami.json.connector.id));
    expect(guarded?.config.publicOnly).toBe(true);
    expect(guarded?.config.privateAllowed).toBeUndefined();
    expect(umamiPublicOnly.length).toBeGreaterThan(0);
    expect(umamiPublicOnly.every(Boolean)).toBe(true);
    const badDays = await add({
      type: "umami",
      url: `${fakeBase}/umami`,
      websiteId: "4aaaaaaa-1111-4222-8333-444444444444",
      apiKey: UMAMI_KEY,
      propertiesDays: "all",
    });
    expect([badDays.status, badDays.json.error]).toEqual([
      400,
      'Send "propertiesDays" as a whole number of days from 1 to 100000, or null for all history',
    ]);
    const ga4 = await add({ type: "ga4", key: GOOD_KEY, propertyId: PROPERTY, name: " My GA4 " });
    expect(ga4.json.historyCopy).toBe(false);
    expect(ga4.json.connector).toMatchObject({
      name: "My GA4",
      label: `Example (${PROPERTY})`,
      primary: false,
    });
    const [stored] = await conn.db
      .select({ config: schema.connectors.config })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, ga4.json.connector.id));
    expect(stored?.config).toMatchObject({
      propertyId: PROPERTY,
      timeZone: "America/New_York",
      currency: "USD",
    });
    const bing = await add({ type: "bing", apiKey: BING_KEY, siteUrl: "https://example.com" });
    expect(bing.json.connector).toMatchObject({ label: "https://example.com/" });
    const unverified = await add({
      type: "bing",
      apiKey: BING_KEY,
      siteUrl: "https://unverified.example/",
    });
    expect(unverified.json.error).toBe(
      "https://unverified.example/ is not a verified site in this Bing Webmaster Tools account. Verified sites: https://example.com/",
    );

    const listed = await call(viewerCookie, "GET", connectors(site));
    expect(listed.json.connectors.map((c: Json) => [c.type, c.primary, c.status])).toEqual([
      ["gsc", false, "waiting"],
      ["umami", true, "waiting"],
      ["ga4", false, "waiting"],
      ["bing", false, "waiting"],
    ]);
    // Never synced: each is due now, Umami every 15 minutes, the others daily.
    expect(listed.json.connectors.map((c: Json) => c.schedule.every)).toEqual([
      "1d",
      "15m",
      "1d",
      "1d",
    ]);
    // Umami's history copy is queued (asked for when it was added): no regular
    // sync time while it waits or runs.
    for (const c of listed.json.connectors)
      if (c.type === "umami") expect(c.schedule.nextAt).toBeNull();
      else expect(Date.parse(c.schedule.nextAt)).toBeLessThanOrEqual(Date.now());
    expect(Object.keys(listed.json.connectors[0]).sort()).toEqual(
      [
        "firstSync",
        "id",
        "key",
        "label",
        "lastError",
        "lastSyncAt",
        "name",
        "primary",
        "schedule",
        "status",
        "type",
      ].sort(),
    );

    // Each key is stored encrypted, as the CLI stores it.
    const keys = await conn.db.select().from(schema.connectorCredentials);
    const plain = keys.map((k) => decryptSecret(k.secretEncrypted, SECRET_KEY));
    expect(plain).toContain(JSON.stringify({ apiKey: UMAMI_KEY }));
    expect(plain).toContain(JSON.stringify({ apiKey: BING_KEY }));
    expect(plain).toContain(JSON.stringify(JSON.parse(GOOD_KEY)));
  });

  it("adds GitHub repos to a GitHub project only", async () => {
    const add = (projectId: string, body: Json) =>
      call(adminCookie, "POST", connectors(projectId), body);
    const wrong = await add(site, { type: "github", repo: "example-org/example-repo" });
    expect(wrong.status).toBe(400);
    const repo = await add(repos, {
      type: "github",
      repo: "github.com/example-org/example-repo.git",
      token: GITHUB_TOKEN,
    });
    expect(repo.status).toBe(201);
    expect(repo.json.connector).toMatchObject({
      type: "github",
      name: "example-org/example-repo",
      label: "example-org/example-repo",
      primary: false,
      github: { traffic: true },
      key: { has: true },
    });
    expect(repo.json.message).toBe(
      "Added GitHub for example-org/example-repo. The first sync copies the repo's whole history.",
    );
    expect((await add(repos, { type: "github", repo: "example-org/example-repo" })).json.code).toBe(
      "already_in_project",
    );
  });

  it("links a connector already in Pragnatics after checking this project's key", async () => {
    const add = (body: Json) => call(adminCookie, "POST", connectors(mirror), body);
    // The other project's Bing key is not borrowed: a wrong key is refused.
    const refused = await add({
      type: "bing",
      apiKey: "wrong-key-1234",
      siteUrl: "https://example.com/",
    });
    expect(refused.status).toBe(400);
    const linked = await add({
      type: "bing",
      apiKey: OTHER_BING_KEY,
      siteUrl: "https://example.com/",
    });
    expect(linked.status).toBe(201);
    expect(linked.json).toMatchObject({
      linked: true,
      message:
        "Added Bing Webmaster Tools for https://example.com/. It was already in Pragnatics, so its data is here at once.",
      connector: { type: "bing", key: { has: true } },
    });
    const umami = await add({
      type: "umami",
      // The same website, written a little differently.
      url: `${fakeBase}/umami/`,
      websiteId: ` ${WEBSITE} `,
      username: "owner",
      password: UMAMI_PASSWORD,
    });
    expect(umami.json).toMatchObject({
      linked: true,
      historyCopy: false,
      connector: { primary: true },
    });
    expect(await conn.db.$count(schema.connectors, eq(schema.connectors.type, "umami"))).toBe(1);
    const audit = await conn.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.projectId, mirror));
    expect(audit.map((a) => [a.action, a.details])).toContainEqual([
      "connector.link",
      { connectorId: linked.json.connector.id, type: "bing", name: "Site Bing" },
    ]);
  });

  it("links a Umami website already in Pragnatics only with a key that works at its stored address", async () => {
    const other = (await call(adminCookie, "POST", "/api/projects", { name: "Case" })).json
      .id as string;
    // The key works at /UMAMI, but the website in Pragnatics is read at /umami: the same
    // connector key (addresses are compared in lower case), so the key must work there.
    const refused = await call(adminCookie, "POST", connectors(other), {
      type: "umami",
      url: `${fakeBase}/UMAMI`,
      websiteId: WEBSITE.toUpperCase(),
      apiKey: UMAMI_UPPER_KEY,
    });
    expect([refused.status, refused.json.error]).toEqual([
      400,
      "Umami didn't accept this key (HTTP 401).",
    ]);
    expect((await call(adminCookie, "GET", connectors(other))).json.connectors).toEqual([]);
    expect(await conn.db.$count(schema.connectors, eq(schema.connectors.type, "umami"))).toBe(1);
  });

  it("lets only admins give a private Umami address", async () => {
    const check = (cookie: string, body: Json) =>
      call(cookie, "POST", `${connectors(site)}/check`, body);
    const umami = {
      type: "umami",
      url: `${fakeBase}/umami`,
      websiteId: WEBSITE,
      apiKey: UMAMI_KEY,
    };
    fakeIsPrivate = true;
    try {
      const refused = await check(managerCookie, umami);
      expect([refused.status, refused.json.error]).toEqual([
        400,
        "127.0.0.1 is a private or local address. Only an admin can connect a Umami there; give the Umami's public address, or ask an admin to add it.",
      ]);
      // A name that resolves to a private address, the page rules suggestion and the add too.
      const named = { ...umami, url: "https://umami.example.net" };
      expect((await check(managerCookie, named)).json.error).toMatch(
        /^umami\.example\.net is a private/,
      );
      for (const path of [`${connectors(site)}/page-rules`, connectors(site)])
        expect((await call(managerCookie, "POST", path, umami)).status).toBe(400);
      expect((await check(managerCookie, { ...umami, url: "localhost:3000" })).json.error).toMatch(
        /^localhost is a private/,
      );
      // An admin may point at a Umami on this machine: its clients are not
      // limited, and the connector keeps who allowed the private address.
      umamiPublicOnly.length = 0;
      expect((await check(adminCookie, umami)).json.website).toEqual({
        name: "Example site",
        domain: "example.org",
      });
      expect(umamiPublicOnly.some(Boolean)).toBe(false);
      const local = await call(adminCookie, "POST", connectors(site), {
        ...umami,
        websiteId: "4ccccccc-1111-4222-8333-444444444444",
      });
      expect([local.status, local.json.error]).toEqual([201, undefined]);
      const [row] = await conn.db
        .select({ config: schema.connectors.config })
        .from(schema.connectors)
        .where(eq(schema.connectors.id, local.json.connector.id));
      const [admin] = await conn.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.email, "admin@example.com"));
      expect(row?.config.publicOnly).toBeUndefined();
      expect(row?.config.privateAllowed).toEqual({
        by: `admin ${admin?.id}`,
        at: expect.any(String),
      });
      const removed = await call(
        adminCookie,
        "DELETE",
        `${connectors(site)}/${local.json.connector.id}`,
      );
      expect(removed.status).toBeLessThan(300);
    } finally {
      fakeIsPrivate = false;
    }
  });

  it("refuses Umami before 3.5.0 before trying the key, and Cloud without an API key", async () => {
    const check = (body: Json) => call(managerCookie, "POST", `${connectors(site)}/check`, body);
    const old = await check({
      type: "umami",
      url: `${fakeBase}/legacy`,
      websiteId: WEBSITE,
      apiKey: "any-key-at-all",
    });
    expect([old.status, old.json.error]).toEqual([
      400,
      "This Umami is older than 3.5.0, which Pragnatics needs (older versions leave visit IDs out of their raw events). Upgrade Umami to 3.5.0 or newer, then add it again.",
    ]);
    // The address alone, before any key: the app asks this when the address is typed.
    const alone = (url: string) =>
      check({ type: "umami", url, addressOnly: true }).then((r) => [r.status, r.json]);
    expect(await alone(`${fakeBase}/legacy`)).toEqual([400, { error: old.json.error }]);
    expect(await alone(`${fakeBase}/umami`)).toEqual([
      200,
      { address: `${fakeBase}/umami`, cloud: false },
    ]);
    // Umami Cloud: its API address, and only an API key (nothing is sent to Cloud).
    expect(await alone("cloud.umami.is")).toEqual([
      200,
      { address: "https://api.umami.is/v1", cloud: true },
    ]);
    const password = await check({
      type: "umami",
      url: "https://cloud.umami.is",
      websiteId: WEBSITE,
      username: "owner",
      password: UMAMI_PASSWORD,
    });
    expect([password.status, password.json.error]).toEqual([
      400,
      "Umami Cloud signs in with an API key only. Make one in Umami Cloud (Settings → API keys) and send it as the API key.",
    ]);
  });

  it("refuses Umami redirects without reading where they point", async () => {
    const check = (body: Json) => call(managerCookie, "POST", `${connectors(site)}/check`, body);
    const redirected = await check({
      type: "umami",
      url: `${fakeBase}/redirect`,
      websiteId: WEBSITE,
      apiKey: UMAMI_KEY,
    });
    expect(redirected.status).toBe(400);
    expect(redirected.json.error).toMatch(
      /^Pragnatics couldn't check this with Umami: the address redirects somewhere else, and Pragnatics doesn't follow redirects/,
    );
    expect(privateHits).toBe(0);
  });

  it("never repeats what a service answered, even when it echoes the key or a login token", async () => {
    const check = (body: Json) => call(managerCookie, "POST", `${connectors(site)}/check`, body);
    // The service repeats the key it was sent: none of it comes back, not even its start.
    const echoed = await check({
      type: "umami",
      url: `${fakeBase}/echo`,
      websiteId: WEBSITE,
      apiKey: LONG_UMAMI_KEY,
    });
    expect([echoed.status, echoed.json.error]).toEqual([
      400,
      "Umami didn't accept the request or this key (HTTP 400).",
    ]);
    // Nor the token a login gave, which the person never sent.
    const login = await check({
      type: "umami",
      url: `${fakeBase}/echo`,
      websiteId: WEBSITE,
      username: "owner",
      password: UMAMI_PASSWORD,
    });
    expect(login.json.error).toBe("Umami didn't accept the request or this key (HTTP 400).");
    for (const text of [JSON.stringify(echoed.json), JSON.stringify(login.json)]) {
      expect(text).not.toContain(LONG_UMAMI_KEY.slice(0, 20));
      expect(text).not.toContain(UMAMI_LOGIN_TOKEN);
      expect(text).not.toContain("Bad request");
    }
  });

  it("replaces this project's key after a live check", async () => {
    const list = async (projectId: string) =>
      (await call(adminCookie, "GET", connectors(projectId))).json.connectors as Json[];
    const gsc = (await list(site)).find((c) => c.type === "gsc") as Json;
    const put = (projectId: string, id: string, body: Json) =>
      call(managerCookie, "PUT", `${connectors(projectId)}/${id}/key`, body);
    const before = await conn.db.select().from(schema.connectorCredentials);
    const refused = await put(site, gsc.id, { key: REFUSED_KEY });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatch(/^Google Search Console didn't accept this key/);
    // Nothing changed.
    expect(await conn.db.select().from(schema.connectorCredentials)).toEqual(before);
    const ok = await put(site, gsc.id, { key: GOOD_KEY });
    expect(ok.status).toBe(200);
    expect(ok.json.connector).toMatchObject({ id: gsc.id, key: { has: true } });
    expect((await put(site, gsc.id, { apiKey: BING_KEY })).json.error).toBe('Send "key" as text');

    const bing = (await list(site)).find((c) => c.type === "bing") as Json;
    expect((await put(site, bing.id, { apiKey: OTHER_BING_KEY })).status).toBe(200);
    const umami = (await list(site)).find((c) => c.type === "umami") as Json;
    expect((await put(site, umami.id, { username: "owner", password: "wrong" })).status).toBe(400);
    expect(
      (await put(site, umami.id, { username: "owner", password: UMAMI_PASSWORD })).status,
    ).toBe(200);

    // GitHub: no token removes the project's token, and with it traffic.
    const repo = (await list(repos)).find((c) => c.type === "github") as Json;
    const tokenless = await call(adminCookie, "PUT", `${connectors(repos)}/${repo.id}/key`, {
      token: null,
    });
    expect(tokenless.json.connector).toMatchObject({
      key: { has: false },
      github: { traffic: false },
    });
    const back = await call(adminCookie, "PUT", `${connectors(repos)}/${repo.id}/key`, {
      token: GITHUB_TOKEN,
    });
    expect(back.json.connector).toMatchObject({ key: { has: true }, github: { traffic: true } });

    // Unknown connectors, and ones of another project.
    expect((await put(site, WEBSITE, { key: GOOD_KEY })).status).toBe(404);
    expect((await put(site, "not-a-uuid", { key: GOOD_KEY })).status).toBe(404);
    expect((await put(site, repo.id, { token: null })).status).toBe(404);
    const audit = await conn.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "connector.key"));
    expect(audit.map((a) => a.details)).toContainEqual({
      connectorId: repo.id,
      type: "github",
      name: "example-org/example-repo",
      token: "removed",
    });
  });

  it("shows a key the sync refused, and a failing sync", async () => {
    const [bing] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.type, "bing"));
    await conn.db
      .update(schema.connectorCredentials)
      .set({ lastError: "Bing refused the key" })
      .where(eq(schema.connectorCredentials.connectorId, bing?.id ?? ""));
    const [run] = await conn.db
      .insert(schema.syncRuns)
      .values({
        connectorId: bing?.id ?? "",
        trigger: "schedule",
        status: "failed",
        finishedAt: new Date(),
        error: "No key works",
      })
      .returning();
    const item = (await call(adminCookie, "GET", connectors(site))).json.connectors.find(
      (c: Json) => c.type === "bing",
    );
    expect(item).toMatchObject({
      status: "failing",
      lastError: "No key works",
      firstSync: { done: false, detail: "Copying what Bing Webmaster Tools keeps" },
      key: { refusedReason: "Bing refused the key", refusedAt: run?.startedAt.toISOString() },
      // A failed run: tried again 15 minutes after it finished.
      schedule: {
        every: "1d",
        nextAt: new Date((run?.finishedAt?.getTime() ?? 0) + 15 * 60_000).toISOString(),
      },
    });
  });

  it("shows and changes a connector's settings, with every project's rights for a shared one", async () => {
    const list = (await call(adminCookie, "GET", connectors(site))).json.connectors as Json[];
    const id = (type: string) => list.find((c) => c.type === type)?.id as string;
    const settings = (cookie: string, type: string, body?: Json) =>
      call(cookie, body ? "PATCH" : "GET", `${connectors(site)}/${id(type)}/settings`, body);

    // Anyone in the project reads them, with what a form needs.
    const gsc = await settings(viewerCookie, "gsc");
    expect(gsc.status).toBe(200);
    expect(gsc.json).toMatchObject({
      connector: { id: id("gsc"), type: "gsc" },
      usedBy: { projects: [{ id: site, name: "Site" }], others: 0 },
      settings: [
        { key: "inspectLimit", kind: "number", value: 100, default: 100, min: 0, max: 2000 },
        { key: "queryPageLimit", value: 50_000, default: 50_000, max: 50_000, editable: true },
        { key: "hostnames", kind: "list", editable: false },
        { key: "queryAllowlist", editable: false },
        { key: "lowercasePaths", kind: "boolean", value: true, editable: false },
        { key: "mergeSlashes", kind: "boolean", value: true, editable: false },
        { key: "mergeHostnames", kind: "boolean", value: false, editable: false },
      ],
    });
    expect((await settings(viewerCookie, "gsc", { inspectLimit: 50 })).status).toBe(403);

    // A manager changes a connector only this project uses.
    const changed = await settings(managerCookie, "gsc", { inspectLimit: 50 });
    expect(changed.status).toBe(200);
    expect(changed.json.canChange).toBe(true);
    expect(changed.json.settings[0]).toMatchObject({ key: "inspectLimit", value: 50 });
    const [stored] = await conn.db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, id("gsc")));
    expect(stored?.config).toMatchObject({ siteUrl: "sc-domain:example.com", inspectLimit: 50 });
    for (const [body, error] of [
      [{ inspectLimit: 5000 }, /from 0 to 2000/],
      [{ inspectLimit: "5" }, /whole number/],
      [{ hostnames: ["x.com"] }, /"hostnames" is a page rule of the project/],
      [{ nope: 1 }, /Unknown setting "nope". .* has: inspectLimit, queryPageLimit/],
      [{}, /at least one setting/],
    ] as const) {
      const bad = await settings(managerCookie, "gsc", body);
      expect(bad.status).toBe(400);
      expect(bad.json.error).toMatch(error);
    }

    // Bing is shared with Mirror, where the manager is not a manager.
    const shared = await settings(managerCookie, "bing");
    expect(shared.json).toMatchObject({
      canChange: false,
      usedBy: { projects: [{ name: "Site" }], others: 1 },
    });
    const refused = await settings(managerCookie, "bing", { pageLimit: 10 });
    expect(refused).toMatchObject({ status: 403, json: { code: "shared_connector" } });
    expect(refused.json.error).toMatch(/needs manager rights in every project that uses it/);
    expect(refused.json.error).toMatch(/1 other project you can't see/);
    expect(refused.json.error).not.toContain("Mirror");
    const admin = await settings(adminCookie, "bing", { pageLimit: 10, pairLimit: 0 });
    expect(admin.status).toBe(200);
    expect(admin.json).toMatchObject({
      canChange: true,
      usedBy: { projects: [{ name: "Mirror" }, { name: "Site" }], others: 0 },
    });
    expect(admin.json.settings.slice(0, 2)).toMatchObject([
      { key: "pageLimit", value: 10, max: 10_000 },
      { key: "pairLimit", value: 0, max: 20_000 },
    ]);
    // Umami's own settings are shown, fixed.
    const umami = await settings(adminCookie, "umami");
    expect(umami.json.settings.map((x: Json) => [x.key, x.editable])).toEqual([
      ["importEvents", false],
      ["propertiesDays", false],
      ["saltPeriod", false],
      ["hostnames", false],
      ["queryAllowlist", false],
      ["lowercasePaths", false],
      ["mergeSlashes", false],
      ["mergeHostnames", false],
    ]);
    const audit = await conn.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "connector.settings"));
    expect(audit.map((a) => a.details)).toEqual([
      {
        connectorId: id("gsc"),
        type: "gsc",
        name: "Site Search Console",
        changed: { inspectLimit: { from: 100, to: 50 } },
      },
      {
        connectorId: id("bing"),
        type: "bing",
        name: "Site Bing",
        changed: { pageLimit: { from: 1000, to: 10 }, pairLimit: { from: 2000, to: 0 } },
      },
    ]);
  });

  it("refuses a settings change when a project the person can't manage is linked at the same time", async () => {
    const list = (await call(adminCookie, "GET", connectors(site))).json.connectors as Json[];
    const gsc = list.find((c) => c.type === "gsc")?.id as string;
    const path = `${connectors(site)}/${gsc}/settings`;
    const [before] = await conn.db
      .select({ config: schema.connectors.config })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, gsc));
    const hidden = (
      await call(adminCookie, "POST", "/api/projects", { name: "Hidden", type: "website" })
    ).json.id as string;
    let locked = () => {};
    let release = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const canRelease = new Promise<void>((resolve) => {
      release = resolve;
    });
    // An admin links the connector to Hidden while the manager's change waits.
    const holder = conn.db.transaction(async (tx) => {
      await linkConnector(tx, hidden, gsc);
      locked();
      await canRelease;
    });
    await isLocked;
    const changing = call(managerCookie, "PATCH", path, { inspectLimit: 7 });
    for (let waited = 0; ; waited += 20) {
      const [row] = await conn.db.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      if (row?.n) break;
      if (waited > 5000) throw new Error("The settings change did not wait on the connector");
      await new Promise((r) => setTimeout(r, 20));
    }
    release();
    await holder;
    const refused = await changing;
    expect(refused).toMatchObject({ status: 403, json: { code: "shared_connector" } });
    expect(refused.json.error).toMatch(/1 other project you can't see/);
    const [after] = await conn.db
      .select({ config: schema.connectors.config })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, gsc));
    expect(after?.config).toEqual(before?.config);
    await conn.db.delete(schema.projects).where(eq(schema.projects.id, hidden));
  });

  it("renames a connector, with every project's rights and a name free in each", async () => {
    const list = async (projectId: string) =>
      (await call(adminCookie, "GET", connectors(projectId))).json.connectors as Json[];
    const id = async (type: string) =>
      (await list(site)).find((c) => c.type === type)?.id as string;
    const rename = async (cookie: string, type: string, body: Json) =>
      call(cookie, "PATCH", `${connectors(site)}/${await id(type)}`, body);
    const renames = async () =>
      (
        await conn.db
          .select()
          .from(schema.auditLog)
          .where(eq(schema.auditLog.action, "connector.rename"))
      ).map((a) => a.details);

    // A manager renames a connector only this project uses; the answer is the listed item.
    const renamed = await rename(managerCookie, "ga4", { name: "  Main GA4 " });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toEqual({
      connector: (await list(site)).find((c) => c.type === "ga4"),
    });
    expect(renamed.json.connector.name).toBe("Main GA4");
    expect(await renames()).toEqual([
      { connectorId: await id("ga4"), type: "ga4", name: "Main GA4", from: "My GA4" },
    ]);
    // The same name again: no change, nothing audited.
    expect((await rename(managerCookie, "ga4", { name: "Main GA4" })).status).toBe(200);
    expect(await renames()).toHaveLength(1);

    for (const [body, error] of [
      [{ name: "   " }, /can't be empty/],
      [{ name: "x".repeat(81) }, /at most 80 characters/],
      [{ name: "Main\nGA4" }, /control characters/],
      [{ name: 5 }, /Send "name" as text/],
      [{ name: "Ok", primary: true }, /Only "name" can be sent, not primary/],
      [{}, /Send "name"/],
    ] as const) {
      const bad = await rename(managerCookie, "ga4", body);
      expect(bad.status).toBe(400);
      expect(bad.json.error).toMatch(error);
    }
    expect((await rename(viewerCookie, "ga4", { name: "Viewer GA4" })).status).toBe(403);

    // Names are unique per project, whatever the case.
    expect(await rename(managerCookie, "ga4", { name: "site UMAMI" })).toEqual({
      status: 409,
      json: {
        error: "Another connector in Site is already called site UMAMI",
        code: "name_taken",
      },
    });

    // Bing is shared with Mirror, where the manager is not a manager.
    const shared = await rename(managerCookie, "bing", { name: "Bing" });
    expect(shared).toMatchObject({ status: 403, json: { code: "shared_connector" } });
    expect(shared.json.error).toMatch(/its name is the same in all of them/);
    expect(shared.json.error).toMatch(/1 other project you can't see/);

    // An admin gives Bing the name Mirror's next Search Console would get: the
    // new connector's default name then gets a number, and a given name must be free.
    expect((await rename(adminCookie, "bing", { name: "Mirror Search Console" })).status).toBe(200);
    const addMirror = (body: Json) => call(adminCookie, "POST", connectors(mirror), body);
    const gsc = { type: "gsc", key: GOOD_KEY, siteUrl: "https://other.example/" };
    expect(await addMirror({ ...gsc, name: "site umami" })).toMatchObject({
      status: 409,
      json: {
        error: "Another connector in Mirror is already called site umami",
        code: "name_taken",
      },
    });
    expect((await addMirror({ ...gsc, name: "Tab\there" })).json.error).toMatch(
      /control characters/,
    );
    const numbered = await addMirror(gsc);
    expect(numbered.json).toMatchObject({
      linked: false,
      connector: { name: "Mirror Search Console 2" },
    });

    // A name another project sharing the connector uses is refused too.
    expect(await rename(adminCookie, "bing", { name: "MIRROR search console 2" })).toEqual({
      status: 409,
      json: {
        error: "Another connector in Mirror is already called MIRROR search console 2",
        code: "name_taken",
      },
    });
    expect((await rename(adminCookie, "bing", { name: "Bing" })).status).toBe(200);
    expect((await list(mirror)).find((c) => c.type === "bing")?.name).toBe("Bing");

    // Linking a connector already in Pragnatics keeps its name.
    const third = (
      await call(adminCookie, "POST", "/api/projects", { name: "Third", type: "website" })
    ).json.id as string;
    const linked = await call(adminCookie, "POST", connectors(third), { ...gsc, name: "Ignored" });
    expect(linked.json).toMatchObject({
      linked: true,
      connector: { name: "Mirror Search Console 2" },
    });
    // Linking is refused when a connector there already has that name: here
    // Third's Search Console is given Bing's name, then Bing is linked to Third.
    await conn.db
      .update(schema.connectors)
      .set({ name: "BING" })
      .where(eq(schema.connectors.id, numbered.json.connector.id));
    const clash = await call(adminCookie, "POST", connectors(third), {
      type: "bing",
      apiKey: BING_KEY,
      siteUrl: "https://example.com",
    });
    expect(clash).toMatchObject({
      status: 409,
      json: {
        error:
          "Another connector in this project is already called Bing. Rename one of them first.",
        code: "name_taken",
      },
    });
    await conn.db.delete(schema.projects).where(eq(schema.projects.id, third));
    await conn.db
      .delete(schema.connectors)
      .where(eq(schema.connectors.id, numbered.json.connector.id));
  });

  it("asks the worker for a history copy, shows it and stops it", async () => {
    const list = (await call(adminCookie, "GET", connectors(site))).json.connectors as Json[];
    const path = (type: string) =>
      `${connectors(site)}/${list.find((c) => c.type === type)?.id}/history-copy`;
    // The copy asked for when Umami was added is queued; a viewer sees it.
    const first = await call(viewerCookie, "GET", path("umami"));
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({
      available: true,
      copy: { mode: "all", status: "queued", requestedBy: { email: "manager@example.com" } },
    });
    expect((await call(managerCookie, "POST", `${path("umami")}/stop`)).status).toBe(200);
    expect((await call(viewerCookie, "POST", path("umami"), {})).status).toBe(403);
    expect((await call(managerCookie, "POST", path("umami"), { mode: "fast" })).status).toBe(400);
    const asked = await call(managerCookie, "POST", path("umami"), {});
    expect(asked.status).toBe(202);
    expect(asked.json.copy).toMatchObject({
      mode: "copy",
      status: "queued",
      requestedBy: { email: "manager@example.com" },
      turns: 0,
      startedAt: null,
    });
    const again = await call(managerCookie, "POST", path("umami"), { mode: "all" });
    expect(again).toMatchObject({ status: 409, json: { code: "history_copy_running" } });
    const stopped = await call(managerCookie, "POST", `${path("umami")}/stop`);
    expect(stopped.status).toBe(200);
    expect(stopped.json.copy).toMatchObject({ status: "stopped" });
    expect(stopped.json.copy.finishedAt).not.toBeNull();
    expect((await call(managerCookie, "POST", `${path("umami")}/stop`)).status).toBe(400);
    // Other types copy their history with the regular sync.
    const gsc = await call(viewerCookie, "GET", path("gsc"));
    expect(gsc.json).toMatchObject({ available: false, note: expect.stringMatching(/16 months/) });
    expect((await call(managerCookie, "POST", path("gsc"), {})).status).toBe(400);
    const audit = await conn.db
      .select({ action: schema.auditLog.action })
      .from(schema.auditLog)
      .where(eq(schema.auditLog.projectId, site));
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(["connector.history_copy", "connector.history_copy_stop"]),
    );
    await conn.db.delete(schema.historyCopies);
  });

  it("shows a connector's sync history with filters and pages", async () => {
    const list = (await call(adminCookie, "GET", connectors(site))).json.connectors as Json[];
    const gsc = list.find((c) => c.type === "gsc")?.id as string;
    const umami = list.find((c) => c.type === "umami")?.id as string;
    const path = (id: string, query = "", projectId = site) =>
      `${connectors(projectId)}/${id}/syncs${query ? `?${query}` : ""}`;
    await conn.db.delete(schema.syncRuns);
    const at = (h: number) => new Date(Date.UTC(2026, 10, 20, h));
    const run = (
      connectorId: string,
      h: number,
      trigger: string,
      status: "success" | "partial" | "failed" | "running",
      stats: object,
      error: string | null = null,
    ) => ({
      connectorId,
      trigger,
      status,
      startedAt: at(h),
      finishedAt: status === "running" ? null : new Date(at(h).getTime() + 90_000),
      stats,
      error,
    });
    await conn.db.insert(schema.syncRuns).values([
      run(gsc, 1, "schedule", "success", {
        gsc: { days: 8, rows: 302, daily: true },
        requests: 37,
      }),
      run(gsc, 2, "manual", "partial", {
        gsc: { days: 340, rows: 6833, daily: true, historyLeft: 248 },
        requests: 2045,
      }),
      run(
        gsc,
        3,
        "schedule",
        "failed",
        { gsc: { inspected: 2, inspectLeft: 5 }, requests: 3 },
        "Search Console URL inspection failed: HTTP 500 (details removed)",
      ),
      run(gsc, 4, "reimport", "success", { gsc: { days: 1, rows: 40, daily: true } }),
      // Two runs started at the same moment: the id keeps the order stable.
      run(gsc, 5, "schedule", "success", { gsc: { days: 8, rows: 340, daily: true } }),
      run(gsc, 5, "schedule", "success", { gsc: { days: 8, rows: 338, daily: true } }),
      run(gsc, 6, "schedule", "running", {}),
      run(umami, 2, "history-copy", "partial", { pageviews: 937, visits: 566, events: 115 }),
    ]);

    const all = await call(viewerCookie, "GET", path(gsc));
    expect(all.status).toBe(200);
    expect(all.json.total).toBe(7);
    expect(all.json.next).toBeNull();
    expect(all.json.jobs).toEqual([
      { key: "daily", label: "Daily" },
      { key: "history", label: "History" },
      { key: "weekly", label: "Weekly page checks" },
    ]);
    const runs = all.json.runs as Json[];
    expect(runs.map((r) => r.startedAt)).toEqual(
      [6, 5, 5, 4, 3, 2, 1].map((h) => at(h).toISOString()),
    );
    expect(Number(runs[1]?.id)).toBeGreaterThan(Number(runs[2]?.id));
    expect(runs[0]).toMatchObject({
      result: "running",
      finishedAt: null,
      durationMs: null,
      trigger: "schedule",
      jobs: [],
      summary: "",
    });
    expect(runs[3]).toMatchObject({ trigger: "manual", summary: "40 rows for 1 day" });
    expect(runs[4]).toMatchObject({
      result: "failed",
      jobs: ["weekly"],
      summary: "2 pages checked, 5 left",
      error: "Search Console URL inspection failed: HTTP 500 (details removed)",
    });
    expect(runs[6]).toEqual({
      id: expect.any(String),
      startedAt: at(1).toISOString(),
      finishedAt: new Date(at(1).getTime() + 90_000).toISOString(),
      durationMs: 90_000,
      result: "worked",
      trigger: "schedule",
      jobs: ["daily"],
      summary: "302 rows for 8 days",
      details: [
        { label: "Days read", value: "8" },
        { label: "Rows written", value: "302" },
        { label: "Requests", value: "37" },
      ],
      error: null,
    });

    // Pages of 2, following the cursor, give the same runs in the same order.
    const seen: string[] = [];
    let next: string | null = null;
    do {
      const got = await call(
        viewerCookie,
        "GET",
        path(gsc, `limit=2${next ? `&before=${encodeURIComponent(next)}` : ""}`),
      );
      expect(got.status).toBe(200);
      expect(got.json.total).toBe(7);
      seen.push(...(got.json.runs as Json[]).map((r) => r.id as string));
      next = got.json.next;
    } while (next);
    expect(seen).toEqual(runs.map((r) => r.id));

    const ids = async (query: string) => {
      const got = await call(viewerCookie, "GET", path(gsc, query));
      expect(got.status).toBe(200);
      expect(got.json.total).toBe(got.json.runs.length);
      return (got.json.runs as Json[]).map((r) => new Date(r.startedAt).getUTCHours());
    };
    expect(await ids("result=failed")).toEqual([3]);
    expect(await ids("result=worked")).toEqual([5, 5, 4, 2, 1]);
    expect(await ids("trigger=manual")).toEqual([4, 2]);
    expect(await ids("trigger=schedule&result=worked")).toEqual([5, 5, 1]);
    expect(await ids("job=daily")).toEqual([5, 5, 4, 2, 1]);
    expect(await ids("job=history")).toEqual([2]);
    expect(await ids("job=weekly")).toEqual([3]);
    expect(
      await ids(
        `from=${encodeURIComponent(at(2).toISOString())}&to=${encodeURIComponent(at(5).toISOString())}`,
      ),
    ).toEqual([4, 3, 2]);
    // A local day boundary, sent with its offset.
    expect(await ids(`to=${encodeURIComponent("2026-11-20T07:30:00+05:30")}`)).toEqual([1]);

    const copy = await call(viewerCookie, "GET", path(umami, "trigger=history-copy"));
    expect(copy.json).toMatchObject({
      total: 1,
      jobs: [],
      runs: [
        {
          trigger: "history-copy",
          result: "partial",
          summary: "937 pageviews, 566 visits and 115 events copied",
        },
      ],
    });

    for (const [id, query] of [
      [gsc, "result=ok"],
      [gsc, "from=yesterday"],
      [gsc, "limit=500"],
      [gsc, "job=bigquery"],
      [gsc, "before=abc"],
      [umami, "job=daily"],
    ] as const) {
      const bad = await call(viewerCookie, "GET", path(id, query));
      expect(bad.status).toBe(400);
      expect(bad.json.error).toEqual(expect.any(String));
    }
    // Not in this project, a connector of another project, a project the viewer is not in.
    expect(
      (await call(viewerCookie, "GET", path("00000000-0000-4000-8000-000000000000"))).status,
    ).toBe(404);
    const mirrored = (
      (await call(adminCookie, "GET", connectors(mirror))).json.connectors as Json[]
    ).map((c) => c.id);
    const notInMirror = [gsc, umami].find((id) => !mirrored.includes(id)) as string;
    expect((await call(adminCookie, "GET", path(notInMirror, "", mirror))).status).toBe(404);
    expect((await call(viewerCookie, "GET", path(gsc, "", mirror))).status).toBe(404);
    await conn.db.delete(schema.syncRuns);
  });

  it("fills a site's page rules from the service when it is added, and changes them later", async () => {
    const shop = (await call(adminCookie, "POST", "/api/projects", { name: "Shop" })).json
      .id as string;
    const shopViewer = await person(shop, "viewer", "shop-viewer@example.com");
    const umami = {
      type: "umami",
      url: `${fakeBase}/umami`,
      websiteId: SHOP_WEBSITE,
      apiKey: UMAMI_KEY,
    };
    // The suggestion: the website's domain, and case kept, since the site has
    // /Guide and /guide.
    const suggested = await call(adminCookie, "POST", `${connectors(shop)}/page-rules`, umami);
    expect(suggested).toEqual({
      status: 200,
      json: {
        fromProject: false,
        rules: {
          hostnames: ["shop.example.com"],
          queryAllowlist: [],
          lowercasePaths: false,
          mergeSlashes: true,
          mergeHostnames: false,
        },
        sameCase: ["/Guide", "/guide"],
      },
    });
    expect((await call(shopViewer, "POST", `${connectors(shop)}/page-rules`, umami)).status).toBe(
      403,
    );
    // Added in the app with the form's rules: no hostnames sent, so the service's.
    // Event properties for all history (null).
    const added = await call(adminCookie, "POST", connectors(shop), {
      ...umami,
      propertiesDays: null,
      lowercasePaths: false,
      queryAllowlist: ["id"],
    });
    expect(added.status).toBe(201);
    const stored = async (id: string) =>
      (await conn.db.select().from(schema.connectors).where(eq(schema.connectors.id, id)))[0];
    expect(await stored(added.json.connector.id)).toMatchObject({
      hostnames: ["shop.example.com"],
      lowercasePaths: false,
      queryAllowlist: ["id"],
      mergeSlashes: true,
      mergeHostnames: false,
      pageKeysRecount: null,
    });
    expect((await stored(added.json.connector.id))?.config).not.toHaveProperty("propertiesDays");
    // Bad rules are refused before anything is saved.
    const bad = await call(adminCookie, "POST", connectors(shop), {
      type: "gsc",
      key: GOOD_KEY,
      siteUrl: "sc-domain:example.com",
      hostnames: ["not a host"],
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/is not a hostname/);
    // Later connectors copy the project's rules.
    expect(
      (await call(adminCookie, "POST", `${connectors(shop)}/page-rules`, umami)).json.fromProject,
    ).toBe(true);
    const gsc = await call(adminCookie, "POST", connectors(shop), {
      type: "gsc",
      key: GOOD_KEY,
      siteUrl: "https://other.example/",
      lowercasePaths: true,
    });
    expect(gsc.status).toBe(201);
    expect(await stored(gsc.json.connector.id)).toMatchObject({
      hostnames: ["shop.example.com"],
      lowercasePaths: false,
      queryAllowlist: ["id"],
    });

    // Project settings: read by anyone in it, changed by a manager, for every
    // website connector at once, each asked for a re-count.
    const rules = `/api/projects/${shop}/page-rules`;
    const read = await call(shopViewer, "GET", rules);
    expect(read.status).toBe(200);
    expect(read.json).toMatchObject({
      rules: { hostnames: ["shop.example.com"], lowercasePaths: false, queryAllowlist: ["id"] },
      connectors: [
        { type: "umami", recount: null },
        { type: "gsc", recount: null },
      ],
      notes: [],
      canChange: false,
      // Used by this project alone: the usual viewer words, nothing about sharing.
      reason: "Only admins and managers can change the page addresses.",
    });
    expect((await call(shopViewer, "PATCH", rules, { mergeSlashes: false })).status).toBe(403);
    const changed = await call(adminCookie, "PATCH", rules, {
      mergeSlashes: false,
      hostnames: ["https://shop.example.com/", "docs.example.com"],
    });
    expect(changed.status).toBe(200);
    expect(changed.json).toMatchObject({
      rules: {
        hostnames: ["shop.example.com", "docs.example.com"],
        mergeSlashes: false,
        mergeHostnames: false,
      },
      canChange: true,
    });
    for (const c of changed.json.connectors as Json[]) {
      expect(c.recount).toMatchObject({ error: null });
      expect((await stored(c.id))?.mergeSlashes).toBe(false);
    }
    const [audited] = await conn.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "project.page_rules"));
    expect(audited?.details).toMatchObject({
      changed: {
        mergeSlashes: { from: true, to: false },
        hostnames: { from: ["shop.example.com"], to: ["shop.example.com", "docs.example.com"] },
      },
    });
    for (const [body, error] of [
      [{}, /at least one page rule/],
      [{ nope: true }, /Unknown page rule "nope"/],
      [{ mergeSlashes: "no" }, /true or false/],
      [{ queryAllowlist: ["a b"] }, /Query parameters are names/],
    ] as const) {
      const refused = await call(adminCookie, "PATCH", rules, body);
      expect(refused.status).toBe(400);
      expect(refused.json.error).toMatch(error);
    }
    // A connector's own settings route says where page rules change.
    const own = await call(
      adminCookie,
      "PATCH",
      `${connectors(shop)}/${gsc.json.connector.id}/settings`,
      { lowercasePaths: true },
    );
    expect(own.status).toBe(400);
    expect(own.json.error).toMatch(/page rule of the project/);
  });

  it("fills empty hostnames of shared connectors only with rights in every project, and audits it", async () => {
    // An ad network came first, and another project uses it too.
    const adsFirst = (await call(adminCookie, "POST", "/api/projects", { name: "Ads first" })).json
      .id as string;
    const sister = (await call(adminCookie, "POST", "/api/projects", { name: "Sister" })).json
      .id as string;
    const [ads] = await conn.db
      .insert(schema.connectors)
      .values({ type: "mediavine", sourceKey: "ads-first-site", name: "Ads first Mediavine" })
      .returning();
    await linkConnector(conn.db, adsFirst, ads?.id as string);
    await linkConnector(conn.db, sister, ads?.id as string);
    // The site's manager manages this project too (not Sister).
    const manager = managerCookie;
    const [user] = await conn.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, "manager@example.com"));
    await conn.db
      .insert(schema.projectMembers)
      .values({ projectId: adsFirst, userId: user?.id as string, role: "manager" });
    const rules = `/api/projects/${adsFirst}/page-rules`;
    // The manager can't change Sister: told why, in sharing words.
    const read = await call(manager, "GET", rules);
    expect(read.json.canChange).toBe(false);
    expect(read.json.reason).toMatch(/page addresses apply to all of them/);
    expect(read.json.reason).toMatch(/1 other project you can't see/);
    const umami = (websiteId: string) => ({
      type: "umami",
      url: `${fakeBase}/umami`,
      websiteId,
      apiKey: UMAMI_KEY,
    });
    const hostsOf = async (id: string) =>
      (await conn.db.select().from(schema.connectors).where(eq(schema.connectors.id, id)))[0]
        ?.hostnames;
    const implicit = async () =>
      (
        await conn.db
          .select()
          .from(schema.auditLog)
          .where(eq(schema.auditLog.action, "project.page_rules"))
      ).filter((a) => (a.details as { by?: unknown }).by);
    // The manager adds a site: nothing shared is filled, so the project's
    // connectors still agree (no hostnames yet).
    const byManager = await call(
      manager,
      "POST",
      connectors(adsFirst),
      umami("4a000000-0000-4000-8000-000000000001"),
    );
    expect(byManager.status).toBe(201);
    expect(await hostsOf(ads?.id as string)).toEqual([]);
    expect(await hostsOf(byManager.json.connector.id)).toEqual([]);
    expect(await implicit()).toEqual([]);
    // An admin may change both projects: filled, and audited in each.
    const byAdmin = await call(
      adminCookie,
      "POST",
      connectors(adsFirst),
      umami("4b000000-0000-4000-8000-000000000002"),
    );
    expect(byAdmin.status).toBe(201);
    expect(await hostsOf(ads?.id as string)).toEqual(["blog.example.com"]);
    expect(await hostsOf(byManager.json.connector.id)).toEqual(["blog.example.com"]);
    const audited = await implicit();
    expect(audited.map((a) => a.projectId).sort()).toEqual([adsFirst, sister].sort());
    for (const a of audited)
      expect(a.details).toMatchObject({
        changed: { hostnames: { from: [], to: ["blog.example.com"] } },
        recount: expect.arrayContaining([ads?.id, byManager.json.connector.id]),
        by: {
          action: "connector.add",
          projectId: adsFirst,
          connectorId: byAdmin.json.connector.id,
        },
      });
  });

  it("never answers, stores in plain text or audits a key", async () => {
    const audit = JSON.stringify(await conn.db.select().from(schema.auditLog));
    const stored = JSON.stringify(await conn.db.select().from(schema.connectorCredentials));
    const configs = JSON.stringify(await conn.db.select().from(schema.connectors));
    for (const secret of SECRETS) {
      for (const text of answers) expect(text).not.toContain(secret);
      expect(audit).not.toContain(secret);
      expect(stored).not.toContain(secret);
      expect(configs).not.toContain(secret);
    }
  });
});
