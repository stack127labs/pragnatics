// What every API route shares: the stores and options, sign-in and tag handlers, rate limits, the route table with its read and write guards, and the readers of query and body values.

import type { AnalyticsEngine } from "@pragnatics/analytics";
import { aiSignInAllowed, requireRead, requireWrite } from "@pragnatics/auth";
import { buildVersion, type GeoStatus, limitedLog, TagCollector } from "@pragnatics/core";
import type { Database } from "@pragnatics/db";
import { SitemapReads } from "@pragnatics/site-reader";
import {
  checkMetricFilters,
  compareParam,
  type Filter,
  type MetricFilter,
  type Preset,
  parseFilter,
  parseMetricFilter,
  type RangeVisitors,
  type StatsQuery,
} from "@pragnatics/stats";
import { describeError } from "@pragnatics/sync";
import { createAppHandler } from "../app.ts";
import { createApproval } from "../approve.ts";
import type { TrustProxy } from "../client-ip.ts";
import { createMcp } from "../mcp.ts";
import { createPageChecker } from "../page-check.ts";
import { createPages, securityHeaders } from "../pages.ts";
import { RateLimiter } from "../rate-limit.ts";
import { ApiResponseCache } from "../response-cache.ts";
import { DEFAULT_COLLECT_PATH, DEFAULT_SCRIPT_PATH } from "../settings.ts";
import { createSignInApi, passwordChanger } from "../sign-in.ts";
import { createTagHandler } from "../tag.ts";
import { createTagChecker } from "../tag-check.ts";
import { loadTagScript } from "../tag-script.ts";
import type { ApiOptions } from "./options.ts";
import { BadRequest, type Handler } from "./routes.ts";

export function apiContext(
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
  const required = (q: URLSearchParams, name: string, example: string) => {
    const v = q.get(name);
    if (!v) throw new BadRequest(`Send ${name}, for example ${name}=${example}`);
    return v;
  };

  return {
    stores,
    options,
    db,
    auth,
    publicUrl,
    origin,
    log,
    version,
    changePassword,
    pages,
    signInApi,
    approval,
    app,
    mcp,
    aiSignIn,
    sitemapReads,
    perIp,
    perCaller,
    responseCache,
    inflightUpdates,
    baseSecurityHeaders,
    trustProxy,
    tagOptions,
    tagAddresses,
    tagCollector,
    tagGeo,
    tag,
    tagCheck,
    pageCheck,
    tagProblem,
    routes,
    route,
    filtersOf,
    metricFiltersOf,
    statsQuery,
    num,
    text,
    list,
    onlyFields,
    name,
    project,
    read,
    write,
    required,
  };
}

export type ApiContext = ReturnType<typeof apiContext>;
