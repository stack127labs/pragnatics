// Performance filter editor: shared rule builder used both in the main
// "+ Filter" -> Performance pop-up (MetricFilterPopover) and inline inside
// Full list dialogs (MetricFilterPanel).

import { ChevronLeft, Info, Plus, X } from "lucide-react";
import { useId, useMemo, useState } from "react";
import {
  formatMetricFilter,
  MAX_METRIC_FILTERS,
  METRIC_FILTER_OPS,
  type MetricFilter,
  type MetricFilterField,
  type MetricFilterOp,
  type MetricOption,
  metricFiltersEqual,
  OP_SYMBOL,
} from "../../lib/metric-filters.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

interface DraftRule {
  id: number;
  metric: MetricFilterField;
  op: MetricFilterOp;
  /** Raw text in the number input ("" means blank/ignored on Apply). */
  raw: string;
  /** For avgVisitDuration: seconds or minutes. */
  unit: "sec" | "min";
}

function defaultMetric(options: readonly MetricOption[]): MetricFilterField {
  return options.find((o) => !o.disabled)?.metric ?? options[0]?.metric ?? "pageviews";
}

function toDrafts(filters: readonly MetricFilter[], options: readonly MetricOption[]): DraftRule[] {
  if (!filters.length) {
    return [{ id: 1, metric: defaultMetric(options), op: "gte", raw: "", unit: "sec" }];
  }
  return filters.map((f, i) => {
    const useMin = f.metric === "avgVisitDuration" && f.value >= 60 && f.value % 60 === 0;
    return {
      id: i + 1,
      metric: f.metric,
      op: f.op,
      raw: String(useMin ? f.value / 60 : f.value),
      unit: useMin ? "min" : "sec",
    };
  });
}

function parseDrafts(
  drafts: readonly DraftRule[],
  options: readonly MetricOption[],
): { filters: MetricFilter[]; error: string | null } {
  const byMetric = new Map(options.map((o) => [o.metric, o]));
  const filters: MetricFilter[] = [];
  const seen = new Set<string>();
  for (const d of drafts) {
    const trimmed = d.raw.trim();
    if (!trimmed) continue;
    const opt = byMetric.get(d.metric);
    if (opt?.disabled)
      return { filters: [], error: opt.reason ?? `${opt.label} isn't available here.` };
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0) return { filters: [], error: "Enter a number of 0 or more." };
    if (d.metric === "bounceRate" && n > 100)
      return { filters: [], error: "Bounce rate must be between 0 and 100%." };
    if (
      (d.metric === "pageviews" || d.metric === "visitors" || d.metric === "visits") &&
      !Number.isInteger(n)
    )
      return { filters: [], error: "Enter a whole number." };
    if (d.metric === "avgVisitDuration" && d.unit === "sec" && !Number.isInteger(n))
      return { filters: [], error: "Enter whole seconds, or switch to min." };
    const value =
      d.metric === "avgVisitDuration" && d.unit === "min"
        ? Math.round(n * 60)
        : d.metric === "bounceRate"
          ? Math.round(n * 10) / 10
          : n;
    const parsed: MetricFilter = { metric: d.metric, op: d.op, value };
    const key = formatMetricFilter(parsed);
    if (!seen.has(key)) {
      seen.add(key);
      filters.push(parsed);
    }
  }
  return { filters, error: null };
}

const SELECT_CLASS =
  "h-8 rounded-md border border-control bg-field px-2 text-[13px] text-foreground focus:border-control-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand";

function RuleRows({
  drafts,
  options,
  onChange,
  onAdd,
  onSubmit,
  sheet,
}: {
  drafts: DraftRule[];
  options: readonly MetricOption[];
  onChange: (next: DraftRule[]) => void;
  onAdd: () => void;
  onSubmit: () => void;
  sheet?: boolean;
}) {
  const baseId = useId();
  const update = (id: number, patch: Partial<DraftRule>) =>
    onChange(drafts.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const remove = (id: number) => {
    const rest = drafts.filter((r) => r.id !== id);
    onChange(
      rest.length
        ? rest
        : [
            {
              id: (drafts.at(-1)?.id ?? 0) + 1,
              metric: defaultMetric(options),
              op: "gte",
              raw: "",
              unit: "sec",
            },
          ],
    );
  };

  return (
    <div className={cn("flex flex-col", sheet ? "gap-3" : "gap-2")}>
      {drafts.map((rule, index) => {
        const isBounce = rule.metric === "bounceRate";
        const isDuration = rule.metric === "avgVisitDuration";
        const metricSelect = (
          <>
            <label htmlFor={`${baseId}-m-${rule.id}`} className="sr-only">
              Metric
            </label>
            <select
              id={`${baseId}-m-${rule.id}`}
              value={rule.metric}
              onChange={(e) =>
                update(rule.id, { metric: e.target.value as MetricFilterField, unit: "sec" })
              }
              className={cn(SELECT_CLASS, "min-w-0 flex-1", sheet && "h-10 text-base")}
            >
              {options.map((o) => (
                <option key={o.metric} value={o.metric} disabled={o.disabled}>
                  {o.label}
                </option>
              ))}
            </select>
          </>
        );
        const opSelect = (
          <>
            <label htmlFor={`${baseId}-o-${rule.id}`} className="sr-only">
              Comparison
            </label>
            <select
              id={`${baseId}-o-${rule.id}`}
              value={rule.op}
              onChange={(e) => update(rule.id, { op: e.target.value as MetricFilterOp })}
              className={cn(
                SELECT_CLASS,
                "shrink-0 px-1 text-center",
                sheet ? "h-10 w-[56px] text-base" : "w-[50px]",
              )}
            >
              {METRIC_FILTER_OPS.map((op) => (
                <option key={op} value={op}>
                  {OP_SYMBOL[op]}
                </option>
              ))}
            </select>
          </>
        );
        const valueInput = (
          <>
            <label htmlFor={`${baseId}-v-${rule.id}`} className="sr-only">
              Value
            </label>
            <div
              className={cn(
                "relative",
                sheet ? "min-w-0 flex-1" : isDuration ? "w-[74px] shrink-0" : "w-[88px] shrink-0",
              )}
            >
              <input
                id={`${baseId}-v-${rule.id}`}
                data-field={index === 0 ? "" : undefined}
                type="number"
                inputMode="decimal"
                min={0}
                max={isBounce ? 100 : undefined}
                step={isBounce || (isDuration && rule.unit === "min") ? "any" : "1"}
                placeholder="0"
                value={rule.raw}
                onChange={(e) => update(rule.id, { raw: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onSubmit();
                  }
                }}
                className={cn(
                  "tabular h-8 w-full rounded-md border border-control bg-field px-2 text-[13px] text-foreground placeholder:text-foreground-muted focus:border-control-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand",
                  isBounce && "pr-6",
                  sheet && "h-10 text-base",
                )}
              />
              {isBounce && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-xs text-foreground-lighter"
                >
                  %
                </span>
              )}
            </div>
          </>
        );
        const unitSelect = isDuration && (
          <>
            <label htmlFor={`${baseId}-u-${rule.id}`} className="sr-only">
              Time unit
            </label>
            <select
              id={`${baseId}-u-${rule.id}`}
              value={rule.unit}
              onChange={(e) => update(rule.id, { unit: e.target.value as "sec" | "min" })}
              className={cn(
                SELECT_CLASS,
                "shrink-0 px-1",
                sheet ? "h-10 w-[68px] text-base" : "w-[56px]",
              )}
            >
              <option value="sec">sec</option>
              <option value="min">min</option>
            </select>
          </>
        );
        const removeButton = (
          <button
            type="button"
            onClick={() => remove(rule.id)}
            aria-label="Remove rule"
            className={cn(
              "flex shrink-0 items-center justify-center rounded text-foreground-lighter transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand",
              sheet ? "size-9" : "size-7",
            )}
          >
            <X aria-hidden className={sheet ? "size-4" : "size-3.5"} />
          </button>
        );
        if (sheet)
          return (
            <div key={rule.id} className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                {metricSelect}
                {removeButton}
              </div>
              <div className="flex items-center gap-1.5">
                {opSelect}
                {valueInput}
                {unitSelect}
              </div>
            </div>
          );
        return (
          <div key={rule.id} className="flex items-center gap-1.5">
            {metricSelect}
            {opSelect}
            {valueInput}
            {unitSelect}
            {removeButton}
          </div>
        );
      })}
      {drafts.length < MAX_METRIC_FILTERS && (
        <div>
          <button
            type="button"
            onClick={onAdd}
            className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
          >
            <Plus aria-hidden className="size-3.5" />
            Add rule
          </button>
        </div>
      )}
    </div>
  );
}

export interface MetricFilterPopoverProps {
  filters: readonly MetricFilter[];
  options: readonly MetricOption[];
  onApply: (next: MetricFilter[]) => void;
  onCancel: () => void;
  sheet?: boolean;
  onBack?: () => void;
}

/** Pop-up for "+ Filter" -> Performance (matches ValuePicker's frame and phone sheet). */
export function MetricFilterPopover({
  filters,
  options,
  onApply,
  onCancel,
  sheet = false,
  onBack,
}: MetricFilterPopoverProps) {
  const titleId = useId();
  const [drafts, setDrafts] = useState<DraftRule[]>(() => toDrafts(filters, options));
  const { filters: parsed, error } = useMemo(() => parseDrafts(drafts, options), [drafts, options]);
  const changed = !error && !metricFiltersEqual(filters, parsed);
  const hasAny = drafts.some((d) => d.raw.trim() !== "");
  const disabledNotes = useMemo(() => options.filter((o) => o.disabled && o.reason), [options]);

  const addRule = () => {
    const used = new Set(drafts.map((d) => d.metric));
    const nextMetric =
      options.find((o) => !o.disabled && !used.has(o.metric))?.metric ?? defaultMetric(options);
    const nextId = (drafts.at(-1)?.id ?? 0) + 1;
    setDrafts([...drafts, { id: nextId, metric: nextMetric, op: "gte", raw: "", unit: "sec" }]);
  };

  const clear = () => {
    setDrafts([{ id: 1, metric: defaultMetric(options), op: "gte", raw: "", unit: "sec" }]);
  };

  const submit = () => {
    if (changed) onApply(parsed);
  };

  return (
    <div className={cn("flex min-h-0 flex-col", sheet ? "flex-1" : "w-[420px] max-w-full")}>
      {sheet ? (
        <div className="flex items-center gap-1 px-4 pb-2 pt-3.5">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to the filter groups"
            className="-ml-2 grid size-8 place-items-center rounded-md text-foreground-light hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
          >
            <ChevronLeft aria-hidden className="size-5" />
          </button>
          <h2 id={titleId} className="flex-1 text-base font-medium text-foreground">
            Filter by Performance
          </h2>
        </div>
      ) : (
        <div className="flex items-center gap-2 pb-1 pl-3.5 pr-3 pt-3">
          <h2 id={titleId} className="flex-1 text-[15px] font-medium text-foreground">
            Filter by Performance
          </h2>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Close"
            className="grid size-7 place-items-center rounded-md text-foreground-lighter hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
          >
            <X aria-hidden className="size-4" />
          </button>
        </div>
      )}

      <p className={cn("m-0 pb-3 text-xs text-foreground-lighter", sheet ? "px-4" : "px-3.5")}>
        Match pages whose numbers in this range meet all rules below.
      </p>

      <div
        className={cn(
          "min-h-0 overflow-y-auto border-t py-3 [scrollbar-width:thin]",
          sheet ? "flex-1 px-4" : "max-h-[300px] px-3.5",
        )}
      >
        <RuleRows
          drafts={drafts}
          options={options}
          onChange={setDrafts}
          onAdd={addRule}
          onSubmit={submit}
          sheet={sheet}
        />
        {error && (
          <p role="alert" className="mt-2 text-xs text-destructive-600">
            {error}
          </p>
        )}
        {disabledNotes.length > 0 && (
          <div className="mt-3 flex items-start gap-1.5 border-t pt-2.5 text-[11px] leading-[1.4] text-foreground-lighter">
            <Info aria-hidden className="mt-px size-3 shrink-0" />
            <span>{disabledNotes.map((o) => `${o.label}: ${o.reason}`).join(" ")}</span>
          </div>
        )}
      </div>

      <div
        className={cn("flex items-center gap-2 border-t", sheet ? "px-4 pb-5 pt-3" : "px-3 py-2.5")}
      >
        <span className="tabular flex-1 text-xs text-foreground-light">
          {parsed.length} {parsed.length === 1 ? "rule" : "rules"}
          {(hasAny || filters.length > 0) && (
            <>
              {" · "}
              <button
                type="button"
                onClick={clear}
                className="rounded-sm text-xs text-foreground-light underline decoration-foreground-muted underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
              >
                Clear
              </button>
            </>
          )}
        </span>
        {!sheet && (
          <Button variant="default" size="tiny" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button
          variant="primary"
          size={sheet ? "small" : "tiny"}
          disabled={!changed}
          focusableWhenDisabled
          title={error ?? (changed ? undefined : "Nothing changed yet")}
          onClick={submit}
        >
          Apply
        </Button>
      </div>
    </div>
  );
}

export interface MetricFilterPanelProps {
  filters: readonly MetricFilter[];
  options: readonly MetricOption[];
  onApply: (next: MetricFilter[]) => void;
  onCancel: () => void;
  phone?: boolean;
}

/** Inline metric-filter builder inside FullList dialogs. */
export function MetricFilterPanel({
  filters,
  options,
  onApply,
  onCancel,
  phone = false,
}: MetricFilterPanelProps) {
  const [drafts, setDrafts] = useState<DraftRule[]>(() => toDrafts(filters, options));
  const { filters: parsed, error } = useMemo(() => parseDrafts(drafts, options), [drafts, options]);
  const changed = !error && !metricFiltersEqual(filters, parsed);
  const disabledNotes = useMemo(() => options.filter((o) => o.disabled && o.reason), [options]);

  const addRule = () => {
    const used = new Set(drafts.map((d) => d.metric));
    const nextMetric =
      options.find((o) => !o.disabled && !used.has(o.metric))?.metric ?? defaultMetric(options);
    const nextId = (drafts.at(-1)?.id ?? 0) + 1;
    setDrafts([...drafts, { id: nextId, metric: nextMetric, op: "gte", raw: "", unit: "sec" }]);
  };

  const clear = () => {
    setDrafts([{ id: 1, metric: defaultMetric(options), op: "gte", raw: "", unit: "sec" }]);
  };

  const submit = () => {
    if (changed) onApply(parsed);
  };

  return (
    <div className={cn("shrink-0 border-b bg-surface-100/70 py-2.5", phone ? "px-3" : "px-4")}>
      <RuleRows
        drafts={drafts}
        options={options}
        onChange={setDrafts}
        onAdd={addRule}
        onSubmit={submit}
        sheet={phone}
      />
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive-600">
          {error}
        </p>
      )}
      {disabledNotes.length > 0 && (
        <p className="mt-2 flex items-start gap-1.5 text-[11px] leading-[1.4] text-foreground-lighter">
          <Info aria-hidden className="mt-px size-3 shrink-0" />
          <span>{disabledNotes.map((o) => `${o.label}: ${o.reason}`).join(" ")}</span>
        </p>
      )}
      <div className="mt-2.5 flex items-center gap-2">
        <span className="tabular flex-1 text-xs text-foreground-light">
          {parsed.length} {parsed.length === 1 ? "rule" : "rules"}
          {(drafts.some((d) => d.raw.trim() !== "") || filters.length > 0) && (
            <>
              {" · "}
              <button
                type="button"
                onClick={clear}
                className="rounded-sm text-xs text-foreground-light underline decoration-foreground-muted underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
              >
                Clear
              </button>
            </>
          )}
        </span>
        <Button variant="default" size="tiny" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="tiny"
          disabled={!changed}
          focusableWhenDisabled
          title={error ?? (changed ? undefined : "Nothing changed yet")}
          onClick={submit}
        >
          Apply
        </Button>
      </div>
    </div>
  );
}
