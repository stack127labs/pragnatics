// Revenue per network and per currency, never added across currencies, with its day lines and notes.
import {
  type AdsDayPoint,
  type AdsPageAnswer,
  type AdsTotalsAnswer,
  noDataText as adsNoDataText,
} from "../ads-page.ts";
import { round } from "../search-numbers.ts";

// ---------------------------------------------------------------------------
// Revenue: never added across currencies
// ---------------------------------------------------------------------------

/** One ad connector's part: the page's numbers and the site's, in its currency. */
export interface NetworkRevenue {
  id: string;
  name: string;
  currency: string | null;
  /** The page's revenue (exact text); null when the network has none for it. */
  revenue: string | null;
  /** The site's revenue in the same days. */
  siteRevenue: string | null;
  /** The page's own pageviews (the primary analytics connector), same days. */
  pageviews: number | null;
  /** The days this network's answer covers (`meta.from`, `meta.to`): networks report late, each its own. */
  from: string | null;
  to: string | null;
  days: AdsDayPoint[];
  /** The network left pages out on a day and this page had no row: its revenue is at least this. */
  atLeast?: boolean;
  /** Why the network has no revenue for the range ("No ad revenue for 7 Dec 2026 yet. …"), else null. */
  noData?: string | null;
}

export function networkRevenue(
  id: string,
  name: string,
  page: AdsPageAnswer | undefined,
  site: AdsTotalsAnswer | undefined,
): NetworkRevenue {
  return {
    id,
    name,
    currency: page?.currency ?? site?.currency ?? page?.meta.currency ?? null,
    revenue: page?.totals?.revenue ?? null,
    siteRevenue: site?.totals?.revenue ?? null,
    pageviews: page?.totals?.pageviews ?? null,
    from: page?.meta?.from ?? site?.meta?.from ?? null,
    to: page?.meta?.to ?? site?.meta?.to ?? null,
    days: page?.days ?? [],
    atLeast: !!page?.totals?.atLeast,
    noData: adsNoDataText(
      page?.meta?.range ? page.meta : site?.meta?.range ? site.meta : undefined,
    ),
  };
}

/**
 * The Revenue section's line when no network has revenue for the page: why,
 * when the networks have no day in the range yet ("No ad revenue for 7 Dec
 * 2026 yet. The newest day is 6 Dec 2026."), else that the page had none.
 */
export function revenueEmptyText(networks: NetworkRevenue[]): string {
  const reasons = networks.map((n) => n.noData);
  if (reasons.length && reasons.every((r) => !!r)) return reasons[0] as string;
  return "No ad revenue from this page in this range.";
}

/** True when every network covers the same days (none, or one, always does). */
export const sameDays = (networks: Pick<NetworkRevenue, "from" | "to">[]) =>
  networks.every((n) => n.from === networks[0]?.from && n.to === networks[0]?.to);

/** Revenue per 1,000 views, or null without views. */
const rpmOf = (revenue: number, views: number | null | undefined) =>
  typeof views === "number" && views > 0 ? (revenue / views) * 1000 : null;

/** "8 Nov – 5 Dec", with the years when they differ ("28 Dec 2026 – 3 Jan 2027"). */
export function spanText(from: string, to: string): string {
  const fmt = (day: string, year: boolean) => {
    const d = new Date(`${day}T12:00:00Z`);
    if (Number.isNaN(d.getTime())) return day;
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      ...(year ? { year: "numeric" } : {}),
      timeZone: "UTC",
    }).format(d);
  };
  const years = from.slice(0, 4) !== to.slice(0, 4);
  return from === to ? fmt(from, false) : `${fmt(from, years)} – ${fmt(to, years)}`;
}

/**
 * The days the revenue covers, from each network's answer: "Revenue for 8 Nov – 5 Dec
 * (ad networks report a few days late)", or each network's days when they differ.
 */
/** Why the revenue's days can end before the range: the tooltip by its days. */
export const REVENUE_LATE =
  "Ad networks report a few days late, so the newest days of the range may not be in yet.";

/** The revenue's days in short, by the network bar: "7 Nov – 6 Dec", or each network's. */
export function revenueDays(networks: NetworkRevenue[]): string | null {
  const known = networks.filter(
    (n): n is NetworkRevenue & { from: string; to: string } => !!n.from && !!n.to,
  );
  if (!known.length) return null;
  if (sameDays(known)) return spanText(known[0].from, known[0].to);
  return known.map((n) => `${n.name} ${spanText(n.from, n.to)}`).join(", ");
}

export function revenueDaysLine(networks: NetworkRevenue[]): string | null {
  const known = networks.filter(
    (n): n is NetworkRevenue & { from: string; to: string } => !!n.from && !!n.to,
  );
  if (!known.length) return null;
  const late = "(ad networks report a few days late)";
  if (sameDays(known)) return `Revenue for ${spanText(known[0].from, known[0].to)} ${late}`;
  return `Revenue for ${known.map((n) => `${n.name} ${spanText(n.from, n.to)}`).join(", ")} ${late}`;
}

/** One currency's revenue: never mixed with another. */
export interface CurrencyRevenue {
  currency: string | null;
  revenue: number;
  siteRevenue: number | null;
  /**
   * Revenue per 1,000 of the page's views, only when the group's networks cover the same
   * days; otherwise null and each network has its own (`rpmApart`).
   */
  rpm: number | null;
  /** The networks cover different days: no overall RPM, see each network's. */
  rpmApart: boolean;
  /** The page's views in the group's days (null when the networks' days differ). */
  views: number | null;
  /** The page's share of the site's revenue, 0 to 100. */
  share: number | null;
  /** Each network's revenue, and its RPM over its own days and pageviews. */
  networks: { id: string; name: string; revenue: number; rpm: number | null; atLeast?: boolean }[];
  /** A network left pages out on a day the page had no row: revenue, RPM and share are at least these. */
  atLeast?: boolean;
}

/**
 * The networks grouped by currency, biggest first. Each network's RPM is its
 * revenue ÷ the page's views in its own days × 1,000. The group's RPM is the
 * same over its summed revenue only when every network covers the same days;
 * revenue summed over networks is never divided by one network's views.
 */
export function revenueByCurrency(networks: NetworkRevenue[]): CurrencyRevenue[] {
  const members = new Map<string, NetworkRevenue[]>();
  const groups = new Map<string, CurrencyRevenue>();
  for (const n of networks) {
    if (n.revenue === null) continue;
    const key = n.currency ?? "";
    let g = groups.get(key);
    if (!g) {
      g = {
        currency: n.currency,
        revenue: 0,
        siteRevenue: 0,
        rpm: null,
        rpmApart: false,
        views: null,
        share: null,
        networks: [],
      };
      groups.set(key, g);
      members.set(key, []);
    }
    members.get(key)?.push(n);
    const value = Number(n.revenue);
    g.revenue += value;
    g.networks.push({
      id: n.id,
      name: n.name,
      revenue: value,
      rpm: rpmOf(value, n.pageviews),
      ...(n.atLeast ? { atLeast: true } : {}),
    });
    if (n.atLeast) g.atLeast = true;
    g.siteRevenue =
      g.siteRevenue === null || n.siteRevenue === null
        ? null
        : g.siteRevenue + Number(n.siteRevenue);
  }
  return [...groups]
    .map(([key, g]) => {
      const list = members.get(key) ?? [];
      const same = sameDays(list);
      const views = same
        ? (list.find((n) => typeof n.pageviews === "number")?.pageviews ?? null)
        : null;
      return { g, same, views };
    })
    .map(({ g, same, views }) => ({
      ...g,
      revenue: round(g.revenue, 6),
      rpm: same ? rpmOf(g.revenue, views) : null,
      rpmApart: !same,
      views,
      share:
        g.siteRevenue && g.siteRevenue > 0
          ? Math.min(100, (g.revenue / g.siteRevenue) * 100)
          : null,
      networks: g.networks.sort((a, b) => b.revenue - a.revenue),
    }))
    .sort((a, b) => b.revenue - a.revenue);
}

/**
 * The page's views as the ad answers count them, when every network with views covers
 * the same days; null when their days differ (each network's RPM uses its own views).
 */
export function pageViewsOf(networks: NetworkRevenue[]): number | null {
  const counted = networks.filter((n) => typeof n.pageviews === "number");
  return sameDays(counted) ? (counted[0]?.pageviews ?? null) : null;
}

/** The note when a currency's networks cover different days, so no overall RPM is shown. */
export const RPM_APART_NOTE =
  "The ad networks cover different days, so RPM is shown per network, each over its own days, with no overall RPM.";

/** The note when the networks use more than one currency. */
export const currencyNote = (groups: CurrencyRevenue[]) =>
  groups.length > 1
    ? `The ad networks pay in different currencies (${groups.map((g) => g.currency ?? "unknown").join(", ")}), so their revenue is shown apart, never added up.`
    : null;

/** "3.4%", "<0.1%". */
export function percentText(v: number | null): string | null {
  if (v === null) return null;
  if (v === 0) return "0%";
  if (v < 0.05) return "<0.1%";
  return `${v.toFixed(1)}%`;
}
