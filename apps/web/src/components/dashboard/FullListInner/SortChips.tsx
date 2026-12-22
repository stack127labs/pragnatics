// The phone's sort chips, and the sort arrow the table's headers also show.

import { ArrowDown, ArrowUp } from "lucide-react";
import { type FullListColumn, type FullListSort, nextSort } from "../../../lib/full-list.ts";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";

export function SortChips({
  columns,
  sort,
  onSortChange,
}: {
  columns: FullListColumn[];
  sort: FullListSort;
  onSortChange: (sort: FullListSort) => void;
}) {
  return (
    <ul aria-label="Sort by" className="-mx-3 flex gap-1.5 overflow-x-auto px-3">
      {columns.map((c) => {
        const on = sort.by === c.id;
        const label = c.shortLabel ?? c.label;
        return (
          <li key={c.id} className="shrink-0">
            <button
              type="button"
              aria-pressed={on}
              aria-label={
                on
                  ? `Sorted by ${c.label}, ${sort.dir === "desc" ? "biggest" : "smallest"} first. Flip`
                  : `Sort by ${c.label}`
              }
              onClick={() => onSortChange(nextSort(sort, c.id))}
              className={cn(
                "flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
                on
                  ? "border-strong bg-surface-300 text-foreground"
                  : "bg-surface-100 text-foreground-light",
              )}
            >
              {on ? `Sort: ${label}` : label}
              {on && <SortArrow dir={sort.dir} />}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export const SortArrow = ({ dir }: { dir: FullListSort["dir"] }) =>
  dir === "desc" ? (
    <ArrowDown aria-hidden className="size-3 shrink-0" />
  ) : (
    <ArrowUp aria-hidden className="size-3 shrink-0" />
  );
