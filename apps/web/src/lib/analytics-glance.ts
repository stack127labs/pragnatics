// Small rules of the analytics page's Quick glance, lists and Traffic by hour
// (routes/analytics/*), kept apart so they can be tested:
//
// - the tiles stay the same six whatever the filter (a number the filter
//   can't give is "—" with a short reason, never a tile that disappears);
// - the notes on days before a connector's first data;
// - the step menu follows a tile with its own step (search numbers by week);
// - a list the daily totals can't give is known before asking (no 400);
// - the names of rows without a value, and of raw lower-case names;
// - which days Traffic by hour's averages cover.

import type { ConnectorCapabilities, OverTimePoint, StatsMeta, StepKey } from "./analytics.ts";
import { isToolCompare, localParts } from "./analytics.ts";
import type { QuickGlanceMetric, SeriesPoint } from "./quick-glance.ts";

// ---------------------------------------------------------------------------
// Tiles
// ---------------------------------------------------------------------------

/** The numbers a connector has on some of its days (its capabilities). */
export function connectorNumbers(caps: ConnectorCapabilities | undefined): string[] | undefined {
  if (!caps) return undefined;
  const of = (x: unknown) =>
    x && typeof x === "object" && Array.isArray((x as { numbers?: unknown }).numbers)
      ? ((x as { numbers: unknown[] }).numbers.filter((n) => typeof n === "string") as string[])
      : [];
  return [...new Set([...of(caps.raw), ...of(caps.totals)])];
}

/**
 * Why a tile is "—" with filters on: the connector has the number, but not
 * for this filter. The tile's note (its ⓘ), never its second label, which
 * the tile's header would cut short.
 */
export const NOT_WITH_FILTER = "Not available with this filter.";

const SIXTH: Record<"keyEvents" | "events", string> = {
  keyEvents: "Key events",
  events: "Events",
};

/**
 * The tiles as the page keeps them: the same six whatever the filter.
 *
 * - The sixth tile is the connector's (key events when it has them, else
 *   events). A filter whose stored numbers lack it keeps the tile, as "—".
 * - A tile that is "—" only because of the filter (the connector has the
 *   number, the filtered answer doesn't) says so in its note (the "—" ⓘ).
 *
 * `numbers`: the connector's numbers (connectorNumbers); without them the
 * tiles are left as they are. `compareOn`: an added tile shows "vs —"
 * (placeholderCompared).
 */
export function steadyTiles(
  metrics: QuickGlanceMetric[],
  {
    numbers,
    filtered,
    compareOn,
  }: { numbers: string[] | undefined; filtered: boolean; compareOn: boolean },
): QuickGlanceMetric[] {
  if (!numbers) return metrics;
  const sixth = numbers.includes("keyEvents")
    ? "keyEvents"
    : numbers.includes("events")
      ? "events"
      : null;
  const out = metrics.map((m) =>
    filtered && m.value === null && !m.note && !m.sub && numbers.includes(m.id)
      ? { ...m, note: NOT_WITH_FILTER }
      : m,
  );
  if (sixth && out.length && !out.some((m) => m.id === sixth)) {
    // The other one (events for a connector with key events) gives its place.
    const at = out.findIndex((m) => m.id === "events" || m.id === "keyEvents");
    const tile: QuickGlanceMetric = {
      id: sixth,
      label: SIXTH[sixth],
      ...(filtered ? { note: NOT_WITH_FILTER } : {}),
      value: null,
      earlier: compareOn ? "—" : null,
      change: null,
      better: "up",
      current: [],
      earlierSeries: [],
    };
    if (at >= 0) out.splice(at, 1, tile);
    else {
      // After the five traffic tiles, before any tiles the page adds.
      const traffic = out.findIndex((m) => m.id === "avgVisitDuration");
      out.splice(traffic >= 0 ? traffic + 1 : out.length, 0, tile);
    }
  }
  return out;
}

/**
 * Whether a tile steadyTiles adds shows "vs —": only for a period
 * comparison (previous period, year) that has one. A comparison with
 * another tool shows nothing where it has no number (no "vs", no "—").
 */
export const placeholderCompared = (compare: string, previous: unknown): boolean =>
  compare !== "none" && !isToolCompare(compare) && !!previous;

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

/** How the API's notes on days before a connector's first data start (packages/stats NO_DATA_BEFORE). */
export const NO_DATA_BEFORE = "No data before ";

/**
 * The answers' notes on days before the connector's first data, once each:
 * "No data before 11 Jul 2026 to compare with.", "… so the earlier period is
 * only partly covered and no change is shown." or "No data before 7 Dec
 * 2026." (chart steps before it are not drawn).
 */
export function firstDataNotes(...metas: (Pick<StatsMeta, "notes"> | undefined)[]): string[] {
  const notes = metas.flatMap((m) => m?.notes ?? []).filter((n) => n.startsWith(NO_DATA_BEFORE));
  const out: string[] = [];
  for (const n of notes) {
    // "No data before 7 Dec 2026." says less than a longer note on the same day.
    if (out.some((o) => o.startsWith(n.slice(0, -1)))) continue;
    const shorter = out.findIndex((o) => n.startsWith(o.slice(0, -1)));
    if (shorter >= 0) out.splice(shorter, 1, n);
    else out.push(n);
  }
  return out;
}

/**
 * The page's notes on days before the first data (firstDataNotes) from the
 * tiles' answer and the chart's: a chart drawn in GA4's days (another time
 * zone than the tiles', `chartTimeZone`) may name another day for the same
 * start, so then only the tiles' answer says it.
 */
export const glanceFirstDataNotes = (
  overview: Pick<StatsMeta, "notes"> | undefined,
  overTime: Pick<StatsMeta, "notes" | "chartTimeZone"> | undefined,
) => firstDataNotes(overview, overTime?.chartTimeZone ? undefined : overTime);

/**
 * The chart's text when it draws nothing because the range is before the
 * connector's first data ("No data before 11 Jul 2026."). Null otherwise.
 */
export function beforeDataText(
  metric: Pick<QuickGlanceMetric, "current"> | undefined,
  notes: string[],
): string | null {
  if (!metric?.current.length || metric.current.some((p) => p.value !== null)) return null;
  return notes.find((n) => /^No data before .*\d{4}\.$/.test(n)) ?? null;
}

/**
 * The one sentence on numbers GA4 has not sent yet ("GA4 hasn't sent today's
 * numbers yet."): the overview's first (it says why there is no change),
 * else the chart's ("GA4 has sent numbers up to 17:30 so far."). Null when
 * everything is in.
 */
export function notInYetText(...metas: (Pick<StatsMeta, "notInYet"> | undefined)[]): string | null {
  return metas.find((m) => m?.notInYet)?.notInYet ?? null;
}

/**
 * Why a Visitors or Visits tile is only a range (lowest–highest, or "at
 * least"): the tile's own note, its ⓘ beside the number ("63.3k–385k ⓘ").
 * Null when the tile isn't a range.
 */
export function rangeTileNote(
  metric: Pick<QuickGlanceMetric, "id" | "label" | "value"> | undefined,
  ranged: boolean,
  service: string,
): string | null {
  if (!metric?.value || !ranged) return null;
  // Visits is a range when rows of several matching pages are added up (visitsEstimated).
  return metric.id === "visits"
    ? "Shown as a range: one visit can include several matching pages, so their visits can't be added up."
    : `Shown as a range: ${service} gave no exact count for these dates, and daily visitors can't be added up.`;
}

// ---------------------------------------------------------------------------
// The chart's step
// ---------------------------------------------------------------------------

/**
 * The step the menu shows, and whether it can be changed: a tile with its
 * own step (the page report's search numbers, by week) shows that step,
 * greyed out, as its chart has no other.
 */
export function shownStep(
  selected: Pick<QuickGlanceMetric, "step"> | undefined,
  step: StepKey,
): { value: StepKey; locked: boolean } {
  if (selected?.step && selected.step !== step) return { value: selected.step, locked: true };
  return { value: step, locked: false };
}

// ---------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------

/**
 * Points a line can't draw: a value with no value on either side (one day,
 * or one step between gaps). They are drawn as dots, so a chart of Today or
 * of a step between unknown ones is never empty.
 */
export function isolatedValues(values: (number | null | undefined)[]): (number | null)[] {
  return values.map((v, i) =>
    typeof v === "number" && typeof values[i - 1] !== "number" && typeof values[i + 1] !== "number"
      ? v
      : null,
  );
}

/** isolatedValues of a series' points. */
export const isolatedPoints = (points: SeriesPoint[]) => isolatedValues(points.map((p) => p.value));

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

/**
 * Whether the daily totals can't give a list at all for this range: every
 * day is a totals day, and no stored breakdown has the list's field with
 * every filter's. The page then says so without asking (the API would only
 * answer 400). Mixed ranges are asked: their raw days answer.
 */
export function totalsCantList(
  caps: ConnectorCapabilities | undefined,
  days: StatsMeta["days"] | undefined,
  by: string,
  filters: string[],
): boolean {
  if (!caps?.totals || days !== "totals") return false;
  const fields = [by, ...filters];
  return !caps.totals.breakdowns.some((b) => fields.every((f) => b.fields.includes(f)));
}

const NO_VALUE: Record<string, string> = {
  referrer: "No referrer",
  utm_source: "No UTM tag",
  utm_medium: "No UTM tag",
  utm_campaign: "No UTM tag",
  utm_content: "No UTM tag",
  utm_term: "No UTM tag",
  country: "Unknown country",
  region: "Unknown region",
  city: "Unknown city",
  language: "Unknown language",
  screen: "Unknown screen size",
};

/** Values that mean "none": empty, or a service's own word for it (GA4's "(not set)"). */
export const isNoValue = (value: string | null) =>
  value === null || value === "" || value === "(not set)" || value === "(none)";

const SPECIAL: Record<string, string> = {
  ios: "iOS",
  macos: "macOS",
  "mac os": "macOS",
  crios: "Chrome (iOS)",
  fxios: "Firefox (iOS)",
  "edge-chromium": "Edge",
  "edge-ios": "Edge (iOS)",
  "ios-webview": "iOS WebView",
  "android-webview": "Android WebView",
  "chromium-webview": "Chromium WebView",
  samsung: "Samsung Internet",
  smarttv: "Smart TV",
  "smart tv": "Smart TV",
  yandexbrowser: "Yandex Browser",
};

/**
 * A row's name in the lists, for fields whose values come in another case
 * from each service ("chrome" and "Chrome", "smarttv" and "smart tv",
 * "en-us" and "en-US"), and for rows without a value: one plain name per
 * field ("No UTM tag", "Unknown city"). Null: the list's own name is kept.
 * The row's value (its filter) never changes.
 */
export function rowLabel(by: string, value: string | null): string | null {
  if (isNoValue(value)) return NO_VALUE[by] ?? (value === null || value === "" ? null : "Unknown");
  const v = value as string;
  if (by === "browser" || by === "os" || by === "device") {
    const special = SPECIAL[v.toLowerCase()];
    if (special) return special;
    // Only all lower-case names are changed: a service's own capitals stay.
    if (v !== v.toLowerCase()) return null;
    return v.replace(/(^|[\s-])([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase());
  }
  if (by === "language") {
    const m = /^([a-z]{2,3})[-_]([a-z]{2})$/i.exec(v);
    if (m) return `${(m[1] as string).toLowerCase()}-${(m[2] as string).toUpperCase()}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Traffic by hour
// ---------------------------------------------------------------------------

/**
 * The first and last day (local dates) with a visitors number among hourly
 * points, and whether every day of the range has some: Traffic by hour
 * averages only these days ("Based on 24 Nov – 5 Dec."). Null when none has.
 */
export function hourDays(points: OverTimePoint[]): {
  first: string;
  last: string;
  all: boolean;
} | null {
  const days = new Map<string, boolean>();
  for (const p of points) {
    const day = localParts(p.time)?.day;
    if (!day) continue;
    days.set(day, (days.get(day) ?? false) || p.current.visitors !== null);
  }
  const counted = [...days].filter(([, has]) => has).map(([d]) => d);
  if (!counted.length) return null;
  counted.sort();
  return {
    first: counted[0] as string,
    last: counted.at(-1) as string,
    all: counted.length === days.size,
  };
}

// ---------------------------------------------------------------------------
// A page group's visits
// ---------------------------------------------------------------------------

/** What the group's "How visits reach" answer gives for the tile's floor. */
export interface ReachFloor {
  startedInGroup: number | null;
  meta: { counted?: { from: string; to: string } | null };
}

/**
 * The group's Visits tile when it is only a range (several pages' daily
 * rows): every visit that started on a page of the group visited it, so
 * "How visits reach" (startedInGroup) is a lower bound too, often a much
 * closer one. The overview with its lowest raised to it, when that's sound:
 * no other filter (the reach answer has none), and the reach counts only
 * instants the overview counts (its totals days are the connector's whole
 * days; instants after `now` hold no visits). Else the overview as it is.
 */
export function withReachFloor<
  T extends {
    meta: Pick<StatsMeta, "range">;
    current: { visits: number | null; visitsAtLeast?: number; visitsAtMost?: number | null };
  },
>(
  overview: T | undefined,
  reach: ReachFloor | undefined,
  filtered: boolean,
  now: number,
): T | undefined {
  if (!overview || !reach || filtered) return overview;
  const c = overview.current;
  const started = reach.startedInGroup;
  if (c.visits !== null || typeof c.visitsAtLeast !== "number" || typeof started !== "number")
    return overview;
  if (started <= c.visitsAtLeast) return overview;
  const counted = reach.meta.counted;
  const from = Date.parse(overview.meta.range.from ?? "");
  const to = Date.parse(overview.meta.range.to ?? "");
  if (!counted || Number.isNaN(from) || Number.isNaN(to)) return overview;
  const a = Date.parse(counted.from);
  const b = Math.min(Date.parse(counted.to), now);
  if (Number.isNaN(a) || Number.isNaN(b) || a < from || b > to) return overview;
  const most = typeof c.visitsAtMost === "number" ? c.visitsAtMost : Number.POSITIVE_INFINITY;
  return { ...overview, current: { ...c, visitsAtLeast: Math.min(started, most) } };
}
