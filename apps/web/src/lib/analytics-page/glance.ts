// The Quick glance tiles: each number's text and series, the notes about steps, earlier data and page groups, and the tiles themselves.

import {
  type Compare,
  compactNumber,
  countedTip,
  duration,
  isToolCompare,
  type OverTimeAnswer,
  type OverviewAnswer,
  type Seam,
  type StatsMeta,
  type StatsNumbers,
  visitorsText,
  visitsText,
} from "../analytics.ts";
import { addDays } from "../date-range.ts";
import { IN_PROGRESS, type QuickGlanceMetric, seamText } from "../quick-glance.ts";
import { valueText } from "../top-list.ts";

// ---------------------------------------------------------------------------
// Quick glance
// ---------------------------------------------------------------------------

type GlanceKey =
  | "visitors"
  | "visits"
  | "pageviews"
  | "bounceRate"
  | "avgVisitDuration"
  | "keyEvents"
  | "events";

interface GlanceDef {
  id: GlanceKey;
  label: string;
  better: "up" | "down";
  /** The tile's text. */
  text: (v: number) => string;
  /** The tooltip's and axis's text. */
  axis: (v: number) => string;
}

const exact = valueText;
const rate = (v: number) => `${Number(v.toFixed(1))}%`;

const GLANCE: Record<GlanceKey, GlanceDef> = {
  visitors: { id: "visitors", label: "Visitors", better: "up", text: exact, axis: compactNumber },
  visits: { id: "visits", label: "Visits", better: "up", text: exact, axis: compactNumber },
  pageviews: {
    id: "pageviews",
    label: "Pageviews",
    better: "up",
    text: exact,
    axis: compactNumber,
  },
  bounceRate: {
    id: "bounceRate",
    label: "Bounce rate",
    better: "down",
    text: rate,
    axis: (v) => `${Math.round(v)}%`,
  },
  avgVisitDuration: {
    id: "avgVisitDuration",
    label: "Visit duration",
    better: "up",
    text: duration,
    axis: duration,
  },
  keyEvents: {
    id: "keyEvents",
    label: "Key events",
    better: "up",
    text: exact,
    axis: compactNumber,
  },
  events: { id: "events", label: "Events", better: "up", text: exact, axis: compactNumber },
};

/** A tile whose chart is the over-time answer's (a traffic number). */
export const isGlanceKey = (id: string | undefined) => !!id && Object.hasOwn(GLANCE, id);

/**
 * The tiles: visitors, visits, pageviews, bounce rate and visit duration,
 * then a sixth when the connector has it: key events (GA4), else events.
 * Quick glance takes six at most; the rest (pages per visit, engagement rate,
 * new visitors, revenue) stay in the lists.
 */
export function glanceKeys(n: StatsNumbers | undefined): GlanceKey[] {
  const base: GlanceKey[] = ["visitors", "visits", "pageviews", "bounceRate", "avgVisitDuration"];
  if (typeof n?.keyEvents === "number") return [...base, "keyEvents"];
  if (typeof n?.events === "number") return [...base, "events"];
  return base;
}

function tileText(key: GlanceKey, n: StatsNumbers | undefined): string | null {
  if (!n) return null;
  if (key === "visitors") {
    if (n.visitors !== null) return exact(n.visitors);
    const range = visitorsText(n);
    return range.text === "—" ? null : range.text;
  }
  // Visits of several pages together on saved days: a range.
  if (key === "visits" && n.visits === null) return visitsText(n);
  const v = n[key];
  return typeof v === "number" ? GLANCE[key].text(v) : null;
}

const num = (n: StatsNumbers | undefined, key: GlanceKey) => {
  const v = n?.[key];
  return typeof v === "number" ? v : null;
};

/** A chart point: its exact value, else null (not drawn: the chart never mixes exact and ranged steps). */
const seriesPoint = (time: string, n: StatsNumbers | undefined, key: GlanceKey) => ({
  time,
  value: num(n, key),
});

const STEP_WORDS: Record<string, [string, string]> = {
  hour: ["hour", "hours"],
  day: ["day", "days"],
  week: ["week", "weeks"],
  month: ["month", "months"],
};

/** Whether a step's number is only a range (no exact number): visitors or visits. */
const ranged = (n: StatsNumbers | undefined, key: "visitors" | "visits") =>
  !!n &&
  n[key] === null &&
  typeof n[key === "visitors" ? "visitorsAtLeast" : "visitsAtLeast"] === "number";

/**
 * The chart's one sentence when some visitors (or visits) steps have no exact
 * number (the source couldn't give its own number for them): those steps are
 * not drawn. "Visitors for 15 days aren't shown: there's no exact count for
 * them." Steps of the compared period count too ("… 2 weeks and 8 earlier
 * weeks …"). Null when every step is exact.
 */
export function rangeStepsNote(
  overTime: OverTimeAnswer | undefined,
  key: "visitors" | "visits" = "visitors",
  /** Count the compared steps too (false: the grey line is another tool's, its gaps unexplained). */
  earlier = true,
): string | null {
  const points = overTime?.points ?? [];
  const now = points.filter((p) => ranged(p.current, key)).length;
  const before = earlier ? points.filter((p) => ranged(p.previous, key)).length : 0;
  if ((!now && !before) || !overTime) return null;
  const [one, many] = STEP_WORDS[overTime.step] ?? ["step", "steps"];
  const word = (n: number) => (n === 1 ? one : many);
  const what = [
    now ? `${now} ${word(now)}` : "",
    before ? `${before} earlier ${word(before)}` : "",
  ].filter(Boolean);
  return `${key === "visits" ? "Visits" : "Visitors"} for ${what.join(" and ")} ${now + before === 1 ? "isn't" : "aren't"} shown: there's no exact count for them.`;
}

/** The start of the API's note for a compared period before the connector's first day. */
export const NO_EARLIER_DATA = "No data before ";

/**
 * "No data before 2 Oct 2025 to compare with.": the compared period is wholly
 * before the connector's first day of data, so it has nothing to compare
 * (its tiles say "vs —"). Null otherwise.
 */
export function noEarlierNote(a: Pick<OverviewAnswer, "meta"> | undefined): string | null {
  if (!a?.meta.previous?.noData) return null;
  return (
    a.meta.notes?.find((n) => n.startsWith(NO_EARLIER_DATA)) ??
    "No data before this range to compare with."
  );
}

/** Bounce rate and visit duration of a page group on GA4: its page rows have neither. */
export const PER_PAGE_HINT = "GA4 doesn't report this per page";

/** How the API's reason for a page group too large to ask GA4 starts (packages/sync GROUP_TOO_LARGE). */
const TOO_LARGE = "GA4 can't count visitors for a group this large";
/** How the API's note on a page group's visitors per GA4 day starts (packages/stats groupDaysNote). */
const GROUP_DAYS = "GA4 page-group visitors are counted per GA4 day";

/**
 * "GA4 can't count visitors for a group this large (over about 4,000 listed
 * pages).": the page group's filter is too long for one GA4 question, so its
 * visitors and visits have no exact number and no range is shown. Null otherwise.
 */
export function groupTooLarge(meta: Pick<StatsMeta, "notes"> | undefined): string | null {
  const n = meta?.notes?.find((x) => x.includes(TOO_LARGE));
  if (!n) return null;
  const at = n.indexOf(TOO_LARGE);
  const end = n.indexOf(")", at);
  return `${n.slice(at, end > at ? end + 1 : undefined)}.`;
}

/** "GA4 page-group visitors are counted per GA4 day (New York time).", when the answer says so. */
export const groupDaysNote = (...metas: (Pick<StatsMeta, "notes"> | undefined)[]) =>
  metas.flatMap((m) => m?.notes ?? []).find((n) => n.startsWith(GROUP_DAYS)) ?? null;

/**
 * "Visitors cover GA4's whole days (New York time), as GA4 couldn't count
 * your exact hours just now.": the API counted visitors as the property's
 * whole days (its own time zone, named in the note), when the answer says so.
 */
export const wholeDaysNote = (...metas: (Pick<StatsMeta, "notes"> | undefined)[]) =>
  metas
    .flatMap((m) => m?.notes ?? [])
    .find((n) => /^(Visitors|Visits)\b.* GA4's whole days \(/.test(n)) ?? null;

/**
 * The chart's text when the selected number draws nothing. "No visits …"
 * (`fallback`) only when the range has no page views either: steps without
 * a number are "not available", and a number that is 0 while page views
 * exist says only that number is none ("No events in this range.").
 */
export function glanceEmptyText(
  metric: Pick<QuickGlanceMetric, "label" | "current"> | undefined,
  pageviews: number | null | undefined,
  fallback: string,
): string {
  if (!metric?.current.length) return fallback;
  const name = metric.label.toLowerCase();
  if (metric.current.some((p) => p.value === null))
    return `Exact ${name} ${name.endsWith("s") ? "aren't" : "isn't"} available for this range.`;
  if ((pageviews ?? 0) > 0) return `No ${name} in this range.`;
  return fallback;
}

/** Whether visitors is a range (totals days), so the page says why. */
export const visitorsEstimated = (n: StatsNumbers | undefined) =>
  !!n && n.visitors === null && typeof n.visitorsAtLeast === "number";

/** Whether visits is a range (rows of several matching pages added up), so the page says why. */
export const visitsEstimated = (n: StatsNumbers | undefined) =>
  !!n && n.visits === null && typeof n.visitsAtLeast === "number";

/**
 * The Quick glance metrics from the overview and the chart's answer. With
 * compare Nothing (or a compared period the API couldn't answer) there is no
 * earlier value, chip or dashed line.
 */
export function glanceMetrics(
  overview: OverviewAnswer,
  overTime: OverTimeAnswer | undefined,
  compare: Compare,
  {
    tooLarge = false,
    perPageHint = false,
  }: {
    /** GA4 can't count this group's visitors (groupTooLarge): visitors and visits say "—", no range. */
    tooLarge?: boolean;
    /** A page group on GA4: bounce rate and visit duration say why they are "—". */
    perPageHint?: boolean;
  } = {},
): QuickGlanceMetric[] {
  const earlierOn = compare !== "none" && !!overview.previous;
  const tool = isToolCompare(compare);
  const points = overTime?.points ?? [];
  // A page group's long range, or its chart's weeks and months, GA4 counted
  // a little earlier: the visitors and visits tiles' tooltip says when (the
  // older count; nothing under the chart).
  const countedAt = [overview.meta.countedAt, overTime?.meta.countedAt]
    .filter((at): at is string => !!at)
    .sort()[0];
  const counted = countedAt ? countedTip(countedAt, overview.meta.timeZone) : null;
  // A period whose numbers are not in yet (all null) keeps the tiles the
  // compared period has: its key events tile is "— vs 87", not gone.
  const keys = glanceKeys(overview.current);
  const step = overTime?.step ?? "day";
  // A step where two time zones' days meet: its exact span, or why it is blank.
  const stepNote = (seam: Seam | undefined, value: number | null) =>
    seam ? seamText(seam, step, value !== null) : null;
  // A blank day, week or month a left-out part cuts: the page's own words for it.
  const gone = step === "hour" ? [] : (overTime?.meta.unavailable ?? []);
  const leftOut = (i: number) => {
    const first = points[i]?.time.slice(0, 10) ?? "";
    const next = points[i + 1]?.time.slice(0, 10);
    const last = next ? addDays(next, -1) : (overTime?.meta.range.end ?? first);
    return gone.find((u) => u.start <= last && u.end >= first)?.reason ?? null;
  };
  const before = earlierOn ? glanceKeys(overview.previous) : keys;
  return (before.length > keys.length ? before : keys).map((key) => {
    const def = GLANCE[key];
    const none = tooLarge && (key === "visitors" || key === "visits");
    const value = none ? null : tileText(key, overview.current);
    const change = overview.change?.[key];
    // A number that is only a range is never compared with an exact one (or
    // another range): no chip, and "vs —" (nothing with another tool).
    const inexact = (n: StatsNumbers | undefined) =>
      (key === "visitors" || key === "visits") && ranged(n, key);
    const either = none || inexact(overview.current) || inexact(overview.previous);
    const hint =
      perPageHint && value === null && (key === "bounceRate" || key === "avgVisitDuration");
    const stepsCounted = counted && value !== null && (key === "visitors" || key === "visits");
    return {
      id: key,
      label: def.label,
      ...(hint ? { sub: PER_PAGE_HINT } : {}),
      ...(stepsCounted ? { note: counted, countedAt } : {}),
      value,
      // Another tool's count it doesn't give (not the same window, not all
      // of it): nothing at all, never "vs —".
      earlier: earlierOn
        ? ((either ? null : tileText(key, overview.previous)) ?? (tool ? null : "—"))
        : null,
      change: earlierOn && value !== null && !either ? (change ?? null) : null,
      better: def.better,
      // A step still going on (today, this hour): drawn dotted, "In progress".
      current: points.map((p, i) => {
        const point = seriesPoint(p.time, p.current, key);
        const note = stepNote(p.seam, point.value) ?? (point.value === null ? leftOut(i) : null);
        const fresh = p.incomplete && point.value !== null;
        return note || fresh
          ? { ...point, ...(note ? { note } : {}), ...(fresh ? { fresh: true } : {}) }
          : point;
      }),
      earlierSeries:
        compare === "none"
          ? []
          : points.map((p) => {
              const point = seriesPoint(p.previousTime ?? p.time, p.previous, key);
              // Another tool counted over the same instants as a step where
              // two time zones meet: the same line, said once for both.
              const note = stepNote(p.previousSeam ?? (tool ? p.seam : undefined), point.value);
              return note ? { ...point, note } : point;
            }),
      formatValue: def.axis === compactNumber ? exact : def.axis,
      formatAxis: def.axis,
      freshLabel: IN_PROGRESS,
    };
  });
}
