// A row of numbers in a card's top: Quick glance's look without the tabs or
// the chart. The Revenue section (Revenue, RPM, Page views, Share of site)
// uses it. Each tile is its label and its number, nothing under it: what a
// number is, or why it is "≥", is in the ⓘ by the label (InfoTip).

import type { ReactNode } from "react";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { InfoTip, NumberText } from "./InfoTip.tsx";

export interface Tile {
  id: string;
  label: string;
  value: ReactNode;
  /** What the number is, or why it is "≥": the tooltip of the ⓘ by the label. */
  tip?: string;
}

/** Two to a row on a narrow card, all in one row (up to four) from 560px of card (a container query). */
export function Tiles({
  tiles,
  loading = false,
  className,
}: {
  tiles: Tile[];
  loading?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "grid grid-cols-2 gap-px border-b bg-border",
        // As many columns as tiles (up to four), so no empty cell shows.
        tiles.length === 3
          ? "@min-[560px]:grid-cols-3"
          : tiles.length >= 4 && "@min-[560px]:grid-cols-4",
        className,
      )}
    >
      {tiles.map((t) => (
        <div key={t.id} className="flex min-w-0 flex-col gap-1 bg-surface-100 p-3">
          <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-foreground-light">
            <span className="truncate">{t.label}</span>
            {!loading && t.tip && <InfoTip label={`About ${t.label}`}>{t.tip}</InfoTip>}
          </span>
          <span className="tabular truncate text-[19px] leading-7 tracking-tight text-foreground">
            {loading ? (
              <Skeleton className="inline-block h-[0.75em] w-16 align-middle" />
            ) : typeof t.value === "string" ? (
              <NumberText text={t.value} />
            ) : (
              t.value
            )}
          </span>
        </div>
      ))}
    </div>
  );
}
