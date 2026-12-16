// A website analytics connector's page (/p/SLUG/connectors/ID, Umami and GA4):
// the API's answers, their queries, and the small pure helpers the page uses
// (kept here so they can be tested without React). Every number comes from
// Pragnatics' own copy through its API; the page never calls Umami or Google.
//
//   GET /api/projects/ID/capabilities
//   GET /api/projects/ID/groups (whether the Pages card has a Groups tab)
//   GET /api/projects/ID/stats/overview|over-time|top?connector=ID&range=…&compare=…&filter=…
//
// Contract: docs/api.md, "Stats", "Raw days and totals days" and
// "What each connector can show".

import { queryOptions } from "@tanstack/react-query";
import {
  type AnalyticsSearch,
  type CompareKey,
  DEFAULT_RANGE,
  FILTER_KEYS,
  type FilterKey,
  isDay,
  isToolCompare,
  notKey,
  RANGE_KEYS,
  type RangeKey,
  type StepKey,
  TOOL_COMPARE,
  type ToolCompare,
} from "./analytics-search.ts";
import { api } from "./api.ts";
import { LOCALE } from "./locale.ts";
import { formatMetricFilter, metricFiltersOf } from "./metric-filters.ts";

export type { AnalyticsSearch, CompareKey, FilterKey, RangeKey, StepKey, ToolCompare };
export { FILTER_KEYS, isToolCompare };

// ---------------------------------------------------------------------------
// The answers
// ---------------------------------------------------------------------------

/** An answer's numbers. A number the connector lacks is null. */
export interface StatsNumbers {
  /** Null on totals days when not exact: see visitorsAtLeast and visitorsAtMost. */
  visitors: number | null;
  visitorsAtLeast?: number;
  visitorsAtMost?: number | null;
  /**
   * Null on saved totals days of several pages together (a page group): a
   * visit can be in two of their rows. See visitsAtLeast and visitsAtMost.
   */
  visits: number | null;
  visitsAtLeast?: number;
  visitsAtMost?: number | null;
  pageviews: number | null;
  bounceRate?: number | null;
  /** Seconds. */
  avgVisitDuration?: number | null;
  pagesPerVisit?: number | null;
  /** Custom events (pageviews are not events). */
  events?: number | null;
  engagedVisits?: number | null;
  /** Engaged visits ÷ visits, as a percentage. */
  engagementRate?: number | null;
  /** Null when the connector's visitor IDs reset (Umami). */
  newVisitors?: number | null;
  /** Key events (conversions); null when the connector has none. */
  keyEvents?: number | null;
  /** In meta.currency; null when there is none or the days have two currencies. */
  revenue?: number | null;
}

export interface CopyState {
  mainData: { ready: boolean; completeUntil: string | null; secondsLeft: number | null };
  completeFrom: string | null;
  /** The asked range has no days still waiting to be copied. */
  rangeComplete: boolean;
}

export interface StatsMeta {
  connector: { connectorId: string; name: string; primary: boolean };
  days: "raw" | "totals" | "mixed";
  timeZone: string;
  /**
   * Local days; `end` is the last day. `from` and `to`: the exact instants
   * counted (ISO, [from, to)), which can differ for the same days (a list
   * that counts the connector's whole days where the tile counts the
   * project's hours).
   */
  range: { start: string; end: string; from?: string; to?: string };
  /** `noData`: the compared period is before the connector's first day of data (its numbers are null). */
  previous?: {
    start: string;
    end: string;
    noData?: boolean;
    /**
     * Another tool's chart (`compare=connector:ID`): its days (some or all)
     * are in this other time zone than the chart's, so those steps have no
     * compared numbers.
     */
    timeZone?: string;
  };
  /**
   * A chart compared with another tool (`compare=connector:ID`) drawn in
   * GA4's own days, in this time zone, not the project's (`timeZone` too).
   */
  chartTimeZone?: string;
  copy: CopyState;
  /**
   * Mixed ranges: days left out because their kind cannot answer (start and
   * end included). `reason`: one or two plain sentences; `detail`: the
   * technical why, when there is more.
   */
  unavailable?: { start: string; end: string; reason: string; detail?: string }[];
  /** Mixed ranges: the runs of one kind, in order (start and end included). */
  parts?: {
    days: "raw" | "totals";
    start: string;
    end: string;
    /** The part's exact instants (ISO, [from, to)). */
    from?: string;
    to?: string;
    unavailable?: string;
  }[];
  notes?: string[];
  /**
   * GA4 has not sent some of the numbers yet: one plain sentence ("GA4
   * hasn't sent today's numbers yet."). Those numbers are null, not 0.
   */
  notInYet?: string;
  /** The currency of revenue (ISO 4217); null when there is none or more than one. */
  currency?: string | null;
  /**
   * GA4 counted the numbers a little earlier (ISO): a page group's long
   * range, or (over-time) the oldest of its chart's weeks and months. The
   * count stands in for up to 2½ hours.
   */
  countedAt?: string;
}

/**
 * The one sentence for a number GA4 counted a little earlier (meta
 * countedAt), for its tooltip: "Counted by GA4 at 14:05; updated every hour
 * or two." The time is in `timeZone`, on a 24-hour clock, as the cards' own.
 */
export function countedTip(iso: string, timeZone: string): string {
  const at = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
  return `Counted by GA4 at ${at}.`;
}

export type MetricKey =
  | "visitors"
  | "visits"
  | "pageviews"
  | "bounceRate"
  | "avgVisitDuration"
  | "pagesPerVisit"
  | "events"
  | "engagementRate"
  | "newVisitors"
  | "keyEvents"
  | "revenue";

export interface OverviewAnswer {
  meta: StatsMeta;
  current: StatsNumbers;
  previous?: StatsNumbers;
  /** % change; null when the compared period had none. */
  change?: Partial<Record<MetricKey, number | null>>;
}

export interface OverTimePoint {
  /** Local time in meta.timeZone: `2026-11-24T10:00+05:30` for hours, `2026-11-24T00:00` else. */
  time: string;
  current: StatsNumbers;
  /** With compare: the compared period's point at the same position. */
  previousTime?: string;
  previous?: StatsNumbers;
  /**
   * A step where two parts' days meet in two time zones (GA4's own days and
   * the project's): with numbers, they count exactly these instants (a week
   * or month a few hours short or long); with null numbers, the step is blank.
   */
  seam?: Seam;
  /** The same for the compared numbers. */
  previousSeam?: Seam;
  /**
   * The step can still grow: it is still going on (today, this hour, this
   * week or month), or GA4 has sent only part of it. Never on compared numbers.
   */
  incomplete?: true;
}

/** The instants a chart step holds where two time zones' days meet (ISO, [from, to)). */
export interface Seam {
  from: string;
  to: string;
  fromTimeZone: string;
  toTimeZone: string;
}

export interface OverTimeAnswer {
  meta: StatsMeta;
  step: StepKey;
  points: OverTimePoint[];
}

export interface TopRow extends StatsNumbers {
  value: string | null;
  /** `by=group` only: the group's name (`value` is its ID, which filters). */
  label?: string;
  /** Pages only: visits that started or ended on the page. */
  entries?: number | null;
  exits?: number | null;
}

export interface TopAnswer {
  meta: StatsMeta;
  /** The breakdown that answered. */
  by?: string;
  rows: TopRow[];
  more: boolean;
}

export type { GroupsAnswer } from "./page-groups.ts";

export interface ConnectorCapabilities {
  connectorId: string;
  name: string;
  /** False while the counting copy is still being built (`message` says why). */
  ready: boolean;
  message?: string;
  raw: { from: string; to: string; breakdowns: string[]; steps: string[] } | null;
  totals: {
    from: string;
    to: string;
    timeZone: string;
    /**
     * The stored breakdowns, in the order the API tries them (the first with
     * every field asked answers), with the numbers each one has.
     */
    breakdowns: { name: string; fields: string[]; numbers?: string[] }[];
  } | null;
}

export interface CapabilitiesAnswer {
  connectors: ConnectorCapabilities[];
}

// ---------------------------------------------------------------------------
// Ranges and queries
// ---------------------------------------------------------------------------

/** The API's preset names (`range=`) for the address's range keys. */
export const PRESET: Record<Exclude<RangeKey, "custom">, string> = {
  today: "today",
  yesterday: "yesterday",
  "7d": "last_7_days",
  "30d": "last_30_days",
  "90d": "last_90_days",
  month: "this_month",
  "last-month": "last_month",
  year: "this_year",
  all: "all_time",
};

/** The page's range: the address's, or the default for none or one the page doesn't know. */
export const rangeOf = (s: AnalyticsSearch): RangeKey =>
  s.range && (RANGE_KEYS as readonly string[]).includes(s.range) ? s.range : DEFAULT_RANGE;

/** Why custom dates can't be asked yet, or null. */
export function customError(s: AnalyticsSearch): string | null {
  if (rangeOf(s) !== "custom") return null;
  if (!s.from || !s.to) return "Pick a From and a To day.";
  if (s.from > s.to) return "From must be on or before To.";
  return null;
}

/** A change to the address's choices (not the filters): a key set to "" leaves it. */
export type Change = Partial<
  Record<"range" | "from" | "to" | "per" | "step" | "compare" | "source" | "type", string>
>;

/**
 * A new address from a change: the defaults, empty keys and a custom range's
 * dates leave when not needed. The filters stay as they are.
 */
export function withChoice(s: AnalyticsSearch, change: Change): AnalyticsSearch {
  const next: Record<string, unknown> = { ...s, ...change };
  if (next.range === DEFAULT_RANGE) delete next.range;
  if (next.compare === "previous") delete next.compare;
  if (next.range !== "custom") {
    delete next.from;
    delete next.to;
    delete next.per;
  }
  for (const key of ["from", "to"] as const) if (next[key] && !isDay(next[key])) delete next[key];
  for (const [key, value] of Object.entries(next))
    if (!value || (Array.isArray(value) && !value.length)) delete next[key];
  return next as AnalyticsSearch;
}

/**
 * What the numbers are compared with, on a page that compares periods only.
 * All time has no days before it, so it compares with nothing, whatever the
 * address says; another tool (`connector:ID`, for the Traffic and connector
 * pages: compareWith) is the default here, the period before.
 */
export const compareOf = (s: AnalyticsSearch): CompareKey =>
  rangeOf(s) === "all" ? "none" : !s.compare || isToolCompare(s.compare) ? "previous" : s.compare;

/** What a page that can compare with another tool compares with: a period, or a tool. */
export type Compare = CompareKey | ToolCompare;

/**
 * What the numbers are compared with on a page that can compare with another
 * analytics tool (`tools`: their IDs): that tool, on any range (All time
 * too), when the address names one of them; else as compareOf (an unknown or
 * removed connector is the default).
 */
export const compareWith = (s: AnalyticsSearch, tools: readonly string[]): Compare => {
  const id = toolIdOf(s.compare);
  return id && tools.includes(id) ? (s.compare as ToolCompare) : compareOf(s);
};

/** The connector ID of a tool comparison, or null. */
export const toolIdOf = (c: string | undefined): string | null =>
  isToolCompare(c) ? c.slice(TOOL_COMPARE.length) : null;

/** A tool comparison's address value: `connector:ID`. */
export const toolCompare = (connectorId: string): ToolCompare => `${TOOL_COMPARE}${connectorId}`;

const ALL_TIME_OFF = "All time has no earlier days to compare with.";

/** Why Compare can't be changed now, or null (a page that compares periods only). */
export const compareOff = (s: AnalyticsSearch): string | null =>
  rangeOf(s) === "all" ? ALL_TIME_OFF : null;

/** Another analytics tool the page can compare with: `connector:ID` and its label ("Umami"). */
export interface CompareTool {
  value: ToolCompare;
  label: string;
}

/**
 * The Compare menu: the two periods, then each other analytics tool, then
 * Nothing. On All time the periods are greyed out, the reason said once
 * (there are no earlier days); the tools and Nothing stay.
 */
export function compareOptions(
  s: AnalyticsSearch,
  tools: readonly CompareTool[] = [],
): { value: Compare; label: string; disabled?: boolean; reason?: string }[] {
  const all = rangeOf(s) === "all";
  // The reason once, under the first of the two.
  return [
    {
      value: "previous",
      label: "Previous period",
      ...(all ? { disabled: true, reason: ALL_TIME_OFF } : {}),
    },
    { value: "year", label: "Same days last year", ...(all ? { disabled: true } : {}) },
    ...tools.map((t) => ({ value: t.value, label: t.label })),
    { value: "none", label: "Nothing" },
  ];
}

/**
 * The analytics tools a page can compare with: the project's website
 * analytics connectors but `self` (the page's own, or its Source), named as
 * the tiles name their source ("Umami", "GA4", "Pragnatics tag"; two of one
 * kind by their names). None when the project has only one.
 */
export function compareTools(
  connectors: readonly { id: string; type: string; name: string }[],
  self: string | undefined,
  label: (type: string) => string,
): CompareTool[] {
  if (connectors.length < 2) return [];
  return analyticsTools(connectors, label).filter((t) => toolIdOf(t.value) !== self);
}

/**
 * Every website analytics connector of the project as a menu option
 * (`connector:ID`), named as the tiles name their source ("Umami", "GA4",
 * "Pragnatics tag"; two of one kind by their names), oldest first.
 */
export function analyticsTools(
  connectors: readonly { id: string; type: string; name: string }[],
  label: (type: string) => string,
): CompareTool[] {
  const count = (type: string) => connectors.filter((c) => c.type === type).length;
  return connectors.map((c) => ({
    value: toolCompare(c.id),
    label: count(c.type) > 1 ? c.name : label(c.type),
  }));
}

/**
 * The analytics connector a page's numbers come from (its Source): the one
 * the address names (`source=connector:ID`) when it is one of `tools`, else
 * the primary (an unknown or removed connector, or none named). Undefined
 * without analytics tools.
 */
export function sourceOf<T extends { id: string; primary?: boolean }>(
  s: Pick<AnalyticsSearch, "source">,
  tools: readonly T[],
): T | undefined {
  const id = toolIdOf(s.source);
  return tools.find((t) => t.id === id) ?? tools.find((t) => t.primary) ?? tools[0];
}

/** The Source menu's change: the primary leaves the address (its default), another tool is `connector:ID`. */
export const sourceChange = (value: string, primaryId: string | undefined): Change => ({
  source: toolIdOf(value) === primaryId ? "" : value,
});

/**
 * One filter of the page: a field and its values. Several values mean any of
 * them; `not` means none of them. Different fields must all match.
 */
export interface PageFilter {
  field: FilterKey;
  /** One or more, each once. */
  values: string[];
  /** True for "is not". */
  not?: boolean;
}

/** The page's filters from the address, in the chips' order (FILTER_KEYS). */
export const filtersOf = (s: AnalyticsSearch): PageFilter[] =>
  FILTER_KEYS.flatMap((field): PageFilter[] => {
    const is = s[field];
    if (is?.length) return [{ field, values: is }];
    const not = s[notKey(field)];
    return not?.length ? [{ field, values: not, not: true }] : [];
  });

/**
 * The filters without empty values, and without a filter left with none:
 * for pages whose fields always have a value (Search Console's and Bing's
 * pages, ads' page groups), where an empty value in a link typed by hand
 * (`?page=`) means nothing, as it did before empty values were filters.
 */
export const withoutEmpty = (filters: PageFilter[]): PageFilter[] =>
  filters.flatMap((f) => {
    const values = f.values.filter((v) => v !== "");
    return values.length ? [{ ...f, values }] : [];
  });

/**
 * The address with these filters instead of the ones it has: `country=US`
 * for "is", `not_country=US` for "is not", a list for several values.
 */
export function withFilters(s: AnalyticsSearch, filters: PageFilter[]): AnalyticsSearch {
  const next: Record<string, unknown> = { ...s };
  for (const field of FILTER_KEYS) {
    delete next[field];
    delete next[notKey(field)];
  }
  for (const f of filters) {
    // An empty value is a value: no referrer, Unknown country.
    const values = [...new Set(f.values)];
    if (values.length) next[f.not ? notKey(f.field) : f.field] = values;
  }
  return next as AnalyticsSearch;
}

/** The filters with one field's filter set to these values ("is" or "is not"); none removes it. */
export function setFilter(
  filters: PageFilter[],
  field: FilterKey,
  values: string[],
  not = false,
): PageFilter[] {
  const clean = [...new Set(values)];
  const rest = filters.filter((f) => f.field !== field);
  const next = clean.length ? [...rest, { field, values: clean, ...(not ? { not } : {}) }] : rest;
  return FILTER_KEYS.flatMap((k) => next.filter((f) => f.field === k));
}

/**
 * A row click: adds the row's value to its field's filter. A field filtered
 * "is" gets one more value (a value it already has changes nothing: the same
 * list comes back); a field filtered "is not" becomes "is" that value.
 */
export function addValue(filters: PageFilter[], field: FilterKey, value: string): PageFilter[] {
  const now = filters.find((f) => f.field === field);
  if (now && !now.not && now.values.includes(value)) return filters;
  const values = now && !now.not ? [...now.values, value] : [value];
  return setFilter(filters, field, values);
}

/** Whether the text form (`filter=country=US,IN`) would change a value: it splits on commas and trims. */
const needsJson = (v: string) => v.includes(",") || v.trim() !== v || v === "";

/**
 * Filters as the API takes them: `filter=country=US,IN` each (`!country=…`
 * for "is not"), or, when a value has a comma or spaces at its ends (the text
 * form would split or trim it), those filters in one `filters=[…]` JSON list.
 * `skip` leaves one field out: a pop-up's list of that field's values, under
 * the other filters only.
 */
export function addFilters(
  p: URLSearchParams,
  filters: PageFilter[],
  skip?: FilterKey,
): URLSearchParams {
  const json: { field: string; values: string[]; not?: true }[] = [];
  for (const f of filters) {
    if (f.field === skip || !f.values.length) continue;
    if (f.values.some(needsJson))
      json.push({ field: f.field, values: f.values, ...(f.not ? { not: true as const } : {}) });
    else p.append("filter", `${f.not ? "!" : ""}${f.field}=${f.values.join(",")}`);
  }
  if (json.length) p.set("filters", JSON.stringify(json));
  return p;
}

/**
 * The query every stats call sends: the connector, the range (a preset or
 * custom days), the compared period (none for Nothing), the filters (all, or
 * all but `skip`), then the route's own keys. Null when custom dates aren't
 * complete.
 */
export function statsParams(
  s: AnalyticsSearch,
  connectorId: string,
  extra: Record<string, string> = {},
  skip?: FilterKey,
): URLSearchParams | null {
  const range = rangeOf(s);
  if (customError(s)) return null;
  const p = new URLSearchParams({ connector: connectorId });
  if (range === "custom") {
    p.set("from", s.from as string);
    p.set("to", s.to as string);
  } else p.set("range", PRESET[range]);
  const compare = compareOf(s);
  if (compare !== "none") p.set("compare", compare);
  addFilters(p, filtersOf(s), skip);
  for (const mf of metricFiltersOf(s)) p.append("metricFilter", formatMetricFilter(mf));
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

export type StatsRoute = "overview" | "over-time" | "top";

export const statsQuery = <T>(projectId: string, route: StatsRoute, params: URLSearchParams) =>
  queryOptions({
    queryKey: ["stats", projectId, route, params.toString()],
    queryFn: (ctx) =>
      api<T>(`/projects/${encodeURIComponent(projectId)}/stats/${route}?${params.toString()}`, {
        signal: ctx?.signal,
      }),
  });

export const capabilitiesQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["capabilities", projectId],
    queryFn: (ctx) =>
      api<CapabilitiesAnswer>(`/projects/${encodeURIComponent(projectId)}/capabilities`, {
        signal: ctx?.signal,
      }),
    staleTime: 5 * 60_000,
  });

// Shared with the Page groups screens (lib/page-groups.ts).
export { groupsQuery } from "./page-groups.ts";

// ---------------------------------------------------------------------------
// Days and chart steps
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Days from `from` to `to`, both included. */
export const daysIn = (from: string, to: string) =>
  Math.round((dayMs(to) - dayMs(from)) / DAY_MS) + 1;

/**
 * How many days the range covers. `today` is today in the project's time
 * zone; `firstDay` (the connector's first copied day) sizes All time.
 */
export function rangeDays(s: AnalyticsSearch, today: string, firstDay?: string | null): number {
  switch (rangeOf(s)) {
    case "today":
    case "yesterday":
      return 1;
    case "7d":
      return 7;
    case "30d":
      return 30;
    case "90d":
      return 90;
    case "month":
      return daysIn(`${today.slice(0, 8)}01`, today);
    case "last-month": {
      const [y, m] = today.split("-").map(Number) as [number, number];
      const start = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
      const end = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
      return daysIn(start, end);
    }
    case "year":
      return daysIn(`${today.slice(0, 4)}-01-01`, today);
    case "all":
      return firstDay && firstDay <= today ? daysIn(firstDay, today) : Number.POSITIVE_INFINITY;
    case "custom":
      return s.from && s.to && s.from <= s.to ? daysIn(s.from, s.to) : 1;
  }
}

export interface StepOption {
  value: StepKey;
  label: string;
  /** False: shown but greyed out (hours on totals days). */
  enabled: boolean;
}

const STEP_LABEL: Record<StepKey, string> = {
  hour: "Hour",
  day: "Day",
  week: "Week",
  month: "Month",
};

/**
 * The chart steps that make sense for a range of `days`. `hours` is whether
 * the connector has hours for it: totals days are per day, so hour answers 400.
 */
export function stepOptions(days: number, hours: boolean): StepOption[] {
  const out: StepOption[] = [];
  if (days <= 7) out.push({ value: "hour", label: STEP_LABEL.hour, enabled: hours });
  if (days <= 400 || days === Number.POSITIVE_INFINITY)
    out.push({ value: "day", label: STEP_LABEL.day, enabled: true });
  if (days >= 14) out.push({ value: "week", label: STEP_LABEL.week, enabled: true });
  if (days >= 60) out.push({ value: "month", label: STEP_LABEL.month, enabled: true });
  return out;
}

/** The step used: the person's pick when it fits the range, else the range's own. */
export function pickStep(days: number, hours: boolean, asked?: StepKey): StepKey {
  const options = stepOptions(days, hours);
  if (asked && options.some((o) => o.value === asked && o.enabled)) return asked;
  if (days <= 2 && hours) return "hour";
  if (days <= 90) return "day";
  if (days <= 400) return "week";
  return "month";
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

// In the browser's locale (lib/locale.ts).
const fullFormat = new Intl.NumberFormat(LOCALE);
const compactFormat = new Intl.NumberFormat(LOCALE, {
  notation: "compact",
  maximumSignificantDigits: 3,
});

/** 1,234 */
export const fullNumber = (n: number) => fullFormat.format(n);

/** 999, 5.17K, 10.9K, 1.2M. */
export const compactNumber = (n: number) =>
  Math.abs(n) < 1000 ? fullFormat.format(Math.round(n)) : compactFormat.format(n);

/** 45s, 1m 12s, 1h 5m. */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/**
 * Visitors as the answer allows: the number, or on totals days the range the
 * connector's own numbers allow ("4.1K–4.6K", "at least 4.1K" with no upper
 * bound), only when there is no exact number.
 */
export function visitorsText(n: StatsNumbers): { text: string; estimated: boolean } {
  if (n.visitors !== null) return { text: compactNumber(n.visitors), estimated: false };
  if (typeof n.visitorsAtLeast === "number") {
    const low = compactNumber(n.visitorsAtLeast);
    if (typeof n.visitorsAtMost !== "number") return { text: `at least ${low}`, estimated: true };
    if (n.visitorsAtMost === n.visitorsAtLeast) return { text: low, estimated: false };
    return { text: `${low}–${compactNumber(n.visitorsAtMost)}`, estimated: true };
  }
  return { text: "—", estimated: false };
}

export type Tone = "good" | "bad" | "flat";

/** Which way a number should go: "up" for most, "down" for bounce rate or search position. */
export type Better = "up" | "down";

/** Visits as the answer allows: the number, or the range when rows of several pages were added ("4–6", "at least 4"). */
export function visitsText(n: StatsNumbers): string | null {
  if (n.visits !== null) return compactNumber(n.visits);
  if (typeof n.visitsAtLeast !== "number") return null;
  const low = compactNumber(n.visitsAtLeast);
  if (typeof n.visitsAtMost !== "number") return `at least ${low}`;
  if (n.visitsAtMost === n.visitsAtLeast) return low;
  return `${low}–${compactNumber(n.visitsAtMost)}`;
}

/** Good when the change goes the better way, bad the other way, flat at 0. Null with no change. */
export function toneFor(change: number | null | undefined, better: Better): Tone | null {
  if (change === null || change === undefined || !Number.isFinite(change)) return null;
  if (change === 0) return "flat";
  return change > 0 === (better === "up") ? "good" : "bad";
}

/** Up is good, except for bounce rate. Null when there is no change to show. */
export function changeTone(key: MetricKey, change: number | null | undefined): Tone | null {
  return toneFor(change, key === "bounceRate" ? "down" : "up");
}

/** "14%", "<1%". The arrow shows the sign. */
export function changeText(change: number): string {
  const abs = Math.abs(change);
  const rounded = Math.round(abs);
  if (rounded === 0 && abs > 0) return "<1%";
  return `${fullNumber(rounded)}%`;
}

// ---------------------------------------------------------------------------
// Top lists
// ---------------------------------------------------------------------------

/** The number a list shows: visitors when every row has them, else visits, else views. */
export type ListColumn = "visitors" | "visits" | "pageviews";

export const COLUMN_LABEL: Record<ListColumn, string> = {
  visitors: "Visitors",
  visits: "Visits",
  pageviews: "Views",
};

export function listColumn(rows: StatsNumbers[]): ListColumn {
  if (rows.every((r) => r.visitors !== null)) return "visitors";
  if (rows.every((r) => r.visits !== null)) return "visits";
  return "pageviews";
}

/** "42%", "<1%", "0%". */
export function shareText(share: number): string {
  if (share > 0 && share < 0.5) return "<1%";
  return `${Math.round(share)}%`;
}

/** A two-letter country code's flag, from its regional indicator letters; "" otherwise. */
export function flag(code: string | null): string {
  const cc = code?.slice(0, 2).toUpperCase() ?? "";
  if (!/^[A-Z]{2}$/.test(cc) || (code && code.length > 2 && code[2] !== "-")) return "";
  return String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

let regionNames: Intl.DisplayNames | null | undefined;

/** A country's name from its ISO code (United States for US); the code when unknown. */
export function countryName(code: string, locale?: string): string {
  try {
    if (locale) return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code;
    regionNames ??= new Intl.DisplayNames(undefined, { type: "region" });
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** A row's name as the list shows it. */
export function rowName(by: string, value: string | null, locale?: string): string {
  if (value === null || value === "") return by === "referrer" ? "(none)" : "Unknown";
  if (by === "country" && /^[A-Za-z]{2}$/.test(value))
    return countryName(value.toUpperCase(), locale);
  return value;
}

/** Whether a connector can answer a breakdown at all (raw days, or one of its stored totals). */
export function canBreakdown(caps: ConnectorCapabilities | undefined, by: string): boolean {
  if (!caps) return true;
  if (caps.raw?.breakdowns.includes(by)) return true;
  return !!caps.totals?.breakdowns.some((b) => b.fields.includes(by));
}

// ---------------------------------------------------------------------------
// Time labels
// ---------------------------------------------------------------------------

/** The local wall time in an over-time point, read as it is (it is already in meta.timeZone). */
export function localParts(time: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(time);
  if (!m) return null;
  const [y, mo, d, h = 0, mi = 0] = m.slice(1).map((v) => Number(v ?? 0)) as number[];
  const wall = Date.UTC(y as number, (mo as number) - 1, d, h, mi);
  /** Monday 0 … Sunday 6. */
  const weekday = (new Date(wall).getUTCDay() + 6) % 7;
  return { wall, weekday, hour: h as number, day: `${m[1]}-${m[2]}-${m[3]}` };
}

const fmt = (locale: string | undefined, o: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(locale, { ...o, timeZone: "UTC" });

/** The x axis label: "2 PM" (or "Tue 2 PM" over several days), "24 Nov", "Nov 2026". */
export function axisLabel(time: string, step: StepKey, multiDay: boolean, locale?: string) {
  const p = localParts(time);
  if (!p) return time;
  const at = new Date(p.wall);
  if (step === "hour")
    return fmt(
      locale,
      multiDay ? { weekday: "short", hour: "numeric" } : { hour: "numeric" },
    ).format(at);
  if (step === "month") return fmt(locale, { month: "short", year: "numeric" }).format(at);
  return fmt(locale, { day: "numeric", month: "short" }).format(at);
}

/** The tooltip's title: "Tue 24 Nov, 2 PM", "Tue, 24 Nov 2026", "Week of 23 Nov 2026", "November 2026". */
export function pointTitle(time: string, step: StepKey, locale?: string) {
  const p = localParts(time);
  if (!p) return time;
  const at = new Date(p.wall);
  if (step === "hour")
    return fmt(locale, {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(at);
  if (step === "month") return fmt(locale, { month: "long", year: "numeric" }).format(at);
  const date = fmt(locale, { day: "numeric", month: "short", year: "numeric" }).format(at);
  if (step === "week") return `Week of ${date}`;
  return `${fmt(locale, { weekday: "short" }).format(at)}, ${date}`;
}

/** "22 Nov", "22 – 23 Nov", "30 Oct – 2 Nov" (both days included; the locale's own order). */
export function daysSpan(start: string, end: string, locale?: string): string {
  return fmt(locale, { day: "numeric", month: "short" }).formatRange(
    new Date(dayMs(start)),
    new Date(dayMs(end)),
  );
}

/**
 * Mixed ranges: the days an answer leaves out because their kind can't
 * answer it, in one or two plain sentences: the API's own words ("GA4's daily
 * reports have no referrers. Referrers show only for days from your BigQuery
 * export (25 Nov – 5 Dec 2026).") each said once. Hourly charts: "Leaves out
 * 22 – 23 Nov and 27 – 28 Nov, which have only daily totals."
 */
export function leftOutNote(
  meta: Pick<StatsMeta, "unavailable"> | undefined,
  hourly: boolean,
  locale?: string,
): string | null {
  const gone = meta?.unavailable ?? [];
  if (!gone.length) return null;
  const spans = gone.map((u) => daysSpan(u.start, u.end, locale));
  const list = spans.length > 1 ? `${spans.slice(0, -1).join(", ")} and ${spans.at(-1)}` : spans[0];
  if (hourly) return `Leaves out ${list}, which have only daily totals.`;
  // An answer from before plain reasons (no detail) keeps its list of days.
  if (gone.every((u) => !u.detail)) return `Leaves out ${list}. ${gone[0]?.reason ?? ""}`.trim();
  return [...new Set(gone.map((u) => u.reason))].join(" ");
}

/** The technical why behind leftOutNote, for a "Why?" that opens it. Null when there is none. */
export function leftOutDetail(meta: Pick<StatsMeta, "unavailable"> | undefined): string | null {
  const why = [...new Set((meta?.unavailable ?? []).flatMap((u) => (u.detail ? [u.detail] : [])))];
  return why.length ? why.join(" ") : null;
}

// ---------------------------------------------------------------------------
// Traffic by hour
// ---------------------------------------------------------------------------

export interface HourGrid {
  /** [weekday Monday-first][hour 0–23]: average visitors in that hour, null with no hours. */
  cells: (number | null)[][];
  max: number;
  busiest: { weekday: number; hour: number; value: number } | null;
  /**
   * Visitors in an hour not over yet, left out of the grid: a live source
   * (Pragnatics' own tag) has them, so a grid without any finished hour can
   * say the visits are coming rather than "no visits".
   */
  unfinished: boolean;
}

/**
 * Hourly points into a weekday × hour grid of average visitors per hour. The
 * points' times are local wall times in the answer's time zone, so a point's
 * weekday and hour are read straight from it (an hour repeated when clocks go
 * back is two points in the same cell). Points without a visitors number are
 * left out, and so are hours not over yet at `nowWall` (`wallNow`), which the
 * API answers with zeros.
 */
export function hourGrid(points: OverTimePoint[], nowWall?: number): HourGrid {
  const sum = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const count = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  let unfinished = false;
  for (const point of points) {
    const p = localParts(point.time);
    const v = point.current.visitors;
    if (!p || v === null) continue;
    // The answer runs to the end of today: hours not over yet are not quiet hours.
    if (nowWall !== undefined && p.wall + HOUR_MS > nowWall) {
      if (v > 0) unfinished = true;
      continue;
    }
    (sum[p.weekday] as number[])[p.hour] = ((sum[p.weekday] as number[])[p.hour] ?? 0) + v;
    (count[p.weekday] as number[])[p.hour] = ((count[p.weekday] as number[])[p.hour] ?? 0) + 1;
  }
  let max = 0;
  let busiest: HourGrid["busiest"] = null;
  const cells = sum.map((row, d) =>
    row.map((total, h) => {
      const n = (count[d] as number[])[h] ?? 0;
      if (!n) return null;
      const avg = total / n;
      if (avg > max) {
        max = avg;
        busiest = { weekday: d, hour: h, value: avg };
      }
      return avg;
    }),
  );
  return { cells, max, busiest, unfinished };
}

const HOUR_MS = 3_600_000;

/** Now as a wall time in this time zone, on the same scale as `localParts(...).wall`. */
export function wallNow(timeZone: string, now = Date.now()): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
  );
}

/**
 * Under the custom dates: whose days they are. Totals days are the
 * connector's own days, in its time zone; raw days are the project's.
 */
export function daysZoneNote(
  projectZone: string,
  meta: Pick<StatsMeta, "days" | "timeZone"> | undefined,
  service: string,
): string {
  const name = (z: string) => z.replaceAll("_", " ");
  if (!meta || meta.timeZone === projectZone || meta.days === "raw")
    return `Days in the project's time zone, ${name(projectZone)}. Both days are included.`;
  if (meta.days === "totals")
    return `Days are ${service}'s own days, in its time zone, ${name(meta.timeZone)}. Both days are included.`;
  return `Days in the project's time zone, ${name(projectZone)}; days with only ${service}'s daily totals are ${service}'s own days, in ${name(meta.timeZone)}. Both days are included.`;
}

/** 0 (none) to 4 (busiest), for the cell's shade. */
export function heatLevel(value: number | null, max: number): 0 | 1 | 2 | 3 | 4 {
  if (!value || max <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((value / max) * 4))) as 1 | 2 | 3 | 4;
}

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** "12a", "3p" for the grid's columns; "9 PM" for its tooltips. */
export const hourShort = (h: number) => `${h % 12 || 12}${h < 12 ? "a" : "p"}`;
export const hourLong = (h: number) => `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;

// ---------------------------------------------------------------------------
// Copy state
// ---------------------------------------------------------------------------

/** "about 40 minutes", "about 3 hours", "about 2 days". */
export function timeLeft(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 90) return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `about ${hours} hours`;
  return `about ${Math.round(hours / 24)} days`;
}

/**
 * While the server builds its counting copy of a connector (a new connector,
 * or after an update): the same words on every card and page.
 */
export const PREPARING = "Traffic numbers are still being prepared. Check again in a few minutes.";

/** One line when the range is still being copied: missing days are not low traffic. */
export function copyNote(copy: CopyState | undefined, service: string): string | null {
  if (!copy || copy.rangeComplete) return null;
  const left = copy.mainData.secondsLeft;
  const eta = left && left > 0 ? ` (${timeLeft(left)} left)` : "";
  return `Still copying this range from ${service}${eta}. Days not copied yet look empty or low; that is not low traffic.`;
}
