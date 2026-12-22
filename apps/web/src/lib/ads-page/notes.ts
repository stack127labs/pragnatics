// The page's plain lines and notes: newest day, no data, mixed currencies, days that can still change, late numbers and the foot notes.

import { fullNumber } from "../analytics.ts";
import { ApiError } from "../api.ts";
import { dayLabel, daySetLabel, spanLabel } from "../date-range.ts";
import { lastOf, readableDays } from "../search-numbers.ts";
import type { AdsMeta, AdsTotalsAnswer } from "./types.ts";

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

/** "newest day 3 Dec" for the header's line, or null before the answer or the first sync. */
export const newestText = (meta: Pick<AdsMeta, "newestDay"> | undefined) =>
  meta?.newestDay
    ? `newest day ${spanLabel(meta.newestDay, meta.newestDay, { year: false })}`
    : null;

/**
 * The plain line instead of the numbers when no ad connector has a day in
 * the range: "No ad revenue for 1 – 3 Dec 2026 yet. The newest day is 30 Nov
 * 2026." Null when there is data.
 */
export function noDataText(meta: AdsMeta | undefined): string | null {
  if (!meta?.range.noData) return null;
  const days = spanLabel(meta.range.start, lastOf(meta.range));
  if (!meta.newestDay) return "No ad revenue yet. The first sync hasn't copied any days.";
  if (meta.range.start > meta.newestDay)
    return `No ad revenue for ${days} yet. The newest day is ${dayLabel(meta.newestDay)}.`;
  return `No ad revenue for ${days}. The days start on ${dayLabel(meta.firstDay ?? meta.newestDay)}.`;
}

/**
 * The API's own words when page rows can't be added up because they are in
 * two currencies (`400 {code: "currency_mixed"}`: one connector whose
 * network changed the currency in the range); null for any other error.
 */
export const currencyMixedText = (error: unknown): string | null =>
  error instanceof ApiError && error.code === "currency_mixed" ? error.message : null;

/**
 * The plain line instead of the numbers when a connector's own revenue in the
 * range is in more than one currency (a network changed the account's
 * currency in the range): the API then gives no totals and no days to add up.
 * Only the API's `connectors[].mixedCurrency` decides: a range with no revenue
 * rows also has null totals, and shows the normal page. Null otherwise.
 */
export function rangeMixedText(t: Pick<AdsTotalsAnswer, "connectors"> | undefined): string | null {
  return t?.connectors.some((c) => c.mixedCurrency === true)
    ? "Revenue in this range is in more than one currency (the network changed it), so it can't be added up. Pick a range in one currency."
    : null;
}

/**
 * The plain line instead of the numbers when "All ad networks" is asked but
 * the connectors' currencies differ.
 */
export const mixedText = (reason: string) =>
  `The ad networks can't be shown together: ${reason.charAt(0).toLowerCase()}${reason.slice(1)} Pick one in Show.`;

/** The API's plain note about days that can still change. */
const FRESH = /^Revenue for .* can still change\.$/;
/** The page says this itself, instead of the numbers (noDataText). */
const NO_DATA = /^No ad revenue (for this range|yet)/;
/** The More numbers card says this itself, shorter (pendingNote). */
const PENDING = /^Pragnatics is reading older days again/;
/** The More numbers card and the Pages table say this themselves, shorter (incompleteNote). */
const INCOMPLETE = /the network did not give some ad metrics after several tries/;

/**
 * The chart's ⓘ: the days the networks may still change ("Revenue for 1 – 3
 * Dec 2026 can still change."), or the charted number's days still to come;
 * null when every day in the range is final (nothing to say).
 */
export function freshNote(
  meta: Pick<AdsMeta, "freshDays"> | undefined,
  /** The charted number's label (default Revenue), and its days still to come (lateDays). */
  charted: { label: string; late?: number } = { label: "Revenue" },
): string | null {
  const late = charted.late ?? 0;
  if (late > 0)
    return `${charted.label} for ${late} ${late === 1 ? "day" : "days"} ${late === 1 ? "isn't" : "aren't"} in yet: the network gives ${late === 1 ? "it" : "them"} later than revenue.`;
  const days = meta?.freshDays ?? [];
  return days.length ? `${charted.label} for ${daySetLabel(days)} can still change.` : null;
}

/**
 * The period line's ⓘ: which time zone the days are in. Each network gives
 * its own days: "Days follow the network's time zone (America/New_York).",
 * or, when the networks differ or one doesn't say, "Days follow each
 * network's own time zone."
 */
export function adsPeriodTip(meta: Pick<AdsMeta, "connectors"> | undefined): string {
  const list = meta?.connectors ?? [];
  const zones = [...new Set(list.map((c) => c.timeZone))];
  const zone = zones.length === 1 ? zones[0] : null;
  if (zone)
    return `Days follow the ${list.length > 1 ? "networks'" : "network's"} time zone (${zone}).`;
  if (list.length === 1)
    return "Days are the network's own; it doesn't say which time zone they are in.";
  return "Days follow each network's own time zone.";
}

/** Whether a number comes later than revenue on some days (Mediavine's pageviews and sessions). */
export const comesLate = (id: string) => LATE.has(id);

/**
 * Facts only `meta.notes` has (written for scripts), said in plain words
 * when the answer has them.
 */
const FROM_NOTES: [RegExp, string][] = [
  [
    /has no primary analytics connector/,
    "Pragnatics RPM needs your site's own pageviews: add a website analytics connector (Umami or Google Analytics 4) to this project.",
  ],
  [
    /counting copy is not ready/,
    "Pragnatics RPM shows once your site's pageviews have finished copying.",
  ],
  [
    /^The compared period has revenue in more than one currency/,
    "The compared period has revenue in more than one currency, so the numbers have nothing to compare with.",
  ],
  [
    /^On \d+ day\(s\) the network's page rows reached/,
    "On some days the network listed more pages than Pragnatics keeps, so the smallest pages of those days are missing.",
  ],
];

/**
 * Notes the page says elsewhere: the newest day (the header), what RPM and
 * Pragnatics RPM are (the tiles' ⓘ), viewability (its own cell) and the time
 * zone (the period line's ⓘ).
 */
const SAID_ELSEWHERE = [
  /^This range ends at the newest day/i,
  /^RPM is revenue per 1,000/i,
  /^Pragnatics RPM is revenue per 1,000/i,
  /^Viewability: where a network gives/i,
  /^Days are .* time/i,
];

/**
 * The quiet notes at the bottom: the answer's `pageNotes` (written for
 * people) with readable dates, then the plain words for facts only its
 * `notes` have, each once, leaving out the ones the page already says
 * elsewhere (no data, the days that can still change over the chart, the
 * newest day, what RPM is, the time zone).
 */
export function footNotes(meta: AdsMeta | undefined): string[] {
  if (!meta) return [];
  const own = meta.pageNotes
    .filter(
      (n) =>
        !FRESH.test(n) &&
        !NO_DATA.test(n) &&
        !PENDING.test(n) &&
        !INCOMPLETE.test(n) &&
        !SAID_ELSEWHERE.some((r) => r.test(n)),
    )
    .map(readableDays);
  const extra = FROM_NOTES.filter(([re]) => meta.notes.some((n) => re.test(n))).map(
    ([, text]) => text,
  );
  return [...new Set([...own, ...extra])];
}

/**
 * Numbers a network gives days later than its revenue (Mediavine's
 * pageviews and sessions come from Google Analytics about two days late):
 * on a day with revenue they can still be missing.
 */
export const LATE: ReadonlySet<string> = new Set([
  "networkPageviews",
  "sessions",
  "monetizable_sessions",
]);

/**
 * The quiet line while the sync reads older days again for the new numbers,
 * else null.
 */
export function pendingNote(meta: Pick<AdsMeta, "metricsPendingDays"> | undefined): string | null {
  const n = meta?.metricsPendingDays ?? 0;
  return n > 0
    ? `Pragnatics is reading older days again to add the new numbers (${fullNumber(n)} ${n === 1 ? "day" : "days"} left).`
    : null;
}

/**
 * The quiet line when some days' numbers never came (the network didn't send
 * them after several tries), else null.
 */
export function incompleteNote(
  meta: Pick<AdsMeta, "metricsIncompleteDays"> | undefined,
): string | null {
  const n = meta?.metricsIncompleteDays ?? 0;
  return n > 0
    ? `Some numbers are missing for ${fullNumber(n)} ${n === 1 ? "day" : "days"}: the network didn't send them.`
    : null;
}
