// The glance's ad revenue and RPM, added across ad networks in one currency only.

import { addDays } from "@pragnatics/core/range";
import { isAd } from "@pragnatics/db";
import { type AdsNumbers, type AdsPragnaticsRpm, adsPage, adsTotals } from "../ads.ts";
import type { Filter } from "../filters.ts";
import type { StatsStores } from "../stats.ts";
import { filtersOf } from "./scope.ts";
import { type ProjectConnector, serviceLabel, source } from "./sources.ts";
import {
  type CardDays,
  type CardQuery,
  type CardSource,
  empty,
  type MoneyValue,
  pct,
  settle,
} from "./values.ts";

/** One ad answer (ads/totals for a group, ads/page for a page), as revenueNumbers reads it. */
interface AdsAnswer {
  currency: string | null;
  totals: AdsNumbers | null;
  previous: AdsNumbers | null;
  previousCurrency: string | null;
  /** Each network's own revenue now and in the compared period (null: none). */
  connectors: {
    id: string;
    currency: string | null;
    mixed: boolean;
    revenue: string | null;
    previous: string | null;
  }[];
  days: CardDays;
  previousDays: CardDays | null;
  /** Why Pragnatics RPM is null (meta.pragnaticsRpm.reason), if it is. */
  rpmReason: AdsPragnaticsRpm["reason"];
  /** ads/totals: how many of each period's days the networks have data for. */
  coverage: {
    days: number;
    previousDays: number | null;
    previousNoData: boolean;
    partial: boolean;
  } | null;
}

/** Revenue and RPM (revenue per 1,000 pageviews), ad networks added in one currency. */
export async function revenueNumbers(
  s: StatsStores,
  q: CardQuery,
  all: ProjectConnector[],
  filter: Filter | null,
  options: { skipViews?: boolean } = {},
): Promise<{ revenue: MoneyValue; rpm: MoneyValue }> {
  const ads = all.filter((c) => isAd(c.type));
  const noAds = (what: string) => ({
    ...empty<string>(`Connect an ad network to see ${what}.`),
    currency: null,
  });
  if (!ads.length)
    return {
      revenue: noAds("revenue"),
      rpm: { ...noAds("RPM"), value: null } as MoneyValue,
    };
  const span = { range: q.range, from: q.from, to: q.to, now: q.now };
  // A group or the whole website: ads/totals (the site: no filter, as the ads page).
  const answer = await settle<AdsAnswer>(
    filter?.field !== "page"
      ? adsTotals(s, {
          projectId: q.projectId,
          ...span,
          compare: q.compare,
          filters: filtersOf(filter),
          ...(options.skipViews ? { skipViews: true } : {}),
        }).then((a) => ({
          currency: a.currency ?? null,
          totals: a.totals,
          previous: a.previous ?? null,
          previousCurrency: a.previousCurrency ?? null,
          connectors: a.connectors.map((c) => ({
            id: c.id,
            currency: c.currency,
            mixed: c.mixedCurrency,
            revenue: c.totals?.revenue ?? null,
            previous: c.previous?.revenue ?? null,
          })),
          days: { from: a.meta.from as string, to: a.meta.to as string },
          previousDays: a.meta.previous
            ? { from: a.meta.previous.start as string, to: addDays(a.meta.previous.end, -1) }
            : null,
          rpmReason: a.meta.pragnaticsRpm?.reason ?? null,
          // How many of each period's days the networks have data for.
          coverage: {
            days: a.meta.range.days,
            previousDays: a.meta.previous?.days ?? null,
            previousNoData: !!a.meta.previous?.noData,
            partial: !!a.meta.previous?.partial,
          },
        }))
      : adsPage(s, { projectId: q.projectId, page: filter.values[0] ?? "", ...span }).then((a) => ({
          currency: a.currency ?? null,
          totals: a.totals,
          previous: null,
          previousCurrency: null,
          connectors: a.connectors.map((c) => ({
            id: c.id,
            currency: a.currency ?? null,
            mixed: false,
            revenue: c.totals?.revenue ?? null,
            previous: null,
          })),
          days: { from: a.meta.from as string, to: a.meta.to as string },
          previousDays: null,
          rpmReason: a.meta.pragnaticsRpm?.reason ?? null,
          coverage: null,
        })),
  );
  const mixedWhy = "Revenue comes in more than one currency, so it isn't added up.";
  if ("error" in answer) {
    const why = answer.currencyMixed ? mixedWhy : answer.error;
    return {
      revenue: { ...empty<string>(why), currency: null },
      rpm: { ...empty<string>(why), currency: null },
    };
  }
  const a = answer.ok;
  const earning = a.connectors.filter((c) => c.revenue !== null);
  const sources = ads.filter((c) => earning.some((e) => e.id === c.connectorId)).map(source);
  const shown = sources.length ? sources : ads.map(source);
  const label =
    shown.length === 1 ? serviceLabel(shown[0] as CardSource) : `${shown.length} networks`;
  const t = a.totals;
  // No combined totals while networks have revenue: it is in more than one
  // currency (networks differ, or one changed its own), never "no revenue".
  const mixed =
    !t &&
    (a.connectors.some((c) => c.mixed) || new Set(earning.map((c) => c.currency ?? "?")).size > 1);
  if (mixed)
    return {
      revenue: { ...empty<string>(mixedWhy), sources: shown, label, days: a.days, currency: null },
      rpm: { ...empty<string>(mixedWhy), sources: shown, label, days: a.days, currency: null },
    };
  if (!t || t.revenue === null)
    return {
      revenue: {
        ...empty<string>(
          !filter
            ? "No ad revenue in this range."
            : filter.field === "group"
              ? "No ad revenue from these pages in this range."
              : "No ad revenue from this page in this range.",
        ),
        sources: shown,
        label,
        days: a.days,
        currency: a.currency,
      },
      rpm: {
        ...empty<string>("No revenue in this range."),
        sources: shown,
        label,
        days: a.days,
        currency: a.currency,
      },
    };
  const compared = (q.compare ?? "none") !== "none" && filter?.field !== "page";
  // The compared number counts only when it is in the same currency and comes
  // from the same networks the label names; and a change only when both
  // periods cover the same number of days and neither side is a bound.
  const sameCurrency = a.previousCurrency === null || a.previousCurrency === a.currency;
  const before = a.connectors.filter((c) => c.previous !== null).map((c) => c.id);
  const sameNetworks =
    before.length === earning.length && earning.every((c) => before.includes(c.id));
  const prev = a.previous && sameCurrency && sameNetworks ? a.previous : null;
  const partial = !!a.coverage?.partial;
  const exact = !t.atLeast && !prev?.atLeast;
  const compareNote = !compared
    ? null
    : !a.previous && a.connectors.some((c) => c.previous !== null)
      ? "The earlier revenue is in more than one currency, so it isn't compared."
      : a.coverage?.previousNoData || !a.previous || a.previous.revenue === null
        ? "No earlier ad revenue to compare with."
        : !sameCurrency
          ? "The earlier revenue is in another currency, so it isn't compared."
          : !sameNetworks
            ? "Different ad networks had revenue in the earlier period, so it isn't compared."
            : partial
              ? `Revenue isn't compared: the ad networks have data for ${a.coverage?.days} ${a.coverage?.days === 1 ? "day" : "days"} of this range and ${a.coverage?.previousDays} of the earlier one.`
              : !exact
                ? "One of the two periods is a lowest possible number, so no change is shown."
                : null;
  const canChange = !!prev && !partial && exact;
  const revenueNote = [
    t.atLeast
      ? "On some days the ad networks left pages out of their reports, so revenue may be higher."
      : null,
    compareNote,
  ].filter((n) => n !== null);
  const revenue: MoneyValue = {
    value: t.revenue,
    previous: prev ? prev.revenue : null,
    change:
      canChange && prev?.revenue != null ? pct(Number(t.revenue), Number(prev.revenue)) : null,
    ...(t.atLeast ? { atLeast: true as const } : {}),
    ...(prev?.atLeast ? { previousAtLeast: true as const } : {}),
    sources: shown,
    label,
    days: a.days,
    ...(a.previousDays ? { previousDays: a.previousDays } : {}),
    currency: a.currency,
    ...(revenueNote.length ? { note: revenueNote.join(" ") } : {}),
  };
  const rpmOf = (n: { pragnaticsRpm: number | null } | null) =>
    n?.pragnaticsRpm === null || n?.pragnaticsRpm === undefined ? null : n.pragnaticsRpm.toFixed(2);
  const rpmNow = rpmOf(t);
  const rpmWas = rpmOf(prev);
  // Revenue is compared but the earlier RPM is missing (the site's pageviews
  // start inside or after the earlier period): no change, said once.
  const rpmCompareNote =
    compareNote === null && compared && prev && rpmNow !== null && rpmWas === null
      ? "RPM isn't compared: your site's pageviews don't cover the earlier period."
      : compareNote;
  const rpm: MoneyValue = {
    value: rpmNow,
    previous: rpmWas,
    change:
      rpmNow !== null && rpmWas !== null && canChange ? pct(Number(rpmNow), Number(rpmWas)) : null,
    ...(t.atLeast ? { atLeast: true as const } : {}),
    sources: shown,
    label,
    days: a.days,
    ...(a.previousDays ? { previousDays: a.previousDays } : {}),
    currency: a.currency,
    ...(rpmNow === null
      ? {
          reason:
            a.rpmReason === "incomplete_hours"
              ? "Some hours of site traffic are missing, so Pragnatics RPM is unavailable."
              : a.rpmReason === "not_covered"
                ? "Your site's pageviews start partway through this range, so RPM can't be worked out."
                : "RPM needs pageviews from website analytics for the same days.",
        }
      : {
          note: [
            "Revenue per 1,000 pageviews counted by the primary analytics connector; close, not exact.",
            rpmCompareNote,
          ]
            .filter((n) => n !== null)
            .join(" "),
        }),
  };
  return { revenue, rpm };
}
