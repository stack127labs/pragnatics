// A page group's "Share of site" in its Traffic section: the group's
// pageviews as a share of the site's (the same range and filters, without the
// group), the change in points from the period before, and a small line of
// the share over the range. One line of one fixed height in every state, so
// the cards under it never move.

import { ArrowDown, ArrowUp } from "lucide-react";
import { chipBase, chipTone } from "../../components/dashboard/QuickGlance.tsx";
import { Sparkline } from "../../components/dashboard/Sparkline.tsx";
import { useDelayedBusy } from "../../hooks/use-delayed-busy.ts";
import { shareLine } from "../../lib/group-dashboard.ts";
import type { QuickGlanceMetric } from "../../lib/quick-glance.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

const SPARK_W = 112;
const SPARK_H = 32;

export function ShareOfSite({
  metric,
  loading,
  failed,
  onRetry,
  busy,
}: {
  metric: QuickGlanceMetric;
  loading: boolean;
  /** The group's or the site's pageviews didn't load. */
  failed: boolean;
  onRetry: () => void;
  /** An older answer while the new one loads: after a moment, the placeholder (useDelayedBusy). */
  busy: boolean;
}) {
  // One fixed height: the placeholder takes the same place.
  const late = useDelayedBusy(busy) && !failed;
  const placeholder = loading || late;
  const line = shareLine(metric);
  return (
    <Card
      aria-busy={loading || busy || undefined}
      className="flex h-[68px] min-w-0 items-center justify-between gap-4 px-4"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-xs leading-4 text-foreground-light">
          Share of site <span className="text-foreground-lighter">· of the site's pageviews</span>
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <span className="tabular text-[19px] leading-7 tracking-tight text-foreground">
            {placeholder ? (
              <Skeleton className="inline-block h-[0.75em] w-14 align-middle" />
            ) : failed ? (
              "—"
            ) : (
              line.value
            )}
          </span>
          {!placeholder && failed ? (
            <span className="truncate text-xs text-foreground-lighter">
              Couldn't load the pageviews.{" "}
              <button
                type="button"
                onClick={onRetry}
                className="text-foreground-light underline underline-offset-2 hover:text-foreground"
              >
                Retry
              </button>
            </span>
          ) : (
            !placeholder &&
            line.chip && (
              <span className="flex min-w-0 items-center gap-1.5 text-xs">
                <span className={cn(chipBase, chipTone[line.chip.tone])}>
                  {line.chip.arrow === "up" ? (
                    <ArrowUp size={12} aria-label="Up" />
                  ) : line.chip.arrow === "down" ? (
                    <ArrowDown size={12} aria-label="Down" />
                  ) : null}
                  {line.chip.text}
                </span>
                <span className="truncate text-foreground-lighter">vs {line.earlier}</span>
              </span>
            )
          )}
        </span>
      </div>
      <Sparkline
        points={placeholder || failed ? null : line.spark}
        width={SPARK_W}
        height={SPARK_H}
        className="shrink-0 overflow-visible @max-[360px]:hidden"
      />
    </Card>
  );
}
