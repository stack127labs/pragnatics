// Thin client for the Google Analytics Data API (v1beta) and, when it is
// turned on, the Admin API (v1beta). Read-only.
//
// Signs in with the same service account key as Search Console
// (../google/auth.ts). The access token travels in a header, never in a URL,
// and never reaches a log or an error.
//
// GA4 limits work by tokens per property (checked 2026-11-24: 200,000 a day,
// 40,000 an hour, 14,000 an hour per Google project; Analytics 360 ten times
// more) and server errors (10 an hour, then Google blocks the project for the
// property). So the client sends one request at a time, reads what is left
// after every answer (returnPropertyQuota), refuses further calls once 10% or
// less is left until the budget resets, and stops after 3 server errors with
// an hour's pause.

import { setTimeout as sleep } from "node:timers/promises";
import { keptParamNames, PragnaticsError } from "@pragnatics/core";
import { PacedGate } from "../bing/client.ts";
import { GoogleAuth, parseServiceAccount, type ServiceAccountKey } from "../google/auth.ts";
import { HttpError, requestJson } from "../http.ts";
import { ServiceFormatError } from "../types.ts";
import {
  type Ga4Property,
  type Ga4PropertySummary,
  type Ga4Quota,
  type Ga4Report,
  THRESHOLDING_NOTE,
  translateAccountSummaries,
  translateMetadata,
  translateProperty,
  translateReport,
} from "./translate.ts";

export const GA4_DATA_API = "https://analyticsdata.googleapis.com";
export const GA4_ADMIN_API = "https://analyticsadmin.googleapis.com";
export const GA4_SCOPES = ["https://www.googleapis.com/auth/analytics.readonly"] as const;

/** GA4 gives at most this many rows per call; more are read with `offset`. */
export const GA4_ROWS_PER_CALL = 250_000;
/** GA4's earliest possible day for a report. */
export const GA4_EARLIEST_DAY = "2015-08-14";

/**
 * The reports Pragnatics copies, as GA4 names their dimensions and metrics. GA4
 * takes at most 10 metrics per request (checked live), so the day totals are
 * two reports. Rows are ordered by every dimension, so paging with `offset`
 * is stable; the page split is ordered by page views within each day, so a
 * day's row limit keeps its most viewed rows.
 */
export const GA4_REPORTS = {
  daily: {
    dimensions: ["date"],
    metrics: [
      "activeUsers",
      "newUsers",
      "totalUsers",
      "sessions",
      "engagedSessions",
      "screenPageViews",
      "eventCount",
      "userEngagementDuration",
      "keyEvents",
      "totalRevenue",
    ],
  },
  dailyRates: { dimensions: ["date"], metrics: ["averageSessionDuration", "bounceRate"] },
  pages: {
    dimensions: ["date", "pagePath"],
    metrics: ["screenPageViews", "activeUsers", "sessions", "userEngagementDuration", "keyEvents"],
  },
  titles: { dimensions: ["date", "pagePath", "pageTitle"], metrics: ["screenPageViews"] },
  landing: {
    dimensions: ["date", "landingPage"],
    metrics: ["sessions", "engagedSessions", "activeUsers", "keyEvents"],
  },
  sources: {
    dimensions: [
      "date",
      "sessionSource",
      "sessionMedium",
      "sessionCampaignName",
      "sessionDefaultChannelGroup",
    ],
    metrics: [
      "sessions",
      "engagedSessions",
      "activeUsers",
      "newUsers",
      "keyEvents",
      "totalRevenue",
    ],
  },
  geo: {
    dimensions: ["date", "countryId", "region", "city"],
    metrics: ["sessions", "activeUsers", "screenPageViews"],
  },
  tech: {
    dimensions: ["date", "deviceCategory", "browser", "operatingSystem"],
    metrics: ["sessions", "activeUsers", "screenPageViews"],
  },
  events: { dimensions: ["date", "eventName"], metrics: ["eventCount", "totalUsers", "keyEvents"] },
  split: {
    dimensions: ["date", "pagePath", "sessionDefaultChannelGroup", "countryId", "deviceCategory"],
    metrics: ["screenPageViews", "sessions", "eventCount"],
    byMetric: "screenPageViews",
  },
  /**
   * The page split's rows whose query string holds a kept parameter, asked
   * with the query string (the sync asks the split itself without it, so
   * campaign tags and click IDs don't multiply its rows): ga4SplitQueryFilter.
   */
  splitQuery: {
    dimensions: ["date", "pagePath", "sessionDefaultChannelGroup", "countryId", "deviceCategory"],
    metrics: ["screenPageViews", "sessions", "eventCount"],
    byMetric: "screenPageViews",
  },
  // Hours of totals days: only numbers that
  // add up over hours (no users), the property's wall-clock hour first.
  hourSite: {
    dimensions: ["dateHour"],
    metrics: [
      "sessions",
      "engagedSessions",
      "screenPageViews",
      "userEngagementDuration",
      "keyEvents",
      "totalRevenue",
      "newUsers",
      "averageSessionDuration",
    ],
  },
  hourPages: {
    dimensions: ["dateHour", "pagePath"],
    metrics: ["screenPageViews", "sessions", "userEngagementDuration", "keyEvents"],
  },
  hourLanding: {
    dimensions: ["dateHour", "landingPage"],
    metrics: ["sessions", "engagedSessions", "keyEvents"],
  },
  hourSources: {
    dimensions: [
      "dateHour",
      "sessionSource",
      "sessionMedium",
      "sessionCampaignName",
      "sessionDefaultChannelGroup",
    ],
    metrics: ["sessions", "engagedSessions", "newUsers", "keyEvents", "totalRevenue"],
  },
  hourGeo: {
    dimensions: ["dateHour", "countryId", "region", "city"],
    metrics: ["sessions", "screenPageViews"],
  },
  hourTech: {
    dimensions: ["dateHour", "deviceCategory", "browser", "operatingSystem"],
    metrics: ["sessions", "screenPageViews"],
  },
  hourEvents: { dimensions: ["dateHour", "eventName"], metrics: ["eventCount", "keyEvents"] },
  usersWeek: { dimensions: ["isoYearIsoWeek"], metrics: ["activeUsers", "totalUsers"] },
  usersMonth: { dimensions: ["yearMonth"], metrics: ["activeUsers", "totalUsers"] },
} as const satisfies Record<
  string,
  { dimensions: readonly string[]; metrics: readonly string[]; byMetric?: string }
>;
export type Ga4ReportName = keyof typeof GA4_REPORTS;

/**
 * GA4's own users per ISO week and calendar month for each value of a
 * breakdown (ga4_period_users): the breakdown's dimensions after
 * isoYearIsoWeek or yearMonth. Users are activeUsers, as in the daily
 * breakdowns, and totalUsers for events, as in the daily events report.
 */
export const GA4_PERIOD_REPORTS = {
  page: ["pagePath"],
  landing: ["landingPage"],
  channel: ["sessionDefaultChannelGroup"],
  source: ["sessionSource"],
  medium: ["sessionMedium"],
  campaign: ["sessionCampaignName"],
  source_medium: ["sessionSource", "sessionMedium"],
  country: ["countryId"],
  region: ["region"],
  city: ["city"],
  device: ["deviceCategory"],
  browser: ["browser"],
  os: ["operatingSystem"],
  event: ["eventName"],
} as const satisfies Record<string, readonly string[]>;
export type Ga4PeriodKind = keyof typeof GA4_PERIOD_REPORTS;
export type Ga4Period = "week" | "month";

/**
 * The pieces each hour is read in, as minutes [from, to): cut at each minute
 * a linked project's midnight falls on in the property's hour.
 * No cut minute: the whole hour.
 */
export function ga4HourPieces(cuts: readonly number[]): [number, number][] {
  const at = [...new Set(cuts.filter((m) => Number.isInteger(m) && m > 0 && m < 60))].sort(
    (a, b) => a - b,
  );
  const edges = [0, ...at, 60];
  return edges.slice(0, -1).map((m, i) => [m, edges[i + 1] as number]);
}

/**
 * GA4's filter for one piece of every hour: its minutes; null for the whole hour.
 * GA4's `minute` values are "0" to "59" with no leading zero (checked on a live
 * property, 2026-12-07; Google's docs show "00" to "59"), so both spellings of
 * minutes 0 to 9 are asked: a spelling GA4 doesn't use matches nothing.
 */
export function ga4MinuteFilter([from, to]: [number, number]): Record<string, unknown> | null {
  if (from === 0 && to === 60) return null;
  const values: string[] = [];
  for (let m = from; m < to; m++) {
    values.push(String(m));
    if (m < 10) values.push(String(m).padStart(2, "0"));
  }
  return { filter: { fieldName: "minute", inListFilter: { values, caseSensitive: true } } };
}

/** The report of GA4's own users per week or month for one breakdown. */
export function ga4PeriodReport(kind: Ga4PeriodKind, period: Ga4Period) {
  return {
    dimensions: [period === "week" ? "isoYearIsoWeek" : "yearMonth", ...GA4_PERIOD_REPORTS[kind]],
    metrics: [kind === "event" ? "totalUsers" : "activeUsers"],
  };
}

type ReportSpec = { dimensions: readonly string[]; metrics: readonly string[]; byMetric?: string };

/** GA4's page dimensions, and the same with the page's query string. */
const WITH_QUERY: Record<string, string> = {
  pagePath: "pagePathPlusQueryString",
  landingPage: "landingPagePlusQueryString",
};

/** How page reports ask for pages (Ga4ClientOptions.pages). */
export interface Ga4PageOptions {
  /** Ask for the path with its query string, for a connector that keeps query parameters. */
  query: boolean;
}

/** Options of one report request (Ga4Client.report). */
export interface Ga4ReportOptions {
  /** GA4's dimension filter (a FilterExpression). */
  filter?: Record<string, unknown> | null;
  /** How this request asks for pages, instead of the client's. */
  pages?: Ga4PageOptions;
}

/**
 * The longest regular expression one split filter sends. GA4 may refuse long
 * filters; its real limit is not documented and was not measured, so this is
 * a conservative guess. Longer allowlists are split into several expressions.
 */
export const GA4_SPLIT_REGEX_MAX_CHARS = 1_000;
/** At most this many expressions (ORed) in one split filter; more falls back. */
export const GA4_SPLIT_REGEX_MAX_EXPRESSIONS = 10;

/**
 * The filter that keeps the page split's rows whose query string holds one of
 * these parameters (pagePathPlusQueryString, RE2 full match), exactly as the
 * page key builder reads names: named as kept, in any encoded spelling
 * (`%69d` is `id`; keptParamNames). A row with only other parameters, also
 * encoded ones (`%75tm_source`), is not kept: its query string is dropped
 * from its page key, so it belongs with the split asked without query
 * strings (the exact complement, `notExpression`), where one session's views
 * of a page count once.
 *
 * Each expression stays under GA4_SPLIT_REGEX_MAX_CHARS: a long allowlist is
 * several expressions in an `orGroup`. Null when that can't be done (one name
 * alone is too long, or more than GA4_SPLIT_REGEX_MAX_EXPRESSIONS are
 * needed): the split is then asked without query strings, and its days say
 * kept parameters are not exact.
 */
export function ga4SplitQueryFilter(allowlist: readonly string[]): Record<string, unknown> | null {
  const regex = (names: readonly string[]) =>
    `[^?#]*\\?(?:[^#]*&)?${keptParamNames(names)}(?:[=&#].*)?`;
  const groups: string[][] = [];
  let current: string[] = [];
  for (const name of allowlist) {
    if (regex([...current, name]).length <= GA4_SPLIT_REGEX_MAX_CHARS) {
      current.push(name);
      continue;
    }
    if (!current.length || regex([name]).length > GA4_SPLIT_REGEX_MAX_CHARS) return null;
    groups.push(current);
    current = [name];
  }
  if (current.length) groups.push(current);
  if (!groups.length || groups.length > GA4_SPLIT_REGEX_MAX_EXPRESSIONS) return null;
  const expressions = groups.map((names) => ({
    filter: {
      fieldName: "pagePathPlusQueryString",
      stringFilter: { matchType: "FULL_REGEXP", value: regex(names), caseSensitive: true },
    },
  }));
  return expressions.length === 1
    ? (expressions[0] as Record<string, unknown>)
    : { orGroup: { expressions } };
}

/**
 * A report's dimensions as Pragnatics asks for them. A report with a page
 * also asks for the page's hostname (`hostName`), last, so every other
 * dimension keeps its place; with `query`, the page dimension is the path
 * with its query string (pagePathPlusQueryString, landingPagePlusQueryString).
 * Without options, the report as GA4_REPORTS lists it.
 */
export function ga4Dimensions(
  dimensions: readonly string[],
  pages: Ga4PageOptions | undefined,
): readonly string[] {
  if (!pages || !dimensions.some((d) => d in WITH_QUERY)) return dimensions;
  return [...dimensions.map((d) => (pages.query ? (WITH_QUERY[d] ?? d) : d)), "hostName"];
}

/** Settings of a GA4 connector (`connectors.config`). The service account key is the secret. */
export interface Ga4Config {
  /** The numeric property ID. */
  propertyId: string;
  /** The property's time zone: every stored day is a day in this zone. */
  timeZone: string;
  /** The property's currency, for revenue. */
  currency: string;
  /** GOOGLE_ANALYTICS_STANDARD or GOOGLE_ANALYTICS_360: the token budget. */
  serviceLevel: string;
  /**
   * Rows of the page split one request (a day, or a piece of a day asked
   * again) keeps, most viewed first: a day with more is asked again in
   * pieces, each with this limit. 0 turns the split off.
   */
  splitLimit: number;
  /**
   * The most one BigQuery day table query may bill, in GB (GiB). A day table
   * that needs more is not read: the day stays totals from the Data API, and
   * the connector says so. Raising it reads those days at the next check.
   */
  bigQueryMaxGb: number;
}

export const GA4_LIMITS = {
  splitLimit: { default: 50_000, max: GA4_ROWS_PER_CALL },
  bigQueryMaxGb: { default: 20, max: 10_000, min: 1 },
} as const;

/** Checks stored or typed settings, filling defaults. Throws a clear error. */
export function ga4Config(config: Record<string, unknown>): Ga4Config {
  const propertyId = String(config.propertyId ?? "").replace(/^properties\//, "");
  if (!/^\d+$/.test(propertyId))
    throw new PragnaticsError(
      "A GA4 connector needs propertyId, the numeric property ID (Admin → Property details, for example 412345678)",
    );
  const text = (name: string, fallback: string) =>
    typeof config[name] === "string" && config[name] ? (config[name] as string) : fallback;
  const splitLimit = config.splitLimit ?? GA4_LIMITS.splitLimit.default;
  if (
    typeof splitLimit !== "number" ||
    !Number.isSafeInteger(splitLimit) ||
    splitLimit < 0 ||
    splitLimit > GA4_LIMITS.splitLimit.max
  )
    throw new PragnaticsError(
      `GA4 connector splitLimit must be a whole number from 0 to ${GA4_LIMITS.splitLimit.max}`,
    );
  const bigQueryMaxGb = config.bigQueryMaxGb ?? GA4_LIMITS.bigQueryMaxGb.default;
  if (
    typeof bigQueryMaxGb !== "number" ||
    !Number.isSafeInteger(bigQueryMaxGb) ||
    bigQueryMaxGb < GA4_LIMITS.bigQueryMaxGb.min ||
    bigQueryMaxGb > GA4_LIMITS.bigQueryMaxGb.max
  )
    throw new PragnaticsError(
      `GA4 connector bigQueryMaxGb must be a whole number from ${GA4_LIMITS.bigQueryMaxGb.min} to ${GA4_LIMITS.bigQueryMaxGb.max}`,
    );
  return {
    propertyId,
    timeZone: text("timeZone", "UTC"),
    currency: text("currency", "USD"),
    serviceLevel: text("serviceLevel", "GOOGLE_ANALYTICS_STANDARD"),
    splitLimit,
    bigQueryMaxGb,
  };
}

/** The stored secret: the service account key file's JSON. */
export function ga4Key(secret: string | null): ServiceAccountKey {
  if (!secret) throw new PragnaticsError("GA4 connector has no saved credentials");
  return parseServiceAccount(secret);
}

/** GA4's token budget per property (Analytics 360: ten times more). */
export function ga4Budget(serviceLevel: string) {
  const times = serviceLevel === "GOOGLE_ANALYTICS_360" ? 10 : 1;
  return { day: 200_000 * times, hour: 40_000 * times, projectHour: 14_000 * times };
}

/** Stop when this share of a budget or less is left. */
const BUDGET_FLOOR = 0.1;
/** Stop after this many server errors in one run, and wait an hour (GA4 blocks at 10 an hour). */
export const GA4_MAX_SERVER_ERRORS = 3;
const HOUR_MS = 3_600_000;

const PACIFIC = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** The next midnight Pacific Time, when GA4's daily tokens reset. */
export function nextPacificMidnight(now: Date): Date {
  const parts = Object.fromEntries(PACIFIC.formatToParts(now).map((p) => [p.type, p.value]));
  const tomorrow = new Date(
    Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1),
  );
  // Midnight Pacific is 07:00 or 08:00 UTC: take the one that is midnight there.
  for (const hours of [7, 8]) {
    const at = new Date(tomorrow.getTime() + hours * HOUR_MS);
    const p = Object.fromEntries(PACIFIC.formatToParts(at).map((x) => [x.type, x.value]));
    if (p.hour === "00" && p.minute === "00") return at;
  }
  return new Date(tomorrow.getTime() + 8 * HOUR_MS);
}

/** A minute past the next full hour, when GA4's hourly tokens have room again. */
export const nextHour = (now: Date) =>
  new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS + 60_000);

/** Google's reasons for "too many calls": a pause, never a refused key. */
const QUOTA_REASONS = /RESOURCE_EXHAUSTED|quota|rateLimitExceeded|exhausted/i;

/**
 * Google's error answer as one clear line, for example
 * `GA4 runReport failed: HTTP 403 User does not have sufficient permissions for this property…`.
 * Quota answers become HTTP 429 (a pause until the next hour, or as long as Google asked).
 */
export function ga4Error(what: string, error: unknown, now = new Date()): unknown {
  if (!(error instanceof HttpError)) return error;
  const body = error.message.replace(/^.*?failed: HTTP \d+ ?/, "");
  let message = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") message = parsed.error.message;
  } catch {
    // Error bodies are cut at 200 characters: the message may have no closing quote.
    const match = /"message":\s*"((?:[^"\\]|\\.)*)/.exec(body);
    if (match?.[1]) message = match[1];
  }
  let status = error.status;
  let retryAfter = error.retryAfter;
  if (status === 429 || QUOTA_REASONS.test(body) || QUOTA_REASONS.test(message)) {
    status = 429;
    retryAfter ??= Math.max(15 * 60_000, nextHour(now).getTime() - now.getTime());
  }
  return new HttpError(
    `GA4 ${what} failed: HTTP ${error.status}${message ? ` ${message.trim()}` : ""}`.slice(0, 400),
    status,
    retryAfter,
  );
}

export interface Ga4ClientOptions {
  key: ServiceAccountKey;
  /** The Data API address. Tests point it at a local server. */
  dataUrl?: string;
  /** The Admin API address. Tests point it at a local server. */
  adminUrl?: string;
  /** Google's token address. Tests point it at a local server. */
  tokenUrl?: string;
  /** GOOGLE_ANALYTICS_STANDARD (default) or GOOGLE_ANALYTICS_360: the token budget. */
  serviceLevel?: string;
  /** Gap between calls. Default 200 ms. */
  spacingMs?: number;
  /** Wait before trying a server error again. Default 2 s, then 4 s. */
  retryMs?: number;
  timeoutMs?: number;
  now?: () => Date;
  /**
   * Page reports also ask for the hostname, and with `query` the path with
   * its query string (ga4Dimensions). Left out: GA4_REPORTS as listed.
   */
  pages?: Ga4PageOptions;
}

export class Ga4Client {
  readonly auth: GoogleAuth;
  readonly gate: PacedGate;
  private readonly dataUrl: string;
  private readonly adminUrl: string;
  private readonly timeoutMs: number;
  private readonly retryMs: number;
  private readonly budget: ReturnType<typeof ga4Budget>;
  private readonly now: () => Date;
  private readonly pages: Ga4PageOptions | undefined;
  /** Set once a budget is at 10% or less: no calls before its reset. */
  private stop: HttpError | null = null;
  requests = 0;
  /** Tokens GA4 counted for this client's reports. */
  tokensUsed = 0;
  serverErrors = 0;
  /** The latest quota GA4 reported. */
  quota: Ga4Quota | null = null;

  constructor(options: Ga4ClientOptions) {
    this.dataUrl = (options.dataUrl ?? GA4_DATA_API).replace(/\/+$/, "");
    this.adminUrl = (options.adminUrl ?? GA4_ADMIN_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.retryMs = options.retryMs ?? 2000;
    this.gate = new PacedGate(options.spacingMs ?? 200);
    this.budget = ga4Budget(options.serviceLevel ?? "GOOGLE_ANALYTICS_STANDARD");
    this.now = options.now ?? (() => new Date());
    this.pages = options.pages;
    this.auth = new GoogleAuth(options.key, GA4_SCOPES, {
      ...(options.tokenUrl ? { tokenUrl: options.tokenUrl } : {}),
    });
  }

  /** The service account's email: what the owner adds as a Viewer of the property. */
  get email() {
    return this.auth.email;
  }

  /** Tokens GA4 says are left today for the property, after the latest answer. */
  get tokensLeftToday() {
    return this.quota?.tokensPerDay?.remaining ?? null;
  }

  /**
   * One call at a time (the gate). A 401 signs in again once; a server error
   * is tried again after a short wait, and the third one in this client's life
   * stops it with an hour's pause (HTTP 503 with retryAfter).
   */
  private async call(
    what: string,
    url: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    if (this.stop) throw this.stop;
    let signedInAgain = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.token(signal);
      // Paced here, not through requestJson's cooldown: a server error must
      // not add its 60-second wait on top of Pragnatics' own retry rules.
      const release = await this.gate.acquire(signal);
      try {
        return await requestJson<unknown>(url, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}` },
          body,
          timeoutMs: this.timeoutMs,
          retries: 0,
          onRequest: () => this.requests++,
          signal,
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 401 && !signedInAgain) {
          signedInAgain = true;
          this.auth.reset();
          continue;
        }
        if (error instanceof HttpError && error.status >= 500) {
          this.serverErrors++;
          if (this.serverErrors >= GA4_MAX_SERVER_ERRORS) {
            this.stop = new HttpError(
              `GA4 ${what} failed: HTTP ${error.status}, the ${this.serverErrors}th server error in this run. Pragnatics waits an hour before asking again (GA4 blocks the project after 10 server errors an hour).`,
              503,
              HOUR_MS,
            );
            throw this.stop;
          }
          await sleep(this.retryMs * 2 ** attempt, undefined, { signal });
          continue;
        }
        // Network trouble (no answer at all): two more tries.
        if (!(error instanceof HttpError) && attempt < 2 && !signal?.aborted) {
          await sleep(this.retryMs * 2 ** attempt, undefined, { signal });
          continue;
        }
        throw ga4Error(what, error, this.now());
      } finally {
        release();
      }
    }
  }

  /** Reads the quota of an answer: refuses further calls once 10% or less is left. */
  private spend(quota: Ga4Quota | null) {
    if (!quota) return;
    this.quota = quota;
    this.tokensUsed += quota.tokensPerDay?.consumed ?? 0;
    const now = this.now();
    const low = (part: { remaining: number } | null, limit: number) =>
      part !== null && part.remaining <= limit * BUDGET_FLOOR;
    let until: Date | null = null;
    let which = "";
    if (low(quota.tokensPerDay, this.budget.day)) {
      until = nextPacificMidnight(now);
      which = "daily";
    } else if (low(quota.tokensPerHour, this.budget.hour)) {
      until = nextHour(now);
      which = "hourly";
    } else if (low(quota.tokensPerProjectPerHour, this.budget.projectHour)) {
      until = nextHour(now);
      which = "hourly (per Google project)";
    }
    if (until)
      this.stop = new HttpError(
        `GA4's ${which} token budget for this property is down to 10% or less; Pragnatics goes on after it resets (${until.toISOString()})`,
        429,
        Math.max(60_000, until.getTime() - now.getTime()),
      );
  }

  /**
   * One page of a report over [startDate, endDate] (the property's days),
   * `limit` rows from `offset`. Asks GA4 for the quota left after it.
   */
  async report(
    propertyId: string,
    name: Ga4ReportName,
    startDate: string,
    endDate: string,
    page: { offset?: number; limit?: number } = {},
    signal?: AbortSignal,
    options: Ga4ReportOptions = {},
  ): Promise<Ga4Report> {
    return this.run(propertyId, GA4_REPORTS[name], startDate, endDate, page, signal, options);
  }

  /**
   * One page of GA4's own users per ISO week or month for each value of a
   * breakdown, over [startDate, endDate] (whole weeks or months).
   */
  async periodReport(
    propertyId: string,
    kind: Ga4PeriodKind,
    period: Ga4Period,
    startDate: string,
    endDate: string,
    page: { offset?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Ga4Report> {
    return this.run(propertyId, ga4PeriodReport(kind, period), startDate, endDate, page, signal);
  }

  private async run(
    propertyId: string,
    spec: ReportSpec,
    startDate: string,
    endDate: string,
    page: { offset?: number; limit?: number },
    signal: AbortSignal | undefined,
    options: Ga4ReportOptions = {},
  ): Promise<Ga4Report> {
    spec = { ...spec, dimensions: ga4Dimensions(spec.dimensions, options.pages ?? this.pages) };
    const orderBys = spec.byMetric
      ? [
          { dimension: { dimensionName: "date" } },
          { metric: { metricName: spec.byMetric }, desc: true },
          ...spec.dimensions.slice(1).map((d) => ({ dimension: { dimensionName: d } })),
        ]
      : spec.dimensions.map((d) => ({ dimension: { dimensionName: d } }));
    const answer = await this.call(
      `runReport (${spec.dimensions.join(", ")})`,
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate, endDate }],
        dimensions: spec.dimensions.map((d) => ({ name: d })),
        metrics: spec.metrics.map((m) => ({ name: m })),
        orderBys,
        limit: page.limit ?? GA4_ROWS_PER_CALL,
        offset: page.offset ?? 0,
        ...(options.filter ? { dimensionFilter: options.filter } : {}),
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport(spec.dimensions, spec.metrics, answer);
    this.spend(report.quota);
    return report;
  }

  /**
   * GA4's own users and sessions for one date range [startDate, endDate] (the
   * property's days), with an optional dimension filter (GA4's
   * FilterExpression): one row, no dimensions. `metric` is activeUsers, or
   * totalUsers for events (as the daily breakdowns use). GA4 de-duplicates
   * users over the whole range; `sessions` counts each session with a
   * matching event once (the filter decides which events match: the range
   * question asks page_view events for page filters).
   * `incomplete` says why GA4 left data out (response metadata: sampling, an
   * "(other)" row, truncation, an empty reason), else null: then the number
   * is exact. Thresholding alone does not make the total inexact (GA4 says
   * only that the report is subject to it); with no row at all, it does (the
   * one row may have been withheld).
   */
  async rangeUsers(
    propertyId: string,
    startDate: string,
    endDate: string,
    metric: "activeUsers" | "totalUsers",
    filter: Record<string, unknown> | null,
    signal?: AbortSignal,
  ): Promise<{
    users: number;
    sessions: number;
    quota: Ga4Quota | null;
    incomplete: string | null;
  }> {
    const answer = await this.call(
      `runReport (${metric} for a range)`,
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate, endDate }],
        metrics: [{ name: metric }, { name: "sessions" }],
        ...(filter ? { dimensionFilter: filter } : {}),
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport([], [metric, "sessions"], answer);
    this.spend(report.quota);
    if (report.rejected.length)
      throw new ServiceFormatError(
        `Google's answer to runReport (${metric} for a range) has a row Pragnatics cannot read (${report.rejected[0]?.reason}).`,
      );
    // No row: no users in the range (with the filter), when GA4 left nothing out.
    const incomplete = [...report.incomplete];
    if (report.thresholded && report.rows.length === 0) incomplete.push(THRESHOLDING_NOTE);
    return {
      users: report.rows[0]?.values[0] ?? 0,
      sessions: report.rows[0]?.values[1] ?? 0,
      quota: report.quota,
      incomplete: incomplete.join("; ") || null,
    };
  }

  /**
   * rangeUsers for up to 5 questions in one request (batchRunReports), each
   * answered on its own as rangeUsers answers it. Used for chart steps cut at
   * a project's midnight, each its own range of hours.
   */
  async batchRangeUsers(
    propertyId: string,
    asks: {
      startDate: string;
      endDate: string;
      metric: "activeUsers" | "totalUsers";
      filter: Record<string, unknown> | null;
    }[],
    signal?: AbortSignal,
  ): Promise<
    { users: number; sessions: number; incomplete: string | null }[] & { quota?: Ga4Quota | null }
  > {
    if (asks.length > 5) throw new PragnaticsError("GA4 takes at most 5 reports in one batch");
    const answer = (await this.call(
      `batchRunReports (${asks.length} ranges)`,
      `${this.dataUrl}/v1beta/properties/${propertyId}:batchRunReports`,
      {
        requests: asks.map((a) => ({
          dateRanges: [{ startDate: a.startDate, endDate: a.endDate }],
          metrics: [{ name: a.metric }, { name: "sessions" }],
          ...(a.filter ? { dimensionFilter: a.filter } : {}),
          returnPropertyQuota: true,
        })),
      },
      signal,
    )) as { reports?: unknown[] };
    const reports = Array.isArray(answer?.reports) ? answer.reports : [];
    if (reports.length !== asks.length)
      throw new ServiceFormatError(
        `Google's answer to batchRunReports has ${reports.length} reports for ${asks.length} questions.`,
      );
    let quota: Ga4Quota | null = null;
    // Each report says its own tokens: the request's are their sum.
    let consumed = 0;
    const out = reports.map((r, i) => {
      const metric = asks[i]?.metric ?? "activeUsers";
      const report = translateReport([], [metric, "sessions"], r);
      if (report.quota) {
        quota = report.quota;
        consumed += report.quota.tokensPerDay?.consumed ?? 0;
      }
      if (report.rejected.length)
        throw new ServiceFormatError(
          `Google's answer to batchRunReports has a row Pragnatics cannot read (${report.rejected[0]?.reason}).`,
        );
      const incomplete = [...report.incomplete];
      if (report.thresholded && report.rows.length === 0) incomplete.push(THRESHOLDING_NOTE);
      return {
        users: report.rows[0]?.values[0] ?? 0,
        sessions: report.rows[0]?.values[1] ?? 0,
        incomplete: incomplete.join("; ") || null,
      };
    });
    const last = quota as Ga4Quota | null;
    if (last?.tokensPerDay) quota = { ...last, tokensPerDay: { ...last.tokensPerDay, consumed } };
    this.spend(quota);
    return Object.assign(out, { quota });
  }

  /**
   * GA4's own users (de-duplicated) and sessions of each day, ISO week or
   * month in one range, with a dimension filter: one report with that time dimension
   * (`date`, `isoYearIsoWeek`, `yearMonth`). A step at the range's edge
   * counts only its days inside the range. `incomplete` says why GA4 left
   * data out (sampling, an "(other)" row, truncation, an empty reason, more
   * rows than one page): then nothing in it is exact. Else the steps with a
   * row are exact, and a step without a row had no users, unless
   * `thresholded` (GA4 may have withheld it: not 0).
   * Keys as GA4 gives them (20251115, 202547, 202511), except `date`
   * (2025-11-15).
   */
  async stepUsers(
    propertyId: string,
    startDate: string,
    endDate: string,
    dimension: "date" | "isoYearIsoWeek" | "yearMonth",
    metric: "activeUsers" | "totalUsers",
    filter: Record<string, unknown> | null,
    signal?: AbortSignal,
  ): Promise<{
    users: Map<string, number>;
    sessions: Map<string, number>;
    quota: Ga4Quota | null;
    incomplete: string | null;
    thresholded: boolean;
  }> {
    const what = `runReport (${metric} per ${dimension})`;
    const answer = await this.call(
      what,
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate, endDate }],
        dimensions: [{ name: dimension }],
        metrics: [{ name: metric }, { name: "sessions" }],
        ...(filter ? { dimensionFilter: filter } : {}),
        // Every step of the range in one page (days of 30 years fit).
        limit: 12_000,
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport([dimension], [metric, "sessions"], answer);
    this.spend(report.quota);
    if (report.rejected.length)
      throw new ServiceFormatError(
        `Google's answer to ${what} has a row Pragnatics cannot read (${report.rejected[0]?.reason}).`,
      );
    const incomplete = [...report.incomplete];
    if (report.rowCount > report.rows.length)
      incomplete.push(`GA4 gave ${report.rows.length} of ${report.rowCount} rows`);
    const users = new Map<string, number>();
    const sessions = new Map<string, number>();
    for (const r of report.rows) {
      users.set(r.keys[0] as string, r.values[0] ?? 0);
      sessions.set(r.keys[0] as string, r.values[1] ?? 0);
    }
    return {
      users,
      sessions,
      quota: report.quota,
      incomplete: incomplete.join("; ") || null,
      thresholded: report.thresholded,
    };
  }

  /** The property's first day with data, or null when it has none: one small report. */
  async firstDay(propertyId: string, today: string, signal?: AbortSignal): Promise<string | null> {
    const answer = await this.call(
      "runReport (first day)",
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate: GA4_EARLIEST_DAY, endDate: today }],
        dimensions: [{ name: "date" }],
        metrics: [{ name: "sessions" }],
        orderBys: [{ dimension: { dimensionName: "date" } }],
        limit: 1,
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport(["date"], ["sessions"], answer);
    this.spend(report.quota);
    return report.rows[0]?.keys[0] ?? null;
  }

  /** The names of every dimension and metric of the property (standard and custom). */
  async metadata(propertyId: string, signal?: AbortSignal) {
    return translateMetadata(
      await this.call(
        "getMetadata",
        `${this.dataUrl}/v1beta/properties/${propertyId}/metadata`,
        undefined,
        signal,
      ),
    );
  }

  /** The properties the key can read (Admin API; it must be turned on). */
  async properties(signal?: AbortSignal): Promise<Ga4PropertySummary[]> {
    const out: Ga4PropertySummary[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ pageSize: "200" });
      if (pageToken) query.set("pageToken", pageToken);
      const answer = translateAccountSummaries(
        await this.call(
          "accountSummaries.list",
          `${this.adminUrl}/v1beta/accountSummaries?${query}`,
          undefined,
          signal,
        ),
      );
      out.push(...answer.properties);
      pageToken = answer.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }

  /**
   * The most viewed page paths of [startDate, endDate], up to `limit`: to
   * suggest page rules when a site is added (are /About and /about both there?).
   */
  async pagePaths(
    propertyId: string,
    startDate: string,
    endDate: string,
    limit = 10_000,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const dimensions = ["pagePath"];
    const metrics = ["screenPageViews"];
    const answer = await this.call(
      "runReport (pagePath)",
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate, endDate }],
        dimensions: [{ name: "pagePath" }],
        metrics: [{ name: "screenPageViews" }],
        orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
        limit,
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport(dimensions, metrics, answer);
    this.spend(report.quota);
    return report.rows.map((r) => r.keys[0] ?? "").filter(Boolean);
  }

  /**
   * The hostnames of the property's web streams (each stream's default URL,
   * lowercase), in GA4's order: the site's own hostnames when it is added.
   */
  async webStreamHosts(propertyId: string, signal?: AbortSignal): Promise<string[]> {
    const answer = (await this.call(
      "dataStreams.list",
      `${this.adminUrl}/v1beta/properties/${propertyId}/dataStreams?pageSize=200`,
      undefined,
      signal,
    )) as { dataStreams?: unknown };
    const streams = Array.isArray(answer?.dataStreams) ? answer.dataStreams : [];
    const hosts: string[] = [];
    for (const raw of streams) {
      const uri = (raw as { webStreamData?: { defaultUri?: unknown } })?.webStreamData?.defaultUri;
      if (typeof uri !== "string" || !uri.trim()) continue;
      try {
        const host = new URL(/^[a-z]+:\/\//i.test(uri) ? uri : `https://${uri}`).hostname;
        if (host && !hosts.includes(host)) hosts.push(host);
      } catch {
        // Not an address: skipped.
      }
    }
    return hosts;
  }

  /**
   * The property's BigQuery links (Admin API v1alpha; works with Viewer
   * access and analytics.readonly, checked 2026-11-25). `project` is the
   * linked Google Cloud project's number.
   */
  async bigQueryLinks(propertyId: string, signal?: AbortSignal) {
    const answer = (await this.call(
      "bigQueryLinks.list",
      `${this.adminUrl}/v1alpha/properties/${propertyId}/bigQueryLinks?pageSize=200`,
      undefined,
      signal,
    )) as { bigqueryLinks?: unknown };
    const links = Array.isArray(answer?.bigqueryLinks) ? answer.bigqueryLinks : [];
    return links.flatMap((raw) => {
      const l = raw as Record<string, unknown>;
      const project = typeof l.project === "string" ? l.project.replace(/^projects\//, "") : "";
      if (!project) return [];
      return [
        {
          project,
          location: typeof l.datasetLocation === "string" ? l.datasetLocation : "US",
          dailyExportEnabled: l.dailyExportEnabled === true,
          streamingExportEnabled: l.streamingExportEnabled === true,
        },
      ];
    });
  }

  /**
   * The property's key events (Admin API): each event name and whether it
   * counts once per event or once per session.
   */
  async keyEvents(propertyId: string, signal?: AbortSignal) {
    const out: { name: string; once: "event" | "session" }[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ pageSize: "200" });
      if (pageToken) query.set("pageToken", pageToken);
      const answer = (await this.call(
        "keyEvents.list",
        `${this.adminUrl}/v1beta/properties/${propertyId}/keyEvents?${query}`,
        undefined,
        signal,
      )) as { keyEvents?: unknown; nextPageToken?: unknown };
      for (const raw of Array.isArray(answer?.keyEvents) ? answer.keyEvents : []) {
        const k = raw as Record<string, unknown>;
        if (typeof k.eventName === "string" && k.eventName)
          out.push({
            name: k.eventName,
            once: k.countingMethod === "ONCE_PER_SESSION" ? "session" : "event",
          });
      }
      pageToken =
        typeof answer?.nextPageToken === "string" && answer.nextPageToken
          ? answer.nextPageToken
          : null;
      if (!pageToken) break;
    }
    return out;
  }

  /** A property's time zone, currency and service level (Admin API). */
  async property(propertyId: string, signal?: AbortSignal): Promise<Ga4Property> {
    return translateProperty(
      await this.call(
        "properties.get",
        `${this.adminUrl}/v1beta/properties/${propertyId}`,
        undefined,
        signal,
      ),
    );
  }
}
