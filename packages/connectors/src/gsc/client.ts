// Thin client for the Google Search Console API. Read-only.
//
// Signs in with a service account key (../google/auth.ts). The access token
// travels in a header, never in a URL, and never reaches a log or an error.

import { PragnaticsError } from "@pragnatics/core";
import { PacedGate } from "../bing/client.ts";
import { GoogleAuth, parseServiceAccount, type ServiceAccountKey } from "../google/auth.ts";
import { HttpError, requestJson } from "../http.ts";
import {
  type GscAnswer,
  type GscDimension,
  type GscRow,
  type GscSite,
  translateInspection,
  translateQuery,
  translateSitemaps,
  translateSites,
} from "./translate.ts";

export const GSC_API = "https://searchconsole.googleapis.com";
export const GSC_SCOPES = ["https://www.googleapis.com/auth/webmasters.readonly"] as const;

/** Search types Google reports separately (each asked for on its own). */
export const GSC_TYPES = [
  "web",
  "image",
  "video",
  "news",
  "discover",
  "googleNews",
  "webMultimodal",
] as const;
export type GscType = (typeof GSC_TYPES)[number];

/** The breakdowns Pragnatics stores per day, and the Google dimensions of each. */
export const GSC_BREAKDOWNS = {
  query: ["query"],
  page: ["page"],
  query_page: ["query", "page"],
  country: ["country"],
  device: ["device"],
  appearance: ["searchAppearance"],
  branded: ["brandedClassification"],
} as const satisfies Record<string, readonly GscDimension[]>;
export type GscBreakdown = keyof typeof GSC_BREAKDOWNS;

/**
 * Breakdowns Google refuses per search type (checked live 2026-11-24: "Request
 * for DISCOVER cannot be grouped by query"). Discover, Google News and
 * multimodal search have no queries, so no query pages or branded split either;
 * Discover and Google News have no device either.
 */
const NOT_ALLOWED: Partial<Record<GscType, readonly GscBreakdown[]>> = {
  discover: ["query", "query_page", "branded", "device"],
  googleNews: ["query", "query_page", "branded", "device"],
  webMultimodal: ["query", "query_page", "branded"],
};

export const gscAllows = (type: GscType, breakdown: GscBreakdown) =>
  !NOT_ALLOWED[type]?.includes(breakdown);

/** Google gives at most this many rows per call... */
export const GSC_ROWS_PER_CALL = 25_000;
/** ...and at most this many per day and search type, for queries and pages. */
export const GSC_ROWS_PER_DAY = 50_000;

/** Settings of a Search Console connector (`connectors.config`). The service account key is the secret. */
export interface GscConfig {
  /** The property exactly as Google lists it: sc-domain:example.com or https://example.com/ */
  siteUrl: string;
  /** Top pages whose index status is checked each week. 0 turns it off. */
  inspectLimit: number;
  /** Query and page pairs kept per day and search type. 0 turns them off. */
  queryPageLimit: number;
}

export const GSC_LIMITS = {
  inspectLimit: { default: 100, max: 2000 },
  queryPageLimit: { default: GSC_ROWS_PER_DAY, max: GSC_ROWS_PER_DAY },
} as const;

/** The hint every "no access" message carries. */
export const GSC_SITE_HINT =
  "A domain property is written sc-domain:example.com and a URL-prefix property https://example.com/ (with the slash).";

/** Checks stored or typed settings, filling defaults. Throws a clear error. */
export function gscConfig(config: Record<string, unknown>): GscConfig {
  const siteUrl = config.siteUrl;
  if (typeof siteUrl !== "string" || !/^(sc-domain:[^\s/]+|https?:\/\/\S+\/)$/.test(siteUrl))
    throw new PragnaticsError(
      `Search Console connector needs siteUrl, the property. ${GSC_SITE_HINT}`,
    );
  const limit = (name: keyof typeof GSC_LIMITS) => {
    const value = config[name] ?? GSC_LIMITS[name].default;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > GSC_LIMITS[name].max
    )
      throw new PragnaticsError(
        `Search Console connector ${name} must be a whole number from 0 to ${GSC_LIMITS[name].max}`,
      );
    return value;
  };
  return {
    siteUrl,
    inspectLimit: limit("inspectLimit"),
    queryPageLimit: limit("queryPageLimit"),
  };
}

/** The stored secret: the service account key file's JSON. */
export function gscKey(secret: string | null): ServiceAccountKey {
  if (!secret) throw new PragnaticsError("Search Console connector has no saved credentials");
  return parseServiceAccount(secret);
}

/** Google's reasons for "too many calls": a pause, never a refused key. */
const QUOTA_REASONS =
  /quotaExceeded|rateLimitExceeded|userRateLimitExceeded|dailyLimitExceeded|RESOURCE_EXHAUSTED|quota/i;

/**
 * Google's error answer as one clear line, for example
 * `Search Console sites.list failed: HTTP 403 User does not have sufficient permission…`.
 * Quota answers become HTTP 429 (a pause). An inspected URL outside the
 * property becomes HTTP 400 (that page is set aside), not a refused key.
 */
export function gscError(what: string, error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  const body = error.message.replace(/^.*?failed: HTTP \d+ ?/, "");
  let message = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") message = parsed.error.message;
  } catch {
    // Error bodies are cut at 200 characters, which usually leaves the message whole.
    const match = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(body);
    if (match?.[1]) message = match[1];
  }
  let status = error.status;
  if (QUOTA_REASONS.test(body) || QUOTA_REASONS.test(message)) status = 429;
  else if (/not part of this property/i.test(message)) status = 400;
  return new HttpError(
    `Search Console ${what} failed: HTTP ${error.status}${message ? ` ${message.trim()}` : ""}`.slice(
      0,
      400,
    ),
    status,
    error.retryAfter,
  );
}

/** Google refused a breakdown for this search type ("cannot be grouped by …"). */
export function notGroupable(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.status === 400 &&
    /cannot be grouped by/i.test(error.message)
  );
}

export interface GscClientOptions {
  key: ServiceAccountKey;
  /** The Search Console API address. Tests point it at a local server. */
  baseUrl?: string;
  /** Google's token address. Tests point it at a local server. */
  tokenUrl?: string;
  /** Gap between calls. Default 100 ms: at most 600 a minute, half of Google's 1,200. */
  spacingMs?: number;
  timeoutMs?: number;
}

export interface GscDayRows {
  rows: GscRow[];
  rejected: GscAnswer["rejected"];
  /** Google had more rows than Pragnatics reads (the 50,000 per day cap, or the connector's limit). */
  capped: boolean;
}

export class GscClient {
  readonly auth: GoogleAuth;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  requests = 0;
  onRetry?: (retryAfter: number | null) => void;

  constructor(options: GscClientOptions) {
    this.baseUrl = (options.baseUrl ?? GSC_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.gate = new PacedGate(options.spacingMs ?? 100);
    this.auth = new GoogleAuth(options.key, GSC_SCOPES, {
      ...(options.tokenUrl ? { tokenUrl: options.tokenUrl } : {}),
    });
  }

  /** The service account's email: what the owner adds as a user of the property. */
  get email() {
    return this.auth.email;
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private async call(
    what: string,
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.token(signal);
      try {
        return await requestJson<unknown>(`${this.baseUrl}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}` },
          body,
          cooldown: this.gate,
          timeoutMs: this.timeoutMs,
          onRequest: () => this.requests++,
          onRetry: this.onRetry,
          signal,
        });
      } catch (error) {
        // An expired token: sign in again once. A second 401 is a refused key.
        if (error instanceof HttpError && error.status === 401 && attempt === 0) {
          this.auth.reset();
          continue;
        }
        throw gscError(what, error);
      }
    }
  }

  private sitePath = (siteUrl: string) => `/webmasters/v3/sites/${encodeURIComponent(siteUrl)}`;

  /** The properties the key can read. */
  async sites(signal?: AbortSignal): Promise<GscSite[]> {
    return translateSites(await this.call("sites.list", "/webmasters/v3/sites", undefined, signal));
  }

  /** One searchAnalytics.query call. */
  async query(
    siteUrl: string,
    request: {
      type: GscType;
      startDate: string;
      endDate: string;
      dimensions: readonly GscDimension[];
      dataState?: "final" | "all" | "hourly_all";
      rowLimit?: number;
      startRow?: number;
    },
    signal?: AbortSignal,
  ): Promise<GscAnswer> {
    const { dimensions, ...rest } = request;
    const answer = await this.call(
      `searchAnalytics.query (${request.type}${dimensions.length ? `, ${dimensions.join(", ")}` : ""})`,
      `${this.sitePath(siteUrl)}/searchAnalytics/query`,
      { dataState: "all", ...rest, dimensions },
      signal,
    );
    return translateQuery(dimensions, answer);
  }

  /** Site totals per Pacific day (aggregated by property: hidden queries included). */
  async dateTotals(
    siteUrl: string,
    type: GscType,
    startDate: string,
    endDate: string,
    signal?: AbortSignal,
  ) {
    return this.query(
      siteUrl,
      { type, startDate, endDate, dimensions: ["date"], rowLimit: GSC_ROWS_PER_CALL },
      signal,
    );
  }

  /**
   * Totals per hour for one Pacific day. Google gives about 10 days back, and
   * a range of several days returned too few rows (checked 2026-11-24), so
   * this asks for one day at a time.
   */
  async hours(siteUrl: string, type: GscType, date: string, signal?: AbortSignal) {
    return this.query(
      siteUrl,
      {
        type,
        startDate: date,
        endDate: date,
        dimensions: ["hour"],
        dataState: "hourly_all",
        rowLimit: GSC_ROWS_PER_CALL,
      },
      signal,
    );
  }

  /**
   * Every row of one breakdown for one day, 25,000 a call, up to `max` rows
   * (at most 50,000: Google's cap per day and search type).
   */
  async dayRows(
    siteUrl: string,
    type: GscType,
    date: string,
    dimensions: readonly GscDimension[],
    max: number,
    signal?: AbortSignal,
  ): Promise<GscDayRows> {
    const out: GscDayRows = { rows: [], rejected: [], capped: false };
    const limit = Math.min(max, GSC_ROWS_PER_DAY);
    while (out.rows.length + out.rejected.length < limit) {
      const read = out.rows.length + out.rejected.length;
      const rowLimit = Math.min(GSC_ROWS_PER_CALL, limit - read);
      const answer = await this.query(
        siteUrl,
        { type, startDate: date, endDate: date, dimensions, rowLimit, startRow: read },
        signal,
      );
      out.rows.push(...answer.rows);
      out.rejected.push(...answer.rejected);
      if (answer.rows.length + answer.rejected.length < rowLimit) return out;
    }
    out.capped = true;
    return out;
  }

  async sitemaps(siteUrl: string, signal?: AbortSignal) {
    return translateSitemaps(
      await this.call("sitemaps.list", `${this.sitePath(siteUrl)}/sitemaps`, undefined, signal),
    );
  }

  /** Google's index status of one URL (2,000 a day and 600 a minute per property). */
  async inspect(siteUrl: string, url: string, signal?: AbortSignal) {
    return translateInspection(
      await this.call(
        "urlInspection.index.inspect",
        "/v1/urlInspection/index:inspect",
        { inspectionUrl: url, siteUrl },
        signal,
      ),
      url,
    );
  }
}
