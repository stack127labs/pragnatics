// The website analytics connector page's plain rules (routes/analytics/):
// which cards and tabs it has, which number each list shows, the Full list's
// columns and how its sort goes to the API, the filter chips, and the Quick
// glance tiles. No React here, so it is easy to test.

import {
  type AnalyticsSearch,
  type Change,
  type Compare,
  type CompareKey,
  type ConnectorCapabilities,
  canBreakdown,
  compactNumber,
  countedTip,
  countryName,
  daysSpan,
  duration,
  FILTER_KEYS,
  type FilterKey,
  isToolCompare,
  type OverTimeAnswer,
  type OverviewAnswer,
  type PageFilter,
  rangeOf,
  rowName,
  type Seam,
  type StatsMeta,
  type StatsNumbers,
  setFilter,
  type TopRow,
  visitorsText,
  visitsText,
} from "./analytics.ts";
import { isDay } from "./analytics-search.ts";
import { addDays, type DateRangeValue } from "./date-range.ts";
import type { FieldState } from "./filters.ts";
import type { FullListColumn, FullListSort } from "./full-list.ts";
import { IN_PROGRESS, type QuickGlanceMetric, seamText } from "./quick-glance.ts";
import { valueText } from "./top-list.ts";

// ---------------------------------------------------------------------------
// The range in the Date range picker
// ---------------------------------------------------------------------------

/**
 * The address's range as the picker holds it. A custom range missing a day
 * (an address typed by hand) shows the day it has, or today; the page says
 * what to fix and asks nothing until then.
 */
export function rangeValue(s: AnalyticsSearch, today: string): DateRangeValue {
  const range = rangeOf(s);
  if (range !== "custom") return { preset: range };
  const from = isDay(s.from) ? s.from : undefined;
  const to = isDay(s.to) ? s.to : undefined;
  const days = { from: from ?? to ?? today, to: to ?? from ?? today };
  return s.per ? { ...days, per: s.per } : days;
}

/**
 * The address change for a range picked in the picker or reached with its
 * arrows: `per` comes and goes with the value, so a step keeps its unit
 * through back, forward and links. A new range starts on its own chart step.
 */
export function rangeChange(v: DateRangeValue): Change {
  if ("preset" in v) return { range: v.preset, from: "", to: "", per: "", step: "" };
  return { range: "custom", from: v.from, to: v.to, per: v.per ?? "", step: "" };
}

// ---------------------------------------------------------------------------
// Cards and tabs
// ---------------------------------------------------------------------------

/** One list: a `top?by=` breakdown. A row click filters by the same field. */
export interface ListTab {
  by: FilterKey;
  /** The tab's name: "Entry". */
  label: string;
  /** The name column's heading: "Entry page". */
  head: string;
  /** In a sentence: "entry pages". */
  what: string;
}

export type CardId = "pages" | "sources" | "locations" | "devices" | "events";

export interface CardDef {
  id: CardId;
  title: string;
  /** The card's tabs. */
  tabs: ListTab[];
  /** The Full list's tabs (the card's, and more for Sources). */
  fullTabs: ListTab[];
}

const tab = (by: FilterKey, label: string, head: string, what: string): ListTab => ({
  by,
  label,
  head,
  what,
});

const UTM_MORE = [
  tab("utm_medium", "Medium", "UTM medium", "UTM mediums"),
  tab("utm_campaign", "Campaign", "UTM campaign", "UTM campaigns"),
  tab("utm_content", "Content", "UTM content", "UTM contents"),
  tab("utm_term", "Term", "UTM term", "UTM terms"),
];

/** The cards, in the page's order. `groups`: the project has page groups (a Groups tab). */
export function cardDefs({ groups }: { groups: boolean }): CardDef[] {
  const pages = [
    tab("page", "Pages", "Page", "pages"),
    tab("entry_page", "Entry", "Entry page", "entry pages"),
    tab("exit_page", "Exit", "Exit page", "exit pages"),
    tab("title", "Titles", "Title", "page titles"),
    ...(groups ? [tab("group", "Groups", "Page group", "page groups")] : []),
  ];
  // Referrers first: the card opens on them.
  const sources = [
    tab("referrer", "Referrers", "Referrer", "referrers"),
    tab("channel", "Channels", "Channel", "channels"),
    tab("utm_source", "UTM", "UTM source", "UTM sources"),
  ];
  const locations = [
    tab("country", "Countries", "Country", "countries"),
    tab("region", "Regions", "Region", "regions"),
    tab("city", "Cities", "City", "cities"),
    tab("language", "Languages", "Language", "languages"),
  ];
  const devices = [
    tab("device", "Devices", "Device", "devices"),
    tab("browser", "Browsers", "Browser", "browsers"),
    tab("os", "OS", "OS", "operating systems"),
    tab("screen", "Screens", "Screen", "screen sizes"),
  ];
  const events = [tab("event", "Events", "Event", "events")];
  return [
    { id: "pages", title: "Pages", tabs: pages, fullTabs: pages },
    {
      id: "sources",
      title: "Sources",
      tabs: sources,
      fullTabs: [
        ...sources.map((t) => (t.by === "utm_source" ? { ...t, label: "UTM source" } : t)),
        ...UTM_MORE,
      ],
    },
    { id: "locations", title: "Locations", tabs: locations, fullTabs: locations },
    { id: "devices", title: "Devices", tabs: devices, fullTabs: devices },
    { id: "events", title: "Events", tabs: events, fullTabs: events },
  ];
}

/** Every list the page has, by its breakdown: for chip names and row names. */
export const FIELD_LABEL: Record<FilterKey, string> = {
  group: "Page group",
  page: "Page",
  title: "Title",
  entry_page: "Entry page",
  exit_page: "Exit page",
  channel: "Channel",
  referrer: "Referrer",
  utm_source: "UTM source",
  utm_medium: "UTM medium",
  utm_campaign: "UTM campaign",
  utm_content: "UTM content",
  utm_term: "UTM term",
  country: "Country",
  region: "Region",
  city: "City",
  language: "Language",
  device: "Device",
  browser: "Browser",
  os: "OS",
  screen: "Screen",
  event: "Event",
};

/**
 * Why a tab has no rows before asking: the connector never gives this list
 * (not in its capabilities). Null when it may.
 */
export function tabUnavailable(
  caps: ConnectorCapabilities | undefined,
  t: ListTab,
  service: string,
): string | null {
  return canBreakdown(caps, t.by) ? null : `${service} doesn't give ${t.what}.`;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** The number a list shows. Events lists count events; others visitors, else visits, else views. */
export type ListValue = "visitors" | "visits" | "pageviews" | "events";

export const VALUE_LABEL: Record<ListValue, string> = {
  visitors: "Visitors",
  visits: "Visits",
  pageviews: "Views",
  events: "Events",
};

/** What the page's overview of this range says, for picking a list's number. */
export interface ListBasis {
  days: StatsMeta["days"];
  visits?: number | null;
  /** The range (both days included) and, on mixed ranges, its runs of raw and totals days. */
  range?: { start: string; end: string };
  parts?: { days: "raw" | "totals"; start: string; end: string }[];
}

const DAY = 86_400_000;
const daysIn = (start: string, end: string) =>
  Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY) + 1;

/**
 * The share (0 to 1) of the range's days whose kind of days can list `by`
 * (raw days or totals days, per the capabilities). Null until the overview
 * says which days these are.
 */
export function listableShare(
  caps: ConnectorCapabilities | undefined,
  basis: ListBasis | undefined,
  by: string,
): number | null {
  if (!caps || !basis) return null;
  const raw = !!caps.raw?.breakdowns.includes(by);
  const totals = !!caps.totals?.breakdowns.some((b) => b.fields.includes(by));
  if (basis.days === "raw") return raw ? 1 : 0;
  if (basis.days === "totals") return totals ? 1 : 0;
  const parts = basis.parts ?? [];
  const all = parts.reduce((n, p) => n + daysIn(p.start, p.end), 0);
  if (!all) return null;
  const can = parts
    .filter((p) => (p.days === "raw" ? raw : totals))
    .reduce((n, p) => n + daysIn(p.start, p.end), 0);
  return can / all;
}

/**
 * The tab a card opens on: its first, except the Sources card, which opens
 * on Channels when referrers are missing for more than half of the range's
 * days (GA4's daily reports have none).
 */
export function openingTab(
  card: CardDef,
  caps: ConnectorCapabilities | undefined,
  basis: ListBasis | undefined,
): FilterKey {
  const first = (card.tabs[0] as ListTab).by;
  if (first !== "referrer" || !card.tabs.some((t) => t.by === "channel")) return first;
  const share = listableShare(caps, basis, "referrer");
  return share !== null && share < 0.5 ? "channel" : first;
}

/**
 * The fields a stats query filters on (`filter=page=/a`, `filter=!country=US`,
 * or the JSON `filters`), for which stored breakdown answers a list.
 */
export function filterFieldsOf(params: URLSearchParams | null | undefined): string[] {
  if (!params) return [];
  const fields = params.getAll("filter").map((f) => f.replace(/^!/, "").split("=")[0] ?? "");
  try {
    const json: unknown = JSON.parse(params.get("filters") ?? "[]");
    if (Array.isArray(json))
      for (const f of json)
        if (f && typeof f === "object" && typeof (f as { field?: unknown }).field === "string")
          fields.push((f as { field: string }).field);
  } catch {
    // Not JSON: the API refuses it; no fields from it.
  }
  if (params.has("metricFilter") || params.has("metricFilters")) fields.push("page");
  return [...new Set(fields.filter(Boolean))];
}

/**
 * The number a list shows and is ranked by (the API's `sort`, biggest
 * first), picked before asking so the top 10 are the top 10 of what shows.
 * Always a number every row of the list has, so no row falls to the end as
 * "—" (the biggest pages of a range used to vanish that way):
 *
 * - events lists: events;
 * - raw days: visitors (exact on raw days, for every row);
 * - totals and mixed days: views, when the daily totals that answer this
 *   list (the first stored breakdown with the list's field and every filter's,
 *   as the API picks it) have them. Visits there are only a range for a row
 *   that joins several of the connector's paths (one page key) or several
 *   pages (a page group, or any list under a group or page filter), and
 *   visitors are a range or missing per row. Totals without views (traffic
 *   sources, entry pages) rank by visits, which add up exactly there: a visit
 *   has one source and one entry page.
 *
 * `rawOnly` (a connector with only raw days, such as Umami) answers at once.
 * Otherwise `basis` is the overview of this range; null until it comes.
 * `filters`: the fields the list is filtered on (filterFieldsOf).
 * Null: not known yet, ask nothing.
 */
export function listMetric(
  by: string,
  caps: ConnectorCapabilities | undefined,
  basis: ListBasis | undefined,
  rawOnly = false,
  filters: string[] = [],
): ListValue | null {
  if (by === "event") return "events";
  if (rawOnly || (caps?.raw && !caps.totals)) return "visitors";
  if (!basis) return null;
  if (basis.days === "raw") return "visitors";
  const fields = [by, ...filters];
  const stored = caps?.totals?.breakdowns?.find((b) => fields.every((f) => b.fields.includes(f)));
  const numbers = stored?.numbers;
  if (numbers && !numbers.includes("pageviews") && numbers.includes("visits")) return "visits";
  return "pageviews";
}

/** A list's answer, as far as which days it counts. */
type ListMeta = Pick<StatsMeta, "days" | "range" | "unavailable" | "parts">;

/**
 * The exact instants an answer counts: its range's and each part's [from, to).
 * Two answers of the same days can count other hours (a list that reads the
 * connector's whole days where the tile reads the project's hours).
 */
const instantsOf = (meta: ListMeta) =>
  [
    `${meta.range.from ?? ""}/${meta.range.to ?? ""}`,
    ...(meta.parts ?? []).map((p) => `${p.days}:${p.from ?? p.start}/${p.to ?? p.end}`),
  ].join(",");

/** The days an answer leaves out of its own range (not the compared period's). */
const leftOutOf = (meta: ListMeta) =>
  (meta.unavailable ?? [])
    .filter((u) => u.end >= meta.range.start && u.start <= meta.range.end)
    .map((u) => `${u.start}/${u.end}`)
    .join(",");

/**
 * What a list's shares are of: the whole range's total of the list's number,
 * the same number the page's tile shows (the overview with the same filters).
 * Null (no shares) when it isn't known: the overview hasn't come, it has no
 * exact number of this kind, or it counts other days than the list (another
 * range or other instants of the same days, or a list that leaves out days
 * the overview counts).
 *
 * Visitors of pages are each page's share of the range's visitors (a person
 * who saw two pages is in both, so page shares can add up to more than 100%).
 */
export function listShareTotal(
  metric: ListValue,
  overview: Pick<OverviewAnswer, "meta" | "current"> | undefined,
  list: ListMeta | undefined,
): number | null {
  if (!overview || !list) return null;
  const o = overview.meta;
  if (
    o.days !== list.days ||
    o.range.start !== list.range.start ||
    o.range.end !== list.range.end ||
    instantsOf(o) !== instantsOf(list) ||
    leftOutOf(o) !== leftOutOf(list)
  )
    return null;
  const total = overview.current[metric];
  return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : null;
}

/**
 * A list's query: the page's (range, filters) and the list's own keys, without
 * the compared period. Lists show no earlier numbers, and asking for them only
 * adds notes about the compared days.
 */
export function listParams(
  params: (extra: Record<string, string>) => URLSearchParams | null,
  extra: Record<string, string>,
): URLSearchParams | null {
  const p = params(extra);
  p?.delete("compare");
  return p;
}

/** The API's order for a list's number: biggest first. */
export const metricOrder = (metric: ListValue) => ({ sort: metric, dir: "desc" as const });

export { nextPageState } from "./full-list.ts";

/** A row's name as the lists show it: countries by name, no value "Unknown" or "(none)". */
export const listName = (by: string, value: string | null, locale?: string) =>
  rowName(by, value, locale);

/**
 * The address of a page row, for its small "open page" link: the site's
 * first hostname and the path. Undefined for other lists, values that aren't
 * a path, or without a hostname.
 */
export function pageHref(by: string, value: string | null, hostname?: string): string | undefined {
  if (by !== "page" && by !== "entry_page" && by !== "exit_page") return undefined;
  // A page on another hostname keeps it in its name: docs.example.com/help.
  if (value && /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?\//i.test(value)) return `https://${value}`;
  if (!hostname || !value?.startsWith("/")) return undefined;
  return `https://${hostname.replace(/^https?:\/\//, "").replace(/\/+$/, "")}${value}`;
}

/** A button row's name for screen readers: "Filter by Country: United States". */
export const filterLabel = (by: FilterKey, name: string) => `Filter by ${FIELD_LABEL[by]}: ${name}`;

/**
 * A row's value as a filter takes it: a row with no value (Unknown,
 * "(none)") is the empty value, the API's filter for the rows with none.
 */
export const filterValueOf = (value: string | null): string => value ?? "";

/** The value a row click adds to its field's filter: every row's, Unknown and "(none)" too. */
export function rowFilter(by: FilterKey, value: string | null): RowFilter {
  return { field: by, value: filterValueOf(value) };
}

/** A row click: one value for one field. */
export interface RowFilter {
  field: FilterKey;
  value: string;
}

// ---------------------------------------------------------------------------
// Full list
// ---------------------------------------------------------------------------

const percent = (v: number) => `${Number(v.toFixed(1))}%`;

/** Every column a Full list may have, in order. Ids are the API's row fields (and sort names). */
const ALL_COLUMNS: (FullListColumn & { only?: string[] })[] = [
  { id: "visitors", label: "Visitors" },
  { id: "visits", label: "Visits" },
  { id: "pageviews", label: "Views" },
  { id: "entries", label: "Entries", only: ["page"] },
  { id: "exits", label: "Exits", only: ["page"] },
  { id: "events", label: "Events", only: ["event"] },
  { id: "bounceRate", label: "Bounce rate", shortLabel: "Bounce", format: percent },
  { id: "avgVisitDuration", label: "Visit duration", shortLabel: "Duration", format: duration },
  { id: "engagementRate", label: "Engagement rate", shortLabel: "Engaged", format: percent },
];

const hasNumber = (row: TopRow, id: string) =>
  typeof (row as unknown as Record<string, unknown>)[id] === "number";

/**
 * The Full list's columns for a breakdown: the main one first (the card's
 * number), then each other number. Once rows are loaded, a column no row has
 * a number in is left out (Umami gives no bounce rate for pages, a totals
 * country breakdown no events).
 */
export function fullColumns(by: string, main: ListValue, rows: TopRow[]): FullListColumn[] {
  const fits = ALL_COLUMNS.filter((c) => !c.only || c.only.includes(by));
  const first = fits.find((c) => c.id === main) ?? { id: main, label: VALUE_LABEL[main] };
  const rest = fits.filter(
    (c) => c.id !== main && (!rows.length || rows.some((r) => hasNumber(r, c.id))),
  );
  return [first, ...rest].map(({ only: _, ...c }) => ({
    ...c,
    main: c.id === main ? true : undefined,
  }));
}

/** How many columns show before the person picks more: the name needs the rest of 720px. */
export const SHOWN_COLUMNS = 4;

/** The columns hidden until the person shows them (Columns menu): all after the first four. */
export const defaultHidden = (columns: FullListColumn[]) =>
  columns.slice(SHOWN_COLUMNS).map((c) => c.id);

/** A Full list row's values, by column id. */
export function rowValues(row: TopRow, columns: FullListColumn[]) {
  const record = row as unknown as Record<string, unknown>;
  return Object.fromEntries(
    columns.map((c) => {
      const v = record[c.id];
      return [c.id, typeof v === "number" ? v : null];
    }),
  );
}

/**
 * The sort the API gets: `sort` is a row field or `value` (the name),
 * nulls last either way. The list's own order is its number, biggest first
 * (metricOrder), sent the same way, so the header shows what was asked.
 */
export function apiSort(sort: FullListSort): { sort: string; dir: "asc" | "desc" } {
  return { sort: sort.by === "name" ? "value" : sort.by, dir: sort.dir };
}

// ---------------------------------------------------------------------------
// Filters (components/dashboard/Filters.tsx; the generic rules in lib/filters.ts)
// ---------------------------------------------------------------------------

/** A value as chips and pop-ups show it: countries by name. */
export const filterValueName = (field: FilterKey, value: string, locale?: string) =>
  value === ""
    ? rowName(field, null)
    : field === "country" && /^[A-Za-z]{2}$/.test(value)
      ? countryName(value.toUpperCase(), locale)
      : value;

/** A group of the filter menu: a list card's fields under its name. */
export type FieldGroupId = "pages" | "sources" | "locations" | "devices" | "events";

export interface FieldGroup {
  id: FieldGroupId;
  title: string;
  fields: FilterKey[];
}

/**
 * The filter menu's groups, in order (the cards' order and names). The menu
 * lists the groups; a group's pop-up has one tab per field, in this order.
 */
export const FIELD_GROUPS: FieldGroup[] = [
  { id: "pages", title: "Pages", fields: ["page", "entry_page", "exit_page", "group", "title"] },
  {
    id: "sources",
    title: "Sources",
    fields: [
      "referrer",
      "channel",
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_content",
      "utm_term",
    ],
  },
  { id: "locations", title: "Locations", fields: ["country", "region", "city", "language"] },
  { id: "devices", title: "Devices", fields: ["device", "browser", "os", "screen"] },
  { id: "events", title: "Events", fields: ["event"] },
];

/** The group a field is in. */
export const groupOf = (field: FilterKey): FieldGroup =>
  FIELD_GROUPS.find((g) => g.fields.includes(field)) as FieldGroup;

/** In a sentence, for "No … in this range" and "Search …": "pages", "UTM sources". */
export const FIELD_WHAT: Record<FilterKey, string> = {
  group: "page groups",
  page: "pages",
  title: "page titles",
  entry_page: "entry pages",
  exit_page: "exit pages",
  channel: "channels",
  referrer: "referrers",
  utm_source: "UTM sources",
  utm_medium: "UTM mediums",
  utm_campaign: "UTM campaigns",
  utm_content: "UTM contents",
  utm_term: "UTM terms",
  country: "countries",
  region: "regions",
  city: "cities",
  language: "languages",
  device: "devices",
  browser: "browsers",
  os: "operating systems",
  screen: "screen sizes",
  event: "events",
};

export type { FieldState } from "./filters.ts";

export interface FieldContext {
  caps: ConnectorCapabilities | undefined;
  /** Which days answer this range (the page's overview); undefined until it comes. */
  days: StatsMeta["days"] | undefined;
  /** A mixed range's parts (the overview's meta.parts). */
  parts?: StatsMeta["parts"];
  /** The fields filtered now, in the address's order (FILTER_KEYS). */
  active: FilterKey[];
  /** "GA4", for "Not in GA4's daily totals". */
  service: string;
  /** Whether the project has page groups. */
  groups: boolean;
  locale?: string;
}

const listAnd = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");

/**
 * Why the connector's daily totals can't filter by `field` with the other
 * active fields, or null when they can. Totals answer a filter only from one
 * stored breakdown that has all its fields (capabilities: `combine`).
 */
function totalsReason(field: FilterKey, ctx: FieldContext): string | null {
  const stored = ctx.caps?.totals?.breakdowns ?? [];
  const others = ctx.active.filter((f) => f !== field);
  const has = (fields: FilterKey[]) =>
    stored.some((b) => fields.every((f) => b.fields.includes(f)));
  if (!has([field])) return `Not in ${ctx.service}'s daily totals`;
  if (has([field, ...others])) return null;
  // Name the fields it can't go with; all of them when only the set together fails.
  const clash = others.filter((o) => !has([field, o]));
  const names = (clash.length ? clash : others).map((f) => FIELD_LABEL[f]);
  return `Not with ${listAnd(names)} on ${ctx.service}'s daily totals`;
}

/** The days of a mixed range's parts of one kind: "24 – 29 Nov", or "1 – 3 Nov and 24 – 29 Nov". */
function partDays(ctx: FieldContext, days: "raw" | "totals"): string | null {
  const spans = (ctx.parts ?? []).filter((p) => p.days === days);
  if (!spans.length) return null;
  return listAnd(spans.map((p) => daysSpan(p.start, p.end, ctx.locale)));
}

/**
 * Whether the menu offers a field. Raw days filter by anything; daily totals
 * only by fields one stored breakdown has together with the other active
 * filters. On a mixed range a field that only one kind of days can answer
 * stays usable, with the days it covers. A field already filtered is always
 * usable, so its filter can be changed.
 */
export function fieldState(field: FilterKey, ctx: FieldContext): FieldState {
  const ok: FieldState = { off: null, note: null };
  if (ctx.active.includes(field)) return ok;
  if (field === "group" && !ctx.groups)
    return { off: "No page groups in this project", note: null };
  const caps = ctx.caps;
  if (!caps || (!caps.raw && !caps.totals)) return ok;
  const rawOk = !!caps.raw?.breakdowns.includes(field);
  const totalsWhy = caps.totals ? totalsReason(field, ctx) : "none";
  const days =
    ctx.days ??
    (caps.raw && !caps.totals ? "raw" : caps.totals && !caps.raw ? "totals" : undefined);
  if (days === "raw" || (days === undefined && rawOk))
    return rawOk ? ok : { off: `${ctx.service} doesn't give ${FIELD_WHAT[field]}`, note: null };
  if (days === "totals" || days === undefined) return { off: totalsWhy, note: null };
  // Mixed: each kind answers its own days.
  if (rawOk && !totalsWhy) return ok;
  if (rawOk) {
    const when = partDays(ctx, "raw");
    return { off: null, note: when ? `Only ${when}` : "Not on daily-totals days" };
  }
  if (!totalsWhy) {
    const when = partDays(ctx, "totals");
    return { off: null, note: when ? `Only ${when}` : "Only on daily-totals days" };
  }
  return { off: totalsWhy, note: null };
}

/** Fields in the address's order (FILTER_KEYS), so reasons name them in the chips' order. */
export const inKeyOrder = (fields: FilterKey[]): FilterKey[] =>
  FILTER_KEYS.filter((k) => fields.includes(k));

/**
 * The line under the fields menu when the days limit it: "Last month is
 * GA4's daily totals: some fields can't be filtered, or can't be used
 * together." Null on raw days.
 */
export function fieldsNote(
  rangeName: string,
  days: StatsMeta["days"] | undefined,
  service: string,
): string | null {
  if (days === "totals")
    return `${rangeName} is ${service}'s daily totals: some fields can't be filtered, or can't be used together.`;
  if (days === "mixed")
    return `${rangeName} has raw days and ${service}'s daily totals: some fields work only on some days.`;
  return null;
}

/**
 * What an open filter pop-up stands on: the range and every filter (each
 * field's values in order, "is" or "is not"). When the address changes under
 * an open pop-up (Back, Forward, a typed link), its draft and the numbers it
 * has seen belong to another view, so the pop-up closes. Compare and the
 * chart's step don't change its list, so they are left out.
 */
export function pickerScope(s: AnalyticsSearch, filters: PageFilter[]): string {
  const range = rangeOf(s);
  const days = range === "custom" ? `${s.from ?? ""}..${s.to ?? ""}` : range;
  return JSON.stringify([days, filters.map((f) => [f.field, !!f.not, f.values]), s.pf ?? []]);
}

/**
 * One Apply's changes (Filters' onApply: each changed field, no values to
 * remove it) made to the page's filters, kept in the address's order.
 */
export const applyFilterChanges = (filters: PageFilter[], changes: PageFilter[]): PageFilter[] =>
  changes.reduce((now, c) => setFilter(now, c.field, c.values, c.not), filters);

// ---------------------------------------------------------------------------
// Quick glance
// ---------------------------------------------------------------------------

type GlanceKey =
  | "visitors"
  | "visits"
  | "pageviews"
  | "bounceRate"
  | "avgVisitDuration"
  | "keyEvents"
  | "events";

interface GlanceDef {
  id: GlanceKey;
  label: string;
  better: "up" | "down";
  /** The tile's text. */
  text: (v: number) => string;
  /** The tooltip's and axis's text. */
  axis: (v: number) => string;
}

const exact = valueText;
const rate = (v: number) => `${Number(v.toFixed(1))}%`;

const GLANCE: Record<GlanceKey, GlanceDef> = {
  visitors: { id: "visitors", label: "Visitors", better: "up", text: exact, axis: compactNumber },
  visits: { id: "visits", label: "Visits", better: "up", text: exact, axis: compactNumber },
  pageviews: {
    id: "pageviews",
    label: "Pageviews",
    better: "up",
    text: exact,
    axis: compactNumber,
  },
  bounceRate: {
    id: "bounceRate",
    label: "Bounce rate",
    better: "down",
    text: rate,
    axis: (v) => `${Math.round(v)}%`,
  },
  avgVisitDuration: {
    id: "avgVisitDuration",
    label: "Visit duration",
    better: "up",
    text: duration,
    axis: duration,
  },
  keyEvents: {
    id: "keyEvents",
    label: "Key events",
    better: "up",
    text: exact,
    axis: compactNumber,
  },
  events: { id: "events", label: "Events", better: "up", text: exact, axis: compactNumber },
};

/** A tile whose chart is the over-time answer's (a traffic number). */
export const isGlanceKey = (id: string | undefined) => !!id && Object.hasOwn(GLANCE, id);

/**
 * The tiles: visitors, visits, pageviews, bounce rate and visit duration,
 * then a sixth when the connector has it: key events (GA4), else events.
 * Quick glance takes six at most; the rest (pages per visit, engagement rate,
 * new visitors, revenue) stay in the lists.
 */
export function glanceKeys(n: StatsNumbers | undefined): GlanceKey[] {
  const base: GlanceKey[] = ["visitors", "visits", "pageviews", "bounceRate", "avgVisitDuration"];
  if (typeof n?.keyEvents === "number") return [...base, "keyEvents"];
  if (typeof n?.events === "number") return [...base, "events"];
  return base;
}

function tileText(key: GlanceKey, n: StatsNumbers | undefined): string | null {
  if (!n) return null;
  if (key === "visitors") {
    if (n.visitors !== null) return exact(n.visitors);
    const range = visitorsText(n);
    return range.text === "—" ? null : range.text;
  }
  // Visits of several pages together on saved days: a range.
  if (key === "visits" && n.visits === null) return visitsText(n);
  const v = n[key];
  return typeof v === "number" ? GLANCE[key].text(v) : null;
}

const num = (n: StatsNumbers | undefined, key: GlanceKey) => {
  const v = n?.[key];
  return typeof v === "number" ? v : null;
};

/** A chart point: its exact value, else null (not drawn: the chart never mixes exact and ranged steps). */
const seriesPoint = (time: string, n: StatsNumbers | undefined, key: GlanceKey) => ({
  time,
  value: num(n, key),
});

const STEP_WORDS: Record<string, [string, string]> = {
  hour: ["hour", "hours"],
  day: ["day", "days"],
  week: ["week", "weeks"],
  month: ["month", "months"],
};

/** Whether a step's number is only a range (no exact number): visitors or visits. */
const ranged = (n: StatsNumbers | undefined, key: "visitors" | "visits") =>
  !!n &&
  n[key] === null &&
  typeof n[key === "visitors" ? "visitorsAtLeast" : "visitsAtLeast"] === "number";

/**
 * The chart's one sentence when some visitors (or visits) steps have no exact
 * number (the source couldn't give its own number for them): those steps are
 * not drawn. "Visitors for 15 days aren't shown: there's no exact count for
 * them." Steps of the compared period count too ("… 2 weeks and 8 earlier
 * weeks …"). Null when every step is exact.
 */
export function rangeStepsNote(
  overTime: OverTimeAnswer | undefined,
  key: "visitors" | "visits" = "visitors",
  /** Count the compared steps too (false: the grey line is another tool's, its gaps unexplained). */
  earlier = true,
): string | null {
  const points = overTime?.points ?? [];
  const now = points.filter((p) => ranged(p.current, key)).length;
  const before = earlier ? points.filter((p) => ranged(p.previous, key)).length : 0;
  if ((!now && !before) || !overTime) return null;
  const [one, many] = STEP_WORDS[overTime.step] ?? ["step", "steps"];
  const word = (n: number) => (n === 1 ? one : many);
  const what = [
    now ? `${now} ${word(now)}` : "",
    before ? `${before} earlier ${word(before)}` : "",
  ].filter(Boolean);
  return `${key === "visits" ? "Visits" : "Visitors"} for ${what.join(" and ")} ${now + before === 1 ? "isn't" : "aren't"} shown: there's no exact count for them.`;
}

/** The start of the API's note for a compared period before the connector's first day. */
export const NO_EARLIER_DATA = "No data before ";

/**
 * "No data before 2 Oct 2025 to compare with.": the compared period is wholly
 * before the connector's first day of data, so it has nothing to compare
 * (its tiles say "vs —"). Null otherwise.
 */
export function noEarlierNote(a: Pick<OverviewAnswer, "meta"> | undefined): string | null {
  if (!a?.meta.previous?.noData) return null;
  return (
    a.meta.notes?.find((n) => n.startsWith(NO_EARLIER_DATA)) ??
    "No data before this range to compare with."
  );
}

/** Bounce rate and visit duration of a page group on GA4: its page rows have neither. */
export const PER_PAGE_HINT = "GA4 doesn't report this per page";

/** How the API's reason for a page group too large to ask GA4 starts (packages/sync GROUP_TOO_LARGE). */
const TOO_LARGE = "GA4 can't count visitors for a group this large";
/** How the API's note on a page group's visitors per GA4 day starts (packages/stats groupDaysNote). */
const GROUP_DAYS = "GA4 page-group visitors are counted per GA4 day";

/**
 * "GA4 can't count visitors for a group this large (over about 4,000 listed
 * pages).": the page group's filter is too long for one GA4 question, so its
 * visitors and visits have no exact number and no range is shown. Null otherwise.
 */
export function groupTooLarge(meta: Pick<StatsMeta, "notes"> | undefined): string | null {
  const n = meta?.notes?.find((x) => x.includes(TOO_LARGE));
  if (!n) return null;
  const at = n.indexOf(TOO_LARGE);
  const end = n.indexOf(")", at);
  return `${n.slice(at, end > at ? end + 1 : undefined)}.`;
}

/** "GA4 page-group visitors are counted per GA4 day (New York time).", when the answer says so. */
export const groupDaysNote = (...metas: (Pick<StatsMeta, "notes"> | undefined)[]) =>
  metas.flatMap((m) => m?.notes ?? []).find((n) => n.startsWith(GROUP_DAYS)) ?? null;

/**
 * "Visitors cover GA4's whole days (New York time), as GA4 couldn't count
 * your exact hours just now.": the API counted visitors as the property's
 * whole days (its own time zone, named in the note), when the answer says so.
 */
export const wholeDaysNote = (...metas: (Pick<StatsMeta, "notes"> | undefined)[]) =>
  metas
    .flatMap((m) => m?.notes ?? [])
    .find((n) => /^(Visitors|Visits)\b.* GA4's whole days \(/.test(n)) ?? null;

/**
 * The chart's text when the selected number draws nothing. "No visits …"
 * (`fallback`) only when the range has no page views either: steps without
 * a number are "not available", and a number that is 0 while page views
 * exist says only that number is none ("No events in this range.").
 */
export function glanceEmptyText(
  metric: Pick<QuickGlanceMetric, "label" | "current"> | undefined,
  pageviews: number | null | undefined,
  fallback: string,
): string {
  if (!metric?.current.length) return fallback;
  const name = metric.label.toLowerCase();
  if (metric.current.some((p) => p.value === null))
    return `Exact ${name} ${name.endsWith("s") ? "aren't" : "isn't"} available for this range.`;
  if ((pageviews ?? 0) > 0) return `No ${name} in this range.`;
  return fallback;
}

/** Whether visitors is a range (totals days), so the page says why. */
export const visitorsEstimated = (n: StatsNumbers | undefined) =>
  !!n && n.visitors === null && typeof n.visitorsAtLeast === "number";

/** Whether visits is a range (rows of several matching pages added up), so the page says why. */
export const visitsEstimated = (n: StatsNumbers | undefined) =>
  !!n && n.visits === null && typeof n.visitsAtLeast === "number";

/**
 * The Quick glance metrics from the overview and the chart's answer. With
 * compare Nothing (or a compared period the API couldn't answer) there is no
 * earlier value, chip or dashed line.
 */
export function glanceMetrics(
  overview: OverviewAnswer,
  overTime: OverTimeAnswer | undefined,
  compare: Compare,
  {
    tooLarge = false,
    perPageHint = false,
  }: {
    /** GA4 can't count this group's visitors (groupTooLarge): visitors and visits say "—", no range. */
    tooLarge?: boolean;
    /** A page group on GA4: bounce rate and visit duration say why they are "—". */
    perPageHint?: boolean;
  } = {},
): QuickGlanceMetric[] {
  const earlierOn = compare !== "none" && !!overview.previous;
  const tool = isToolCompare(compare);
  const points = overTime?.points ?? [];
  // A page group's long range, or its chart's weeks and months, GA4 counted
  // a little earlier: the visitors and visits tiles' tooltip says when (the
  // older count; nothing under the chart).
  const countedAt = [overview.meta.countedAt, overTime?.meta.countedAt]
    .filter((at): at is string => !!at)
    .sort()[0];
  const counted = countedAt ? countedTip(countedAt, overview.meta.timeZone) : null;
  // A period whose numbers are not in yet (all null) keeps the tiles the
  // compared period has: its key events tile is "— vs 87", not gone.
  const keys = glanceKeys(overview.current);
  const step = overTime?.step ?? "day";
  // A step where two time zones' days meet: its exact span, or why it is blank.
  const stepNote = (seam: Seam | undefined, value: number | null) =>
    seam ? seamText(seam, step, value !== null) : null;
  // A blank day, week or month a left-out part cuts: the page's own words for it.
  const gone = step === "hour" ? [] : (overTime?.meta.unavailable ?? []);
  const leftOut = (i: number) => {
    const first = points[i]?.time.slice(0, 10) ?? "";
    const next = points[i + 1]?.time.slice(0, 10);
    const last = next ? addDays(next, -1) : (overTime?.meta.range.end ?? first);
    return gone.find((u) => u.start <= last && u.end >= first)?.reason ?? null;
  };
  const before = earlierOn ? glanceKeys(overview.previous) : keys;
  return (before.length > keys.length ? before : keys).map((key) => {
    const def = GLANCE[key];
    const none = tooLarge && (key === "visitors" || key === "visits");
    const value = none ? null : tileText(key, overview.current);
    const change = overview.change?.[key];
    // A number that is only a range is never compared with an exact one (or
    // another range): no chip, and "vs —" (nothing with another tool).
    const inexact = (n: StatsNumbers | undefined) =>
      (key === "visitors" || key === "visits") && ranged(n, key);
    const either = none || inexact(overview.current) || inexact(overview.previous);
    const hint =
      perPageHint && value === null && (key === "bounceRate" || key === "avgVisitDuration");
    const stepsCounted = counted && value !== null && (key === "visitors" || key === "visits");
    return {
      id: key,
      label: def.label,
      ...(hint ? { sub: PER_PAGE_HINT } : {}),
      ...(stepsCounted ? { note: counted, countedAt } : {}),
      value,
      // Another tool's count it doesn't give (not the same window, not all
      // of it): nothing at all, never "vs —".
      earlier: earlierOn
        ? ((either ? null : tileText(key, overview.previous)) ?? (tool ? null : "—"))
        : null,
      change: earlierOn && value !== null && !either ? (change ?? null) : null,
      better: def.better,
      // A step still going on (today, this hour): drawn dotted, "In progress".
      current: points.map((p, i) => {
        const point = seriesPoint(p.time, p.current, key);
        const note = stepNote(p.seam, point.value) ?? (point.value === null ? leftOut(i) : null);
        const fresh = p.incomplete && point.value !== null;
        return note || fresh
          ? { ...point, ...(note ? { note } : {}), ...(fresh ? { fresh: true } : {}) }
          : point;
      }),
      earlierSeries:
        compare === "none"
          ? []
          : points.map((p) => {
              const point = seriesPoint(p.previousTime ?? p.time, p.previous, key);
              // Another tool counted over the same instants as a step where
              // two time zones meet: the same line, said once for both.
              const note = stepNote(p.previousSeam ?? (tool ? p.seam : undefined), point.value);
              return note ? { ...point, note } : point;
            }),
      formatValue: def.axis === compactNumber ? exact : def.axis,
      formatAxis: def.axis,
      freshLabel: IN_PROGRESS,
    };
  });
}

const COMPARE_TEXT: Record<CompareKey, string> = {
  previous: "vs the period before",
  year: "vs the same days last year",
  none: "",
};

/**
 * The line on the right of Quick glance's title: "Last 30 days vs the period
 * before", or "Last 30 days vs Umami" compared with another tool (`tool`, its label).
 */
export const periodLine = (rangeName: string, compare: Compare, tool?: string) =>
  [
    rangeName,
    compare in COMPARE_TEXT ? COMPARE_TEXT[compare as CompareKey] : `vs ${tool ?? "another tool"}`,
  ]
    .filter(Boolean)
    .join(" ");

/** The legend's name for the dashed line: the period, or the other tool's label. */
export const earlierLabel = (compare: Compare, tool?: string) =>
  compare === "year"
    ? "Same days last year"
    : compare === "previous" || compare === "none"
      ? "Period before"
      : (tool ?? "Other tool");
