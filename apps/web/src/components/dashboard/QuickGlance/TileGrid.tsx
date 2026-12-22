// The tiles in their rows (one grid, or a grid per row) and a tile's loading placeholder.

import type { CSSProperties, HTMLAttributes, ReactNode } from "react";
import { firstTakesRow, type TileRow } from "../../../lib/quick-glance.ts";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import {
  deltaBase,
  deltaFirstRow,
  labelRowClass,
  rowGrid,
  tabsGrid,
  tabsRows,
  tileBase,
  tileFirstRow,
  valueBase,
  valueFirstRow,
  valueNarrow,
  vsClass,
} from "./classes.ts";

/**
 * The tiles in their rows: one grid (the usual case), or a grid per row.
 * `tile(i, first)` draws the tile at index i; `first` when it takes its
 * row's whole width on narrow widths.
 */
export function TileGrid({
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

/** A tile's placeholder: Loading's, and Loaded's during a slow reload. */
export function placeholderTile(i: number, first: boolean) {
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
