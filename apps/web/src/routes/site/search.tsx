// /p/SLUG/search: the website's Search section (lib/nav.ts SITE_SECTIONS),
// Google and Bing for the whole site, in the page group dashboard's look
// (routes/groups/dashboard.tsx, its Search section). Top to bottom:
//   the header      "Search" alone, with the range and Compare controls on
//                   its right, then the period line on the right
//                   (components/site/SiteHeader.tsx, the same on all four
//                   section pages)
//   the top card    four tiles, each naming its source: Search clicks
//                   (Google + Bing added, cards/glance site=1), Impressions
//                   and CTR (each engine's site totals, added the same way),
//                   Avg position (Google's, else Bing's: never mixed); under
//                   them the site's clicks over time, one line per engine
//                   (components/site/search/SearchGlance.tsx)
//   Google          its numbers and top queries (components/report/
//                   SearchCards.tsx, what="site"; the numbers only with both
//                   engines, as with one they are the tiles), and its top pages
//                   (EnginePagesCard); "Open in Search Console →" opens its page
//   Bing            the same from Bing Webmaster Tools
// An engine that isn't connected keeps its place with one line saying what
// to connect; with neither, the tiles say "No data" and one line replaces
// both engines' cards.
//
// Days: each engine answers for its own days (Search Console's Pacific days,
// Bing's UTC days, both a day or more behind), as on its own page; the
// range's presets end at each engine's newest day. The period lines show each
// engine’s actual dates, including a delay at either end.
//
// Controls never move: the header comes first and keeps its height; which
// cards show is decided from the project's connectors (known before any
// number), and every card loads in a placeholder of its own size.
// The range and Compare live in the address (lib/analytics-search.ts).

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo } from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import { useGlance } from "../../components/report/cards-data.ts";
import { SearchCards } from "../../components/report/SearchCards.tsx";
import { ConnectLine, ReportSection } from "../../components/report/Section.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { PeriodLine, SiteHeader } from "../../components/site/SiteHeader.tsx";
import { EnginePagesCard } from "../../components/site/search/EnginePagesCard.tsx";
import { SearchGlance } from "../../components/site/search/SearchGlance.tsx";
import {
  bingDays,
  chartStep,
  clickPoints,
  type EngineKey,
  googleDays,
  searchPageTiles,
  searchPeriodLine,
  searchShownDays,
  TILE_IDS,
  TILE_LABELS,
} from "../../components/site/search/search-page.ts";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import { useToday } from "../../hooks/use-today.ts";
import { type Change, compareOf, customError, rangeDays, withChoice } from "../../lib/analytics.ts";
import { rangeValue } from "../../lib/analytics-page.ts";
import type { AnalyticsSearch } from "../../lib/analytics-search.ts";
import { api, type Project } from "../../lib/api.ts";
import { type BingTotalsAnswer, bingParams } from "../../lib/bing-page.ts";
import { cardParams, shownDaysOf } from "../../lib/cards.ts";
import { rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import { type GscTotalsAnswer, gscParams } from "../../lib/gsc-page.ts";
import { useProjects } from "../../lib/projects.ts";
import type { QuickGlanceMetric } from "../../lib/quick-glance.ts";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";

export function SearchPage() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  useEffect(() => {
    if (project) document.title = `Search · ${project.name} · ${APP_NAME}`;
  }, [project]);
  if (!project) return null;
  return (
    // The same frame as a connector's page and a group's, so the controls sit where they sit there.
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <SearchScreen key={project.id} project={project} />
    </PageContainer>
  );
}

/** The range alone, for the engine's own page (its filters and tabs start fresh). */
const timeOnly = (s: AnalyticsSearch): AnalyticsSearch => ({
  ...(s.range ? { range: s.range } : {}),
  ...(s.from ? { from: s.from } : {}),
  ...(s.to ? { to: s.to } : {}),
  ...(s.per ? { per: s.per } : {}),
  ...(s.compare ? { compare: s.compare } : {}),
});

const LOADING_TILES: QuickGlanceMetric[] = TILE_IDS.map((id) => ({
  id,
  label: TILE_LABELS[id],
  value: null,
  earlier: null,
  change: null,
  better: "up",
  current: [],
  earlierSeries: [],
}));

function SearchScreen({ project }: { project: Project }) {
  const search = useSearch({ strict: false }) as AnalyticsSearch;
  const navigate = useNavigate();
  const tz = project.timeZone;

  const today = useToday(tz);

  const setChoice = useCallback(
    (change: Change) =>
      void navigate({
        to: ".",
        search: (prev: AnalyticsSearch) => withChoice(prev, change),
        resetScroll: false,
      }),
    [navigate],
  );

  // Which engines are connected: known with the project, before any number.
  const connectors = project.connectors ?? [];
  const gsc = connectors.find((c) => c.type === "gsc");
  const bing = connectors.find((c) => c.type === "bing");
  const hasGsc = !!gsc;
  const hasBing = !!bing;
  const engines = useMemo<EngineKey[]>(
    () => [...(hasGsc ? ["google" as const] : []), ...(hasBing ? ["bing" as const] : [])],
    [hasGsc, hasBing],
  );
  const enc = encodeURIComponent(project.id);

  const compare = compareOf(search);
  const badDates = customError(search);
  const resolved = resolveRange(rangeValue(search, today), { today });

  // ---- The engines' site numbers (every connector of each type, no filter) ----
  const gTotalsP = gsc ? gscParams(search, [], {}, { compare: true }) : null;
  const gQueriesP = gsc ? gscParams(search, [], { limit: "50" }) : null;
  const bTotalsP = bing ? bingParams(search, [], {}, { compare: true }) : null;
  const bTermsP = bing ? bingParams(search, [], { limit: "50" }) : null;
  const gTotals = useQuery({
    queryKey: ["gsc", project.id, "site-totals", gTotalsP?.toString()],
    queryFn: ({ signal }) =>
      api<GscTotalsAnswer>(`/projects/${enc}/gsc/totals?${gTotalsP}`, { signal }),
    enabled: !!gTotalsP,
    placeholderData: keepPreviousData,
  });
  const gQueries = useQuery({
    queryKey: ["gsc", project.id, "site-queries", gQueriesP?.toString()],
    queryFn: ({ signal }) =>
      api<Record<string, unknown>>(`/projects/${enc}/gsc/queries?${gQueriesP}`, { signal }),
    enabled: !!gQueriesP,
    placeholderData: keepPreviousData,
  });
  const bTotals = useQuery({
    queryKey: ["bing", project.id, "site-totals", bTotalsP?.toString()],
    queryFn: ({ signal }) =>
      api<BingTotalsAnswer>(`/projects/${enc}/bing/totals?${bTotalsP}`, { signal }),
    enabled: !!bTotalsP,
    placeholderData: keepPreviousData,
  });
  const bTerms = useQuery({
    queryKey: ["bing", project.id, "site-terms", bTermsP?.toString()],
    queryFn: ({ signal }) =>
      api<Record<string, unknown>>(`/projects/${enc}/bing/terms?${bTermsP}`, { signal }),
    enabled: !!bTermsP,
    placeholderData: keepPreviousData,
  });
  // Search clicks and Avg position: one answer for the whole website, as the other pages' tiles.
  const glance = useGlance(project.id, engines.length ? cardParams(search, { site: true }) : null);
  const shown = useMemo(() => {
    const displayed = searchShownDays(resolved, gTotals.data, bTotals.data, !!gsc, !!bing);
    const base = shownDaysOf(
      { from: displayed.from, to: displayed.to, preset: resolved.preset },
      compare,
      { site: true },
    );
    return displayed.previous ? { ...base, previousDays: displayed.previous } : base;
  }, [resolved, gTotals.data, bTotals.data, gsc, bing, compare]);

  // ---- The tiles and the chart ----
  // Keep previous values on screen during quick reloads (useDelayedBusy in SearchGlance
  // shows the skeleton only if loading takes >300ms, matching every other dashboard page).
  const switching =
    glance.isPlaceholderData || gTotals.isPlaceholderData || bTotals.isPlaceholderData;
  const waiting =
    !badDates &&
    ((engines.length > 0 && !glance.data && !glance.isError) ||
      (!!gsc && !gTotals.data && !gTotals.isError) ||
      (!!bing && !bTotals.data && !bTotals.isError));
  const tiles = useMemo(
    () =>
      waiting
        ? LOADING_TILES
        : searchPageTiles({
            glance: glance.data?.metrics,
            google: gTotals.data,
            bing: bTotals.data,
            hasGoogle: !!gsc,
            hasBing: !!bing,
            compare,
            shown,
          }),
    [waiting, glance.data, gTotals.data, bTotals.data, gsc, bing, compare, shown],
  );
  const length = rangeDays(search, today);
  const step = chartStep(length);
  const points = useMemo(
    () =>
      clickPoints([googleDays(gTotals.data), bingDays(bTotals.data)], step, project.weekStart ?? 1),
    [gTotals.data, bTotals.data, step, project.weekStart],
  );
  const chartLoading = !badDates && ((!!gsc && gTotals.isPending) || (!!bing && bTotals.isPending));
  const chartError = [gTotals, bTotals].find((q) => q.isError && !q.data)?.error;
  const busy = reloading(glance) || reloading(gTotals) || reloading(bTotals);

  const searchData = {
    gTotals,
    gQueries,
    bTotals,
    bTerms,
  };

  // A page row opens its Page report for the same days; "Open in … →" opens the engine's page.
  const openPage = useCallback(
    (page: string) =>
      void navigate({
        to: "/p/$slug/page-report",
        params: { slug: project.slug },
        search: { ...timeOnly(search), page },
      }),
    [navigate, project.slug, search],
  );
  const openEngine = (connectorId: string) =>
    void navigate({
      to: "/p/$slug/connectors/$connectorId",
      params: { slug: project.slug, connectorId },
      search: timeOnly(search),
    });

  const engineSection = (engine: EngineKey) => {
    const connector = engine === "google" ? gsc : bing;
    const name = engine === "google" ? "Google" : "Bing";
    return (
      <ReportSection
        key={engine}
        anchor={`search-${engine}`}
        title={name}
        source={
          connector ? (engine === "google" ? "Search Console" : "Bing Webmaster Tools") : null
        }
      >
        {connector ? (
          <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
            <SearchCards
              data={{
                ...searchData,
                google: engine === "google",
                bing: engine === "bing",
              }}
              compare={compare}
              what="site"
              // With one engine the tiles above are its numbers: not again here.
              figures={engines.length > 1}
            />
            <EnginePagesCard
              projectId={project.id}
              engine={engine}
              params={
                badDates
                  ? null
                  : engine === "google"
                    ? gscParams(search, [])
                    : bingParams(search, [])
              }
              onPage={openPage}
              onViewAll={() => openEngine(connector.id)}
            />
          </div>
        ) : (
          <ConnectLine>
            {engine === "google"
              ? "Connect Google Search Console to see Google's clicks, queries and pages."
              : "Connect Bing Webmaster Tools to see Bing's clicks, search terms and pages."}
          </ConnectLine>
        )}
      </ReportSection>
    );
  };

  return (
    <div className="@container flex flex-col gap-4">
      <SiteHeader
        title="Search"
        controls={{
          search,
          today,
          timeZone: tz,
          weekStart: project.weekStart,
          onChange: setChoice,
        }}
      />
      {/* The period line in the place the Traffic page's Filter row gives it. */}
      {engines.length ? (
        <div>
          {engines.map((engine) => (
            <PeriodLine key={engine} tip={daysTip(engine)}>
              {badDates || switching
                ? null
                : searchPeriodLine(
                    engine,
                    engine === "google" ? gTotals.data : bTotals.data,
                    resolved,
                    compare,
                    engines.length > 1,
                  )}
            </PeriodLine>
          ))}
        </div>
      ) : (
        <PeriodLine>{badDates ? null : rangeNameAndDates(resolved)}</PeriodLine>
      )}

      {badDates ? (
        <Note look="quiet" kind="warning">
          {badDates}
        </Note>
      ) : (
        <>
          <SearchGlance
            tiles={tiles}
            tilesLoading={waiting}
            points={points}
            engines={engines}
            step={step}
            chartLoading={chartLoading}
            chartError={chartError}
            onRetry={() => {
              if (gTotals.isError) void gTotals.refetch();
              if (bTotals.isError) void bTotals.refetch();
            }}
            busy={busy}
            showChart={engines.length > 0}
          />
          {engines.length ? (
            (["google", "bing"] as const).map(engineSection)
          ) : (
            <ConnectLine>
              Connect Google Search Console or Bing Webmaster Tools to see the site's search clicks,
              queries and pages.
            </ConnectLine>
          )}
        </>
      )}
    </div>
  );
}

/** Whose days the numbers are, in the period line's ⓘ (each engine answers for its own). */
const daysTip = (engine: EngineKey) =>
  engine === "google"
    ? "Days are Pacific days, as Google gives them."
    : "Days are UTC days, as Bing gives them.";
