// The Indexing page's row of four tiles, in Quick glance's tile
// look (label with its source on the right, then the number; on a narrow
// card the source sits on the number's line) without tabs or
// a chart: every number is today's state, so none is picked and none has a
// change. A tile without data says "No data", quietly, with why in its ⓘ.
// Broken pages, when there are some, gets a small status dot before its
// label (red with errors, else amber), never a coloured number.

import { useRef } from "react";
import { useDelayedBusy, useHeldHeight } from "../../../hooks/use-delayed-busy.ts";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { Failed } from "../../dashboard/Failed.tsx";
import { InfoTip } from "../../report/InfoTip.tsx";
import { SourceLabel } from "../../report/SourceLabel.tsx";
import type { IndexTile } from "./data.ts";

export function IndexTiles({
  tiles,
  loading,
  error,
  onRetry,
  busy = false,
}: {
  tiles: IndexTile[];
  loading: boolean;
  error?: unknown;
  onRetry?: () => void;
  /** An older answer while the new one loads: after a moment, the placeholder (useDelayedBusy). */
  busy?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const late = useDelayedBusy(busy) && !loading && !error;
  const held = useHeldHeight(ref, late);
  const placeholder = loading || late;
  return (
    <Card ref={ref} className="@container overflow-hidden" style={held}>
      {error ? (
        // The tiles' height, so nothing under them moves.
        <Failed
          what="the index numbers"
          error={error}
          onRetry={() => onRetry?.()}
          className="min-h-[84px] p-4"
        />
      ) : (
        <ul
          className="grid grid-cols-2 gap-px bg-border @min-[560px]:grid-cols-4"
          aria-busy={loading || busy || undefined}
        >
          {tiles.map((t) => (
            <li key={t.id} className="flex min-w-0 flex-col gap-1 bg-surface-100 p-3">
              <span className="flex min-w-0 items-baseline gap-2 text-xs leading-4 text-foreground-light">
                <span className="flex min-w-0 items-center gap-1.5">
                  {t.dot && !placeholder && (
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-full"
                      style={{ background: t.dot }}
                    />
                  )}
                  <span className="truncate">{t.label}</span>
                  {!placeholder && (
                    <InfoTip label={`About ${t.label}`} className="self-center">
                      {t.tip}
                    </InfoTip>
                  )}
                </span>
                {/* Narrow tiles: the source moves to the number's line, so the label stays whole. */}
                <SourceLabel source={t.source} className="ml-auto @max-[559px]:hidden" />
              </span>
              <span className="flex min-w-0 items-baseline gap-1.5">
                {placeholder ? (
                  <Skeleton className="my-1.5 inline-block h-4 w-16" />
                ) : t.value === null ? (
                  <span className="text-[15px] leading-7 text-foreground-lighter">No data</span>
                ) : (
                  <>
                    <span className="tabular truncate text-[22px] leading-7 tracking-tight text-foreground @max-[820px]:text-[19px]">
                      {t.value}
                    </span>
                    {t.sub && (
                      <span className="truncate text-xs text-foreground-lighter">{t.sub}</span>
                    )}
                  </>
                )}
                <SourceLabel source={t.source} className="ml-auto @min-[560px]:hidden" />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
