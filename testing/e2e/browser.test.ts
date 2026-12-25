// Repeatable real-browser end-to-end tests (Day 3 alpha checks):
//   1. First-run /setup -> /new -> add connector -> first report + viewer 403
//   2. Live Pragnatics tag (/p.js) behind a local proxy: Referer header hygiene,
//      click-ID masking, 10s engagement ping not counted as a custom event,
//      SPA navigation, proxy X-Forwarded-For visitor counting, and opt-out
//   3. Search screen displayed date window matches the API's returned dates
//   4. Mixed-currency Revenue screen keeps Impressions (200) & avoids double-counting pageviews
//
// Requires TEST_DATABASE_URL, a built apps/web/dist, and Chrome/Chromium.
// Set E2E_REQUIRE_BROWSER=1 (used in CI) to fail instead of skipping when Chrome is missing.
// Set E2E_COMPILED_SERVER=1 (after `pnpm build:server`) to test the compiled
// server the Docker image runs, instead of the TypeScript run with tsx.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { refreshAllAnalytics } from "../../packages/analytics/src/index.ts";
import { createDb, eq, resetDatabase, schema } from "../../packages/db/src/index.ts";
import { assertSafeConnectedDatabase, assertSafeTestDatabaseUrl } from "./db-guard.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DB_URL = process.env.TEST_DATABASE_URL;
const REQUIRE_BROWSER = process.env.E2E_REQUIRE_BROWSER === "1";
/** How the server is started: as the Docker image does, or with tsx (the installers). */
const SERVER_ARGS =
  process.env.E2E_COMPILED_SERVER === "1"
    ? [
        "--conditions=pragnatics-compiled",
        "--enable-source-maps",
        join(ROOT, "apps/api/dist/index.js"),
      ]
    : [join(ROOT, "node_modules/tsx/dist/cli.mjs"), join(ROOT, "apps/api/src/index.ts")];

function findChrome(): string | null {
  const candidates = [
    process.env.PRAGNATICS_CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((x): x is string => Boolean(x));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  for (const cmd of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      const found = execFileSync("which", [cmd], { encoding: "utf8" }).trim();
      if (found) return found;
    } catch {}
  }
  return null;
}

const CHROME = findChrome();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function utcDay(offsetDays: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function shortDate(iso: string): string {
  const [, m, d] = iso.split("-").map(Number) as [number, number, number];
  return `${d} ${MONTHS[m - 1]}`;
}

interface BrowserSession {
  cdp: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  evalJs: <T = unknown>(expression: string) => Promise<T>;
  visit: (url: string, waitMs?: number) => Promise<string>;
  errors: string[];
  close: () => Promise<void>;
}

const DESKTOP_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function launchChrome(binary: string, userDataDir: string): Promise<BrowserSession> {
  const debugPort = 9400 + (process.pid % 400) + Math.floor(Math.random() * 100);
  const proc = spawn(
    binary,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--lang=en-US",
      `--user-agent=${DESKTOP_UA}`,
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  let ws: WebSocket | null = null;
  const errors: string[] = [];
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const list = (await r.json()) as { type: string; webSocketDebuggerUrl?: string }[];
      const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res) => ws?.addEventListener("open", res, { once: true }));
        break;
      }
    } catch {}
    await sleep(150);
  }
  if (!ws) {
    proc.kill("SIGTERM");
    throw new Error("Chrome DevTools did not become ready");
  }

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as {
      id?: number;
      method?: string;
      params?: {
        exceptionDetails?: { text?: string };
        type?: string;
        args?: { value?: unknown; description?: string }[];
      };
      result?: Record<string, unknown>;
      error?: { message: string };
    };
    if (msg.method === "Runtime.exceptionThrown") {
      errors.push(`pageerror: ${msg.params?.exceptionDetails?.text ?? "unknown"}`);
    }
    if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
      const text = (msg.params.args ?? [])
        .map((a) => String(a.value ?? a.description ?? ""))
        .join(" ");
      errors.push(`console.error: ${text}`);
    }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry?.reject(new Error(msg.error.message));
      else entry?.resolve(msg.result ?? {});
    }
  });

  const cdp = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const id = nextId++;
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      ws?.send(JSON.stringify({ id, method, params }));
    });

  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Emulation.setUserAgentOverride", { userAgent: DESKTOP_UA, acceptLanguage: "en-US" });
  try {
    await cdp("Emulation.setLocaleOverride", { locale: "en-US" });
  } catch {}
  await cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `Object.defineProperty(navigator, "language", { get: () => "en-US" });
             Object.defineProperty(navigator, "languages", { get: () => ["en-US", "en"] });`,
  });
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const evalJs = async <T = unknown>(expression: string): Promise<T> => {
    const r = (await cdp("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      exceptionDetails?: { text?: string };
      result?: { value?: T };
    };
    if (r.exceptionDetails) {
      throw new Error(`Browser eval failed: ${r.exceptionDetails.text ?? "unknown"}`);
    }
    return r.result?.value as T;
  };

  const visit = async (url: string, waitMs = 900) => {
    await cdp("Page.navigate", { url });
    await sleep(waitMs);
    for (let i = 0; i < 15; i++) {
      const busy = await evalJs<boolean>(`Boolean(document.querySelector('[aria-busy="true"]'))`);
      if (!busy) break;
      await sleep(200);
    }
    return evalJs<string>("document.body.innerText");
  };

  return {
    cdp,
    evalJs,
    visit,
    errors,
    close: async () => {
      try {
        ws?.close();
      } catch {}
      try {
        proc.kill("SIGTERM");
      } catch {}
      await sleep(250);
    },
  };
}

const canRun = Boolean(DB_URL && (CHROME || REQUIRE_BROWSER));

describe.skipIf(!canRun)("Pragnatics browser end-to-end checks", () => {
  let apiProc: ChildProcess | null = null;
  let browser: BrowserSession | null = null;
  let analyticsDir = "";
  let chromeDir = "";
  let port = 0;
  let base = "";
  let setupCodeValue = "";
  let adminCookie = "";
  let conn: ReturnType<typeof createDb>;

  beforeAll(async () => {
    if (!DB_URL) throw new Error("TEST_DATABASE_URL must be set explicitly");
    const expectedDbName = assertSafeTestDatabaseUrl(DB_URL);
    if (!CHROME) throw new Error("Chrome/Chromium binary not found (set PRAGNATICS_CHROME)");
    if (!existsSync(join(ROOT, "apps/web/dist/index.html"))) {
      throw new Error(
        "apps/web/dist/index.html is missing; run `pnpm --filter @pragnatics/web build` first.",
      );
    }
    conn = createDb(DB_URL);
    await assertSafeConnectedDatabase(conn.db, expectedDbName);
    await resetDatabase(conn.db);

    analyticsDir = join(tmpdir(), `pragnatics-e2e-analytics-${process.pid}-${Date.now()}`);
    chromeDir = join(tmpdir(), `pragnatics-e2e-chrome-${process.pid}-${Date.now()}`);
    await mkdir(analyticsDir, { recursive: true });
    await mkdir(chromeDir, { recursive: true });

    port = 13800 + (process.pid % 400);
    base = `http://127.0.0.1:${port}`;
    const secretKey = randomBytes(32).toString("base64");
    const authSecret = randomBytes(32).toString("base64");

    apiProc = spawn(process.execPath, SERVER_ARGS, {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: "production",
        DATABASE_URL: DB_URL,
        PRAGNATICS_SECRET_KEY: secretKey,
        BETTER_AUTH_SECRET: authSecret,
        PRAGNATICS_PUBLIC_URL: base,
        PRAGNATICS_API_HOST: "127.0.0.1",
        PRAGNATICS_API_PORT: String(port),
        PRAGNATICS_ANALYTICS_DIR: analyticsDir,
        PRAGNATICS_GEO_DB: "none",
        PRAGNATICS_TRUST_PROXY: "loopback",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let logs = "";
    apiProc.stdout?.on("data", (buf) => {
      const s = buf.toString();
      logs += s;
      const m = /setup code:\s*(\S+)/i.exec(s);
      if (m?.[1]) setupCodeValue = m[1];
    });
    apiProc.stderr?.on("data", (buf) => {
      logs += buf.toString();
    });
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${base}/api/health`);
        if (r.ok && setupCodeValue) break;
      } catch {}
      await sleep(200);
    }
    if (!setupCodeValue) throw new Error(`API failed to start or print setup code:\n${logs}`);

    browser = await launchChrome(CHROME, chromeDir);
  });

  afterAll(async () => {
    await browser?.close();
    try {
      apiProc?.kill("SIGTERM");
    } catch {}
    await sleep(300);
    await conn?.close();
    await rm(analyticsDir, { recursive: true, force: true }).catch(() => {});
    await rm(chromeDir, { recursive: true, force: true }).catch(() => {});
  });

  it("completes /setup -> /new -> add Pragnatics script -> first report and blocks viewer writes", async () => {
    const b = browser as BrowserSession;
    const setupText = await b.visit(`${base}/setup`);
    expect(setupText).toContain('docker compose logs api | grep "setup code"');

    const waitFor = async (expression: string, label: string, timeoutMs = 8_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await b.evalJs<boolean>(expression)) return;
        await sleep(100);
      }
      throw new Error(
        `Timed out waiting for ${label} at ${await b.evalJs<string>("window.location.href")}`,
      );
    };

    // Fill the setup form in the real browser UI
    await b.evalJs(`(() => {
      const set = (selector, val) => {
        const el = document.querySelector(selector);
        if (!el) throw new Error("Missing input: " + selector);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, val);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      };
      const inputs = [...document.querySelectorAll("input")];
      set('input[autocapitalize="characters"]', ${JSON.stringify(setupCodeValue)});
      set('input[autocomplete="name"]', "Example Admin");
      set('input[type="email"]', "admin@example.com");
      set('input[type="password"]', "AdminPassword123!");
      document.querySelector('button[type="submit"]').click();
      return inputs.length;
    })()`);
    await waitFor(
      `window.location.pathname === "/new" && Boolean(document.querySelector('input[placeholder="My website"]'))`,
      "/new project form",
    );

    // Should now be on /new to create the first project
    const newPath = await b.evalJs<string>("window.location.pathname");
    expect(newPath).toBe("/new");

    await b.evalJs(`(() => {
      const nameInput = document.querySelector('input[placeholder="My website"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(nameInput, "Example Site");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector('button[type="submit"]').click();
    })()`);
    await waitFor(
      `window.location.pathname === "/new/connector" && document.querySelectorAll('[role="radio"]').length > 0`,
      "/new/connector chooser",
    );

    // Step 2: connector chooser -> pick Pragnatics script -> Continue -> Create
    expect(await b.evalJs<string>("window.location.pathname")).toBe("/new/connector");
    await b.evalJs(`(() => {
      const radios = [...document.querySelectorAll('[role="radio"]')];
      const tagCard = radios.find((r) => r.textContent?.includes("Pragnatics script"));
      if (!tagCard) throw new Error("Missing Pragnatics script card");
      tagCard.click();
    })()`);
    await waitFor(
      `(() => { const btn = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Continue"); return Boolean(btn && !btn.disabled); })()`,
      "enabled Continue button",
    );
    await b.evalJs(`(() => {
      const btn = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Continue");
      if (!btn || btn.disabled) throw new Error("Continue button not enabled");
      btn.click();
    })()`);
    await waitFor(
      `Boolean(document.querySelector('input[placeholder*="example.com"]'))`,
      "Pragnatics script domain input",
    );

    await b.evalJs(`(() => {
      const domainInput = document.querySelector('input[placeholder*="example.com"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(domainInput, "localhost");
      domainInput.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector('button[type="submit"]').click();
    })()`);
    await waitFor(
      `document.body.innerText.includes("Install the script")`,
      "Install the script confirmation",
    );

    const doneText = await b.evalJs<string>("document.body.innerText");
    expect(doneText).toContain("Install the script");
    expect(doneText).toContain("cookieless estimates");

    // Sign in via API to hold an admin cookie for API assertions and viewer setup
    const signIn = await fetch(`${base}/api/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ email: "admin@example.com", password: "AdminPassword123!" }),
    });
    expect(signIn.ok).toBe(true);
    adminCookie = signIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

    // Ingest a known visit through the tag collector so the first Traffic report shows real counts
    const projectsRes = (await (
      await fetch(`${base}/api/projects`, { headers: { cookie: adminCookie } })
    ).json()) as {
      projects: { id: string; slug: string; connectors: { id: string; type: string }[] }[];
    };
    const site = projectsRes.projects.find((p) => p.slug === "example-site");
    const projectId = site?.id as string;
    const tagConnectorId = site?.connectors.find((c) => c.type === "pragnatics")?.id as string;
    expect(projectId).toBeTruthy();
    expect(tagConnectorId).toBeTruthy();

    const tagInfo = (await (
      await fetch(`${base}/api/projects/${projectId}/connectors/${tagConnectorId}/tag-status`, {
        headers: { cookie: adminCookie },
      })
    ).json()) as { siteId: string };
    expect(tagInfo.siteId).toBeTruthy();

    const hitRes = await fetch(`${base}/api/p`, {
      method: "POST",
      headers: {
        "content-type": "text/plain;charset=UTF-8",
        "user-agent": DESKTOP_UA,
        "x-forwarded-for": "198.51.100.10",
      },
      body: JSON.stringify({
        v: 1,
        site: tagInfo.siteId,
        type: "pageview",
        url: "http://localhost/welcome-guide",
        title: "Welcome Guide",
      }),
    });
    expect(hitRes.status).toBe(204);
    await sleep(1_500);
    await refreshAllAnalytics(conn, { dir: analyticsDir });

    // Go to the project's Traffic report and assert the ingested visit's displayed counts and page
    const trafficText = await b.visit(`${base}/p/example-site/traffic?range=today`);
    expect(trafficText).toContain("Traffic");
    expect(trafficText).toMatch(/Visitors[\s\S]{0,40}\b1\b/);
    expect(trafficText).toMatch(/Pageviews[\s\S]{0,40}\b1\b/);
    expect(trafficText).toContain("/welcome-guide");
    expect(trafficText).not.toContain("Cannot read properties");

    // Verify viewer cannot change project settings (403)

    const addViewer = await fetch(`${base}/api/projects/${projectId}/members`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, cookie: adminCookie },
      body: JSON.stringify({
        email: "viewer@example.com",
        name: "Viewer",
        password: "ViewerPassword123!",
        role: "viewer",
      }),
    });
    expect(addViewer.ok).toBe(true);

    const viewerSign = await fetch(`${base}/api/sign-in`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ email: "viewer@example.com", password: "ViewerPassword123!" }),
    });
    let viewerCookie = viewerSign.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const chg = await fetch(`${base}/api/account/password`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, cookie: viewerCookie },
      body: JSON.stringify({
        currentPassword: "ViewerPassword123!",
        newPassword: "ViewerPassword456!",
      }),
    });
    expect(chg.ok).toBe(true);
    const chgCookies = chg.headers.getSetCookie();
    if (chgCookies.length) viewerCookie = chgCookies.map((c) => c.split(";")[0]).join("; ");

    const patchRes = await fetch(`${base}/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: base, cookie: viewerCookie },
      body: JSON.stringify({ name: "Viewer Rename Blocked" }),
    });
    expect(patchRes.status).toBe(403);
    expect(b.errors).toEqual([]);
  });

  it("verifies tag Referer hygiene, click-ID masking, engagement, SPA navigation, proxy IP, and opt-out", async () => {
    const b = browser as BrowserSession;
    // Create a clean project + Pragnatics script connector so counts are isolated from Test 1
    const projRes = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, cookie: adminCookie },
      body: JSON.stringify({ name: "Example Tag", type: "website", timeZone: "UTC" }),
    });
    expect(projRes.ok).toBe(true);
    const createdProj = (await projRes.json()) as { id: string };
    const projectId = createdProj.id;

    const addConnRes = await fetch(`${base}/api/projects/${projectId}/connectors`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base, cookie: adminCookie },
      body: JSON.stringify({ type: "pragnatics", name: "Tag E2E", hostnames: ["localhost"] }),
    });
    expect(addConnRes.ok).toBe(true);
    const addedConn = (await addConnRes.json()) as { connector: { id: string } };
    const connectorId = addedConn.connector.id;

    const statusRes = (await (
      await fetch(`${base}/api/projects/${projectId}/connectors/${connectorId}/tag-status`, {
        headers: { cookie: adminCookie },
      })
    ).json()) as { snippet: string };
    expect(statusRes.snippet).toContain('referrerpolicy="no-referrer"');

    const captured: { url: string; referer: string | undefined; body: string }[] = [];
    let clientIp = "198.51.100.11";
    const proxyServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const buf = Buffer.concat(chunks);
        const body = buf.toString("utf8");
        if (req.url === "/p.js" || req.url === "/api/p") {
          captured.push({ url: req.url, referer: req.headers.referer, body });
        }
        const upstream = await fetch(`${base}${req.url}`, {
          method: req.method,
          headers: {
            ...(req.headers["content-type"]
              ? { "content-type": String(req.headers["content-type"]) }
              : {}),
            ...(req.headers["user-agent"]
              ? { "user-agent": String(req.headers["user-agent"]) }
              : {}),
            ...(req.headers.origin ? { origin: String(req.headers.origin) } : {}),
            ...(req.headers.referer ? { referer: String(req.headers.referer) } : {}),
            "x-forwarded-for": clientIp,
          },
          ...(req.method !== "GET" && req.method !== "HEAD" ? { body: buf } : {}),
        });
        const resBody = Buffer.from(await upstream.arrayBuffer());
        const resHeaders = Object.fromEntries(upstream.headers.entries());
        // Node fetch() transparently decompresses the body, so drop stale encoding/length headers.
        delete resHeaders["content-encoding"];
        resHeaders["content-length"] = String(resBody.length);
        res.writeHead(upstream.status, resHeaders);
        res.end(resBody);
      });
    });
    await new Promise<void>((r) => proxyServer.listen(0, "127.0.0.1", r));
    const proxyPort = (proxyServer.address() as { port: number }).port;
    const proxyBase = `http://127.0.0.1:${proxyPort}`;
    const proxiedSnippet = statusRes.snippet.replaceAll(base, proxyBase);

    const siteServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>Tag E2E</title>${proxiedSnippet}</head><body><h1>Article</h1></body></html>`,
      );
    });
    await new Promise<void>((r) => siteServer.listen(0, r));
    const sitePort = (siteServer.address() as { port: number }).port;

    try {
      // Visit 1 (IP 198.51.100.11): pageview -> wait 10.5s -> custom event -> SPA nav -> leave
      await b.cdp("Page.navigate", {
        url: `http://localhost:${sitePort}/article?private=sample123&gclid=example#part`,
      });
      await sleep(10_800);
      await b.evalJs(`(() => {
        window.pragnatics.track("signup_click", { plan: "alpha" });
        history.pushState({}, "", "/pricing");
      })()`);
      await sleep(700);
      await b.cdp("Page.navigate", { url: "about:blank" });
      await sleep(700);

      // Visit 2 (IP 198.51.100.22): 1 pageview -> opt out -> blocked event & nav
      clientIp = "198.51.100.22";
      await b.cdp("Page.navigate", { url: `http://localhost:${sitePort}/docs` });
      await sleep(700);
      const beforeOptOut = captured.length;
      await b.evalJs(`(() => {
        localStorage.setItem("pragnatics.disabled", "1");
        window.pragnatics.track("blocked_event");
        history.pushState({}, "", "/blocked");
      })()`);
      await sleep(600);
      expect(captured.length).toBe(beforeOptOut);
      await b.evalJs(`localStorage.removeItem("pragnatics.disabled")`);
      await b.cdp("Page.navigate", { url: "about:blank" });
      await sleep(2_000);
    } finally {
      proxyServer.close();
      siteServer.close();
    }

    // Check Referer headers are absent and request bodies never leak query values
    expect(captured.length).toBeGreaterThanOrEqual(4);
    expect(captured.some((r) => r.url === "/p.js")).toBe(true);
    expect(captured.some((r) => r.url === "/api/p")).toBe(true);
    for (const r of captured) {
      expect(r.referer).toBeUndefined();
      expect(r.body).not.toContain("private=sample123");
      expect(r.body).not.toContain("gclid=example");
    }
    const articlePv = captured.find((r) => r.url === "/api/p" && r.body.includes("/article"));
    expect(articlePv?.body).toContain("gclid=1");

    // Verify an engagement ping actually arrived on the wire with >= 10s visible time
    const engagePayloads = captured
      .filter((r) => r.url === "/api/p")
      .map((r) => JSON.parse(r.body) as { type?: string; engagedMs?: number })
      .filter((p) => p.type === "engage");
    expect(engagePayloads.length).toBeGreaterThanOrEqual(1);
    expect(engagePayloads.some((p) => (p.engagedMs ?? 0) >= 10_000)).toBe(true);

    // Verify the collector stored engagement-only row(s) separately from custom events in PostgreSQL
    const storedEvents = await conn.db
      .select({
        name: schema.events.name,
        engagementOnly: schema.events.engagementOnly,
        engagementMs: schema.events.engagementMs,
      })
      .from(schema.events)
      .where(eq(schema.events.connectorId, connectorId));
    const engageRows = storedEvents.filter((e) => e.engagementOnly);
    const customRows = storedEvents.filter((e) => !e.engagementOnly);
    expect(engageRows.length).toBeGreaterThanOrEqual(1);
    expect(engageRows.every((e) => e.name === "page_engagement" && (e.engagementMs ?? 0) > 0)).toBe(
      true,
    );
    expect(engageRows.some((e) => (e.engagementMs ?? 0) >= 10_000)).toBe(true);
    expect(customRows.map((e) => e.name)).toEqual(["signup_click"]);

    await refreshAllAnalytics(conn, { dir: analyticsDir });

    const overview = (await (
      await fetch(`${base}/api/projects/${projectId}/stats/overview?range=today`, {
        headers: { cookie: adminCookie },
      })
    ).json()) as {
      current: { pageviews: number; visitors: number; events: number; avgVisitDuration: number };
    };
    const topEvents = (await (
      await fetch(`${base}/api/projects/${projectId}/stats/top?by=event&range=today`, {
        headers: { cookie: adminCookie },
      })
    ).json()) as { rows: { value: string; events: number }[] };
    const statusAfter = (await (
      await fetch(`${base}/api/projects/${projectId}/connectors/${connectorId}/tag-status`, {
        headers: { cookie: adminCookie },
      })
    ).json()) as { hitsLast24h: number; proxyWarning: string | null; proxyNote: string | null };

    expect(overview.current.pageviews).toBe(3);
    expect(overview.current.visitors).toBe(2);
    expect(overview.current.events).toBe(1);
    expect(overview.current.avgVisitDuration).toBeGreaterThanOrEqual(5);
    expect(topEvents.rows.map((r) => r.value)).toEqual(["signup_click"]);
    expect(statusAfter.hitsLast24h).toBe(4);
    expect(statusAfter.proxyWarning).toBeNull();
    expect(statusAfter.proxyNote).toBeNull();
    expect(b.errors).toEqual([]);
  });

  it("displays the actual returned date range on Search when Search Console lags behind today", async () => {
    const b = browser as BrowserSession;
    const [proj] = await conn.db
      .insert(schema.projects)
      .values({ name: "Example Search", slug: "example-search", timeZone: "UTC" })
      .returning();
    const [gsc] = await conn.db
      .insert(schema.connectors)
      .values({
        type: "gsc",
        name: "Example GSC",
        sourceKey: "gsc:sc-domain:search.example.com",
        config: { siteUrl: "sc-domain:search.example.com" },
        hostnames: ["search.example.com"],
      })
      .returning();
    if (!proj || !gsc) throw new Error("Expected seeded search project and connector");
    await conn.db
      .insert(schema.projectConnectors)
      .values({ projectId: proj.id, connectorId: gsc.id });

    // Seed 6 days ending 3 days ago so "Last 7 days" returns an older window than today
    for (let d = -8; d <= -3; d++) {
      const ds = utcDay(d);
      await conn.db.insert(schema.gscDaily).values({
        connectorId: gsc.id,
        searchType: "web",
        date: ds,
        clicks: 40,
        impressions: 800,
        position: 5.5,
      });
      await conn.db.insert(schema.gscDayState).values({
        connectorId: gsc.id,
        searchType: "web",
        date: ds,
        state: "final",
      });
    }

    const apiAnswer = (await (
      await fetch(`${base}/api/projects/${proj.id}/gsc/totals?range=last_7_days`, {
        headers: { cookie: adminCookie },
      })
    ).json()) as { meta: { from: string; to: string; newestDay: string } };
    expect(apiAnswer.meta.to).toBe(utcDay(-3));

    const text = await b.visit(`${base}/p/example-search/search?range=7d`);
    expect(text).toContain("240");
    // The Search header must display the returned end date (3 days ago), not today!
    expect(text).toContain(shortDate(apiAnswer.meta.to));
    expect(text).not.toContain(shortDate(utcDay(0)));
    expect(text).not.toContain("Cannot read properties");
    expect(b.errors).toEqual([]);
  });

  it("keeps Impressions and avoids double-counting Pageviews for mixed-currency ad networks", async () => {
    const b = browser as BrowserSession;
    const [proj] = await conn.db
      .insert(schema.projects)
      .values({ name: "Example Mixed Ads", slug: "example-mixed-ads", timeZone: "UTC" })
      .returning();
    const [mv] = await conn.db
      .insert(schema.connectors)
      .values({
        type: "mediavine",
        name: "Example Mediavine",
        sourceKey: "mediavine:e2e-mixed-mv",
        config: { siteId: "e2e-mixed-mv", timeZone: "America/New_York" },
        hostnames: ["mixed.example.com"],
      })
      .returning();
    const [as] = await conn.db
      .insert(schema.connectors)
      .values({
        type: "adsense",
        name: "Example AdSense",
        sourceKey: "adsense:e2e-mixed-as",
        config: { accountId: "e2e-mixed-as", timeZone: "America/Los_Angeles" },
        hostnames: ["mixed.example.com"],
      })
      .returning();
    if (!proj || !mv || !as) throw new Error("Expected seeded mixed-currency ad fixtures");
    await conn.db.insert(schema.projectConnectors).values([
      { projectId: proj.id, connectorId: mv.id },
      { projectId: proj.id, connectorId: as.id },
    ]);

    for (let d = -3; d <= -2; d++) {
      const ds = utcDay(d);
      await conn.db.insert(schema.adDaily).values([
        {
          connectorId: mv.id,
          date: ds,
          currency: "USD",
          revenue: "15.00",
          impressions: 50,
          pageviews: 1500,
        },
        {
          connectorId: as.id,
          date: ds,
          currency: "EUR",
          revenue: "7.50",
          impressions: 50,
          pageviews: 1400,
        },
      ]);
      await conn.db.insert(schema.adDayState).values([
        { connectorId: mv.id, date: ds, state: "final", pages: false },
        { connectorId: as.id, date: ds, state: "final", pages: false },
      ]);
    }

    const text = await b.visit(`${base}/p/example-mixed-ads/revenue?range=7d`);
    expect(text).toContain("200");
    expect(text).toContain("$30.00");
    expect(text).toContain("€15.00");
    // Shared network pageviews (3,000 + 2,800 = 5,800) must never be summed.
    expect(text).not.toContain("5,800");
    expect(text).not.toContain("No number for this range");
    expect(b.errors).toEqual([]);
  });
});
