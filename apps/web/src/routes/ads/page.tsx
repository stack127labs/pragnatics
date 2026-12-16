// /p/SLUG/connectors/CONNECTOR_ID for an ad network connector (Google
// AdSense, Mediavine, Ezoic, Raptive, Google Ad Manager, MGID, Sovrn,
// Freestar): the site's ad revenue on one page,
// built from the dashboard components like the Bing and Search Console pages.
// Top to bottom: the header with the range and compare controls
// (PageHeader), the row under it (Show: this connector, another ad connector
// of the project, or all of them together; the Filter row, which filters by
// page group (`?group=ID`, as the group dashboard links), or the page chip
// in the page view; the period line on its right), Quick glance (Revenue, RPM, Pragnatics RPM,
// Network pageviews, Impressions, Clicks, with revenue per day on the chart),
// More numbers (every other number the networks give: CPM, viewability, …;
// a click charts it in Quick glance's chart, routes/ads/more.tsx), the Pages
// table, and last the quiet notes. A range with no ad day shows
// one plain line instead of the numbers, never zeros.
//
// The page view (`?page=KEY`, a row click): the same tiles, chart and More
// numbers (the page's own numbers) for that page alone (`GET ads/page`, asked again with the compared period's days),
// its addresses at the network, and, with every ad connector together, each
// network's share. "All ad networks" (`?ads=all`) adds the connectors up and
// is offered only when they use one currency (the API never converts);
// another connector in Show opens that connector's page with the same time
// frame.
//
// Only Pragnatics' copy is read (`GET ads/totals`, `ads/pages`, `ads/page`).
// Days are each network's own days; the picker's today is the project's.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useMemo, useRef, useState } from "react";
import { DropdownButton } from "../../components/dashboard/DropdownButton.tsx";
import { FilterChips } from "../../components/dashboard/FilterChips.tsx";
import { Note, NoteAction } from "../../components/dashboard/Note.tsx";
import { QuickGlance } from "../../components/dashboard/QuickGlance.tsx";
import { TableCard } from "../../components/dashboard/TableCard.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import { useToday } from "../../hooks/use-today.ts";
import {
  ADS_PRESETS,
  type AdsGlanceInput,
  type AdsMetricMeta,
  type AdsPageAnswer,
  type AdsTotalsAnswer,
  ALL,
  adsFilters,
  adsMetrics,
  adsParams,
  adsPeriodLine,
  adsPeriodTip,
  combinedBlocked,
  comesLate,
  currencyMixedText,
  footNotes,
  forConnector,
  freshNote,
  incompleteNote,
  lastOf,
  lateOf,
  mergeMetrics,
  mixedText,
  moreMetrics,
  newestText,
  noDataText,
  pageOf,
  partCells,
  pendingNote,
  rangeMixedText,
  tileIds,
  viewOf,
  viewOptions,
  withAll,
  withPage,
} from "../../lib/ads-page.ts";
import {
  type Change,
  compareOf,
  customError,
  filtersOf,
  type PageFilter,
  withChoice,
  withFilters,
} from "../../lib/analytics.ts";
import { earlierLabel, rangeValue } from "../../lib/analytics-page.ts";
import { api, type Connector, type Project } from "../../lib/api.ts";
import { connectorsQuery, isAd, serviceName } from "../../lib/connectors.ts";
import { rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import { legendLabels } from "../../lib/search-numbers.ts";
import { PageHeader } from "../analytics/controls.tsx";
import { AdsFilters } from "./filters.tsx";
import { MoreNumbers } from "./more.tsx";
import { AdsPagesTable } from "./pages.tsx";

const route = getRouteApi("/p/$slug/connectors/$connectorId");

const adsUrl = (projectId: string, path: string, p: URLSearchParams | string) =>
  `/projects/${encodeURIComponent(projectId)}/ads/${path}?${p}`;

/** Only web addresses become links: they come from the ad network. */
const isWeb = (url: string) => /^https?:\/\//i.test(url);

export function AdsPage({ project, connector }: { project: Project; connector: Connector }) {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const service = serviceName(connector.type);
  const headingRef = useRef<HTMLHeadingElement>(null);

  // The API's presets end at the networks' newest day; today is the project's.
  const today = useToday(project.timeZone);

  const setChoice = useCallback(
    (change: Change) =>
      void navigate({ search: (prev) => withChoice(prev, change), resetScroll: false }),
    [navigate],
  );

  // The project's ad connectors, for Show.
  const list = useQuery(connectorsQuery(project.id)).data?.connectors;
  const adConnectors = useMemo(() => (list ?? []).filter((c) => isAd(c.type)), [list]);
  const several = adConnectors.length > 1;

  const view = useMemo(() => viewOf(search, connector.id), [search, connector.id]);
  const page = pageOf(search);
  // Page group filters: the site's other answers; the page view is one page, so none.
  const filters = useMemo(() => adsFilters(filtersOf(search)), [search]);
  const setFilters = useCallback(
    (next: (now: PageFilter[]) => PageFilter[]) =>
      void navigate({
        search: (prev) => withFilters(prev, adsFilters(next(adsFilters(filtersOf(prev))))),
        resetScroll: false,
      }),
    [navigate],
  );
  // "+ Filter" in the page view: a page group picked there shows the site's
  // answers for that group, so the page goes and the group is applied.
  const setFiltersFromPage = useCallback(
    (next: (now: PageFilter[]) => PageFilter[]) =>
      void navigate({
        search: (prev) => withFilters(withPage(prev, null), adsFilters(next([]))),
        resetScroll: false,
      }),
    [navigate],
  );
  const compare = compareOf(search);
  const badDates = customError(search);

  // Every ad connector together, for whether they share a currency (and the
  // combined view's own numbers when it is shown).
  const allParams = several
    ? adsParams(search, { all: true }, {}, { compare: true, filters })
    : null;
  const allTotals = useQuery({
    queryKey: ["ads", project.id, "totals", allParams?.toString()],
    queryFn: ({ signal }) =>
      api<AdsTotalsAnswer>(adsUrl(project.id, "totals", allParams as URLSearchParams), { signal }),
    enabled: !!allParams,
    placeholderData: keepPreviousData,
  });
  const blocked = combinedBlocked((allTotals.data?.meta.connectors ?? []).map((c) => c.currency));
  const mixed = view.all && blocked ? mixedText(blocked) : null;

  const totalsParams = adsParams(search, view, {}, { compare: true, filters });
  const totals = useQuery({
    queryKey: ["ads", project.id, "totals", totalsParams?.toString()],
    queryFn: ({ signal }) =>
      api<AdsTotalsAnswer>(adsUrl(project.id, "totals", totalsParams as URLSearchParams), {
        signal,
      }),
    enabled: !!totalsParams && !mixed,
    placeholderData: keepPreviousData,
  });

  // The page view: the page in the range, and in the compared period's days.
  const pageParams = page ? adsParams(search, view, { page }) : null;
  const pageAnswer = useQuery({
    queryKey: ["ads", project.id, "page", pageParams?.toString()],
    queryFn: ({ signal }) =>
      api<AdsPageAnswer>(adsUrl(project.id, "page", pageParams as URLSearchParams), { signal }),
    enabled: !!pageParams && !mixed,
    placeholderData: keepPreviousData,
  });
  const prevPeriod = totals.isPlaceholderData ? undefined : totals.data?.meta.previous;
  const prevPageParams =
    page && prevPeriod && !prevPeriod.noData && compare !== "none"
      ? (() => {
          const p = new URLSearchParams({ from: prevPeriod.start, to: lastOf(prevPeriod), page });
          if (!view.all) p.set("connector", view.connectorId);
          return p;
        })()
      : null;
  const prevPage = useQuery({
    queryKey: ["ads", project.id, "page", prevPageParams?.toString()],
    queryFn: ({ signal }) =>
      api<AdsPageAnswer>(adsUrl(project.id, "page", prevPageParams as URLSearchParams), { signal }),
    enabled: !!prevPageParams && !mixed,
    placeholderData: keepPreviousData,
  });

  const shown = page ? pageAnswer : totals;
  // This range's answer (not the last one, kept while the new one loads).
  const meta = shown.isPlaceholderData ? undefined : shown.data?.meta;
  // The first and newest day, from any answer: they don't change with the range.
  const known = shown.data?.meta ?? totals.data?.meta ?? allTotals.data?.meta;
  const lastDay = known?.newestDay ?? undefined;
  const minDate = known?.firstDay ?? undefined;

  // "Last 30 days, 4 Nov – 3 Dec 2026": the days the API served once it answers.
  const name = rangeNameAndDates(
    resolveRange(rangeValue(search, lastDay ?? today), { today, lastDay, minDate }),
    meta ? { start: meta.range.start, end: lastOf(meta.range) } : undefined,
  );
  const period = adsPeriodLine(name, compare, totals.data?.meta);
  const empty = noDataText(meta);

  // The tiles: the same for every range (they never move).
  const types = useMemo(
    () => (view.all ? adConnectors.map((c) => c.type) : [connector.type]),
    [view.all, adConnectors, connector.type],
  );
  const ids = useMemo(() => tileIds(types), [types]);
  const [selected, setSelected] = useState("revenue");
  // The numbers of the range and the compared period, as the tiles and More
  // numbers take them: the site's, or the page's in the page view.
  const glance = useMemo((): { input: AdsGlanceInput; compare: typeof compare } | null => {
    const t = totals.data;
    if (!page) {
      if (!t) return null;
      const currency = t.currency ?? t.connectors[0]?.currency ?? null;
      return {
        input: {
          currency,
          // Older answers have no previousCurrency: the range's.
          previousCurrency:
            t.previousCurrency !== undefined
              ? t.previousCurrency
              : (t.connectors[0]?.previousCurrency ?? currency),
          totals: t.totals,
          previous: t.previous,
          days: t.days,
          previousDays: t.previousDays,
          range: t.meta.range,
          previousRange: t.meta.previous,
          types,
          networks: t.connectors.map((c) => ({
            name: c.name ?? "A network",
            type: c.type,
            days: c.days,
            previousDays: c.previousDays,
          })),
        },
        compare,
      };
    }
    const a = pageAnswer.data;
    if (!a) return null;
    const was = prevPageParams ? prevPage.data : undefined;
    return {
      input: {
        currency: a.currency,
        previousCurrency: was?.currency ?? null,
        totals: a.totals,
        previous: was?.totals,
        days: a.days,
        previousDays: was?.days,
        range: a.meta.range,
        previousRange: was ? was.meta.range : undefined,
        types,
      },
      compare: was ? compare : "none",
    };
  }, [totals.data, pageAnswer.data, prevPage.data, prevPageParams, page, compare, types]);
  const metrics = useMemo(
    () => (glance ? adsMetrics(glance.input, glance.compare, ids) : []),
    [glance, ids],
  );

  // More numbers: the answer's other numbers, with the ones this view showed
  // before (a range without one keeps its cell, "—"), so cells don't come and go.
  const seen = useRef(new Map<string, AdsMetricMeta[]>());
  const viewKey = `${view.all ? ALL : connector.id}|${page ? "page" : "site"}`;
  const moreAnswer = page ? pageAnswer : totals;
  const moreMeta = moreAnswer.data?.meta.metrics;
  // The compared period's numbers too: one only it has keeps a cell ("—", vs its value).
  const wasMeta =
    compare === "none"
      ? undefined
      : page
        ? prevPageParams
          ? prevPage.data?.meta.metrics
          : undefined
        : totals.data?.meta.previousMetrics;
  const moreList = useMemo(() => {
    const keys = new Set((moreMeta ?? []).map((m) => m.key));
    const now = [...(moreMeta ?? []), ...(wasMeta ?? []).filter((m) => !keys.has(m.key))];
    const merged = mergeMetrics(seen.current.get(viewKey) ?? [], now);
    seen.current.set(viewKey, merged);
    return merged;
  }, [viewKey, moreMeta, wasMeta]);
  const more = useMemo(
    () => (glance ? moreMetrics(glance.input, moreList, glance.compare) : []),
    [glance, moreList],
  );
  const charted = more.find((m) => m.id === selected) ?? null;
  const glanceRef = useRef<HTMLDivElement>(null);
  // A number picked in More numbers: charted above; brought into view when the chart is out of it (a phone).
  const chartMore = (id: string) => {
    setSelected(id);
    const el = glanceRef.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    if (box.bottom < 120 || box.top > window.innerHeight)
      el.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const glanceMeta = (page ? pageAnswer.data : totals.data)?.meta;
  const legend = glanceMeta ? legendLabels(glanceMeta.range, prevPeriod ?? undefined) : null;
  // The charted number's own words: its label, and its days not in yet.
  const chartedLabel = metrics.find((m) => m.id === selected)?.label ?? charted?.label ?? "Revenue";
  const fresh = freshNote(glanceMeta, {
    label: chartedLabel,
    late: comesLate(selected) && glance ? lateOf(glance.input, false).late : 0,
  });
  // One connector whose page rows are in two currencies in the range: the
  // API's own words instead of the page view's numbers.
  const pageMixed = page ? currencyMixedText(pageAnswer.error) : null;
  // The range itself has revenue in two currencies: nothing to add up.
  const rangeMixed = totals.isPlaceholderData ? null : rangeMixedText(totals.data);

  const listParams = useCallback(
    (extra: Record<string, string>) => adsParams(search, view, extra, { filters }),
    [search, view, filters],
  );

  const openPage = useCallback(
    (key: string | null) => {
      headingRef.current?.focus({ preventScroll: true });
      void navigate({ search: (prev) => withPage(prev, key), resetScroll: !!key });
    },
    [navigate],
  );

  const onShow = (value: string) => {
    if (value === ALL) {
      void navigate({ search: (prev) => withAll(prev, true), resetScroll: false });
      return;
    }
    if (value === connector.id) {
      void navigate({ search: (prev) => withAll(prev, false), resetScroll: false });
      return;
    }
    void navigate({
      to: "/p/$slug/connectors/$connectorId",
      params: { slug: project.slug, connectorId: value },
      search: (prev) => forConnector(prev),
    });
  };

  const chips = page ? [{ id: "page", field: "Page", values: [page] }] : [];
  const footMeta = meta ?? (mixed ? allTotals.data?.meta : undefined);
  const foot = footNotes(footMeta);
  // Two lines at most until asked: the bottom never turns into a wall of notes.
  const [allFoot, setAllFoot] = useState(false);
  const footShown = allFoot ? foot : foot.slice(0, 2);

  return (
    <div className="@container flex flex-col gap-4">
      <PageHeader
        connector={connector}
        service={service}
        synced={newestText(known)}
        headingRef={headingRef}
        search={search}
        today={today}
        timeZone={project.timeZone}
        weekStart={project.weekStart}
        minDate={minDate}
        lastDay={lastDay}
        presets={ADS_PRESETS}
        onChange={setChoice}
      />

      {badDates && (
        <Note look="quiet" kind="warning">
          {badDates}
        </Note>
      )}

      {/* The row under the header: Show (a fixed width, first, so it never
          moves), the page chip, and the period line on the right in a box of
          a fixed width (under the row on a narrow page). Always there and at
          least a chip tall, so nothing under it moves. */}
      <div className="grid grid-cols-1 items-start gap-x-6 gap-y-1 @min-[56rem]:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="flex min-h-[26px] min-w-0 items-start gap-2">
          {several && (
            <DropdownButton
              label="Show"
              menuTitle="Show"
              options={viewOptions(adConnectors, blocked)}
              value={view.all ? ALL : connector.id}
              onChange={onShow}
              // A chip's height and a fixed width, so a choice never moves the chip.
              className="h-[26px] w-[14.5rem] shrink-0 px-2 text-xs [&>span]:truncate [&>svg]:ml-auto"
            />
          )}
          <div className="min-w-0 flex-1">
            {page ? (
              // "+ Filter" first, at the place it has with no filters (it
              // never moves), then the page's chip.
              <div className="flex min-w-0 items-start gap-2">
                <div className="flex shrink-0">
                  <AdsFilters
                    projectId={project.id}
                    search={search}
                    filters={[]}
                    hint={null}
                    onApply={setFiltersFromPage}
                    onRemove={() => {}}
                    onClearAll={() => {}}
                  />
                </div>
                <FilterChips
                  label="Selected page"
                  className="flex-1"
                  filters={chips}
                  onRemove={() => openPage(null)}
                  onClearAll={() => openPage(null)}
                />
              </div>
            ) : (
              <AdsFilters
                projectId={project.id}
                search={search}
                filters={filters}
                onApply={setFilters}
                onRemove={() => setFilters(() => [])}
                onClearAll={() => setFilters(() => [])}
              />
            )}
          </div>
        </div>
        <p
          title={badDates ? undefined : period}
          className="m-0 flex min-w-0 items-center gap-1.5 text-xs leading-[26px] text-foreground-lighter @min-[56rem]:justify-end"
        >
          <span className="min-w-0 truncate">{badDates ? " " : period}</span>
          {!badDates && <InfoTip label="About these days">{adsPeriodTip(known)}</InfoTip>}
        </p>
      </div>

      {badDates ? null : mixed ? (
        <p className="py-10 text-center text-sm text-foreground-light">{mixed}</p>
      ) : pageMixed || rangeMixed ? (
        <p className="py-10 text-center text-sm text-foreground-light">{pageMixed ?? rangeMixed}</p>
      ) : empty ? (
        // Never zeros: a range with no ad day says so, plainly.
        <p className="py-10 text-center text-sm text-foreground-light">{empty}</p>
      ) : (
        <>
          <div ref={glanceRef} className="scroll-mt-4">
            <QuickGlance
              hideTitle
              hidePeriod
              metrics={metrics}
              selected={selected}
              onSelect={setSelected}
              chartMetric={charted}
              chartTitle
              periodLabel={period}
              currentLabel={legend?.current ?? "This period"}
              earlierLabel={legend?.earlier ?? earlierLabel(compare)}
              freshLabel="Can still change"
              loading={shown.isPending}
              loadingCount={ids.length}
              error={shown.isError && !shown.data ? shown.error : undefined}
              onRetry={() => void shown.refetch()}
              busy={reloading(shown)}
              emptyText="No ad revenue in this range."
              // The days that can still change, in an ⓘ by the chart's
              // controls (none when all are final): nothing over the chart moves.
              chartControls={(late) =>
                fresh && !late ? <InfoTip label="About these days">{fresh}</InfoTip> : null
              }
            />
          </div>

          {more.length > 0 && (
            <MoreNumbers
              metrics={more}
              charted={charted?.id ?? null}
              onChart={chartMore}
              pending={
                [pendingNote(moreAnswer.data?.meta), incompleteNote(moreAnswer.data?.meta)]
                  .filter(Boolean)
                  .join(" ") || null
              }
              busy={reloading(moreAnswer)}
            />
          )}

          {page ? (
            <PageParts answer={pageAnswer.data} all={view.all} />
          ) : (
            <AdsPagesTable
              projectId={project.id}
              types={types}
              params={listParams}
              onOpen={openPage}
            />
          )}
        </>
      )}

      {foot.length > 0 && (
        <div className="flex flex-col items-start gap-1.5 border-t pt-4">
          {footShown.map((n) => (
            <Note key={n} look="quiet">
              {n}
            </Note>
          ))}
          {foot.length > 2 && (
            <NoteAction
              aria-expanded={allFoot}
              onClick={() => setAllFoot((v) => !v)}
              className="text-xs font-normal text-foreground-light"
            >
              {allFoot ? "Show less" : `${foot.length - 2} more`}
            </NoteAction>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Under the page view's chart: each network's part (with every ad connector
 * together) and the page's addresses at the networks.
 */
function PageParts({ answer, all }: { answer: AdsPageAnswer | undefined; all: boolean }) {
  if (!answer) return null;
  const currency = answer.currency;
  const parts = all && answer.connectors.length > 1;
  return (
    <>
      {parts && (
        <TableCard
          title="By network"
          nameLabel="Connector"
          columns={[
            { id: "revenue", label: "Revenue" },
            { id: "rpm", label: "RPM" },
            { id: "networkPageviews", label: "Network views", spokenLabel: "Network pageviews" },
          ]}
          rows={answer.connectors.map((c) => ({
            id: c.id,
            name: c.name,
            cells: partCells(c.totals, currency),
          }))}
        />
      )}
      {answer.urls.length > 0 && (
        <div className="flex flex-col gap-1">
          <Note look="quiet">
            {answer.urls.length === 1
              ? "The ad network's address for this page:"
              : "The ad networks' addresses added up for this page:"}
          </Note>
          <ul className="flex flex-col gap-0.5">
            {answer.urls.map((u) => (
              <li key={u} className="min-w-0 truncate text-xs text-foreground-lighter" title={u}>
                {isWeb(u) ? (
                  <a
                    href={u}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="rounded-sm underline decoration-foreground-muted underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
                  >
                    {u}
                  </a>
                ) : (
                  u
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
