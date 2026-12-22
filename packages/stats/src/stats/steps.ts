// Chart steps: their labels, which are still going on, and which fall after now or before the first data.

import { stepInstant } from "../not-in-yet.ts";
import { addDays, type Step } from "../range.ts";
import type { OverTime } from "./answer.ts";

export const STEPS: Step[] = ["hour", "day", "week", "month"];

/** `2026-11-01T01:00|-240` → `2026-11-01T01:00-04:00`; other steps are unchanged. */
export function label(key: string | undefined) {
  if (!key?.includes("|")) return key ?? "";
  const [time, minutes] = key.split("|");
  const m = Number(minutes);
  const abs = Math.abs(m);
  return `${time}${m < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** The first day of the month after the one holding `day` ("2026-12-12" → "2027-01-01"). */
export const nextMonthStart = (day: string) => {
  const [y = 0, m = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};

/**
 * Marks the steps still going on at `now` (`incomplete`): a step that has
 * started and ends after now, its end cut at the range's end. Days, weeks and
 * months are the chart's (`meta.chartTimeZone`, else the project's). A step
 * with no numbers (a future hour, days before the first data, a step not in
 * yet) is never marked; one GA4 has sent part of (lateSteps) stays marked.
 */
export function markIncomplete<T extends Pick<OverTime, "meta" | "step" | "points">>(
  answer: T,
  now: Date,
): T {
  const tz = answer.meta.chartTimeZone ?? answer.meta.timeZone;
  const at = now.getTime();
  const rangeTo = Date.parse(answer.meta.range.to ?? "");
  answer.points.forEach((p, i) => {
    if (!hasNumbers(p.current)) {
      delete p.incomplete;
      return;
    }
    const start = stepInstant(p.time, tz);
    if (Number.isNaN(start)) return;
    const day = p.time.slice(0, 10);
    const next = answer.points[i + 1]?.time;
    const natural =
      answer.step === "hour"
        ? next
          ? stepInstant(next, tz)
          : start + 3_600_000
        : answer.step === "day"
          ? stepInstant(addDays(day, 1), tz)
          : answer.step === "week"
            ? stepInstant(addDays(day, 7), tz)
            : stepInstant(nextMonthStart(day), tz);
    const end = Number.isNaN(rangeTo) ? natural : Math.min(natural, rangeTo);
    if (start <= at && at < end) p.incomplete = true;
  });
  return answer;
}

/** Some drawn chart number is known (not null); range-only bounds (*AtLeast/*AtMost) don't count. */
const hasNumbers = (m: object) =>
  Object.entries(m).some(
    ([k, v]) => typeof v === "number" && !k.endsWith("AtLeast") && !k.endsWith("AtMost"),
  );

/**
 * Whether a step starts after now: an hour (with its offset) after the
 * instant, any other step on a later local day than today's.
 */
export function stepAfter(time: string, now: number, today: string): boolean {
  if (/(Z|[+-]\d{2}:\d{2})$/.test(time)) {
    const t = Date.parse(time);
    return !Number.isNaN(t) && t > now;
  }
  return time.slice(0, 10) > today;
}

/**
 * Whether a step that ends at `end` is wholly before the connector's first
 * data. `end` is the next step's label (the project's local "2026-07-11T00:00",
 * or an hour with its offset, "2026-07-11T05:00+05:30") or the range's end
 * instant (ISO). A local date-only step ends at that day's midnight, before
 * the first data when that day is the first day or earlier.
 */
export function stepBefore(end: string | undefined, first: { at?: number; day?: string }): boolean {
  if (!end || first.at === undefined || !first.day) return false;
  if (/(Z|[+-]\d{2}:\d{2})$/.test(end)) {
    const t = Date.parse(end);
    return !Number.isNaN(t) && t <= first.at;
  }
  return end.slice(0, 10) <= first.day;
}
