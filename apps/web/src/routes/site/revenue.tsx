// The website's Revenue section page (/p/SLUG/revenue, lib/nav.ts
// SITE_SECTIONS): the whole site's ad revenue, every ad network together.
// Top to bottom:
//   header      "Revenue" alone, with the range and Compare controls on its
//               right, then the period line on the right
//               (components/site/SiteHeader.tsx, the same on all four
//               section pages)
//   Quick glance  Revenue, RPM, Impressions, Pageviews (the views RPM is
//               counted from), each with its source; under them the picked
//               tile over time (one line, the earlier period dashed)
//   By network  only with two or more ad networks (with one it would repeat
//               the Revenue tile): one bar split by each network's part,
//               each network's amount and the revenue's days; in one
//               currency, each day's revenue stacked by network
//   Pages       the top earning pages: a row opens its Page report (the
//               live page behind the row's small open icon); "Open in … →"
//               goes to the ad network's page ("Open all ad networks →" when they are
//               added together)
// With no ad network: the tiles say "—" with what to connect, and one
// ConnectLine instead of the sections under them.
//
// Revenue and RPM come from `cards/glance?site=1` (the shared cards' rules:
// networks added only in one currency, never converted); the charts, the
// impressions, the pageviews and the parts from `ads/totals` (every
// network), the pages from `ads/pages`. RPM is counted from the site's own
// pageviews only when they cover every day with revenue, else from the
// networks' own (components/site/revenue/revenue-data.ts).
//
// Controls never move: the header comes first and keeps its height; the
// tiles and cards keep their places with skeletons of the same size, and
// which sections show is decided from the project's connectors.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import { QuickGlance } from "../../components/dashboard/QuickGlance.tsx";
import { TopList, type TopListColumn } from "../../components/dashboard/TopList.tsx";
import { useGlance } from "../../components/report/cards-data.ts";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { ConnectLine, ReportSection } from "../../components/report/Section.tsx";
import { Tiles } from "../../components/report/Tiles.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { NetworkCard } from "../../components/site/revenue/NetworkCard.tsx";
import {
  byNetworkSeries,
  networkParts,
  revenueDays,
  revenueTiles,
  TILE_IDS,
  TILE_LABELS,
  viewsBasis,
} from "../../components/site/revenue/revenue-data.ts";
import { PeriodLine, SiteHeader } from "../../components/site/SiteHeader.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import {
  type AdsPagesAnswer,
  type AdsTotalsAnswer,
  AT_LEAST_PAGES,
  adsParams,
  adsPeriodLine,
  currencyMixedText,
  lastOf,
  money,
  perDayOnlyText,
} from "../../lib/ads-page.ts";
import {
  type AnalyticsSearch,
  type Change,
  compareOf,
  customError,
  withChoice,
} from "../../lib/analytics.ts";
import { earlierLabel, pageHref, rangeValue } from "../../lib/analytics-page.ts";
import { api, type Project } from "../../lib/api.ts";
import { cardParams } from "../../lib/cards.ts";
import { isAd, isAnalytics } from "../../lib/connectors.ts";
import { rangeNameAndDates, resolveRange, todayIn } from "../../lib/date-range.ts";
import { rpmOf } from "../../lib/group-dashboard.ts";
import { REVENUE_ID } from "../../lib/page-report.ts";
import { useProjects } from "../../lib/projects.ts";
import { analyticsSource, revenueSource } from "../../lib/report-cards.ts";
import { legendLabels } from "../../lib/search-numbers.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { SectionBoundary } from "../groups/cards.tsx";

const ALL_ADS = { all: true } as const;

const adsUrl = (projectId: string, path: string, p: URLSearchParams | null) =>
  `/projects/${encodeURIComponent(projectId)}/ads/${path}?${p}`;

export function RevenuePage() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  useEffect(() => {
    if (project) document.title = `Revenue · ${project.name} · ${APP_NAME}`;
  }, [project]);
  if (!project) return null;
  return (
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <Revenue key={project.id} project={project} />
    </PageContainer>
  );
}

function Revenue({ project }: { project: Project }) {
  // The section routes are made in a loop (router.tsx), so their search is
  // typed loosely: it is parsed by parseAnalyticsSearch.
  const search = useSearch({ strict: false }) as AnalyticsSearch;
  const navigate = useNavigate();
  const tz = project.timeZone;

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const today = todayIn(tz, now);

  const setChoice = useCallback(
    (change: Change) =>
      void navigate({
        to: ".",
        search: (prev: AnalyticsSearch) => withChoice(prev, change),
        resetScroll: false,
      }),
    [navigate],
  );

  // Which sections show: from the project's connectors, known before any number.
  const connectors = project.connectors ?? [];
  const adConnectors = useMemo(() => connectors.filter((c) => isAd(c.type)), [connectors]);
  const hasAds = adConnectors.length > 0;
  const several = adConnectors.length > 1;
  const primary = connectors.find((c) => c.primary && isAnalytics(c.type));
  const names = useMemo(() => new Map(adConnectors.map((c) => [c.id, c.name])), [adConnectors]);
  const networkSource = revenueSource(adConnectors.map((c) => c.type));
  const siteSource = analyticsSource(primary?.type);

  const compare = compareOf(search);
  const badDates = customError(search);

  // Revenue and RPM: the shared cards' answer for the whole site.
  const glance = useGlance(project.id, hasAds ? cardParams(search, { site: true }) : null);
  // Every ad network together: the charts, the counts and each network's part.
  const totalsP = hasAds ? adsParams(search, ALL_ADS, {}, { compare: true }) : null;
  const totals = useQuery({
    queryKey: ["ads", project.id, "totals", totalsP?.toString()],
    queryFn: () => api<AdsTotalsAnswer>(adsUrl(project.id, "totals", totalsP)),
    enabled: !!totalsP,
    placeholderData: keepPreviousData,
  });
  const pagesP = hasAds ? adsParams(search, ALL_ADS, { limit: "10", sort: "revenue" }) : null;
  const pages = useQuery({
    queryKey: ["ads", project.id, "site-pages", pagesP?.toString()],
    queryFn: () => api<AdsPagesAnswer>(adsUrl(project.id, "pages", pagesP)),
    enabled: !!pagesP,
    placeholderData: keepPreviousData,
    retry: false,
  });

  const t = totals.data;
  const meta = totals.isPlaceholderData ? undefined : t?.meta;
  const resolved = resolveRange(rangeValue(search, today), { today });
  const period = adsPeriodLine(
    rangeNameAndDates(
      resolved,
      meta && !meta.range.noData ? { start: meta.range.start, end: lastOf(meta.range) } : undefined,
    ),
    compare,
    meta,
  );
  const legend = meta ? legendLabels(meta.range, meta.previous ?? undefined) : null;

  const tiles = useMemo(
    () =>
      revenueTiles({
        glance: glance.data,
        totals: hasAds ? t : undefined,
        compare,
        hasAds,
        networkSource,
        siteSource,
      }),
    [glance.data, t, compare, hasAds, networkSource, siteSource],
  );
  const [selected, setSelected] = useState<string>(REVENUE_ID);
  const tilesLoading = glance.isPending || (hasAds && totals.isPending);
  const tilesError =
    (glance.isError && !glance.data ? glance.error : undefined) ??
    (hasAds && totals.isError && !t ? totals.error : undefined);
  const picked = tiles.find((m) => m.id === selected) ?? tiles[0];

  const { parts, added } = useMemo(() => networkParts(t, names), [t, names]);
  const chart = useMemo(() => byNetworkSeries(t, parts), [t, parts]);
  const noRevenue = glance.data?.metrics.revenue.reason ?? "No ad revenue in this range.";
  // Revenue in more than one currency: the pages can't be ranked by one amount.
  const mixedPages = currencyMixedText(pages.error);
  const siteViews = viewsBasis(t) === "site";
  // The range alone: the Page report starts with no filters.
  const timeOnly = useMemo(
    () => ({
      ...(search.range ? { range: search.range } : {}),
      ...(search.from ? { from: search.from } : {}),
      ...(search.to ? { to: search.to } : {}),
      ...(search.per ? { per: search.per } : {}),
      ...(search.compare ? { compare: search.compare } : {}),
    }),
    [search.range, search.from, search.to, search.per, search.compare],
  );
  // A page row opens its Page report for the same days, as on the Search page.
  const openPage = useCallback(
    (page: string) =>
      void navigate({
        to: "/p/$slug/page-report",
        params: { slug: project.slug },
        search: { ...timeOnly, page },
      }),
    [navigate, project.slug, timeOnly],
  );
  const rows = useMemo(
    () =>
      (pages.data?.pages ?? []).map((r) => ({
        id: r.pageKey,
        name: r.pageKey,
        href: pageHref("page", r.pageKey, project.hostnames?.[0]),
        onClick: () => openPage(r.pageKey),
        actionLabel: `Open the page report for ${r.pageKey}`,
        value: r.revenue === null ? null : Number(r.revenue),
        // The site's own views only when they cover the revenue's days (as the RPM tile).
        values: { rpm: siteViews ? rpmOf(r) : r.rpm },
        atLeast: r.atLeast,
      })),
    [pages.data, project.hostnames, siteViews, openPage],
  );
  const pagesEmpty =
    mixedPages ??
    perDayOnlyText(adConnectors.map((c) => c.type)) ??
    "No ad revenue from the site's pages in this range.";
  const currency = pages.data?.currency ?? t?.currency ?? null;

  // "Open in … →": the ad network's own page, every network together ("Open
  // all ad networks →") when they share a currency. It leaves this page, so it names where.
  const first = adConnectors[0];
  const allNetworks = several && added;
  const viewAllLabel = allNetworks
    ? "Open all ad networks →"
    : first
      ? `Open in ${first.name} →`
      : "";
  const viewAll = () => {
    if (!first) return;
    void navigate({
      to: "/p/$slug/connectors/$connectorId",
      params: { slug: project.slug, connectorId: first.id },
      search: { ...timeOnly, ...(allNetworks ? { ads: "all" as const } : {}) },
    });
  };

  return (
    <div className="@container flex flex-col gap-4">
      <SiteHeader
        title="Revenue"
        controls={{
          search,
          today,
          timeZone: tz,
          weekStart: project.weekStart,
          onChange: setChoice,
        }}
      />
      {/* In the place the Traffic page's Filter row gives it. */}
      <PeriodLine
        tip={
          !hasAds
            ? null
            : several
              ? "Days are each ad network's own days, in its own time zone."
              : "Days are the ad network's own days, in its own time zone."
        }
      >
        {badDates ? null : period}
      </PeriodLine>

      {badDates && (
        <Note look="quiet" kind="warning">
          {badDates}
        </Note>
      )}

      {!badDates && !hasAds && (
        // No ad network: the four tiles with no number, and one line on what to connect.
        <>
          <Card className="@container overflow-hidden">
            <Tiles className="border-b-0" tiles={NO_ADS_TILES} />
          </Card>
          <ConnectLine>Connect an ad network to see the site's revenue.</ConnectLine>
        </>
      )}

      {!badDates && hasAds && (
        <>
          <QuickGlance
            hideTitle
            hidePeriod
            title="Revenue at a glance"
            metrics={tiles}
            selected={selected}
            onSelect={setSelected}
            periodLabel={period}
            currentLabel={legend?.current ?? "This period"}
            earlierLabel={legend?.earlier ?? earlierLabel(compare)}
            freshLabel="Can still change"
            loading={tilesLoading && !tilesError}
            loadingCount={TILE_IDS.length}
            error={tilesError}
            onRetry={() => {
              if (glance.isError) void glance.refetch();
              if (totals.isError) void totals.refetch();
            }}
            busy={reloading(glance) || reloading(totals)}
            emptyText={
              picked?.value === null && picked.note ? picked.note : "Nothing in this range."
            }
          />

          {/* With one network it would say the Revenue tile again: from the
              project's connectors, so nothing moves when numbers load. */}
          {several && (
            <ReportSection anchor="revenue-networks" title="By network" source={networkSource}>
              <SectionBoundary what="the revenue by network">
                <NetworkCard
                  parts={parts}
                  added={added}
                  days={revenueDays(t)}
                  chart={chart}
                  currency={t?.currency ?? null}
                  loading={totals.isPending}
                  error={totals.isError && !t ? totals.error : undefined}
                  onRetry={() => void totals.refetch()}
                  emptyText={noRevenue}
                  busy={reloading(totals)}
                  several={several}
                />
              </SectionBoundary>
            </ReportSection>
          )}

          {/* Its own section under By network, with the same heading and source line. */}
          <ReportSection anchor="revenue-pages" title="Pages" source={networkSource}>
            <SectionBoundary what="the top earning pages">
              <TopList
                title="Top earning pages"
                aside={
                  // "≥" on a row: why, in a tip (not a line under the list).
                  rows.some((r) => r.atLeast) ? (
                    <InfoTip label="About ≥">{AT_LEAST_PAGES}</InfoTip>
                  ) : undefined
                }
                nameLabel="Page"
                rows={mixedPages ? [] : rows}
                ordered
                columns={revenueColumns(currency)}
                loading={pages.isPending}
                error={pages.isError && !pages.data && !mixedPages ? pages.error : undefined}
                onRetry={() => void pages.refetch()}
                busy={reloading(pages)}
                keepHeight
                emptyText={pagesEmpty}
                onViewAll={first ? viewAll : undefined}
                viewAllLabel={viewAllLabel}
              />
            </SectionBoundary>
          </ReportSection>
        </>
      )}
    </div>
  );
}

/** The tiles without an ad network: the same four, each "No data". */
const NO_ADS_TILES = TILE_LABELS.map(([id, label]) => ({
  id,
  label,
  value: <span className="text-foreground-lighter">No data</span>,
}));

const revenueColumns = (currency: string | null): TopListColumn[] => {
  const fmt = (v: number) => money(v, currency) ?? "—";
  return [
    { id: "revenue", label: "Revenue", format: fmt, atLeast: true, width: 88 },
    { id: "rpm", label: "RPM", spokenLabel: "Revenue per 1,000 views", format: fmt, width: 72 },
  ];
};
