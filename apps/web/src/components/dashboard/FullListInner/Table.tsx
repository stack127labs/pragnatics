// The table: its column widths, the sortable header cells, the rows, the loading placeholder rows and the load-more states.

import { Loader2 } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  autoLoadMore,
  type FullListColumn,
  type FullListSort,
  NAME_SORT,
  nextSort,
} from "../../../lib/full-list.ts";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "../Failed.tsx";
import type { FullListRow } from "./props.ts";
import { prepare, Row } from "./Row.tsx";
import { SortArrow } from "./SortChips.tsx";

/** Column widths: the name takes the rest; the main column has room for the share. */
const gridOf = (columns: FullListColumn[], main: FullListColumn | undefined) =>
  ["minmax(0,1fr)", ...columns.map((c) => (c === main ? "132px" : "104px"))].join(" ");

export function Table({
  id,
  phone,
  label,
  heading,
  columns,
  main,
  rows,
  sort,
  onSortChange,
  total,
  mainTotal,
  hasMore,
  loadingMore,
  onLoadMore,
  moreError,
  onRetryMore,
  what,
  loading,
  query,
  emptyText,
}: {
  id: string;
  phone: boolean;
  label: string;
  heading: string;
  columns: FullListColumn[];
  main: FullListColumn | undefined;
  rows: FullListRow[];
  sort: FullListSort;
  onSortChange: (sort: FullListSort) => void;
  total?: number | null;
  mainTotal?: number | null;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore?: () => void;
  moreError?: unknown;
  onRetryMore?: () => void;
  what: string;
  loading: boolean;
  query: string;
  emptyText: string;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const items = useMemo(
    () => prepare(rows, main, mainTotal, hasMore),
    [rows, main, mainTotal, hasMore],
  );
  const [active, setActive] = useState(0);
  const others = columns.filter((c) => c !== main);
  const template = gridOf(columns, main);

  const moreFailed = moreError !== undefined && moreError !== null && moreError !== false;
  const auto = autoLoadMore({ hasMore, loadingMore, loading, moreFailed });

  // Near the bottom, ask for more. A new observer after each page, so a short
  // page that leaves the sentinel in view asks again. Not after a failed page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rows.length re-arms it after each page.
  useEffect(() => {
    const root = scrollRef.current;
    const target = sentinelRef.current;
    if (!root || !target || !auto || !onLoadMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadMore();
      },
      { root, rootMargin: "0px 0px 240px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [auto, onLoadMore, rows.length]);

  // A new sort or search starts at the top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are the triggers.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    setActive(0);
  }, [sort.by, sort.dir, query]);

  const focusRow = (i: number) => {
    const all = scrollRef.current?.querySelectorAll<HTMLElement>("[data-row]");
    if (!all?.length) return;
    const n = Math.max(0, Math.min(all.length - 1, i));
    setActive(n);
    all[n]?.focus();
  };
  const at = Math.min(active, Math.max(0, items.length - 1));

  const onRowKey = (e: KeyboardEvent<HTMLElement>, i: number) => {
    const moves: Record<string, number> = {
      ArrowDown: i + 1,
      ArrowUp: i - 1,
      Home: 0,
      End: items.length - 1,
    };
    if (e.key in moves) {
      e.preventDefault();
      focusRow(moves[e.key] ?? 0);
    } else if (e.key === "Enter") {
      // On the link itself the browser opens it; don't open it twice.
      if (e.target instanceof Element && e.target.closest("a")) return;
      const click = items[i]?.row.onClick;
      if (click) {
        e.preventDefault();
        click();
        return;
      }
      const link = e.currentTarget.querySelector<HTMLAnchorElement>("a");
      if (link) {
        e.preventDefault();
        link.click();
      }
    }
  };

  const rowcount = typeof total === "number" && Number.isFinite(total) ? total + 1 : undefined;

  return (
    <div
      ref={scrollRef}
      id={id}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-2"
    >
      {loading && (
        <p role="status" className="sr-only">
          Loading the list
        </p>
      )}
      {/* A real table, laid out as a grid so each row can carry its bar. */}
      <table
        aria-label={`${label}: ${heading}`}
        aria-rowcount={phone ? undefined : rowcount}
        aria-busy={loading || loadingMore || undefined}
        className="block w-full"
      >
        {!phone && (
          <thead className="sticky top-0 z-10 block bg-overlay">
            <tr
              className="grid h-8 items-center gap-2.5 border-b px-2 text-[11px] font-medium uppercase leading-4 tracking-[0.04em] text-foreground-lighter"
              style={{ gridTemplateColumns: template }}
            >
              <HeaderCell id={NAME_SORT} label={heading} sort={sort} onSortChange={onSortChange} />
              {columns.map((c) => (
                <HeaderCell
                  key={c.id}
                  id={c.id}
                  label={c.label}
                  numeric
                  sort={sort}
                  onSortChange={onSortChange}
                />
              ))}
            </tr>
          </thead>
        )}
        <tbody className="flex flex-col gap-[3px] pt-1.5">
          {loading ? (
            <Placeholder phone={phone} template={template} count={columns.length} />
          ) : items.length === 0 ? (
            <tr className="block">
              <td className="block px-2 py-8 text-sm text-foreground-lighter">{emptyText}</td>
            </tr>
          ) : (
            items.map((item, i) => (
              <Row
                key={item.key}
                item={item}
                index={i}
                phone={phone}
                template={template}
                columns={columns}
                others={others}
                main={main}
                tabIndex={i === at ? 0 : -1}
                onFocus={() => setActive(i)}
                onKeyDown={(e) => onRowKey(e, i)}
              />
            ))
          )}
          {loadingMore && (
            <tr className="block">
              <td className="flex h-[30px] items-center gap-2 px-2 text-xs text-foreground-lighter">
                <Loader2 aria-hidden className="size-3.5 animate-spin" />
                <span role="status">Loading more…</span>
              </td>
            </tr>
          )}
          {moreFailed && !loadingMore && !loading && (
            <tr className="block">
              <td className="block border-t px-2 pt-3 pb-2">
                <Failed what={`more ${what}`} error={moreError} onRetry={() => onRetryMore?.()} />
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div ref={sentinelRef} aria-hidden className="h-px" />
    </div>
  );
}

function HeaderCell({
  id,
  label,
  numeric = false,
  sort,
  onSortChange,
}: {
  id: string;
  label: string;
  numeric?: boolean;
  sort: FullListSort;
  onSortChange: (sort: FullListSort) => void;
}) {
  const on = sort.by === id;
  return (
    <th
      scope="col"
      aria-sort={on ? (sort.dir === "desc" ? "descending" : "ascending") : undefined}
      className={cn("flex min-w-0 font-medium", numeric ? "justify-end" : "justify-start")}
    >
      <button
        type="button"
        onClick={() => onSortChange(nextSort(sort, id))}
        className={cn(
          "flex min-w-0 items-center gap-1 rounded-sm uppercase tracking-[0.04em] transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
          on && "text-foreground",
        )}
      >
        <span className="truncate">{label}</span>
        {on && <SortArrow dir={sort.dir} />}
      </button>
    </th>
  );
}

const WIDTHS = [62, 48, 70, 40, 55, 34, 46, 58, 38, 50, 44, 66];

function Placeholder({
  phone,
  template,
  count,
}: {
  phone: boolean;
  template: string;
  count: number;
}) {
  return WIDTHS.map((w, i) => (
    <tr
      // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholder rows.
      key={i}
      aria-hidden
      className={cn("grid items-center gap-2.5 px-2", phone ? "h-[44px]" : "h-[30px]")}
      style={{ gridTemplateColumns: phone ? "minmax(0,1fr) auto" : template }}
    >
      <td>
        <Skeleton className="h-3.5 rounded-sm" style={{ width: `${w}%` }} />
      </td>
      {Array.from({ length: phone ? 1 : count }, (_, j) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed placeholder cells.
        <td key={j} className="flex justify-end">
          <Skeleton className="h-3.5 w-10 rounded-sm" />
        </td>
      ))}
    </tr>
  ));
}
