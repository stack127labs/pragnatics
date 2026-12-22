// The loading view: placeholders in the same places as the tiles, legend, note and chart.
import type { ReactNode } from "react";
import { tileRows } from "../../../lib/quick-glance.ts";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { chartTitleClass, noteSlot, noteSlotFixed } from "./classes.ts";
import { LegendPlaceholder } from "./Legend.tsx";
import { placeholderTile, TileGrid } from "./TileGrid.tsx";

export function Loading({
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
