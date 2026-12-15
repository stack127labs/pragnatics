// The plain rules of the Filters component (components/dashboard/Filters.tsx),
// for any page: a filter, a pop-up's drafts and what Apply changes, the
// groups menu's counts and greying, the tab a pop-up opens on, the chips'
// text and the search highlight. Generic over the page's field id (a string
// union such as "page" | "country"). No React here, so it is easy to test.

import type { ChipFilter } from "./filter-chips.ts";

/** One filter: a field with one or more values; several values match any of them. */
export interface Filter<F extends string = string> {
  field: F;
  /** One or more, each once. */
  values: string[];
  /** True for "is not": none of the values. */
  not?: boolean;
}

/**
 * Whether a field can be filtered now. `off`: greyed, with this reason.
 * `note`: usable, with this said in its tooltip ("Only 24–29 Nov").
 */
export interface FieldState {
  off: string | null;
  note: string | null;
}

export const USABLE: FieldState = { off: null, note: null };

/** A pop-up tab's choice before Apply. */
export interface FilterDraft {
  not: boolean;
  values: string[];
}

/** A group pop-up's drafts: one per tab touched (a tab not touched keeps its filter). */
export type Drafts<F extends string = string> = Partial<Record<F, FilterDraft>>;

/** The draft a tab opens with: the field's filter now, or nothing ticked ("is"). */
export const draftOf = <F extends string>(filters: Filter<F>[], field: F): FilterDraft => {
  const f = filters.find((x) => x.field === field);
  return { not: !!f?.not, values: f ? [...f.values] : [] };
};

/** Whether Apply would change this field. "is" and "is not" with nothing ticked are the same: no filter. */
export function draftChanged<F extends string>(
  filters: Filter<F>[],
  field: F,
  draft: FilterDraft,
): boolean {
  const now = draftOf(filters, field);
  if (!now.values.length && !draft.values.length) return false;
  if (now.not !== draft.not) return true;
  const a = new Set(now.values);
  return a.size !== new Set(draft.values).size || draft.values.some((v) => !a.has(v));
}

/** A value ticked or unticked; a newly ticked value goes last. */
export const toggleValue = (draft: FilterDraft, value: string): FilterDraft => ({
  ...draft,
  values: draft.values.includes(value)
    ? draft.values.filter((v) => v !== value)
    : [...draft.values, value],
});

/** The fields whose draft differs from their filter now, in the order they were touched. */
export const changedFields = <F extends string>(filters: Filter<F>[], drafts: Drafts<F>): F[] =>
  (Object.keys(drafts) as F[]).filter((f) => draftChanged(filters, f, drafts[f] as FilterDraft));

/**
 * What one Apply changes: each changed field with its new values (none:
 * remove that field's filter). This is what Filters' `onApply` gets.
 */
export const draftChanges = <F extends string>(
  filters: Filter<F>[],
  drafts: Drafts<F>,
): Filter<F>[] =>
  changedFields(filters, drafts).map((field) => {
    const d = drafts[field] as FilterDraft;
    return { field, values: d.values, ...(d.not ? { not: true } : {}) };
  });

/**
 * The filters with these changes made: a changed field keeps its place, a new
 * one goes last, one with no values goes. Repeated values are dropped; an
 * empty value is kept (the rows with no value, Unknown or "(none)"). A page with its own order (the analytics page's address keys)
 * applies the changes its own way.
 */
export function applyChanges<F extends string>(
  filters: Filter<F>[],
  changes: Filter<F>[],
): Filter<F>[] {
  let next = filters;
  for (const c of changes) {
    const values = [...new Set(c.values)];
    const f: Filter<F> = { field: c.field, values, ...(c.not ? { not: true } : {}) };
    const at = next.findIndex((x) => x.field === c.field);
    if (!values.length) next = next.filter((x) => x.field !== c.field);
    else if (at < 0) next = [...next, f];
    else next = next.map((x, i) => (i === at ? f : x));
  }
  return next;
}

/**
 * The fields a pop-up's tabs are greyed against: the filters now with each
 * draft in place (a field ticked in another tab counts, one emptied
 * doesn't), so a tab that can't go with them is off.
 */
export const draftedFields = <F extends string>(filters: Filter<F>[], drafts: Drafts<F>): F[] =>
  applyChanges(filters, draftChanges(filters, drafts)).map((f) => f.field);

/**
 * A group in the menu: greyed only when every field in it is, with the first
 * field's reason (each tab in its pop-up says its own); `count` is how many
 * of its fields are filtered now.
 */
export function groupState<F extends string>(
  fields: F[],
  states: Partial<Record<F, FieldState>>,
  filters: Filter<F>[],
): { off: string | null; count: number } {
  const offs = fields.map((f) => states[f]?.off ?? null);
  return {
    off: offs.every(Boolean) ? (offs[0] ?? null) : null,
    count: filters.filter((f) => fields.includes(f.field)).length,
  };
}

/**
 * The tab a group's pop-up opens on: the first field filtered now, else the
 * first that isn't greyed, else the first.
 */
export function defaultTab<F extends string>(
  fields: F[],
  states: Partial<Record<F, FieldState>>,
  filters: Filter<F>[],
): F {
  return (
    fields.find((f) => filters.some((x) => x.field === f)) ??
    fields.find((f) => !states[f]?.off) ??
    (fields[0] as F)
  );
}

/** Whether any field is greyed or limited: the menu's note then shows. */
export const anyLimited = (states: Partial<Record<string, FieldState>>) =>
  Object.values(states).some((s) => !!s && (!!s.off || !!s.note));

/**
 * One chip per filter: its field's label and each value as the page names it
 * ("Country is United States or India"). The id is the field, so a chip's ✕
 * and its pop-up find the filter.
 */
export function chipsOf<F extends string>(
  filters: Filter<F>[],
  label: (field: F) => string,
  name: (field: F, value: string) => string,
): ChipFilter[] {
  return filters.map((f) => ({
    id: f.field,
    field: label(f.field),
    values: f.values.map((v) => name(f.field, v)),
    ...(f.not ? { not: true } : {}),
  }));
}

/** A value's text cut around the search, for its highlight: ["/shop/trail-", "shoe", "-sizes"]. */
export function matchParts(text: string, search: string): [string, string, string] | null {
  const q = search.trim().toLowerCase();
  if (!q) return null;
  const at = text.toLowerCase().indexOf(q);
  if (at < 0) return null;
  return [text.slice(0, at), text.slice(at, at + q.length), text.slice(at + q.length)];
}

/** The offset of the next page of a list: the rows loaded so far. */
export const nextOffset = (pages: { rows: unknown[] }[]) =>
  pages.reduce((n, p) => n + p.rows.length, 0);
