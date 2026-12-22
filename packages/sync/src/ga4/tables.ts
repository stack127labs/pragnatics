// The tables GA4 fills and the reports behind each, with the sync's fixed scopes, limits and name maps.

import type { Ga4PeriodKind, Ga4ReportName } from "@pragnatics/connectors";
import { schema } from "@pragnatics/db";

export const {
  connectors,
  syncState,
  syncRuns,
  syncRejects,
  syncWindowWork,
  totalsDays,
  totalsBreakdowns,
  totalsPeriodVisitors,
  totalsDayState,
} = schema;

const MINUTE = 60_000;
export const DAY_MS = 24 * 60 * MINUTE;
/** A 429 without a time: wait at least this long. */
export const QUOTA_WAIT_MS = 15 * MINUTE;
/** Days every table reads again (GA4 changes data for 24 to 48 hours). */
export const GA4_FRESH_DAYS = 3;
/** Days the tables with key events read again (key events change for up to 12 days). */
export const GA4_KEY_EVENT_DAYS = 12;
export const HISTORY_SCOPE = "ga4-history";
export const DAILY_SCOPE = "ga4-daily";
export const PERIODS_SCOPE = "ga4-periods";
/** Days read again after the property's time zone or currency changed. */
export const REREAD_SCOPE = "ga4-reread";
/** The hours of the whole history. */
export const HOURS_SCOPE = "ga4-hours";
/** Yesterday's and today's hours and day totals, every GA4_TODAY_MS. */
export const TODAY_SCOPE = "ga4-today";
/** How often the today job reads yesterday's and today's hours (the worker runs every 5 minutes). */
export const GA4_TODAY_MS = 15 * 60_000;
/** The tables with revenue: read again for every stored day when the currency changes. */
export const REVENUE_TABLES: Ga4Table[] = ["daily", "sources"];
/** Days back the daily job reads GA4's own users per breakdown: the previous ISO week (and month, early in a month) too. */
export const GA4_PERIOD_DAYS = 7;
export const NOTHING_ELSE =
  "GA4 has no re-import or history copy command: the sync copies from the property's first day by itself and reads recent days again";

/** The tables Pragnatics keeps, and the GA4 reports that fill each (in order). */
export const GA4_TABLES = {
  daily: ["daily", "dailyRates"],
  users: ["usersWeek", "usersMonth"],
  pages: ["pages", "titles"],
  landing: ["landing"],
  sources: ["sources"],
  geo: ["geo"],
  tech: ["tech"],
  events: ["events"],
  split: ["split"],
  // GA4's own users per week or month for one breakdown (item.kind, item.period).
  periods: ["period"],
} as const satisfies Record<string, readonly (Ga4ReportName | "period")[]>;
export type Ga4Table = keyof typeof GA4_TABLES;
/** A report a table is read from; the split's rows with kept query parameters too (partsOf). */
export type PartName = (typeof GA4_TABLES)[Ga4Table][number] | "splitQuery";
/** Every breakdown of GA4's own week and month users, in the order they are read. */
export const GA4_PERIOD_KINDS = [
  "page",
  "landing",
  "channel",
  "source",
  "medium",
  "campaign",
  "source_medium",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
] as const satisfies readonly Ga4PeriodKind[];
/** GA4's breakdowns of week and month users as Pragnatics' period visitor kinds. */
export const PERIOD_KIND: Record<Ga4PeriodKind, schema.PeriodVisitorKind> = {
  page: "page",
  landing: "entry_page",
  channel: "channel",
  source: "utm_source",
  medium: "utm_medium",
  campaign: "utm_campaign",
  source_medium: "utm_source_medium",
  country: "country",
  region: "region",
  city: "city",
  device: "device",
  browser: "browser",
  os: "os",
  event: "event",
};
/** Tables with key events, read again for 12 days. */
export const KEY_EVENT_TABLES = new Set<Ga4Table>([
  "daily",
  "pages",
  "landing",
  "sources",
  "events",
]);
/** Order of the first copy within a month: day totals first. */
export const MONTH_TABLES: Ga4Table[] = [
  "daily",
  "pages",
  "landing",
  "sources",
  "geo",
  "tech",
  "events",
  "split",
];

/** GA4's breakdown reports as Pragnatics' breakdown kinds (totals_breakdowns). */
export const BREAKDOWN_KIND = {
  pages: "page",
  landing: "entry_page",
  sources: "traffic",
  geo: "place",
  tech: "tech",
  events: "event",
  split: "page_split",
} as const satisfies Partial<Record<Ga4Table, schema.TotalsKind>>;
export type BreakdownTable = keyof typeof BREAKDOWN_KIND;

/**
 * GA4's automatic events that are not Pragnatics events: page_view is a pageview, the others mark visits and engagement. Pragnatics'
 * events are every other event name, so a day's events come from the events
 * report (per name), and reports without a per-name split have no events.
 */
export const GA4_NOT_EVENTS = ["page_view", "session_start", "first_visit", "user_engagement"];
export const notEvent = (name: string | undefined) => GA4_NOT_EVENTS.includes(name ?? "");
