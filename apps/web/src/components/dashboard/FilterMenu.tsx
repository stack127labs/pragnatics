// The insides of the Filter row's pop-ups (Filters.tsx puts them together;
// FilterChips.tsx hosts them in a popover, or a bottom sheet on a phone).
// Page-agnostic: every label, icon and row comes from the page.
//
// GroupMenu: "+ Filter"'s menu. The page's groups of fields, each with its
// icon, its fields on a second line and how many of them are filtered. A
// group is greyed only when every field in it is, with the reason on its
// second line. An optional note at the bottom says why fields are limited.
// Keys: the arrows, Home and End move, Enter picks.
//
// FieldTabs: a group's pop-up has one tab per field (Country | Region | City
// | Language), in a row of a fixed height that scrolls sideways when the tabs
// don't fit. A greyed field is a greyed tab with its reason; a tab with
// ticked values shows how many. A group of one field has no tabs.
//
// ValuePicker: the pop-up. "Filter by Locations", the tabs, then the open
// tab's is / is not (Option selector), a search box, then checkbox rows with
// the value and its number: the ticked values pinned on top, a line, then the
// rest of the list as the page loads it (more as you scroll). A row the
// page gives no value (null) shows but can't be ticked; an empty value
// (Unknown, "(none)" on the analytics page) is ticked like any. Under it
// "N selected · Clear" (the open tab), Cancel and Apply (off until any tab
// changed). Its size never changes with the tab. Escape in the search with
// text clears it first; otherwise the host closes it.
//
// All are controlled. The rules (drafts, the highlight) are in lib/filters.ts.

import {
  Check,
  ChevronLeft,
  ChevronRight,
  Info,
  Loader2,
  type LucideIcon,
  Search,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { type FilterDraft, matchParts, toggleValue } from "../../lib/filters.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "./Failed.tsx";
import { OptionSelector } from "./OptionSelector.tsx";

/** The search box both pop-ups use: 32px, the icon inside on the left, a clear button once typed. */
function SearchBox({
  value,
  onChange,
  placeholder,
  label,
  inputRef,
  onKeyDown,
  slashHint,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  label: string;
  inputRef?: React.Ref<HTMLInputElement>;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
  slashHint?: boolean;
}) {
  const id = useId();
  const local = useRef<HTMLInputElement | null>(null);
  return (
    <div className="relative min-w-0">
      <label htmlFor={id} className="sr-only">
        {label}
      </label>
      <Search
        aria-hidden
        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground-lighter"
      />
      <input
        ref={(el) => {
          local.current = el;
          if (typeof inputRef === "function") inputRef(el);
          else if (inputRef)
            (inputRef as React.MutableRefObject<HTMLInputElement | null>).current = el;
        }}
        id={id}
        type="search"
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Escape with text clears it first; the pop-up stays.
          if (e.key === "Escape" && value) {
            e.preventDefault();
            e.stopPropagation();
            onChange("");
            return;
          }
          onKeyDown?.(e);
        }}
        className="h-8 w-full rounded-md border border-control bg-field pl-8 pr-8 text-[13px] text-foreground placeholder:text-foreground-muted focus:border-control-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand [&::-webkit-search-cancel-button]:hidden"
      />
      {value ? (
        <button
          type="button"
          onClick={() => {
            onChange("");
            local.current?.focus();
          }}
          aria-label="Clear the search"
          className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-foreground-lighter hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      ) : (
        slashHint && (
          <kbd
            aria-hidden
            className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border px-1 font-mono text-[10.5px] leading-4 text-foreground-lighter"
          >
            /
          </kbd>
        )
      )}
    </div>
  );
}

/** Text with the searched part marked with a brand tint. */
function Marked({ text, search }: { text: string; search: string }) {
  const parts = matchParts(text, search);
  if (!parts) return <>{text}</>;
  return (
    <>
      {parts[0]}
      <mark className="rounded-[2px] bg-[color-mix(in_srgb,hsl(var(--brand-default))_22%,transparent)] text-inherit">
        {parts[1]}
      </mark>
      {parts[2]}
    </>
  );
}

// ---------------------------------------------------------------------------
// Groups menu
// ---------------------------------------------------------------------------

export interface MenuGroup {
  id: string;
  title: string;
  icon: LucideIcon;
  /** Its fields, for the second line: "Country, Region, City, Language". */
  fields: string;
  /** Greyed (every field in it is), with this reason on the second line. */
  off?: string | null;
  /** How many of its fields are filtered now (0 or missing: none). */
  count?: number;
}

export interface GroupMenuProps {
  groups: MenuGroup[];
  onPick: (id: string) => void;
  /** A line at the bottom (why some fields are greyed). */
  note?: string | null;
  /** In a bottom sheet: bigger rows. */
  sheet?: boolean;
}

/**
 * "+ Filter"'s menu: the groups, each with its icon, its fields (or why
 * it is greyed) on a second line, and how many of its fields are filtered.
 * Arrows, Home and End move between them; Enter or a click opens the group.
 */
export function GroupMenu({ groups, onPick, note, sheet = false }: GroupMenuProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    const all = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-field]") ?? [])];
    const at = all.indexOf(e.target as HTMLElement);
    const to =
      e.key === "ArrowDown"
        ? Math.min(at + 1, all.length - 1)
        : e.key === "ArrowUp"
          ? Math.max(at - 1, 0)
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? all.length - 1
              : null;
    if (to === null) return;
    e.preventDefault();
    all[to]?.focus();
  };

  return (
    <div className={cn("flex min-h-0 flex-col", sheet ? "flex-1" : "w-[264px] p-1")}>
      <div ref={listRef} className={sheet ? "px-2 pb-2" : undefined}>
        {groups.map((g) => {
          const Icon = g.icon;
          const off = !!g.off;
          return (
            <button
              key={g.id}
              type="button"
              data-field
              onKeyDown={onKey}
              aria-disabled={off || undefined}
              title={g.off ?? undefined}
              onClick={() => !off && onPick(g.id)}
              className={cn(
                "flex w-full items-start gap-2.5 rounded px-2 text-left outline-none transition-colors",
                sheet ? "py-2.5" : "py-[7px]",
                off
                  ? "cursor-default text-foreground-muted"
                  : "text-foreground hover:bg-overlay-hover",
                "focus-visible:bg-overlay-hover",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "grid h-[1.15rem] w-4 shrink-0 place-items-center text-foreground-lighter",
                  off && "opacity-60",
                )}
              >
                <Icon className={sheet ? "size-4" : "size-3.5"} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className={cn("leading-[1.15rem]", sheet ? "text-sm" : "text-[13px]")}>
                  {g.title}
                </span>
                <span
                  className={cn(
                    "truncate leading-[1.35] text-foreground-lighter",
                    sheet ? "text-xs" : "text-[11px]",
                  )}
                >
                  {g.off ?? g.fields}
                </span>
              </span>
              {!!g.count && (
                <span className="tabular flex h-[1.15rem] items-center gap-1 text-[11px] text-foreground-light">
                  {g.count}
                  <Check aria-hidden className="size-3.5 text-brand" />
                  <span className="sr-only">{g.count === 1 ? "filter" : "filters"}</span>
                </span>
              )}
            </button>
          );
        })}
      </div>
      {note && (
        <div
          className={cn(
            "mt-1 flex items-start gap-1.5 border-t text-foreground-lighter",
            sheet ? "px-4 pb-4 pt-2.5 text-xs" : "px-2 pb-1 pt-2 text-[11px] leading-[1.4]",
          )}
        >
          <Info aria-hidden className="mt-px size-3 shrink-0" />
          <span>{note}</span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// A group's tabs
// ---------------------------------------------------------------------------

export interface FieldTab {
  id: string;
  label: string;
  /** Greyed, with this reason (tooltip and screen readers). */
  off?: string | null;
  /** Usable, with this note in the tooltip ("Only 24–29 Nov"). */
  note?: string | null;
  /** How many values are ticked in its draft. */
  count: number;
}

export interface FieldTabsProps {
  tabs: FieldTab[];
  value: string;
  onChange: (id: string) => void;
  /** The tab's id and its panel's, for aria. */
  tabId: (id: string) => string;
  panelId: string;
  sheet?: boolean;
}

/**
 * One tab per field of a group, in one row that never changes size: every
 * tab keeps room on its right for its count (a small brand number at the top,
 * so ticking a value moves nothing), and when the tabs are wider than the
 * pop-up (seven tabs) the row scrolls sideways under faded edges with ‹ › buttons
 * over them. Arrows move between the tabs and open the one reached (a greyed
 * tab only takes focus); Home and End too.
 */
/** Scrolls the tabs row just enough to show a tab clear of the ‹ › buttons (28px). */
function reveal(strip: HTMLElement, tab: HTMLElement) {
  const edge = 28;
  const left = tab.offsetLeft - edge;
  const right = tab.offsetLeft + tab.offsetWidth + edge - strip.clientWidth;
  if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left);
  else if (right > strip.scrollLeft) strip.scrollLeft = right;
}

export function FieldTabs({
  tabs,
  value,
  onChange,
  tabId,
  panelId,
  sheet = false,
}: FieldTabsProps) {
  const stripRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = () => {
    const el = stripRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  };
  // The open tab in view when the pop-up opens (a chip for UTM term). Set
  // directly: the pop-up isn't placed yet, so scrollIntoView can miss.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on open only.
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const on = el.querySelector<HTMLElement>('[aria-selected="true"]');
    if (on) reveal(el, on);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const at = tabs.findIndex((t) => t.id === (e.currentTarget.dataset.tab as string));
    const to =
      e.key === "ArrowRight"
        ? (at + 1) % tabs.length
        : e.key === "ArrowLeft"
          ? (at - 1 + tabs.length) % tabs.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? tabs.length - 1
              : null;
    if (to === null) return;
    e.preventDefault();
    const next = tabs[to] as FieldTab;
    const button = stripRef.current?.querySelector<HTMLElement>(
      `[data-tab="${CSS.escape(next.id)}"]`,
    );
    if (button && stripRef.current) {
      button.focus({ preventScroll: true });
      reveal(stripRef.current, button);
    }
    if (!next.off) onChange(next.id);
  };

  const scrollBy = (by: number) => stripRef.current?.scrollBy({ left: by, behavior: "smooth" });
  const fade = cn("from-45% to-transparent", sheet ? "from-background" : "from-overlay");
  const nudge =
    "absolute inset-y-0 z-[1] flex w-7 items-center text-foreground-lighter hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand";

  return (
    <div className="relative shrink-0 border-b">
      <div
        ref={stripRef}
        role="tablist"
        aria-label="Fields"
        onScroll={measure}
        className={cn(
          "flex overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          sheet ? "px-2" : "px-1.5",
        )}
      >
        {tabs.map((t) => {
          const on = t.id === value;
          const off = !!t.off;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={tabId(t.id)}
              data-tab={t.id}
              aria-selected={on}
              aria-controls={on ? panelId : undefined}
              aria-disabled={off || undefined}
              tabIndex={on ? 0 : -1}
              title={t.off ?? t.note ?? undefined}
              onKeyDown={onKey}
              // A click never scrolls the row (the browser would, to show a
              // tab cut at the edge): the tabs stay where they were clicked.
              onMouseDown={(e) => {
                e.preventDefault();
                e.currentTarget.focus({ preventScroll: true });
              }}
              onClick={() => !off && onChange(t.id)}
              className={cn(
                "relative shrink-0 whitespace-nowrap pl-2.5 pr-[18px] outline-none transition-colors",
                "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand",
                sheet ? "h-10 text-sm" : "h-9 text-xs",
                on
                  ? "font-medium text-foreground"
                  : off
                    ? "cursor-default text-foreground-muted opacity-60"
                    : "text-foreground-light hover:text-foreground",
              )}
            >
              {/* As wide as its bold self, so opening a tab moves none after it. */}
              <span className="inline-grid">
                <span aria-hidden className="invisible col-start-1 row-start-1 font-medium">
                  {t.label}
                </span>
                <span className="col-start-1 row-start-1">{t.label}</span>
              </span>
              {off && <span className="sr-only">, {t.off}</span>}
              {t.count > 0 && (
                <span
                  className={cn(
                    "tabular absolute right-[5px] font-medium leading-none text-brand-600",
                    sheet ? "top-2 text-[11px]" : "top-[7px] text-[10px]",
                  )}
                >
                  {t.count}
                  <span className="sr-only"> ticked</span>
                </span>
              )}
              <span
                aria-hidden
                className={cn(
                  "absolute bottom-0 left-2.5 right-[18px] h-0.5 rounded-full",
                  on ? "bg-foreground" : "bg-transparent",
                )}
              />
            </button>
          );
        })}
      </div>
      {edges.left && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          onClick={() => scrollBy(-160)}
          className={cn(nudge, "left-0 justify-start bg-linear-to-r pl-1", fade)}
        >
          <ChevronLeft className="size-4" />
        </button>
      )}
      {edges.right && (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden
          onClick={() => scrollBy(160)}
          className={cn(nudge, "right-0 justify-end bg-linear-to-l pr-1", fade)}
        >
          <ChevronRight className="size-4" />
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Value picker
// ---------------------------------------------------------------------------

export interface PickerRow {
  /** The value the filter takes; null: can't be a filter. Empty: the rows with no value. */
  value: string | null;
  /** As shown: "United States", "Unknown". */
  name: string;
  /** A flag or other small mark before the name. */
  icon?: ReactNode;
  /** "18,956", or "—". */
  number: string;
}

export interface ValuePickerProps {
  /** The pop-up's title after "Filter by": "Locations", or "Event" for a group of one. */
  title: string;
  /** The group's tabs (FieldTabs), between the title and the open tab's panel. */
  tabs?: ReactNode;
  /** The panel under the tabs, for aria (`role="tabpanel"`): its id and its tab's id. */
  panel?: { id: string; tabId: string };
  /** The name column's heading: "Page". The number column's: "Visits". */
  nameHead: string;
  valueHead: string;
  draft: FilterDraft;
  onDraftChange: (draft: FilterDraft) => void;
  search: string;
  onSearchChange: (search: string) => void;
  /** "Search pages…". */
  placeholder: string;
  /** The ticked values, shown pinned on top whatever the search. */
  pinned: PickerRow[];
  /** The list (ticked values already left out by the page or not: they are skipped here). */
  rows: PickerRow[];
  loading: boolean;
  error?: unknown;
  onRetry: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  /** Why the list is empty ("No pages in this range."), or why it can't be had. */
  emptyText: string;
  /** A note over the list (the days it covers). */
  note?: string | null;
  changed: boolean;
  onApply: () => void;
  onCancel: () => void;
  /** Phone: a back arrow to the groups instead of the ✕, no Cancel. */
  sheet?: boolean;
  onBack?: () => void;
}

const MODES = [
  { value: "is" as const, label: "is" },
  { value: "not" as const, label: "is not" },
];

export function ValuePicker({
  title,
  tabs,
  panel,
  nameHead,
  valueHead,
  draft,
  onDraftChange,
  search,
  onSearchChange,
  placeholder,
  pinned,
  rows,
  loading,
  error,
  onRetry,
  hasMore,
  loadingMore,
  onLoadMore,
  emptyText,
  note,
  changed,
  onApply,
  onCancel,
  sheet = false,
  onBack,
}: ValuePickerProps) {
  const titleId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const ticked = useMemo(() => new Set(draft.values), [draft.values]);
  const rest = rows.filter((r) => r.value === null || !ticked.has(r.value));

  const toggle = (value: string) => onDraftChange(toggleValue(draft, value));

  // Near the bottom, ask for more. A new observer after each page, so a short
  // page that leaves the sentinel in view asks again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: rows.length re-arms it after each page.
  useEffect(() => {
    const root = scrollRef.current;
    const target = sentinelRef.current;
    if (!root || !target || !hasMore || loadingMore || loading || error) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadMore();
      },
      { root, rootMargin: "0px 0px 160px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, loading, error, onLoadMore, rows.length]);

  // A new search, or another tab (its own list), starts at the top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the search and the tab are the triggers.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [search, nameHead]);

  const rowsOf = (list: PickerRow[], on: boolean) =>
    list.map((r) => {
      const can = r.value !== null;
      return (
        <label
          key={r.value ?? `\u0000${r.name}`}
          title={can ? undefined : `${r.name} can't be a filter`}
          className={cn(
            "flex w-full items-center gap-2.5 rounded-[5px] px-2 text-left text-[13px] transition-colors",
            sheet ? "h-11 text-sm" : "h-[30px]",
            can
              ? "cursor-pointer text-foreground hover:bg-surface-200 has-[:focus-visible]:bg-surface-200 has-[:focus-visible]:outline-2 has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-brand"
              : "cursor-default text-foreground-muted",
          )}
        >
          <input
            type="checkbox"
            data-value
            className="sr-only"
            checked={on}
            disabled={!can}
            onChange={() => r.value !== null && toggle(r.value)}
          />
          <span
            aria-hidden
            className={cn(
              "grid size-4 shrink-0 place-items-center rounded border",
              on
                ? "border-foreground bg-foreground text-background"
                : "border-control bg-[color-mix(in_srgb,hsl(var(--foreground-default))_1%,transparent)]",
              !can && "opacity-50",
            )}
          >
            {on && <Check className="size-[11px]" strokeWidth={3} />}
          </span>
          <span className="flex min-w-0 flex-1 items-center gap-[7px]">
            {r.icon && <span className="shrink-0 text-sm leading-none">{r.icon}</span>}
            <span className="truncate">
              <Marked text={r.name} search={search} />
            </span>
          </span>
          <span className="tabular shrink-0 text-foreground-light">{r.number}</span>
        </label>
      );
    });

  const list = (
    <div
      ref={scrollRef}
      className={cn(
        "min-h-0 overflow-y-auto border-t px-1.5 pb-1.5 [scrollbar-width:thin]",
        sheet ? "flex-1 px-2" : "h-[318px]",
      )}
    >
      <div
        aria-hidden
        className="sticky top-0 z-[2] flex h-[30px] items-center justify-between bg-overlay pl-[34px] pr-2 text-[11px] font-medium uppercase tracking-[0.04em] text-foreground-lighter"
      >
        <span>{nameHead}</span>
        <span>{valueHead}</span>
      </div>
      {note && <p className="px-2 pb-1 text-[11px] text-foreground-lighter">{note}</p>}
      <fieldset aria-labelledby={panel?.tabId ?? titleId} className="m-0 min-w-0 border-0 p-0">
        {rowsOf(pinned, true)}
        {pinned.length > 0 && (rest.length > 0 || loading) && (
          <div aria-hidden className="mx-2 my-1 h-px bg-border" />
        )}
        {error !== undefined && error !== null && !rest.length ? (
          <div className="px-2 py-3">
            <Failed what="the values" error={error} onRetry={onRetry} className="text-xs" />
          </div>
        ) : loading ? (
          <div className="flex h-[30px] items-center gap-2 px-2 text-xs text-foreground-lighter">
            <Loader2 aria-hidden className="size-3.5 animate-spin" />
            Loading…
          </div>
        ) : (
          <>
            {rowsOf(rest, false)}
            {!rest.length && !pinned.length && (
              <p className="px-2 py-3 text-xs text-foreground-lighter">{emptyText}</p>
            )}
          </>
        )}
        {!loading && (hasMore || loadingMore) && (
          <div
            ref={sentinelRef}
            className="flex h-[30px] items-center gap-2 px-2 text-xs text-foreground-lighter"
          >
            <Loader2 aria-hidden className="size-3.5 animate-spin" />
            Loading more…
          </div>
        )}
        {error !== undefined && error !== null && rest.length > 0 && (
          <div className="px-2 py-2">
            <Failed what="the values" error={error} onRetry={onRetry} className="text-xs" />
          </div>
        )}
      </fieldset>
    </div>
  );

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
            Filter by {title}
          </h2>
        </div>
      ) : (
        <div className="flex items-center gap-2 pb-1 pl-3.5 pr-3 pt-3">
          <h2 id={titleId} className="flex-1 text-[15px] font-medium text-foreground">
            Filter by {title}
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
      {tabs}
      <div
        {...(panel && { role: "tabpanel", id: panel.id, "aria-labelledby": panel.tabId })}
        className={cn("flex min-h-0 flex-col", sheet && "flex-1", tabs && "pt-2.5")}
      >
        <div className={cn("flex items-center gap-2.5 pb-2", sheet ? "px-4" : "px-3.5")}>
          <OptionSelector
            options={MODES}
            value={draft.not ? "not" : "is"}
            onChange={(v) => onDraftChange({ ...draft, not: v === "not" })}
            label="Match"
            className="shrink-0"
          />
          <span className="ml-auto text-[11px] text-foreground-lighter">
            {draft.not ? "none of the ticked values" : "any of the ticked values"}
          </span>
        </div>
        <div className={cn("pb-2", sheet ? "px-4" : "px-3")}>
          <SearchBox
            value={search}
            onChange={onSearchChange}
            placeholder={placeholder}
            label={placeholder.replace("…", "")}
            slashHint={!sheet}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                scrollRef.current
                  ?.querySelector<HTMLElement>("input[data-value]:not(:disabled)")
                  ?.focus();
              }
            }}
          />
        </div>
        {list}
      </div>
      <div
        className={cn("flex items-center gap-2 border-t", sheet ? "px-4 pb-5 pt-3" : "px-3 py-2.5")}
      >
        <span className="tabular flex-1 text-xs text-foreground-light">
          {draft.values.length} selected
          {draft.values.length > 0 && (
            <>
              {" · "}
              <button
                type="button"
                onClick={() => onDraftChange({ ...draft, values: [] })}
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
          title={changed ? undefined : "Nothing changed yet"}
          onClick={onApply}
        >
          Apply
        </Button>
      </div>
    </div>
  );
}
