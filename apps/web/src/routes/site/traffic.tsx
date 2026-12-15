// The website's Traffic page (/p/SLUG/traffic, lib/nav.ts SITE_SECTIONS): the
// home screen of a website project. The group dashboard's look
// (groups/dashboard.tsx), for the whole site. Top to bottom:
//   Header         "Traffic" alone, with the range, Source and Compare
//                  controls on its right (components/site/SiteHeader.tsx,
//                  the same place on all four section pages)
//   Filter row     chips and + Filter, the period line on its right (with
//                  an analytics connector; without one the period line
//                  alone, in the same place), then the warnings
//   Quick glance   Visitors, Pageviews, Bounce rate, Visit duration from
//                  `cards/glance?site=1&source=ID`, from the page's source,
//                  and the picked one over time with its step menu
//                  (analytics/glance.tsx)
//   Pages & breakdowns   Pages, Sources, Locations, Devices, Traffic by
//                  hour and Events from the page's source, as on the
//                  Analytics page (analytics/cards.tsx, hours.tsx); View all
//                  opens the full list, the source label opens the connector's page
// and last the quiet notes. Every block of numbers names its source.
//
// With no website analytics connector: the four tiles say "—" (the API's
// reason in each ⓘ) and one line says what to connect.
//
// One source for the whole page: the Source menu's (`source=connector:ID`,
// with two or more analytics tools), else the primary. The tiles, the chart,
// its step menu, the lists, View all, the source label and the filters all
// use it, and only it: days it has no data for show as its empty days, never
// another tool's numbers. The range, Source, Compare, chart step and filters
// live in the address (lib/analytics-search.ts), as on the Analytics page;
// with filters, the tiles are that source's own filtered numbers, like the
// lists.
//
// Controls never move: the header and the Filter row come first and keep
// their heights; cards that load later keep their places with skeletons of
// the same size, and which sections show is decided from the project's
// connectors, known before any number.
//
// With two or more website analytics connectors, Compare also offers each
// one but the Source ("Compare: Umami"): the same days counted by that tool,
// its numbers as the tiles' "vs" and the chart's grey line, never added to
// the page's own (`compare=connector:ID`, docs/api.md).

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useGlance } from "../../components/report/cards-data.ts";
import { ConnectLine, ReportSection } from "../../components/report/Section.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { PeriodLine, SiteHeader } from "../../components/site/SiteHeader.tsx";
import { GlanceWithoutTraffic } from "../../components/site/traffic/GlanceWithoutTraffic.tsx";
import {
  type AnalyticsSearch,
  addValue,
  type Change,
  type ConnectorCapabilities,
  capabilitiesQuery,
  compareTools,
  compareWith,
  copyNote,
  customError,
  daysZoneNote,
  type FilterKey,
  filtersOf,
  groupsQuery,
  leftOutNote,
  type OverTimeAnswer,
  type OverviewAnswer,
  type PageFilter,
  pickStep,
  rangeDays,
  type StepKey,
  setFilter,
  statsParams,
  stepOptions,
  toolIdOf,
  withChoice,
  withFilters,
} from "../../lib/analytics.ts";
import { connectorNumbers } from "../../lib/analytics-glance.ts";
import { cardDefs, periodLine, type RowFilter, rangeValue } from "../../lib/analytics-page.ts";
import type { Project, ProjectConnector } from "../../lib/api.ts";
import { cardParams } from "../../lib/cards.ts";
import { shortServiceName } from "../../lib/connector-name.ts";
import { isAnalytics, isRawOnly } from "../../lib/connectors.ts";
import { rangeName, rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import { type MetricFilter, metricFiltersOf, withMetricFilters } from "../../lib/metric-filters.ts";
import { plainNotes } from "../../lib/plain-notes.ts";
import { useProjects } from "../../lib/projects.ts";
import { analyticsSource, sourceMenu } from "../../lib/report-cards.ts";
import { filterCountry } from "../../lib/source-icons.ts";
import { today as todayIn } from "../../lib/sync-history.ts";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { FullListDialog, ListCard, type Opened } from "../analytics/cards.tsx";
import { PageFilters } from "../analytics/filters.tsx";
import { Glance } from "../analytics/glance.tsx";
import { HoursCard } from "../analytics/hours.tsx";
import { FootNotes, Warnings } from "../analytics/page.tsx";
import { useStats } from "../analytics/parts.tsx";
import { useCanEdit } from "../groups/parts.tsx";

/** A connector's first day of data, when its capabilities say. */
const firstDayOf = (caps: ConnectorCapabilities | undefined) =>
  [caps?.raw?.from, caps?.totals?.from].filter(Boolean).sort()[0];

/** Longer ranges have too many hours to ask for at once (as on the Analytics page). */
const HOUR_GRID_DAYS = 90;

export function TrafficPage() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);

  useEffect(() => {
    if (project) document.title = `Traffic · ${project.name} · ${APP_NAME}`;
  }, [project]);

  if (!project) return null;
  // The same frame as a group's page, so the controls sit where they sit there.
  return (
    <PageContainer
      key={project.id}
      size="large"
      className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <Traffic project={project} />
    </PageContainer>
  );
}

function Traffic({ project }: { project: Project }) {
  // The section routes are made in a loop (router.tsx), so their search has
  // no route type of its own: it is parseAnalyticsSearch's.
  const search = useSearch({ strict: false }) as AnalyticsSearch;
  const go = useNavigate();
  const navigate = useCallback(
    (to: { search: (prev: AnalyticsSearch) => AnalyticsSearch; resetScroll: false }) =>
      go({
        to: ".",
        search: (prev: unknown) => to.search(prev as AnalyticsSearch),
        resetScroll: false,
      } as never),
    [go],
  );
  const tz = project.timeZone;
  const canEdit = useCanEdit(project);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const today = todayIn(tz, now);

  const setChoice = useCallback(
    (change: Change) =>
      void navigate({ search: (prev) => withChoice(prev, change), resetScroll: false }),
    [navigate],
  );

  const connectors = project.connectors ?? [];
  const primary = connectors.find((c) => c.primary && isAnalytics(c.type));
  const tools = connectors.filter((c) => isAnalytics(c.type));
  // ---- The page's one source: the Source menu's, else the primary ----
  const menu = sourceMenu(connectors, search);
  const page: ProjectConnector | undefined = primary ? menu.tool : undefined;
  // Compare with another tool: every analytics connector but the Source.
  const others = compareTools(tools, page?.id, (type) => analyticsSource(type as never) ?? type);

  const filters = useMemo(() => filtersOf(search), [search]);
  const metricFilters = useMemo(() => metricFiltersOf(search), [search]);
  const hasFilters = filters.length > 0 || metricFilters.length > 0;
  const setFilters = useCallback(
    (next: (now: PageFilter[]) => PageFilter[]) =>
      void navigate({
        search: (prev) => withFilters(prev, next(filtersOf(prev))),
        resetScroll: false,
      }),
    [navigate],
  );
  const setMetricFilters = useCallback(
    (next: MetricFilter[]) => {
      if (next.length === 0 && filters.length === 0 && metricFilters.length > 0)
        headingRef.current?.focus();
      void navigate({
        search: (prev) => withMetricFilters(prev, next),
        resetScroll: false,
      });
    },
    [navigate, filters.length, metricFilters.length],
  );
  const onFilter = useCallback(
    (f: RowFilter) => setFilters((now) => addValue(now, f.field, f.value)),
    [setFilters],
  );
  const removeFilter = (field: FilterKey) => {
    if (filters.length + metricFilters.length === 1) headingRef.current?.focus();
    setFilters((now) => setFilter(now, field, []));
  };
  const clearFilters = () => {
    headingRef.current?.focus();
    void navigate({
      search: (prev) => withMetricFilters(withFilters(prev, []), []),
      resetScroll: false,
    });
  };

  const compare = compareWith(
    search,
    others.map((t) => toolIdOf(t.value) ?? ""),
  );
  const tool = others.find((t) => t.value === compare)?.label;
  // A tool comparison goes to every stats question (the tiles, the chart).
  const toolParam = useMemo(
    (): Record<string, string> => (tool ? { compare } : {}),
    [tool, compare],
  );
  const badDates = customError(search);

  // Every tile's number: one answer (cards/glance?site=1), from the page's source.
  const glance = useGlance(
    project.id,
    cardParams(search, { site: true }, { ...toolParam, ...(page ? { source: page.id } : {}) }),
  );
  const shownTool = page;

  const capsQuery = useQuery({ ...capabilitiesQuery(project.id), enabled: !!primary });
  const caps = capsQuery.data?.connectors.find((c) => c.connectorId === shownTool?.id);
  const capsKnown = !capsQuery.isPending && !!page;
  const groups = useQuery({ ...groupsQuery(project.id), enabled: !!primary });
  const hasGroups = (groups.data?.groups.length ?? 0) > 0;
  const cards = useMemo(() => cardDefs({ groups: hasGroups }), [hasGroups]);
  const connectorId = page?.id ?? "";
  const params = useCallback(
    (extra: Record<string, string> = {}) =>
      connectorId ? statsParams(search, connectorId, { ...toolParam, ...extra }) : null,
    [search, connectorId, toolParam],
  );
  const overview = useStats<OverviewAnswer>(project.id, "overview", params());
  const days = overview.isPlaceholderData ? undefined : overview.data?.meta.days;
  const hasRaw = caps ? !!caps.raw : true;
  const hoursKnown = capsKnown && (!caps?.totals || !caps.raw || days !== undefined);
  const hours = hasRaw && (caps?.totals ? days !== "totals" : true);
  const firstDay = firstDayOf(caps);
  // The date picker's first day: the earliest any analytics tool has, so
  // switching Source never changes what can be picked (days before the
  // source's own first day are its empty days).
  const minDate = capsQuery.data?.connectors
    .filter((c) => tools.some((t) => t.id === c.connectorId))
    .map(firstDayOf)
    .filter(Boolean)
    .sort()[0];
  const length = rangeDays(search, today, firstDay);
  const step = pickStep(length, hours, search.step);
  const ownStep = pickStep(length, hours);
  const waitForHours = pickStep(length, true, search.step) === "hour" && !hoursKnown;
  const chartParams = waitForHours ? null : params({ step });
  // Same query as Glance's chart (one request): exact leftOut string Glance shows.
  const overTime = useStats<OverTimeAnswer>(project.id, "over-time", chartParams);

  const source = analyticsSource(shownTool?.type);
  const service = shownTool ? shortServiceName(shownTool.type) : "";
  const serviceName = shownTool?.type === "ga4" ? "GA4" : service;
  // The tiles: the cards' answer, from the page's source.
  const report = useMemo(
    () => ({ source, glance, search: [], revenue: null, trafficOnly: true }),
    [source, glance],
  );

  const meta = overview.isPlaceholderData ? undefined : overview.data?.meta;
  const resolved = resolveRange(rangeValue(search, today), { today });
  const period = periodLine(rangeNameAndDates(resolved, meta?.range), compare, tool);
  const basis =
    meta && overview.data
      ? {
          days: meta.days,
          visits: overview.data.current.visits,
          range: meta.range,
          ...(meta.parts ? { parts: meta.parts } : {}),
        }
      : undefined;
  const shared = {
    projectId: project.id,
    basis,
    rawOnly: shownTool ? isRawOnly(shownTool.type) : false,
    params: (extra: Record<string, string>) => params(extra),
    caps,
    service,
    hostname: project.hostnames?.[0],
    filtered: hasFilters,
    country: filterCountry(filters),
    onFilter,
    // Said once by Quick glance's warning line (from over-time): the cards don't repeat it.
    overviewLeftOut: leftOutNote(overTime.data?.meta, overTime.data?.step === "hour"),
  };
  const [opened, setOpened] = useState<Opened | null>(null);
  const openList = (card: Opened["card"], by: Opened["by"]) => setOpened({ card, by });
  const listCards = useMemo(() => cards.filter((c) => c.id !== "events"), [cards]);
  const eventsCard = cards.find((c) => c.id === "events");
  // Traffic by hour, as on the Analytics page: only on raw days, 90 days at most.
  const hoursNote = !hasRaw
    ? `${service} gives only daily totals here, so there's no hourly data.`
    : length > HOUR_GRID_DAYS
      ? `Pick ${HOUR_GRID_DAYS} days or less to see traffic by hour.`
      : hoursKnown && !hours
        ? "There's no hourly data for these dates."
        : null;

  return (
    <div className="@container flex flex-col gap-4">
      <SiteHeader
        title="Traffic"
        headingRef={headingRef}
        controls={{
          search,
          today,
          timeZone: tz,
          weekStart: project.weekStart,
          minDate: minDate ?? undefined,
          tools: others,
          sources: menu.sources,
          onChange: setChoice,
        }}
      />

      {/* Without an analytics connector there is no Filter row: the period line keeps its place. */}
      {!primary && <PeriodLine>{badDates ? null : period}</PeriodLine>}

      {primary && (
        <PageFilters
          projectId={project.id}
          connectorId={(shownTool ?? primary).id}
          search={search}
          filters={filters}
          caps={caps}
          meta={meta}
          basis={basis}
          overviewError={meta ? undefined : overview.isError ? overview.error : undefined}
          onOverviewRetry={() => void overview.refetch()}
          rawOnly={isRawOnly((shownTool ?? primary).type)}
          service={serviceName}
          rangeName={rangeName(resolved)}
          groups={hasGroups}
          groupList={groups.data?.groups}
          onApply={setFilters}
          onRemove={removeFilter}
          onClearAll={clearFilters}
          onMetricFiltersChange={setMetricFilters}
          resolvedRange={resolved.from ? { start: resolved.from, end: resolved.to } : undefined}
          period={badDates ? null : period}
          periodTip={daysZoneNote(tz, overview.data?.meta, service)}
        />
      )}

      {/* Under the Filter row, so a warning never moves the controls. The
          warnings that come with the answer (still copying, days left out)
          are in Quick glance's note instead, a place of one fixed height. */}
      <Warnings
        badDates={badDates}
        notReady={primary && caps && !caps.ready ? (caps.message ?? null) : undefined}
        copy={null}
        leftOut={null}
      />

      {badDates ? null : (
        <>
          {primary ? (
            <Glance
              projectId={project.id}
              overview={overview}
              chartParams={chartParams}
              step={step}
              steps={stepOptions(length, hours)}
              onStep={(v: StepKey) => setChoice({ step: v === ownStep ? "" : v })}
              compare={compare}
              tool={tool}
              periodLabel={period}
              report={report}
              numbers={connectorNumbers(caps)}
              filtered={hasFilters}
              service={serviceName}
              loadingCount={4}
              warning={copyNote(overview.data?.meta.copy, (shownTool ?? primary).name)}
              noteInTip
            />
          ) : (
            <GlanceWithoutTraffic glance={glance} periodLabel={period} compare={compare} />
          )}

          <ReportSection
            anchor="traffic-sources"
            title="Pages & breakdowns"
            aside={
              shownTool && (
                <Link
                  to="/p/$slug/connectors/$connectorId"
                  params={{ slug: project.slug, connectorId: shownTool.id }}
                  search={{ ...search, source: undefined }}
                  title={`Open ${shownTool.name}`}
                  className="truncate rounded-sm text-xs text-foreground-lighter hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
                >
                  <span className="sr-only">Source: </span>
                  {source}
                </Link>
              )
            }
          >
            {primary ? (
              <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
                {listCards.map((card) => (
                  <ListCard key={card.id} card={card} onViewAll={openList} keepHeight {...shared} />
                ))}
                <HoursCard
                  projectId={project.id}
                  params={hoursKnown ? params({ step: "hour" }) : null}
                  unavailable={hoursNote}
                  timeZone={tz}
                />
                {/* The grid's last card: its own height (a site with no events gets
                    one short line, not a tall empty box); only what's under the
                    grid moves when it loads. */}
                {eventsCard && <ListCard card={eventsCard} onViewAll={openList} {...shared} />}
              </div>
            ) : (
              <ConnectLine>
                {canEdit ? (
                  <>
                    <Link
                      to="/p/$slug/settings/connectors"
                      params={{ slug: project.slug }}
                      className="text-foreground underline underline-offset-2 hover:text-foreground-light"
                    >
                      Connect the Pragnatics tag, Umami or Google Analytics
                    </Link>{" "}
                    to see your visitors and where they come from.
                  </>
                ) : (
                  "Connect the Pragnatics tag, Umami or Google Analytics to see your visitors and where they come from."
                )}
              </ConnectLine>
            )}
          </ReportSection>

          {primary && (
            <FullListDialog opened={opened} onOpenChange={setOpened} cards={cards} {...shared} />
          )}
        </>
      )}

      {primary && (
        <FootNotes
          notes={plainNotes(
            (meta?.notes ?? []).filter((n) => n !== meta?.notInYet),
            serviceName,
          )}
        />
      )}
    </div>
  );
}
