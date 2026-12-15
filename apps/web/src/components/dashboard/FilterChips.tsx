// The Filter row: what the page is filtered to, one chip per filter, under
// the page's header: "Page is /blog ✕", "Country is India or US ✕",
// "Device is not tablet ✕" (the field muted, the value bold, on a light brand
// tint). With an `editor` the row is always there and always at least 26px
// tall (a chip's height), so the first chip never moves what is under it:
// the chips, then a quiet dashed "+ Filter" button, then Clear all from two
// chips; with no filters a muted hint sits beside the button ("or click a
// row in any card"). Without an editor it is the chips alone, and nothing
// renders with none.
//
// "+ Filter" opens the editor's menu; picking an item there (a group of
// fields on the analytics page) turns the same pop-up into that item's
// pop-up. A chip's text is a button too (a deeper tint on hover, "Change
// filter" in a tooltip): it opens the editor's pop-up for its id (on the
// analytics page, its group's on its field's tab) under the chip. Phone (a
// window under 720px wide, as the Date range picker decides): both open as
// one bottom sheet, with a back arrow from a pop-up to the menu. What is inside comes from the editor (FilterMenu.tsx
// has the parts); this row only places and opens them. Escape, Cancel or a
// click outside closes with no change, and focus goes back to what opened it
// (+ Filter when its chip is gone).
//
// Each ✕ removes its filter. After a ✕, focus goes to the next chip's ✕ (or
// the one before); when the last chip goes, the page should move focus
// somewhere sensible itself. The row wraps on narrow widths; a long value is
// cut short with "…". How a chip reads is in lib/filter-chips.ts (tested).

import { Plus, X } from "lucide-react";
import {
  type ReactNode,
  type SyntheticEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  type ChipFilter,
  chipParts,
  filterText,
  removeLabel,
  showClearAll,
} from "../../lib/filter-chips.ts";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from "../../ui/supabase/src/components/shadcn/ui/drawer.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/popover.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/tooltip.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export type { ChipFilter } from "../../lib/filter-chips.ts";

/** What the row's pop-ups hold. */
export interface FilterEditor {
  /** Muted words beside "+ Filter" while there are no filters. */
  hint?: string;
  /** What a pop-up filters by, for its label and the sheet's title: "Locations". */
  label: (id: string) => string;
  /** "+ Filter"'s menu. `pick` opens the pop-up for that id in its place. */
  fields: (o: { pick: (id: string) => void; sheet: boolean }) => ReactNode;
  /**
   * The pop-up for an id: one picked in the menu, or a chip's. `close` after
   * Apply or Cancel; `back` (phone) goes back to the menu.
   */
  values: (o: { id: string; close: () => void; back?: () => void; sheet: boolean }) => ReactNode;
  /**
   * What the pop-ups stand on (the page's range and filters). When it
   * changes while one is open (Back, Forward), the pop-up closes: its draft
   * would be another view's.
   */
  scope?: string;
}

export interface FilterChipsProps {
  filters: ChipFilter[];
  /** A chip's ✕: remove the filter with this id. */
  onRemove: (id: string) => void;
  /** Clear all (shown from two chips). */
  onClearAll: () => void;
  /** "+ Filter" and the chips' pop-ups. */
  editor?: FilterEditor;
  /** Accessible label for the list. Default "Filters". */
  label?: string;
  className?: string;
}

/** The chip's tint: the brand colour, light, from the theme's token; deeper on hover and while open. */
const CHIP =
  "border-[color-mix(in_srgb,hsl(var(--brand-default))_35%,transparent)] bg-[color-mix(in_srgb,hsl(var(--brand-default))_12%,transparent)]";
const CHIP_HOT =
  "has-[[data-edit]:hover]:border-[color-mix(in_srgb,hsl(var(--brand-default))_55%,transparent)] has-[[data-edit]:hover]:bg-[color-mix(in_srgb,hsl(var(--brand-default))_20%,transparent)] has-[[data-edit][aria-expanded=true]]:border-[color-mix(in_srgb,hsl(var(--brand-default))_55%,transparent)] has-[[data-edit][aria-expanded=true]]:bg-[color-mix(in_srgb,hsl(var(--brand-default))_20%,transparent)] has-[[data-edit][aria-expanded=true]]:shadow-[0_0_0_1px_color-mix(in_srgb,hsl(var(--brand-default))_55%,transparent)]";

/**
 * Escape in a search box with text clears the search (the box does that
 * itself) and keeps the pop-up open.
 */
const keepForSearch = (e: KeyboardEvent) => {
  const t = e.target;
  if (t instanceof HTMLInputElement && t.type === "search" && t.value) e.preventDefault();
};

/** Focus the pop-up's search box (a field's values search), else its first item (the groups menu). */
const focusSearch = (root: HTMLElement | null) =>
  (
    root?.querySelector<HTMLElement>('input[type="search"]') ??
    root?.querySelector<HTMLElement>("[data-field]")
  )?.focus();

/** On open, the search box (or the menu's first item) gets focus rather than the first button (the ✕). */
const openOnSearch = (e: Event | SyntheticEvent) => {
  e.preventDefault();
  focusSearch(e.currentTarget as HTMLElement);
};

/** "+ Filter"'s place in `open`. */
const ADD = "\u0000add";

/** Under this window width the pop-ups open as a bottom sheet (the Date range picker's width). */
const PHONE_QUERY = "(max-width: 719px)";

function subscribePhone(onChange: () => void) {
  const media = window.matchMedia(PHONE_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

function useIsPhone() {
  return useSyncExternalStore(
    subscribePhone,
    () => window.matchMedia(PHONE_QUERY).matches,
    () => false,
  );
}

/** Which pop-up is open: from "+ Filter" or a chip, on the fields menu or a field. */
interface Open {
  at: string;
  field: string | null;
}

export function FilterChips({
  filters,
  onRemove,
  onClearAll,
  editor,
  label = "Filters",
  className,
}: FilterChipsProps) {
  const listRef = useRef<HTMLUListElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  /** The index of the chip just removed, to focus the one now in its place. */
  const removedAt = useRef<number | null>(null);
  const phone = useIsPhone();
  const [open, setOpen] = useState<Open | null>(null);
  /** What opened the sheet, for focus after it closes. */
  const opener = useRef<string>(ADD);
  if (open) opener.current = open.at;
  /** The open pop-up or sheet, to move focus inside it. */
  const contentRef = useRef<HTMLDivElement>(null);

  // The page's range or filters changed under an open pop-up (Back,
  // Forward): close it, so Apply can't put back another view's draft.
  const [scope, setScope] = useState(editor?.scope);
  if (scope !== editor?.scope) {
    setScope(editor?.scope);
    if (open) setOpen(null);
  }

  // Picking a field (or going back to the fields) swaps what is inside: the
  // focused row is gone, so focus goes to the new search box.
  const showing = open ? (open.field ?? ADD) : null;
  useLayoutEffect(() => {
    if (showing !== null) focusSearch(contentRef.current);
  }, [showing]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the filters change, after a ✕
  useLayoutEffect(() => {
    const at = removedAt.current;
    removedAt.current = null;
    if (at === null || !listRef.current) return;
    const buttons = listRef.current.querySelectorAll<HTMLButtonElement>("button[data-remove]");
    buttons[Math.min(at, buttons.length - 1)]?.focus();
  }, [filters]);

  if (filters.length === 0 && !editor) return null;

  const close = () => setOpen(null);
  /** Back to what opened the pop-up; "+ Filter" when that chip is gone. */
  const refocus = (at: string) => {
    requestAnimationFrame(() => {
      const chip =
        at === ADD
          ? null
          : listRef.current?.querySelector<HTMLElement>(`[data-edit="${CSS.escape(at)}"]`);
      (chip ?? addRef.current)?.focus();
    });
  };
  const back = () => setOpen((o) => (o ? { ...o, field: null } : o));
  const pick = (id: string) => setOpen((o) => ({ at: o?.at ?? ADD, field: id }));

  const inside = (o: Open, sheet: boolean) =>
    o.field === null
      ? editor?.fields({ pick, sheet })
      : editor?.values({ id: o.field, close, back: sheet ? back : undefined, sheet });

  /** A pop-up under its trigger (laptop and tablet); on a phone the trigger alone opens the sheet. */
  const popover = (at: string, trigger: ReactNode, tip?: string) =>
    !editor || phone ? (
      trigger
    ) : (
      <Popover
        open={open?.at === at}
        onOpenChange={(o) => setOpen(o ? { at, field: at === ADD ? null : at } : null)}
      >
        {tip ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>{trigger}</PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="bottom">{tip}</TooltipContent>
          </Tooltip>
        ) : (
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        )}
        <PopoverContent
          ref={open?.at === at ? contentRef : undefined}
          onOpenAutoFocus={openOnSearch}
          align="start"
          collisionPadding={16}
          onEscapeKeyDown={keepForSearch}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            refocus(at);
          }}
          aria-label={open?.field ? `Filter by ${editor.label(open.field)}` : "Add a filter"}
          className="w-auto max-w-[calc(100vw-32px)] overflow-hidden p-0"
        >
          {open?.at === at && inside(open, false)}
        </PopoverContent>
      </Popover>
    );

  const addButton = (
    <button
      ref={addRef}
      type="button"
      aria-haspopup="dialog"
      onClick={phone ? () => setOpen({ at: ADD, field: null }) : undefined}
      className={cn(
        "flex h-[26px] items-center gap-[5px] rounded-md border border-dashed border-control pl-[7px] pr-[9px] text-xs text-foreground-light transition-colors",
        "hover:border-solid hover:bg-surface-200 hover:text-foreground aria-expanded:border-solid aria-expanded:bg-surface-200 aria-expanded:text-foreground",
        "focus-visible:outline-2 focus-visible:outline-brand",
      )}
    >
      <Plus aria-hidden className="size-3.5" />
      Filter
    </button>
  );

  const row = (
    <ul
      ref={listRef}
      aria-label={label}
      className={cn(
        "m-0 flex min-h-[26px] min-w-0 list-none flex-wrap items-center gap-2 p-0",
        className,
      )}
    >
      {filters.map((f, i) => {
        const { field, verb, value } = chipParts(f);
        const text = (
          <span className="flex min-w-0 items-baseline gap-1 whitespace-nowrap">
            <span className="shrink-0 text-foreground-light">
              {verb ? `${field} ${verb}` : field}
            </span>
            <b className="min-w-0 max-w-[300px] truncate font-medium">
              <bdi>{value}</bdi>
            </b>
          </span>
        );
        const edit = editor && (
          <button
            type="button"
            data-edit={f.id}
            aria-label={`Change filter: ${filterText(f)}`}
            aria-haspopup="dialog"
            onClick={phone ? () => setOpen({ at: f.id, field: f.id }) : undefined}
            className="flex h-full min-w-0 items-center self-stretch rounded-l-[5px] pl-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-brand"
          >
            {text}
          </button>
        );
        return (
          <li
            key={f.id}
            title={editor ? undefined : filterText(f)}
            className={cn(
              "flex h-[26px] min-w-0 max-w-full items-center gap-1 rounded-md border pr-0.5 text-xs text-foreground transition-colors",
              CHIP,
              editor ? CHIP_HOT : "pl-2",
            )}
          >
            {edit ? popover(f.id, edit, "Change filter") : text}
            <button
              type="button"
              data-remove
              aria-label={removeLabel(f)}
              title={removeLabel(f)}
              onClick={() => {
                removedAt.current = i;
                onRemove(f.id);
              }}
              className="flex size-5 shrink-0 items-center justify-center rounded text-foreground-lighter transition-colors hover:bg-surface-300 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
            >
              <X aria-hidden className="size-3.5" />
            </button>
          </li>
        );
      })}
      {editor && <li className="flex">{popover(ADD, addButton)}</li>}
      {editor?.hint && filters.length === 0 && (
        <li className="text-xs text-foreground-lighter">{editor.hint}</li>
      )}
      {showClearAll(filters.length) && (
        <li className="flex">
          <button
            type="button"
            onClick={onClearAll}
            className="h-[26px] rounded-sm px-1 text-xs text-foreground-light underline decoration-foreground-muted underline-offset-2 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
          >
            Clear all
          </button>
        </li>
      )}
    </ul>
  );

  if (!editor || !phone) return <TooltipProvider delayDuration={300}>{row}</TooltipProvider>;

  // Phone: one bottom sheet for the fields and a field's values.
  return (
    <>
      {row}
      <Drawer open={!!open} onOpenChange={(o) => !o && close()} autoFocus>
        <DrawerContent
          ref={contentRef}
          onOpenAutoFocus={openOnSearch}
          onEscapeKeyDown={keepForSearch}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            refocus(opener.current);
          }}
          className={cn("flex flex-col outline-none", open?.field ? "h-[85vh]" : "max-h-[85vh]")}
        >
          <DrawerTitle
            className={open?.field ? "sr-only" : "px-4 pb-2 pt-3.5 text-base font-medium"}
          >
            {open?.field ? `Filter by ${editor.label(open.field)}` : "Add a filter"}
          </DrawerTitle>
          <DrawerDescription className="sr-only">
            {open?.field
              ? "Tick values, pick is or is not, then Apply."
              : "Pick what to filter by."}
          </DrawerDescription>
          {open && inside(open, true)}
        </DrawerContent>
      </Drawer>
    </>
  );
}
