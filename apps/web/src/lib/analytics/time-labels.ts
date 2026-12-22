// Time labels for the chart: local wall time parts, axis labels, point titles and spans of days.
import type { StepKey } from "../analytics-search.ts";
import { dayMs } from "./range.ts";

// ---------------------------------------------------------------------------
// Time labels
// ---------------------------------------------------------------------------

/** The local wall time in an over-time point, read as it is (it is already in meta.timeZone). */
export function localParts(time: string) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(time);
  if (!m) return null;
  const [y, mo, d, h = 0, mi = 0] = m.slice(1).map((v) => Number(v ?? 0)) as number[];
  const wall = Date.UTC(y as number, (mo as number) - 1, d, h, mi);
  /** Monday 0 … Sunday 6. */
  const weekday = (new Date(wall).getUTCDay() + 6) % 7;
  return { wall, weekday, hour: h as number, day: `${m[1]}-${m[2]}-${m[3]}` };
}

const fmt = (locale: string | undefined, o: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(locale, { ...o, timeZone: "UTC" });

/** The x axis label: "2 PM" (or "Tue 2 PM" over several days), "24 Nov", "Nov 2026". */
export function axisLabel(time: string, step: StepKey, multiDay: boolean, locale?: string) {
  const p = localParts(time);
  if (!p) return time;
  const at = new Date(p.wall);
  if (step === "hour")
    return fmt(
      locale,
      multiDay ? { weekday: "short", hour: "numeric" } : { hour: "numeric" },
    ).format(at);
  if (step === "month") return fmt(locale, { month: "short", year: "numeric" }).format(at);
  return fmt(locale, { day: "numeric", month: "short" }).format(at);
}

/** The tooltip's title: "Tue 24 Nov, 2 PM", "Tue, 24 Nov 2026", "Week of 23 Nov 2026", "November 2026". */
export function pointTitle(time: string, step: StepKey, locale?: string) {
  const p = localParts(time);
  if (!p) return time;
  const at = new Date(p.wall);
  if (step === "hour")
    return fmt(locale, {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(at);
  if (step === "month") return fmt(locale, { month: "long", year: "numeric" }).format(at);
  const date = fmt(locale, { day: "numeric", month: "short", year: "numeric" }).format(at);
  if (step === "week") return `Week of ${date}`;
  return `${fmt(locale, { weekday: "short" }).format(at)}, ${date}`;
}

/** "22 Nov", "22 – 23 Nov", "30 Oct – 2 Nov" (both days included; the locale's own order). */
export function daysSpan(start: string, end: string, locale?: string): string {
  return fmt(locale, { day: "numeric", month: "short" }).formatRange(
    new Date(dayMs(start)),
    new Date(dayMs(end)),
  );
}
