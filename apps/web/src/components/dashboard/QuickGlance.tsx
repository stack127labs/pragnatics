// Quick glance: a row of metric tiles that are also tabs, and under them the
// selected metric over time (the period as a brand line with a faint fill,
// the earlier period as a grey dashed line, or another tool's numbers for
// the same time as a solid line in the second chart colour). General, not website-only: it
// takes 2 to 6 metrics, each with its own formatted values and two series.
//
// The layout follows the component's own width (container queries), never
// the window's:
//   820px and wider  all tiles in one line
//   560 to 819px     all in one line, smaller values, "vs …" under the chip
//   under 560px      two to a row; with an odd count the first takes the whole
//                    row (value left, change right): 1 + 2 + 2, no empty cell
// The chart gets lower and shows fewer date labels as the width shrinks
// (lib/quick-glance.ts, where the rules are tested).
//
// `rows` puts the tiles in more than one row (the page report: traffic, then
// search and revenue), each row laid out as above on its own; arrow keys
// still move through every tile. A metric with its own `step` (numbers by
// week next to traffic by day) charts with that step's labels.
//
// `chartMetric` charts a number that is not a tile (the ad revenue page's
// More numbers): no tile is selected then. With `chartTitle` a line over the
// chart names what it shows, always there so nothing moves when it changes.

import { ArrowDown, ArrowUp, Info, Settings } from "lucide-react";
import {
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FOCUS_KEPT,
  useDelayedBusy,
  useFocusKept,
  useHeldHeight,
} from "../../hooks/use-delayed-busy.ts";
import { axisLabel, pointTitle, type StepKey } from "../../lib/analytics.ts";
import { isolatedValues } from "../../lib/analytics-glance.ts";
import { chipBase, chipTone } from "../../lib/glance-styles.ts";
import {
  CAN_STILL_CHANGE,
  chartHeight,
  defaultFormat,
  earlierLook,
  earlierRowName,
  FRESH_DOTS,
  firstTakesRow,
  hasValues,
  IN_PROGRESS,
  isEmptyPeriod,
  labelIndexes,
  nextTab,
  type QuickGlanceMetric,
  STILL_PROCESSING,
  selectedIndex,
  splitFresh,
  type TileRow,
  tileChip,
  tileRows,
  wholeValues,
} from "../../lib/quick-glance.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Chart } from "../chart/Chart.tsx";
import { HoverTip, keyboardFocus, NumberText } from "../report/InfoTip.tsx";
import { SourceLabel } from "../report/SourceLabel.tsx";
import { Failed } from "./Failed.tsx";

export type { QuickGlanceMetric, SeriesPoint } from "../../lib/quick-glance.ts";

/** How the chart draws the two periods. */
export type QuickGlanceChartType = "line" | "bar";

export interface QuickGlanceProps {
  /** The metrics, 2 to 6. Ignored while `loading` or with an `error`. */
  metrics: QuickGlanceMetric[];
  /** The selected metric's id (controlled). An id not in the list selects the first. */
  selected?: string;
  /**
   * How many tiles each row holds, in order (default: all in one row). Each
   * row follows the widths above on its own. Also shapes the placeholder.
   */
  rows?: readonly number[];
  onSelect?: (id: string) => void;
  /** Chart this metric instead of a tile's (one shown elsewhere on the page): no tile is selected. */
  chartMetric?: QuickGlanceMetric | null;
  /** One line over the chart with the charted metric's name (always there, one line tall). */
  chartTitle?: boolean;
  /** The line on the right of the title: "Last 30 days vs the 30 days before". */
  periodLabel: string;
  /** The legend's names for the two lines. */
  currentLabel?: string;
  earlierLabel?: string;
  /**
   * The compared series is another tool's numbers for the same time, not an
   * earlier period: drawn solid in the second chart colour, and the tooltip
   * names it `earlierLabel` (no "Before", no time again).
   */
  comparedTool?: boolean;
  /**
   * One quiet line in the legend: whose days the chart's steps are ("Days in
   * New York time"), when they are not the project's.
   */
  chartDays?: string | null;
  /** What one point is: the date labels and the tooltip follow it. Default day. */
  step?: StepKey;
  /** Placeholder tiles and chart, the same sizes as the real ones. */
  loading?: boolean;
  /** How many placeholder tiles while loading. Default: the metrics' count, or 5. */
  loadingCount?: number;
  /** Set when the numbers didn't load: shows the reason and Retry. */
  error?: unknown;
  /**
   * Set when only the picked tile's chart didn't load (its number came from
   * another answer): shown in the chart's place, at the chart's height, with
   * the tiles, legend and note where they are.
   */
  chartError?: ReactNode;
  onRetry?: () => void;
  /**
   * Line or bar chart, picked with the settings button on the chart. Give it
   * (with `onChartTypeChange`) to control it, e.g. to remember it; without it
   * the component keeps its own, starting with `defaultChartType` (line).
   */
  chartType?: QuickGlanceChartType;
  onChartTypeChange?: (type: QuickGlanceChartType) => void;
  defaultChartType?: QuickGlanceChartType;
  /** The chart's line when the period has nothing in it. */
  emptyText?: string;
  /**
   * What points marked `fresh` are called, in the legend and the tooltip
   * (default "Not final"), for metrics without their own `freshLabel`. They
   * are drawn lighter and dotted.
   */
  freshLabel?: string;
  /**
   * More chart controls, left of the settings button: a quiet Dropdown button
   * for the step. A function is told when the chart shows its placeholder
   * (`late`), so what belongs to the older answer (an ⓘ with its days) can
   * hide while the controls stay.
   */
  chartControls?: ReactNode | ((late: boolean) => ReactNode);
  /** A short line over the chart (a Note, plain look): what the numbers leave out. */
  note?: ReactNode;
  /**
   * The note's place is one fixed height whatever its words: one line, two
   * under MEDIUM, longer text cut with "…" and the whole text in its title.
   * For a note that is always there and changes with the range (the days
   * that can still change), so the chart and everything under it never move.
   * The place is kept without a note too (and while loading), for a note
   * that comes and goes.
   */
  fixedNote?: boolean;
  /**
   * The numbers are an older answer while the new one loads: they stay as
   * they are for a moment (useDelayedBusy), then the placeholder shows, at
   * the card's height, with the chart's controls where they are.
   */
  busy?: boolean;
  /**
   * Only the chart is an older answer (its step changed): the tiles stay,
   * and after the same moment the chart's place shows its placeholder.
   */
  chartBusy?: boolean;
  title?: string;
  /** Keep the title for screen readers only (a page where it adds nothing); the period line stays. */
  hideTitle?: boolean;
  /**
   * Leave the period line out (the page shows it elsewhere, as the analytics
   * page does on its Filter row). With `hideTitle` nothing shows above the tiles.
   */
  hidePeriod?: boolean;
  className?: string;
}

// ---------------------------------------------------------------------------
// Classes. Container query widths match WIDE (820) and MEDIUM (560) in lib/quick-glance.ts.
// ---------------------------------------------------------------------------

const rowGrid =
  "grid grid-cols-2 gap-px bg-border @min-[560px]:grid-cols-[repeat(var(--qg-count),minmax(0,1fr))]";
const tabsGrid = `${rowGrid} border-b`;
/** Several rows (`rows`): one under the other, a 1px line between. */
const tabsRows = "flex flex-col gap-px border-b bg-border";

/**
 * The tiles in their rows: one grid (the usual case), or a grid per row.
 * `tile(i, first)` draws the tile at index i; `first` when it takes its
 * row's whole width on narrow widths.
 */
function TileGrid({
  segments,
  tile,
  ...props
}: {
  segments: TileRow[];
  tile: (i: number, first: boolean) => ReactNode;
} & HTMLAttributes<HTMLDivElement>) {
  const cells = (row: TileRow) =>
    Array.from({ length: row.size }, (_, k) =>
      tile(row.start + k, k === 0 && firstTakesRow(row.size)),
    );
  const [only] = segments;
  if (segments.length === 1 && only)
    return (
      <div {...props} className={tabsGrid} style={{ "--qg-count": only.size } as CSSProperties}>
        {cells(only)}
      </div>
    );
  return (
    <div {...props} className={tabsRows}>
      {segments.map((row) => (
        <div
          key={row.start}
          role="presentation"
          className={rowGrid}
          style={{ "--qg-count": row.size } as CSSProperties}
        >
          {cells(row)}
        </div>
      ))}
    </div>
  );
}

const tileBase =
  "relative flex min-w-0 cursor-pointer flex-col gap-1 bg-surface-100 p-3 text-left transition-colors hover:bg-surface-200 focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand @max-[820px]:p-2.5";

/** The first tile on narrow widths with an odd count: the whole row, value left, change right. */
const tileFirstRow =
  "@max-[560px]:col-span-2 @max-[560px]:grid @max-[560px]:grid-cols-[minmax(0,1fr)_auto] @max-[560px]:items-end @max-[560px]:gap-x-3";

const selectedLine =
  "bg-surface-200 after:absolute after:inset-x-0 after:top-0 after:h-0.5 after:bg-brand";

/** The label, and the source on its right (cut before the label is). */
const labelRowClass =
  "flex min-w-0 items-baseline gap-2 text-xs leading-4 text-foreground-light @max-[560px]:col-start-1";

const valueBase =
  "tabular truncate text-[22px] leading-7 tracking-tight text-foreground @max-[820px]:text-[19px] @max-[560px]:col-start-1";
const valueNarrow = "@max-[560px]:text-xl";
const valueFirstRow = "@max-[560px]:text-[26px] @max-[560px]:leading-8";

// The change and "vs …" line keeps its height without them (no compare, or
// none possible), so the tiles never change size: two lines from 560 to 819px.
const deltaBase =
  "flex min-h-[18px] @max-[820px]:min-h-9 @max-[560px]:min-h-[18px] min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 @max-[820px]:flex-col @max-[820px]:items-start @max-[560px]:flex-row @max-[560px]:items-center";
const deltaFirstRow =
  "@max-[560px]:col-start-2 @max-[560px]:row-span-2 @max-[560px]:row-start-1 @max-[560px]:self-center @max-[560px]:justify-end";

export { chipBase, chipTone } from "../../lib/glance-styles.ts";

/**
 * The note over the chart: at least one line, two under MEDIUM (a note that
 * wraps on a phone for one range and not another never moves the chart). The
 * loading placeholder keeps the same place.
 */
const noteSlot = "px-1 pb-1.5 @max-[560px]:min-h-[38px]";
/**
 * `fixedNote`: exactly one line (16px and the 6px under it), two under
 * MEDIUM, whatever the words; the note's text is cut at the last line.
 */
const noteSlotFixed =
  "h-[22px] overflow-hidden px-1 pb-1.5 *:line-clamp-1 @max-[560px]:h-[38px] @max-[560px]:*:line-clamp-2";

const vsClass = "tabular truncate text-xs leading-4 text-foreground-lighter";

/** `chartTitle`: one line (20px and the 4px under it), cut with "…". */
const chartTitleClass =
  "m-0 h-6 truncate px-1 pb-1 text-[13px] font-medium leading-5 text-foreground";

/** The colours, from the theme's tokens (Chart.tsx resolves them for light and dark). */
const CURRENT_COLOR = "var(--chart-1)";
const CURRENT_FILL = "color-mix(in srgb, var(--chart-1) 14%, transparent)";
// The compared series' colours: earlierLook (lib/quick-glance.ts).
/** The widest a bar gets (few bars on a wide chart). */
const BAR_MAX = 48;

/** Points not final yet: the brand colour, lighter (a dotted line, a pale bar). */
const FRESH_COLOR = "color-mix(in srgb, var(--chart-1) 50%, transparent)";
const FRESH_BAR = "color-mix(in srgb, var(--chart-1) 40%, transparent)";
// ---------------------------------------------------------------------------

/** Maps raw container width to the 5 discrete breakpoints that affect chart height or label count. */
function widthBucket(w: number): number {
  if (w < 420) return 320;
  if (w < 560) return 480;
  if (w < 820) return 680;
  if (w < 1000) return 900;
  return 1200;
}

/** The component's width bucket, measured before paint and updated only across layout breakpoints. */
function useWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(widthBucket(el.getBoundingClientRect().width));
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const next = widthBucket(entry.contentRect.width);
      setWidth((prev) => (prev === next ? prev : next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

export function QuickGlance({
  metrics,
  selected,
  onSelect,
  rows,
  chartMetric = null,
  chartTitle = false,
  periodLabel,
  currentLabel = "This period",
  earlierLabel = "Period before",
  comparedTool = false,
  chartDays = null,
  step = "day",
  loading = false,
  loadingCount,
  error,
  chartError,
  onRetry,
  emptyText = "Nothing in this period.",
  freshLabel = "Not final",
  chartType,
  onChartTypeChange,
  defaultChartType = "line",
  chartControls,
  note,
  fixedNote = false,
  busy = false,
  chartBusy = false,
  title = "Quick glance",
  hideTitle = false,
  hidePeriod = false,
  className,
}: QuickGlanceProps) {
  const [ownType, setOwnType] = useState<QuickGlanceChartType>(defaultChartType);
  const type = chartType ?? ownType;
  const setType = (next: QuickGlanceChartType) => {
    setOwnType(next);
    onChartTypeChange?.(next);
  };
  const ref = useRef<HTMLElement>(null);
  const width = useWidth(ref);
  const height = chartHeight(width);
  const titleId = useId();
  const failed = error !== undefined && error !== null && error !== false;
  // A reload slower than a moment: the placeholder, at the height shown before.
  const late = useDelayedBusy(busy) && !loading && !failed;
  // A tile picked while its chart loads: the chart held is another range's,
  // never seen for this one, so its placeholder shows at once.
  const pickSettled = useRef(selected);
  if (!chartBusy) pickSettled.current = selected;
  const pickedLoading = chartBusy && pickSettled.current !== selected;
  const chartLate = (useDelayedBusy(chartBusy) || pickedLoading) && !late && !loading && !failed;
  const held = useHeldHeight(ref, late || chartLate);
  useFocusKept(ref, late);
  const shownControls =
    typeof chartControls === "function" ? chartControls(late || chartLate) : chartControls;
  const controls = (
    <>
      {shownControls}
      <ChartSettings chartType={type} onChartType={setType} />
    </>
  );

  return (
    <section
      ref={ref}
      aria-labelledby={titleId}
      className={cn("@container", FOCUS_KEPT, className)}
      style={held}
    >
      {hideTitle && hidePeriod ? (
        <h2 id={titleId} className="sr-only">
          {title}
        </h2>
      ) : (
        <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <h2
            id={titleId}
            className={cn("text-[15px] font-medium text-foreground", hideTitle && "sr-only")}
          >
            {title}
          </h2>
          {/* On the right like beside the title, also when the title is hidden. */}
          {!hidePeriod && (
            <span className="ml-auto text-right text-xs text-foreground-lighter @max-[560px]:w-full">
              {periodLabel}
            </span>
          )}
        </div>
      )}
      {failed ? (
        <Card className="flex items-center px-4 py-6" style={{ minHeight: height + 134 }}>
          <Failed what="the numbers" error={error} onRetry={() => onRetry?.()} />
        </Card>
      ) : loading || (late && !metrics.length) ? (
        <Loading
          // A reload: as many tiles as shown, and the chart's controls stay.
          count={late && metrics.length ? metrics.length : (loadingCount ?? (metrics.length || 5))}
          rows={rows}
          height={height}
          note={!!note || fixedNote}
          fixedNote={fixedNote}
          chartTitle={chartTitle}
          controls={late ? controls : undefined}
          comparedTool={comparedTool}
        />
      ) : (
        <Loaded
          metrics={metrics}
          selected={selected}
          onSelect={onSelect}
          rows={rows}
          chartMetric={chartMetric}
          chartTitle={chartTitle}
          periodLabel={periodLabel}
          currentLabel={currentLabel}
          earlierLabel={earlierLabel}
          comparedTool={comparedTool}
          chartDays={chartDays}
          step={step}
          emptyText={emptyText}
          chartError={chartError}
          freshLabel={freshLabel}
          chartType={type}
          onChartType={setType}
          chartControls={shownControls}
          note={note}
          fixedNote={fixedNote}
          busy={busy || chartBusy}
          late={late}
          chartLate={chartLate}
          width={width}
          height={height}
        />
      )}
    </section>
  );
}

function Loaded({
  metrics,
  selected,
  onSelect,
  rows,
  chartMetric,
  chartTitle,
  periodLabel,
  currentLabel,
  earlierLabel,
  comparedTool,
  chartDays,
  step,
  emptyText,
  chartError,
  freshLabel,
  chartType,
  onChartType,
  chartControls,
  note,
  fixedNote,
  busy,
  late,
  chartLate,
  width,
  height,
}: Required<
  Pick<
    QuickGlanceProps,
    | "metrics"
    | "periodLabel"
    | "currentLabel"
    | "earlierLabel"
    | "comparedTool"
    | "step"
    | "emptyText"
    | "freshLabel"
  >
> &
  Pick<QuickGlanceProps, "selected" | "onSelect" | "note" | "rows" | "chartError" | "chartDays"> & {
    chartControls?: ReactNode;
    chartMetric: QuickGlanceMetric | null;
    chartTitle: boolean;
    fixedNote: boolean;
    busy: boolean;
    /**
     * A slow reload of everything: the tiles' placeholders in their place and
     * the chart's, in the same tree, so the chart's controls stay the same
     * elements (a focused one keeps its focus).
     */
    late: boolean;
    /** The chart's placeholder in its place (a slow reload of the chart alone). */
    chartLate: boolean;
    chartType: QuickGlanceChartType;
    onChartType: (type: QuickGlanceChartType) => void;
    width: number;
    height: number;
  }) {
  const id = useId();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  /** The tile with keyboard focus, or last tapped: its note's tooltip shows. */
  const [focused, setFocused] = useState<number | null>(null);
  /** The last press was a touch (no hover on a phone: a tap shows the note). */
  const touch = useRef(false);
  const index = selectedIndex(metrics, selected);
  const metric = chartMetric ?? metrics[index];
  const segments = tileRows(metrics.length, rows);

  const choose = (i: number, focus: boolean) => {
    const m = metrics[i];
    if (!m) return;
    onSelect?.(m.id);
    if (focus) tabs.current[i]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const next = nextTab(index, metrics.length, event.key);
    if (next === null) return;
    event.preventDefault();
    choose(next, true);
  };

  return (
    <Card aria-busy={busy || late || undefined}>
      <TileGrid
        role={late ? undefined : "tablist"}
        aria-label={late ? undefined : "Numbers"}
        segments={segments}
        onKeyDown={late ? undefined : onKeyDown}
        tile={(i, first) => {
          if (late) return placeholderTile(i, first);
          const m = metrics[i];
          if (!m) return null;
          const on = !chartMetric && i === index;
          const chip = tileChip(m);
          // Why "—", or why "≥" (a lowest count): in a tooltip on the
          // number, open on hover, while the tile has keyboard focus, or
          // after a tap (phones have no hover).
          const note = m.note ?? null;
          return (
            <button
              key={m.id}
              ref={(el) => {
                tabs.current[i] = el;
              }}
              id={`${id}-tab-${i}`}
              type="button"
              role="tab"
              aria-selected={on}
              aria-controls={`${id}-panel`}
              aria-describedby={note ? `${id}-note-${i}` : undefined}
              tabIndex={i === index ? 0 : -1}
              onPointerDown={(e) => {
                touch.current = e.pointerType !== "mouse";
              }}
              onClick={() => {
                choose(i, false);
                // A tap on a tile with a note shows it (again: hides it).
                if (touch.current) setFocused((f) => (note && f !== i ? i : null));
              }}
              onFocus={(e) => setFocused(keyboardFocus(e.currentTarget) ? i : null)}
              onBlur={() => setFocused(null)}
              className={cn(tileBase, first && tileFirstRow, on && selectedLine)}
            >
              <span className={labelRowClass}>
                <span className="min-w-0 truncate" title={m.sub ? `${m.label}, ${m.sub}` : m.label}>
                  {m.label}
                  {m.sub && <span className="text-foreground-lighter"> · {m.sub}</span>}
                </span>
                <SourceLabel source={m.source} className="ml-auto max-w-[50%]" />
              </span>
              <span
                className={cn(valueBase, first ? valueFirstRow : valueNarrow)}
                title={note ? undefined : (m.value ?? "No number")}
              >
                <HoverTip tip={note} focused={focused === i}>
                  {m.value === null ? "—" : <NumberText text={m.value} />}
                  {note && (
                    <Info
                      aria-hidden
                      className="mb-0.5 ml-1.5 inline size-3 align-middle text-foreground-muted"
                      strokeWidth={2.25}
                    />
                  )}
                </HoverTip>
              </span>
              {note && (
                <span id={`${id}-note-${i}`} className="sr-only">
                  {note}
                </span>
              )}
              <span className={cn(deltaBase, first && deltaFirstRow)}>
                {chip?.quiet ? (
                  <span className={vsClass}>{chip.text}</span>
                ) : (
                  chip && (
                    <span className={cn(chipBase, chipTone[chip.tone])}>
                      {chip.arrow === "up" ? (
                        <ArrowUp size={12} aria-label="Up" />
                      ) : chip.arrow === "down" ? (
                        <ArrowDown size={12} aria-label="Down" />
                      ) : null}
                      {chip.text}
                    </span>
                  )
                )}
                {m.earlier !== null && (
                  <span
                    className={vsClass}
                    title={m.comparedWith ? `${m.comparedWith}: ${m.earlier}` : undefined}
                  >
                    vs {m.earlier}
                    {m.comparedWith && <span className="sr-only"> in {m.comparedWith}</span>}
                  </span>
                )}
              </span>
            </button>
          );
        }}
      />
      <div
        role="tabpanel"
        id={`${id}-panel`}
        aria-labelledby={chartMetric ? undefined : `${id}-tab-${index}`}
        aria-label={chartMetric ? chartMetric.label : undefined}
        className="px-3 pb-1.5 pt-3"
      >
        {metric && (
          <Panel
            metric={metric}
            chartTitle={chartTitle}
            periodLabel={periodLabel}
            currentLabel={currentLabel}
            earlierLabel={earlierLabel}
            comparedTool={comparedTool}
            chartDays={chartDays}
            step={metric.step ?? step}
            emptyText={emptyText}
            chartError={chartError}
            freshLabel={freshLabel}
            chartType={chartType}
            onChartType={onChartType}
            chartControls={chartControls}
            note={note}
            fixedNote={fixedNote}
            late={late || chartLate}
            width={width}
            height={height}
          />
        )}
      </div>
    </Card>
  );
}

/** One legend item: a line or a square in the series' colour, then the name. */
function LegendItem({
  label,
  bars,
  color,
  bar,
  dashed,
  dotted,
}: {
  label: ReactNode;
  bars: boolean;
  color: string;
  bar: string;
  dashed?: boolean;
  dotted?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {bars ? (
        <i aria-hidden className="size-2.5 rounded-[2px]" style={{ background: bar }} />
      ) : (
        <i
          aria-hidden
          className={cn("w-3.5 border-t-2", dashed && "border-dashed", dotted && "border-dotted")}
          style={{ borderColor: color }}
        />
      )}
      {label}
    </span>
  );
}

/**
 * Every name points not final can have, one over another in one place: as
 * wide as the longest, so the legend's reserved height is the same whichever
 * tile is picked (traffic's "In progress", search's "Still processing",
 * revenue's "Can still change").
 */
function FreshLabels({ label }: { label: string }) {
  const all = [...new Set([label, IN_PROGRESS, STILL_PROCESSING, CAN_STILL_CHANGE])];
  return (
    <span className="inline-grid">
      {all.map((l) => (
        <span key={l} className="col-start-1 row-start-1">
          {l}
        </span>
      ))}
    </span>
  );
}

const legendRow =
  "col-start-1 row-start-1 flex min-w-0 flex-wrap content-start gap-x-3.5 gap-y-1 text-[11px] leading-4 text-foreground-lighter";

/**
 * The legend's height under MEDIUM with another tool compared: two lines of
 * items, then the line naming whose days the chart's steps are.
 */
const TOOL_LEGEND_NARROW = "@max-[560px]:min-h-14";

/**
 * The legend. Its height never depends on which items show (the earlier
 * period and the points not final come and go with the range), so the chart
 * and everything under it never move: an invisible copy with every item
 * sits in the same grid cell and sets the height, and under MEDIUM it is
 * always two lines tall (the date labels change length with the range).
 * With another tool compared, the line naming whose days the steps are
 * ("Days in New York time") has its place whether or not the answer has one
 * yet: one line of at most 14rem beside the items, under MEDIUM a line of
 * its own under them (TOOL_LEGEND_NARROW).
 */
function Legend({
  currentLabel,
  earlierLabel,
  freshLabel,
  showEarlier,
  showFresh,
  bars,
  comparedTool,
  chartDays,
}: {
  currentLabel: string;
  earlierLabel: string;
  freshLabel: string;
  showEarlier: boolean;
  /** The compared series is another tool's (earlierLook). */
  comparedTool: boolean;
  /** The period has points not final yet. */
  showFresh: boolean;
  bars: boolean;
  /** Whose days the steps are, after the items (quiet, no mark). */
  chartDays?: string | null;
}) {
  const current = (
    <LegendItem label={currentLabel} bars={bars} color={CURRENT_COLOR} bar={CURRENT_COLOR} />
  );
  const look = earlierLook(comparedTool);
  const earlier = (
    <LegendItem
      label={earlierLabel}
      bars={bars}
      color={look.line}
      bar={look.bar}
      dashed={look.dashed}
    />
  );
  const fresh = (
    <LegendItem label={freshLabel} bars={bars} color={FRESH_COLOR} bar={FRESH_BAR} dotted />
  );
  // The reserved copy: as wide as the longest name points not final can have.
  const freshPlace = (
    <LegendItem
      label={<FreshLabels label={freshLabel} />}
      bars={bars}
      color={FRESH_COLOR}
      bar={FRESH_BAR}
      dotted
    />
  );
  const days = (
    <span className="max-w-56 truncate" title={chartDays ?? undefined}>
      {chartDays}
    </span>
  );
  if (!comparedTool)
    return (
      <div className="grid min-w-0 @max-[560px]:min-h-9">
        <div aria-hidden className={cn(legendRow, "invisible")}>
          {current}
          {earlier}
          {freshPlace}
        </div>
        <div className={legendRow}>
          {current}
          {showEarlier && earlier}
          {showFresh && fresh}
        </div>
      </div>
    );
  return (
    <div className={cn("grid min-w-0", TOOL_LEGEND_NARROW)}>
      <div aria-hidden className={cn(legendRow, "invisible @max-[560px]:min-h-9")}>
        {current}
        {earlier}
        {freshPlace}
        <span className="w-56 max-w-full @max-[560px]:hidden" />
      </div>
      <div className={legendRow}>
        {current}
        {showEarlier && earlier}
        {showFresh && fresh}
        {chartDays && <span className="contents @max-[560px]:hidden">{days}</span>}
      </div>
      <div className="col-start-1 row-start-2 mt-1 hidden min-w-0 text-[11px] leading-4 text-foreground-lighter @max-[560px]:flex">
        {chartDays && days}
      </div>
    </div>
  );
}

/** The chart's settings: line or bar. */
function ChartSettings({
  chartType,
  onChartType,
}: {
  chartType: QuickGlanceChartType;
  onChartType: (type: QuickGlanceChartType) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Chart settings"
          title="Chart settings"
          className="-my-1 flex size-7 shrink-0 items-center justify-center rounded-md text-foreground-lighter transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand data-[state=open]:bg-surface-200 data-[state=open]:text-foreground"
        >
          <Settings aria-hidden className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuLabel>Chart</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={chartType}
          onValueChange={(v) => onChartType(v === "bar" ? "bar" : "line")}
        >
          <DropdownMenuRadioItem value="line">Line</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="bar">Bar</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function Panel({
  metric,
  chartTitle,
  periodLabel,
  currentLabel,
  earlierLabel,
  comparedTool,
  chartDays,
  step,
  emptyText,
  chartError,
  freshLabel: blockFreshLabel,
  chartType,
  onChartType,
  chartControls,
  note,
  fixedNote,
  late,
  width,
  height,
}: {
  metric: QuickGlanceMetric;
  chartTitle: boolean;
  periodLabel: string;
  currentLabel: string;
  earlierLabel: string;
  comparedTool: boolean;
  chartDays?: string | null;
  step: StepKey;
  emptyText: string;
  chartError?: ReactNode;
  freshLabel: string;
  chartType: QuickGlanceChartType;
  onChartType: (type: QuickGlanceChartType) => void;
  chartControls?: ReactNode;
  note?: ReactNode;
  fixedNote: boolean;
  /** The chart is reloading slowly: the first-load placeholder in its place, the controls stay. */
  late: boolean;
  width: number;
  height: number;
}) {
  const { current, earlierSeries: earlier } = metric;
  // The metric's own name for points not final, else the block's.
  const freshLabel = metric.freshLabel ?? blockFreshLabel;
  const bars = chartType === "bar";
  const empty = isEmptyPeriod(current, earlier);
  const showEarlier = hasValues(earlier);
  const split = useMemo(() => splitFresh(current), [current]);
  const anyFresh = split.fresh !== null;
  const option = useMemo(() => {
    const look = earlierLook(comparedTool);
    const format = metric.formatValue ?? defaultFormat;
    const multiDay = new Set(current.map((p) => p.time.slice(0, 10))).size > 1;
    const labels = current.map((p) => axisLabel(p.time, step, multiDay));
    const shown = new Set(labelIndexes(current.length, width));
    // A blank point with a note (why it is blank) says so under its row, not "No data".
    const value = (v: number | null | undefined, why?: string) =>
      typeof v === "number" ? esc(format(v)) : why ? "" : "No data";
    const row = (color: string, name: string, v: number | null | undefined, why?: string) =>
      `<div class="chart-tooltip-row"><span class="chart-tooltip-dot" style="background:${color}"></span><span class="chart-tooltip-name">${esc(name)}</span><span class="chart-tooltip-value">${value(v, why)}</span></div>`;
    const noteLine = (text: string) => `<div class="chart-tooltip-note">${esc(text)}</div>`;
    return {
      grid: { left: 0, right: 4, top: 8, bottom: 0 },
      tooltip: {
        confine: true,
        // Colours are resolved by Chart.tsx before the formatter runs, so read them from the series.
        formatter: (
          items: { dataIndex: number; color?: string; seriesIndex: number; seriesName?: string }[],
        ) => {
          const list = Array.isArray(items) ? items : [items];
          const i = list[0]?.dataIndex ?? 0;
          const point = current[i];
          if (!point) return "";
          const colorOf = (s: number) => esc(list.find((p) => p.seriesIndex === s)?.color ?? "");
          const before = earlier[i];
          // A step where two time zones' days meet: one quiet line under its
          // row (its span, or why it is blank); the same line for both rows once.
          const nowNote = point.note;
          const beforeNote = showEarlier ? before?.note : undefined;
          // A point not final yet: its own (lighter) colour and its name after the label.
          const rows = [
            point.fresh
              ? row(
                  colorOf(2) || colorOf(1),
                  `${metric.label} · ${freshLabel}`,
                  point.value,
                  nowNote,
                )
              : row(colorOf(1) || colorOf(2), metric.label, point.value, nowNote),
          ];
          if (nowNote && nowNote !== beforeNote) rows.push(noteLine(nowNote));
          if (showEarlier) {
            rows.push(
              row(
                colorOf(0),
                earlierRowName(comparedTool, earlierLabel, before, step, multiDay),
                before?.value,
                beforeNote,
              ),
            );
            if (beforeNote) rows.push(noteLine(beforeNote));
          }
          return `<div class="chart-tooltip"><div class="chart-tooltip-title">${esc(pointTitle(point.time, step))}</div>${rows.join("")}</div>`;
        },
      },
      xAxis: {
        data: current.map((p) => p.time),
        axisLabel: {
          formatter: (_: string, i: number) => labels[i] ?? "",
          interval: (i: number) => shown.has(i),
          alignMinLabel: "left",
          alignMaxLabel: "right",
        },
      },
      yAxis: {
        splitNumber: 3,
        // Counts step by whole numbers: no "0, 0, 1, 1, 1" for a new site.
        ...(wholeValues(current, earlier) ? { minInterval: 1 } : {}),
        axisLabel: { formatter: metric.formatAxis ?? defaultFormat },
        // Upside down (position): smaller at the top, fitted to the data
        // (whole steps, never above 1) so small moves still show.
        ...(metric.reverseAxis
          ? {
              inverse: true,
              scale: true,
              min: (v: { min: number }) => Math.max(1, Math.floor(v.min)),
              max: (v: { max: number }) => Math.ceil(v.max),
            }
          : {}),
      },
      series: bars
        ? [
            // Side by side per day: the compared series first (left); an
            // earlier period lighter, another tool in its own colour.
            {
              name: earlierLabel,
              type: "bar",
              data: current.map((_, i) => earlier[i]?.value ?? null),
              itemStyle: { color: look.bar, borderRadius: [2, 2, 0, 0] },
              // Wide bars, almost touching. With nothing compared the
              // current bar lies over the empty earlier one (-100%), so it
              // takes the whole slot (the series stay, the tooltip reads
              // them by index).
              barGap: showEarlier ? "0%" : "-100%",
              barCategoryGap: "12%",
              barMaxWidth: BAR_MAX,
              // Hourly ranges have more bars than pixels: let them be thinner than 1px rather than overlap (a string: ECharts reads the number 0 as its 1px default).
              barMinWidth: "0",
            },
            {
              name: metric.label,
              type: "bar",
              // A point not final yet: a paler bar.
              data: current.map((p) =>
                p.fresh ? { value: p.value, itemStyle: { color: FRESH_BAR } } : p.value,
              ),
              itemStyle: { color: CURRENT_COLOR, borderRadius: [2, 2, 0, 0] },
              barMaxWidth: BAR_MAX,
              barMinWidth: "0",
            },
          ]
        : [
            {
              name: earlierLabel,
              type: "line",
              data: current.map((_, i) => earlier[i]?.value ?? null),
              lineStyle: {
                color: look.line,
                width: look.width,
                type: look.dashed ? [4, 3] : "solid",
              },
              itemStyle: { color: look.line },
              z: 1,
            },
            {
              name: metric.label,
              type: "line",
              data: split.settled,
              lineStyle: { color: CURRENT_COLOR, width: 2 },
              itemStyle: { color: CURRENT_COLOR },
              // Upside down, the fill still runs to the bottom of the chart.
              areaStyle: { color: CURRENT_FILL, ...(metric.reverseAxis ? { origin: "end" } : {}) },
              // The hovered day gets a dot on the line.
              symbol: "circle",
              symbolSize: 7,
              emphasis: { disabled: false, scale: false, focus: "none" },
              z: 2,
            },
            // Points not final yet: the same line, lighter and dotted, from the last final one.
            ...(split.fresh
              ? [
                  {
                    name: `${metric.label} · ${freshLabel}`,
                    type: "line",
                    data: split.fresh,
                    lineStyle: { color: FRESH_COLOR, width: 2, type: FRESH_DOTS, cap: "round" },
                    itemStyle: { color: FRESH_COLOR },
                    symbol: "circle",
                    symbolSize: 7,
                    emphasis: { disabled: false, scale: false, focus: "none" },
                    z: 2,
                  },
                ]
              : []),
            // A point with no point on either side (one day, or one step
            // between unknown ones) draws no line: a dot of its line's colour,
            // after the three series the tooltip reads by index.
            ...dots(
              current.map((_, i) => earlier[i]?.value ?? null),
              earlierLabel,
              look.line,
              1,
            ),
            ...dots(
              split.settled,
              metric.label,
              CURRENT_COLOR,
              2,
              current.map((p) => p.value),
            ),
            ...(split.fresh
              ? dots(
                  split.fresh,
                  `${metric.label} · ${freshLabel}`,
                  FRESH_COLOR,
                  2,
                  current.map((p) => p.value),
                )
              : []),
          ],
    };
  }, [
    metric,
    current,
    earlier,
    earlierLabel,
    comparedTool,
    showEarlier,
    step,
    width,
    bars,
    split,
    freshLabel,
  ]);

  return (
    <>
      {chartTitle && (
        <p className={chartTitleClass} title={metric.label}>
          {metric.label}
        </p>
      )}
      <div className="flex items-center justify-between gap-2 px-1 pb-1.5">
        {late ? (
          <LegendPlaceholder comparedTool={comparedTool} />
        ) : (
          <Legend
            currentLabel={currentLabel}
            earlierLabel={earlierLabel}
            freshLabel={freshLabel}
            showEarlier={showEarlier}
            showFresh={anyFresh}
            bars={bars}
            comparedTool={comparedTool}
            chartDays={chartDays}
          />
        )}
        <div className="flex shrink-0 items-center gap-1">
          {chartControls}
          <ChartSettings chartType={chartType} onChartType={onChartType} />
        </div>
      </div>
      {late ? (
        <>
          {(note || fixedNote) && (
            <div className={cn(fixedNote ? noteSlotFixed : noteSlot, "flex")}>
              <Skeleton className="my-0.5 h-3 w-56 max-w-full" />
            </div>
          )}
          <Skeleton className="w-full" style={{ height }} aria-label="Loading the chart" />
        </>
      ) : (
        <>
          {fixedNote ? (
            // Kept without a note too, so the chart and what's under it never move.
            <FixedNote width={width}>{note || null}</FixedNote>
          ) : (
            note && <div className={noteSlot}>{note}</div>
          )}
          {chartError ? (
            // The chart's own height: nothing under Quick glance moves.
            <div className="flex items-center px-1" style={{ height }}>
              {chartError}
            </div>
          ) : empty ? (
            <div
              className="flex items-center justify-center rounded-md border border-dashed border-border-muted text-sm text-foreground-lighter"
              style={{ height }}
            >
              {emptyText}
            </div>
          ) : (
            <figure
              role="img"
              aria-label={`${metric.label} over time, ${periodLabel}, as a ${bars ? "bar" : "line"} chart`}
              className="m-0"
            >
              <Chart option={option} height={height} />
            </figure>
          )}
        </>
      )}
    </>
  );
}

/** The legend's placeholder (Loading's), its height the legend's: one line, two under MEDIUM. */
function LegendPlaceholder({ comparedTool = false }: { comparedTool?: boolean }) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-start gap-3.5",
        comparedTool ? TOOL_LEGEND_NARROW : "@max-[560px]:min-h-9",
      )}
    >
      <Skeleton className="my-1 h-3 w-20" />
      <Skeleton className="my-1 h-3 w-20" />
    </div>
  );
}

/**
 * The dots of a line's isolated points (isolatedValues), as one more series
 * after the chart's own (the tooltip reads series 0 to 2 by index), drawn
 * only where a line can't be; none when there are none.
 */
function dots(
  values: (number | null)[],
  name: string,
  color: string,
  z: number,
  all: (number | null)[] = values,
) {
  const alone = isolatedValues(all);
  const lone = values.map((v, i) => (v !== null && alone[i] !== null ? v : null));
  if (!lone.some((v) => v !== null)) return [];
  return [
    {
      name,
      type: "line",
      data: lone,
      showSymbol: true,
      symbol: "circle",
      symbolSize: 7,
      lineStyle: { width: 0, opacity: 0 },
      itemStyle: { color },
      tooltip: { show: false },
      emphasis: { disabled: true },
      z,
    },
  ];
}

/**
 * The note in its fixed place. When the words are cut, the whole text is the
 * place's title (on hover); screen readers read it whole either way, as the
 * cut is only drawn.
 */
function FixedNote({ width, children }: { width: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again when the words or the width change.
  useLayoutEffect(() => {
    const el = ref.current;
    const text = el?.firstElementChild;
    if (!el) return;
    if (!text) {
      el.removeAttribute("title");
      return;
    }
    const cut = text.scrollHeight > text.clientHeight + 1;
    if (cut) el.title = el.textContent?.trim() ?? "";
    else el.removeAttribute("title");
  }, [children, width]);
  return (
    <div ref={ref} className={noteSlotFixed}>
      {children}
    </div>
  );
}

/** A tile's placeholder: Loading's, and Loaded's during a slow reload. */
function placeholderTile(i: number, first: boolean) {
  return (
    <div
      key={`placeholder-${i}`}
      className={cn(tileBase, "cursor-default hover:bg-surface-100", first && tileFirstRow)}
    >
      {/* Inline placeholders inside the real line boxes, so the sizes match the text. */}
      {/* min-h-4: the loaded label's 16px line (the placeholder alone is 12px). */}
      <span className={cn(labelRowClass, "min-h-4 items-center")}>
        <Skeleton className="inline-block h-3 w-16 align-middle" />
      </span>
      <span className={cn(valueBase, first ? valueFirstRow : valueNarrow)}>
        <Skeleton className="inline-block h-[0.75em] w-20 align-middle" />
      </span>
      <span className={cn(deltaBase, first && deltaFirstRow)}>
        <Skeleton className="h-[18px] w-11 rounded-sm" />
        <span className={vsClass}>
          <Skeleton className="inline-block h-3 w-14 align-middle" />
        </span>
      </span>
    </div>
  );
}

function Loading({
  count,
  rows,
  height,
  note,
  fixedNote,
  chartTitle,
  controls,
  comparedTool,
}: {
  count: number;
  rows?: readonly number[];
  height: number;
  note: boolean;
  fixedNote: boolean;
  chartTitle: boolean;
  /** A reload: the chart's controls, where the loaded card has them, so they never go. */
  controls?: ReactNode;
  /** Another tool compared: the legend's line of whose days (TOOL_LEGEND_NARROW). */
  comparedTool: boolean;
}) {
  return (
    <Card aria-busy aria-label="Loading the numbers">
      <TileGrid segments={tileRows(count, rows)} tile={placeholderTile} />
      <div className="px-3 pb-1.5 pt-3">
        {chartTitle && (
          <div className={cn(chartTitleClass, "flex items-center")}>
            <Skeleton className="h-3.5 w-24" />
          </div>
        )}
        {/* 20px like the loaded row, whose settings button makes it that tall;
            under MEDIUM the legend's two lines (36px; with another tool
            compared three, 56px) and the 6px under it. */}
        {controls ? (
          // The loaded row: the legend's placeholder, the controls on the right.
          <div className="flex items-center justify-between gap-2 px-1 pb-1.5">
            <LegendPlaceholder comparedTool={comparedTool} />
            <div className="flex shrink-0 items-center gap-1">{controls}</div>
          </div>
        ) : (
          <div
            className={cn(
              "flex items-start gap-3.5 px-1 pb-1.5",
              comparedTool ? "@max-[560px]:min-h-[62px]" : "@max-[560px]:min-h-[42px]",
            )}
          >
            <Skeleton className="my-1 h-3 w-20" />
            <Skeleton className="my-1 h-3 w-20" />
          </div>
        )}
        {note && (
          // Flex: the placeholder's margin stays inside, as the note's line does.
          <div className={cn(fixedNote ? noteSlotFixed : noteSlot, "flex")}>
            <Skeleton className="my-0.5 h-3 w-56 max-w-full" />
          </div>
        )}
        <Skeleton className="w-full" style={{ height }} />
      </div>
    </Card>
  );
}
