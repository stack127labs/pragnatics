// Traffic by hour: the weekday-by-hour grid, now as a wall time, the time zone note, heat levels and the hour names.
import type { OverTimePoint, StatsMeta } from "./answers.ts";
import { localParts } from "./time-labels.ts";

// ---------------------------------------------------------------------------
// Traffic by hour
// ---------------------------------------------------------------------------

export interface HourGrid {
  /** [weekday Monday-first][hour 0–23]: average visitors in that hour, null with no hours. */
  cells: (number | null)[][];
  max: number;
  busiest: { weekday: number; hour: number; value: number } | null;
  /**
   * Visitors in an hour not over yet, left out of the grid: a live source
   * (Pragnatics' own tag) has them, so a grid without any finished hour can
   * say the visits are coming rather than "no visits".
   */
  unfinished: boolean;
}

/**
 * Hourly points into a weekday × hour grid of average visitors per hour. The
 * points' times are local wall times in the answer's time zone, so a point's
 * weekday and hour are read straight from it (an hour repeated when clocks go
 * back is two points in the same cell). Points without a visitors number are
 * left out, and so are hours not over yet at `nowWall` (`wallNow`), which the
 * API answers with zeros.
 */
export function hourGrid(points: OverTimePoint[], nowWall?: number): HourGrid {
  const sum = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const count = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  let unfinished = false;
  for (const point of points) {
    const p = localParts(point.time);
    const v = point.current.visitors;
    if (!p || v === null) continue;
    // The answer runs to the end of today: hours not over yet are not quiet hours.
    if (nowWall !== undefined && p.wall + HOUR_MS > nowWall) {
      if (v > 0) unfinished = true;
      continue;
    }
    (sum[p.weekday] as number[])[p.hour] = ((sum[p.weekday] as number[])[p.hour] ?? 0) + v;
    (count[p.weekday] as number[])[p.hour] = ((count[p.weekday] as number[])[p.hour] ?? 0) + 1;
  }
  let max = 0;
  let busiest: HourGrid["busiest"] = null;
  const cells = sum.map((row, d) =>
    row.map((total, h) => {
      const n = (count[d] as number[])[h] ?? 0;
      if (!n) return null;
      const avg = total / n;
      if (avg > max) {
        max = avg;
        busiest = { weekday: d, hour: h, value: avg };
      }
      return avg;
    }),
  );
  return { cells, max, busiest, unfinished };
}

const HOUR_MS = 3_600_000;

/** Now as a wall time in this time zone, on the same scale as `localParts(...).wall`. */
export function wallNow(timeZone: string, now = Date.now()): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
  );
}

/**
 * Under the custom dates: whose days they are. Totals days are the
 * connector's own days, in its time zone; raw days are the project's.
 */
export function daysZoneNote(
  projectZone: string,
  meta: Pick<StatsMeta, "days" | "timeZone"> | undefined,
  service: string,
): string {
  const name = (z: string) => z.replaceAll("_", " ");
  if (!meta || meta.timeZone === projectZone || meta.days === "raw")
    return `Days in the project's time zone, ${name(projectZone)}. Both days are included.`;
  if (meta.days === "totals")
    return `Days are ${service}'s own days, in its time zone, ${name(meta.timeZone)}. Both days are included.`;
  return `Days in the project's time zone, ${name(projectZone)}; days with only ${service}'s daily totals are ${service}'s own days, in ${name(meta.timeZone)}. Both days are included.`;
}

/** 0 (none) to 4 (busiest), for the cell's shade. */
export function heatLevel(value: number | null, max: number): 0 | 1 | 2 | 3 | 4 {
  if (!value || max <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((value / max) * 4))) as 1 | 2 | 3 | 4;
}

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** "12a", "3p" for the grid's columns; "9 PM" for its tooltips. */
export const hourShort = (h: number) => `${h % 12 || 12}${h < 12 ? "a" : "p"}`;
export const hourLong = (h: number) => `${h % 12 || 12} ${h < 12 ? "AM" : "PM"}`;
