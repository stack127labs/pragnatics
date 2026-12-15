// Table card: a small table in a card, for rows that are read one by one
// rather than ranked (sitemaps: status, URLs, when the engine last read
// them). The title on the left and a quiet line on its right ("Bing · 15
// sitemaps · 9,519 URLs"); the header row in Top list's small uppercase;
// rows 32px tall with a thin line between them. The name column takes the
// room left and is cut short with "…" (the whole name in its title); the
// other columns are right-aligned numbers or short words, each as wide as
// its widest text (or a fixed width), and can hide on a narrow card.
//
// A row can be marked `index` (a quiet "index" after the name) and `gone`
// (greyed: no longer listed; the page puts these at the end). A cell can be
// quiet (a dash, "not at Google") or toned (brand teal up, red down).
//
// A row with `onClick` is one button (the whole row, as in Top list): the
// ad revenue page opens that page's own numbers with it.
//
// With `limit`, only the first rows show, with "Show all N" under them
// (and "Show fewer" back): the whole list is small enough to be loaded.
// Follows its own width (container queries): `narrow` columns hide under
// 560px of card, `small` ones under 380px. Notes go under the rows, quiet;
// a `titleTip` (an ⓘ) sits right after the title.
//
// Sorting (the page asks the server): a column marked `sortable` (and the
// name with `nameSortable`) has a heading button; again flips it. The arrow's
// place is kept on every sortable heading, so no heading moves when the sort
// changes. A column with a `width` keeps it whatever its rows (its heading
// wraps to two lines at most), so headings don't move with the rows either.
// `tools` sit right after the title (a Columns menu), where nothing moves
// them. With `scroll` the name keeps 10rem and a wide table scrolls inside
// the card instead.

import { ArrowDown, ArrowUp } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";
import {
  FOCUS_KEPT,
  useDelayedBusy,
  useFocusKept,
  useHeldHeight,
} from "../../hooks/use-delayed-busy.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "./Failed.tsx";

/** One cell: its text, a quieter look, a tone, the full text for its title. */
export interface TableCell {
  text: string;
  /** Muted: a dash, "not at Google", a 0 that is fine. */
  quiet?: boolean;
  /** Brand teal (up) or red (down). */
  tone?: "up" | "down";
  title?: string;
}

export interface TableRow {
  id: string;
  name: string;
  /** A quiet "index" after the name. */
  index?: boolean;
  /** No longer listed: the whole row greyed (screen readers hear "no longer listed"). */
  gone?: boolean;
  /** Greyed with no meaning of its own: a summary row ("8 pages Google has never crawled"). */
  muted?: boolean;
  /** Cells by column id. A missing cell is "—". */
  cells: Record<string, TableCell>;
  /** Makes the whole row a button (its name is the button). */
  onClick?: () => void;
  /** The button's name for screen readers: "Open /blog". Default: the name. */
  actionLabel?: string;
}

export interface TableColumn {
  id: string;
  /** The heading: "URLs", "Last read". */
  label: string;
  /** For screen readers when the heading is short. Default: `label`. */
  spokenLabel?: string;
  /** Hidden on a narrow card: `narrow` under 560px of card, `small` under 380px. */
  hide?: "narrow" | "small";
  /** Left-aligned (words) instead of right (numbers, dates). */
  align?: "left" | "right";
  /** The heading's title: the whole name and what it means. */
  title?: string;
  /** A fixed width in px (the heading wraps to two lines at most). */
  width?: number;
  /** Its heading sorts by it (by the column's id). */
  sortable?: boolean;
  /**
   * The heading's words come from the answer ("Since 23 Nov"): hidden (their
   * place kept) while the placeholder shows, as the older answer's.
   */
  fromAnswer?: boolean;
}

/** The order of the rows: a column's id (or `NAME_SORT`) and the direction. */
export interface TableSort {
  by: string;
  dir: "asc" | "desc";
}

/** The name column's id in a sort. */
export const TABLE_NAME_SORT = "name";

/** A heading click: again flips it; another starts high to low (the name A to Z). */
export function nextTableSort(current: TableSort, by: string): TableSort {
  if (current.by === by) return { by, dir: current.dir === "desc" ? "asc" : "desc" };
  return { by, dir: by === TABLE_NAME_SORT ? "asc" : "desc" };
}

export interface TableCardProps {
  title: string;
  /**
   * The quiet line on the title's right: "Bing · 15 sitemaps · 9,519 URLs".
   * The older answer's words here hide (their place kept) while the
   * placeholder shows. A function draws it itself, told when: for controls
   * that must stay (a pager's buttons) beside words that go.
   */
  aside?: ReactNode | ((late: boolean) => ReactNode);
  /** A small ⓘ right after the title (InfoTip): the card's caveats. Hidden (its place kept) while reloading. */
  titleTip?: ReactNode;
  /** Controls right after the title (a Columns menu). */
  tools?: ReactNode;
  /** The rows' order, shown on the headings; with `onSortChange` the sortable headings are buttons. */
  sort?: TableSort;
  onSortChange?: (sort: TableSort) => void;
  /** The name's heading sorts by the name (`TABLE_NAME_SORT`). */
  nameSortable?: boolean;
  /** The name keeps 10rem and a wide table scrolls inside the card. */
  scroll?: boolean;
  /** The name column's heading. Default "Name". */
  nameLabel?: string;
  columns: TableColumn[];
  rows: TableRow[];
  /** Rows shown before "Show all N". Default: all. */
  limit?: number;
  /** Quiet notes under the rows (Note, quiet look). */
  note?: ReactNode;
  loading?: boolean;
  /** How many placeholder rows. Default 5. */
  loadingCount?: number;
  error?: unknown;
  onRetry?: () => void;
  /** The line when there are no rows. */
  emptyText?: string;
  /**
   * An older answer while the new one loads: it stays as it is for a moment
   * (useDelayedBusy), then the placeholder shows (as many rows as shown), at
   * the card's height.
   */
  busy?: boolean;
  className?: string;
}

const HIDE = { narrow: "@max-[560px]:hidden", small: "@max-[380px]:hidden" } as const;

const cellClass = (c: TableColumn) =>
  cn(
    "whitespace-nowrap px-2 first:pl-2",
    c.align === "left" ? "text-left" : "text-right",
    c.hide && HIDE[c.hide],
  );

/** A fixed width, padding included. */
const widthStyle = (c: TableColumn) =>
  c.width ? { width: c.width, minWidth: c.width, maxWidth: c.width } : undefined;

/** The arrow's place, kept on every sortable heading (invisible when it isn't the sort). */
function SortArrow({ on, dir }: { on: boolean; dir: TableSort["dir"] }) {
  const Icon = dir === "asc" ? ArrowUp : ArrowDown;
  return <Icon aria-hidden className={cn("size-3 shrink-0", !on && "invisible")} />;
}

/** A heading's text, or its sort button. */
function Heading({
  id,
  label,
  spokenLabel,
  title,
  right,
  wrap,
  sort,
  onSortChange,
}: {
  id: string;
  label: string;
  spokenLabel?: string;
  title?: string;
  right: boolean;
  wrap: boolean;
  sort?: TableSort;
  onSortChange?: (sort: TableSort) => void;
}) {
  const text = spokenLabel ? (
    <>
      <span aria-hidden>{label}</span>
      <span className="sr-only">{spokenLabel}</span>
    </>
  ) : (
    label
  );
  if (!onSortChange || !sort) return title ? <span title={title}>{text}</span> : text;
  const on = sort.by === id;
  return (
    <button
      type="button"
      title={title}
      onClick={() => onSortChange(nextTableSort(sort, id))}
      className={cn(
        "inline-flex max-w-full items-end gap-0.5 rounded-sm uppercase tracking-[0.04em] transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand",
        right ? "flex-row-reverse text-right" : "text-left",
        on && "text-foreground",
      )}
    >
      <span className={cn("min-w-0", wrap ? "line-clamp-2 whitespace-normal" : "truncate")}>
        {text}
      </span>
      <span className="flex h-4 items-center">
        <SortArrow on={on} dir={sort.dir} />
      </span>
    </button>
  );
}

const headClass =
  "h-7 pb-1 align-bottom text-[11px] font-medium uppercase leading-4 tracking-[0.04em] text-foreground-lighter";

function CellText({ cell, gone }: { cell: TableCell | undefined; gone?: boolean }) {
  if (!cell)
    return (
      <>
        <span aria-hidden className="text-foreground-muted">
          —
        </span>
        <span className="sr-only">none</span>
      </>
    );
  return (
    <span
      title={cell.title}
      className={cn(
        "tabular",
        gone || cell.quiet
          ? "text-foreground-lighter"
          : cell.tone === "up"
            ? "text-brand-600"
            : cell.tone === "down"
              ? "text-destructive"
              : "text-foreground",
      )}
    >
      {cell.text === "—" ? (
        <>
          <span aria-hidden>—</span>
          <span className="sr-only">none</span>
        </>
      ) : (
        cell.text
      )}
    </span>
  );
}

export function TableCard({
  title,
  aside,
  titleTip,
  tools,
  sort,
  onSortChange,
  nameSortable = false,
  scroll = false,
  nameLabel = "Name",
  columns,
  rows,
  limit,
  note,
  loading = false,
  loadingCount = 5,
  error,
  onRetry,
  emptyText = "Nothing to show.",
  busy = false,
  className,
}: TableCardProps) {
  const titleId = useId();
  const [all, setAll] = useState(false);
  const failed = error !== undefined && error !== null && error !== false;
  const cut = limit !== undefined && rows.length > limit && !all;
  const shown = cut ? rows.slice(0, limit) : rows;
  const card = useRef<HTMLDivElement>(null);
  const late = useDelayedBusy(busy) && !loading && !failed;
  const held = useHeldHeight(card, late);
  const placeholders = late ? shown.length || 1 : loadingCount;
  const placeholder = loading || late;
  useFocusKept(card, late);
  const ariaSort = (id: string) =>
    sort && onSortChange && sort.by === id
      ? sort.dir === "asc"
        ? ("ascending" as const)
        : ("descending" as const)
      : undefined;

  const head = (
    <thead>
      <tr>
        <th
          scope="col"
          aria-sort={ariaSort(TABLE_NAME_SORT)}
          className={cn(headClass, "w-full px-2 text-left", scroll && "min-w-40")}
        >
          <Heading
            id={TABLE_NAME_SORT}
            label={nameLabel}
            right={false}
            wrap={false}
            sort={sort}
            onSortChange={nameSortable ? onSortChange : undefined}
          />
        </th>
        {columns.map((c) => (
          <th
            key={c.id}
            scope="col"
            aria-sort={c.sortable ? ariaSort(c.id) : undefined}
            style={widthStyle(c)}
            className={cn(
              headClass,
              cellClass(c),
              c.width && "whitespace-normal",
              c.fromAnswer && late && "invisible",
            )}
          >
            <Heading
              id={c.id}
              label={c.label}
              spokenLabel={c.spokenLabel}
              title={c.title}
              right={c.align !== "left"}
              wrap={!!c.width}
              sort={sort}
              onSortChange={c.sortable ? onSortChange : undefined}
            />
          </th>
        ))}
      </tr>
    </thead>
  );

  const body = failed ? (
    <Failed
      what={`the ${title.toLowerCase()}`}
      error={error}
      onRetry={() => onRetry?.()}
      className="px-2 py-6"
    />
  ) : !placeholder && rows.length === 0 ? (
    <p className="px-2 py-6 text-sm text-foreground-lighter">{emptyText}</p>
  ) : (
    // One tree for the placeholder and the rows: the headings (sort buttons)
    // stay the same elements, so a focused one keeps its focus.
    <div aria-busy={placeholder || busy || undefined} className="flex flex-col">
      <table
        aria-labelledby={titleId}
        className={cn("w-full border-collapse text-[13px]", !placeholder && "leading-5")}
      >
        {head}
        <tbody>
          {placeholder
            ? Array.from({ length: placeholders }, (_, i) => `placeholder-${i}`).map((key, i) => (
                <tr key={key} className="h-8 border-t border-border-muted">
                  <td className="px-2">
                    <Skeleton
                      className="h-3.5 rounded-sm"
                      style={{ width: `${40 + ((i * 17) % 40)}%` }}
                    />
                  </td>
                  {columns.map((c) => (
                    <td key={c.id} style={widthStyle(c)} className={cellClass(c)}>
                      <Skeleton className="ml-auto h-3 w-10 rounded-sm" />
                    </td>
                  ))}
                </tr>
              ))
            : shown.map((r) => (
                <tr
                  key={r.id}
                  className={cn(
                    "h-8 border-t border-border-muted",
                    // The button's ::after covers the whole row.
                    r.onClick &&
                      "relative transition-colors hover:bg-surface-200 has-[button:focus-visible]:bg-surface-200",
                  )}
                >
                  <th
                    scope="row"
                    className={cn(
                      "max-w-0 px-2 text-left font-normal",
                      r.gone || r.muted ? "text-foreground-lighter" : "text-foreground",
                    )}
                  >
                    <span className="flex min-w-0 items-baseline gap-1.5">
                      {r.onClick ? (
                        <button
                          type="button"
                          onClick={r.onClick}
                          aria-label={r.actionLabel}
                          title={r.name}
                          className="min-w-0 truncate text-left outline-none after:absolute after:inset-0 after:content-[''] focus-visible:underline"
                        >
                          <bdi>{r.name}</bdi>
                        </button>
                      ) : (
                        <span className="truncate" title={r.name}>
                          <bdi>{r.name}</bdi>
                        </span>
                      )}
                      {r.index && (
                        <span className="shrink-0 text-xs text-foreground-lighter">index</span>
                      )}
                      {r.gone && <span className="sr-only">(no longer listed)</span>}
                    </span>
                  </th>
                  {columns.map((c) => (
                    <td key={c.id} style={widthStyle(c)} className={cellClass(c)}>
                      <span className="sr-only">{c.spokenLabel ?? c.label}: </span>
                      <CellText cell={r.cells[c.id]} gone={r.gone || r.muted} />
                    </td>
                  ))}
                </tr>
              ))}
        </tbody>
      </table>
      {!placeholder && limit !== undefined && rows.length > limit && (
        <button
          type="button"
          onClick={() => setAll((a) => !a)}
          aria-expanded={all}
          className="mt-1 rounded-b-md border-t pt-2 pb-0.5 text-xs text-foreground-light transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        >
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      )}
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
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        {tools || titleTip ? (
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1.5">
              <h2 id={titleId} className="text-[15px] font-medium leading-6 text-foreground">
                {title}
              </h2>
              {tools ? (
                // With tools (Columns) after the title, the ⓘ's 14px place is
                // always kept, so an ⓘ that comes with the data never moves them.
                <span
                  aria-hidden={titleTip ? undefined : true}
                  className={cn("flex w-3.5 shrink-0", late && "invisible")}
                >
                  {titleTip}
                </span>
              ) : (
                titleTip && <span className={cn("flex", late && "invisible")}>{titleTip}</span>
              )}
            </div>
            {tools}
          </div>
        ) : (
          <h2 id={titleId} className="text-[15px] font-medium leading-6 text-foreground">
            {title}
          </h2>
        )}
        {/* The older answer's words go with its rows, their place kept. */}
        {typeof aside === "function" ? (
          <span className="tabular text-xs text-foreground-lighter">{aside(late)}</span>
        ) : (
          aside && (
            <span className={cn("tabular text-xs text-foreground-lighter", late && "invisible")}>
              {aside}
            </span>
          )
        )}
      </div>
      <div className="min-w-0 overflow-x-auto">{body}</div>
      {note && !failed && !loading && !late && (
        <div className="mt-2.5 flex flex-col gap-1 px-2">{note}</div>
      )}
    </Card>
  );
}
