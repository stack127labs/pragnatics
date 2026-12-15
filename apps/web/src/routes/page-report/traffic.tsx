// Quick glance and Traffic, filtered to this page (`page` = its key).
//
// Quick glance: the report cards' fixed tiles (lib/report-cards.ts) —
// Visitors, Pageviews, Bounce rate and Visit duration from the page's
// Source (the Source menu's analytics tool, else the primary, and only it),
// Search clicks and Avg position from Google
// and Bing, then Revenue and RPM with ads — each charted with its own
// series, each with its source. Without analytics the traffic tiles say what
// to connect and the others still show.
//
// Traffic: where visits come from, the analytics page's Sources, Locations,
// Devices and Events cards. A row click opens the analytics page with this
// page and that value as filters.

import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useCallback, useMemo, useState } from "react";
import type { QuickGlanceMetric } from "../../components/dashboard/QuickGlance.tsx";
import { useGlance } from "../../components/report/cards-data.ts";
import { GlanceWithoutAnalytics } from "../../components/report/ReportGlance.tsx";
import { ConnectLine, ReportSection } from "../../components/report/Section.tsx";
import { reloading, useWhole } from "../../hooks/use-delayed-busy.ts";
import {
  capabilitiesQuery,
  compareOf,
  copyNote,
  leftOutNote,
  type OverTimeAnswer,
  type OverviewAnswer,
  pickStep,
  rangeDays,
  type StepKey,
  statsParams,
  stepOptions,
  withChoice,
} from "../../lib/analytics.ts";
import { cardDefs, type RowFilter, rangeValue } from "../../lib/analytics-page.ts";
import type { Project, ProjectConnector } from "../../lib/api.ts";
import { cardParams, shownDaysOf } from "../../lib/cards.ts";
import { shortServiceName } from "../../lib/connector-name.ts";
import { isRawOnly } from "../../lib/connectors.ts";
import { resolveRange } from "../../lib/date-range.ts";
import {
  type CurrencyRevenue,
  type NetworkRevenue,
  revenueTiles,
  searchTiles,
  sectionAnchor,
} from "../../lib/page-report.ts";
import { pageSearch, timeFrameOf } from "../../lib/page-report-search.ts";
import { analyticsSource, reportTileCount } from "../../lib/report-cards.ts";
import { FullListDialog, ListCard, type Opened } from "../analytics/cards.tsx";
import { Glance } from "../analytics/glance.tsx";
import { useStats } from "../analytics/parts.tsx";
import type { SearchNumbers } from "./data.ts";

const route = getRouteApi("/p/$slug/page-report");

export function Traffic({
  project,
  tool,
  primaryId,
  pageKey,
  today,
  period,
  searchNumbers,
  revenue,
  revenueLoading,
  hasSearch,
  hasRevenue,
  connect,
}: {
  project: Project;
  /** The analytics tool the traffic numbers come from (the Source menu's, else the primary). */
  tool: ProjectConnector | undefined;
  /** The primary's ID: RPM by step divides by its pageviews, as the RPM tile does. */
  primaryId?: string;
  pageKey: string;
  today: string;
  /** "Last 30 days, 1 – 30 Nov 2026 vs the period before": the chart's label. */
  period: string;
  searchNumbers: SearchNumbers;
  /** This range's revenue (none while it loads): Revenue and RPM's charts. */
  revenue: { groups: CurrencyRevenue[]; networks: NetworkRevenue[] } | null;
  /** The revenue for this range is still to come. */
  revenueLoading: boolean;
  hasSearch: { google: boolean; bing: boolean };
  hasRevenue: boolean;
  /** What to connect for traffic numbers (connectLine): shown without an analytics connector. */
  connect: string | null;
}) {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const go = useNavigate();
  const pSearch = useMemo(() => pageSearch(search, pageKey), [search, pageKey]);
  const frame = useMemo(() => timeFrameOf(search), [search]);
  // The days the page shows: search clicks counted over other days say which.
  const compare = compareOf(frame);
  const shown = useMemo(
    () => shownDaysOf(resolveRange(rangeValue(frame, today), { today }), compare),
    [frame, today, compare],
  );
  const source = analyticsSource(tool?.type);

  const capsQuery = useQuery({ ...capabilitiesQuery(project.id), enabled: !!tool });
  const caps = capsQuery.data?.connectors.find((c) => c.connectorId === tool?.id);
  const capsKnown = !capsQuery.isPending;
  const params = useCallback(
    (extra: Record<string, string> = {}) => (tool ? statsParams(pSearch, tool.id, extra) : null),
    [pSearch, tool],
  );
  const overview = useStats<OverviewAnswer>(project.id, "overview", params());
  const days = overview.isPlaceholderData ? undefined : overview.data?.meta.days;
  const hasRaw = caps ? !!caps.raw : true;
  const hoursKnown = capsKnown && (!caps?.totals || !caps.raw || days !== undefined);
  const hours = hasRaw && (caps?.totals ? days !== "totals" : true);
  const firstDay = [caps?.raw?.from, caps?.totals?.from].filter(Boolean).sort()[0];
  const length = rangeDays(frame, today, firstDay);
  const step = pickStep(length, hours, frame.step);
  const ownStep = pickStep(length, hours);
  const waitForHours = pickStep(length, true, frame.step) === "hour" && !hoursKnown;
  const chartParams = waitForHours ? null : params({ step });
  // The same query as Glance's own chart (one request): the steps the other tiles follow.
  const overTime = useStats<OverTimeAnswer>(project.id, "over-time", chartParams);
  const points = overTime.data?.points;
  const starts = useMemo(() => (points ?? []).map((p) => p.time), [points]);
  // RPM by step: the primary's pageviews, as the RPM tile's (another Source
  // changes only the traffic numbers): its chart at the same steps.
  const rpmParams = useMemo(() => {
    if (!chartParams || !primaryId || primaryId === tool?.id) return null;
    const p = new URLSearchParams(chartParams);
    p.set("connector", primaryId);
    return p;
  }, [chartParams, primaryId, tool?.id]);
  const rpmTime = useStats<OverTimeAnswer>(project.id, "over-time", rpmParams);
  const viewPoints = rpmParams ? rpmTime.data?.points : points;
  const shownStep: StepKey = overTime.data?.step ?? step;

  // A chart is drawn from parts that come at different times (the steps, the
  // search numbers, the revenue): until all of its parts are for this range,
  // it stays as it was (useWhole), and shows its placeholder after a moment
  // when picked (chartsLoading), never an older part under the new range.
  // Waiting to learn whether hours exist: the steps held are an older range's.
  const stepsLoading = waitForHours || reloading(overTime) || (!!rpmParams && reloading(rpmTime));
  const searchLoading = reloading(searchNumbers.gTotals) || searchNumbers.bTotals.isPlaceholderData;
  const searchFresh = useMemo(
    (): QuickGlanceMetric[] =>
      hasSearch.google || hasSearch.bing
        ? searchTiles({
            google: searchNumbers.gTotals.data,
            bing: searchNumbers.bTotals.data,
            hasGoogle: hasSearch.google,
            hasBing: hasSearch.bing,
            starts,
            step: shownStep,
            compare,
          })
        : [],
    [hasSearch, searchNumbers.gTotals.data, searchNumbers.bTotals.data, starts, shownStep, compare],
  );
  const searchMetrics = useWhole(searchFresh, searchLoading || stepsLoading);
  const revenueFresh = useMemo((): QuickGlanceMetric[] | null => {
    if (!hasRevenue || !revenue) return null;
    const viewsByStep = new Map(
      (viewPoints ?? []).map((p) => [p.time.slice(0, 10), p.current.pageviews ?? null]),
    );
    return revenueTiles({ ...revenue, viewsByStep, starts, step: shownStep });
  }, [hasRevenue, revenue, viewPoints, starts, shownStep]);
  const revenueMetrics = useWhole(revenueFresh, revenueLoading || stepsLoading);
  const chartsLoading = useMemo(
    () => [
      ...(searchLoading ? searchMetrics.map((m) => m.id) : []),
      ...(revenueLoading ? (revenueMetrics ?? []).map((m) => m.id) : []),
    ],
    [searchLoading, searchMetrics, revenueLoading, revenueMetrics],
  );
  // Every Quick glance number and its source: one answer (cards/glance).
  const glance = useGlance(
    project.id,
    cardParams(frame, { page: pageKey }, tool ? { source: tool.id } : {}),
  );
  const report = useMemo(
    () => ({ source, glance, search: searchMetrics, revenue: revenueMetrics, chartsLoading }),
    [source, glance, searchMetrics, revenueMetrics, chartsLoading],
  );

  const cards = useMemo(() => cardDefs({ groups: false }).filter((c) => c.id !== "pages"), []);
  const meta = overview.isPlaceholderData ? undefined : overview.data?.meta;
  const basis =
    meta && overview.data
      ? {
          days: meta.days,
          visits: overview.data.current.visits,
          range: meta.range,
          ...(meta.parts ? { parts: meta.parts } : {}),
        }
      : undefined;
  // A row click: the analytics page, with this page and the row's value as filters.
  const onFilter = useCallback(
    (f: RowFilter) => {
      if (!tool) return;
      void go({
        to: "/p/$slug/connectors/$connectorId",
        params: { slug: project.slug, connectorId: tool.id },
        search: { ...pSearch, [f.field]: [f.value] },
      });
    },
    [go, tool, project.slug, pSearch],
  );
  const [opened, setOpened] = useState<Opened | null>(null);

  if (!tool)
    return (
      <>
        <GlanceWithoutAnalytics
          glance={glance}
          search={searchMetrics}
          revenue={revenueMetrics}
          chartsLoading={chartsLoading}
          periodLabel={period}
          compare={compare}
          shown={shown}
        />
        <ReportSection anchor={sectionAnchor("traffic")} title="Traffic">
          <ConnectLine>{connect}</ConnectLine>
        </ReportSection>
      </>
    );

  const shared = {
    projectId: project.id,
    basis,
    rawOnly: isRawOnly(tool.type),
    params: (extra: Record<string, string>) => params(extra),
    caps,
    service: shortServiceName(tool.type),
    hostname: project.hostnames?.[0],
    // The page filter is built in, as the group page's group is: a list the connector can't
    // give for one page (a 400) says so in one plain line (error.plain or fallback), with no Retry.
    filtered: false,
    onFilter,
    // Said once by Quick glance's warning line (from over-time): the cards don't repeat it.
    overviewLeftOut: leftOutNote(overTime.data?.meta, overTime.data?.step === "hour"),
  };

  return (
    <>
      <Glance
        projectId={project.id}
        overview={overview}
        chartParams={chartParams}
        step={step}
        steps={stepOptions(length, hours)}
        onStep={(v: StepKey) =>
          void navigate({
            search: (prev) => ({
              ...withChoice(timeFrameOf(prev), { step: v === ownStep ? "" : v }),
              page: prev.page,
            }),
            resetScroll: false,
          })
        }
        compare={compare}
        periodLabel={period}
        report={report}
        // GA4 has no bounce rate or visit duration for one page: the tiles say so.
        perPageHint={tool.type === "ga4"}
        loadingCount={reportTileCount(hasRevenue)}
        emptyText="No visits to this page in this range."
        warning={copyNote(overview.data?.meta.copy, tool.name)}
        noteInTip
      />
      <ReportSection anchor={sectionAnchor("traffic")} title="Traffic" source={source}>
        <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
          {cards.map((card) => (
            <ListCard
              key={card.id}
              card={card}
              onViewAll={(c, by) => setOpened({ card: c, by })}
              keepHeight
              {...shared}
            />
          ))}
        </div>
        <FullListDialog opened={opened} onOpenChange={setOpened} cards={cards} {...shared} />
      </ReportSection>
    </>
  );
}
