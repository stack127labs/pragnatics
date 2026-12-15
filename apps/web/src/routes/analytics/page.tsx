// /p/SLUG/connectors/CONNECTOR_ID for a website analytics connector (Umami,
// GA4): its own numbers on one page, built from the dashboard components.
// Top to bottom: the header with the range and compare controls on its right
// (under it on a narrower page; controls.tsx), the warnings that change what the
// numbers mean, the Filter row (chips and + Filter; filters.tsx) with Quick
// glance's period line on its right, Quick glance, then the list cards two to a row (Pages, Sources, Locations, Devices, Traffic by hour, Events) and the
// Full list View all opens, and last the answer's own notes. Whose days these
// are is the period line's ⓘ; a tile shown as a range says why in its own ⓘ. Everything comes from Pragnatics' API (GET …/capabilities, …/groups
// and …/stats/* with connector=CONNECTOR_ID); the page never calls Umami or
// Google and shows no live numbers. The range, compare, the chart's step and
// the filters live in the address (lib/analytics-search.ts), so back, forward
// and links keep them; a row click adds its value to that field's filter.
//
// Contract: docs/api.md, "Stats", "Raw days and totals days" and
// "What each connector can show".

import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Note, NoteAction } from "../../components/dashboard/Note.tsx";
import {
  addValue,
  type Change,
  capabilitiesQuery,
  compareTools,
  compareWith,
  copyNote,
  customError,
  daysZoneNote,
  type FilterKey,
  filtersOf,
  groupsQuery,
  leftOutDetail,
  leftOutNote,
  type OverviewAnswer,
  type PageFilter,
  PREPARING,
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
import {
  type CardDef,
  cardDefs,
  periodLine,
  type RowFilter,
  rangeValue,
} from "../../lib/analytics-page.ts";
import type { Connector, Project } from "../../lib/api.ts";
import { isAnalytics, isRawOnly, serviceName, timeAgo } from "../../lib/connectors.ts";
import { rangeName, rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import { type MetricFilter, metricFiltersOf, withMetricFilters } from "../../lib/metric-filters.ts";
import { plainNotes } from "../../lib/plain-notes.ts";
import { analyticsSource } from "../../lib/report-cards.ts";
import { filterCountry } from "../../lib/source-icons.ts";
import { today as todayIn } from "../../lib/sync-history.ts";
import { FullListDialog, ListCard, type Opened } from "./cards.tsx";
import { PageHeader } from "./controls.tsx";
import { PageFilters } from "./filters.tsx";
import { Glance } from "./glance.tsx";
import { HoursCard } from "./hours.tsx";
import { useStats, WhyNote } from "./parts.tsx";

const route = getRouteApi("/p/$slug/connectors/$connectorId");

/** Longer ranges have too many hours to ask for at once. */
const HOUR_GRID_DAYS = 90;

export function AnalyticsPage({ project, connector }: { project: Project; connector: Connector }) {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const service = serviceName(connector.type);
  const tz = project.timeZone;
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

  // What this connector can show: raw days have hours, totals days don't.
  const capsQuery = useQuery(capabilitiesQuery(project.id));
  const caps = capsQuery.data?.connectors.find((c) => c.connectorId === connector.id);
  const capsKnown = !capsQuery.isPending;
  const groups = useQuery(groupsQuery(project.id));
  const cards = useMemo(
    () => cardDefs({ groups: (groups.data?.groups.length ?? 0) > 0 }),
    [groups.data],
  );

  // Compare with another analytics tool of the project: the same days, counted by it.
  const others = compareTools(
    (project.connectors ?? []).filter((c) => isAnalytics(c.type)),
    connector.id,
    (type) => analyticsSource(type as never) ?? type,
  );
  const compare = compareWith(
    search,
    others.map((t) => toolIdOf(t.value) ?? ""),
  );
  const tool = others.find((t) => t.value === compare)?.label;
  const params = useCallback(
    (extra: Record<string, string> = {}) =>
      statsParams(search, connector.id, tool ? { compare, ...extra } : extra),
    [search, connector.id, tool, compare],
  );
  const overview = useStats<OverviewAnswer>(project.id, "overview", params());
  // The overview of this range (not the last one, kept while the new one loads) says which days answer.
  const days = overview.isPlaceholderData ? undefined : overview.data?.meta.days;

  // Hours: only on raw days. A connector with both kinds waits for the overview to know.
  const hasRaw = caps ? !!caps.raw : true;
  const hoursKnown = capsKnown && (!caps?.totals || !caps.raw || days !== undefined);
  const hours = hasRaw && (caps?.totals ? days !== "totals" : true);

  const firstDay = [caps?.raw?.from, caps?.totals?.from].filter(Boolean).sort()[0];
  const length = rangeDays(search, today, firstDay);
  const step = pickStep(length, hours, search.step);
  const ownStep = pickStep(length, hours);
  // Asking for hours before knowing they exist would only answer 400.
  const waitForHours = pickStep(length, true, search.step) === "hour" && !hoursKnown;
  const chartParams = waitForHours ? null : params({ step });

  const hoursNote = !hasRaw
    ? `${service} gives only daily totals here, so there's no hourly data.`
    : length > HOUR_GRID_DAYS
      ? `Pick ${HOUR_GRID_DAYS} days or less to see traffic by hour.`
      : hoursKnown && !hours
        ? "There's no hourly data for these dates."
        : null;

  const filters = useMemo(() => filtersOf(search), [search]);
  const metricFilters = useMemo(() => metricFiltersOf(search), [search]);
  const hasFilters = filters.length > 0 || metricFilters.length > 0;
  /** Every filter at once, into the address (back and forward keep them). */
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
  // A row click adds its value to its field's filter (lib/analytics.ts, addValue).
  const onFilter = useCallback(
    (f: RowFilter) => setFilters((now) => addValue(now, f.field, f.value)),
    [setFilters],
  );
  const removeFilter = (field: FilterKey) => {
    // The last chip goes: focus the page's heading instead.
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

  const [opened, setOpened] = useState<Opened | null>(null);

  const badDates = customError(search);

  const meta = overview.isPlaceholderData ? undefined : overview.data?.meta;
  // Quick glance's line shows the exact days too (the picker shows no dates
  // line): the days the answer covers once it comes, else the asked days.
  const resolved = resolveRange(rangeValue(search, today), { today });
  const name = rangeNameAndDates(resolved, meta?.range);
  // On the Filter row's right: "Last 30 days, 1 – 30 Nov 2026 vs the period before".
  const period = periodLine(name, compare, tool);
  // What the lists rank by and show: the overview of this range says which days answer.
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
    rawOnly: isRawOnly(connector.type),
    params,
    caps,
    service,
    hostname: project.hostnames?.[0],
    filtered: hasFilters,
    country: filterCountry(filters),
    onFilter,
    // Said once under the header (Warnings): the cards don't repeat it.
    overviewLeftOut: leftOutNote(meta, false),
  };

  return (
    <div className="@container flex flex-col gap-4">
      <PageHeader
        connector={connector}
        service={service}
        synced={connector.lastSyncAt && `synced ${timeAgo(connector.lastSyncAt, now)}`}
        headingRef={headingRef}
        search={search}
        today={today}
        timeZone={tz}
        weekStart={project.weekStart}
        minDate={firstDay ?? undefined}
        tools={others}
        onChange={setChoice}
      />

      <Warnings
        badDates={badDates}
        notReady={caps && !caps.ready ? (caps.message ?? null) : undefined}
        copy={copyNote(overview.data?.meta.copy, service)}
        leftOut={leftOutNote(meta, false)}
        leftOutWhy={leftOutDetail(meta)}
      />

      {/*
        The Filter row, with Quick glance's period line on its right in a box of
        a fixed width (Filters' aside), so a longer or shorter line never moves
        "+ Filter" or the chips. On a narrower page the line goes under the row.
      */}
      <PageFilters
        projectId={project.id}
        connectorId={connector.id}
        search={search}
        filters={filters}
        caps={caps}
        meta={meta}
        basis={basis}
        overviewError={meta ? undefined : overview.isError ? overview.error : undefined}
        onOverviewRetry={() => void overview.refetch()}
        rawOnly={isRawOnly(connector.type)}
        // Short, for the fields menu's one-line reasons: "Not in GA4's daily totals".
        service={connector.type === "ga4" ? "GA4" : service}
        rangeName={rangeName(resolveRange(rangeValue(search, today), { today }))}
        groups={(groups.data?.groups.length ?? 0) > 0}
        groupList={groups.data?.groups}
        onApply={setFilters}
        onRemove={removeFilter}
        onClearAll={clearFilters}
        onMetricFiltersChange={setMetricFilters}
        resolvedRange={resolved.from ? { start: resolved.from, end: resolved.to } : undefined}
        period={badDates ? null : period}
        // Whose days these are: in the period line's ⓘ, not a line at the page's foot.
        periodTip={daysZoneNote(tz, overview.data?.meta, service)}
      />

      {badDates ? null : (
        <>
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
            numbers={connectorNumbers(caps)}
            filtered={hasFilters}
            service={connector.type === "ga4" ? "GA4" : service}
            noteInTip
          />

          <div className="@container">
            <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
              {cards
                .filter((c) => c.id !== "events")
                .map((card) => (
                  <ListCard key={card.id} card={card} onViewAll={openList(setOpened)} {...shared} />
                ))}
              <HoursCard
                projectId={project.id}
                params={hoursKnown ? params({ step: "hour" }) : null}
                unavailable={hoursNote}
                timeZone={tz}
              />
              <ListCard
                card={cards.find((c) => c.id === "events") as CardDef}
                onViewAll={openList(setOpened)}
                {...shared}
              />
            </div>
          </div>

          <FullListDialog opened={opened} onOpenChange={setOpened} cards={cards} {...shared} />
        </>
      )}

      <FootNotes
        // In plain words, each once; what the page says elsewhere left out (plainNotes):
        // the filter bar's unknown-group note, Quick glance's "No data before".
        notes={plainNotes(
          (meta?.notes ?? []).filter((n) => n !== meta?.notInYet),
          connector.type === "ga4" ? "GA4" : service,
        )}
      />
    </div>
  );
}

const openList =
  (set: (o: Opened) => void) =>
  (card: Opened["card"], by: Opened["by"]): void =>
    set({ card, by });

/**
 * The warnings under the header: only what changes what the numbers mean
 * (custom days to fix, a counting copy still being built, a range still
 * copying, days left out of the answer). Everything else is a foot note.
 */
export function Warnings({
  badDates,
  notReady,
  copy,
  leftOut,
  leftOutWhy,
}: {
  badDates: string | null;
  /** Undefined: ready. Null: not ready, with no reason given. */
  notReady: string | null | undefined;
  copy: string | null;
  leftOut: string | null;
  /** The technical why of leftOut, opened by its "Why?". */
  leftOutWhy?: string | null;
}) {
  if (!badDates && !copy && !leftOut && notReady === undefined) return null;
  return (
    <div className="flex flex-col gap-2">
      {badDates && <Note kind="warning">{badDates}</Note>}
      {/* Not ready: the plain words, and the server's own reason (for whoever runs it) behind "Why?". */}
      {notReady !== undefined && <WhyNote look="box" text={PREPARING} why={notReady} />}
      {copy && <Note kind="warning">{copy}</Note>}
      {leftOut && <WhyNote look="box" text={leftOut} why={leftOutWhy} />}
    </div>
  );
}

/**
 * The quiet notes at the bottom of the page, after the cards: the answer's
 * own notes in plain words (plainNotes: the first one shown, the rest behind
 * "N more"). Whose days these are is the period line's ⓘ, and a tile shown as
 * a range says why in its own ⓘ. Nothing to say: nothing shows (no divider).
 */
export function FootNotes({
  notes,
}: {
  /** Already in plain words (plainNotes). */
  notes: string[];
}) {
  const [all, setAll] = useState(false);
  const shown = all ? notes : notes.slice(0, 1);
  if (notes.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 border-t pt-4">
      <Note
        look="quiet"
        action={
          notes.length > 1 && (
            <NoteAction onClick={() => setAll(!all)} aria-expanded={all}>
              {all ? "Show less" : `${notes.length - 1} more`}
            </NoteAction>
          )
        }
      >
        {shown.map((n, i) => (
          <span key={n} className={i ? "mt-1 block" : undefined}>
            {n}
          </span>
        ))}
      </Note>
    </div>
  );
}
