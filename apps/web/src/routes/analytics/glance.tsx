// Quick glance for the range: the overview's numbers as tiles, and the
// picked one over time (`over-time`) with the compared period as a dashed
// line. The chart's step is a quiet menu next to the chart's settings; Hour is
// greyed out when the range's days are daily totals.

import type { UseQueryResult } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { DropdownButton } from "../../components/dashboard/DropdownButton.tsx";
import { Failed } from "../../components/dashboard/Failed.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import { QuickGlance, type QuickGlanceMetric } from "../../components/dashboard/QuickGlance.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import {
  type Compare,
  leftOutNote,
  type OverTimeAnswer,
  type OverviewAnswer,
  type StepKey,
  type StepOption,
} from "../../lib/analytics.ts";
import {
  beforeDataText,
  glanceFirstDataNotes,
  notInYetText,
  placeholderCompared,
  rangeTileNote,
  shownStep,
  steadyTiles,
} from "../../lib/analytics-glance.ts";
import {
  earlierLabel,
  glanceEmptyText,
  glanceMetrics,
  groupDaysNote,
  groupTooLarge,
  isGlanceKey,
  rangeStepsNote,
  visitorsEstimated,
  visitsEstimated,
  wholeDaysNote,
} from "../../lib/analytics-page.ts";
import { type GlanceAnswer, glanceTiles, reportGlanceState, TRAFFIC_IDS } from "../../lib/cards.ts";
import { chartDaysText, isEmptyPeriod, otherDaysText } from "../../lib/quick-glance.ts";
import { reportTileRows } from "../../lib/report-cards.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { useStats } from "./parts.tsx";

const STEP_TEXT: Record<StepKey, string> = {
  hour: "By hour",
  day: "By day",
  week: "By week",
  month: "By month",
};

const STEP_BY: Record<StepKey, string> = {
  hour: "by hour",
  day: "by day",
  week: "by week",
  month: "by month",
};

export function Glance({
  projectId,
  overview,
  chartParams,
  step,
  steps,
  onStep,
  compare,
  tool,
  periodLabel,
  extraMetrics,
  extraRow = false,
  loadingCount = 5,
  emptyText = "No visits in this range.",
  warning,
  perPageHint = false,
  numbers,
  filtered = false,
  service = "The connector",
  report,
  noteInTip = false,
}: {
  projectId: string;
  overview: UseQueryResult<OverviewAnswer>;
  /** The chart's query; null while waiting to know whether there are hours. */
  chartParams: URLSearchParams | null;
  step: StepKey;
  steps: StepOption[];
  onStep: (step: StepKey) => void;
  /** A period, or another analytics tool (`connector:ID`, its label in `tool`). */
  compare: Compare;
  /**
   * The compared tool's label ("Umami") when `compare` is a tool: the legend
   * names it and the tiles show their difference in quiet grey, never as a
   * rise or fall.
   */
  tool?: string;
  /**
   * "Last 30 days, 1 – 30 Nov 2026 vs the period before": for the chart's
   * label; the page shows it on the Filter row, so Quick glance doesn't.
   */
  periodLabel: string;
  /** More tiles after the overview's (the group page's Share of site), shown once the overview is in. */
  extraMetrics?: QuickGlanceMetric[];
  /**
   * The extra tiles get a row of their own under the traffic tiles (the page
   * report's search and revenue tiles), also while loading.
   */
  extraRow?: boolean;
  /** Placeholder tiles while loading: the tiles the page expects. */
  loadingCount?: number;
  emptyText?: string;
  /**
   * A warning that comes with the answer (the group page's "Still copying
   * this range"), shown first in the note's fixed place, so it never moves
   * anything under or over Quick glance.
   */
  warning?: string | null;
  /** A page group on GA4: bounce rate and visit duration say GA4 doesn't report them per page. */
  perPageHint?: boolean;
  /**
   * The connector's numbers (connectorNumbers): the tiles stay the same
   * whatever the filter, a number the filter can't give saying so.
   */
  numbers?: string[];
  /** The page has filters: a "—" tile the connector has says it's the filter. */
  filtered?: boolean;
  /** Short, for the note on a tile that is a range: "GA4". */
  service?: string;
  /**
   * The quiet note ("No data before 7 Dec to compare with.") in an ⓘ left
   * of the chart's step menu instead of a line over the chart (the
   * website's Traffic page); a warning still shows as a line.
   */
  noteInTip?: boolean;
  /**
   * The report cards' fixed tiles (the Page report and a page group): Visitors,
   * Pageviews, Bounce rate, Visit duration, Search clicks, Avg position, then
   * Revenue and RPM with ads. Every number and its source comes from
   * `cards/glance` (lib/cards.ts); the charts are the page's own answers.
   * Replaces `extraMetrics` and `extraRow`.
   */
  report?: {
    /** The analytics connector's label: "Umami". */
    source: string | null;
    /** The `cards/glance` answer for the group or page. */
    glance: UseQueryResult<GlanceAnswer>;
    /** The search tiles' charts (searchTiles). */
    search: QuickGlanceMetric[];
    /** Revenue and RPM's charts, or null without ads. */
    revenue: QuickGlanceMetric[] | null;
    /** Only the four traffic tiles (the website's Traffic page). */
    trafficOnly?: boolean;
    /**
     * The tiles whose charts are still loading their own answers (the search
     * numbers, the revenue): picked, the chart shows its placeholder after a
     * moment, as for a new step.
     */
    chartsLoading?: string[];
  };
}) {
  const overTime = useStats<OverTimeAnswer>(projectId, "over-time", chartParams);
  const [selected, setSelected] = useState("visitors");
  // A page group GA4 can't be asked about: said once, no ranges.
  const tooLarge = groupTooLarge(overview.data?.meta);
  // The cards' answer: its traffic numbers come from the page's own source.
  const glance = report?.glance.data;
  const metrics = useMemo(() => {
    const traffic = overview.data
      ? steadyTiles(
          glanceMetrics(overview.data, overTime.data, compare, {
            tooLarge: !!tooLarge,
            perPageHint,
          }),
          {
            numbers,
            filtered,
            compareOn: placeholderCompared(compare, overview.data.previous),
          },
        )
      : [];
    if (report) {
      // The tiles are the cards' answer: they show without the source's
      // own answers (a failed source keeps the search and revenue
      // numbers); only the traffic charts need those.
      if (!glance) return [];
      // The days the page shows: the source's range, else the cards' own
      // visitors days (search clicks counted over other days say which).
      const range = overview.data?.meta.range;
      const before = overview.data?.meta.previous;
      const tiles = glanceTiles({
        answer: glance,
        shown: range
          ? {
              days: { from: range.start, to: range.end },
              previousDays: before ? { from: before.start, to: before.end } : null,
            }
          : {
              days: glance.metrics.visitors.days,
              previousDays: glance.metrics.visitors.previousDays,
            },
        hasAds: report.revenue !== null,
        compare,
        charts: [...traffic, ...report.search, ...(report.revenue ?? [])],
        // Filters narrow the source's numbers; the cards answer without them.
        ...(filtered
          ? {
              traffic: traffic.filter((t) => (TRAFFIC_IDS as readonly string[]).includes(t.id)),
              trafficSource: report.source,
              ...(overview.isError && !overview.data
                ? { trafficReason: "Couldn't load this number." }
                : {}),
            }
          : {}),
      });
      return report.trafficOnly
        ? tiles.filter((t) => (TRAFFIC_IDS as readonly string[]).includes(t.id))
        : tiles;
    }
    return overview.data ? [...traffic, ...(extraMetrics ?? [])] : [];
  }, [
    overview.data,
    overTime.data,
    compare,
    extraMetrics,
    tooLarge,
    perPageHint,
    numbers,
    filtered,
    report,
    glance,
    overview.isError,
  ]);
  // A page group's visitors per GA4 day (the project is in another time
  // zone): on the report's Visitors tile, in its tooltip, not a line under
  // the chart (with filters the tile is the source's filtered answer, so
  // only once that is in).
  const tileDays =
    report && !tooLarge && glance && (!filtered || !!overview.data)
      ? groupDaysNote(overview.data?.meta, overTime.data?.meta)
      : null;
  const comparedWith = compare.startsWith("connector:") ? (tool ?? "Other tool") : undefined;
  // A connector page's (or filtered report page's) Visitors or Visits tile that
  // is only a range says why in its own ⓘ (unfiltered report tiles carry the
  // API's note from cards/glance).
  const current = overview.data?.current;
  const ranges = useMemo(
    () =>
      (report && !filtered) || tooLarge
        ? null
        : { visitors: visitorsEstimated(current), visits: visitsEstimated(current) },
    [report, filtered, tooLarge, current],
  );
  const tiles = useMemo(
    () =>
      metrics.map((m) => {
        const range =
          (m.id === "visitors" || m.id === "visits") && ranges
            ? rangeTileNote(m, ranges[m.id], service)
            : null;
        const days = tileDays && m.id === "visitors" ? tileDays : null;
        const note = range || days ? [m.note, range, days].filter(Boolean).join(" ") : null;
        return comparedWith || note
          ? { ...m, ...(note ? { note } : {}), ...(comparedWith ? { comparedWith } : {}) }
          : m;
      }),
    [metrics, tileDays, comparedWith, ranges, service],
  );
  const picked = tiles.find((m) => m.id === selected) ?? tiles[0];
  // A tool compare drawn in GA4's days: the legend names them (traffic charts only).
  const chartDays =
    comparedWith && isGlanceKey(picked?.id) ? chartDaysText(overTime.data?.meta) : null;
  // The other tool's days in yet another time zone: its gaps say why, once.
  const otherDays =
    comparedWith && isGlanceKey(picked?.id)
      ? otherDaysText(
          overTime.data?.meta,
          comparedWith,
          !!picked?.earlierSeries?.some((p) => p.value !== null),
        )
      : null;
  // A tile with its own step (search numbers by week): the menu shows it, greyed out.
  const shown = shownStep(picked, step);

  const extras = extraRow ? (extraMetrics?.length ?? 0) : 0;
  const rows = (count: number) =>
    report ? reportTileRows(count) : extras ? [count - extras, extras] : undefined;

  // The source's own answers (the traffic numbers and charts).
  const ownError =
    overview.isError && !overview.data
      ? overview.error
      : overTime.isError && !overTime.data
        ? overTime.error
        : undefined;
  // With the report's tiles, only the cards' answer failing fails them all;
  // a failed source says so in the chart's place for its own tiles.
  const failed = report
    ? report.glance.isError && !glance
      ? report.glance.error
      : undefined
    : ownError;
  // The report's tiles wait only for cards/glance; the chart area alone
  // waits for (or says it couldn't load) the picked tile's own chart.
  const reportState = report
    ? reportGlanceState({
        glance,
        picked: picked?.id,
        own: {
          pending: overview.isPending || (overTime.isPending && !overTime.data),
          failed: ownError !== undefined,
        },
      })
    : null;
  const loading = reportState
    ? reportState.loading
    : overview.isPending || (overTime.isPending && !overTime.data);
  const leftOut = leftOutNote(overTime.data?.meta, overTime.data?.step === "hour");
  // Visitors (or visits) steps without an exact number are not drawn: one sentence why.
  const people = selected === "visitors" || selected === "visits";
  const ranged = people
    ? (tooLarge ??
      rangeStepsNote(
        overTime.data,
        selected as "visitors" | "visits",
        !compare.startsWith("connector:"),
      ))
    : null;
  // A page group's visitors per GA4 day (the project is in another time zone).
  const perDay = people && !tooLarge && !report ? groupDaysNote(overTime.data?.meta) : null;
  // Visitors counted as the property's whole days (its time zone named), when GA4 couldn't be asked.
  const wholeDays =
    people && !tooLarge && !perDay ? wholeDaysNote(overview.data?.meta, overTime.data?.meta) : null;
  // Days before the connector's first data: nothing to compare with, an
  // earlier period only partly covered (no change), steps not drawn (a
  // chart drawn in GA4's days: said by the tiles' answer only).
  const firstData = glanceFirstDataNotes(overview.data?.meta, overTime.data?.meta);
  // Numbers GA4 hasn't sent yet: "—", never 0. Said once: by the chart, or
  // in it when it draws nothing at all.
  const late = notInYetText(overview.data?.meta, overTime.data?.meta);
  const lateEmpty =
    !!late &&
    !!picked?.current.length &&
    picked.current.every((p) => p.value === null) &&
    isEmptyPeriod(picked.current, picked.earlierSeries);
  // The report pages (Traffic, page groups, Page report: one chosen Source)
  // say nothing of days before the source's first data: the chart's empty
  // days show it. Connector pages keep the sentence.
  const quiet =
    [...(report ? [] : firstData), lateEmpty ? null : late, ranged, perDay, wholeDays, otherDays]
      .filter(Boolean)
      .join(" ") || null;

  return (
    <QuickGlance
      // The page's own heading says what this is, and the Filter row has the period line.
      hideTitle
      hidePeriod
      metrics={tiles}
      rows={rows(loading ? loadingCount : tiles.length)}
      selected={selected}
      onSelect={setSelected}
      periodLabel={periodLabel}
      currentLabel="This period"
      earlierLabel={earlierLabel(compare, tool)}
      comparedTool={comparedWith !== undefined}
      chartDays={chartDays}
      step={overTime.data?.step ?? step}
      loading={loading}
      loadingCount={loadingCount}
      error={failed}
      chartError={
        reportState?.chart === "failed" ? (
          <Failed
            what="this chart"
            error={ownError}
            onRetry={() => {
              if (overview.isError) void overview.refetch();
              if (overTime.isError) void overTime.refetch();
            }}
          />
        ) : reportState?.chart === "waiting" ? (
          <Skeleton className="h-full w-full" aria-label="Loading the chart" />
        ) : null
      }
      onRetry={() => {
        if (overview.isError) void overview.refetch();
        if (overTime.isError) void overTime.refetch();
        if (report?.glance.isError) void report.glance.refetch();
      }}
      busy={reloading(overview) || (!!report && reloading(report.glance))}
      // The step changed: only the chart loads again.
      chartBusy={reloading(overTime) || !!report?.chartsLoading?.includes(picked?.id ?? selected)}
      // "No visits" only when there are none: not when numbers are unavailable or pages were viewed.
      emptyText={
        // A tile with no number says why (no search engine connected), not "No visits".
        (picked?.value === null && picked.note ? picked.note : null) ??
        beforeDataText(picked, firstData) ??
        (lateEmpty && late
          ? late
          : glanceEmptyText(picked, overview.data?.current.pageviews, emptyText))
      }
      // One line in a place kept whether there's a note or not (two lines on
      // a phone; the whole text in its title when cut), so the top lists and
      // their pagers under the chart never move with the range or the metric.
      note={
        noteInTip ? (
          (warning || leftOut) && (
            <Note look="quiet" kind="warning">
              {[warning, leftOut].filter(Boolean).join(" ")}
            </Note>
          )
        ) : warning || leftOut ? (
          // Quiet: the fixed place cuts one line of text (a plain note's icon
          // and box don't cut).
          <Note look="quiet" kind="warning">
            {[warning, leftOut, quiet].filter(Boolean).join(" ")}
          </Note>
        ) : (
          quiet && <Note look="quiet">{quiet}</Note>
        )
      }
      // Kept in tip mode too: a warning appearing never moves what is under the chart.
      fixedNote
      chartControls={(late: boolean) => (
        <>
          {/* The older answer's note: gone while the placeholder shows (the
              controls are on the right: nothing moves). */}
          {noteInTip && quiet && !late && <InfoTip label="About this chart">{quiet}</InfoTip>}
          {steps.length > 1 && (
            <DropdownButton
              variant="quiet"
              // 26px tall, in a row of 20 (the settings button's -my-1 does the
              // same): the row keeps the placeholder's height, so nothing under
              // Quick glance moves when it loads.
              className="-my-[3px]"
              label="Chart step"
              align="end"
              value={shown.value}
              onChange={onStep}
              disabled={shown.locked}
              reason={
                shown.locked
                  ? `${picked?.label ?? "This number"} comes ${STEP_BY[shown.value]}.`
                  : undefined
              }
              options={[
                ...steps.map((o) => ({
                  value: o.value,
                  label: STEP_TEXT[o.value],
                  disabled: !o.enabled,
                  reason: o.enabled ? undefined : "There's no hourly data for these dates.",
                })),
                // The locked tile's own step, when the traffic steps don't have it.
                ...(shown.locked && !steps.some((o) => o.value === shown.value)
                  ? [{ value: shown.value, label: STEP_TEXT[shown.value], disabled: true }]
                  : []),
              ]}
            />
          )}
        </>
      )}
    />
  );
}
