// The shared report cards' plain rules (components/report/): what the Page
// report and a page group's page both show, in the same order and look.
//
//   - Source labels: which connector a number block comes from ("Umami",
//     "GA4", "Pragnatics tag"; "Google", "Bing", "Google + Bing"; the ad
//     network, or "3 networks").
//   - Quick glance's rows: six tiles in one row; with Revenue and RPM, two
//     rows of four. The tiles' numbers and sources come from `cards/glance`
//     (lib/cards.ts).
//   - A group's chips under its name: its pages and Google's index answers.
//   - A group's revenue as the Revenue section's block (tiles, then a bar by network).
//
// No React here, so it is easy to test.

import { type AdsTotalsAnswer, AT_LEAST_PAGES, money, moneyAxis } from "./ads-page.ts";
import {
  type AnalyticsSearch,
  analyticsTools,
  type CompareTool,
  fullNumber,
  sourceOf,
  toolCompare,
} from "./analytics.ts";
import type { ConnectorType } from "./api.ts";
import {
  type BingMeta,
  noDataText as bingNoData,
  NO_WEEK_FILTERED,
  weeksText,
} from "./bing-page.ts";
import { shortServiceName } from "./connector-name.ts";
import { isAnalytics } from "./connectors.ts";
import { currenciesNote, type HealthAnswer } from "./group-dashboard.ts";
import {
  type CurrencyRevenue,
  percentText,
  REVENUE_ID,
  RPM_APART_NOTE,
  RPM_ID,
  type StatusChip,
} from "./page-report.ts";
import { CAN_STILL_CHANGE, type QuickGlanceMetric } from "./quick-glance.ts";

// ---------------------------------------------------------------------------
// Source labels
// ---------------------------------------------------------------------------

/** The website analytics connector's label: "Umami", "GA4", "Pragnatics tag". */
export function analyticsSource(type: ConnectorType | null | undefined): string | null {
  if (!type) return null;
  if (type === "pragnatics") return "Pragnatics tag";
  return shortServiceName(type);
}

/**
 * The Source menu of a page with analytics numbers (Traffic, the page
 * groups, the Page report): the project's analytics tools, each named as its
 * tiles name it, and `tool`, the one the numbers come from (the address's
 * `source`, else the primary). Undefined without analytics tools.
 */
export function sourceMenu<
  C extends { id: string; type: ConnectorType; name: string; primary?: boolean },
>(
  connectors: readonly C[],
  search: Pick<AnalyticsSearch, "source">,
): { tool: C | undefined; sources?: { tools: CompareTool[]; value: string; primaryId?: string } } {
  const tools = connectors.filter((c) => isAnalytics(c.type));
  const tool = sourceOf(search, tools);
  if (!tool) return { tool };
  return {
    tool,
    sources: {
      tools: analyticsTools(tools, (type) => analyticsSource(type as ConnectorType) ?? type),
      value: toolCompare(tool.id),
      primaryId: tools.find((c) => c.primary)?.id,
    },
  };
}

/** The search engines' label: "Google", "Bing", "Google + Bing", or null with neither. */
export function searchSource(google: boolean, bing: boolean): string | null {
  return google && bing ? "Google + Bing" : google ? "Google" : bing ? "Bing" : null;
}

/** The ad networks' label: the one network ("Mediavine"), or "3 networks"; null with none. */
export function revenueSource(types: readonly ConnectorType[]): string | null {
  const kinds = [...new Set(types)];
  if (types.length === 0) return null;
  if (types.length === 1 && kinds[0]) return shortServiceName(kinds[0]);
  return `${types.length} networks`;
}

// ---------------------------------------------------------------------------
// The Bing search card
// ---------------------------------------------------------------------------

/** The Bing card's quiet line: whole weeks, and why a term may be "≥". */
export const BING_CARD_NOTE =
  "Bing counts whole weeks (Friday to Thursday) and lists terms for its top pages only: ≥ may be higher.";

/**
 * The Bing card's date label and empty line. A page or group's Bing numbers
 * are whole Friday to Thursday weeks only, so the label is those weeks'
 * days, not the range's ("30 Oct – 26 Nov"); with no whole week in the
 * range, the card says so instead of numbers.
 */
export function bingCardText(meta: BingMeta | undefined): {
  days: string | null;
  empty: string | null;
} {
  const none = bingNoData(meta);
  if (none || !meta) return { days: null, empty: none };
  if (meta.weeks.count === 0) return { days: null, empty: NO_WEEK_FILTERED };
  return { days: weeksText(meta.weeks, false), empty: null };
}

// ---------------------------------------------------------------------------
// Quick glance: the fixed tiles
// ---------------------------------------------------------------------------

/** How many tiles each row holds: six in one row; with Revenue and RPM, two rows of four. */
export const reportTileRows = (count: number): number[] | undefined =>
  count > 6 ? [4, count - 4] : undefined;

/** The tiles a report will show, known before any number: for the loading placeholder. */
export const reportTileCount = (hasAds: boolean) => (hasAds ? 8 : 6);

// ---------------------------------------------------------------------------
// A group's chips
// ---------------------------------------------------------------------------

/**
 * The chips under a group's name: how many pages it has, then what Google
 * answered for them ("312 indexed in Google", and the pages it doesn't
 * index, amber). None for what isn't known yet (no page inspected): no guesses.
 */
export function groupChips(pages: number | null, health: HealthAnswer | undefined): StatusChip[] {
  const chips: StatusChip[] = [];
  if (pages !== null)
    chips.push({
      id: "pages",
      label: `${fullNumber(pages)} ${pages === 1 ? "page" : "pages"}`,
      tone: "neutral",
    });
  const g = health?.google;
  // Only once Google has answered for some pages: "0 indexed" of pages it
  // was never asked about would read as a problem.
  if (g && g.indexed + g.notIndexed > 0) {
    const inspected = g.indexed + g.notIndexed;
    // Most pages never inspected: "0 indexed in Google" would read as a
    // problem, so say how many Google was asked about instead.
    chips.push({
      id: "google-indexed",
      label:
        g.notInspected > inspected
          ? `${fullNumber(inspected)} of ${fullNumber(inspected + g.notInspected)} checked in Google`
          : `${fullNumber(g.indexed)} indexed in Google`,
      tone: g.notIndexed === 0 && g.notInspected === 0 ? "good" : "neutral",
      section: "indexing",
    });
    if (g.notIndexed > 0)
      chips.push({
        id: "google-not-indexed",
        label: `${fullNumber(g.notIndexed)} not indexed`,
        tone: "warn",
        section: "indexing",
      });
  }
  return chips;
}

// ---------------------------------------------------------------------------
// A group's revenue
// ---------------------------------------------------------------------------

/** One currency's revenue as the Revenue section shows it: tiles, then a bar by network. */
export interface RevenueBlock {
  currency: string | null;
  /** Each tile: its label, its number and, in a tooltip by the label, what it is. */
  tiles: { id: string; label: string; value: string; tip?: string }[];
  /**
   * Each network's part of the revenue, biggest first; `rpm` (its own, as
   * text) only when the networks' RPMs can't be one number.
   */
  networks: { id: string; name: string; revenue: number; atLeast?: boolean; rpm?: string }[];
  /** The total of `networks` (the bar's whole). */
  total: number;
  /** The revenue is a lowest count ("≥"): the Revenue tile's tooltip says why. */
  atLeast: boolean;
}

/** RPM's tooltip: what it is. */
export const RPM_TIP = "Revenue per 1,000 page views.";

/** RPM's tooltip when it is the networks' own: of the pages they reported, not every page. */
export const NETWORK_RPM = "Revenue per 1,000 views the ad networks reported.";

/**
 * Page views' tooltip: the views of the revenue's days (by the bar), which
 * can end days before Quick glance's Pageviews.
 */
export const VIEWS_DAYS = "Page views on the same days as the revenue.";

/** "≥$19.19": a number of a block whose revenue is at least this. */
const atLeastText = (on: boolean | undefined, text: string | null) =>
  text === null ? "—" : on ? `≥${text}` : text;

/**
 * The Page report's revenue (revenueByCurrency) as blocks, one per currency:
 * Revenue, RPM, Page views and Share of site, then each network's part.
 */
export function pageRevenueBlocks(groups: readonly CurrencyRevenue[]): RevenueBlock[] {
  return groups.map((g) => ({
    currency: g.currency,
    tiles: [
      {
        id: "revenue",
        label: groups.length > 1 ? `Revenue in ${g.currency ?? "unknown currency"}` : "Revenue",
        value: atLeastText(g.atLeast, money(g.revenue, g.currency)),
        ...(g.atLeast ? { tip: AT_LEAST_PAGES } : {}),
      },
      {
        id: "rpm",
        label: "RPM",
        value: atLeastText(g.atLeast, money(g.rpm, g.currency)),
        tip: g.rpmApart ? RPM_APART_NOTE : RPM_TIP,
      },
      {
        id: "views",
        label: "Page views",
        value: g.views === null ? "—" : fullNumber(g.views),
        // The networks report days late: these are the revenue's days, not
        // the whole range Quick glance's Pageviews covers.
        tip: VIEWS_DAYS,
      },
      {
        id: "share",
        label: "Share of site",
        value: atLeastText(g.atLeast, percentText(g.share)),
        tip: "This page's part of the site's revenue.",
      },
    ],
    networks: g.networks.map((n) => ({
      id: n.id,
      name: n.name,
      revenue: n.revenue,
      ...(n.atLeast ? { atLeast: true } : {}),
      ...(g.rpmApart ? { rpm: money(n.rpm, g.currency) ?? "—" } : {}),
    })),
    total: g.revenue,
    atLeast: !!g.atLeast,
  }));
}

/**
 * A group's revenue (`ads/totals` with `group=ID`) as one block: Revenue,
 * RPM (per 1,000 of the group's own views when known, else the networks')
 * and Page views, then each network's part. Null before the answer, with no
 * revenue, and when the networks' currencies differ (never added up).
 */
export function groupRevenueBlock(
  a: AdsTotalsAnswer | undefined,
  names: ReadonlyMap<string, string>,
): RevenueBlock | null {
  const t = a?.totals;
  if (!a || !t || t.revenue === null || a.currency === null) return null;
  const currency = a.currency;
  const atLeast = !!t.atLeast;
  const ge = (s: string | null) => atLeastText(atLeast, s);
  const own = t.pragnaticsRpm !== null;
  const rpm = own ? t.pragnaticsRpm : t.rpm;
  const networks = a.connectors
    .flatMap((c) => {
      const revenue = c.totals?.revenue;
      if (revenue === null || revenue === undefined) return [];
      const id = c.id;
      return [
        {
          id,
          name: names.get(id) ?? c.name ?? "Ad network",
          revenue: Number(revenue),
          // A network that left pages out: its part is "≥" too.
          ...(c.totals?.atLeast ? { atLeast: true } : {}),
        },
      ];
    })
    .sort((x, y) => y.revenue - x.revenue);
  return {
    currency,
    tiles: [
      {
        id: "revenue",
        label: "Revenue",
        value: ge(money(t.revenue, currency)),
        ...(atLeast ? { tip: AT_LEAST_PAGES } : {}),
      },
      {
        id: "rpm",
        label: "RPM",
        // The networks' own RPM is of the pages they reported: missing
        // revenue and missing views move it either way, so never "≥".
        value: rpm === null ? "—" : own ? ge(money(rpm, currency)) : (money(rpm, currency) ?? "—"),
        tip: own ? RPM_TIP : NETWORK_RPM,
      },
      {
        id: "views",
        label: "Page views",
        value: t.pageviews === null ? "—" : fullNumber(t.pageviews),
        tip: VIEWS_DAYS,
      },
    ],
    networks,
    total: networks.reduce((n, x) => n + x.revenue, 0),
    atLeast,
  };
}

/**
 * A group's Revenue and RPM tiles for Quick glance, from the same answer:
 * the totals and a series by day (the networks report per day). RPM is per
 * 1,000 of the group's own views when known, else the networks'. In several
 * currencies there is no number ("—" with why): revenue is never added
 * across them. No change from the period before, as on the Page report.
 */
export function groupRevenueTiles(a: AdsTotalsAnswer | undefined): QuickGlanceMetric[] {
  const t = a?.totals ?? null;
  const mixed = !!a && currenciesNote(a.connectors.map((c) => c.currency)) !== null;
  const currency = a?.currency ?? null;
  const ge = (s: string | null) => (s !== null && t?.atLeast ? `≥${s}` : s);
  const own = t?.pragnaticsRpm !== null && t?.pragnaticsRpm !== undefined;
  // Only Pragnatics' RPM (revenue over the site's own views) is a lower bound
  // with incomplete revenue; the networks' own moves either way.
  const rpmText = (s: string | null) => (own ? ge(s) : s);
  const rpm = t ? (own ? t.pragnaticsRpm : t.rpm) : null;
  const days = currency !== null ? (a?.days ?? []) : [];
  const common = {
    earlier: null,
    change: null,
    better: "up" as const,
    earlierSeries: [],
    formatValue: (v: number) => money(v, currency) ?? "—",
    formatAxis: (v: number) => moneyAxis(v, currency),
    step: "day" as const,
    freshLabel: CAN_STILL_CHANGE,
    ...(mixed ? { note: "The ad networks use different currencies." } : {}),
  };
  return [
    {
      id: REVENUE_ID,
      label: "Revenue",
      value: currency !== null && t?.revenue != null ? ge(money(t.revenue, currency)) : null,
      current: days.map((d) => ({
        time: d.date,
        value: d.revenue === null ? null : Number(d.revenue),
        ...(d.fresh ? { fresh: true } : {}),
      })),
      ...common,
    },
    {
      id: RPM_ID,
      label: "RPM",
      value: currency !== null && rpm !== null ? rpmText(money(rpm, currency)) : null,
      current: days.map((d) => ({
        time: d.date,
        value: own ? d.pragnaticsRpm : d.rpm,
      })),
      ...common,
    },
  ];
}
