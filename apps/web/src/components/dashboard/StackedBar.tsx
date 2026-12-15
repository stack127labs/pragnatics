// Stacked bar: how one whole splits into parts, at one moment (never a sum
// over days). A card with the title and a quiet line on its right ("Bing
// holds on 29 Nov"), one bar 10px tall split into the parts' shares (in
// order, 2px gaps; a part too small to see still gets 2px so it isn't lost),
// then a legend row per part: a colour square, the label with a quiet second
// line or words, the count and (with `shares`) its share. Rows 0 stay: a 0 is
// a real answer. Used by Bing's HTTP responses and Search Console's index
// status checklist.
//
// The bar is a picture of the legend, so screen readers get the legend only
// (a list, each row "2xx: 33,169, 91.4%"). When `onSelect` is passed, rows
// become toggle buttons that highlight `activeIds`, dim the rest, and filter
// optional `children` below. Follows its own width: under 360px of card the
// share column hides and second lines wrap under labels.

import { type ReactNode, useId, useRef } from "react";
import {
  FOCUS_KEPT,
  useDelayedBusy,
  useFocusKept,
  useHeldHeight,
} from "../../hooks/use-delayed-busy.ts";
import { fullNumber } from "../../lib/analytics.ts";
import { type BarPart, shareLabel } from "../../lib/crawl.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { InfoTip } from "../report/InfoTip.tsx";
import { Failed } from "./Failed.tsx";

export type { BarPart } from "../../lib/crawl.ts";

export interface StackedBarProps {
  title: string;
  /** The quiet line on the title's right: "Bing holds on 29 Nov", "12 pages checked". */
  aside?: ReactNode;
  /** The parts, in the order to show. */
  parts: BarPart[];
  /** A share column after the count. Default true. */
  shares?: boolean;
  /** Formats each part's count on the right of its row. Default `fullNumber`. */
  formatCount?: (count: number) => string;
  /** Second lines under the label (true) or quiet words after it on the same line (false, default). */
  subBelow?: boolean;
  /** Each part's `sub` in an ⓘ tooltip after its label instead of visible words (report cards). */
  subTips?: boolean;
  /** Quiet notes under the legend. */
  note?: ReactNode;
  /**
   * Active part IDs when rows filter a view below (e.g. `["4xx", "5xx"]`).
   * `null` or `undefined` means all parts are active.
   */
  activeIds?: readonly string[] | null;
  /** Makes each row and bar segment clickable to filter by its part ID. */
  onSelect?: (id: string) => void;
  /** Optional content rendered under the legend rows inside the card (e.g. a daily chart). */
  children?: ReactNode;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  /** The line instead of the bar (may end with an ⓘ). */
  emptyText?: ReactNode;
  /**
   * An older answer while the new one loads: it stays as it is for a moment
   * (useDelayedBusy), then the placeholder shows, at the card's height.
   */
  busy?: boolean;
  className?: string;
}

export function StackedBar({
  title,
  aside,
  parts,
  shares = true,
  formatCount = fullNumber,
  subBelow = false,
  subTips = false,
  note,
  activeIds,
  onSelect,
  children,
  loading = false,
  error,
  onRetry,
  emptyText = "Nothing to show.",
  busy = false,
  className,
}: StackedBarProps) {
  const titleId = useId();
  const failed = error !== undefined && error !== null && error !== false;
  const total = parts.reduce((n, p) => n + p.count, 0);
  const card = useRef<HTMLDivElement>(null);
  const late = useDelayedBusy(busy) && !loading && !failed;
  const held = useHeldHeight(card, late);
  useFocusKept(card, late);
  const activeSet = activeIds ? new Set(activeIds) : null;
  const interactive = typeof onSelect === "function";

  const body = failed ? (
    <Failed
      what={`the ${title.toLowerCase()}`}
      error={error}
      onRetry={() => onRetry?.()}
      className="py-6"
    />
  ) : loading || late ? (
    <div aria-busy className="flex flex-col gap-3">
      <span role="status" className="sr-only">
        Loading
      </span>
      <Skeleton className="h-2.5 w-full rounded-full" />
      {["a", "b", "c", "d"].map((k) => (
        <Skeleton key={k} className="h-4 w-2/3 rounded-sm" />
      ))}
    </div>
  ) : parts.length === 0 ? (
    <p className="py-6 text-sm text-foreground-lighter">{emptyText}</p>
  ) : (
    <div aria-busy={busy || undefined} className="flex flex-col">
      {/* The picture; the list below says the same in words. */}
      <div aria-hidden className="mb-3 flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full">
        {total > 0 ? (
          parts
            .filter((p) => p.count > 0)
            .map((p) => {
              const dimmed = activeSet !== null && !activeSet.has(p.id);
              const barClass = cn(
                "h-full min-w-0.5 transition-opacity first:rounded-l-full last:rounded-r-full",
                dimmed && "opacity-25",
              );
              const style = { flexGrow: p.count, flexBasis: 0, background: p.color };
              return interactive ? (
                <button
                  key={p.id}
                  type="button"
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => onSelect(p.id)}
                  className={cn(barClass, "cursor-pointer border-0 p-0")}
                  style={style}
                />
              ) : (
                <span key={p.id} className={barClass} style={style} />
              );
            })
        ) : (
          <span className="h-full w-full rounded-full bg-surface-300" />
        )}
      </div>
      <ul aria-label={title} className="flex flex-col">
        {parts.map((p) => {
          const clickable = interactive && p.count > 0;
          const isSelected = activeSet?.has(p.id) ?? false;
          // Report pressed only when clicking this row turns it off (single-row filter).
          const isPressed = isSelected && activeSet?.size === 1;
          const dimmed = activeSet !== null && !isSelected;
          const label = clickable ? (
            // The whole row is the button: its ::after covers the row, under any ⓘ tip.
            <button
              type="button"
              aria-pressed={isPressed}
              onClick={() => onSelect(p.id)}
              className="cursor-pointer text-left after:absolute after:inset-0 after:z-[1] after:rounded-sm focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-brand"
            >
              {p.label}
            </button>
          ) : (
            p.label
          );
          return (
            <li
              key={p.id}
              className={cn(
                "border-t border-border-muted first:border-t-0",
                clickable
                  ? cn(
                      "relative isolate -mx-2 flex items-start gap-2.5 rounded-sm px-2 py-1.5 text-[13px] leading-5 transition-colors",
                      isSelected
                        ? "bg-surface-200"
                        : dimmed
                          ? "opacity-45 hover:bg-surface-200/60 hover:opacity-100"
                          : "hover:bg-surface-200",
                    )
                  : cn(
                      "flex items-start gap-2.5 py-1.5 text-[13px] leading-5",
                      dimmed && "opacity-45",
                    ),
              )}
            >
              <span
                aria-hidden
                className="mt-1.5 size-2.5 shrink-0 rounded-[2px]"
                style={{ background: p.color }}
              />
              <span
                className={cn(
                  "min-w-0 flex-1 text-foreground",
                  subBelow ? "flex flex-col" : "@max-[360px]:flex @max-[360px]:flex-col",
                )}
              >
                <span className={cn(subTips && "inline-flex items-center gap-1.5")}>
                  {label}
                  {subTips && p.sub && (
                    <InfoTip
                      label={`About ${p.label}`}
                      className={clickable ? "relative z-[2]" : undefined}
                    >
                      {p.sub}
                    </InfoTip>
                  )}
                </span>
                {!subTips && p.sub && (
                  <span
                    className={cn(
                      "text-xs text-foreground-lighter",
                      !subBelow && "ml-1.5 @max-[360px]:ml-0",
                    )}
                  >
                    {p.sub}
                  </span>
                )}
              </span>
              <span className="tabular shrink-0 text-right text-foreground">
                <span className="sr-only">: </span>
                {formatCount(p.count)}
              </span>
              {shares && (
                <span className="tabular w-12 shrink-0 text-right text-xs leading-5 text-foreground-lighter @max-[360px]:hidden">
                  {p.share !== null && (
                    <>
                      <span className="sr-only">, </span>
                      {shareLabel(p.share)}
                    </>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {children}
    </div>
  );

  return (
    <Card
      ref={card}
      role="region"
      aria-labelledby={titleId}
      className={cn("@container flex min-w-0 flex-col px-3.5 pb-3 pt-3.5", FOCUS_KEPT, className)}
      style={held}
    >
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <h2 id={titleId} className="text-[15px] font-medium leading-6 text-foreground">
          {title}
        </h2>
        {/* The older answer's words go with its parts, their place kept. */}
        {aside && (
          <span className={cn("tabular text-xs text-foreground-lighter", late && "invisible")}>
            {aside}
          </span>
        )}
      </div>
      {body}
      {note && !failed && !loading && !late && (
        <div className="mt-2 flex flex-col gap-1">{note}</div>
      )}
    </Card>
  );
}
