// The connector's own visitors for an exact range of its days. Visitors are never added up across days, so on totals days a
// range that is not one day, ISO week or month has no exact visitors in the
// stored rows. A connector that can count people over any range (GA4's Data
// API) is asked for it instead. The stats layer never calls a service itself:
// the caller passes `rangeVisitors` in its stores (packages/sync,
// ga4RangeVisitors), which keeps answers and asks the service with a short
// timeout. Without it, or when the service cannot answer, the answer keeps
// visitorsAtLeast and visitorsAtMost, as before.
//
// The same question gives the connector's visits when it can count them
// (GA4's sessions): a visit that saw several matching pages (or events) is
// in each of their stored rows, so those rows give visits only as a range
// (visitsAtLeast, visitsAtMost); the connector counts each such visit once.
// With a page or page group filter it counts only visits (and visitors) with
// a page view of a matching page, as raw days do; the stored page rows also
// count visits with only other events on the page.
//
// When hours cut the connector's days (the project's time zone is not the
// connector's), an ask carries the exact
// instants (`window`): the connector counts only the hours of its days
// [start, end) inside them.

import type { AnalyticsConnectorRow } from "@pragnatics/db";
import type { Filter } from "./filters.ts";
import { addDays } from "./range.ts";

export interface RangeVisitorsAsk {
  projectId: string;
  connector: AnalyticsConnectorRow;
  /** First day, and the day after the last: the connector's own days. */
  start: string;
  end: string;
  filters: Filter[];
  /**
   * The caller needs visits too (the stored rows give them only as a range).
   * Left out: true. A kept answer without visits is asked again only then.
   */
  visits?: boolean;
  /**
   * The exact instants asked (ISO, [from, to)), inside the connector's days
   * [start, end): only their hours count. Left out: the whole days.
   */
  window?: { from: string; to: string };
  /**
   * The caller stops waiting for the connector then (its time for a whole
   * answer, such as the groups list's): a kept answer is still given, and an
   * ask already started goes on and is kept for the next read.
   */
  signal?: AbortSignal;
}

/**
 * The connector's numbers (visits when it can count them), or why there are
 * none (`quiet`: nothing to tell the reader).
 */
export type RangeVisitorsAnswer =
  | {
      visitors: number;
      visits?: number;
      saved: boolean;
      /**
       * The exact hours (`window`) could not be counted (this reason), so the
       * numbers are the connector's whole days [start, end) asked instead, as
       * before hours existed (askRange).
       */
      whole?: string;
      /**
       * A page group's long range: GA4 counted these numbers then (ISO), and
       * its newest hours have moved on since; GA4 counts it again every hour
       * or two (packages/sync, LONG_KEPT_MS).
       */
      countedAt?: string;
    }
  | { reason: string; quiet?: boolean };

/**
 * A chart's steps: the connector's own visitors of each step in [start, end),
 * a step at the range's edge with only its days inside the range.
 */
export interface StepVisitorsAsk extends RangeVisitorsAsk {
  step: "day" | "week" | "month" | "hour";
  /** The steps wanted, by their first day (not cut to the range). */
  steps: string[];
  /**
   * The exact instants of each step (hours cut the connector's days): keyed
   * by the step's key in `steps`, ISO [from, to). Steps not here are asked
   * as the connector's days.
   */
  windows?: Record<string, { from: string; to: string }>;
}

/**
 * The connector's number for the steps asked (by their first day), or why
 * there are none. A step asked but not in `visitors` keeps its range:
 * `missing` says why (GA4 may have withheld it under thresholding).
 */
export type StepVisitorsAnswer =
  | {
      visitors: Record<string, number>;
      visits?: Record<string, number>;
      saved: boolean;
      missing?: string;
      /** A page group's week or month steps counted earlier: the oldest such count (ISO). */
      countedAt?: string;
    }
  | { reason: string; quiet?: boolean };

/**
 * Asks for one range; `steps`, when the connector can, for every step of a
 * chart at once (one question to the connector).
 */
export type RangeVisitors = ((ask: RangeVisitorsAsk) => Promise<RangeVisitorsAnswer>) & {
  steps?: (ask: StepVisitorsAsk) => Promise<StepVisitorsAnswer>;
};

/** Asks the caller's `rangeVisitors`, if any. Never throws. */
export async function askRangeVisitors(
  ask: RangeVisitorsAsk,
  rangeVisitors: RangeVisitors | undefined,
): Promise<RangeVisitorsAnswer> {
  if (!rangeVisitors) return { reason: "not asked", quiet: true };
  try {
    return await rangeVisitors(ask);
  } catch (error) {
    return { reason: (error as Error)?.message ?? String(error) };
  }
}

/** Asks the caller's `rangeVisitors.steps`, if any. Never throws. */
export async function askStepVisitors(
  ask: StepVisitorsAsk,
  rangeVisitors: RangeVisitors | undefined,
): Promise<StepVisitorsAnswer> {
  if (!rangeVisitors?.steps) return { reason: "not asked", quiet: true };
  try {
    return await rangeVisitors.steps(ask);
  } catch (error) {
    return { reason: (error as Error)?.message ?? String(error) };
  }
}

/** "America/New_York" → "New York". */
export const zoneName = (tz: string) => (tz.split("/").pop() ?? tz).replace(/_/g, " ");

/** Reasons that come from GA4 leaving data out of a report (incompleteReasons), not from a failed ask. */
export const leftDataOut = (reason: string) =>
  /^GA4 (sampled|grouped|truncated|gave no rows)/.test(reason);

/** RangeVisitorsAnswer.whole for a page group: its visitors are GA4's own days by design. */
export const GROUP_DAYS = "page groups are counted per GA4 day";

/** The one note for a page group's visitors counted per GA4 day (the project is in another zone). */
export const groupDaysNote = (tz: string) =>
  `GA4 page-group visitors are counted per GA4 day (${zoneName(tz)} time).`;

/**
 * The short note when the exact hours could not be counted and the
 * connector's whole days answer instead (RangeVisitorsAnswer.whole).
 */
export function wholeDaysNote(tz: string, reason: string, what = "", name: AskedName = "visitors") {
  if (reason === GROUP_DAYS) return groupDaysNote(tz);
  const Name = name === "visits" ? "Visits" : "Visitors";
  return `${what}${what ? name : Name} cover GA4's whole days (${zoneName(tz)} time), as GA4 couldn't count your exact hours ${leftDataOut(reason) ? "for a range this long" : "just now"}.`;
}

/** The same for chart steps: their dates counted as the connector's whole days. */
export function wholeStepsNote(
  count: number,
  tz: string,
  reason: string,
  what = "",
  name: AskedName = "visitors",
) {
  if (reason === GROUP_DAYS) return groupDaysNote(tz);
  return `${what}${name === "visits" ? "Visits" : "Visitors"} of ${count} chart ${count === 1 ? "step covers" : "steps cover"} GA4's whole days (${zoneName(tz)} time), as GA4 couldn't count your exact hours ${leftDataOut(reason) ? "for them" : "just now"}.`;
}

const STEP_WORD = { day: "day", week: "week", month: "month", hour: "hour" } as const;

/** Whose days: the connector's own, or the project's (hours cut the connector's days). */
const daysOf = (timeZone: string, own: boolean) =>
  own
    ? `its days, in ${timeZone}`
    : `the project's days, in ${timeZone}, counted from the connector's hours`;

/** A number the connector is asked for. */
export type AskedName = "visitors" | "visits";

/**
 * What the connector's visits are, for a note on them: with a page or page
 * group filter, GA4 is asked for page_view events only (as raw days count).
 */
const VISITS_ARE =
  ": each visit counts once, however many matching pages or events it had (with a page or page group filter, the visits that viewed a matching page; with an event filter, those that had a matching event)";

/** The note for chart steps whose visitors (or visits) the connector gave, one number per step. */
export function stepsAskedNote(
  count: number,
  step: StepVisitorsAsk["step"],
  timeZone: string,
  filtered: boolean,
  what = "",
  name: AskedName = "visitors",
  own = true,
) {
  return `${what}${name} of ${count} chart ${count === 1 ? "step is" : "steps are"} the connector's own number for each ${step === "hour" ? "hour" : `${STEP_WORD[step]}'s days`} (${daysOf(timeZone, own)}; a step at the range's edge only its days inside the range)${filtered ? ", with this question's filters" : ""}, counted by the connector, not added up${name === "visits" ? VISITS_ARE : ""}.`;
}

/** The note when the connector could not be asked for chart steps: their range stays. */
export function stepsFallbackNote(
  count: number,
  reason: string,
  what = "",
  bounds = true,
  name: AskedName = "visitors",
) {
  return `${what}${name} of ${count} chart ${count === 1 ? "step is" : "steps are"} null: the connector could not give its own numbers for them just now (${reason}), ${
    bounds
      ? `so ${name}AtLeast and ${name}AtMost give the range the stored days allow.`
      : `and the stored rows for these filters have no ${name}, so there is no range either.`
  }`;
}

const span = (start: string, end: string) => {
  const last = addDays(end, -1);
  return start === last ? start : `${start} to ${last}`;
};

/** The note for visitors (or visits) the connector gave for the whole range. */
export function askedNote(
  start: string,
  end: string,
  timeZone: string,
  filtered: boolean,
  what = "",
  name: AskedName = "visitors",
  own = true,
) {
  return `${what}${name} for ${span(start, end)} is the connector's own number of ${name} for exactly those days (${daysOf(timeZone, own)})${filtered ? ", with this question's filters" : ""}, counted by the connector over the whole range, not added up${name === "visits" ? VISITS_ARE : ""}.`;
}

/**
 * The note when the connector could not be asked: the range stays, or, when
 * the stored rows have no visitors at all (`bounds` false), visitors stays null.
 */
export function fallbackNote(
  start: string,
  end: string,
  reason: string,
  what = "",
  bounds = true,
  name: AskedName = "visitors",
) {
  return `${what}${name} for ${span(start, end)} is null: the connector could not give its own number for this range just now (${reason}), ${
    bounds
      ? `so ${name}AtLeast and ${name}AtMost give the range the stored days allow.`
      : `and the stored rows for these filters have no ${name}, so there is no range either.`
  }`;
}

/** "14:05": a time of day in `tz`, on a 24-hour clock. */
export function clockTime(iso: string, tz: string) {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
}

/**
 * The note on numbers GA4 counted a little earlier (RangeVisitorsAnswer
 * countedAt): a page group's long range or its weeks and months.
 */
export function countedNote(iso: string, tz: string, what = "", name: AskedName = "visitors") {
  return `${what}${what ? name : name === "visits" ? "Visits" : "Visitors"} are GA4's count at ${clockTime(iso, tz)} (${zoneName(tz)} time): a page group's long ranges, weeks and months use GA4's count from the last 2 hours and a half, so its newest hours may not be in them yet.`;
}

/** The one plain sentence for people beside such a number (its tooltip). */
export const countedTip = (iso: string, tz: string) => `Counted by GA4 at ${clockTime(iso, tz)}.`;
