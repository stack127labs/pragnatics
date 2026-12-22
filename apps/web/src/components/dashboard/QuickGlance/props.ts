// What QuickGlance takes: the chart type and every prop.

import type { ReactNode } from "react";
import type { StepKey } from "../../../lib/analytics.ts";
import type { QuickGlanceMetric } from "../../../lib/quick-glance.ts";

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
