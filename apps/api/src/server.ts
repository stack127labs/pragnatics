// Pragnatics' HTTP server: the JSON API, the MCP, Better Auth's sign-in and OAuth
// addresses, the sign-in screens' endpoints (sign-in.ts), two plain pages
// (approve and sign out, pages.ts) and, at every other address, the
// dashboard app (app.ts). The API only passes questions to the stats layer and
// its answers back: it never counts or reads tables itself. Every API request
// except the health check and the sign-in screens' endpoints is made by a
// signed-in person, or by a key or AI app acting for one, and sees only what
// that person may see.
// Routes: docs/api.md.

import type { IncomingMessage, ServerResponse } from "node:http";
import { type AnalyticsEngine, CountingCopyNotReady } from "@pragnatics/analytics";
import {
  AccountNeeded,
  AI_SIGN_IN_NEEDS_HTTPS,
  AUTH_PATH,
  CredentialNotFound,
  callerFromKey,
  callerFromSession,
  Forbidden,
  KEY_PREFIX,
  McpOnlyKey,
  PasswordChangeRequired,
  ProjectNotFound,
  requireRead,
  SessionEnded,
} from "@pragnatics/auth";
import { ProjectSettingInvalid } from "@pragnatics/core";
import { ConnectorNotAllowed, ConnectorNotFound, type Database } from "@pragnatics/db";
import { TagCheckRefused } from "@pragnatics/site-reader";
import { AdsCurrencyMixed, GscFilterUnavailable, type RangeVisitors } from "@pragnatics/stats";
import {
  AlreadyInProject,
  describeError,
  HistoryCopyBusy,
  HistoryCopyUnavailable,
  NameTaken,
  PageRulesDiffer,
  SetupProblem,
} from "@pragnatics/sync";
import { serveIcon } from "./brand.ts";
import { limitKey, rememberClientIp, resolveClientIp } from "./client-ip.ts";
import { sendJsonBuffer } from "./compress.ts";
import { isPagePath } from "./pages.ts";
import { isCacheableProjectPath } from "./response-cache.ts";
import { addAdsRoutes } from "./server/ads-routes.ts";
import { addBingRoutes } from "./server/bing-routes.ts";
import { addConnectorRoutes } from "./server/connector-routes.ts";
import { apiContext } from "./server/context.ts";
import { addGithubRoutes } from "./server/github-routes.ts";
import { addGroupRoutes } from "./server/group-routes.ts";
import { addGscRoutes } from "./server/gsc-routes.ts";
import type { ApiOptions } from "./server/options.ts";
import { addPeopleRoutes } from "./server/people-routes.ts";
import { addProjectRoutes } from "./server/project-routes.ts";
import { addReportRoutes } from "./server/report-routes.ts";
import {
  AUTH_ROUTES,
  AUTH_ROUTES_BEFORE_PASSWORD_CHANGE,
  BadRequest,
  BEFORE_PASSWORD_CHANGE,
  NotFound,
  Unauthorized,
} from "./server/routes.ts";
import { addStatsRoutes } from "./server/stats-routes.ts";
import { isSignInApiPath, SCREENS, TooManyTries, wrongAddress } from "./sign-in.ts";
import { TagCheckBusy } from "./tag-check.ts";
import { Answer, Redirect, readRaw, sendResponse, TooLarge, toRequest } from "./web.ts";

export type { ApiOptions, TagOptions } from "./server/options.ts";
export { rawKeepNote, TIME_ZONE_NOTE, WEEK_START_NOTE } from "./server/project-settings.ts";

/** The request handler, for `http.createServer`. */
export function createApi(
  stores: { db: Database; analytics: AnalyticsEngine; rangeVisitors?: RangeVisitors },
  options: ApiOptions,
) {
  const apiCtx = apiContext(stores, options);
  const {
    db,
    auth,
    origin,
    tagAddresses,
    routes,
    perCaller,
    responseCache,
    tag,
    log,
    aiSignIn,
    publicUrl,
    baseSecurityHeaders,
    trustProxy,
    perIp,
    mcp,
    signInApi,
    pages,
    app,
    tagProblem,
  } = apiCtx;
  addProjectRoutes(apiCtx);
  addConnectorRoutes(apiCtx);
  addStatsRoutes(apiCtx);
  addBingRoutes(apiCtx);
  addGscRoutes(apiCtx);
  addAdsRoutes(apiCtx);
  addReportRoutes(apiCtx);
  addGithubRoutes(apiCtx);
  addGroupRoutes(apiCtx);
  addPeopleRoutes(apiCtx);

  const parseJson = (raw: Buffer) => {
    if (!raw.length) return {};
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
        return parsed as Record<string, unknown>;
    } catch {}
    throw new BadRequest("Send a JSON object");
  };

  /** The person behind an API request: an API key, or the session cookie. */
  const callerOf = async (req: IncomingMessage, unsafe: boolean) => {
    const header = req.headers.authorization ?? "";
    if (header) {
      const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
      if (!token.startsWith(KEY_PREFIX))
        throw new Unauthorized(`Send an API key as Authorization: Bearer ${KEY_PREFIX}…`);
      const caller = await callerFromKey(db, auth, token);
      if (!caller) throw new Unauthorized("This API key is wrong, expired or deleted");
      // MCP keys work on /mcp only (it has its own handler): every API route refuses them.
      if (caller.keyPurpose === "mcp") throw new McpOnlyKey();
      return caller;
    }
    const cookieHeader = req.headers.cookie;
    const headers = new Headers();
    if (cookieHeader) headers.set("cookie", cookieHeader);
    const caller = await callerFromSession(db, auth, headers);
    if (!caller)
      throw new Unauthorized(`Sign in, or send an API key as Authorization: Bearer ${KEY_PREFIX}…`);
    // A browser sends cookies to any site's form: changes must come from Pragnatics' own pages.
    if (unsafe && req.headers.origin !== origin)
      throw new Forbidden(
        req.headers.origin && req.headers.origin !== "null"
          ? wrongAddress(req, origin)
          : "Changes with a browser session must come from Pragnatics' own pages",
      );
    return caller;
  };

  // The tag's addresses are answered before anything else: one that is also
  // an API route, a server page, the sign-in API or a sign-in screen would
  // hide it. Checked once, with every route known.
  for (const path of [tagAddresses.scriptPath, tagAddresses.collectPath])
    if (
      routes.some((r) => r.pattern.test(path)) ||
      isPagePath(path) ||
      isSignInApiPath(path) ||
      (Object.values(SCREENS) as string[]).includes(path)
    )
      throw new Error(
        `The tag address ${path} (PRAGNATICS_SCRIPT_PATH or PRAGNATICS_COLLECT_PATH) is one of the server's own addresses. Choose another.`,
      );

  const api = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const send = (status: number, value: unknown) => {
      const json = Buffer.from(JSON.stringify(value), "utf8");
      sendJsonBuffer(req, res, status, { json }, { "cache-control": "no-store" });
    };
    try {
      if (url.pathname === "/api/health" && req.method === "GET") return send(200, { ok: true });
      const matches = routes.filter((r) => r.pattern.test(url.pathname));
      if (!matches.length) throw new NotFound(`No route ${url.pathname}`);
      const match = matches.find((r) => r.method === req.method);
      if (!match) {
        res.setHeader("allow", matches.map((r) => r.method).join(", "));
        return send(405, {
          error: `Use ${matches.map((r) => r.method).join(" or ")} for ${url.pathname}`,
        });
      }
      const isMutation = req.method !== "GET" && req.method !== "HEAD";
      const caller = await callerOf(req, isMutation);
      if (!perCaller.allow(caller.userId))
        return send(429, { error: "Too many requests. Wait a minute and try again" });
      if (
        caller.mustChangePassword &&
        !BEFORE_PASSWORD_CHANGE.has(`${match.method} ${url.pathname}`)
      )
        throw new PasswordChangeRequired();
      const values = match.pattern.exec(url.pathname)?.slice(1) ?? [];
      const params = Object.fromEntries(match.keys.map((k, i) => [k, values[i] ?? ""]));
      if (params.project && !/^[0-9a-f-]{36}$/i.test(params.project))
        throw new NotFound(`No project with ID ${params.project}`);
      for (const k of ["user", "key", "connector", "flow"])
        if (params[k] && !/^[0-9a-f-]{36}$/i.test(params[k] ?? ""))
          throw new NotFound(`No ${k} with ID ${params[k]}`);
      res.setHeader("x-pragnatics-user", caller.userId);
      const projectId = params.project;
      if (!isMutation && projectId && isCacheableProjectPath(url.pathname, projectId)) {
        // Verify RBAC BEFORE consulting the shared project response cache.
        await requireRead(db, caller, projectId);
        const { entry } = await responseCache.getOrCompute(
          projectId,
          url.pathname,
          url.searchParams,
          () =>
            match.handler({
              caller,
              params,
              query: url.searchParams,
              body: async () => parseJson(await readRaw(req)),
              req,
            }),
        );
        return sendJsonBuffer(req, res, 200, entry, { "cache-control": "private, no-cache" });
      }
      const answer = await match.handler({
        caller,
        params,
        query: url.searchParams,
        body: async () => parseJson(await readRaw(req)),
        req,
      });
      if (isMutation) {
        if (projectId) responseCache.bumpProject(projectId);
        else responseCache.bumpAll();
        if (
          url.pathname.includes("/connectors") ||
          (req.method === "DELETE" && projectId && url.pathname === `/api/projects/${projectId}`)
        )
          tag.invalidateSites();
      }
      if (answer instanceof Redirect) {
        res.writeHead(302, { location: answer.location, "cache-control": "no-store" });
        res.end();
      } else if (answer instanceof Answer) send(answer.status, answer.value);
      else send(200, answer);
    } catch (error) {
      const message = (error as Error).message;
      if (error instanceof Unauthorized || error instanceof SessionEnded)
        return send(401, { error: message });
      if (error instanceof Forbidden)
        return send(403, error.code ? { error: message, code: error.code } : { error: message });
      if (
        error instanceof AccountNeeded ||
        error instanceof AlreadyInProject ||
        error instanceof NameTaken ||
        error instanceof HistoryCopyBusy
      )
        return send(409, { error: message, code: error.code });
      // A linked connector's page rules differ from the project's: what
      // differs, so the app can ask which set both keep.
      if (error instanceof PageRulesDiffer)
        return send(409, { error: message, code: error.code, differences: error.differences });
      if (
        error instanceof SetupProblem ||
        error instanceof HistoryCopyUnavailable ||
        error instanceof TagCheckRefused
      )
        return send(400, { error: message });
      if (error instanceof TooManyTries || error instanceof TagCheckBusy)
        return send(429, { error: message });
      if (
        error instanceof NotFound ||
        error instanceof ProjectNotFound ||
        error instanceof ConnectorNotFound ||
        error instanceof CredentialNotFound ||
        /^No (project|page group|Bing connector|GitHub repos|repo "|ad network connector)/.test(
          message,
        )
      )
        return send(404, { error: message });
      if (error instanceof ConnectorNotAllowed) return send(400, { error: message });
      if (
        error instanceof GscFilterUnavailable ||
        error instanceof AdsCurrencyMixed ||
        error instanceof ProjectSettingInvalid
      )
        return send(400, { error: message, code: error.code });
      if (error instanceof TooLarge) return send(413, { error: message });
      if (error instanceof CountingCopyNotReady) return send(503, { error: message });
      // The stats and auth layers report mistakes in a request as plain errors. Anything
      // else (a database failure, a bug) is Pragnatics' problem, not the caller's.
      if (error instanceof BadRequest || (error as Error).constructor === Error) {
        // A refusal the stats layer also says in one plain sentence (cannotAnswerError): that
        // sentence for people, beside the whole message for scripts and AI apps.
        const plain = (error as { plain?: unknown }).plain;
        return send(400, { error: message, ...(typeof plain === "string" ? { plain } : {}) });
      }
      log(`API error on ${req.method} ${url.pathname}: ${message}`);
      send(500, { error: "Pragnatics could not answer. The server log has the details." });
    }
  };

  /** Better Auth's own addresses, from the allowed list only. */
  /**
   * Apps ask for the scopes the MCP lists (`pragnatics:read`); `offline_access`
   * belongs to the sign-in server and is not listed there, so apps like
   * ChatGPT never ask for it and get no refresh token: their sign-in ends
   * after an hour. A new sign-in with PKCE gets `offline_access` added, so
   * every app can renew for 30 days. Signed continuations (`sig`) are left
   * as they are.
   */
  const withOfflineAccess = (inner: string | null, method: string | undefined, url: URL) => {
    const search = url.search;
    const params = url.searchParams;
    if (inner !== "/oauth2/authorize" || method !== "GET") return search;
    if (params.has("sig") || !params.get("code_challenge")) return search;
    const scopes = (params.get("scope") ?? "").split(" ").filter(Boolean);
    if (!scopes.length || scopes.includes("offline_access")) return search;
    const next = new URLSearchParams(params);
    next.set("scope", [...scopes, "offline_access"].join(" "));
    return `?${next}`;
  };

  const authRoute = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    let path = url.pathname;
    // Older clients look for the sign-in details at the root.
    if (path === "/.well-known/oauth-authorization-server")
      path = `/.well-known/oauth-authorization-server${AUTH_PATH}`;
    const inner = path.startsWith(`${AUTH_PATH}/`) ? path.slice(AUTH_PATH.length) : null;
    const allowed =
      path.startsWith("/.well-known/oauth-protected-resource") ||
      path === `/.well-known/oauth-authorization-server${AUTH_PATH}` ||
      (inner !== null && AUTH_ROUTES.has(inner));
    if (!allowed) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      return void res.end(JSON.stringify({ error: `No route ${url.pathname}` }));
    }
    // No AI app sign-in on a plain http address: say why instead of a bare 404.
    const oauthPath =
      path.startsWith("/.well-known/oauth-") || (inner?.startsWith("/oauth2/") ?? false);
    if (!aiSignIn && oauthPath) {
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      return void res.end(JSON.stringify({ error: AI_SIGN_IN_NEEDS_HTTPS }));
    }
    // A session whose account still has its starting password may not
    // approve apps: a browser opening the authorize address changes the
    // password first and then comes back to it; anything else is refused.
    if (inner !== null && !AUTH_ROUTES_BEFORE_PASSWORD_CHANGE.has(inner) && req.headers.cookie) {
      const s = await auth.api.getSession({ headers: toRequest(req, publicUrl).headers });
      if (s?.user.mustChangePassword) {
        if (inner === "/oauth2/authorize" && req.method === "GET") {
          const back = `${url.pathname}${url.search}`;
          res.writeHead(302, {
            location: `${SCREENS.changePassword}?next=${encodeURIComponent(back)}`,
            "cache-control": "no-store",
          });
          return void res.end();
        }
        const refused = new PasswordChangeRequired();
        res.writeHead(403, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        return void res.end(JSON.stringify({ error: refused.message, code: refused.code }));
      }
    }
    const body = await readRaw(req);
    const search = withOfflineAccess(inner, req.method, url);
    const request = toRequest(req, publicUrl, body);
    const rewritten =
      path === url.pathname && search === url.search
        ? request
        : new Request(new URL(path + search, publicUrl), request);
    const response = await auth.handler(rewritten);
    // A browser opening the authorize address gets a real redirect, even one
    // that doesn't say it is navigating (Better Auth then answers in JSON).
    if (inner === "/oauth2/authorize" && req.method === "GET" && response.status === 200) {
      const body = (await response
        .clone()
        .json()
        .catch(() => null)) as { redirect?: boolean; url?: string } | null;
      if (body?.redirect && typeof body.url === "string") {
        for (const c of response.headers.getSetCookie()) res.appendHeader("set-cookie", c);
        res.writeHead(302, { location: body.url, "cache-control": "no-store" });
        return void res.end();
      }
    }
    await sendResponse(res, response);
  };

  return async (req: IncomingMessage, res: ServerResponse) => {
    const started = performance.now();
    const url = new URL(req.url ?? "/", publicUrl);
    const isTag = tag.owns(url.pathname);
    if (!isTag) {
      for (const [k, v] of baseSecurityHeaders) res.setHeader(k, v);
      res.on("finish", () =>
        log(
          `${req.method} ${url.pathname} ${res.statusCode} ${Math.round(performance.now() - started)}ms` +
            (res.getHeader("x-pragnatics-user")
              ? ` user ${res.getHeader("x-pragnatics-user")}`
              : ""),
        ),
      );
    }
    try {
      const ip = resolveClientIp(trustProxy, req);
      rememberClientIp(req, ip);
      // The tag's script and hits: their own per-address limit, nothing else shared.
      if (isTag) {
        res.setHeader("x-content-type-options", "nosniff");
        if (publicUrl.startsWith("https://"))
          res.setHeader("strict-transport-security", "max-age=31536000");
        return await tag.handle(req, res, url);
      }
      if (url.pathname !== "/api/health" && !perIp.allow(limitKey(ip))) {
        res.writeHead(429, { "content-type": "text/plain; charset=utf-8", "retry-after": "60" });
        return void res.end("Too many requests. Wait a minute and try again.");
      }
      if (url.pathname === "/mcp") return await mcp(req, res, perCaller);
      if (url.pathname.startsWith("/.well-known/") || url.pathname.startsWith(`${AUTH_PATH}/`))
        return await authRoute(req, res, url);
      if (isSignInApiPath(url.pathname)) return await signInApi(req, res, url);
      if (url.pathname === "/api" || url.pathname.startsWith("/api/"))
        return await api(req, res, url);
      if (req.method === "GET" && serveIcon(url.pathname, res)) return;
      if (isPagePath(url.pathname)) return await pages(req, res, url);
      // Every other address is the dashboard app (apps/web).
      return await app(req, res, url);
    } catch (error) {
      if (tag.owns(url.pathname))
        tagProblem("error", `Error on ${req.method} ${url.pathname}: ${describeError(error)}`);
      else log(`Error on ${req.method} ${url.pathname}: ${(error as Error).message}`);
      if (!res.headersSent) {
        const tooLarge = error instanceof TooLarge;
        res.writeHead(tooLarge ? 413 : 500, { "content-type": "text/plain; charset=utf-8" });
        res.end(
          tooLarge
            ? "The request is too large."
            : "Pragnatics could not answer. The server log has the details.",
        );
      } else res.end();
    }
  };
}
