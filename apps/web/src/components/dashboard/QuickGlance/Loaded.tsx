// The loaded view: the metric tiles as tabs, with the chart panel under them.

import { ArrowDown, ArrowUp, Info } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { chipBase, chipTone } from "../../../lib/glance-styles.ts";
import {
  nextTab,
  type QuickGlanceMetric,
  selectedIndex,
  tileChip,
  tileRows,
} from "../../../lib/quick-glance.ts";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { HoverTip, keyboardFocus, NumberText } from "../../report/InfoTip.tsx";
import { SourceLabel } from "../../report/SourceLabel.tsx";
import {
  deltaBase,
  deltaFirstRow,
  labelRowClass,
  selectedLine,
  tileBase,
  tileFirstRow,
  valueBase,
  valueFirstRow,
  valueNarrow,
  vsClass,
} from "./classes.ts";
import { Panel } from "./Panel.tsx";
import type { QuickGlanceChartType, QuickGlanceProps } from "./props.ts";
import { placeholderTile, TileGrid } from "./TileGrid.tsx";

export function Loaded({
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
