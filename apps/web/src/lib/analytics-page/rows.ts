// The lists' rows: which number a list shows, what its shares are of, its API query, row names, links and the filter a row sets.
import {
  type ConnectorCapabilities,
  type FilterKey,
  type OverviewAnswer,
  rowName,
  type StatsMeta,
} from "../analytics.ts";
import { type CardDef, FIELD_LABEL, type ListTab } from "./cards.ts";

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
