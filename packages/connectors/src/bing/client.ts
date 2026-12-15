// Thin client for the Bing Webmaster API (JSON). Read-only.
//
// Calls are `GET https://ssl.bing.com/webmaster/api.svc/json/<Method>?apikey=…`.
// The API key travels in the query string, so it must never reach a log or an
// error message: errors name the method only, never the URL.

import { setTimeout as sleep } from "node:timers/promises";
import { PragnaticsError } from "@pragnatics/core";
import { HttpError, RequestCooldown, requestJson } from "../http.ts";
import {
  BING_ISSUE_METHODS,
  type BingIssueListKind,
  translateCrawl,
  translateCrawlSettings,
  translateDays,
  translateIssues,
  translateLinkCounts,
  translatePositions,
  translateSitemaps,
  translateSites,
  translateUrlInfo,
  translateUrlLinks,
  translateWeeks,
} from "./translate.ts";

export const BING_API = "https://ssl.bing.com/webmaster/api.svc/json";

/** Settings of a Bing connector (`connectors.config`). The API key is the secret. */
export interface BingConfig {
  /** The site as Bing lists it, for example https://example.com/ */
  siteUrl: string;
  /** Pages the weekly job reads search terms, page info and backlinks for. 0 turns it off. */
  pageLimit: number;
  /** Term and page pairs the weekly job reads position details for. 0 turns it off. */
  pairLimit: number;
}

export const BING_LIMITS = {
  pageLimit: { default: 1000, max: 10_000 },
  pairLimit: { default: 2000, max: 20_000 },
} as const;

/** Checks stored or typed settings, filling defaults. Throws a clear error. */
export function bingConfig(config: Record<string, unknown>): BingConfig {
  const siteUrl = config.siteUrl;
  if (typeof siteUrl !== "string" || !/^https?:\/\//.test(siteUrl))
    throw new PragnaticsError(
      "Bing connector needs siteUrl, the site as Bing lists it (https://…)",
    );
  const limit = (name: keyof typeof BING_LIMITS) => {
    const value = config[name] ?? BING_LIMITS[name].default;
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > BING_LIMITS[name].max
    )
      throw new PragnaticsError(
        `Bing connector ${name} must be a whole number from 0 to ${BING_LIMITS[name].max}`,
      );
    return value;
  };
  return { siteUrl, pageLimit: limit("pageLimit"), pairLimit: limit("pairLimit") };
}

/** The stored secret: `{"apiKey": "…"}`. */
export function bingApiKey(secret: string | null): string {
  if (!secret) throw new PragnaticsError("Bing connector has no saved credentials");
  const parsed = JSON.parse(secret) as { apiKey?: unknown };
  if (typeof parsed.apiKey !== "string" || !parsed.apiKey)
    throw new PragnaticsError("Bing connector credentials have no API key");
  return parsed.apiKey;
}

const MAX_SPACING_MS = 60_000;

/**
 * About one call a second. After a failed or slow call the gap doubles (up to
 * a minute); each healthy call halves it again, back to the base gap.
 */
export class PacedGate extends RequestCooldown {
  private next = 0;
  spacing: number;

  constructor(readonly baseMs = 1000) {
    super();
    this.spacing = baseMs;
  }

  override async acquire(signal?: AbortSignal) {
    for (;;) {
      while (this.blocked) await this.wait(signal);
      signal?.throwIfAborted();
      const wait = this.next - performance.now();
      if (wait <= 0) break;
      await sleep(Math.ceil(wait), undefined, { signal });
    }
    this.next = performance.now() + this.spacing;
    return (failed?: boolean) => {
      if (failed) this.spacing = Math.min(MAX_SPACING_MS, this.spacing * 2);
      else if (failed === false) this.spacing = Math.max(this.baseMs, this.spacing / 2);
      this.next = Math.max(this.next, performance.now() + this.spacing);
    };
  }
}

/** Bing's error codes for "slow down" (ApiErrorCode ThrottleUser and ThrottleHost). */
const THROTTLE_CODES = new Set([4, 5]);

export interface BingClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Gap between calls. Default one second. */
  spacingMs?: number;
  timeoutMs?: number;
}

export class BingClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  readonly gate: PacedGate;
  requests = 0;
  onRetry?: (retryAfter: number | null) => void;

  constructor(options: BingClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? BING_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.gate = new PacedGate(options.spacingMs ?? 1000);
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  /** One call. Returns the whole answer. Errors carry Bing's own message, never the key. */
  async call(
    method: string,
    params: Record<string, string | number>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const query = new URLSearchParams({ apikey: this.apiKey });
    for (const [k, v] of Object.entries(params)) query.set(k, String(v));
    try {
      return await requestJson<unknown>(`${this.baseUrl}/${method}?${query}`, {
        cooldown: this.gate,
        timeoutMs: this.timeoutMs,
        onRequest: () => this.requests++,
        onRetry: this.onRetry,
        signal,
      });
    } catch (error) {
      throw redact(bingError(method, redact(error, this.apiKey)), this.apiKey);
    }
  }

  async userSites(signal?: AbortSignal) {
    return translateSites(await this.call("GetUserSites", {}, signal));
  }

  /** Site clicks and impressions per day, all history. */
  async siteDays(siteUrl: string, signal?: AbortSignal) {
    const method = "GetRankAndTrafficStats";
    return translateDays(method, await this.call(method, { siteUrl }, signal));
  }

  /** Top 100 search terms per week, all history. */
  async terms(siteUrl: string, signal?: AbortSignal) {
    const method = "GetQueryStats";
    return translateWeeks(method, await this.call(method, { siteUrl }, signal));
  }

  /** Top 100 pages per week, all history. The page URL is in `key`. */
  async pages(siteUrl: string, signal?: AbortSignal) {
    const method = "GetPageStats";
    return translateWeeks(method, await this.call(method, { siteUrl }, signal));
  }

  /** Daily numbers for one search term; days without data are left out. */
  async termDays(siteUrl: string, query: string, signal?: AbortSignal) {
    const method = "GetQueryTrafficStats";
    return translateDays(method, await this.call(method, { siteUrl, query }, signal));
  }

  /** Search terms of one page, per week. */
  async pageTerms(siteUrl: string, page: string, signal?: AbortSignal) {
    const method = "GetPageQueryStats";
    return translateWeeks(method, await this.call(method, { siteUrl, page }, signal));
  }

  /** Clicks and impressions per result position, for one term on one page. */
  async positions(siteUrl: string, query: string, page: string, signal?: AbortSignal) {
    return translatePositions(
      await this.call("GetQueryPageDetailStats", { siteUrl, query, page }, signal),
    );
  }

  async crawl(siteUrl: string, signal?: AbortSignal) {
    return translateCrawl(await this.call("GetCrawlStats", { siteUrl }, signal));
  }

  async urlInfo(siteUrl: string, url: string, signal?: AbortSignal) {
    return translateUrlInfo(await this.call("GetUrlInfo", { siteUrl, url }, signal), url);
  }

  async sitemaps(siteUrl: string, signal?: AbortSignal) {
    return translateSitemaps(await this.call("GetFeeds", { siteUrl }, signal));
  }

  async issues(kind: BingIssueListKind, siteUrl: string, signal?: AbortSignal) {
    return translateIssues(kind, await this.call(BING_ISSUE_METHODS[kind], { siteUrl }, signal));
  }

  async crawlSettings(siteUrl: string, signal?: AbortSignal) {
    return translateCrawlSettings(await this.call("GetCrawlSettings", { siteUrl }, signal));
  }

  /** Pages with links from other sites. `page` is the result page, from 0. */
  async linkCounts(siteUrl: string, page: number, signal?: AbortSignal) {
    return translateLinkCounts(await this.call("GetLinkCounts", { siteUrl, page }, signal));
  }

  /** The pages linking to `link`. `page` is the result page, from 0. */
  async urlLinks(siteUrl: string, link: string, page: number, signal?: AbortSignal) {
    return translateUrlLinks(await this.call("GetUrlLinks", { siteUrl, link, page }, signal));
  }
}

/** Removes the API key from an error message, in case an answer ever echoes it. */
function redact(error: unknown, apiKey: string): unknown {
  if (!(error instanceof Error) || !apiKey) return error;
  let message = error.message.replaceAll(apiKey, "…");
  // Error bodies are cut at a fixed length, which can cut through the key and
  // leave only its start at the end of the message. Remove that too.
  for (let n = Math.min(apiKey.length - 1, message.length); n >= 3; n--)
    if (message.endsWith(apiKey.slice(0, n))) {
      message = `${message.slice(0, -n)}…`;
      break;
    }
  error.message = message;
  return error;
}

/**
 * Bing's error answer as one clear line, for example
 * `Bing GetQueryStats failed: HTTP 400 InvalidApiKey`. "Slow down" answers
 * become HTTP 429, so the sync waits and tries again later instead of failing
 * for good.
 */
export function bingError(method: string, error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  const body = error.message.replace(/^.*?failed: HTTP \d+ ?/, "");
  let code: number | undefined;
  let message = body;
  try {
    const parsed = JSON.parse(body) as { ErrorCode?: unknown; Message?: unknown };
    if (typeof parsed.ErrorCode === "number") code = parsed.ErrorCode;
    if (typeof parsed.Message === "string") message = parsed.Message;
  } catch {}
  const throttled = (code !== undefined && THROTTLE_CODES.has(code)) || /throttl/i.test(message);
  const status = throttled ? 429 : error.status;
  return new HttpError(
    `Bing ${method} failed: HTTP ${error.status}${message ? ` ${message.trim()}` : ""}`.slice(
      0,
      400,
    ),
    status,
    error.retryAfter,
  );
}
