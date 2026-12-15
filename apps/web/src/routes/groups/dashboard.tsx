// The page group dashboard (/p/SLUG/groups/GROUP_ID, in group.tsx's frame):
// the report cards the Page report has too (components/report/), in the same
// order and look, all filtered to this group. Top to bottom: the group's
// heading (group.tsx) and its chips (pages, Google's index answers) with the
// range and Compare controls on its right, as on every page with them, the
// warnings, the Filter row (the group filter is always on and never a chip)
// with the period line on its right, then
//   Quick glance   Visitors, Pageviews, Bounce rate, Visit duration, Search
//                  clicks, Avg position (and Revenue, RPM with ads), each
//                  with its source
//   Traffic        the group's share of the site's pageviews (one slim
//                  line), then where visits come from: Sources, Locations,
//                  Devices, Events, and How visits reach the group
//   Search         a Google card and a Bing card, each with its terms
//   Indexing       each engine's bar over the group's pages
//   Links          Bing's backlinks and the site reader's internal links
//   Revenue        tiles, a bar by network, the top earning pages
//   Pages          the group's pages by views, with its "no views" line
// and last the quiet notes. Every block of numbers names its source.
//
// Traffic numbers come from one website analytics connector, the Source
// menu's (with two or more), else the primary, and only from it; the
// search and ad cards from their own connectors, every one with `group=ID`.
// The range, Compare, chart step and filters live in the address
// (lib/analytics-search.ts), as on the Analytics page.
//
// Controls never move: the heading with the controls and the Filter row come first and
// keep their heights (the chip row is 24px in every state); cards that load
// later keep their places with skeletons of the same size, and which
// sections show is decided from the project's connectors, known before any number.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ChartNoAxesColumn, FileText } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChipDot, ChipRow, chipClass } from "../../components/report/Chips.tsx";
import { useGlance } from "../../components/report/cards-data.ts";
import { LinksSection } from "../../components/report/Links.tsx";
import { GroupBacklinks, InternalLinksCard } from "../../components/report/LinksCards.tsx";
import { GlanceWithoutAnalytics } from "../../components/report/ReportGlance.tsx";
import { SearchCards } from "../../components/report/SearchCards.tsx";
import { ConnectLine, ReportSection } from "../../components/report/Section.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import {
  addValue,
  type Change,
  capabilitiesQuery,
  compareOf,
  copyNote,
  customError,
  daysZoneNote,
  type FilterKey,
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
  withChoice,
  withFilters,
} from "../../lib/analytics.ts";
import { connectorNumbers, withReachFloor } from "../../lib/analytics-glance.ts";
import { cardDefs, periodLine, type RowFilter, rangeValue } from "../../lib/analytics-page.ts";
import { api, type Project } from "../../lib/api.ts";
import { cardParams, shownDaysOf } from "../../lib/cards.ts";
import { shortServiceName } from "../../lib/connector-name.ts";
import { isAd, isAnalytics, isRawOnly } from "../../lib/connectors.ts";
import { rangeName, rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import {
  enginesOf,
  groupSearch,
  pageFiltersOf,
  type ReachAnswer,
  rangeParams,
  shareMetric,
  siteSearch,
} from "../../lib/group-dashboard.ts";
import { type MetricFilter, metricFiltersOf, withMetricFilters } from "../../lib/metric-filters.ts";
import { groupNumbersQuery, type PageGroup } from "../../lib/page-groups.ts";
import { type StatusChip, searchTiles } from "../../lib/page-report.ts";
import { plainNotes } from "../../lib/plain-notes.ts";
import {
  analyticsSource,
  groupChips,
  groupRevenueTiles,
  reportTileCount,
  revenueSource,
  searchSource,
  sourceMenu,
} from "../../lib/report-cards.ts";
import { filterCountry } from "../../lib/source-icons.ts";
import { today as todayIn } from "../../lib/sync-history.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { FullListDialog, ListCard, type Opened } from "../analytics/cards.tsx";
import { ControlsHeader } from "../analytics/controls.tsx";
import { PageFilters } from "../analytics/filters.tsx";
import { Glance } from "../analytics/glance.tsx";
import { FootNotes, Warnings } from "../analytics/page.tsx";
import { useStats } from "../analytics/parts.tsx";
import {
  GroupRevenue,
  HealthCards,
  ReachCard,
  SectionBoundary,
  useGroupAdsTotals,
  useGroupHealth,
  useGroupSearch,
} from "./cards.tsx";
import { useNoViews } from "./pages.tsx";
import { ShareOfSite } from "./share.tsx";

const route = getRouteApi("/p/$slug/groups/$groupId");

export function GroupDashboard({
  project,
  group,
  canEdit,
  onEdit,
  heading,
}: {
  project: Project;
  group: PageGroup;
  canEdit: boolean;
  onEdit: () => void;
  /** The group's heading, on the left of the controls (group.tsx). */
  heading: ReactNode;
}) {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const tz = project.timeZone;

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
  // The analytics tool every traffic number comes from: the Source menu's, else the primary.
  const menu = sourceMenu(connectors, search);
  const tool = primary ? menu.tool : undefined;
  const types = connectors.map((c) => c.type);
  const engines = enginesOf(types);
  const hasAds = types.some(isAd);

  const filters = useMemo(() => pageFiltersOf(search), [search]);
  const metricFilters = useMemo(() => metricFiltersOf(search), [search]);
  const hasFilters = filters.length > 0 || metricFilters.length > 0;
  const gSearch = useMemo(() => groupSearch(search, group.id), [search, group.id]);
  const sSearch = useMemo(() => siteSearch(search), [search]);
  const setFilters = useCallback(
    (next: (now: PageFilter[]) => PageFilter[]) =>
      void navigate({
        // The group is the page's, never the address's.
        search: (prev) => withFilters(prev, next(pageFiltersOf(prev))),
        resetScroll: false,
      }),
    [navigate],
  );
  const headingRef = useRef<HTMLDivElement>(null);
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

  const compare = compareOf(search);
  const badDates = customError(search);
  const nameNow = rangeName(resolveRange(rangeValue(search, today), { today }));

  // ---- Website analytics (the tool connector) ----
  const capsQuery = useQuery({ ...capabilitiesQuery(project.id), enabled: !!tool });
  const caps = capsQuery.data?.connectors.find((c) => c.connectorId === tool?.id);
  const capsKnown = !capsQuery.isPending;
  const cards = useMemo(() => cardDefs({ groups: false }), []);
  const connectorId = tool?.id ?? "";
  const params = useCallback(
    (extra: Record<string, string> = {}) =>
      tool ? statsParams(gSearch, connectorId, extra) : null,
    [gSearch, connectorId, tool],
  );
  // The site's numbers (the same range and filters, no group): for Share of site.
  const siteParams = useCallback(
    (extra: Record<string, string> = {}) =>
      tool ? statsParams(sSearch, connectorId, extra) : null,
    [sSearch, connectorId, tool],
  );
  const overview = useStats<OverviewAnswer>(project.id, "overview", params());
  const siteOverview = useStats<OverviewAnswer>(project.id, "overview", siteParams());
  // "How visits reach" (the same query as its card): visits that started in
  // the group are a lower bound of its visits, so a Visits range never starts
  // below the number that card shows (withReachFloor says when that's sound).
  const reachParams = rangeParams(params());
  const reach = useQuery({
    queryKey: ["group-reach", project.id, group.id, reachParams?.toString()],
    queryFn: () =>
      api<ReachAnswer>(
        `/projects/${encodeURIComponent(project.id)}/groups/${encodeURIComponent(group.id)}/reach?${reachParams}`,
      ),
    enabled: !!reachParams && !!tool && !hasFilters,
    placeholderData: keepPreviousData,
  });
  const floored = useMemo(
    () =>
      withReachFloor(
        overview.data,
        reach.isPlaceholderData ? undefined : reach.data,
        hasFilters,
        now,
      ),
    [overview.data, reach.data, reach.isPlaceholderData, hasFilters, now],
  );
  const glanceOverview = useMemo(
    () => ({ ...overview, data: floored }) as typeof overview,
    [overview, floored],
  );
  const days = overview.isPlaceholderData ? undefined : overview.data?.meta.days;
  const hasRaw = caps ? !!caps.raw : true;
  const hoursKnown = capsKnown && (!caps?.totals || !caps.raw || days !== undefined);
  const hours = hasRaw && (caps?.totals ? days !== "totals" : true);
  const firstDay = [caps?.raw?.from, caps?.totals?.from].filter(Boolean).sort()[0];
  // The date picker's first day: the earliest any analytics tool has, as on
  // Traffic, so switching Source never changes what can be picked (days
  // before the source's own first day are its empty days).
  const minDate = capsQuery.data?.connectors
    .filter((c) => connectors.some((t) => t.id === c.connectorId && isAnalytics(t.type)))
    .flatMap((c) => [c.raw?.from, c.totals?.from])
    .filter(Boolean)
    .sort()[0];
  const length = rangeDays(search, today, firstDay);
  const step = pickStep(length, hours, search.step);
  const ownStep = pickStep(length, hours);
  const waitForHours = pickStep(length, true, search.step) === "hour" && !hoursKnown;
  const chartParams = waitForHours ? null : params({ step });
  // The same query as Glance's own chart (one request): the steps the search tiles follow.
  const overTime = useStats<OverTimeAnswer>(project.id, "over-time", chartParams);
  const siteOverTime = useStats<OverTimeAnswer>(
    project.id,
    "over-time",
    waitForHours ? null : siteParams({ step }),
  );
  const share = useMemo(
    () => shareMetric(overview.data, siteOverview.data, overTime.data, siteOverTime.data, compare),
    [overview.data, siteOverview.data, overTime.data, siteOverTime.data, compare],
  );
  const shareFailed =
    (overview.isError && !overview.data) || (siteOverview.isError && !siteOverview.data);
  const starts = useMemo(() => (overTime.data?.points ?? []).map((p) => p.time), [overTime.data]);
  const shownStep: StepKey = overTime.data?.step ?? step;

  // ---- Search and revenue (their own connectors, with group=ID) ----
  const searchData = useGroupSearch(project.id, group.id, engines, search);
  const searchMetrics = useMemo(
    () =>
      engines.length
        ? searchTiles({
            google: searchData.gTotals.data ?? undefined,
            bing: searchData.bTotals.data ?? undefined,
            hasGoogle: searchData.google,
            hasBing: searchData.bing,
            starts,
            step: shownStep,
            compare,
          })
        : [],
    [
      engines.length,
      searchData.google,
      searchData.bing,
      searchData.gTotals.data,
      searchData.bTotals.data,
      starts,
      shownStep,
      compare,
    ],
  );
  const adsTotals = useGroupAdsTotals(project.id, group.id, search, hasAds);
  const revenueMetrics = useMemo(
    () => (hasAds ? groupRevenueTiles(adsTotals.data) : null),
    [hasAds, adsTotals.data],
  );
  const adConnectors = useMemo(() => connectors.filter((c) => isAd(c.type)), [connectors]);
  const adNames = useMemo(() => new Map(adConnectors.map((c) => [c.id, c.name])), [adConnectors]);
  const adSource = revenueSource(adConnectors.map((c) => c.type));
  const source = analyticsSource(tool?.type);
  // Every Quick glance number and its source: one answer (cards/glance).
  const glance = useGlance(
    project.id,
    cardParams(search, { group: group.id }, tool ? { source: tool.id } : {}),
  );
  const report = useMemo(
    () => ({ source, glance, search: searchMetrics, revenue: revenueMetrics }),
    [source, glance, searchMetrics, revenueMetrics],
  );
  // Pages in the group, counted from the same Source as every traffic number
  // (null while counting, or when they can't be counted). A second answer, so
  // the name shows at once.
  const counted = useQuery(groupNumbersQuery(project.id, tool?.id));
  const pages = counted.data?.numbers.get(group.id)?.pages ?? null;
  const counting = counted.isPending;
  const healthRange = rangeParams(statsParams(search, connectorId));
  const health = useGroupHealth(project.id, group.id, healthRange);
  const chips = groupChips(pages, health.data);

  const meta = overview.isPlaceholderData ? undefined : overview.data?.meta;
  const resolved = resolveRange(rangeValue(search, today), { today });
  const period = periodLine(rangeNameAndDates(resolved, meta?.range), compare);
  const shownDays = useMemo(
    () => shownDaysOf({ from: resolved.from, to: resolved.to, preset: resolved.preset }, compare),
    [resolved.from, resolved.to, resolved.preset, compare],
  );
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
    rawOnly: tool ? isRawOnly(tool.type) : false,
    params: (extra: Record<string, string>) => params(extra),
    caps,
    service: tool ? shortServiceName(tool.type) : "",
    hostname: project.hostnames?.[0],
    filtered: hasFilters,
    country: filterCountry(filters),
    onFilter,
    // Said once by Quick glance's warning line (from over-time): the cards don't repeat it.
    overviewLeftOut: leftOutNote(overTime.data?.meta, overTime.data?.step === "hour"),
  };

  const [opened, setOpened] = useState<Opened | null>(null);
  const noViews = useNoViews({
    projectId: project.id,
    groupId: group.id,
    params: tool ? params() : null,
    pages,
    hostname: project.hostnames?.[0],
    open: opened?.by === "no_views",
  });

  const empty = pages === 0;
  const pagesCard = cards.find((c) => c.id === "pages");
  const listCards = cards.filter((c) => c.id !== "pages");

  return (
    <div className="@container flex flex-col gap-4">
      {/* The group's heading and chips, the range (with its arrows) and
          Compare on its right: the layout every page with the controls shares. */}
      <ControlsHeader
        search={search}
        today={today}
        timeZone={tz}
        weekStart={project.weekStart}
        minDate={minDate ?? undefined}
        sources={menu.sources}
        onChange={setChoice}
      >
        <div ref={headingRef} tabIndex={-1} className="flex min-w-0 flex-col gap-1.5 outline-none">
          {heading}
          <GroupChips chips={chips} counting={counting} />
        </div>
      </ControlsHeader>

      {tool && (
        <PageFilters
          projectId={project.id}
          connectorId={tool.id}
          // Value lists are the group's: the group filter rides along, unseen.
          search={gSearch}
          filters={filters}
          caps={caps}
          meta={meta}
          basis={basis}
          overviewError={meta ? undefined : overview.isError ? overview.error : undefined}
          onOverviewRetry={() => void overview.refetch()}
          rawOnly={isRawOnly(tool.type)}
          service={shared.service}
          rangeName={nameNow}
          groups={false}
          onApply={setFilters}
          onRemove={removeFilter}
          onClearAll={clearFilters}
          onMetricFiltersChange={setMetricFilters}
          resolvedRange={resolved.from ? { start: resolved.from, end: resolved.to } : undefined}
          period={badDates ? null : period}
          periodTip={daysZoneNote(tz, overview.data?.meta, shared.service)}
        />
      )}

      {/* Under the Filter row, so a warning never moves the range, Compare
          or Filter. The warnings that come with the answer (still copying,
          days left out) are in Quick glance's note instead, a place of one
          fixed height, so nothing under them moves either. */}
      {tool && (
        <Warnings
          badDates={badDates}
          notReady={caps && !caps.ready ? (caps.message ?? null) : undefined}
          copy={null}
          leftOut={null}
        />
      )}

      {badDates ? null : empty ? (
        <EmptyStatePresentational
          icon={FileText}
          title="No pages in this group yet"
          description="Add pages or rules to see this group's numbers."
        >
          {canEdit && (
            <Button type="button" variant="default" onClick={onEdit}>
              Edit group
            </Button>
          )}
        </EmptyStatePresentational>
      ) : (
        <>
          {tool ? (
            <Glance
              projectId={project.id}
              overview={glanceOverview}
              chartParams={chartParams}
              step={step}
              steps={stepOptions(length, hours)}
              onStep={(v: StepKey) => setChoice({ step: v === ownStep ? "" : v })}
              compare={compare}
              periodLabel={period}
              report={report}
              // GA4's page rows have no bounce rate or visit duration.
              perPageHint={tool.type === "ga4"}
              numbers={connectorNumbers(caps)}
              filtered={hasFilters}
              service={shared.service}
              loadingCount={reportTileCount(hasAds)}
              emptyText="No visits to this group in this range."
              // Days left out are Quick glance's own note (its chart's answer).
              warning={copyNote(overview.data?.meta.copy, tool.name)}
              noteInTip
            />
          ) : (
            <GlanceWithoutAnalytics
              glance={glance}
              search={searchMetrics}
              revenue={revenueMetrics}
              periodLabel={period}
              compare={compare}
              shown={shownDays}
            />
          )}

          <ReportSection anchor={anchor("traffic")} title="Traffic" source={source}>
            {tool ? (
              <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
                {/* The group's part of the site's pageviews: one slim line over the cards. */}
                <div className="@container @min-[680px]:col-span-2">
                  <ShareOfSite
                    metric={share}
                    loading={!shareFailed && (overview.isPending || siteOverview.isPending)}
                    failed={shareFailed}
                    onRetry={() => {
                      if (overview.isError) void overview.refetch();
                      if (siteOverview.isError) void siteOverview.refetch();
                    }}
                    busy={reloading(overview) || reloading(siteOverview)}
                  />
                </div>
                {listCards.map((card) => (
                  <ListCard
                    key={card.id}
                    card={card}
                    onViewAll={(c, by) => setOpened({ card: c, by })}
                    keepHeight
                    {...shared}
                  />
                ))}
                <ReachCard
                  projectId={project.id}
                  group={group}
                  params={params()}
                  service={shared.service}
                />
              </div>
            ) : (
              <NoAnalytics project={project} canEdit={canEdit} />
            )}
          </ReportSection>

          <ReportSection
            anchor={anchor("search")}
            title="Search"
            source={searchSource(searchData.google, searchData.bing)}
          >
            {engines.length ? (
              <SectionBoundary what="the search numbers">
                <SearchCards data={searchData} compare={compare} what="group" />
              </SectionBoundary>
            ) : (
              <ConnectLine>
                Connect Google Search Console or Bing to see this group's clicks and search terms.
              </ConnectLine>
            )}
          </ReportSection>

          {/* Google, Bing and Pragnatics' own site check: each card is named for its source. */}
          <ReportSection anchor={anchor("indexing")} title="Indexing">
            <SectionBoundary what="the index status">
              <HealthCards
                projectId={project.id}
                groupId={group.id}
                engines={engines}
                range={healthRange}
              />
            </SectionBoundary>
            {!engines.length && (
              <p className="px-1 text-xs text-foreground-lighter">
                Connect Google Search Console to see whether this group's pages are indexed, or Bing
                to see its crawl data.
              </p>
            )}
          </ReportSection>

          {/* Each card names its own source: Bing's backlinks, Pragnatics'
              own site reader for the internal links. */}
          <LinksSection
            anchor={anchor("links")}
            backlinks={
              <SectionBoundary what="the backlinks">
                <GroupBacklinks projectId={project.id} groupId={group.id} />
              </SectionBoundary>
            }
            internalLinks={
              <SectionBoundary what="the internal links">
                <InternalLinksCard
                  projectId={project.id}
                  scope={{ group: group.id }}
                  hostname={project.hostnames?.[0]}
                />
              </SectionBoundary>
            }
          />

          <ReportSection anchor={anchor("revenue")} title="Revenue" source={adSource}>
            {hasAds ? (
              <SectionBoundary what="the revenue">
                <GroupRevenue
                  projectId={project.id}
                  groupId={group.id}
                  search={search}
                  hostname={project.hostnames?.[0]}
                  names={adNames}
                />
              </SectionBoundary>
            ) : (
              <ConnectLine>Connect an ad network to see this group's revenue.</ConnectLine>
            )}
          </ReportSection>

          {tool && pagesCard && (
            <ReportSection anchor={anchor("pages")} title="Pages" source={source}>
              <ListCard
                card={pagesCard}
                onViewAll={(card, by) => setOpened({ card, by })}
                footer={noViews.footer(() => setOpened({ card: "pages", by: "no_views" }))}
                keepHeight
                {...shared}
              />
            </ReportSection>
          )}

          {tool && (
            <FullListDialog
              opened={opened}
              onOpenChange={setOpened}
              cards={cards}
              extra={noViews.extra}
              {...shared}
            />
          )}
        </>
      )}

      {tool && (
        <FootNotes
          // Whose days these are: in the period line's ⓘ; a range, in its tile's ⓘ.
          // In plain words, each once; Quick glance says what is before the
          // connector's first data, the filter bar names unknown groups (plainNotes).
          notes={plainNotes(
            (meta?.notes ?? []).filter((n) => n !== meta?.notInYet),
            shared.service,
          )}
        />
      )}
    </div>
  );
}

/** The element id a chip jumps to. */
const anchor = (id: string) => `group-${id}`;

/**
 * The group's chips under its name (the report cards' row): its pages, then
 * Google's index answers. 24px tall in every state, so nothing moves.
 */
function GroupChips({ chips, counting }: { chips: StatusChip[]; counting: boolean }) {
  if (counting && chips.length === 0) return <ChipRow loading />;
  return (
    <ChipRow>
      {chips.map((c) => (
        <li key={c.id} className="shrink-0">
          <a href={`#${anchor(c.section ?? "pages")}`} className={chipClass(c.tone)}>
            <ChipDot tone={c.tone} />
            {c.label}
          </a>
        </li>
      ))}
      {!counting && !chips.some((c) => c.id === "pages") && (
        <li className="shrink-0">
          <span className={chipClass("neutral", false)}>Pages can't be counted now</span>
        </li>
      )}
    </ChipRow>
  );
}

/** No website analytics connector: what to connect, in the place of the numbers. */
function NoAnalytics({ project, canEdit }: { project: Project; canEdit: boolean }) {
  return (
    <EmptyStatePresentational
      icon={ChartNoAxesColumn}
      title="No traffic numbers yet"
      description="Add the Pragnatics tag, Umami or Google Analytics to see this group's visitors, pages and sources."
    >
      {canEdit && (
        <Button asChild variant="default">
          <Link to="/p/$slug/settings/connectors" params={{ slug: project.slug }}>
            Connect analytics
          </Link>
        </Button>
      )}
    </EmptyStatePresentational>
  );
}
