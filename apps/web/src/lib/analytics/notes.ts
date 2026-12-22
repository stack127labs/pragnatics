// The plain notes about an answer: the days it leaves out and why, and the range still being copied.
import type { CopyState, StatsMeta } from "./answers.ts";
import { daysSpan } from "./time-labels.ts";

/**
 * Mixed ranges: the days an answer leaves out because their kind can't
 * answer it, in one or two plain sentences: the API's own words ("GA4's daily
 * reports have no referrers. Referrers show only for days from your BigQuery
 * export (25 Nov – 5 Dec 2026).") each said once. Hourly charts: "Leaves out
 * 22 – 23 Nov and 27 – 28 Nov, which have only daily totals."
 */
export function leftOutNote(
  meta: Pick<StatsMeta, "unavailable"> | undefined,
  hourly: boolean,
  locale?: string,
): string | null {
  const gone = meta?.unavailable ?? [];
  if (!gone.length) return null;
  const spans = gone.map((u) => daysSpan(u.start, u.end, locale));
  const list = spans.length > 1 ? `${spans.slice(0, -1).join(", ")} and ${spans.at(-1)}` : spans[0];
  if (hourly) return `Leaves out ${list}, which have only daily totals.`;
  // An answer from before plain reasons (no detail) keeps its list of days.
  if (gone.every((u) => !u.detail)) return `Leaves out ${list}. ${gone[0]?.reason ?? ""}`.trim();
  return [...new Set(gone.map((u) => u.reason))].join(" ");
}

/** The technical why behind leftOutNote, for a "Why?" that opens it. Null when there is none. */
export function leftOutDetail(meta: Pick<StatsMeta, "unavailable"> | undefined): string | null {
  const why = [...new Set((meta?.unavailable ?? []).flatMap((u) => (u.detail ? [u.detail] : [])))];
  return why.length ? why.join(" ") : null;
}

// ---------------------------------------------------------------------------
// Copy state
// ---------------------------------------------------------------------------

/** "about 40 minutes", "about 3 hours", "about 2 days". */
export function timeLeft(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 90) return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `about ${hours} hours`;
  return `about ${Math.round(hours / 24)} days`;
}

/**
 * While the server builds its counting copy of a connector (a new connector,
 * or after an update): the same words on every card and page.
 */
export const PREPARING = "Traffic numbers are still being prepared. Check again in a few minutes.";

/** One line when the range is still being copied: missing days are not low traffic. */
export function copyNote(copy: CopyState | undefined, service: string): string | null {
  if (!copy || copy.rangeComplete) return null;
  const left = copy.mainData.secondsLeft;
  const eta = left && left > 0 ? ` (${timeLeft(left)} left)` : "";
  return `Still copying this range from ${service}${eta}. Days not copied yet look empty or low; that is not low traffic.`;
}
