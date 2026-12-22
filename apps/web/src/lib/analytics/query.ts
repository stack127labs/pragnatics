// The page filters in the address and the API queries built from the address.

import { queryOptions } from "@tanstack/react-query";
import { type AnalyticsSearch, FILTER_KEYS, type FilterKey, notKey } from "../analytics-search.ts";
import { api } from "../api.ts";
import { formatMetricFilter, metricFiltersOf } from "../metric-filters.ts";
import type { CapabilitiesAnswer } from "./answers.ts";
import { compareOf } from "./compare.ts";
import { customError, PRESET, rangeOf } from "./range.ts";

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
