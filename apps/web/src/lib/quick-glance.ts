// The Quick glance block's plain rules (components/dashboard/QuickGlance.tsx):
// the change chip, the tile layout for any number of metrics, the chart's
// height and how many date labels fit. No React here, so it is easy to test.

import {
  axisLabel,
  type Better,
  changeText,
  compactNumber,
  type StepKey,
  type Tone,
  toneFor,
} from "./analytics.ts";

export type { Better };

/** One point of a series: its time (a day "2026-11-28" or an hour "2026-11-28T14:00") and value. */
export interface SeriesPoint {
  time: string;
  value: number | null;
  /**
   * Not final yet: the step is still going on (today, this hour), or the
   * source may still change it (Search Console's days Google is still
   * processing, an ad network's newest days). Drawn quietly: a lighter dotted
   * line (or a lighter bar) from the last final point on, named in the legend.
   */
  fresh?: boolean;
  /**
   * One quiet line for the tooltip, under the point's row: the exact span of
   * a step that is not one whole step, or why a blank step is blank. A
   * blank point with a note shows it instead of "No data".
   */
  note?: string;
}

/** One metric tile and its chart. */
export interface QuickGlanceMetric {
  id: string;
  label: string;
  /** A quiet second label after the label ("top 100 pages"): what the number covers. */
  sub?: string;
  /**
   * Where the number comes from ("Umami", "Google + Bing"): a small quiet
   * label on the tile's right. Per tile, so one tile can come from another
   * connector than the rest (the Bounce rate tile from Umami, the others from GA4).
   */
  source?: string;
  /**
   * Why the value is "—", in a few plain words: on the tile's last line (in
   * the change's place) and as the chart's empty line when it is picked.
   */
  note?: string;
  /** The chart's steps are GA4's count of a little earlier (ISO; meta countedAt): `note` says when. */
  countedAt?: string;
  /**
   * What this metric's points marked `fresh` are called, in the legend and
   * the tooltip (IN_PROGRESS, STILL_PROCESSING, CAN_STILL_CHANGE). Per
   * metric, so a block of traffic, search and revenue tiles names each
   * right. Default: the block's `freshLabel`.
   */
  freshLabel?: string;
  /** The value as the tile writes it ("41.3K"); null is "—" and no change chip. */
  value: string | null;
  /** The earlier period's value ("46.0K"); null when there is no earlier period: no chip, no "vs". */
  earlier: string | null;
  /** Change from the earlier period in percent (−10 is down 10%); null shows no chip. */
  change: number | null;
  /**
   * The chip's text instead of the percent, for a change that isn't one: CTR
   * in points ("0.89 pt"), a position's difference ("0.2"). `change` still
   * gives the arrow and the colour (its sign).
   */
  changeLabel?: string;
  /**
   * The earlier value is another tool's count of the same days (its label,
   * "Umami"), not an earlier period: the difference shows in quiet grey, no
   * arrow, no teal or red (tools count differently, so it isn't a rise or fall).
   */
  comparedWith?: string;
  /** Which way is good: "up" for most numbers, "down" for bounce rate or search position. */
  better: Better;
  /** The selected period, point by point. */
  current: SeriesPoint[];
  /** The earlier period, the same number of points, matched by position. */
  earlierSeries: SeriesPoint[];
  /** How the tooltip writes a value. Default: compact (1.2K). */
  formatValue?: (value: number) => string;
  /** How the y axis writes a value. Default: compact (1.2K). */
  formatAxis?: (value: number) => string;
  /**
   * Draw the chart upside down, small values at the top: search position,
   * where 1 is the top result, so a rising line means better.
   */
  reverseAxis?: boolean;
  /**
   * What one of this metric's points is, when it differs from the chart's
   * `step`: a tile whose numbers come from another source (the page report's
   * search clicks, by Bing's weeks, next to traffic by day). Its date labels
   * and tooltip follow it.
   */
  step?: StepKey;
}

export const defaultFormat = compactNumber;

/** Traffic's step still going on (today, this hour, this week or month). */
export const IN_PROGRESS = "In progress";
/** Search Console's days Google is still processing. */
export const STILL_PROCESSING = "Still processing";
/** An ad network's newest days, which it may still change. */
export const CAN_STILL_CHANGE = "Can still change";

/**
 * The dotted look of points not final yet (ECharts `lineStyle.type`, drawn
 * with `cap: "round"`): round dots, clearly not the compared period's dashes.
 */
export const FRESH_DOTS = [0.1, 4.5];

/** The metrics with `freshLabel` set (each metric's own wins). */
export const withFreshLabel = <T extends QuickGlanceMetric>(metrics: T[], label: string): T[] =>
  metrics.map((m) => (m.freshLabel ? m : { ...m, freshLabel: label }));

/**
 * Every value is a whole number (counts: visitors, page views, events), so
 * the y axis steps by whole numbers too. Without it a chart of a new site
 * (0 to 1 visitor) has ticks at 0.25 and 0.5, written "0, 0, 1, 1, 1".
 */
export const wholeValues = (...series: SeriesPoint[][]) =>
  series.every((points) => points.every((p) => p.value === null || Number.isInteger(p.value)));

/** Component widths where the layout changes (container queries in QuickGlance.tsx use the same). */
export const WIDE = 820;
export const MEDIUM = 560;

export interface Chip {
  tone: Tone;
  arrow: "up" | "down" | null;
  text: string;
  /** Not a change but a difference (another tool's count): plain grey text, no chip. */
  quiet?: true;
}

/** The change chip: arrow and %, teal when better, red when worse, grey with no arrow at 0. */
export function changeChip(change: number | null | undefined, better: Better): Chip | null {
  const tone = toneFor(change, better);
  if (tone === null || change === null || change === undefined) return null;
  return {
    tone,
    arrow: change > 0 ? "up" : change < 0 ? "down" : null,
    text: changeText(change),
  };
}

/** The chip a tile shows: none without a number, without an earlier period or without a change. */
export function tileChip(
  m: Pick<
    QuickGlanceMetric,
    "value" | "earlier" | "change" | "better" | "changeLabel" | "comparedWith"
  >,
): Chip | null {
  if (m.value === null || m.earlier === null) return null;
  const chip = changeChip(m.change, m.better);
  if (chip && m.comparedWith !== undefined) {
    // Another tool's count: the difference only, in quiet grey, no arrow ("+12%", "−3%").
    const change = m.change ?? 0;
    const sign = chip.text.startsWith("<") ? "" : change > 0 ? "+" : change < 0 ? "−" : "";
    return { tone: "flat", arrow: null, text: `${sign}${chip.text}`, quiet: true };
  }
  return chip && m.changeLabel !== undefined ? { ...chip, text: m.changeLabel } : chip;
}

/** One row of tiles: where it starts in the metrics and how many it holds. */
export interface TileRow {
  start: number;
  size: number;
}

/**
 * The tiles in rows: `rows` gives how many each row holds, in order (the
 * page report's traffic tiles, then its search and revenue tiles). Rows of
 * 0 are left out; tiles past the last row join it. Without `rows`, or with
 * one, every tile is in one row.
 */
export function tileRows(count: number, rows?: readonly number[]): TileRow[] {
  const sizes = (rows ?? []).filter((n) => n > 0);
  if (sizes.length <= 1 || count <= 0) return [{ start: 0, size: Math.max(0, count) }];
  const out: TileRow[] = [];
  let start = 0;
  for (const size of sizes) {
    if (start >= count) break;
    const n = Math.min(size, count - start);
    out.push({ start, size: n });
    start += n;
  }
  const last = out[out.length - 1];
  if (last && start < count) last.size += count - start;
  return out;
}

/**
 * Narrow widths (under MEDIUM) put the tiles two to a row. With an odd count
 * the first one takes the whole row (1 + 2 + 2), so no cell is left empty.
 */
export const firstTakesRow = (count: number) => count % 2 === 1;

/** The chart's height for the component's width: 280, 240 under WIDE, 200 under MEDIUM. */
export function chartHeight(width: number): number {
  if (width >= WIDE) return 280;
  if (width >= MEDIUM) return 240;
  return 200;
}

/**
 * Which points get a date label, so labels never overlap: 3 under 420px,
 * 5 under 1000px, 7 above, spread evenly with the first and the last always in.
 */
export function labelIndexes(count: number, width: number): number[] {
  if (count <= 0) return [];
  const want = Math.min(count, width < 420 ? 3 : width < 1000 ? 5 : 7);
  if (want === 1) return [0];
  const out = new Set<number>();
  for (let i = 0; i < want; i++) out.add(Math.round((i * (count - 1)) / (want - 1)));
  return [...out];
}

/**
 * The chart shows its empty line: the current period has no points (the x axis
 * is built from them, so an earlier period alone can't be drawn), or every
 * value in both periods is 0 or missing.
 */
export function isEmptyPeriod(current: SeriesPoint[], earlier: SeriesPoint[]): boolean {
  if (!current.length) return true;
  return ![...current, ...earlier].some((p) => p.value !== null && p.value !== 0);
}

/**
 * Start index of the trailing run of fresh points (ignoring trailing blank
 * steps such as future hours of Today), or -1 when the latest drawn step is
 * already finished. Never starts on an isolated middle point, so finished
 * steps after it are never drawn dotted.
 */
export function trailingFreshIndex(
  points: readonly { value: number | null; fresh?: boolean }[],
): number {
  let last = points.length - 1;
  while (last >= 0 && points[last]?.value === null) last--;
  if (last < 0 || !points[last]?.fresh) return -1;
  let first = last;
  while (first > 0 && points[first - 1]?.fresh) first--;
  return first;
}

/**
 * The selected period's line in two parts: `settled` up to the last final
 * point, and `fresh` from that point (so the two join) to the end, from the
 * start of the trailing run of points marked fresh. Each has a value per
 * point (null where the other part draws). `fresh` is null when the latest
 * drawn point is finished.
 */
export function splitFresh(points: SeriesPoint[]): {
  settled: (number | null)[];
  fresh: (number | null)[] | null;
} {
  const first = trailingFreshIndex(points);
  const values = points.map((p) => p.value);
  if (first < 0) return { settled: values, fresh: null };
  return {
    settled: values.map((v, i) => (i < first ? v : null)),
    fresh: values.map((v, i) => (i >= first - 1 ? v : null)),
  };
}

/** Whether a series has anything to draw: a value. A step without an exact number is not drawn. */
export const hasValues = (points: SeriesPoint[]) => points.some((p) => p.value !== null);

/** The selected metric: the one asked for, or the first when that id isn't in the list. */
export function selectedIndex(metrics: { id: string }[], selected: string | undefined): number {
  const i = metrics.findIndex((m) => m.id === selected);
  return Math.max(0, i);
}

/** The tab an arrow key moves to (wrapping), Home and End; null for any other key. */
export function nextTab(index: number, count: number, key: string): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * How the compared series looks. An earlier period: a grey dashed line and
 * pale grey bars, behind the period. Another tool's numbers for the same
 * time (`tool`): other data, not "before": a solid line and bars in the
 * second chart colour.
 */
export interface EarlierLook {
  line: string;
  bar: string;
  dashed: boolean;
  width: number;
}

/** The colours, from the theme's tokens (Chart.tsx resolves them for light and dark). */
const PERIOD_LOOK: EarlierLook = {
  // Scale 900: a mid grey in both themes (--chart-muted is too faint on white).
  line: "var(--color-scale-900)",
  // The same grey, lighter, so the current bars lead.
  bar: "color-mix(in srgb, var(--color-scale-900) 55%, transparent)",
  dashed: true,
  width: 1.5,
};
const TOOL_LOOK: EarlierLook = {
  line: "var(--chart-2)",
  bar: "var(--chart-2)",
  dashed: false,
  width: 2,
};

export const earlierLook = (tool: boolean): EarlierLook => (tool ? TOOL_LOOK : PERIOD_LOOK);

/** "UTC−05:00" for "Etc/GMT+5" on a date (its sign read the usual way), "UTC" for UTC. */
const offsetName = (tz: string, time: string) => {
  try {
    const at = new Date(`${time.slice(0, 10)}T12:00:00Z`);
    const part =
      new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" })
        .formatToParts(Number.isNaN(at.getTime()) ? new Date() : at)
        .find((p) => p.type === "timeZoneName")?.value ?? "";
    const offset = part.replace(/^GMT/, "");
    return offset && !/^[+-]00:00$/.test(offset) ? `UTC${offset.replace("-", "\u2212")}` : "UTC";
  } catch {
    return tz;
  }
};

/**
 * A time zone as people read it: "New York time" for "America/New_York";
 * an offset for a zone without a city ("Etc/GMT+5" is "UTC−05:00", "UTC").
 */
export const zoneName = (tz: string, time: string) => {
  const city = tz.includes("/") && !tz.startsWith("Etc/") ? tz.split("/").pop() : undefined;
  return city ? `${city.replace(/_/g, " ")} time` : offsetName(tz, time);
};

/** "1 Nov": an instant's day in a time zone. */
const dayIn = (ms: number, tz: string) => {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      timeZone: tz,
    }).format(ms);
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
};

/**
 * The tooltip's line for a step where two time zones' days meet (the API's
 * `seam`): drawn, its exact span ("1 Nov, New York time – 30 Nov, Kolkata
 * time"); blank, why ("Not a whole day here: New York days and Kolkata days
 * meet.").
 */
export function seamText(
  seam: { from: string; to: string; fromTimeZone: string; toTimeZone: string },
  step: StepKey,
  drawn: boolean,
) {
  const from = Date.parse(seam.from);
  const to = Date.parse(seam.to);
  const a = zoneName(seam.fromTimeZone, seam.from);
  const b = zoneName(seam.toTimeZone, seam.to);
  if (drawn)
    return `${dayIn(from, seam.fromTimeZone)}, ${a} \u2013 ${dayIn(to - 1, seam.toTimeZone)}, ${b}`;
  const days = (zone: string) => `${zone.replace(/ time$/, "")} days`;
  return `Not a whole ${step} here: ${days(a)} and ${days(b)} meet.`;
}

/**
 * The chart's line for a tool compare drawn in GA4's days (the API's
 * `meta.chartTimeZone`): "Days in New York time". Null for any other chart.
 */
export const chartDaysText = (
  meta: { chartTimeZone?: string; range: { start: string } } | undefined,
) =>
  meta?.chartTimeZone
    ? `Days in ${zoneName(meta.chartTimeZone, `${meta.range.start}T12:00:00Z`)}`
    : null;

/**
 * Why another tool's line has gaps in a tool compare chart: its days are in
 * another time zone than the chart's (the API's `meta.previous.timeZone`).
 * "GA4 counts its days in Los Angeles time, so its line can't be drawn
 * here." (`drawn`: some of its steps are drawn: "…so some of its days
 * can't be drawn here."). Null for any other chart.
 */
export const otherDaysText = (
  meta: { previous?: { timeZone?: string }; range: { start: string } } | undefined,
  tool: string,
  drawn: boolean,
) =>
  meta?.previous?.timeZone
    ? `${tool} counts its days in ${zoneName(meta.previous.timeZone, `${meta.range.start}T12:00:00Z`)}, so ${drawn ? "some of its days" : "its line"} can't be drawn here.`
    : null;

/**
 * The tooltip's name for the compared value: the tool's name (`label`) for
 * another tool (the same time, so no time again); "Before, Tue 17" for an
 * earlier period (its own time), or "Before" without one.
 */
export function earlierRowName(
  tool: boolean,
  label: string,
  before: SeriesPoint | undefined,
  step: StepKey,
  multiDay: boolean,
): string {
  if (tool) return label;
  return before ? `Before, ${axisLabel(before.time, step, multiDay)}` : "Before";
}
