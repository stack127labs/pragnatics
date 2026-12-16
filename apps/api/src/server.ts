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
  type Auth,
  addMember,
  aiSignInAllowed,
  audit,
  auditLog,
  type Caller,
  CredentialNotFound,
  callerFromKey,
  callerFromSession,
  createKey,
  deleteKey,
  deleteUser,
  Forbidden,
  KEY_PREFIX,
  listAdmins,
  listApprovals,
  listKeys,
  listMembers,
  listUsers,
  McpOnlyKey,
  orderProjects,
  PasswordChangeRequired,
  ProjectNotFound,
  removeApproval,
  removeMember,
  requireAdmin,
  requireRead,
  requireSession,
  requireWrite,
  SessionEnded,
  saveProjectOrder,
  setAdmin,
  setMemberRole,
  setStartingPassword,
  updateApproval,
  updateKey,
  visibleProjects,
} from "@pragnatics/auth";
import type { GoogleOAuthClient } from "@pragnatics/connectors";
import {
  buildVersion,
  type GeoStatus,
  limitedLog,
  ProjectSettingInvalid,
  projectRawKeepMonths,
  projectSlugBase,
  projectTimeZone,
  projectWeekStart,
  TagCollector,
} from "@pragnatics/core";
import {
  ConnectorNotAllowed,
  ConnectorNotFound,
  type Database,
  eq,
  projectPageRules,
  schema,
  setPrimary,
  unlinkConnector,
  updateConnectorStatus,
} from "@pragnatics/db";
import {
  SitemapReads,
  type SitemapReadsOptions,
  siteStatus,
  TagCheckRefused,
} from "@pragnatics/site-reader";
import {
  AdsCurrencyMixed,
  type AdsQuery,
  addPages,
  addRule,
  adsOverTime,
  adsPage,
  adsPages,
  adsTotals,
  type BingQuery,
  type Breakdown,
  bingBacklinks,
  bingCrawl,
  bingCrawlPages,
  bingIssues,
  bingPage,
  bingPages,
  bingPositions,
  bingSitemaps,
  bingTerm,
  bingTerms,
  bingTotals,
  type CardScope,
  type Compare,
  capabilities,
  checkMetricFilters,
  compareParam,
  createGroup,
  deleteGroup,
  detail,
  eventProperties,
  type Filter,
  type GithubQuery,
  type GroupRange,
  GscFilterUnavailable,
  type GscQuery,
  githubCodeFrequency,
  githubCommits,
  githubContributors,
  githubDiscussions,
  githubForks,
  githubIssues,
  githubNumbers,
  githubPopular,
  githubReleases,
  githubRepos,
  githubRuns,
  githubStars,
  githubTraffic,
  glance,
  groupBacklinks,
  groupCards,
  groupHealth,
  groupIdOf,
  groupLinks,
  groupNumbers,
  groupPages,
  groupReach,
  gscAppearance,
  gscBranded,
  gscCountries,
  gscDevices,
  gscInspectionSummary,
  gscOverTime,
  gscPageQueries,
  gscPages,
  gscQueries,
  gscQueryPages,
  gscSitemaps,
  gscTotals,
  gscUrlInspection,
  keyEvents,
  listGroups,
  listProjects,
  type MetricFilter,
  overTime,
  overview,
  type Preset,
  pageLinks,
  pageReport,
  pageSuggestions,
  parseFilter,
  parseMetricFilter,
  previewGroup,
  projectSitemaps,
  projectUpdates,
  type RangeVisitors,
  type RuleKind,
  removeListed,
  removePages,
  removeRule,
  renameGroup,
  resolvePageInput,
  SITE_HEALTH_PARTS,
  type SiteHealthPart,
  type StatsQuery,
  type Step,
  setBreadcrumbLevels,
  siteBacklinks,
  siteHealth,
  siteLinks,
  top,
  validateSitemapRule,
} from "@pragnatics/stats";
import {
  AlreadyInProject,
  describeError,
  HistoryCopyBusy,
  HistoryCopyUnavailable,
  NameTaken,
  PageRulesDiffer,
  projectConnector,
  projectRetentionEstimate,
  type SetupClients,
  SetupProblem,
  storageStatus,
  tagStatus,
} from "@pragnatics/sync";
import { adsOAuthRoutes } from "./ads.ts";
import { createAppHandler } from "./app.ts";
import { APPROVAL_EXPIRED, ApprovalProblem, createApproval } from "./approve.ts";
import { serveIcon } from "./brand.ts";
import { limitKey, rememberClientIp, resolveClientIp, type TrustProxy } from "./client-ip.ts";
import { sendJsonBuffer } from "./compress.ts";
import { connectorRoutes } from "./connectors.ts";
import { createMcp } from "./mcp.ts";
import { createPageChecker, type PageCheckerOptions } from "./page-check.ts";
import { createPages, isPagePath, securityHeaders } from "./pages.ts";
import { RateLimiter } from "./rate-limit.ts";
import { ApiResponseCache, isCacheableProjectPath } from "./response-cache.ts";
import { DEFAULT_COLLECT_PATH, DEFAULT_SCRIPT_PATH } from "./settings.ts";
import {
  createSignInApi,
  isSignInApiPath,
  oauthContinuation,
  passwordChanger,
  SCREENS,
  signedOAuthQuery,
  TooManyTries,
  wrongAddress,
} from "./sign-in.ts";
import { createTagHandler, type TagScript } from "./tag.ts";
import { createTagChecker, TagCheckBusy, type TagCheckerOptions } from "./tag-check.ts";
import { loadTagScript } from "./tag-script.ts";
import { Answer, Redirect, readRaw, sendResponse, TooLarge, toRequest } from "./web.ts";

/** Pragnatics' own tag: where its script and hits go, and what serves them (tag.ts). */
export interface TagOptions {
  /** Writes kept hits. Default: one made and started here. */
  collector?: TagCollector;
  /** PRAGNATICS_SCRIPT_PATH. Default /p.js. */
  scriptPath?: string;
  /** PRAGNATICS_COLLECT_PATH. Default /api/p. */
  collectPath?: string;
  /** The script file. Default: loadTagScript (tag-script.ts). */
  script?: () => TagScript | null | Promise<TagScript | null>;
  /** The location database's status. Default: none. */
  geo?: () => GeoStatus;
  /** Hits per address per window. Default TAG_RATE. */
  rate?: { max: number; windowMs: number };
  /** The tag check (tag-check.ts). Tests route its pages to local servers. */
  check?: TagCheckerOptions;
}

export interface ApiOptions {
  auth: Auth;
  /** Where people and apps reach Pragnatics, for example https://analytics.example.com. */
  publicUrl: string;
  /** Where the MCP fetches the token signing keys. Default: this server's public address. */
  jwksUrl?: string;
  /**
   * Which proxy's forwarded header names the visitor (PRAGNATICS_TRUST_PROXY,
   * client-ip.ts). Default: none, the connection's own address.
   */
  trustProxy?: TrustProxy;
  log?: (message: string) => void;
  /** The built dashboard app (apps/web/dist), served under /app. Default: that folder. */
  webDist?: string;
  /** Encrypts the connector keys people add. Default: PRAGNATICS_SECRET_KEY. */
  secretKey?: string;
  /** The services connector setup calls. Tests point them at local servers. */
  setupClients?: SetupClients;
  /** The running build (GET /api/version). Default: buildVersion() in @pragnatics/core. */
  version?: string;
  /**
   * The self-hoster's Google OAuth client, for AdSense's "Sign in with Google".
   * Default: PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID and PRAGNATICS_GOOGLE_OAUTH_CLIENT_SECRET.
   */
  googleOAuth?: GoogleOAuthClient | null;
  /** Google's token address. Only tests change it. */
  googleTokenUrl?: string;
  /**
   * Reading sitemap rules' files on demand (previews, rules just saved).
   * Tests (and local testing, PRAGNATICS_SITE_READER_ORIGIN) point it at a local site.
   */
  siteReader?: SitemapReadsOptions;
  /** Pragnatics' own tag (tag.ts). */
  tag?: TagOptions;
  /** The page report's live check (page-check.ts). Tests route its pages to local servers. */
  pageCheck?: PageCheckerOptions;
}

/** A mistake in the request: answered with 400 and its message. */
class BadRequest extends Error {}
class NotFound extends Error {}
class Unauthorized extends Error {}

type Handler = (ctx: {
  caller: Caller;
  params: Record<string, string>;
  query: URLSearchParams;
  body: () => Promise<Record<string, unknown>>;
  req: IncomingMessage;
}) => Promise<unknown>;

/** Routes an account with a starting password may use before changing it. */
const BEFORE_PASSWORD_CHANGE = new Set([
  "GET /api/me",
  "POST /api/account/password",
  // Answers where to change the password first, so the app's sign-in goes on after.
  "GET /api/approve",
]);

/** Longest project name a rename accepts. */
const PROJECT_NAME_MAX = 100;
/** A project as the API gives it after a change. */
const projectOut = (p: typeof schema.projects.$inferSelect) => ({
  id: p.id,
  name: p.name,
  slug: p.slug,
  type: p.type,
  timeZone: p.timeZone,
  weekStart: p.weekStart,
  rawKeepMonths: p.rawKeepMonths,
});

/** What changing the time zone does (shown after the change and in the settings). */
export const TIME_ZONE_NOTE =
  "Days, hours and ranges now follow the new time zone. Nothing stored is lost or copied again: raw visits are kept in UTC and are counted again in the new zone; days stored as totals (GA4, Search Console, Bing, ad networks) stay the service's own days. GA4's visitors for whole ranges are asked again for the new days when first read.";

/** What changing the week start does. */
export const WEEK_START_NOTE =
  "This week, last week and weekly chart steps now start on the new day. On GA4 days, visitors of weeks that start on another day than Monday are asked from GA4 when a chart needs them, so they may take a moment to load.";

/** What a raw-row limit does. */
export const rawKeepNote = (months: number | null) =>
  months === null
    ? "Raw rows are kept for good again. Rows already removed don't come back: their months stay saved daily totals."
    : `Raw rows (single pageviews, events and event properties) older than ${months} months are saved as daily totals and then removed by the worker, on every run (a little each run, so a long backlog takes several runs; a month is saved only once the connector's import has read it whole). Saved for those months: daily totals, the lists of pages, entry pages, traffic sources, places, technology and events (and the page × channel × country × device split), and exact visitors of each day, week (of the project's week start) and month, so charts and those lists keep their numbers. To save disk, a day keeps its 1,000 most viewed pages and entry pages one by one and the rest in an (other) row (every page is kept per month), and week visitors of the 5,000 pages with the most visitors. Lost for good: hourly charts; event properties; visit paths; the lists of exit pages, referrers, page titles, hostnames, screens, languages, utm_content and utm_term; page lists filtered by entry page or by event, and other filters no saved list has together; exact visits for several pages together (a page group or a page filter matching several pages gives visits as at least and at most); exact visitors of ranges that are not one day, week or month (given as at least and at most); and later page address changes that split a page (saved months keep the paths they were saved with; two that become one page are joined, their visitors in a saved week or month given as at least and at most). Saved days are days in the project's time zone when first saved, and stay there. A connector shared with another project keeps the longest time any of its projects asks for. Daily totals stored by GA4, Search Console, Bing and ad networks are not affected.`;

const checkProjectName = (name: string) => {
  if (!name) throw new BadRequest("The project name can't be empty");
  if (name.length > PROJECT_NAME_MAX)
    throw new BadRequest(`The project name can be at most ${PROJECT_NAME_MAX} characters`);
};

/**
 * Better Auth addresses that are reachable from outside. Everything else it
 * offers stays internal: open sign-up, email sign-in (the app's screens use
 * POST /api/sign-in, which checks for a starting password first), its own
 * key and client admin routes, and password changes (Pragnatics' own, under the
 * account's lock: changeOwnPassword in packages/auth).
 */
const AUTH_ROUTES = new Set([
  "/sign-out",
  "/get-session",
  "/list-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/jwks",
  "/oauth2/authorize",
  "/oauth2/token",
  "/oauth2/register",
  "/oauth2/consent",
  "/oauth2/continue",
  "/oauth2/revoke",
  "/.well-known/oauth-authorization-server",
]);

/**
 * Of those, the ones a session with a starting password may use: signing
 * out, who is signed in, and the ones that don't act for the signed-in
 * person (keys for checking tokens, an app's own registration, token and
 * revoke calls). Approving an app (authorize, consent, continue) and the
 * session lists wait until the password is changed.
 */
const AUTH_ROUTES_BEFORE_PASSWORD_CHANGE = new Set([
  "/sign-out",
  "/get-session",
  "/jwks",
  "/oauth2/token",
  "/oauth2/register",
  "/oauth2/revoke",
]);

/** The request handler, for `http.createServer`. */
export function createApi(
  stores: { db: Database; analytics: AnalyticsEngine; rangeVisitors?: RangeVisitors },
  options: ApiOptions,
) {
  const { db } = stores;
  const { auth } = options;
  const publicUrl = options.publicUrl.replace(/\/$/, "");
  const origin = new URL(publicUrl).origin;
  const log = options.log ?? (() => {});
  // Read once: a deploy restarts the server.
  const version = options.version ?? buildVersion();
  const changePassword = passwordChanger(db, auth);
  const pages = createPages({ db, auth, publicUrl });
  const signInApi = createSignInApi({ db, auth, publicUrl });
  const approval = createApproval({ db, auth, publicUrl });
  const app = createAppHandler(options.webDist);
  const mcp = createMcp(stores, { auth, publicUrl, jwksUrl: options.jwksUrl, log });
  // Off on a plain http address that isn't this machine: MCP keys still work.
  const aiSignIn = aiSignInAllowed(publicUrl);
  // Sitemap files read now for previews and new sitemap rules, one read per
  // project at a time, each file at most once a minute.
  const sitemapReads = new SitemapReads(db, { log, ...options.siteReader });
  // Per address: everything. Per person: the API and the MCP.
  const perIp = new RateLimiter(600, 60_000);
  const perCaller = new RateLimiter(600, 60_000);
  setInterval(() => {
    perIp.sweep();
    perCaller.sweep();
  }, 60_000).unref();
  const responseCache = new ApiResponseCache(db, stores.analytics);
  const inflightUpdates = new Map<string, Promise<unknown>>();
  const baseSecurityHeaders = Object.entries(securityHeaders(publicUrl));
  const trustProxy: TrustProxy = options.trustProxy ?? { mode: "none" };
  // Pragnatics' own tag: its script and hit addresses, answered before
  // anything else, by a module that can only add hits (tag.ts).
  const tagOptions = options.tag ?? {};
  const tagAddresses = {
    publicUrl,
    scriptPath: tagOptions.scriptPath ?? DEFAULT_SCRIPT_PATH,
    collectPath: tagOptions.collectPath ?? DEFAULT_COLLECT_PATH,
  };
  const tagCollector =
    tagOptions.collector ??
    (() => {
      const made = new TagCollector({ db, log, describe: describeError });
      made.start();
      return made;
    })();
  const tagGeo =
    tagOptions.geo ?? ((): GeoStatus => ({ source: "none", updatedAt: null, credit: null }));
  const tag = createTagHandler({
    db,
    collector: tagCollector,
    scriptPath: tagAddresses.scriptPath,
    collectPath: tagAddresses.collectPath,
    script: tagOptions.script ?? loadTagScript,
    rate: tagOptions.rate,
    trustProxy,
    log,
    describe: describeError,
  });
  const tagCheck = createTagChecker(tagAddresses, tagOptions.check);
  const pageCheck = createPageChecker(publicUrl, options.pageCheck);
  // An error answering a tag hit could repeat for every hit: one line a minute at most.
  const tagProblem = limitedLog(log);

  const routes: { method: string; pattern: RegExp; keys: string[]; handler: Handler }[] = [];
  const route = (method: string, path: string, handler: Handler) => {
    const keys: string[] = [];
    const pattern = new RegExp(
      `^${path.replace(/:([a-z]+)/g, (_, k: string) => {
        keys.push(k);
        return "([^/]+)";
      })}$`,
    );
    routes.push({ method, pattern, keys, handler });
  };

  /** The stats question from query parameters. */
  /** Filters from `filter=country=US,IN` (any number) and `filters=[…]` (JSON). */
  const filtersOf = (q: URLSearchParams): Filter[] => {
    const filters: Filter[] = q.getAll("filter").map(parseFilter);
    const json = q.get("filters");
    if (json) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch {
        throw new BadRequest("filters must be a JSON array of filters");
      }
      if (!Array.isArray(parsed)) throw new BadRequest("filters must be a JSON array of filters");
      filters.push(...(parsed as Filter[]));
    }
    return filters;
  };
  /** Performance filters from `metricFilter=pageviews>=100` (any number) and `metricFilters=[…]` (JSON). */
  const metricFiltersOf = (q: URLSearchParams, name = "metricFilter"): MetricFilter[] => {
    const out: MetricFilter[] = q.getAll(name).map(parseMetricFilter);
    if (name === "metricFilter") {
      const json = q.get("metricFilters");
      if (json) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(json);
        } catch {
          throw new BadRequest("metricFilters must be a JSON array of performance filters");
        }
        if (!Array.isArray(parsed))
          throw new BadRequest("metricFilters must be a JSON array of performance filters");
        for (const item of parsed) {
          if (typeof item === "string") out.push(parseMetricFilter(item));
          else if (item && typeof item === "object") out.push(item as MetricFilter);
          else throw new BadRequest("metricFilters entries must be performance filter objects");
        }
      }
    }
    checkMetricFilters(out);
    return out;
  };
  const statsQuery = (projectId: string, q: URLSearchParams): StatsQuery => {
    const from = q.get("from");
    const filters = filtersOf(q);
    const metricFilters = metricFiltersOf(q);
    return {
      projectId,
      connector: q.get("connector") ?? undefined,
      range: from
        ? { from, to: q.get("to") ?? from }
        : ((q.get("range") as Preset | null) ?? undefined),
      compare: "none",
      // previous, year, none, or connector:ID (the same days counted by another tool).
      ...compareParam(q.get("compare")),
      filters,
      ...(metricFilters.length ? { metricFilters } : {}),
    };
  };
  const num = (q: URLSearchParams, name: string) => {
    const v = q.get(name);
    if (v === null) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new BadRequest(`${name} must be a number`);
    return n;
  };
  const text = (body: Record<string, unknown>, name: string) => {
    const v = body[name];
    if (typeof v !== "string" || !v) throw new BadRequest(`Send "${name}" as text`);
    return v;
  };
  const list = (body: Record<string, unknown>, name: string) => {
    const v = body[name];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
      throw new BadRequest(`Send "${name}" as a list of text`);
    return v as string[];
  };
  const onlyFields = (b: Record<string, unknown>, allowed: string[]) => {
    const other = Object.keys(b).filter((k) => !allowed.includes(k));
    if (other.length)
      throw new BadRequest(`Only ${allowed.map((k) => `"${k}"`).join(" and ")} can be changed`);
  };
  const name = (p: Record<string, string>) => decodeURIComponent(p.group ?? "");
  const project = (p: Record<string, string>) => p.project ?? "";

  /** A read route on a project: any role, any key or app that includes it. */
  const read = (method: string, path: string, handler: Handler) =>
    route(method, path, async (ctx) => {
      await requireRead(db, ctx.caller, project(ctx.params));
      return handler(ctx);
    });
  /** A change to a project: managers and admins, with write access. */
  const write = (method: string, path: string, handler: Handler) =>
    route(method, path, async (ctx) => {
      await requireWrite(db, ctx.caller, project(ctx.params));
      return handler(ctx);
    });

  // Who is asking, and their projects.
  route("GET", "/api/me", async ({ caller }) => ({
    id: caller.userId,
    email: caller.email,
    name:
      caller.name !== undefined
        ? caller.name
        : ((
            await db
              .select({ name: schema.users.name })
              .from(schema.users)
              .where(eq(schema.users.id, caller.userId))
          )[0]?.name ?? ""),
    isAdmin: caller.isAdmin,
    mustChangePassword: caller.mustChangePassword === true,
    via: caller.via,
    access: caller.access,
    projects: caller.projects,
  }));
  // Your own password. Ends every other session; this browser stays signed in.
  // {"keep": true} instead keeps the current password (a starting one included)
  // and only clears the must-change flag; no password is asked.
  route("POST", "/api/account/password", async ({ caller, body }) => {
    requireSession(caller);
    const b = await body();
    await changePassword(caller, {
      currentPassword: b.keep === true ? "" : text(b, "currentPassword"),
      newPassword: b.keep === true ? null : text(b, "newPassword"),
    });
    return { ok: true };
  });
  /** The caller's projects, in the person's own order (PUT /api/projects/order). */
  const projectList = async (caller: Caller) => {
    const roles = await visibleProjects(db, caller);
    const projects = await listProjects(stores, new Set(roles.keys()));
    return {
      projects: (await orderProjects(db, caller.userId, projects)).map((p) => ({
        ...p,
        role: roles.get(p.id),
      })),
    };
  };
  route("GET", "/api/projects", async ({ caller }) => projectList(caller));
  // Your own order of your projects. Any role; only a signed-in person.
  route("PUT", "/api/projects/order", async ({ caller, body }) => {
    const b = await body();
    onlyFields(b, ["projects"]);
    await saveProjectOrder(db, caller, list(b, "projects"));
    return projectList(caller);
  });
  route("POST", "/api/projects", async ({ caller, body }) => {
    const b = await body();
    if (caller.access !== "write" || caller.projects !== "all")
      throw new Forbidden("Making projects needs write access to all your projects");
    if (!caller.isAdmin && ![...(await visibleProjects(db, caller)).values()].includes("manager"))
      throw new Forbidden("Only admins and managers can make projects");
    const name = text(b, "name").trim();
    checkProjectName(name);
    // The type is chosen once and never changes.
    const type = b.type === undefined ? "website" : text(b, "type");
    if (!(schema.PROJECT_TYPES as readonly string[]).includes(type))
      throw new BadRequest(`Send "type" as ${schema.PROJECT_TYPES.join(" or ")}`);
    // Any IANA name, saved canonically (Asia/Calcutta → Asia/Kolkata).
    const timeZone = b.timeZone === undefined ? "UTC" : await projectTimeZone(db, b.timeZone);
    const weekStart = b.weekStart === undefined ? 1 : projectWeekStart(b.weekStart);
    return db.transaction(async (tx) => {
      const [made] = await tx
        .insert(schema.projects)
        .values({
          name,
          type: type as schema.ProjectType,
          timeZone,
          weekStart,
          // Any script: romanised, else a short ID; the database makes it unique.
          slug: projectSlugBase(name),
        })
        .returning();
      if (!made) throw new Error("Could not make the project");
      if (!caller.isAdmin)
        await tx.insert(schema.projectMembers).values({
          projectId: made.id,
          userId: caller.userId,
          role: "manager",
          addedBy: caller.userId,
        });
      await audit(tx, { userId: caller.userId, email: caller.email }, "project.create", {
        projectId: made.id,
        details: { name: made.name, type: made.type, timeZone: made.timeZone },
      });
      return projectOut(made);
    });
  });
  /**
   * A project's settings: its name, time zone, week start and how long raw
   * rows are kept. Managers and admins. The type never changes. Each change
   * is in the audit log; `notes` says what a change does to the numbers.
   */
  write("PATCH", "/api/projects/:project", async ({ caller, params, body }) => {
    const b = await body();
    const fields = ["name", "timeZone", "weekStart", "rawKeepMonths"];
    const other = Object.keys(b).filter((k) => !fields.includes(k));
    if (other.length)
      throw new BadRequest(
        `Only ${fields.map((f) => `"${f}"`).join(", ")} can change, not ${other.join(", ")}`,
      );
    const set: Partial<typeof schema.projects.$inferInsert> = {};
    if (b.name !== undefined) {
      if (typeof b.name !== "string") throw new BadRequest('Send "name" as text');
      set.name = b.name.trim();
      checkProjectName(set.name);
    }
    if (b.timeZone !== undefined) set.timeZone = await projectTimeZone(db, b.timeZone);
    if (b.weekStart !== undefined) set.weekStart = projectWeekStart(b.weekStart);
    if (b.rawKeepMonths !== undefined) set.rawKeepMonths = projectRawKeepMonths(b.rawKeepMonths);
    if (!Object.keys(set).length) throw new BadRequest(`Send at least one of ${fields.join(", ")}`);
    return db.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, project(params)))
        // Lock the row so two changes at once record the right "from".
        .for("update");
      if (!before) throw new ProjectNotFound(project(params));
      const [after] = await tx
        .update(schema.projects)
        .set(set)
        .where(eq(schema.projects.id, project(params)))
        .returning();
      if (!after) throw new ProjectNotFound(project(params));
      const who = { userId: caller.userId, email: caller.email };
      const notes: string[] = [];
      if (before.name !== after.name)
        await audit(tx, who, "project.rename", {
          projectId: after.id,
          details: { from: before.name, to: after.name },
        });
      if (before.timeZone !== after.timeZone) {
        await audit(tx, who, "project.time_zone", {
          projectId: after.id,
          details: { from: before.timeZone, to: after.timeZone },
        });
        notes.push(TIME_ZONE_NOTE);
      }
      if (before.weekStart !== after.weekStart) {
        await audit(tx, who, "project.week_start", {
          projectId: after.id,
          details: { from: before.weekStart, to: after.weekStart },
        });
        notes.push(WEEK_START_NOTE);
      }
      if (before.rawKeepMonths !== after.rawKeepMonths) {
        await audit(tx, who, "project.raw_keep_months", {
          projectId: after.id,
          details: { from: before.rawKeepMonths, to: after.rawKeepMonths },
        });
        notes.push(rawKeepNote(after.rawKeepMonths));
      }
      return { ...projectOut(after), notes };
    });
  });
  // What keeping less raw data would do to disk space, per month (managers
  // and admins): the raw rows removed against the totals saved instead, from
  // each website connector's newest whole month (packages/sync/src/retention.ts).
  write("GET", "/api/projects/:project/raw-data/estimate", async ({ params }) =>
    projectRetentionEstimate(db, project(params)),
  );
  // Free disk space where the counting copy lives and the database's size,
  // with a warning when space is low (admins: it's the server's).
  route("GET", "/api/storage", async ({ caller }) => {
    requireAdmin(caller);
    return storageStatus(db, stores.analytics.dir);
  });
  // Deleting a project removes its links and keys, never a shared connector's
  // data. A connector no project uses any more is paused.
  route("DELETE", "/api/projects/:project", async ({ caller, params }) => {
    requireSession(caller);
    requireAdmin(caller);
    return db.transaction(async (tx) => {
      const linked = await tx
        .select({ id: schema.projectConnectors.connectorId })
        .from(schema.projectConnectors)
        .where(eq(schema.projectConnectors.projectId, project(params)));
      const [gone] = await tx
        .delete(schema.projects)
        .where(eq(schema.projects.id, project(params)))
        .returning();
      if (!gone) throw new ProjectNotFound(project(params));
      await updateConnectorStatus(
        tx,
        linked.map((c) => c.id),
      );
      await audit(tx, { userId: caller.userId, email: caller.email }, "project.delete", {
        projectId: gone.id,
        details: { name: gone.name },
      });
      return { ok: true };
    });
  });

  // A project's connectors: list,
  // check a key, add, change the project's key (./connectors.ts).
  const secretKey = () => {
    const key = options.secretKey ?? process.env.PRAGNATICS_SECRET_KEY;
    if (!key) throw new Error("PRAGNATICS_SECRET_KEY is not set, so Pragnatics cannot save keys");
    return key;
  };
  // AdSense's "Sign in with Google" (./ads.ts).
  const adsense = adsOAuthRoutes(
    { route, write },
    {
      db,
      publicUrl,
      secretKey,
      oauth: options.googleOAuth,
      tokenUrl: options.googleTokenUrl,
      clients: options.setupClients,
    },
  );
  connectorRoutes(
    { read, write },
    { db, clients: options.setupClients, secretKey: options.secretKey, adsense },
  );
  // Pragnatics' own tag: its snippet, addresses, recent hits and location database.
  read("GET", "/api/projects/:project/connectors/:connector/tag-status", async ({ params }) => {
    const row = await projectConnector(db, project(params), params.connector ?? "");
    return tagStatus(db, row, tagAddresses, tagGeo(), tag.proxyStatus());
  });
  // Opens the tag's site from the server and says why visits may not arrive.
  read(
    "POST",
    "/api/projects/:project/connectors/:connector/tag-check",
    async ({ params, body }) => {
      const b = await body();
      if (Object.keys(b).some((k) => k !== "url"))
        throw new BadRequest('Send only "url": the page to check, or nothing');
      const row = await projectConnector(db, project(params), params.connector ?? "");
      return tagCheck(row, b.url);
    },
  );
  write(
    "POST",
    "/api/projects/:project/connectors/:connector/primary",
    async ({ caller, params }) =>
      db.transaction(async (tx) => {
        const primary = await setPrimary(tx, project(params), params.connector ?? "");
        await audit(tx, { userId: caller.userId, email: caller.email }, "connector.primary", {
          projectId: project(params),
          details: { connectorId: primary.id, name: primary.name },
        });
        return { primary };
      }),
  );
  write("DELETE", "/api/projects/:project/connectors/:connector", async ({ caller, params }) =>
    db.transaction(async (tx) => {
      const result = await unlinkConnector(tx, project(params), params.connector ?? "");
      await audit(tx, { userId: caller.userId, email: caller.email }, "connector.unlink", {
        projectId: project(params),
        details: { connectorId: result.removed.id, name: result.removed.name },
      });
      return {
        ok: true,
        removed: result.removed,
        primary: result.primary,
        message: !result.wasPrimary
          ? `Removed "${result.removed.name}" from the project. Its data stays.`
          : result.primary
            ? `Removed "${result.removed.name}", which was the primary. "${result.primary.name}" is the primary now.`
            : `Removed "${result.removed.name}", which was the primary. The project has no website analytics connector left, so it has no primary.`,
      };
    }),
  );

  // Stats questions.
  read("GET", "/api/projects/:project/stats/overview", async ({ params, query }) =>
    overview(stores, statsQuery(project(params), query)),
  );
  read("GET", "/api/projects/:project/stats/over-time", async ({ params, query }) =>
    overTime(stores, {
      ...statsQuery(project(params), query),
      step: (query.get("step") as Step | null) ?? undefined,
    }),
  );
  read("GET", "/api/projects/:project/stats/top", async ({ params, query }) => {
    const by = query.get("by");
    if (!by) throw new BadRequest("Send by, for example by=page");
    const having = metricFiltersOf(query, "having");
    return top(stores, {
      ...statsQuery(project(params), query),
      by: by as Breakdown,
      key: query.get("key") ?? undefined,
      limit: num(query, "limit"),
      offset: num(query, "offset"),
      search: query.get("search") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
      ...(having.length ? { having } : {}),
    });
  });
  read("GET", "/api/projects/:project/stats/detail", async ({ params, query }) => {
    const item = query.get("item");
    if (!item) throw new BadRequest("Send item, for example item=page^=/blog");
    return detail(stores, {
      ...statsQuery(project(params), query),
      item: parseFilter(item),
      limit: num(query, "limit"),
    });
  });
  read("GET", "/api/projects/:project/stats/event-properties", async ({ params, query }) => {
    const event = query.get("event");
    if (!event) throw new BadRequest("Send event, the event name");
    return eventProperties(stores, { ...statsQuery(project(params), query), event });
  });

  read("GET", "/api/projects/:project/stats/key-events", async ({ params, query }) =>
    keyEvents(stores, {
      ...statsQuery(project(params), query),
      limit: num(query, "limit"),
      offset: num(query, "offset"),
    }),
  );
  // The running build, for pages outside a project (any signed-in caller).
  route("GET", "/api/version", async () => ({ version }));
  // Whether the project's data changed, asked about once a minute by open pages,
  // with the running build so a page can offer to reload after a deploy.
  read("GET", "/api/projects/:project/updates", async ({ params }) => {
    const id = project(params);
    const running = inflightUpdates.get(id);
    if (running) return running;
    const task = projectUpdates(stores, id).then((u) => ({ version, ...u }));
    inflightUpdates.set(id, task);
    try {
      return await task;
    } finally {
      if (inflightUpdates.get(id) === task) inflightUpdates.delete(id);
    }
  });
  // What each website analytics connector can show.
  read("GET", "/api/projects/:project/capabilities", async ({ params }) =>
    capabilities(stores, project(params)),
  );

  // Bing Webmaster Tools, from Pragnatics' own copy.
  // Presets end at Bing's newest day (stats/src/range.ts, delayedRange).
  const bingQuery = (p: Record<string, string>, q: URLSearchParams): BingQuery => ({
    projectId: project(p),
    // The project's Bing connector to read, when it has several (one per site).
    connector: q.get("connector") ?? undefined,
    range: (q.get("range") as Preset | null) ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    compare: (q.get("compare") as Compare | null) ?? undefined,
    filters: filtersOf(q),
    limit: num(q, "limit"),
    offset: num(q, "offset"),
  });
  const required = (q: URLSearchParams, name: string, example: string) => {
    const v = q.get(name);
    if (!v) throw new BadRequest(`Send ${name}, for example ${name}=${example}`);
    return v;
  };
  const bing = "/api/projects/:project/bing";
  read("GET", `${bing}/totals`, async ({ params, query }) =>
    bingTotals(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/terms`, async ({ params, query }) =>
    bingTerms(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/term`, async ({ params, query }) =>
    bingTerm(db, { ...bingQuery(params, query), term: required(query, "term", "running shoes") }),
  );
  read("GET", `${bing}/pages`, async ({ params, query }) =>
    bingPages(db, {
      ...bingQuery(params, query),
      search: query.get("search") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${bing}/page`, async ({ params, query }) =>
    bingPage(db, { ...bingQuery(params, query), page: required(query, "page", "/blog") }),
  );
  read("GET", `${bing}/positions`, async ({ params, query }) =>
    bingPositions(db, {
      ...bingQuery(params, query),
      page: required(query, "page", "/blog"),
      term: required(query, "term", "running shoes"),
    }),
  );
  // The Crawl tab: presets end at Bing's newest crawl day.
  read("GET", `${bing}/crawl`, async ({ params, query }) =>
    bingCrawl(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/crawl/pages`, async ({ params, query }) =>
    bingCrawlPages(db, {
      ...bingQuery(params, query),
      search: query.get("search") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${bing}/sitemaps`, async ({ params, query }) =>
    bingSitemaps(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/issues`, async ({ params, query }) =>
    bingIssues(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/backlinks`, async ({ params, query }) =>
    bingBacklinks(db, { ...bingQuery(params, query), page: query.get("page") ?? undefined }),
  );

  // Google Search Console, from Pragnatics' own copy.
  // Presets end at Search Console's newest day, fresh days included (stats/src/range.ts, delayedRange).
  const gscQuery = (p: Record<string, string>, q: URLSearchParams): GscQuery => ({
    projectId: project(p),
    // The project's Search Console connector to read, when it has several (one per site).
    connector: q.get("connector") ?? undefined,
    type: q.get("type") ?? undefined,
    range: (q.get("range") as Preset | null) ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    compare: (q.get("compare") as Compare | null) ?? undefined,
    filters: filtersOf(q),
    limit: num(q, "limit"),
    offset: num(q, "offset"),
  });
  const gscSearch = (p: Record<string, string>, q: URLSearchParams) => ({
    ...gscQuery(p, q),
    search: q.get("search") ?? undefined,
  });
  const gsc = "/api/projects/:project/gsc";
  read("GET", `${gsc}/totals`, async ({ params, query }) => gscTotals(db, gscQuery(params, query)));
  read("GET", `${gsc}/over-time`, async ({ params, query }) =>
    gscOverTime(db, { ...gscQuery(params, query), step: query.get("step") ?? undefined }),
  );
  read("GET", `${gsc}/queries`, async ({ params, query }) =>
    gscQueries(db, gscQuery(params, query)),
  );
  read("GET", `${gsc}/query`, async ({ params, query }) =>
    gscQueryPages(stores, {
      ...gscQuery(params, query),
      query: required(query, "query", "running shoes"),
    }),
  );
  read("GET", `${gsc}/pages`, async ({ params, query }) =>
    gscPages(stores, {
      ...gscSearch(params, query),
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${gsc}/page`, async ({ params, query }) =>
    gscPageQueries(stores, { ...gscQuery(params, query), page: required(query, "page", "/blog") }),
  );
  read("GET", `${gsc}/countries`, async ({ params, query }) =>
    gscCountries(db, gscSearch(params, query)),
  );
  read("GET", `${gsc}/devices`, async ({ params, query }) =>
    gscDevices(db, gscSearch(params, query)),
  );
  read("GET", `${gsc}/appearance`, async ({ params, query }) =>
    gscAppearance(db, gscSearch(params, query)),
  );
  read("GET", `${gsc}/branded`, async ({ params, query }) =>
    gscBranded(db, gscSearch(params, query)),
  );
  read("GET", `${gsc}/sitemaps`, async ({ params, query }) =>
    gscSitemaps(db, gscQuery(params, query)),
  );
  read("GET", `${gsc}/inspection`, async ({ params, query }) =>
    gscUrlInspection(db, {
      ...gscQuery(params, query),
      page: query.get("page") ?? undefined,
      status: query.get("status") ?? undefined,
      group: query.get("group") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${gsc}/inspection/summary`, async ({ params, query }) =>
    gscInspectionSummary(db, gscQuery(params, query)),
  );

  // Ad revenue, from Pragnatics' own copy of every ad connector.
  const adsQuery = (p: Record<string, string>, q: URLSearchParams): AdsQuery => ({
    projectId: project(p),
    connector: q.get("connector") ?? undefined,
    range: (q.get("range") as Preset | null) ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    compare: (q.get("compare") as Compare | null) ?? undefined,
    // Only group filters: the group's page rows instead of site totals.
    filters: filtersOf(q),
    limit: num(q, "limit"),
    offset: num(q, "offset"),
  });
  const ads = "/api/projects/:project/ads";
  read("GET", `${ads}/totals`, async ({ params, query }) =>
    adsTotals(stores, adsQuery(params, query)),
  );
  read("GET", `${ads}/over-time`, async ({ params, query }) =>
    adsOverTime(stores, adsQuery(params, query)),
  );
  read("GET", `${ads}/pages`, async ({ params, query }) =>
    adsPages(stores, {
      ...adsQuery(params, query),
      search: query.get("search") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${ads}/page`, async ({ params, query }) =>
    adsPage(stores, { ...adsQuery(params, query), page: required(query, "page", "/blog") }),
  );

  // The page report: one page's facts from every source, suggestions for its search box,
  // and a live check of the page (docs/api.md, "Page report").
  read("GET", "/api/projects/:project/page-report/suggest", async ({ params, query }) =>
    pageSuggestions(stores, {
      projectId: project(params),
      q: query.get("q") ?? "",
      limit: num(query, "limit"),
    }),
  );
  read("GET", "/api/projects/:project/page-report", async ({ params, query }) =>
    pageReport(stores, {
      projectId: project(params),
      url: required(query, "url", "https://example.com/blog"),
    }),
  );
  read("POST", "/api/projects/:project/page-report/check", async ({ params, body }) => {
    const b = await body();
    if (Object.keys(b).some((k) => k !== "url"))
      throw new BadRequest('Send only "url": the page to check');
    const rules = await projectPageRules(db, project(params));
    return pageCheck({ id: project(params), hostnames: rules.hostnames }, b.url);
  });

  // Cards shared by the group page, the page report and the website's section
  // pages (docs/api.md, "Cards"): `group=ID or name`, `page=KEY` (a page
  // key or an address) or `site=1` (the whole website), only one of them.
  const cardScope = async (p: Record<string, string>, q: URLSearchParams): Promise<CardScope> => {
    const group = q.get("group");
    const page = q.get("page");
    const site = q.get("site");
    if (site !== null && site !== "1") throw new BadRequest("site takes only 1");
    if ([group, page, site].filter(Boolean).length > 1)
      throw new BadRequest(
        site ? "Send site=1, group or page, only one" : "Send group or page, not both",
      );
    if (site) return { site: true };
    if (group) return { group };
    if (!page)
      throw new BadRequest(
        "Send group (an ID or name), page (a page key or address) or site=1 (the whole website)",
      );
    const rules = await projectPageRules(db, project(p));
    const resolved = resolvePageInput(rules, page);
    if (!resolved.pageKey || !resolved.onSite)
      throw new BadRequest(resolved.reason ?? "That page isn't on this project's site");
    return { page: resolved.pageKey };
  };
  const cardQuery = (p: Record<string, string>, q: URLSearchParams) => ({
    projectId: project(p),
    range: (q.get("range") as Preset | null) ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    // The analytics tool the numbers come from (`connector:ID`, an ID or a name); default the primary.
    source: q.get("source") || undefined,
    ...compareParam(q.get("compare")),
  });
  read("GET", "/api/projects/:project/cards/glance", async ({ params, query }) =>
    glance(stores, { ...cardQuery(params, query), scope: await cardScope(params, query) }),
  );
  read("GET", "/api/projects/:project/cards/links", async ({ params, query }) => {
    const scope = await cardScope(params, query);
    return "group" in scope
      ? groupLinks(db, { projectId: project(params), group: scope.group })
      : "page" in scope
        ? pageLinks(db, { projectId: project(params), page: scope.page })
        : siteLinks(db, { projectId: project(params) });
  });
  read("GET", "/api/projects/:project/cards/backlinks", async ({ params, query }) => {
    const scope = await cardScope(params, query);
    if ("page" in scope)
      throw new BadRequest("A page's backlinks are in the page report (backlinks)");
    return "group" in scope
      ? groupBacklinks(db, { projectId: project(params), group: scope.group })
      : siteBacklinks(db, { projectId: project(params) });
  });
  // The website's Crawling and index page: every sitemap page's index and site check.
  read("GET", "/api/projects/:project/cards/indexing", async ({ params, query }) => {
    if (!("site" in (await cardScope(params, query))))
      throw new BadRequest("Crawling and index is for the whole website: send site=1");
    const part = query.get("part");
    if (part !== null && !(SITE_HEALTH_PARTS as readonly string[]).includes(part))
      throw new BadRequest(`Unknown part "${part}": use one of ${SITE_HEALTH_PARTS.join(", ")}`);
    const from = query.get("from");
    return siteHealth(stores, project(params), {
      ...(part ? { part: part as SiteHealthPart } : {}),
      range: from
        ? { from, to: query.get("to") ?? from }
        : ((query.get("range") as Preset | null) ?? undefined),
      limit: num(query, "limit"),
      offset: num(query, "offset"),
    });
  });
  read("GET", "/api/projects/:project/cards/groups", async ({ params, query }) => {
    // Page counts as the groups list counts them, from the same Source as the
    // cards' visitors; run in parallel with groupCards and skip unused 30d pageviews.
    const projectId = project(params);
    const source =
      query
        .get("source")
        ?.trim()
        .replace(/^connector:/, "") || undefined;
    const [counted, cards] = await Promise.all([
      groupNumbers(stores, projectId, source, undefined, { skipPageviews: true }).catch(() => null),
      groupCards(stores, {
        ...cardQuery(params, query),
        limit: num(query, "limit"),
        offset: num(query, "offset"),
      }),
    ]);
    if (counted?.numbers) {
      for (const g of cards.groups) {
        const n = counted.numbers.get(g.id);
        if (n !== undefined) g.pages = n.pages;
      }
    }
    return cards;
  });

  // Sitemaps of the project's Bing and Search Console connectors side by side.
  read("GET", "/api/projects/:project/sitemaps", async ({ params, query }) =>
    projectSitemaps(db, {
      projectId: project(params),
      connector: query.get("connector") ?? undefined,
    }),
  );

  // GitHub, from Pragnatics' own copy. Per repo and project total.
  const githubQuery = (p: Record<string, string>, q: URLSearchParams): GithubQuery => ({
    projectId: project(p),
    repo: q.get("repo") ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    limit: num(q, "limit"),
    offset: num(q, "offset"),
  });
  const github = "/api/projects/:project/github";
  const githubRoutes = {
    repos: githubRepos,
    numbers: githubNumbers,
    stars: githubStars,
    forks: githubForks,
    releases: githubReleases,
    traffic: githubTraffic,
    referrers: githubPopular,
    commits: githubCommits,
    "code-frequency": githubCodeFrequency,
    contributors: githubContributors,
    runs: githubRuns,
    discussions: githubDiscussions,
  } as const;
  for (const [path, answer] of Object.entries(githubRoutes))
    read("GET", `${github}/${path}`, async ({ params, query }) =>
      answer(db, githubQuery(params, query)),
    );
  read("GET", `${github}/issues`, async ({ params, query }) => {
    const state = query.get("state") ?? undefined;
    if (state !== undefined && state !== "open" && state !== "closed")
      throw new BadRequest("Send state as open or closed");
    const kind = query.get("kind") ?? undefined;
    if (kind !== undefined && kind !== "issue" && kind !== "pr")
      throw new BadRequest("Send kind as issue or pr");
    return githubIssues(db, { ...githubQuery(params, query), state, kind });
  });

  // Page groups. :group is a group's ID or exact name.
  read("GET", "/api/projects/:project/groups", async ({ params, query }) => {
    const projectId = project(params);
    if (query.get("numbers") === "false") return { groups: await listGroups(db, projectId) };
    // Each group's pages and pageviews in the last 30 days, counted for all
    // groups at once in parallel with the group list.
    const [groups, counted] = await Promise.all([
      listGroups(db, projectId),
      groupNumbers(stores, projectId, query.get("connector") ?? undefined).catch(
        (error: Error) => ({
          numbers: null,
          meta: { connector: null, range: null, copy: null, notes: [error.message] },
        }),
      ),
    ]);
    return {
      groups: groups.map((g) => ({ ...g, numbers: counted.numbers?.get(g.id) ?? null })),
      meta: counted.meta,
    };
  });
  // Which pages a group would take, before saving it. Read only.
  read("POST", "/api/projects/:project/groups/preview", async ({ params, body }) => {
    const b = await body();
    if (!Array.isArray(b.rules)) throw new BadRequest('Send "rules" as a list of {kind, value}');
    if (b.connector !== undefined && typeof b.connector !== "string")
      throw new BadRequest('Send "connector" as text');
    if (b.group !== undefined && typeof b.group !== "string")
      throw new BadRequest('Send "group" as a group\'s ID or name');
    if (b.unlist !== undefined && !Array.isArray(b.unlist))
      throw new BadRequest('Send "unlist" as a list of {"source", "pages"}');
    return previewGroup(stores, project(params), {
      rules: b.rules as { kind: string; value: string }[],
      pages: b.pages === undefined ? undefined : list(b, "pages"),
      group: b.group as string | undefined,
      unlist: b.unlist as { source: string; pages?: string[] }[] | undefined,
      connector: b.connector as string | undefined,
      // A sitemap file not read lately is read now (waiting up to 15 seconds).
      readSitemaps: (files) => sitemapReads.files(project(params), files, { wait: true }),
    });
  });
  write("POST", "/api/projects/:project/groups/sitemaps/reload", async ({ params, body }) => {
    const b = await body();
    const clean = await validateSitemapRule(db, project(params), text(b, "file"));
    const files = await sitemapReads.files(project(params), [clean], { wait: true, force: true });
    return { sitemaps: files };
  });
  write("POST", "/api/projects/:project/groups", async ({ params, body }) =>
    createGroup(db, project(params), text(await body(), "name")),
  );
  write("PATCH", "/api/projects/:project/groups/:group", async ({ params, body }) => {
    await renameGroup(db, project(params), name(params), text(await body(), "name"));
    return { ok: true };
  });
  write("DELETE", "/api/projects/:project/groups/:group", async ({ params }) => {
    await deleteGroup(db, project(params), name(params));
    return { ok: true };
  });
  write("POST", "/api/projects/:project/groups/:group/rules", async ({ params, body }) => {
    const b = await body();
    if (
      b.refreshHours !== undefined &&
      b.refreshHours !== null &&
      typeof b.refreshHours !== "number"
    )
      throw new BadRequest('Send "refreshHours" as a whole number of hours (1 to 720)');
    const rule = await addRule(
      db,
      project(params),
      name(params),
      text(b, "kind") as RuleKind,
      text(b, "value"),
      b.refreshHours as number | null | undefined,
    );
    // A new sitemap rule: the group takes the pages already known from its
    // file at once, and the file is read now (in the background) unless it
    // was read lately, so the group doesn't wait for the daily read.
    if (rule.kind === "sitemap")
      await sitemapReads
        .ruleSaved(project(params), rule.value, await groupIdOf(db, project(params), name(params)))
        .catch((error) => {
          log(`Sitemap pages for a new rule: ${(error as Error).message}`);
        });
    return rule;
  });
  write("DELETE", "/api/projects/:project/groups/:group/rules", async ({ params, query }) => {
    const kind = query.get("kind");
    const value = query.get("value");
    if (!kind || !value) throw new BadRequest("Send kind and value");
    await removeRule(db, project(params), name(params), kind, value);
    return { ok: true };
  });
  /** A group question's days: `from` and `to` (the project's days), else `range`. */
  const groupRange = (q: URLSearchParams): GroupRange | undefined => {
    const from = q.get("from");
    return from
      ? { from, to: q.get("to") ?? from }
      : ((q.get("range") as Preset | null) ?? undefined);
  };
  const flag = (q: URLSearchParams, name: string) => {
    const v = q.get(name);
    if (v === null || v === "0" || v === "false") return false;
    if (v === "" || v === "1" || v === "true") return true;
    throw new BadRequest(`${name} must be 1 or 0`);
  };
  read("GET", "/api/projects/:project/groups/:group/pages", async ({ params, query }) =>
    groupPages(stores, project(params), name(params), {
      limit: num(query, "limit"),
      offset: num(query, "offset"),
      connector: query.get("connector") ?? undefined,
      source: query.get("source") ?? undefined,
      search: query.get("search") ?? undefined,
      noViews: flag(query, "noViews"),
      range: groupRange(query),
    }),
  );
  // The group dashboard: its pages' health, and how visits reach it.
  read("GET", "/api/projects/:project/groups/:group/health", async ({ params, query }) =>
    groupHealth(stores, project(params), name(params), {
      range: groupRange(query),
      connector: query.get("connector") ?? undefined,
    }),
  );
  read("GET", "/api/projects/:project/groups/:group/reach", async ({ params, query }) =>
    groupReach(stores, project(params), name(params), {
      range: groupRange(query),
      connector: query.get("connector") ?? undefined,
    }),
  );
  // Pages sent through the API count as sent by the site's own scripts
  // (import), unless sent as added by hand (source: "manual").
  write("POST", "/api/projects/:project/groups/:group/pages", async ({ params, body }) => {
    const b = await body();
    const source = b.source ?? "import";
    if (source !== "manual" && source !== "import")
      throw new BadRequest('Send "source" as "manual" or "import"');
    return addPages(db, project(params), name(params), list(b, "pages"), source);
  });
  // Pages, however they got in; with "source" only that way; "source" alone:
  // every page listed that way.
  write("DELETE", "/api/projects/:project/groups/:group/pages", async ({ params, body }) => {
    const b = await body();
    if (b.source !== undefined && typeof b.source !== "string")
      throw new BadRequest('Send "source" as text, like "manual"');
    const source = b.source as string | undefined;
    if (b.pages === undefined && source !== undefined)
      return removeListed(db, project(params), name(params), source);
    return removePages(db, project(params), name(params), list(b, "pages"), source);
  });
  write("PUT", "/api/projects/:project/breadcrumb-levels", async ({ params, body }) => {
    const levels = (await body()).levels;
    if (!Array.isArray(levels) || levels.some((l) => typeof l !== "number"))
      throw new BadRequest('Send "levels" as a list of numbers, for example [2, 3]');
    return { levels: await setBreadcrumbLevels(db, project(params), levels as number[]) };
  });
  read("GET", "/api/projects/:project/site", async ({ params }) => siteStatus(db, project(params)));

  // People in a project (managers and admins, signed in), and Pragnatics' admins,
  // who see every project without being members.
  route("GET", "/api/projects/:project/members", async ({ caller, params }) => {
    const projectId = project(params);
    const [members, admins] = await Promise.all([
      listMembers(db, caller, projectId),
      listAdmins(db, caller, projectId),
    ]);
    return { members, admins };
  });
  route("POST", "/api/projects/:project/members", async ({ caller, params, body }) => {
    const b = await body();
    const optional = (name: string) => {
      const v = b[name];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== "string") throw new BadRequest(`Send "${name}" as text`);
      return v;
    };
    return addMember(db, auth, caller, project(params), {
      email: text(b, "email"),
      role: text(b, "role"),
      name: optional("name"),
      password: optional("password"),
    });
  });
  route("PATCH", "/api/projects/:project/members/:user", async ({ caller, params, body }) => {
    await setMemberRole(db, caller, project(params), params.user ?? "", text(await body(), "role"));
    return { ok: true };
  });
  route("DELETE", "/api/projects/:project/members/:user", async ({ caller, params }) => {
    await removeMember(db, caller, project(params), params.user ?? "");
    return { ok: true };
  });

  // The signed-in person's own keys and app approvals.
  route("GET", "/api/keys", async ({ caller }) => ({ keys: await listKeys(db, caller) }));
  route("POST", "/api/keys", async ({ caller, body }) => {
    const b = await body();
    const projects = b.projects === "all" ? "all" : list(b, "projects");
    const days = b.expiresInDays;
    if (days !== undefined && typeof days !== "number")
      throw new BadRequest('Send "expiresInDays" as a number');
    return createKey(db, auth, caller, {
      name: text(b, "name"),
      projects,
      access: (b.access ?? "read") as "read" | "write",
      purpose: (b.purpose ?? "api") as "api" | "mcp",
      expiresInDays: days as number | undefined,
    });
  });
  /** `"projects": "all" | [ids]` from a body, or undefined when it isn't sent. */
  const projectsOf = (b: Record<string, unknown>) =>
    b.projects === undefined ? undefined : b.projects === "all" ? "all" : list(b, "projects");
  route("PATCH", "/api/keys/:key", async ({ caller, params, body }) => {
    const b = await body();
    onlyFields(b, ["projects", "name"]);
    if (b.name !== undefined && typeof b.name !== "string")
      throw new BadRequest('Send "name" as text');
    return updateKey(db, auth, caller, params.key ?? "", {
      projects: projectsOf(b),
      name: b.name as string | undefined,
    });
  });
  route("DELETE", "/api/keys/:key", async ({ caller, params }) => {
    await deleteKey(db, caller, params.key ?? "");
    return { ok: true };
  });
  route("GET", "/api/approvals", async ({ caller }) => ({
    approvals: await listApprovals(db, caller),
    // false: AI apps can't sign in at this address (it isn't HTTPS); the app says why.
    aiSignIn,
    ...(aiSignIn ? {} : { aiSignInNote: AI_SIGN_IN_NEEDS_HTTPS }),
    // The MCP address apps use: the server's public one, not the browser's (a
    // dashboard opened at localhost or a LAN name is not where apps reach it).
    mcpUrl: `${publicUrl}/mcp`,
  }));
  route("PATCH", "/api/approvals/:client", async ({ caller, params, body }) => {
    const b = await body();
    onlyFields(b, ["projects"]);
    const projects = projectsOf(b);
    if (projects === undefined) throw new BadRequest('Send "projects": "all" or a list of IDs');
    return updateApproval(db, caller, decodeURIComponent(params.client ?? ""), projects);
  });
  route("DELETE", "/api/approvals/:client", async ({ caller, params }) => {
    await removeApproval(db, caller, decodeURIComponent(params.client ?? ""));
    return { ok: true };
  });

  // Approving an AI app, for the app's approve screen (approve.ts; the server
  // page /approve does the same). Only a signed-in person, never a key.
  const expired = () => new Answer(400, { error: APPROVAL_EXPIRED, code: "approval_expired" });
  route("GET", "/api/approve", async ({ caller, query }) => {
    requireSession(caller);
    const oauthQuery = signedOAuthQuery(query);
    if (!(await approval.valid(oauthQuery)) || !oauthQuery) return expired();
    if (caller.mustChangePassword) {
      const back = (await oauthContinuation(auth, oauthQuery)) ?? SCREENS.home;
      const refused = new PasswordChangeRequired();
      return new Answer(403, {
        error: refused.message,
        code: refused.code,
        redirect: `${SCREENS.changePassword}?next=${encodeURIComponent(back)}`,
      });
    }
    return { ...(await approval.info(caller, oauthQuery)), email: caller.email, oauthQuery };
  });
  route("POST", "/api/approve", async ({ caller, body, req }) => {
    requireSession(caller);
    const b = await body();
    const oauthQuery = typeof b.oauthQuery === "string" ? b.oauthQuery : "";
    if (!(await approval.valid(oauthQuery))) return expired();
    if (b.decision !== "approve" && b.decision !== "deny")
      throw new BadRequest('Send "decision": "approve" or "deny"');
    const accept = b.decision === "approve";
    const projects = accept ? (projectsOf(b) ?? []) : [];
    try {
      return { redirect: await approval.decide(req, caller, oauthQuery, { accept, projects }) };
    } catch (error) {
      if (error instanceof ApprovalProblem) throw new BadRequest(error.message);
      throw error;
    }
  });

  // Accounts and admins.
  route("GET", "/api/users", async ({ caller }) => {
    requireSession(caller);
    requireAdmin(caller);
    return { users: await listUsers(db) };
  });
  route("PUT", "/api/users/:user/admin", async ({ caller, params, body }) => {
    const admin = (await body()).admin;
    if (typeof admin !== "boolean") throw new BadRequest('Send "admin": true or false');
    await setAdmin(db, caller, params.user ?? "", admin);
    return { ok: true };
  });
  route("POST", "/api/users/:user/password", async ({ caller, params, body }) => {
    await setStartingPassword(db, auth, caller, params.user ?? "", text(await body(), "password"));
    return { ok: true };
  });
  route("DELETE", "/api/users/:user", async ({ caller, params }) => {
    await deleteUser(db, caller, params.user ?? "");
    return { ok: true };
  });
  route("GET", "/api/audit", async ({ caller, query }) => {
    requireSession(caller);
    requireAdmin(caller);
    return { entries: await auditLog(db, { limit: num(query, "limit") }) };
  });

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
