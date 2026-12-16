// /p/SLUG/connectors/CONNECTOR_ID for a Bing Webmaster Tools connector: the
// site's Bing search numbers on one page, built from the dashboard components
// like the website analytics page (routes/analytics/). Top to bottom: the
// header with the range and compare controls (PageHeader), the Filter row
// (one field, Page) with the period line on its right, Quick glance (Clicks,
// Impressions, CTR, Avg position), the Pages card and its Full list, and last
// the quiet notes. A range with no Bing day shows one plain line instead of
// the numbers, never zeros.
//
// Two tabs under the header: Overview (here) and Crawl (`?view=crawl`,
// crawl.tsx), with the header and its controls at the same places. The
// Crawl tab has no Filter row (its numbers are the whole site's): only the
// period line, where the Filter row puts it.
//
// Bing is 2 to 3 days behind: the presets end at its newest day (the API's
// `meta.newestDay`), the next arrow stops there, and the period line shows
// the days the API served (`meta.range`). Days are UTC days. Clicks,
// impressions and CTR are the site's daily totals; position and anything
// filtered by page come from Bing's top 100 pages per week, so those charts
// are weekly. Only Pragnatics' copy is read (`GET bing/totals`, `bing/pages`);
// always for this page's connector (`connector=ID`, through
// lib/search-connector.ts): a project can have several, one per site.
// Everything the person picks lives in the address (lib/analytics-search.ts),
// so back, forward and links keep it.
//
// Contract: docs/api.md, "Bing Webmaster Tools".

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { DropdownButton } from "../../components/dashboard/DropdownButton.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import { QuickGlance } from "../../components/dashboard/QuickGlance.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { PeriodLine } from "../../components/site/SiteHeader.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import { useToday } from "../../hooks/use-today.ts";
import {
  addValue,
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
import { api, type Connector, type Project } from "../../lib/api.ts";
import {
  BING_PRESETS,
  BING_TIME_ZONE,
  type BingTotalsAnswer,
  bingFilters,
  bingMetrics,
  bingParams,
  bingPeriodLine,
  bingStep,
  chartNote,
  footNotes,
  lastOf,
  NO_WEEK_FILTERED,
  newestText,
  noDataText,
  weeksText,
} from "../../lib/bing-page.ts";
import { serviceName } from "../../lib/connectors.ts";
import { type BingCrawlAnswer, viewOf } from "../../lib/crawl.ts";
import { rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import { forConnector, SearchConnectorContext } from "../../lib/search-connector.ts";
import { legendLabels } from "../../lib/search-numbers.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { PageHeader } from "../analytics/controls.tsx";
import { ViewTabs } from "../search/crawl.tsx";
import { BingFilters } from "./filters.tsx";
import { PagesCard, PagesFullList } from "./pages.tsx";

const BingCrawl = lazy(() => import("./crawl.tsx").then((m) => ({ default: m.BingCrawl })));

const route = getRouteApi("/p/$slug/connectors/$connectorId");

export function BingPage({ project, connector }: { project: Project; connector: Connector }) {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const view = viewOf(search);
  const service = serviceName(connector.type);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // Bing's days are UTC days.
  const today = useToday(BING_TIME_ZONE);

  const setChoice = useCallback(
    (change: Change) =>
      void navigate({ search: (prev) => withChoice(prev, change), resetScroll: false }),
    [navigate],
  );

  const filters = useMemo(() => bingFilters(filtersOf(search)), [search]);
  const filtered = filters.length > 0;
  /** Every filter at once, into the address (back and forward keep them). */
  const setFilters = useCallback(
    (next: (now: PageFilter[]) => PageFilter[]) =>
      void navigate({
        search: (prev) => withFilters(prev, next(bingFilters(filtersOf(prev)))),
        resetScroll: false,
      }),
    [navigate],
  );
  const onFilter = useCallback(
    (page: string) => setFilters((now) => addValue(now, "page", page)),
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
  const totalsParams = bingParams(search, filters, {}, { compare: true });
  const totals = useQuery({
    queryKey: ["bing", project.id, connector.id, "totals", totalsParams?.toString()],
    queryFn: () =>
      api<BingTotalsAnswer>(
        forConnector(
          `/projects/${encodeURIComponent(project.id)}/bing/totals?${totalsParams}`,
          connector.id,
        ),
      ),
    enabled: !!totalsParams && view === "overview",
    placeholderData: keepPreviousData,
  });
  // The Crawl tab's numbers: Bing's crawl days, one day fresher than its
  // totals, so its presets end a day later. No page filter: crawl numbers are
  // the whole site's.
  const crawlParams = bingParams(search, [], {}, { compare: true });
  const crawl = useQuery({
    queryKey: ["bing", project.id, connector.id, "crawl", crawlParams?.toString()],
    queryFn: () =>
      api<BingCrawlAnswer>(
        forConnector(
          `/projects/${encodeURIComponent(project.id)}/bing/crawl?${crawlParams}`,
          connector.id,
        ),
      ),
    enabled: !!crawlParams && view === "crawl",
    placeholderData: keepPreviousData,
  });
  const shown = view === "crawl" ? crawl : totals;
  // This range's answer (not the last one, kept while the new one loads).
  const meta = shown.isPlaceholderData ? undefined : shown.data?.meta;
  // Bing's first and newest day, from any answer: they don't change with the range.
  const known = shown.data?.meta;
  const lastDay = known?.newestDay ?? undefined;
  const minDate = known?.firstDay ?? undefined;

  // The range alone (no page filter, no compare): sitemap growth counts from its start.
  const rangeParams = bingParams(search, [])?.toString() ?? null;
  const listParams = useCallback(
    (extra: Record<string, string>) => bingParams(search, filters, extra),
    [search, filters],
  );
  // The Crawl tab's lists: the whole site's, never the Overview's page filter.
  const crawlListParams = useCallback(
    (extra: Record<string, string>) => bingParams(search, [], extra),
    [search],
  );

  const badDates = customError(search);
  // "Last 30 days, 30 Oct – 28 Nov 2026": the days the API served once it answers.
  const name = rangeNameAndDates(
    resolveRange(rangeValue(search, lastDay ?? today), { today, lastDay, minDate }),
    meta ? { start: meta.range.start, end: lastOf(meta.range) } : undefined,
  );
  const period = bingPeriodLine(name, compare, meta);
  const empty = noDataText(meta);

  const [selected, setSelected] = useState("clicks");
  const step = bingStep(selected, filtered, search.step);
  const metrics = useMemo(
    () =>
      totals.data
        ? bingMetrics(totals.data, compare, bingStep("clicks", filtered, search.step), filtered)
        : [],
    [totals.data, compare, filtered, search.step],
  );
  const shownMeta = totals.data?.meta;
  const legend =
    shownMeta && step === "week"
      ? {
          current: `Weeks ${weeksText(shownMeta.weeks, false) ?? ""}`.trim(),
          earlier: shownMeta.previous ? weeksText(shownMeta.previous.weeks, false) : null,
        }
      : shownMeta
        ? legendLabels(shownMeta.range, shownMeta.previous)
        : null;
  const note = chartNote(shownMeta, selected, filtered, step);
  const foot = footNotes(meta?.notes);
  const noWeek = step === "week" && shownMeta?.weeks.count === 0;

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
          timeZone={BING_TIME_ZONE}
          weekStart={project.weekStart}
          minDate={minDate}
          lastDay={lastDay}
          presets={BING_PRESETS}
          onChange={setChoice}
        />

        <ViewTabs view={view} />

        {badDates && (
          <Note look="quiet" kind="warning">
            {badDates}
          </Note>
        )}

        {view === "crawl" ? (
          // No page filter here: only the period line, where the Filter row puts it.
          <PeriodLine tip="Days are UTC, as Bing gives them. Weekly numbers count full Friday to Thursday weeks.">
            {badDates ? null : period}
          </PeriodLine>
        ) : (
          <BingFilters
            projectId={project.id}
            search={search}
            filters={filters}
            onApply={setFilters}
            onRemove={removeFilter}
            onClearAll={clearFilters}
            period={badDates ? null : period}
            periodTip="Days are UTC, as Bing gives them. Weekly numbers count full Friday to Thursday weeks."
          />
        )}

        {view === "crawl" ? (
          badDates ? null : (
            <Suspense fallback={<Skeleton className="h-80 w-full rounded-lg" />}>
              <BingCrawl
                projectId={project.id}
                crawl={crawl}
                compare={compare}
                period={period}
                empty={empty}
                listParams={crawlListParams}
                rangeParams={rangeParams}
                slug={project.slug}
                search={search}
                today={today}
              />
            </Suspense>
          )
        ) : badDates ? null : empty || (filtered && noWeek) ? (
          // Never zeros: a range with no Bing day (or, filtered, no whole
          // week) says so, plainly, once.
          <p className="py-10 text-center text-sm text-foreground-light">
            {empty ?? NO_WEEK_FILTERED}
          </p>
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
              step={step}
              loading={totals.isPending}
              loadingCount={4}
              error={totals.isError && !totals.data ? totals.error : undefined}
              onRetry={() => void totals.refetch()}
              busy={reloading(totals)}
              emptyText={noWeek ? "No whole Bing week in this range." : "Nothing in this range."}
              // The chart's note in an ⓘ left of the step menu: the menu stays put.
              chartControls={(late) => (
                <>
                  {note && !late && <InfoTip label="About this chart">{note}</InfoTip>}
                  <DropdownButton
                    variant="quiet"
                    label="Chart step"
                    align="end"
                    value={step}
                    onChange={(v) => setChoice({ step: v === "day" ? "" : v })}
                    options={[
                      {
                        value: "day",
                        label: "By day",
                        disabled: step === "week" && (filtered || selected === "position"),
                        reason: filtered
                          ? "Bing gives a page's numbers only per week."
                          : "Bing gives position only per week.",
                      },
                      { value: "week", label: "By week" },
                    ]}
                  />
                </>
              )}
            />

            <PagesCard
              projectId={project.id}
              params={listParams}
              filtered={filtered}
              onFilter={onFilter}
              onViewAll={() => setListOpen(true)}
            />
            <PagesFullList
              open={listOpen}
              onOpenChange={setListOpen}
              projectId={project.id}
              params={listParams}
              onFilter={onFilter}
            />
          </>
        )}

        {view === "overview" && foot.length > 0 && (
          <div className="flex flex-col gap-1.5 border-t pt-4">
            {foot.map((n) => (
              <Note key={n} look="quiet">
                {n}
              </Note>
            ))}
          </div>
        )}
      </div>
    </SearchConnectorContext.Provider>
  );
}
