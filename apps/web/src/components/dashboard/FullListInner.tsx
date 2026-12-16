// Full list: every row of one breakdown, in a pop-up over the page. It opens
// from a Top list card's View all. Laptop and tablet: a centred dialog (up to
// 720px wide and 80% of the window's height) with the title, the card's tabs
// and a close button, then a search box and a Columns menu, then a table:
// the name and value columns (Visitors, Bounce rate, Visit duration…). A
// header sorts by its column (again flips it); the header row stays while the
// rows scroll. Phone (a window under 720px wide): a full-screen sheet with a
// back button, sort chips instead of the header row, and the other columns in
// a small line under each name.
//
// Behind each row the same light brand bar as Top list, as wide as the row's
// main value against the biggest main value loaded. The row's share (1.9%)
// shows left of the main value on hover and on keyboard focus: of
// `mainTotal`, else of the rows only when every row is loaded (never of a
// part, which would change as more load), and never on a row whose main
// value is only a lower bound ("≥").
//
// Everything is controlled: the page gives the rows already searched and
// sorted (a real page asks the server; /components/full-list does it in
// memory with the rules in lib/full-list.ts). More rows load as you scroll:
// near the bottom it calls `onLoadMore` while `hasMore`, and shows a loading
// row while `loadingMore`. If the next rows fail (`moreError`), the loaded
// rows stay, scrolling stops asking, and the reason shows under them with
// Retry (`onRetryMore`). A null value is "—" (sorted last by the rules).
//
// Keys: `/` goes to the search (when not typing in a field). Escape in the
// search with text clears it; otherwise Escape closes. In the rows, Up and
// Down (Home, End) move between rows (one Tab stop for the whole list) and
// Enter opens the row's link. A row with `onClick` is a button instead (a
// click or Enter calls it; the analytics page filters by the row): its link,
// if any, becomes a small open icon after the name, the next Tab stop.

import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  Columns3,
  Loader2,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  autoLoadMore,
  cellText,
  cellValue,
  countText,
  detailText,
  type FullListColumn,
  type FullListSort,
  fullListTotal,
  lowerBound,
  mainColumn,
  NAME_SORT,
  nextSort,
  shareTextExact,
  visibleColumns,
} from "../../lib/full-list.ts";
import {
  formatMetricFilter,
  formatMetricValue,
  METRIC_LABEL,
  type MetricFilter,
  type MetricOption,
  OP_SYMBOL,
} from "../../lib/metric-filters.ts";
import { shownName } from "../../lib/page-name.ts";
import { barWidth, isExternal, shareOf } from "../../lib/top-list.ts";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { Tabs, TabsList, TabsTrigger } from "../../ui/supabase/src/components/shadcn/ui/tabs.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "./Failed.tsx";
import { MetricFilterPanel } from "./MetricFilterPicker.tsx";
import { OpenLink, type TopListTab } from "./TopList.tsx";

export type { FullListColumn, FullListSort } from "../../lib/full-list.ts";
export type FullListTab = TopListTab;

export interface FullListRow {
  /** Unique in the list. Default: the name. */
  id?: string;
  name: string;
  /** A small mark before the name (16px), e.g. a logo or a flag. */
  icon?: ReactNode;
  /** Makes the name a link; another site's opens in a new tab. With `onClick`, a small open icon instead. */
  href?: string;
  /** Makes the row a button: a click or Enter calls it. */
  onClick?: () => void;
  /** The row's name for screen readers when it is a button: "Filter by page /blog". */
  actionLabel?: string;
  /** One value per column id. Null or missing: the connector didn't give one ("—"). */
  values: Record<string, number | null | undefined>;
  /** The real numbers are at least these: the columns marked `atLeast` show "≥". */
  atLeast?: boolean;
}

export interface FullListProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog's title: "Sources". */
  title: string;
  /** The card's tabs, on the right of the title. With one or none, just the title. */
  tabs?: FullListTab[];
  /** The selected tab's id (controlled). An id not in the list selects the first. */
  selected?: string;
  onSelect?: (id: string) => void;
  /** The name column's heading. Default "Name"; a tab's `nameLabel` wins. */
  nameLabel?: string;
  /** The value columns. Leave out a column the connector has no values for. */
  columns: FullListColumn[];
  /** The rows loaded so far, already searched and sorted. */
  rows: FullListRow[];
  sort: FullListSort;
  onSortChange: (sort: FullListSort) => void;
  search: string;
  onSearchChange: (search: string) => void;
  /** How many rows the whole list (with this search) has: the footer's "50 of 214". */
  total?: number | null;
  /**
   * What the shares are of: the main column's total for the whole list (0: no
   * shares). Default: the rows' sum once every row is loaded (no `hasMore`),
   * else no shares.
   */
  mainTotal?: number | null;
  /** More rows to load: scrolling near the bottom calls `onLoadMore`. */
  hasMore?: boolean;
  /** A loading row under the rows while the next page comes. */
  loadingMore?: boolean;
  onLoadMore?: () => void;
  /**
   * Set when the next rows didn't load: the rows loaded so far stay, loading
   * on scroll stops, and the reason shows under them with Retry.
   */
  moreError?: unknown;
  /** Tries the next rows again. */
  onRetryMore?: () => void;
  /** The first page is loading: placeholder rows. */
  loading?: boolean;
  /** Set when the list didn't load: the reason and Retry. */
  error?: unknown;
  onRetry?: () => void;
  /** The line when there are no rows and no search. */
  emptyText?: string;
  /** Ids of the columns the person hid (controlled). The main column can't be hidden. */
  hiddenColumns?: string[];
  /** Given: a Columns menu to show and hide the columns. */
  onHiddenColumnsChange?: (hidden: string[]) => void;
  /** A short line over the rows (a Note, plain look): what the numbers leave out. */
  note?: ReactNode;
  /** Optional list-level performance filters ("Filter" button beside Columns). */
  metricFilters?: MetricFilter[];
  metricOptions?: MetricOption[];
  onMetricFiltersChange?: (next: MetricFilter[]) => void;
}

/** Under this window width the list opens full screen. Same as DateRangePicker. */
const PHONE_QUERY = "(max-width: 719px)";

function subscribePhone(onChange: () => void) {
  const media = window.matchMedia(PHONE_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/** True on a phone-sized window. An overlay, so the window decides, not the container. */
function useIsPhone() {
  return useSyncExternalStore(
    subscribePhone,
    () => window.matchMedia(PHONE_QUERY).matches,
    () => false,
  );
}

/** The bar: the brand colour, light. From the theme's token, so it follows light and dark. */
const BAR = "color-mix(in srgb, hsl(var(--brand-default)) 16%, transparent)";

const isTyping = (el: EventTarget | null) =>
  el instanceof HTMLElement &&
  (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

export function FullList({
  open,
  onOpenChange,
  title,
  tabs,
  selected,
  onSelect,
  nameLabel = "Name",
  columns,
  rows,
  sort,
  onSortChange,
  search,
  onSearchChange,
  total,
  mainTotal,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  moreError,
  onRetryMore,
  loading = false,
  error,
  onRetry,
  emptyText = "No data in this period.",
  hiddenColumns = [],
  onHiddenColumnsChange,
  note,
  metricFilters,
  metricOptions,
  onMetricFiltersChange,
}: FullListProps) {
  const phone = useIsPhone();
  const [filterOpen, setFilterOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchId = useId();
  const listId = useId();
  // What had focus when it opened (the Open or View all button), to go back to on close.
  const openerRef = useRef<HTMLElement | null>(null);
  const withTabs = tabs && tabs.length > 1 ? tabs : null;
  const tab = withTabs ? (withTabs.find((t) => t.id === selected) ?? withTabs[0]) : tabs?.[0];

  // Close the metric filter panel when switching tabs or closing the dialog.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are the triggers.
  useEffect(() => {
    setFilterOpen(false);
  }, [open, tab?.id]);
  const heading = tab?.nameLabel ?? nameLabel;
  const what = withTabs && tab ? tab.label : title;
  // "Search terms", never "Search search terms".
  const searchText = `Search ${what.toLowerCase().replace(/^search /, "")}`;
  const shown = visibleColumns(columns, hiddenColumns);
  const main = mainColumn(columns);
  const failed = error !== undefined && error !== null && error !== false;

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "/" && !isTyping(e.target)) {
      e.preventDefault();
      searchRef.current?.focus();
    }
  };

  const tabsBar = withTabs && tab && (
    <Tabs value={tab.id} onValueChange={(id) => onSelect?.(id)}>
      <TabsList
        aria-label={`${title} lists`}
        className="max-w-full gap-0.5 overflow-x-auto border-b-0"
      >
        {withTabs.map((t) => (
          <TabsTrigger
            key={t.id}
            value={t.id}
            aria-controls={listId}
            className="rounded-md border-b-0 px-2 py-1 text-xs data-[state=active]:border-b-0 data-[state=active]:bg-surface-300 data-[state=active]:shadow-none"
          >
            {t.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );

  const searchBox = (
    <div className="relative min-w-0 flex-1">
      <label htmlFor={searchId} className="sr-only">
        {searchText}
      </label>
      <Search
        aria-hidden
        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-lighter"
      />
      <input
        ref={searchRef}
        id={searchId}
        type="search"
        autoComplete="off"
        spellCheck={false}
        value={search}
        onChange={(e) => onSearchChange(e.target.value)}
        placeholder={searchText}
        className="h-8 w-full rounded-md border border-control bg-field pl-8 pr-8 text-[13px] text-foreground placeholder:text-foreground-muted focus:border-control-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand [&::-webkit-search-cancel-button]:hidden"
      />
      {!phone && !search && (
        <kbd
          aria-hidden
          className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border px-1 font-mono text-[10.5px] leading-4 text-foreground-lighter"
        >
          /
        </kbd>
      )}
      {search && (
        <button
          type="button"
          onClick={() => {
            onSearchChange("");
            searchRef.current?.focus();
          }}
          aria-label="Clear the search"
          className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-foreground-lighter hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      )}
    </div>
  );

  const activeMetricCount = metricFilters?.length ?? 0;
  const filterButton = onMetricFiltersChange && metricOptions && metricOptions.length > 0 && (
    <button
      type="button"
      aria-expanded={filterOpen}
      onClick={() => setFilterOpen((o) => !o)}
      className={cn(
        "flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2.5 text-[13px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand",
        filterOpen || activeMetricCount > 0
          ? "border-[color-mix(in_srgb,hsl(var(--brand-default))_45%,transparent)] bg-[color-mix(in_srgb,hsl(var(--brand-default))_12%,transparent)] text-foreground"
          : "bg-surface-100 text-foreground-light hover:text-foreground",
      )}
    >
      <SlidersHorizontal aria-hidden className="size-3.5" />
      <span>Filter</span>
      {activeMetricCount > 0 && (
        <span className="tabular rounded bg-[color-mix(in_srgb,hsl(var(--brand-default))_22%,transparent)] px-1 text-[11px] font-medium text-foreground">
          {activeMetricCount}
        </span>
      )}
    </button>
  );

  const metricPanel =
    filterOpen && onMetricFiltersChange && metricOptions ? (
      <MetricFilterPanel
        filters={metricFilters ?? []}
        options={metricOptions}
        onApply={(next) => {
          setFilterOpen(false);
          onMetricFiltersChange(next);
        }}
        onCancel={() => setFilterOpen(false)}
        phone={phone}
      />
    ) : !filterOpen && activeMetricCount > 0 && onMetricFiltersChange && metricFilters ? (
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-1.5 border-b py-2",
          phone ? "px-3" : "px-4",
        )}
      >
        {metricFilters.map((f) => {
          const key = formatMetricFilter(f);
          const label = `${METRIC_LABEL[f.metric]} ${OP_SYMBOL[f.op]} ${formatMetricValue(f.metric, f.value)}`;
          return (
            <span
              key={key}
              className="flex h-6 items-center gap-1 rounded-md border border-[color-mix(in_srgb,hsl(var(--brand-default))_35%,transparent)] bg-[color-mix(in_srgb,hsl(var(--brand-default))_12%,transparent)] pl-2 pr-0.5 text-xs text-foreground"
            >
              <button
                type="button"
                onClick={() => setFilterOpen(true)}
                className="flex items-baseline gap-1 text-left focus-visible:outline-2 focus-visible:outline-brand"
              >
                <span className="text-foreground-light">
                  {METRIC_LABEL[f.metric]} {OP_SYMBOL[f.op]}
                </span>
                <b className="font-medium">{formatMetricValue(f.metric, f.value)}</b>
              </button>
              <button
                type="button"
                aria-label={`Remove filter: ${label}`}
                onClick={() =>
                  onMetricFiltersChange(metricFilters.filter((x) => formatMetricFilter(x) !== key))
                }
                className="flex size-4 items-center justify-center rounded text-foreground-lighter hover:bg-surface-300 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
              >
                <X aria-hidden className="size-3" />
              </button>
            </span>
          );
        })}
        {metricFilters.length >= 2 && (
          <button
            type="button"
            onClick={() => onMetricFiltersChange([])}
            className="px-1 text-xs text-foreground-light underline decoration-foreground-muted underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
          >
            Clear
          </button>
        )}
      </div>
    ) : null;

  const columnsMenu = onHiddenColumnsChange && columns.length > 1 && (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border bg-surface-100 px-2.5 text-[13px] text-foreground-light transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand"
        >
          <Columns3 aria-hidden className="size-3.5" />
          Columns
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuLabel>Show columns</DropdownMenuLabel>
        {columns.map((c) => (
          <DropdownMenuCheckboxItem
            key={c.id}
            checked={c === main || !hiddenColumns.includes(c.id)}
            disabled={c === main}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={(on) =>
              onHiddenColumnsChange(
                on
                  ? hiddenColumns.filter((id) => id !== c.id)
                  : [...hiddenColumns.filter((id) => id !== c.id), c.id],
              )
            }
          >
            {c.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const body = failed ? (
    <Failed
      what={`the ${what.toLowerCase()}`}
      error={error}
      onRetry={() => onRetry?.()}
      className="px-4 py-8"
    />
  ) : (
    <Table
      key={tab?.id}
      id={listId}
      phone={phone}
      label={what}
      heading={heading}
      columns={shown}
      main={main}
      rows={rows}
      sort={sort}
      onSortChange={onSortChange}
      total={total}
      mainTotal={mainTotal}
      hasMore={hasMore}
      loadingMore={loadingMore}
      onLoadMore={onLoadMore}
      moreError={moreError}
      onRetryMore={onRetryMore}
      what={what.toLowerCase()}
      loading={loading}
      query={search}
      emptyText={
        search.trim()
          ? `No ${what.toLowerCase()} match “${search.trim()}”.`
          : activeMetricCount > 0
            ? `No ${what.toLowerCase()} match these filters.`
            : emptyText
      }
    />
  );

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          onKeyDown={onKeyDown}
          onOpenAutoFocus={(e) => {
            // Laptop: start in the search. Phone: no keyboard popping up; start on the sheet.
            e.preventDefault();
            const was = document.activeElement;
            openerRef.current = was instanceof HTMLElement && was !== document.body ? was : null;
            if (phone) (e.currentTarget as HTMLElement | null)?.focus();
            else searchRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => {
            // No Dialog.Trigger here, so send focus back to the opener by hand.
            e.preventDefault();
            const opener = openerRef.current;
            openerRef.current = null;
            if (opener?.isConnected) opener.focus();
          }}
          onEscapeKeyDown={(e) => {
            // Escape closes an open metric filter panel or clears search text first.
            if (filterOpen) {
              e.preventDefault();
              setFilterOpen(false);
              return;
            }
            if (search && document.activeElement === searchRef.current) {
              e.preventDefault();
              onSearchChange("");
            }
          }}
          className={cn(
            "fixed z-50 flex flex-col bg-overlay text-foreground outline-none",
            phone
              ? "inset-0"
              : "left-1/2 top-1/2 max-h-[80vh] w-[calc(100vw-32px)] max-w-[720px] -translate-x-1/2 -translate-y-1/2 rounded-lg border border-overlay floating-surface-shadow-md data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
          )}
        >
          <DialogPrimitive.Description className="sr-only">
            Every row of the list. Search, sort by a column, and scroll for more.
          </DialogPrimitive.Description>
          {phone ? (
            <div className="flex shrink-0 flex-col gap-2.5 border-b px-3 pb-3 pt-2">
              <div className="flex items-center gap-1">
                <DialogPrimitive.Close
                  aria-label="Back"
                  className="-ml-1 flex size-9 items-center justify-center rounded-md text-foreground-light hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
                >
                  <ChevronLeft aria-hidden className="size-5" />
                </DialogPrimitive.Close>
                <DialogPrimitive.Title className="truncate text-base font-medium">
                  {title}
                </DialogPrimitive.Title>
              </div>
              {tabsBar}
              <div className="flex items-center gap-2">
                {searchBox}
                {filterButton}
                {columnsMenu}
              </div>
              {!failed && shown.length > 0 && (
                <SortChips columns={shown} sort={sort} onSortChange={onSortChange} />
              )}
            </div>
          ) : (
            <div className="flex shrink-0 flex-col gap-2.5 px-4 pb-2.5 pt-3">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 pr-9">
                <DialogPrimitive.Title className="text-[15px] font-medium leading-6">
                  {title}
                </DialogPrimitive.Title>
                <div className="ml-auto">{tabsBar}</div>
              </div>
              <DialogPrimitive.Close
                aria-label="Close"
                className="absolute right-3 top-3 flex size-7 items-center justify-center rounded-md text-foreground-lighter transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
              >
                <X aria-hidden className="size-4" />
              </DialogPrimitive.Close>
              <div className="flex items-center gap-2">
                {searchBox}
                {filterButton}
                {columnsMenu}
              </div>
            </div>
          )}
          {metricPanel}
          {note && <div className="shrink-0 px-4 pb-2">{note}</div>}
          {body}
          {!failed && !loading && rows.length > 0 && (
            <div className="tabular shrink-0 border-t px-4 py-2 text-xs text-foreground-light">
              {countText(rows.length, total ?? (hasMore ? null : rows.length))}
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function SortChips({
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

const SortArrow = ({ dir }: { dir: FullListSort["dir"] }) =>
  dir === "desc" ? (
    <ArrowDown aria-hidden className="size-3 shrink-0" />
  ) : (
    <ArrowUp aria-hidden className="size-3 shrink-0" />
  );

interface Prepared {
  key: string;
  row: FullListRow;
  main: number | null;
  share: number | null;
  bar: number | null;
}

function prepare(
  rows: FullListRow[],
  main: FullListColumn | undefined,
  mainTotal: number | null | undefined,
  hasMore: boolean,
) {
  const mainOf = (r: FullListRow) => (main ? cellValue(r, main.id) : null);
  const top = rows.reduce((m, r) => Math.max(m, mainOf(r) ?? 0), 0);
  const sum = fullListTotal(rows, main, mainTotal, hasMore);
  const seen = new Map<string, number>();
  return rows.map((row): Prepared => {
    const base = row.id ?? row.name;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const value = mainOf(row);
    return {
      key: n ? `${base}\u0000${n}` : base,
      row,
      main: value,
      share: lowerBound(row, main) ? null : shareOf(value, sum),
      bar: barWidth(value, top),
    };
  });
}

/** Column widths: the name takes the rest; the main column has room for the share. */
const gridOf = (columns: FullListColumn[], main: FullListColumn | undefined) =>
  ["minmax(0,1fr)", ...columns.map((c) => (c === main ? "132px" : "104px"))].join(" ");

function Table({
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

function Row({
  item,
  index,
  phone,
  template,
  columns,
  others,
  main,
  tabIndex,
  onFocus,
  onKeyDown,
}: {
  item: Prepared;
  index: number;
  phone: boolean;
  template: string;
  columns: FullListColumn[];
  others: FullListColumn[];
  main: FullListColumn | undefined;
  tabIndex: number;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}) {
  const { row, share, bar } = item;
  const hintId = useId();
  const external = row.href ? isExternal(row.href) : false;
  const nameText = row.onClick ? (
    <>
      <span className="truncate" title={shownName(row.name)}>
        <bdi>{shownName(row.name)}</bdi>
      </span>
      {row.href && (
        <OpenLink
          href={row.href}
          name={shownName(row.name)}
          external={external}
          tabIndex={tabIndex}
        />
      )}
    </>
  ) : row.href ? (
    <a
      href={row.href}
      tabIndex={-1}
      className="min-w-0 truncate underline-offset-2 hover:underline"
      title={shownName(row.name)}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      <bdi>{shownName(row.name)}</bdi>
      {external && <span className="sr-only"> (opens in a new tab)</span>}
    </a>
  ) : (
    <span className="truncate" title={shownName(row.name)}>
      <bdi>{shownName(row.name)}</bdi>
    </span>
  );
  const name = (
    <span className="relative flex min-w-0 items-center gap-[7px] text-foreground">
      {row.icon && (
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
          {row.icon}
        </span>
      )}
      {nameText}
    </span>
  );
  // What Enter (or a click) does on a button row: the row's description,
  // hidden so it isn't read twice.
  const hint = row.onClick && row.actionLabel && (
    <span id={hintId} hidden>
      {row.actionLabel}
    </span>
  );
  // Seen on hover and on keyboard focus; screen readers always hear it, after the value.
  const shareSpoken = share !== null && (
    <span className="sr-only">, {shareTextExact(share)} of the total</span>
  );
  const shareBit = share !== null && (
    <span
      aria-hidden
      className="mr-1.5 text-[11.5px] text-foreground-lighter opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
    >
      {shareTextExact(share)}
    </span>
  );
  const value = (c: FullListColumn) => {
    const v = cellValue(row, c.id);
    return v === null ? (
      <>
        <span aria-hidden>—</span>
        <span className="sr-only">no number</span>
      </>
    ) : row.atLeast && c.atLeast ? (
      <>
        <span className="sr-only">at least </span>
        <span aria-hidden className="mr-px text-[11px] text-foreground-lighter">
          ≥
        </span>
        {cellText(c, v)}
      </>
    ) : (
      cellText(c, v)
    );
  };

  return (
    <tr
      aria-rowindex={phone ? undefined : index + 2}
      data-row
      tabIndex={tabIndex}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onClick={row.onClick}
      aria-describedby={row.onClick && row.actionLabel ? hintId : undefined}
      className={cn(
        "group relative grid items-center gap-2.5 rounded-[5px] px-2 text-[13px] leading-5 outline-none hover:bg-surface-200 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-brand",
        row.onClick && "cursor-pointer",
        phone ? "min-h-[44px] py-1.5" : "h-[30px]",
      )}
      style={{ gridTemplateColumns: phone ? "minmax(0,1fr) auto" : template }}
    >
      {phone ? (
        <>
          <td className="flex min-w-0 flex-col">
            {bar !== null && <Bar width={bar} />}
            {name}
            {hint}
            {others.length > 0 && (
              <span className="tabular relative truncate text-[11px] leading-4 text-foreground-lighter">
                {detailText(row, others)}
              </span>
            )}
          </td>
          {main && (
            <td className="tabular relative flex items-baseline justify-end">
              <span className="sr-only">{main.label}: </span>
              {shareBit}
              {value(main)}
              {shareSpoken}
            </td>
          )}
        </>
      ) : (
        <>
          <td className="min-w-0">
            {bar !== null && <Bar width={bar} />}
            {name}
            {hint}
          </td>
          {columns.map((c) => (
            <td
              key={c.id}
              className="tabular relative flex items-baseline justify-end whitespace-nowrap text-foreground"
            >
              <span className="sr-only">{c.label}: </span>
              {c === main && shareBit}
              {value(c)}
              {c === main && shareSpoken}
            </td>
          ))}
        </>
      )}
    </tr>
  );
}

/**
 * The bar behind a row. It sits in the first cell but is placed against the
 * row (the row is the nearest positioned box: the cell isn't positioned).
 */
const Bar = ({ width }: { width: number }) => (
  <span
    aria-hidden
    className="absolute inset-y-0 left-0 rounded-[5px]"
    style={{ width: `${width}%`, background: BAR }}
  />
);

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
