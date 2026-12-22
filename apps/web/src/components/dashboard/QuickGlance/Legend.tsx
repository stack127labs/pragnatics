// The chart's legend, whose height never changes with the items shown, and its loading placeholder.
import type { ReactNode } from "react";
import {
  CAN_STILL_CHANGE,
  earlierLook,
  IN_PROGRESS,
  STILL_PROCESSING,
} from "../../../lib/quick-glance.ts";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { CURRENT_COLOR, FRESH_BAR, FRESH_COLOR } from "./classes.ts";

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
export function Legend({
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

/** The legend's placeholder (Loading's), its height the legend's: one line, two under MEDIUM. */
export function LegendPlaceholder({ comparedTool = false }: { comparedTool?: boolean }) {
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
