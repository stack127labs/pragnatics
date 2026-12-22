// The Full list: its columns, which show by default, a row's values and how its sort goes to the API.

import { duration, type TopRow } from "../analytics.ts";
import type { FullListColumn, FullListSort } from "../full-list.ts";
import { type ListValue, VALUE_LABEL } from "./rows.ts";

// ---------------------------------------------------------------------------
// Full list
// ---------------------------------------------------------------------------

const percent = (v: number) => `${Number(v.toFixed(1))}%`;

/** Every column a Full list may have, in order. Ids are the API's row fields (and sort names). */
const ALL_COLUMNS: (FullListColumn & { only?: string[] })[] = [
  { id: "visitors", label: "Visitors" },
  { id: "visits", label: "Visits" },
  { id: "pageviews", label: "Views" },
  { id: "entries", label: "Entries", only: ["page"] },
  { id: "exits", label: "Exits", only: ["page"] },
  { id: "events", label: "Events", only: ["event"] },
  { id: "bounceRate", label: "Bounce rate", shortLabel: "Bounce", format: percent },
  { id: "avgVisitDuration", label: "Visit duration", shortLabel: "Duration", format: duration },
  { id: "engagementRate", label: "Engagement rate", shortLabel: "Engaged", format: percent },
];

const hasNumber = (row: TopRow, id: string) =>
  typeof (row as unknown as Record<string, unknown>)[id] === "number";

/**
 * The Full list's columns for a breakdown: the main one first (the card's
 * number), then each other number. Once rows are loaded, a column no row has
 * a number in is left out (Umami gives no bounce rate for pages, a totals
 * country breakdown no events).
 */
export function fullColumns(by: string, main: ListValue, rows: TopRow[]): FullListColumn[] {
  const fits = ALL_COLUMNS.filter((c) => !c.only || c.only.includes(by));
  const first = fits.find((c) => c.id === main) ?? { id: main, label: VALUE_LABEL[main] };
  const rest = fits.filter(
    (c) => c.id !== main && (!rows.length || rows.some((r) => hasNumber(r, c.id))),
  );
  return [first, ...rest].map(({ only: _, ...c }) => ({
    ...c,
    main: c.id === main ? true : undefined,
  }));
}

/** How many columns show before the person picks more: the name needs the rest of 720px. */
export const SHOWN_COLUMNS = 4;

/** The columns hidden until the person shows them (Columns menu): all after the first four. */
export const defaultHidden = (columns: FullListColumn[]) =>
  columns.slice(SHOWN_COLUMNS).map((c) => c.id);

/** A Full list row's values, by column id. */
export function rowValues(row: TopRow, columns: FullListColumn[]) {
  const record = row as unknown as Record<string, unknown>;
  return Object.fromEntries(
    columns.map((c) => {
      const v = record[c.id];
      return [c.id, typeof v === "number" ? v : null];
    }),
  );
}

/**
 * The sort the API gets: `sort` is a row field or `value` (the name),
 * nulls last either way. The list's own order is its number, biggest first
 * (metricOrder), sent the same way, so the header shows what was asked.
 */
export function apiSort(sort: FullListSort): { sort: string; dir: "asc" | "desc" } {
  return { sort: sort.by === "name" ? "value" : sort.by, dir: sort.dir };
}
