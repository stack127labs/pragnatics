// The Pages table's columns: the choices, the defaults and what is saved in this browser.
import type { AdType } from "../api.ts";
import { isAveraged, metricTitle } from "./metric-text.ts";
import type { AdsMetricMeta, AdsMetricUnit } from "./types.ts";
import { GIVES } from "./view.ts";

// The Pages table's columns --------------------------------------------------

/** A Pages column: a base number or a metric key. */
export interface PageColumn {
  id: string;
  label: string;
  /** The whole name (and what it means), for the heading's title and screen readers. */
  title: string;
  /** Its name in the Columns menu. */
  menuLabel: string;
  /** One of the networks' other numbers (meta.metrics), not a main one. */
  metric?: boolean;
  unit: AdsMetricUnit;
  /** The API's sort key (ads/pages `sort`), or null when it can't sort by it. */
  sort: string | null;
  /** Fixed width in px, so headings (sort buttons) never move with the rows. */
  width: number;
  /** A metric that adds up (counts and money): "≥" on a page some days left out. */
  sum?: boolean;
}

/**
 * A page number's column width: room for "$12,345.67", "1,234,567",
 * "100.00%", and for a one-word heading like "VIEWABILITY" with its sort arrow.
 */
const METRIC_WIDTH = 112;

/** The base columns (not in meta.metrics), in the chooser's order. Revenue is always there. */
export const BASE_COLUMNS: (PageColumn & { needs?: "clicks" })[] = [
  {
    id: "revenue",
    label: "Revenue",
    title: "Revenue",
    menuLabel: "Revenue",
    unit: "money",
    sort: "revenue",
    width: 104,
  },
  {
    id: "rpm",
    label: "RPM",
    title: "RPM: revenue per 1,000 of the network's pageviews",
    menuLabel: "RPM",
    unit: "money",
    sort: "rpm",
    width: 92,
  },
  {
    id: "pragnaticsRpm",
    label: "Prag. RPM",
    title: "Pragnatics RPM: revenue per 1,000 of your site's own pageviews",
    menuLabel: "Pragnatics RPM",
    unit: "money",
    sort: null,
    width: 92,
  },
  {
    id: "pageviews",
    label: "Pageviews",
    title: "Your site's pageviews",
    menuLabel: "Your site's pageviews",
    unit: "count",
    sort: null,
    width: 104,
  },
  {
    id: "networkPageviews",
    label: "Network views",
    title: "Network pageviews: the pageviews the ad network counted",
    menuLabel: "Network pageviews",
    unit: "count",
    sort: "networkPageviews",
    width: 104,
  },
  {
    id: "impressions",
    label: "Impr.",
    title: "Impressions",
    menuLabel: "Impressions",
    unit: "count",
    sort: "impressions",
    width: 104,
  },
  {
    id: "clicks",
    label: "Clicks",
    title: "Clicks",
    menuLabel: "Clicks",
    unit: "count",
    sort: null,
    width: 104,
    needs: "clicks",
  },
];

/** The column that is always there. */
export const FIXED_COLUMN = "revenue";

/**
 * Every column the Pages table can show for these networks and metrics: the
 * base ones (Clicks only when a network in view gives them), then each page
 * metric (meta.metrics of ads/pages), sortable by its key.
 */
export function pageColumnOptions(
  metrics: AdsMetricMeta[],
  types: readonly string[],
): PageColumn[] {
  const clicks = types.some((t) => GIVES[t as AdType]?.clicks ?? false);
  return [
    ...BASE_COLUMNS.filter((c) => c.needs !== "clicks" || clicks).map(({ needs: _, ...c }) => c),
    ...metrics.map(
      (m): PageColumn => ({
        id: m.key,
        label: m.label,
        title: metricTitle(m),
        menuLabel: isAveraged(m) ? `${m.label} · avg` : m.label,
        metric: true,
        unit: m.unit,
        sort: m.key,
        width: METRIC_WIDTH,
        sum: m.combine === "sum",
      }),
    ),
  ];
}

/**
 * The columns a network starts with: the base ones it gives on pages, and
 * its most useful page metrics, each the first of its choices the answer has
 * (Mediavine: CPM, or its own Auction CPM when pages have no CPM).
 */
const DEFAULT_COLUMNS: Record<string, (string | string[])[]> = {
  adsense: ["rpm", "pragnaticsRpm", "pageviews", "impressions", "cpm", "viewability", "fill_rate"],
  mediavine: [
    "rpm",
    "pragnaticsRpm",
    "pageviews",
    ["cpm", "auction_cpm"],
    "viewability",
    "paid_fill_rate",
  ],
  ezoic: ["rpm", "pragnaticsRpm", "pageviews", "session_rpm", "impressions_per_pageview"],
  raptive: ["rpm", "pragnaticsRpm", "pageviews", "cpm", "viewability"],
  freestar: ["pragnaticsRpm", "pageviews", "impressions", "cpm"],
};
const DEFAULT_BASE = ["rpm", "pragnaticsRpm", "pageviews", "impressions"];
/** A network without its own set: the base ones and its first few page rates. */
const DEFAULT_RATES = 2;

/**
 * The columns these networks start with. With `options` (the columns the
 * answer offers), each choice is the first one the answer has, a network
 * without its own set gets its first page rates (meta.metrics), and a column
 * the answer lacks is left out; without them (no answer yet), each choice's
 * first.
 */
export function defaultPageColumns(types: readonly string[], options?: PageColumn[]): string[] {
  const has = (id: string) => !options || options.some((c) => c.id === id);
  const lists = types.map((t): string[] => {
    const set = DEFAULT_COLUMNS[t];
    if (!set) {
      const rates = (options ?? [])
        .filter((c) => c.metric && !c.sum)
        .slice(0, DEFAULT_RATES)
        .map((c) => c.id);
      return [...DEFAULT_BASE, ...rates];
    }
    return set.flatMap((choice) => {
      const ids = typeof choice === "string" ? [choice] : choice;
      const first = ids.find(has) ?? (options ? undefined : ids[0]);
      return first ? [first] : [];
    });
  });
  const all = lists.length ? lists.flat() : DEFAULT_BASE;
  return [FIXED_COLUMN, ...new Set(all.filter((id) => id === FIXED_COLUMN || has(id)))];
}

/**
 * The columns shown, in the chooser's order (so a column never jumps when
 * another is added): Revenue, then the picked ones that `options` has.
 */
export function shownPageColumns(picked: readonly string[], options: PageColumn[]): PageColumn[] {
  const want = new Set([FIXED_COLUMN, ...picked]);
  return options.filter((c) => want.has(c.id));
}

/** A column picked or put back in the chooser. */
export function togglePageColumn(picked: readonly string[], id: string, on: boolean): string[] {
  if (id === FIXED_COLUMN) return [...picked];
  const rest = picked.filter((x) => x !== id);
  return on ? [...rest, id] : rest;
}

/** The viewer's picked columns per set of networks, in this browser. */
export const COLUMNS_KEY = "pragnatics-ads-page-columns";

type Store = Pick<Storage, "getItem" | "setItem">;

function localStore(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The networks in view as the saved choice's key: "adsense", "adsense+mediavine". */
export const columnsKeyOf = (types: readonly string[]) => [...new Set(types)].sort().join("+");

function readAll(store: Store | null): Record<string, string[]> {
  try {
    const text = store?.getItem(COLUMNS_KEY);
    const all = text ? JSON.parse(text) : {};
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
}

/** The viewer's columns for these networks, or null when they never picked any. */
export function savedPageColumns(types: readonly string[], store = localStore()): string[] | null {
  const saved = readAll(store)[columnsKeyOf(types)];
  return Array.isArray(saved) && saved.every((x) => typeof x === "string")
    ? [FIXED_COLUMN, ...saved.filter((x) => x !== FIXED_COLUMN)]
    : null;
}

/** The viewer's columns for these networks, or their defaults (from `options` when given). */
export function readPageColumns(
  types: readonly string[],
  store = localStore(),
  options?: PageColumn[],
): string[] {
  return savedPageColumns(types, store) ?? defaultPageColumns(types, options);
}

/** Keeps the viewer's columns for these networks (nothing happens when storage refuses). */
export function savePageColumns(
  types: readonly string[],
  picked: readonly string[],
  store = localStore(),
): void {
  try {
    const all = readAll(store);
    all[columnsKeyOf(types)] = picked.filter((x) => x !== FIXED_COLUMN);
    store?.setItem(COLUMNS_KEY, JSON.stringify(all));
  } catch {
    // Not kept: the table still shows the columns until the page is left.
  }
}
