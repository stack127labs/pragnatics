// Top list: the biggest names of one breakdown (pages, entry and exit pages,
// sources, channels, UTM, countries, devices, browsers…) in a card. Each row
// has an optional icon, the name (a link when it has an href), the value and
// its share of the total, with a light brand bar behind it as wide as the
// value against the top row's. Tabs on the right of the title switch between
// related lists (controlled). The first `limit` rows show. With `onViewAll`,
// a View all button under the rows (whenever there are rows) opens the whole
// list: the page decides where (its own full-list page).
//
// A row with `onClick` is one button (the whole row; the analytics page adds
// a filter with it). Its link, if it has one, is then a small "open" icon at
// the end of the name instead of the name itself, so the two never clash.
//
// With `columns` it shows several numbers per row instead of one value and
// its share (Bing's Pages: Clicks, Impr., CTR, Position): the first column is
// the row's `value` (the bar and the order), the others come from `values`,
// each in a column of a fixed width so they line up; a column can hide on a
// narrow card. A row with `atLeast` marks the columns that say so with "≥"
// (the real number is at least this).
//
// Follows its own width (container queries): under 360px the share column is
// hidden. Putting two cards side by side is the page's job. The rules are in
// lib/top-list.ts, where they are tested.

import { ExternalLink } from "lucide-react";
import { type ReactNode, useId, useMemo, useRef } from "react";
import {
  FOCUS_KEPT,
  useDelayedBusy,
  useFocusKept,
  useHeldHeight,
} from "../../hooks/use-delayed-busy.ts";
import { LOCALE } from "../../lib/locale.ts";
import { shownName } from "../../lib/page-name.ts";
import {
  barWidth,
  DEFAULT_LIMIT,
  firstRows,
  isExternal,
  listTotal,
  shareOf,
  shareText,
  sortRows,
  topValue,
  valueText,
} from "../../lib/top-list.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/tabs.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "./Failed.tsx";

export interface TopListRow {
  /** Unique in the list. Default: the name. */
  id?: string;
  name: string;
  /** Null when the connector didn't give one: "—", no bar, no share, sorted last. */
  value: number | null;
  /** A small mark before the name (16px), e.g. a logo or a flag. */
  icon?: ReactNode;
  /** Makes the name a link; another site's opens in a new tab. With `onClick`, a small open icon instead. */
  href?: string;
  /** Makes the whole row a button (e.g. filter by this value). */
  onClick?: () => void;
  /** The button's name for screen readers: "Filter by page /blog". Default: the name. */
  actionLabel?: string;
  /** With `columns`: the other columns' numbers by column id (the first column is `value`). */
  values?: Record<string, number | null | undefined>;
  /** With `columns`: the real numbers are at least these. Marks the `atLeast` columns with "≥". */
  atLeast?: boolean;
}

/** One number column of a multi-column list. */
export interface TopListColumn {
  id: string;
  /** The heading: "Clicks", "Impr.". */
  label: string;
  /** For screen readers when the heading is short: "Impressions". Default: `label`. */
  spokenLabel?: string;
  /** Writes a value. Default: exact with separators, 1M and up short. */
  format?: (value: number) => string;
  /** Marked "≥" on rows with `atLeast` (counts, not rates). */
  atLeast?: boolean;
  /** The column's width in px, so the columns line up. Default 64. */
  width?: number;
  /** Hidden on a narrow card: `narrow` under 470px of card, `small` under 280px. */
  hide?: "narrow" | "small";
}

export interface TopListTab {
  id: string;
  label: string;
  /** The name column's heading on this tab. Default: the list's `nameLabel`. */
  nameLabel?: string;
}

export interface TopListProps {
  title: string;
  /**
   * Quiet words on the title's right when there are no tabs: the source
   * label ("Bing"), the days the numbers cover. One line, cut with "…".
   */
  aside?: ReactNode;
  /**
   * A small ⓘ (InfoTip) right after the title, on cards with or without
   * tabs: what this card's numbers leave out. It adds no height and never
   * moves the tabs. Hidden (its place kept) while the placeholder shows.
   */
  titleTip?: ReactNode;
  /**
   * Keep the ⓘ's 14px width after the title even when `titleTip` is empty,
   * so switching tabs or loading data never wraps or moves a tabbed card's tabs.
   */
  reserveTitleTip?: boolean;
  /** The rows (of the selected tab). Sorted here, biggest first, unless `ordered`. */
  rows: TopListRow[];
  /**
   * The rows are already in the order to show (the API ranked them by this
   * value): kept as given, not sorted again.
   */
  ordered?: boolean;
  /** Tabs on the right of the title. With one or none, just the title. */
  tabs?: TopListTab[];
  /** The selected tab's id (controlled). An id not in the list selects the first. */
  selected?: string;
  onSelect?: (id: string) => void;
  /** The name column's heading: "Page", "Source". Default "Name". */
  nameLabel?: string;
  /** The value column's heading. Default "Visitors". */
  valueLabel?: string;
  /**
   * Several numbers per row instead of the value and its share: the first is
   * the row's `value` (bar and order), the rest the row's `values`.
   */
  columns?: TopListColumn[];
  /** What the shares are of: the whole list's total when only its top rows are given. Default: the rows' sum. */
  total?: number | null;
  /**
   * The light bar behind each row (default true). Off when the value isn't
   * an amount to compare (a date: Bing's "Newest found").
   */
  bars?: boolean;
  /** Rows shown. Default 10. */
  limit?: number;
  /**
   * Opens the whole list (the page's full-list page). Given: a View all button
   * under the rows whenever there are rows. Not given: no button.
   */
  onViewAll?: () => void;
  /**
   * The button's words. Default "View all", for a full list that opens on
   * this page; one that leaves for another page names it: "Open in Bing →".
   */
  viewAllLabel?: string;
  /** Writes a value. Default: exact with separators, 1M and up short (12.5M). */
  formatValue?: (value: number) => string;
  /** Placeholder rows of the same height. */
  loading?: boolean;
  /** How many placeholder rows. Default: `limit`. */
  loadingCount?: number;
  /** Set when the list didn't load: shows the reason and Retry. */
  error?: unknown;
  onRetry?: () => void;
  /** The line when there are no rows. */
  emptyText?: string;
  /**
   * A short line under the title (a Note, plain look): what the numbers leave
   * out. It belongs to the rows' answer: hidden (its place kept) while the
   * placeholder shows, as `aside` is.
   */
  note?: ReactNode;
  /**
   * The note shows its own loading (another answer's numbers with their own
   * placeholder): it stays while the rows' placeholder shows.
   */
  liveNote?: boolean;
  /**
   * The rows are an older answer while the new one loads: they stay as they
   * are for a moment (useDelayedBusy), then the placeholder shows (as many
   * rows as shown), at the card's height.
   */
  busy?: boolean;
  /**
   * A line at the card's bottom, under View all, in every state (the page
   * keeps its height fixed, so nothing under the card moves when it fills in).
   */
  footer?: ReactNode;
  /**
   * Never shorter than the loading placeholder (`loadingCount` rows, or
   * `limit`), in every state: a short list, an empty one or an error keeps
   * the card's height, so nothing under or beside it moves when it fills in.
   */
  keepHeight?: boolean;
  className?: string;
}

/** The bar: the brand colour, light. From the theme's token, so it follows light and dark. */
const BAR = "color-mix(in srgb, hsl(var(--brand-default)) 16%, transparent)";

const rowClass = "relative flex h-[30px] items-center gap-2.5 px-2 text-[13px] leading-5";
const valueClass = "tabular relative shrink-0 text-right text-foreground";
const shareClass =
  "tabular relative w-[38px] shrink-0 text-right text-xs text-foreground-lighter @max-[360px]:hidden";

interface Prepared {
  key: string;
  row: TopListRow;
  text: string;
  /** The exact number, when `text` is short. */
  full?: string;
  share: number | null;
  bar: number | null;
}

/** Sorts the rows and works out each one's text, share and bar. */
function prepare(
  rows: TopListRow[],
  total: number | null | undefined,
  format: (v: number) => string,
  custom: boolean,
  ordered = false,
  bars = true,
): Prepared[] {
  const sorted = ordered ? rows : sortRows(rows);
  const sum = listTotal(sorted, total);
  const top = topValue(sorted);
  const seen = new Map<string, number>();
  return sorted.map((row) => {
    // A repeated id still gets its own key.
    const base = row.id ?? row.name;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const value = row.value;
    const text = value === null ? "—" : format(value);
    const exact = value === null ? undefined : value.toLocaleString(LOCALE);
    return {
      key: n ? `${base}\u0000${n}` : base,
      row,
      text,
      full: !custom && exact !== text ? exact : undefined,
      share: shareOf(value, sum),
      bar: bars ? barWidth(value, top) : null,
    };
  });
}

export function TopList({
  title,
  aside,
  titleTip,
  reserveTitleTip = false,
  rows,
  ordered = false,
  tabs,
  selected,
  onSelect,
  nameLabel = "Name",
  valueLabel = "Visitors",
  columns,
  total,
  bars = true,
  limit = DEFAULT_LIMIT,
  onViewAll,
  viewAllLabel,
  formatValue,
  loading = false,
  loadingCount,
  error,
  onRetry,
  emptyText = "No data in this period.",
  note,
  liveNote = false,
  busy = false,
  footer,
  keepHeight = false,
  className,
}: TopListProps) {
  const titleId = useId();
  const failed = error !== undefined && error !== null && error !== false;
  const withTabs = tabs && tabs.length > 1 ? tabs : null;
  const tab = withTabs ? (withTabs.find((t) => t.id === selected) ?? withTabs[0]) : tabs?.[0];
  const heading = tab?.nameLabel ?? nameLabel;
  const card = useRef<HTMLDivElement>(null);
  const late = useDelayedBusy(busy) && !loading && !failed;
  const held = useHeldHeight(card, late);
  useFocusKept(card, late);
  // The older answer's words (its days, its notes) go with its rows, their place kept.
  const old = late ? "invisible" : undefined;

  const shown = failed ? (
    <Failed
      what={`the ${(tab?.label ?? title).toLowerCase()}`}
      error={error}
      onRetry={() => onRetry?.()}
      className="px-2 py-6"
    />
  ) : loading || late ? (
    <Placeholder
      count={late ? Math.min(rows.length, limit) || 1 : (loadingCount ?? limit)}
      heading={heading}
      valueLabel={valueLabel}
      columns={columns}
      viewAll={!!onViewAll}
    />
  ) : rows.length === 0 ? (
    <p className="px-2 py-6 text-sm text-foreground-lighter">{emptyText}</p>
  ) : (
    <Loaded
      busy={busy}
      title={title}
      tabLabel={withTabs ? tab?.label : undefined}
      rows={rows}
      ordered={ordered}
      heading={heading}
      valueLabel={valueLabel}
      columns={columns}
      total={total}
      bars={bars}
      limit={limit}
      onViewAll={onViewAll}
      viewAllLabel={viewAllLabel}
      formatValue={formatValue}
    />
  );

  // keepHeight: match the placeholder's exact height with CSS min-height instead
  // of mounting a hidden duplicate placeholder subtree in the DOM.
  // Placeholder height = 22px header + n*30px rows + (n-1)*3px gaps + optional 35px View all line.
  const reservedRows = Math.max(1, Math.floor(loadingCount ?? limit));
  const reservedHeight = 22 + reservedRows * 30 + (reservedRows - 1) * 3 + (onViewAll ? 35 : 0);
  const body = keepHeight ? (
    <div className="min-w-0" style={{ minHeight: reservedHeight }}>
      {shown}
    </div>
  ) : (
    shown
  );

  const titleText = (
    <h2 id={titleId} className="text-[15px] font-medium leading-6 text-foreground">
      {title}
    </h2>
  );
  // With tabs beside the title, the ⓘ's place is always kept: an ⓘ that
  // comes with the data would otherwise widen the title and could push the
  // tabs onto the next line (controls never move).
  const head =
    titleTip || reserveTitleTip || withTabs ? (
      <span className="flex min-w-0 items-center gap-1.5">
        {titleText}
        {titleTip ? (
          <span className={cn("inline-flex shrink-0", !liveNote && old)}>{titleTip}</span>
        ) : (
          <span aria-hidden className="inline-block size-3.5 shrink-0" />
        )}
      </span>
    ) : (
      titleText
    );

  return (
    <Card
      ref={card}
      role="region"
      aria-labelledby={titleId}
      className={cn("@container flex min-w-0 flex-col px-3.5 pb-2.5 pt-3.5", FOCUS_KEPT, className)}
      style={held}
    >
      {withTabs && tab ? (
        <Tabs value={tab.id} onValueChange={(id) => onSelect?.(id)} className="flex flex-col">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
            {head}
            <TabsList
              aria-label={`${title} lists`}
              className="-mr-1 max-w-full gap-0.5 overflow-x-auto border-b-0"
            >
              {withTabs.map((t) => (
                <TabsTrigger
                  key={t.id}
                  value={t.id}
                  className="rounded-md border-b-0 px-2 py-1 text-xs data-[state=active]:border-b-0 data-[state=active]:bg-surface-300 data-[state=active]:shadow-none"
                >
                  {t.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          {/* One panel: the selected tab's rows (the page gives them). */}
          <TabsContent value={tab.id} className="mt-0 flex flex-col">
            {note && <div className={cn("mb-2 px-2", !liveNote && old)}>{note}</div>}
            {body}
          </TabsContent>
          {footer}
        </Tabs>
      ) : (
        <>
          <div className="mb-2.5 flex min-w-0 items-center justify-between gap-3">
            {head}
            {aside && (
              <span className={cn("min-w-0 truncate text-xs text-foreground-lighter", old)}>
                {aside}
              </span>
            )}
          </div>
          {note && <div className={cn("mb-2 px-2", !liveNote && old)}>{note}</div>}
          {body}
          {footer}
        </>
      )}
    </Card>
  );
}

const HIDE = { narrow: "@max-[470px]:hidden", small: "@max-[280px]:hidden" } as const;

/** A number column's fixed width and its hiding rule. */
const columnClass = (c: TopListColumn) => cn("shrink-0 text-right", c.hide && HIDE[c.hide]);
const columnStyle = (c: TopListColumn) => ({ width: c.width ?? 64 });

function Columns({
  heading,
  valueLabel,
  columns,
}: {
  heading: string;
  valueLabel: string;
  columns?: TopListColumn[];
}) {
  return (
    <div
      aria-hidden
      className="flex items-center justify-between gap-2.5 px-2 pb-1.5 text-[11px] font-medium uppercase leading-4 tracking-[0.04em] text-foreground-lighter"
    >
      <span className={cn("truncate", columns && "min-w-0 flex-1")}>{heading}</span>
      {columns ? (
        columns.map((c) => (
          <span key={c.id} className={columnClass(c)} style={columnStyle(c)}>
            {c.label}
          </span>
        ))
      ) : (
        <span className="shrink-0">{valueLabel}</span>
      )}
    </div>
  );
}

function Loaded({
  busy,
  title,
  tabLabel,
  rows,
  ordered,
  heading,
  valueLabel,
  columns,
  total,
  bars,
  limit,
  onViewAll,
  viewAllLabel,
  formatValue,
}: {
  busy: boolean;
  title: string;
  tabLabel?: string;
  rows: TopListRow[];
  ordered: boolean;
  heading: string;
  valueLabel: string;
  columns?: TopListColumn[];
  total: number | null | undefined;
  bars: boolean;
  limit: number;
  onViewAll?: () => void;
  viewAllLabel?: string;
  formatValue?: (v: number) => string;
}) {
  const all = useMemo(
    () => prepare(rows, total, formatValue ?? valueText, formatValue !== undefined, ordered, bars),
    [rows, total, formatValue, ordered, bars],
  );
  const { shown } = firstRows(all, limit);
  const by = columns?.[0] ? (columns[0].spokenLabel ?? columns[0].label) : valueLabel;
  const listName = `${tabLabel ?? title}: ${heading} by ${by.toLowerCase()}`;
  return (
    <div aria-busy={busy || undefined} className="flex flex-col">
      <Columns heading={heading} valueLabel={valueLabel} columns={columns} />
      <Rows items={shown} label={listName} valueLabel={valueLabel} columns={columns} />
      {onViewAll && (
        <button
          type="button"
          onClick={onViewAll}
          aria-label={
            viewAllLabel
              ? viewAllLabel.replace(/\s*→$/, "")
              : `View all ${(tabLabel ?? title).toLowerCase()}`
          }
          className="mt-2 rounded-b-md border-t pt-2 pb-0.5 text-xs text-foreground-light transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
        >
          {viewAllLabel ?? "View all"}
        </button>
      )}
    </div>
  );
}

function Rows({
  items,
  label,
  valueLabel,
  columns,
}: {
  items: Prepared[];
  label: string;
  valueLabel: string;
  columns?: TopListColumn[];
}) {
  return (
    <ul aria-label={label} className="flex flex-col gap-[3px]">
      {items.map((p) => (
        <Row key={p.key} item={p} valueLabel={valueLabel} columns={columns} />
      ))}
    </ul>
  );
}

/** A multi-column row's numbers: the first column is the row's value, the rest its `values`. */
function ColumnCells({ row, columns }: { row: TopListRow; columns: TopListColumn[] }) {
  return columns.map((c, i) => {
    const raw = i === 0 ? row.value : row.values?.[c.id];
    const v = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
    const text = v === null ? null : (c.format ?? valueText)(v);
    const mark = v !== null && row.atLeast && c.atLeast;
    return (
      <span
        key={c.id}
        className={cn(
          "tabular relative",
          columnClass(c),
          i === 0 ? "text-foreground" : "text-xs text-foreground-light",
        )}
        style={columnStyle(c)}
        title={mark ? `At least ${text}` : undefined}
      >
        <span className="sr-only">
          , {c.spokenLabel ?? c.label}: {mark && "at least "}
        </span>
        {mark && (
          <span aria-hidden className="mr-px text-[11px] text-foreground-lighter">
            ≥
          </span>
        )}
        {text ?? (
          <>
            <span aria-hidden>—</span>
            <span className="sr-only">no number</span>
          </>
        )}
      </span>
    );
  });
}

function Row({
  item,
  valueLabel,
  columns,
}: {
  item: Prepared;
  valueLabel: string;
  columns?: TopListColumn[];
}) {
  const { row, text, full, share, bar } = item;
  const external = row.href ? isExternal(row.href) : false;
  const name = row.onClick ? (
    // The whole row is the button: its ::after covers the row, above the
    // value and share, under the open icon.
    <button
      type="button"
      onClick={row.onClick}
      aria-label={row.actionLabel}
      title={shownName(row.name)}
      className="min-w-0 cursor-pointer truncate text-left after:absolute after:inset-0 after:z-[1] after:rounded-[5px] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-brand"
    >
      <bdi>{shownName(row.name)}</bdi>
    </button>
  ) : (
    <span className="truncate" title={shownName(row.name)}>
      <bdi>{shownName(row.name)}</bdi>
    </span>
  );
  return (
    <li
      className={cn(
        rowClass,
        // Only a row that does something lights up on hover: a read-only
        // row (backlinks, by network) never looks clickable.
        "group rounded-[5px]",
        (row.onClick || row.href) && "hover:bg-surface-200",
        row.onClick && "isolate focus-within:bg-surface-200",
      )}
    >
      {bar !== null && (
        <span
          aria-hidden
          className={cn("absolute inset-y-0 left-0 rounded-[5px]", row.onClick && "-z-10")}
          style={{ width: `${bar}%`, background: BAR }}
        />
      )}
      {/* A button row: the row is its own stacking layer, so the bar sits
          under the text and the button's cover is placed against the row. */}
      <span
        className={cn(
          "flex min-w-0 flex-1 items-center gap-[7px] text-foreground",
          !row.onClick && "relative",
        )}
      >
        {row.icon && (
          <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
            {row.icon}
          </span>
        )}
        {row.href && row.onClick ? (
          <>
            {name}
            <OpenLink href={row.href} name={shownName(row.name)} external={external} />
          </>
        ) : row.href ? (
          <a
            href={row.href}
            className="min-w-0 truncate underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none"
            title={shownName(row.name)}
            {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
          >
            <bdi>{shownName(row.name)}</bdi>
            {external && <span className="sr-only"> (opens in a new tab)</span>}
          </a>
        ) : (
          name
        )}
      </span>
      {columns ? (
        <ColumnCells row={row} columns={columns} />
      ) : (
        <>
          <span className={valueClass} title={full}>
            <span className="sr-only">, {valueLabel}: </span>
            {row.value === null ? (
              <>
                <span aria-hidden>—</span>
                <span className="sr-only">no number</span>
              </>
            ) : (
              text
            )}
          </span>
          <span className={shareClass}>
            {share !== null && (
              <>
                <span className="sr-only">, </span>
                {shareText(share)}
                <span className="sr-only"> of the total</span>
              </>
            )}
          </span>
        </>
      )}
    </li>
  );
}

/**
 * A row's link when the row itself is a button: a small icon after the name,
 * seen on hover and keyboard focus (always on touch screens), above the row's
 * button so it opens the page instead of filtering.
 */
export function OpenLink({
  href,
  name,
  external,
  tabIndex,
  className,
}: {
  href: string;
  name: string;
  external: boolean;
  tabIndex?: number;
  className?: string;
}) {
  return (
    <a
      href={href}
      tabIndex={tabIndex}
      title={`Open ${name}`}
      aria-label={`Open ${name}${external ? " (opens in a new tab)" : ""}`}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      className={cn(
        "relative z-[2] flex size-5 shrink-0 items-center justify-center rounded text-foreground-lighter opacity-0 transition-opacity hover:bg-surface-300 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-brand group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100",
        className,
      )}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      <ExternalLink aria-hidden className="size-3" />
    </a>
  );
}

const WIDTHS = [62, 48, 70, 40, 55, 34, 46, 58, 38, 50];

function Placeholder({
  count,
  heading,
  valueLabel,
  columns,
  viewAll,
}: {
  count: number;
  heading: string;
  valueLabel: string;
  columns?: TopListColumn[];
  /** Keep View all's line (unseen), so the card is as tall as when it loads. */
  viewAll: boolean;
}) {
  const n = Math.max(1, Math.floor(count));
  return (
    <div aria-busy>
      <span role="status" className="sr-only">
        Loading the list
      </span>
      <Columns heading={heading} valueLabel={valueLabel} columns={columns} />
      <div className="flex flex-col gap-[3px]">
        {Array.from({ length: n }, (_, i) => `placeholder-${i}`).map((key, i) => (
          <div key={key} className={rowClass}>
            <Skeleton
              className="h-3.5 rounded-sm"
              style={{ width: `${WIDTHS[i % WIDTHS.length]}%` }}
            />
            <span className="flex-1" />
            {columns ? (
              columns.map((c) => (
                <span
                  key={c.id}
                  className={cn("flex justify-end", columnClass(c))}
                  style={columnStyle(c)}
                >
                  <Skeleton className="h-3 w-9 rounded-sm" />
                </span>
              ))
            ) : (
              <>
                <Skeleton className="h-3.5 w-10 rounded-sm" />
                <Skeleton className="h-3 w-[30px] rounded-sm @max-[360px]:hidden" />
              </>
            )}
          </div>
        ))}
      </div>
      {viewAll && (
        <span aria-hidden className="invisible mt-2 block border-t pt-2 pb-0.5 text-xs">
          View all
        </span>
      )}
    </div>
  );
}
