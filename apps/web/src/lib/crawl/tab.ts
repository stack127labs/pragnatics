// The Crawl tab's view in the address, and the day and time texts its tiles, tables and notes share.
import type { AnalyticsSearch } from "../analytics-search.ts";
import { dayLabel, spanLabel } from "../date-range.ts";

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------

/** The connector page's tabs. Overview is the default and stays out of the address. */
export type ConnectorView = "overview" | "crawl";

export const viewOf = (s: Pick<AnalyticsSearch, "view">): ConnectorView =>
  s.view === "crawl" ? "crawl" : "overview";

/** The address with this tab: `?view=crawl`, Overview left out. Everything else stays. */
export function withView<S extends AnalyticsSearch>(s: S, view: ConnectorView): S {
  const next = { ...s };
  if (view === "crawl") next.view = "crawl";
  else delete next.view;
  return next;
}

/** Why Search Console's Crawl tab greys the range controls. */
export const NOT_A_RANGE = "Crawl data is the newest check, not a range";

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/** The UTC day of a time the API gives ("2026-11-30T11:45:00.000Z" → "2026-11-30"). */
export const isoDay = (iso: string) => iso.slice(0, 10);

/** "30 Nov" in `year`, "12 Feb 2025" in another year. */
export function shortDay(day: string, year: string): string {
  return day.slice(0, 4) === year ? spanLabel(day, day, { year: false }) : dayLabel(day);
}

/** "29 Nov 10:46" (UTC): when a search engine last read something. */
export function dayTime(iso: string, year: string): string {
  return `${shortDay(isoDay(iso), year)} ${iso.slice(11, 16)}`;
}

/** A time as a number for a list column (ms since 1970), or null. */
export const timeValue = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** A list column's date from `timeValue`: "30 Nov" (UTC) in `year`. */
export const timeDay = (year: string) => (ms: number) =>
  shortDay(new Date(ms).toISOString().slice(0, 10), year);

/** "26 and 27 Oct 2026", "3, 4 and 9 Oct 2026": days as people say them. */
export function daysList(days: string[]): string {
  if (!days.length) return "";
  const labels = days.map((d, i) => {
    const next = days[i + 1];
    // The month (and year) only where it changes.
    if (next && next.slice(0, 7) === d.slice(0, 7)) return String(Number(d.slice(8)));
    return dayLabel(d);
  });
  if (labels.length === 1) return labels[0] as string;
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}
