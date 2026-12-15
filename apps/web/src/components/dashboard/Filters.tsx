// Filters: a page's whole Filter row, for any page. The chips, a dashed
// "+ Filter" with a menu of the page's groups of fields, and a group's pop-up
// with one tab per field: is / is not, a search, checkbox rows loaded from
// the page (more as you scroll), and one Apply for every changed tab. Built
// from FilterChips.tsx (the row, the popover or phone sheet, focus) and
// FilterMenu.tsx (the menu, the tabs, the value picker); the rules are in
// lib/filters.ts (tested).
//
// A page plugs in with:
// - `groups`: its fields in groups ({ id, title, icon, fields: [{ id, label,
//   what }] }). A group of one field has no tabs.
// - `filters`: the filters now ({ field, values, not }), from its address.
// - `values(field)`: how a field's list loads: a cache `key` (the page's view)
//   and `load({ search, offset, signal })` giving one page of rows ({ value,
//   name, icon, number }) with `more`; or `{ wait: true }` / `{ error, onRetry }`
//   while it can't ask yet. Plus the number column's `numberLabel`.
// - `onApply(changes)`: every changed field of the group at once (no values:
//   remove that filter), so the page makes one address change. `onRemove`
//   and `onClearAll` for the chips.
// - Optional: `fieldState(field, active)` to grey a field with a reason (or
//   note its days), against the filters now and, inside a pop-up, the other
//   tabs' drafts; `describe(field, value)` for a value's name and icon on the
//   chips and the ticked rows; `note` under the menu when anything is greyed;
//   `hint` beside "+ Filter" with no filters; `scope` (closes an open pop-up
//   when it changes: Back, Forward); `aside` on the row's right (the period
//   line); `lead` before the chips (a control of a fixed width: Search
//   Console's search type).
//
// Everything about the look, keys and focus is the analytics page's (see
// docs/brand-and-design.md, Filters).

import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import type { LucideIcon } from "lucide-react";
import { type ReactNode, useCallback, useId, useMemo, useRef, useState } from "react";
import { useSettled } from "../../hooks/use-settled.ts";
import {
  anyLimited,
  chipsOf,
  type Drafts,
  defaultTab,
  draftChanges,
  draftedFields,
  draftOf,
  type FieldState,
  type Filter,
  type FilterDraft,
  groupState,
  nextOffset,
  USABLE,
} from "../../lib/filters.ts";
import { nextPageState } from "../../lib/full-list.ts";
import { valueText } from "../../lib/top-list.ts";
import { type ChipFilter, FilterChips, type FilterEditor } from "./FilterChips.tsx";
import { FieldTabs, GroupMenu, type PickerRow, ValuePicker } from "./FilterMenu.tsx";

export type { FieldState, Filter } from "../../lib/filters.ts";

/** A custom group in "+ Filter" (such as Performance threshold rules) with its own chips and pop-up. */
export interface CustomFilterGroup {
  id: string;
  title: string;
  icon: LucideIcon;
  /** Second line in "+ Filter"'s menu. */
  fields: string;
  /** Greyed reason, when unavailable. */
  off?: string | null;
  /** Active chips in the Filter row (clicking one opens this group's pop-up). */
  chips: ChipFilter[];
  /** Remove one chip by its chip id. */
  onRemove: (chipId: string) => void;
  /** Renders the pop-up body inside FilterChips' popover or phone bottom sheet. */
  render: (o: { close: () => void; back?: () => void; sheet: boolean }) => ReactNode;
}

/** A field a page can filter by. */
export interface FilterField<F extends string = string> {
  id: F;
  /** "Country": its chip, its tab, the list's name column. */
  label: string;
  /** Plural, in a sentence: "countries" ("Search countries…", "No countries in this range."). Default: the label in lower case. */
  what?: string;
}

/** A row of "+ Filter"'s menu, and one pop-up with a tab per field. */
export interface FilterGroup<F extends string = string> {
  id: string;
  /** "Locations": the menu row and "Filter by Locations". */
  title: string;
  icon: LucideIcon;
  fields: FilterField<F>[];
}

/** One value in a field's list. */
export interface ValueRow {
  /**
   * The value the filter takes; null: it can't be a filter. An empty value
   * is a value (the analytics page's rows with none: Unknown, "(none)").
   */
  value: string | null;
  /** As shown. Default: `describe`'s name for a value, "Unknown" for null. */
  name?: string;
  /** A flag or other mark before the name. Default: `describe`'s icon. */
  icon?: ReactNode;
  /** The number the list is ranked by (biggest first); null: none. */
  number: number | null;
  /** The real number is at least this: "≥" before it (Bing's top 100 pages). */
  atLeast?: boolean;
}

/** One page of a field's list. */
export interface ValuePage {
  rows: ValueRow[];
  /** More rows after these. */
  more: boolean;
  /** A note over the list (the first page's): what it leaves out. */
  note?: string | null;
  /** Instead of "No … in this range." (the first page's): why there are none. */
  empty?: string;
}

/** How a field's list loads, or why it can't yet. */
export type ValueSource = {
  /** The number column's heading: "Visitors". */
  numberLabel: string;
} & (
  | {
      /** What the list stands on besides the field and the search (the page's view): its cache key. */
      key: readonly unknown[];
      /** One page from `offset` (the rows loaded so far). */
      load: (q: { search: string; offset: number; signal: AbortSignal }) => Promise<ValuePage>;
    }
  /** Not yet: shows Loading…. */
  | { wait: true }
  /** Can't: shows the error with Retry. */
  | { error: unknown; onRetry: () => void }
);

export interface FiltersProps<F extends string> {
  groups: FilterGroup<F>[];
  /** The filters now, in the chips' order. */
  filters: Filter<F>[];
  /** A field's list of values. */
  values: (field: F) => ValueSource;
  /** One Apply: each changed field with its new values (none: remove it). */
  onApply: (changes: Filter<F>[]) => void;
  /** A chip's ✕. */
  onRemove: (field: F) => void;
  /** Clear all (from two chips). */
  onClearAll: () => void;
  /**
   * Whether a field can be picked with these fields filtered (`active`: the
   * filters now, or inside a pop-up with its drafts in place). Default: all.
   */
  fieldState?: (field: F, active: F[]) => FieldState;
  /** A value's name and mark, for the chips and the ticked rows. Default: the value. */
  describe?: (field: F, value: string) => { name: string; icon?: ReactNode };
  /** A row's number. Default: Top list's ("18,956", 1M and up short). */
  formatNumber?: (n: number) => string;
  /** Under the menu when any field is greyed or noted: why. */
  note?: string | null;
  /** Muted words beside "+ Filter" while there are no filters. */
  hint?: string;
  /** What the pop-ups stand on (the range and filters): a change closes an open one. */
  scope?: string;
  /**
   * On the row's right in a box of a fixed width (24rem), so it never moves
   * "+ Filter" or the chips; under the row on a page narrower than 56rem (a
   * container query: put the page in an `@container`). A string is the muted
   * one-line period line, cut short with its whole text in its tooltip. Null
   * keeps the box empty.
   */
  aside?: ReactNode;
  /**
   * Before the chips and "+ Filter", on the row's left: a control of a fixed
   * width (Search Console's search type), so "+ Filter" never moves.
   */
  lead?: ReactNode;
  /** Extra non-dimension groups in "+ Filter" (e.g. Performance rules). */
  customGroups?: CustomFilterGroup[];
}

/** A group's id in the pop-up host, apart from the fields' ids (the chips'). */
const GROUP = "\u0001";

const plain = (_: string, value: string) => ({ name: value });

export function Filters<F extends string>(props: FiltersProps<F>) {
  const {
    groups,
    filters,
    fieldState,
    describe = plain,
    note,
    hint,
    scope,
    aside,
    lead,
    customGroups = [],
  } = props;
  const customGroupOf = (id: string) =>
    id.startsWith(GROUP)
      ? customGroups.find((g) => GROUP + g.id === id)
      : customGroups.find((g) => g.chips.some((c) => c.id === id));
  const groupOf = (id: string) =>
    id.startsWith(GROUP)
      ? groups.find((g) => GROUP + g.id === id)
      : groups.find((g) => g.fields.some((f) => f.id === id));
  const fieldOf = (id: F) => groups.flatMap((g) => g.fields).find((f) => f.id === id);

  /** Each field's state with these fields filtered. */
  const statesFor = (active: F[]) =>
    Object.fromEntries(
      groups.flatMap((g) => g.fields).map((f) => [f.id, fieldState?.(f.id, active) ?? USABLE]),
    ) as Record<F, FieldState>;
  const active = filters.map((f) => f.field);

  const editor: FilterEditor = {
    hint,
    scope,
    label: (id) => customGroupOf(id)?.title ?? groupOf(id)?.title ?? id,
    fields: ({ pick, sheet }) => {
      const states = statesFor(active);
      const menu = [
        ...groups.map((g) => {
          const ids = g.fields.map((f) => f.id);
          return {
            id: GROUP + g.id,
            title: g.title,
            icon: g.icon,
            fields: g.fields.map((f) => f.label).join(", "),
            ...groupState(ids, states, filters),
          };
        }),
        ...customGroups.map((g) => ({
          id: GROUP + g.id,
          title: g.title,
          icon: g.icon,
          fields: g.fields,
          off: g.off ?? null,
          count: g.chips.length,
        })),
      ];
      return (
        <GroupMenu
          groups={menu}
          onPick={pick}
          sheet={sheet}
          note={anyLimited(states) ? note : null}
        />
      );
    },
    // A group picked in the menu opens on its default tab; a chip on its field's.
    values: ({ id, close, back, sheet }) => {
      const custom = customGroupOf(id);
      if (custom) return custom.render({ close, back, sheet });
      const group = groupOf(id);
      if (!group) return null;
      const start = id.startsWith(GROUP)
        ? defaultTab(
            group.fields.map((f) => f.id),
            statesFor(active),
            filters,
          )
        : (id as F);
      return (
        <GroupValues
          {...props}
          describe={describe}
          group={group}
          start={start}
          statesFor={statesFor}
          sheet={sheet}
          onBack={back}
          onClose={close}
          onApplyDrafts={(drafts) => {
            close();
            props.onApply(draftChanges(filters, drafts));
          }}
        />
      );
    },
  };

  const allChips = [
    ...chipsOf(
      filters,
      (f) => fieldOf(f)?.label ?? f,
      (f, v) => describe(f, v).name,
    ),
    ...customGroups.flatMap((g) => g.chips),
  ];

  const chips = (
    <FilterChips
      filters={allChips}
      onRemove={(id) => {
        const custom = customGroupOf(id);
        if (custom) custom.onRemove(id);
        else props.onRemove(id as F);
      }}
      onClearAll={props.onClearAll}
      editor={editor}
    />
  );
  // The lead keeps its own width; the chips wrap beside it.
  const row = lead ? (
    <div className="flex min-w-0 items-start gap-2">
      <div className="flex shrink-0">{lead}</div>
      <div className="min-w-0 flex-1">{chips}</div>
    </div>
  ) : (
    chips
  );
  if (aside === undefined) return row;
  return (
    <div className="grid grid-cols-1 items-start gap-x-6 gap-y-1 @min-[56rem]:grid-cols-[minmax(0,1fr)_24rem]">
      {row}
      {typeof aside === "string" ? (
        <p
          title={aside}
          className="m-0 min-w-0 truncate text-right text-xs leading-[26px] text-foreground-lighter"
        >
          {aside}
        </p>
      ) : (
        aside
      )}
    </div>
  );
}

type Inner<F extends string> = FiltersProps<F> & {
  describe: NonNullable<FiltersProps<F>["describe"]>;
  sheet: boolean;
  onBack?: () => void;
  onClose: () => void;
};

/**
 * A group's pop-up: its tabs, a draft and a search per tab (kept while
 * switching), and one Apply for every changed field. Mounted on open.
 */
function GroupValues<F extends string>({
  group,
  start,
  statesFor,
  onApplyDrafts,
  ...props
}: Inner<F> & {
  group: FilterGroup<F>;
  start: F;
  statesFor: (active: F[]) => Record<F, FieldState>;
  onApplyDrafts: (drafts: Drafts<F>) => void;
}) {
  const { filters } = props;
  const [tab, setTab] = useState(start);
  const [drafts, setDrafts] = useState<Drafts<F>>({});
  const [texts, setTexts] = useState<Partial<Record<F, string>>>({});
  const draft = drafts[tab] ?? draftOf(filters, tab);
  const ids = useId();
  const tabId = (f: string) => `${ids}-${f}`;
  const field = group.fields.find((f) => f.id === tab) ?? (group.fields[0] as FilterField<F>);

  // Greyed against the drafts too: a field ticked in another tab counts.
  const states = statesFor(draftedFields(filters, drafts));
  const single = group.fields.length === 1;
  const tabs = single ? undefined : (
    <FieldTabs
      tabs={group.fields.map((f) => ({
        id: f.id,
        label: f.label,
        // The open tab and a tab with values stay usable.
        off: f.id === tab ? null : states[f.id].off,
        note: states[f.id].note,
        count: (drafts[f.id] ?? draftOf(filters, f.id)).values.length,
      }))}
      value={tab}
      onChange={(id) => setTab(id as F)}
      tabId={tabId}
      panelId={`${ids}-panel`}
      sheet={props.sheet}
    />
  );

  return (
    <FieldValues
      // Not keyed by tab: the tabs row stays mounted, so it never scrolls back.
      {...props}
      field={field}
      title={single ? field.label : group.title}
      tabs={tabs}
      panel={single ? undefined : { id: `${ids}-panel`, tabId: tabId(tab) }}
      draft={draft}
      onDraftChange={(d) => setDrafts((all) => ({ ...all, [tab]: d }))}
      text={texts[tab] ?? ""}
      onTextChange={(t) => setTexts((all) => ({ ...all, [tab]: t }))}
      changed={draftChanges(filters, drafts).length > 0}
      onApply={() => onApplyDrafts(drafts)}
    />
  );
}

/** One tab of a group's pop-up: its list and rows, with the draft and search from the group. */
function FieldValues<F extends string>({
  values,
  describe,
  formatNumber = valueText,
  field: def,
  title,
  tabs,
  panel,
  draft,
  onDraftChange,
  text,
  onTextChange,
  changed,
  sheet,
  onBack,
  onClose,
  onApply,
}: Inner<F> & {
  field: FilterField<F>;
  title: string;
  tabs?: ReactNode;
  panel?: { id: string; tabId: string };
  draft: FilterDraft;
  onDraftChange: (draft: FilterDraft) => void;
  text: string;
  onTextChange: (text: string) => void;
  changed: boolean;
  onApply: () => void;
}) {
  const field = def.id;
  const what = def.what ?? def.label.toLowerCase();
  // A tab's search waits for a pause in typing; another tab's search is used at once.
  const settled = useSettled(`${field}\u0000${text.trim()}`);
  const query = settled.startsWith(`${field}\u0000`)
    ? settled.slice(field.length + 1)
    : text.trim();

  const source = values(field);
  const ready = "load" in source ? source : null;
  const list = useInfiniteQuery({
    queryKey: ["filter-values", field, query, ...(ready?.key ?? [])],
    queryFn: ({ pageParam, signal }) =>
      (ready as NonNullable<typeof ready>).load({ search: query, offset: pageParam, signal }),
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.more ? nextOffset(all) : undefined),
    enabled: !!ready,
    // A new search keeps the rows until the new ones come, but only the same
    // field's: another tab's rows must never be tickable here.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === field ? keepPreviousData(prev) : undefined,
  });

  const loaded = useMemo(() => (list.data?.pages ?? []).flatMap((p) => p.rows), [list.data]);
  // Every number seen while open, so a ticked value keeps its number when a
  // search leaves it out of the list (the view can't change meanwhile: the
  // pop-up closes). Per field, as the tabs share this component.
  const seen = useRef(new Map<string, Pick<ValueRow, "number" | "atLeast">>());
  const numbers = useMemo(() => {
    for (const r of loaded)
      if (r.value !== null)
        seen.current.set(`${field}\u0000${r.value}`, { number: r.number, atLeast: r.atLeast });
    return seen.current;
  }, [loaded, field]);

  // A list of names only (page groups on the search and ad pages): no number column, no "—".
  const namesOnly = "numberLabel" in source && source.numberLabel === "";
  const row = useCallback(
    (r: ValueRow): PickerRow => {
      const d = r.value !== null ? describe(field, r.value) : null;
      return {
        value: r.value,
        name: r.name ?? d?.name ?? "Unknown",
        icon: r.icon ?? d?.icon,
        number: namesOnly
          ? ""
          : typeof r.number === "number"
            ? `${r.atLeast ? "≥" : ""}${formatNumber(r.number)}`
            : "—",
      };
    },
    [field, describe, formatNumber, namesOnly],
  );
  const pinned = draft.values.map((v) => ({
    ...row({ value: v, number: null, ...numbers.get(`${field}\u0000${v}`) }),
    value: v,
  }));
  const rows = loaded.map(row);

  const more = nextPageState(list);
  const first = list.data?.pages[0];
  const blocked = "error" in source ? source : null;

  return (
    <ValuePicker
      title={title}
      tabs={tabs}
      panel={panel}
      nameHead={def.label}
      valueHead={source.numberLabel}
      draft={draft}
      onDraftChange={onDraftChange}
      search={text}
      onSearchChange={onTextChange}
      placeholder={`Search ${what}…`}
      pinned={pinned}
      rows={rows}
      loading={ready ? list.isPending : !blocked}
      error={blocked ? blocked.error : list.isError && !list.data ? list.error : more.moreError}
      onRetry={
        blocked ? blocked.onRetry : () => void (list.data ? list.fetchNextPage() : list.refetch())
      }
      hasMore={more.hasMore && !more.moreError}
      loadingMore={more.loadingMore}
      onLoadMore={() => void list.fetchNextPage()}
      emptyText={
        first?.empty ?? (query ? `No ${what} match “${query}”.` : `No ${what} in this range.`)
      }
      note={first?.note}
      changed={changed}
      onApply={onApply}
      onCancel={onClose}
      sheet={sheet}
      onBack={onBack}
    />
  );
}
