// The reports Pragnatics asks GA4 for: their dimensions and metrics, the hour pieces, and how page reports ask for query strings.
import { keptParamNames } from "@pragnatics/core";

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

export type ReportSpec = {
  dimensions: readonly string[];
  metrics: readonly string[];
  byMetric?: string;
};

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
