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

import { ChevronLeft, Columns3, Search, SlidersHorizontal, X } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import {
  type KeyboardEvent,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { countText, mainColumn, visibleColumns } from "../../lib/full-list.ts";
import {
  formatMetricFilter,
  formatMetricValue,
  METRIC_LABEL,
  OP_SYMBOL,
} from "../../lib/metric-filters.ts";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import { Tabs, TabsList, TabsTrigger } from "../../ui/supabase/src/components/shadcn/ui/tabs.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "./Failed.tsx";
import type { FullListProps } from "./FullListInner/props.ts";
import { SortChips } from "./FullListInner/SortChips.tsx";
import { Table } from "./FullListInner/Table.tsx";
import { MetricFilterPanel } from "./MetricFilterPicker.tsx";

export type { FullListColumn, FullListSort } from "../../lib/full-list.ts";
export type { FullListProps, FullListRow, FullListTab } from "./FullListInner/props.ts";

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
