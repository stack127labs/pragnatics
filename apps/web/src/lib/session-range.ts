// The time frame (the range and Compare) a person last picked, kept for the
// browser tab's session: a page opened without a range or Compare in its
// address takes it, so switching pages or projects keeps the same days.
//
// - Saved only when the person changes the range (a preset, custom days, the
//   period arrows) or Compare in a page's controls (routes/analytics/
//   controls.tsx), in sessionStorage: per tab, kept on reload, gone when the
//   tab closes. Each part is saved on its own: a Compare change leaves the
//   saved range as it was picked, and the other way round.
// - Applied by the connector data route (router.tsx) when a page is entered
//   without any of `range`, `from`, `to`, `per` or `compare` in its address:
//   written into the address (replace), so the address stays the truth and
//   back and forward replay what was shown. An address with its own time
//   frame (a shared link) wins, and doesn't change the saved one.
// - Only the time frame, and the Source (the analytics tool the numbers come
//   from: Traffic, the page groups and the Page report): filters, the chart's
//   step, the tab and the search type never carry over. The Source is saved
//   when it changes in the controls ("" for the primary) and applied only on
//   the pages with a Source menu (`{ sources }`), only when their address
//   names none and it is one of the project's analytics tools (another
//   project's tool is left out: that project shows its primary); it is kept
//   apart from the time frame, so an address with its own range still takes
//   the saved Source, and the other way round.
// - A page that can't show the saved range as it is shows the nearest it can
//   (`fitTimeFrame`): Today and Yesterday on Bing, and on Search Console
//   unless its newest day is today, become its newest day. Other limits (a
//   range longer than a connector's history) are the page's own, as for any
//   address. The saved choice itself never changes for this.
//
// No React here, and only the address's own small module: the router loads
// this file first.

import { type AnalyticsSearch, parseAnalyticsSearch } from "./analytics-search.ts";

/** The address keys of the time frame. */
export const TIME_KEYS = ["range", "from", "to", "per", "compare"] as const;

/** A time frame as the address writes it: defaults (Last 30 days, Previous period) left out; with the Source when one is saved. */
export type TimeFrame = Pick<AnalyticsSearch, (typeof TIME_KEYS)[number] | "source">;

/** A change from the page's controls (lib/analytics.ts `Change`): a key set to "" leaves it. */
export type TimeChange = Partial<Record<(typeof TIME_KEYS)[number] | "step" | "source", string>>;

export const STORAGE_KEY = "pragnatics-time-frame";

/**
 * A valid time frame from anything (stored text, an address): unknown keys
 * and values dropped, the defaults left out, custom days only with both days
 * in order.
 */
export function timeFrameOf(raw: unknown): TimeFrame {
  if (!raw || typeof raw !== "object") return {};
  const only: Record<string, unknown> = {};
  for (const key of [...TIME_KEYS, "source"]) only[key] = (raw as Record<string, unknown>)[key];
  const s = parseAnalyticsSearch(only);
  const out: TimeFrame = {};
  if (s.range === "custom") {
    if (s.from && s.to && s.from <= s.to) {
      out.range = "custom";
      out.from = s.from;
      out.to = s.to;
      if (s.per) out.per = s.per;
    }
  } else if (s.range) out.range = s.range;
  if (s.compare) out.compare = s.compare;
  if (s.source) out.source = s.source;
  return out;
}

/**
 * The saved time frame after a change in the controls: a range change
 * replaces the saved range (its days and unit too), a Compare change the
 * saved Compare; the other part stays as it was.
 */
export function savedAfter(saved: TimeFrame, change: TimeChange): TimeFrame {
  const next: Record<string, unknown> = { ...saved };
  if (change.range !== undefined) {
    next.range = change.range;
    next.from = change.from;
    next.to = change.to;
    next.per = change.per;
  }
  if (change.compare !== undefined) next.compare = change.compare;
  if (change.source !== undefined) next.source = change.source;
  return timeFrameOf(next);
}

/** Whether an address's query (`?range=7d&page=/x`) has its own time frame, defaults included. */
export function hasTimeFrame(searchText: string): boolean {
  const p = new URLSearchParams(searchText);
  return TIME_KEYS.some((key) => p.has(key));
}

/**
 * The page's address with the saved time frame, or null when nothing
 * changes: the address has its own time frame (it wins), or the saved one is
 * the default. With `sources` (a page with a Source menu: the `connector:ID`
 * of each of the project's analytics tools but the primary) the saved Source
 * too, when it is one of them and the address names none; a Source saved in
 * another project never reaches this one's address. Everything else in the
 * address stays.
 */
export function withTimeFrame<S extends AnalyticsSearch>(
  search: S,
  searchText: string,
  saved: TimeFrame,
  options: { sources?: readonly string[] } = {},
): S | null {
  const { source, ...frame } = timeFrameOf(saved);
  const next: Partial<TimeFrame> = hasTimeFrame(searchText) ? {} : frame;
  if (source && options.sources?.includes(source) && !new URLSearchParams(searchText).has("source"))
    next.source = source;
  if (!Object.keys(next).length) return null;
  return { ...search, ...next };
}

/** Whether the saved range is Today or Yesterday, which a page days behind may not show. */
export const isRecentPreset = (frame: TimeFrame): boolean =>
  frame.range === "today" || frame.range === "yesterday";

/**
 * The saved time frame as a page can show it. Today and Yesterday on a page
 * that doesn't offer them (Bing; Search Console unless its newest day is
 * today) become the page's newest day, one custom day; without a newest day
 * (no data yet) they stay, and the page says there is no data. Compare stays.
 */
export function fitTimeFrame(
  frame: TimeFrame,
  page: { offersRecent: boolean; newestDay?: string | null },
): TimeFrame {
  if (!isRecentPreset(frame) || page.offersRecent || !page.newestDay) return frame;
  return timeFrameOf({ ...frame, range: "custom", from: page.newestDay, to: page.newestDay });
}

// ---------------------------------------------------------------------------
// The tab's storage. Storage can be missing or refuse (private windows,
// blocked site data): the page then works as before, with no saved choice.
// ---------------------------------------------------------------------------

type Store = Pick<Storage, "getItem" | "setItem">;

function tabStore(): Store | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** The tab's saved time frame ({} for none). */
export function readTimeFrame(store: Store | null = tabStore()): TimeFrame {
  try {
    const text = store?.getItem(STORAGE_KEY);
    return text ? timeFrameOf(JSON.parse(text)) : {};
  } catch {
    return {};
  }
}

/** Saves a change made in the page's controls. Call before the address changes. */
export function rememberChange(change: TimeChange, store: Store | null = tabStore()): void {
  if (change.range === undefined && change.compare === undefined && change.source === undefined)
    return;
  try {
    store?.setItem(STORAGE_KEY, JSON.stringify(savedAfter(readTimeFrame(store), change)));
  } catch {
    // Not saved: this page still changes; the next page opens on its own default.
  }
}

/** Today in Google's (Pacific) time zone: Search Console offers Today only when its newest day is this. */
export const pacificToday = (now: number | Date = Date.now()): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
