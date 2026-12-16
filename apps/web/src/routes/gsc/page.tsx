// /p/SLUG/connectors/CONNECTOR_ID for a Google Search Console connector: the
// site's Google search numbers on one page, built from the dashboard
// components like the Bing page (routes/bing/). Top to bottom: the header
// with the range and compare controls (PageHeader), the Filter row (the
// search type, then one of Page, Country or Device) with the period line on
// its right, Quick glance (Clicks, Impressions, CTR, Avg position), the Pages
// card and its Full list, Countries and Devices, and last the quiet notes. A
// range with no Search Console day shows one plain line instead of the
// numbers, never zeros.
//
// Search Console's newest days come a day or two late and Google keeps
// processing them for a while: the presets end at its newest day (the API's
// `meta.newestDay`), the next arrow stops there, the period line shows the
// days the API served (`meta.range`), and days still being processed show
// lighter on the chart with a quiet note. Days are Pacific days. Only
// Pragnatics' copy is read (`GET gsc/totals`, `gsc/pages`, `gsc/countries`,
// `gsc/devices`), always for this page's connector (`connector=ID`, through
// lib/search-connector.ts): a project can have several, one per site.
// Everything the person picks lives in the
// address (lib/analytics-search.ts: `?type=image` for another search type),
// so back, forward and links keep it.
//
// Two tabs under the header: Overview (here) and Crawl (`?view=crawl`,
// crawl.tsx), with the header and its controls at the same places.
//
// Contract: docs/api.md, "Google Search Console".

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import { QuickGlance } from "../../components/dashboard/QuickGlance.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import { useToday } from "../../hooks/use-today.ts";
import {
  type Change,
  compareOf,
  customError,
  type FilterKey,
  filtersOf,
  type PageFilter,
  setFilter,
  withChoice,
  withFilters,
} from "../../lib/analytics.ts";
import { earlierLabel, rangeValue } from "../../lib/analytics-page.ts";
import type { SearchTypeKey } from "../../lib/analytics-search.ts";
import { api, type Connector, type Project } from "../../lib/api.ts";
import { serviceName } from "../../lib/connectors.ts";
import { NOT_A_RANGE, viewOf } from "../../lib/crawl.ts";
import { rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import {
  footNotes,
  freshNote,
  GSC_TIME_ZONE,
  type GscField,
  type GscTotalsAnswer,
  gscFieldState,
  gscFilters,
  gscMetrics,
  gscParams,
  gscPeriodLine,
  gscPresets,
  lastOf,
  newestText,
  noDataText,
  typeOf,
  withRowValue,
  withType,
} from "../../lib/gsc-page.ts";
import { forConnector, SearchConnectorContext } from "../../lib/search-connector.ts";
import { legendLabels } from "../../lib/search-numbers.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { PageHeader } from "../analytics/controls.tsx";
import { ViewTabs } from "../search/crawl.tsx";
import { GscFilters } from "./filters.tsx";
import { GscBreakdownCard, GscPagesCard, GscPagesFullList } from "./lists.tsx";

const GscCrawl = lazy(() => import("./crawl.tsx").then((m) => ({ default: m.GscCrawl })));

const route = getRouteApi("/p/$slug/connectors/$connectorId");

export function GscPage({ project, connector }: { project: Project; connector: Connector }) {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const view = viewOf(search);
  const service = serviceName(connector.type);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Google's days are Pacific days.
  const today = useToday(GSC_TIME_ZONE);

  const setChoice = useCallback(
    (change: Change) =>
      void navigate({ search: (prev) => withChoice(prev, change), resetScroll: false }),
    [navigate],
  );
  const setType = useCallback(
    (type: SearchTypeKey) =>
      void navigate({ search: (prev) => withType(prev, type), resetScroll: false }),
    [navigate],
  );

  const filters = useMemo(() => gscFilters(filtersOf(search)), [search]);
  /** Every filter at once, into the address (back and forward keep them). */
  const setFilters = useCallback(
    (next: (now: PageFilter[]) => PageFilter[]) =>
      void navigate({
        // One field at a time: the address keeps only what the page shows.
        search: (prev) => withFilters(prev, gscFilters(next(gscFilters(filtersOf(prev))))),
        resetScroll: false,
      }),
    [navigate],
  );
  // A row click: one more value on that field's chip. A filter on the same
  // rows stays (Page and Page group); another (Country, Device) is replaced.
  const onFilter = useCallback(
    (field: GscField, value: string) => setFilters((now) => withRowValue(now, field, value)),
    [setFilters],
  );
  const removeFilter = (field: FilterKey) => {
    if (filters.length === 1) headingRef.current?.focus();
    setFilters((now) => setFilter(now, field, []));
  };
  const clearFilters = () => {
    headingRef.current?.focus();
    setFilters(() => []);
  };

  const compare = compareOf(search);
  const totalsParams = gscParams(search, filters, {}, { compare: true });
  const totals = useQuery({
    queryKey: ["gsc", project.id, connector.id, "totals", totalsParams?.toString()],
    queryFn: () =>
      api<GscTotalsAnswer>(
        forConnector(
          `/projects/${encodeURIComponent(project.id)}/gsc/totals?${totalsParams}`,
          connector.id,
        ),
      ),
    enabled: !!totalsParams,
    placeholderData: keepPreviousData,
  });
  // This range's answer (not the last one, kept while the new one loads).
  const meta = totals.isPlaceholderData ? undefined : totals.data?.meta;
  // The type's first and newest day, from any answer of this type.
  const known = totals.data?.meta;
  const lastDay = known?.newestDay ?? undefined;
  const minDate = known?.firstDay ?? undefined;
  const presets = useMemo(() => gscPresets(lastDay, today), [lastDay, today]);

  const listParams = useCallback(
    (extra: Record<string, string>) => gscParams(search, filters, extra),
    [search, filters],
  );

  const badDates = customError(search);
  // "Last 30 days, 1 – 30 Nov 2026": the days the API served once it answers.
  const name = rangeNameAndDates(
    resolveRange(rangeValue(search, lastDay ?? today), { today, lastDay, minDate }),
    meta ? { start: meta.range.start, end: lastOf(meta.range) } : undefined,
  );
  const period = gscPeriodLine(name, compare, meta);
  const empty = noDataText(meta);

  const [selected, setSelected] = useState("clicks");
  const metrics = useMemo(
    () => (totals.data ? gscMetrics(totals.data, compare) : []),
    [totals.data, compare],
  );
  const shownMeta = totals.data?.meta;
  const legend = shownMeta ? legendLabels(shownMeta.range, shownMeta.previous) : null;
  const fresh = freshNote(shownMeta);
  const foot = footNotes(meta);

  const [listOpen, setListOpen] = useState(false);

  return (
    // Every answer under it is this connector's (a project can have several).
    <SearchConnectorContext.Provider value={connector.id}>
      <div className="@container flex flex-col gap-4">
        <PageHeader
          connector={connector}
          service={service}
          synced={newestText(known)}
          headingRef={headingRef}
          search={search}
          today={today}
          timeZone={GSC_TIME_ZONE}
          weekStart={project.weekStart}
          minDate={minDate}
          lastDay={lastDay}
          presets={presets}
          // Crawl data is Google's newest answers, not a range: the controls
          // stay in place, greyed, with the reason in their titles.
          off={view === "crawl" ? NOT_A_RANGE : undefined}
          onChange={setChoice}
        />

        <ViewTabs view={view} />

        {view === "crawl" ? (
          <Suspense fallback={<Skeleton className="h-80 w-full rounded-lg" />}>
            <GscCrawlTab projectId={project.id} today={today} />
          </Suspense>
        ) : (
          <>
            {badDates && (
              <Note look="quiet" kind="warning">
                {badDates}
              </Note>
            )}

            <GscFilters
              projectId={project.id}
              search={search}
              filters={filters}
              types={known?.types}
              fieldInfo={meta?.filterFields}
              onType={setType}
              onApply={setFilters}
              onRemove={removeFilter}
              onClearAll={clearFilters}
              period={badDates ? null : period}
              periodTip="Days are Pacific Time, as Google gives them."
            />

            {badDates ? null : empty ? (
              // Never zeros: a range with no Search Console day says so, plainly.
              <p className="py-10 text-center text-sm text-foreground-light">{empty}</p>
            ) : (
              <>
                <QuickGlance
                  hideTitle
                  hidePeriod
                  metrics={metrics}
                  selected={selected}
                  onSelect={setSelected}
                  periodLabel={period}
                  currentLabel={legend?.current ?? "This period"}
                  earlierLabel={legend?.earlier ?? earlierLabel(compare)}
                  freshLabel="Still processing"
                  loading={totals.isPending}
                  loadingCount={4}
                  error={totals.isError && !totals.data ? totals.error : undefined}
                  onRetry={() => void totals.refetch()}
                  busy={reloading(totals)}
                  emptyText="Nothing in this range."
                  // The days still processing, in an ⓘ by the chart's controls
                  // (none when every day is final): nothing over the chart moves.
                  chartControls={(late) =>
                    fresh && !late ? <InfoTip label="About these days">{fresh}</InfoTip> : null
                  }
                />

                <GscPagesCard
                  projectId={project.id}
                  params={listParams}
                  filters={filters}
                  onFilter={onFilter}
                  onViewAll={() => setListOpen(true)}
                />
                <GscPagesFullList
                  open={listOpen}
                  onOpenChange={setListOpen}
                  projectId={project.id}
                  params={listParams}
                  onFilter={onFilter}
                />
                <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
                  {(["country", "device"] as const).map((field) => (
                    <GscBreakdownCard
                      key={field}
                      field={field}
                      projectId={project.id}
                      params={listParams}
                      filters={filters}
                      // Shares of the clicks under the same filters, not of the card's 10 rows.
                      clicks={totals.data?.totals?.clicks}
                      off={gscFieldState(field, [], typeOf(search), meta?.filterFields).off}
                      onFilter={onFilter}
                    />
                  ))}
                </div>
              </>
            )}

            {foot.length > 0 && (
              <div className="flex flex-col gap-1.5 border-t pt-4">
                {foot.map((n) => (
                  <Note key={n} look="quiet">
                    {n}
                  </Note>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </SearchConnectorContext.Provider>
  );
}

/**
 * The Crawl tab under the tab row. Nothing here can be filtered (URL
 * inspection and sitemaps are Google's newest answers), so it has no Filter
 * row; what the tab shows is the first foot note at the bottom.
 */
function GscCrawlTab({ projectId, today }: { projectId: string; today: string }) {
  return <GscCrawl projectId={projectId} today={today} />;
}
