// Thin client for the Umami API (tested against Umami 3.x). Read-only.
//
// Self-hosted Umami serves its API under `<address>/api` and takes a bearer
// token (an API key, or a login token). Umami Cloud serves the same routes at
// https://api.umami.is/v1 without the `/api` part and takes its API key in an
// `x-umami-api-key` header. Cloud support follows Umami's documentation and is
// tested against fakes only.

import { createHash } from "node:crypto";
import type { Resolve } from "@pragnatics/core";
import { z as zod } from "zod";
import { AdaptiveRequestGate, checkedFetch, HttpError, requestJson, SharedPace } from "../http.ts";
import { ServiceFormatError } from "../types.ts";
import {
  parseAnswer,
  umamiDateRange,
  umamiMetricValues,
  umamiPage,
  umamiStats,
  umamiWebsite,
} from "./schemas.ts";

export type UmamiAuth = { apiKey: string } | { username: string; password: string };

/** Umami Cloud's API address, as Pragnatics stores it. */
export const UMAMI_CLOUD_API = "https://api.umami.is/v1";
/** Addresses a person may give for Umami Cloud: the app's and the API's. */
const CLOUD_HOSTS = new Set(["api.umami.is", "cloud.umami.is"]);

/** Whether an Umami address is Umami Cloud (its app or its API), not a self-hosted Umami. */
export function isUmamiCloud(address: string): boolean {
  try {
    return CLOUD_HOSTS.has(new URL(address).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Umami Cloud allows 50 API calls every 15 seconds per key (Umami's
 * documentation). One request every 334 ms at most keeps well under it: no
 * 15 seconds can hold more than 45 starts (44 gaps of 334 ms are 14.7 s, 45
 * are 15.03 s), which leaves room for a clock that is a little off.
 */
export const CLOUD_SPACING_MS = 334;
/** And never more than 45 starts in any 15 s, counted from real start times. */
export const CLOUD_WINDOW = { maxPerWindow: 45, windowMs: 15_000 };

/**
 * One pace per Umami Cloud key in this process: the limit is the key's, so
 * every client of the key (a sync and a history copy, or two websites of one
 * account) shares it. Keyed by the key's SHA-256, not the key. Only the pace
 * is shared: a client's backoff and its "server asked to wait too long" stop
 * last one run, not the life of the process.
 */
const cloudPaces = new Map<string, SharedPace>();
const cloudPace = (apiKey: string) => {
  const id = createHash("sha256").update(apiKey).digest("hex");
  let pace = cloudPaces.get(id);
  if (!pace) {
    pace = new SharedPace(CLOUD_SPACING_MS, CLOUD_WINDOW);
    cloudPaces.set(id, pace);
  }
  return pace;
};

export interface UmamiWebsite {
  name: string | null;
  domain: string | null;
}

export type { UmamiEventRow as UmamiEvent, UmamiSessionRow as UmamiSession } from "./schemas.ts";

/** A page of a list answer. Rows are unchecked until the connector reads them. */
export interface UmamiPage<T = unknown> {
  data: T[];
  count: number;
  page?: number;
  pageSize?: number;
  isCapped?: boolean;
}

export interface UmamiClientOptions {
  baseUrl: string;
  auth: UmamiAuth;
  timeoutMs?: number;
  /**
   * Connect only to a public address, checked when each connection is made
   * (checkedFetch): for an address given by someone who isn't an admin.
   */
  publicOnly?: boolean;
  /** The DNS lookup for `publicOnly` (tests: a fake DNS). */
  resolve?: Resolve;
}

/** Event data answer: a list of rows, each checked later. */
const umamiEventDataList = zod.array(zod.unknown());

/** Inclusive Umami range for a half-open window [from, to). */
const range = (from: Date, to: Date, includeEnd = false) =>
  `startAt=${from.getTime()}&endAt=${to.getTime() - (includeEnd ? 0 : 1)}`;

export class UmamiClient {
  readonly baseUrl: string;
  private readonly auth: UmamiAuth;
  private readonly timeoutMs: number;
  private token: string | null = null;
  private login?: Promise<string>;
  /** Umami Cloud: routes without `/api`, the key in `x-umami-api-key`, and a fixed pace. */
  readonly cloud: boolean;
  /**
   * Every HTTP attempt passes this gate. For Umami Cloud it never starts two
   * attempts closer than CLOUD_SPACING_MS, retries and catch-up included,
   * across every client of the same key in this process.
   */
  readonly cooldown: AdaptiveRequestGate;
  requests = 0;
  private readonly onRequest = () => this.requests++;
  /** Set for `publicOnly`: every request goes through it. */
  private readonly send?: typeof fetch;
  onRetry?: (retryAfter: number | null) => void;

  constructor(options: UmamiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.cloud = isUmamiCloud(this.baseUrl);
    this.auth = options.auth;
    this.cooldown = new AdaptiveRequestGate(
      this.cloud
        ? {
            minSpacingMs: CLOUD_SPACING_MS,
            pace: "apiKey" in this.auth ? cloudPace(this.auth.apiKey) : undefined,
          }
        : undefined,
    );
    this.timeoutMs = options.timeoutMs ?? 60_000;
    if (options.publicOnly) this.send = checkedFetch({ resolve: options.resolve });
  }

  private async bearer(
    signal?: AbortSignal,
    onRetry?: (retryAfter: number | null) => void,
  ): Promise<string> {
    if ("apiKey" in this.auth) return this.auth.apiKey;
    if (this.cloud)
      throw new HttpError(
        "Umami Cloud signs in with an API key only (Settings → API keys), not a username and password.",
        401,
      );
    if (this.token) return this.token;
    this.login ??= requestJson<{ token: string }>(`${this.baseUrl}/api/auth/login`, {
      method: "POST",
      body: { username: this.auth.username, password: this.auth.password },
      cooldown: this.cooldown,
      onRequest: this.onRequest,
      timeoutMs: this.timeoutMs,
      followRedirects: false,
      fetch: this.send,
      signal,
      onRetry: onRetry ?? this.onRetry,
    })
      .then(({ token }) => {
        if (typeof token !== "string" || !token)
          throw new ServiceFormatError("Umami's login answer did not contain a token.");
        this.token = token;
        return token;
      })
      .finally(() => {
        this.login = undefined;
      });
    return this.login;
  }

  /** GET an API path and check the answer's shape. */
  async get<T>(
    path: string,
    schema: zod.ZodType<T>,
    signal?: AbortSignal,
    onRetry?: (retryAfter: number | null) => void,
  ): Promise<T> {
    const endpoint = path.split("?")[0]?.replace(/\/websites\/[^/]+/, "/websites/…") ?? path;
    return parseAnswer(schema, await this.getRaw(path, signal, onRetry), endpoint);
  }

  /** The full address of an API path given as self-hosted Umami writes it (`/api/...`). */
  url(path: string): string {
    return `${this.baseUrl}${this.cloud ? path.replace(/^\/api(?=\/)/, "") : path}`;
  }

  /** GET an API path. Logs in again once if a login token has expired. */
  private async getRaw(
    path: string,
    signal?: AbortSignal,
    onRetry?: (retryAfter: number | null) => void,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.bearer(signal, onRetry);
      try {
        return await requestJson<unknown>(this.url(path), {
          headers: this.cloud ? { "x-umami-api-key": token } : { authorization: `Bearer ${token}` },
          cooldown: this.cooldown,
          onRequest: this.onRequest,
          timeoutMs: this.timeoutMs,
          followRedirects: false,
          fetch: this.send,
          signal,
          onRetry: onRetry ?? this.onRetry,
        });
      } catch (error) {
        const expired = error instanceof HttpError && error.status === 401;
        if (expired && !("apiKey" in this.auth) && attempt === 0) {
          if (this.token === token) this.token = null;
          continue;
        }
        // Still an HttpError, so the sync can mark this key and try the next one.
        if (expired)
          throw new HttpError("Umami refused the credentials (HTTP 401). Check the API key.", 401);
        throw error;
      }
    }
  }

  /** Legacy Umami exposed this public settings endpoint even for empty sites. */
  async hasLegacyConfig(signal?: AbortSignal): Promise<boolean> {
    // Umami Cloud always runs the current release.
    if (this.cloud) return false;
    try {
      const config = await requestJson<{ cloudMode?: boolean }>(`${this.baseUrl}/api/config`, {
        cooldown: this.cooldown,
        onRequest: this.onRequest,
        timeoutMs: this.timeoutMs,
        followRedirects: false,
        fetch: this.send,
        signal,
        onRetry: this.onRetry,
      });
      return typeof config.cloudMode === "boolean";
    } catch (error) {
      if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return false;
      throw error;
    }
  }

  dateRange(websiteId: string, signal?: AbortSignal) {
    return this.get(`/api/websites/${websiteId}/daterange`, umamiDateRange, signal);
  }

  events(
    websiteId: string,
    from: Date,
    to: Date,
    opts: { page?: number; pageSize: number; filters?: Record<string, string> },
    signal?: AbortSignal,
  ) {
    const filters = new URLSearchParams(opts.filters ?? {}).toString();
    return this.get<UmamiPage>(
      `/api/websites/${websiteId}/events?${range(from, to, true)}&page=${opts.page ?? 1}&pageSize=${opts.pageSize}${filters ? `&${filters}` : ""}`,
      umamiPage,
      signal,
    );
  }

  sessions(
    websiteId: string,
    from: Date,
    to: Date,
    opts: { page?: number; pageSize: number },
    signal?: AbortSignal,
  ) {
    return this.get<UmamiPage>(
      `/api/websites/${websiteId}/sessions?${range(from, to, true)}&page=${opts.page ?? 1}&pageSize=${opts.pageSize}`,
      umamiPage,
      signal,
    );
  }

  eventData(
    websiteId: string,
    eventId: string,
    signal?: AbortSignal,
    onRetry?: (retryAfter: number | null) => void,
  ) {
    // Rows are checked one by one by the connector, so one bad property is set aside alone.
    return this.get(
      `/api/websites/${websiteId}/event-data/${eventId}`,
      umamiEventDataList,
      signal,
      onRetry,
    );
  }

  /** One bounded page of breakdown values. */
  metricValues(
    websiteId: string,
    type: string,
    from: Date,
    to: Date,
    signal?: AbortSignal,
    filters?: Record<string, string>,
    includeEnd = false,
    limit = 1000,
    offset = 0,
  ) {
    const filterQuery = new URLSearchParams(filters ?? {}).toString();
    return this.get(
      `/api/websites/${websiteId}/metrics?${range(from, to, includeEnd)}&type=${type}&limit=${limit}&offset=${offset}${filterQuery ? `&${filterQuery}` : ""}`,
      umamiMetricValues,
      signal,
    );
  }

  /** The website's name and domain, for setup. */
  async website(websiteId: string, signal?: AbortSignal): Promise<UmamiWebsite> {
    const site = await this.get(`/api/websites/${websiteId}`, umamiWebsite, signal);
    return { name: site.name ?? null, domain: site.domain ?? null };
  }

  stats(websiteId: string, from: Date, to: Date, signal?: AbortSignal) {
    return this.get(`/api/websites/${websiteId}/stats?${range(from, to)}`, umamiStats, signal);
  }
}
