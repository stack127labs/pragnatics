// Which connectors the page shows, which tiles each network gives, and the address to the API.
import {
  type AnalyticsSearch,
  addFilters,
  compareOf,
  customError,
  type PageFilter,
  PRESET,
  rangeOf,
  withoutEmpty,
} from "../analytics.ts";
import type { AdType, ConnectorType } from "../api.ts";
import type { DatePreset } from "../date-range.ts";
import type { AdsMetricId } from "./types.ts";

// ---------------------------------------------------------------------------
// Which connectors the page shows
// ---------------------------------------------------------------------------

/** "all": every ad connector of the project; else this connector alone. */
export type AdsView = { all: true } | { all: false; connectorId: string };

export const viewOf = (s: AnalyticsSearch, connectorId: string): AdsView =>
  s.ads === "all" ? { all: true } : { all: false, connectorId };

/**
 * Whether the project's ad connectors can be shown together: they must share
 * one currency (the API never converts). `currencies` are each connector's
 * currency in the range (null: none stored yet, which can go with any).
 * Null when they can; else the reason, in plain words.
 */
export function combinedBlocked(currencies: (string | null)[]): string | null {
  const known = [...new Set(currencies.filter((c): c is string => !!c))];
  return known.length > 1
    ? `They use different currencies (${known.join(", ")}), so they can't be added up.`
    : null;
}

/**
 * The page's "Show" menu: this project's ad connectors by name, then all of
 * them together (greyed with the reason when their currencies differ).
 */
export function viewOptions(
  connectors: { id: string; name: string }[],
  blocked: string | null,
): { value: string; label: string; disabled?: boolean; reason?: string }[] {
  return [
    ...connectors.map((c) => ({ value: c.id, label: c.name })),
    {
      value: ALL,
      label: "All ad networks",
      ...(blocked ? { disabled: true, reason: blocked } : {}),
    },
  ];
}

export const ALL = "all";

/** Which numbers each network gives per day (packages/connectors, each client's `numbers`). */
export const GIVES: Record<AdType, { impressions: boolean; clicks: boolean; pageviews: boolean }> =
  {
    adsense: { impressions: true, clicks: true, pageviews: true },
    mediavine: { impressions: true, clicks: false, pageviews: true },
    ezoic: { impressions: true, clicks: false, pageviews: true },
    raptive: { impressions: false, clicks: false, pageviews: true },
    gam: { impressions: true, clicks: true, pageviews: false },
    mgid: { impressions: false, clicks: false, pageviews: true },
    sovrn: { impressions: true, clicks: false, pageviews: false },
    freestar: { impressions: true, clicks: false, pageviews: true },
  };

/**
 * The tiles the page shows, the same for every range so a tile never moves:
 * RPM and Network pageviews when a network in view gives pageviews (not Ad
 * Manager or Sovrn), Impressions when one gives them (not Raptive or MGID),
 * Clicks when one gives them (AdSense, Ad Manager). With no type known, all
 * but Clicks.
 */
export function tileIds(types: readonly (ConnectorType | string)[]): AdsMetricId[] {
  const gives = (n: "impressions" | "clicks" | "pageviews") =>
    types.some((t) => GIVES[t as AdType]?.[n] ?? false);
  const all = !types.length;
  const ids: AdsMetricId[] = ["revenue"];
  if (all || gives("pageviews")) ids.push("rpm");
  ids.push("pragnaticsRpm");
  if (all || gives("pageviews")) ids.push("networkPageviews");
  if (all || gives("impressions")) ids.push("impressions");
  if (gives("clicks")) ids.push("clicks");
  return ids;
}

// ---------------------------------------------------------------------------
// The address to the API
// ---------------------------------------------------------------------------

/**
 * The presets the picker offers. No Today or Yesterday: the networks give
 * whole days only after they end, so presets end at their newest day.
 */
export const ADS_PRESETS: DatePreset[] = ["7d", "30d", "90d", "month", "last-month", "year", "all"];

/** Ad answers can be filtered only by page group: the group filters from the address. */
export const adsFilters = (filters: PageFilter[]): PageFilter[] =>
  withoutEmpty(filters).filter((f) => f.field === "group");

/**
 * The query of an ads call: the connector (none: every ad connector), the
 * range (a preset, which the API ends at the newest day, or custom days),
 * the compared period (`compare`: totals only), the page group filters
 * (`filters`; ads/page takes none), then the route's own keys. Null while
 * custom days aren't complete.
 */
export function adsParams(
  s: AnalyticsSearch,
  view: AdsView,
  extra: Record<string, string> = {},
  { compare = false, filters = [] }: { compare?: boolean; filters?: PageFilter[] } = {},
): URLSearchParams | null {
  if (customError(s)) return null;
  const range = rangeOf(s);
  const p = new URLSearchParams();
  if (!view.all) p.set("connector", view.connectorId);
  if (range === "custom") {
    p.set("from", s.from as string);
    p.set("to", s.to as string);
  } else p.set("range", PRESET[range]);
  if (compare) {
    const c = compareOf(s);
    if (c !== "none") p.set("compare", c);
  }
  addFilters(p, adsFilters(filters));
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

/** The page asked for in the address (the page view), or null for the site. */
export const pageOf = (s: AnalyticsSearch): string | null => s.page?.[0] || null;

/** The address showing one page (`?page=KEY`), or the site again (null). */
export function withPage(s: AnalyticsSearch, page: string | null): AnalyticsSearch {
  const next: AnalyticsSearch = { ...s };
  delete next.page;
  delete next.not_page;
  if (page) next.page = [page];
  return next;
}

/** The address showing every ad connector together, or this one alone. */
export function withAll(s: AnalyticsSearch, all: boolean): AnalyticsSearch {
  const next: AnalyticsSearch = { ...s };
  if (all) next.ads = "all";
  else delete next.ads;
  return next;
}

/**
 * The address for another ad connector's page: the time frame stays, the
 * page view and "all" go (that page shows its own connector).
 */
export function forConnector(s: AnalyticsSearch): AnalyticsSearch {
  return withAll(withPage(s, null), false);
}
