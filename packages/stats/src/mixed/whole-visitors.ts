// The connector's own visitors for a whole mixed range, since visitors cannot be added across parts.

import type { CopyProfile } from "@pragnatics/analytics";
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import type { DateRange, WeekStart } from "../range.ts";
import { askedNote, countedNote, fallbackNote, wholeDaysNote } from "../range-visitors.ts";
import type { Meta, Metrics, StatsQuery, StatsStores } from "../stats.ts";
import {
  askRange,
  cutDays,
  exactVisits,
  otherWindowOf,
  resolveTotals,
  retentionKeptFrom,
  storedPeriodVisitors,
  type Totals,
  type TotalsMetrics,
  visitsRanged,
  whoseZone,
} from "../totals.ts";
import { lastDay } from "./answer-parts.ts";
import type { Split } from "./split-range.ts";

/** The project's time zone, the connector and its counting copy's profile (stats.ts, pick). */
export interface Picked {
  tz: string;
  /** The project's own time zone, for notes, when `tz` is another (a chart drawn in GA4's days). */
  projectTz?: string;
  /** The day the project's weeks start on (absent: Monday). */
  weekStart?: WeekStart;
  connector: AnalyticsConnectorRow;
  profile: CopyProfile;
}

/** The whole range as the connector's own days, to read its stored or asked visitors. */
export function wholeTotals(q: StatsQuery, range: DateRange, picked: Picked): Totals {
  const totals = picked.profile.totals ?? {
    from: range.start,
    to: range.start,
    firstData: null,
    spans: [],
    numbers: [],
    kinds: {},
    periodKinds: [],
  };
  return resolveTotals(
    { ...q, range: { from: range.start, to: lastDay(range.end) }, compare: "none" },
    picked.connector,
    picked.tz,
    totals,
    picked.weekStart,
    retentionKeptFrom(picked.profile, picked.connector),
    picked.projectTz,
  );
}

/** Where the connector's days and the project's differ, what the visitors cover. */
export const zoneNote = (t: Totals, projectTz: string, name = "visitors") =>
  t.tz === projectTz
    ? ""
    : ` The connector's days are in ${t.tz} and ${whoseZone(t, projectTz)} in ${projectTz}: ${name} ${name.includes(" and ") ? "cover" : "covers"} the connector's whole days ${t.range.start} to ${lastDay(t.range.end)}, while the other numbers cover the parts' exact times (meta.parts)${name.includes("visits") ? ", so pagesPerVisit stays null" : ""}.`;

/**
 * The headline visitors of a mixed range: a stored ISO week or month of the
 * connector, else the connector's own number asked for the range. Not exact
 * (the connector cannot answer): the range of the parts stays.
 *
 * Visits that are a range (a totals part's rows of several pages or events:
 * visitsRanged) come from the same question: the connector's own visits of
 * the whole range. Its Data API counts every day, raw or not, so there is no
 * need to ask for the totals parts alone and add the raw parts' visits (a
 * visit is in one day, so that would add up too, but it is more questions for
 * the same number). Raw parts count the export's sessions (`ga_session_id`)
 * that had a matching pageview. With a page or page group filter GA4 is asked
 * for page_view events only, so its visits (and visitors) are the sessions
 * with a page view of a matching page: the same rule. (Without a filter the
 * parts' visits are exact and added, never asked.)
 */
export async function wholeVisitors(
  s: StatsStores,
  q: StatsQuery,
  split: Split,
  picked: Picked,
  m: Metrics,
  meta: Meta & { notes: string[] },
) {
  const { notes } = meta;
  const other = otherWindowOf(meta);
  const filters = q.filters ?? [];
  const t = wholeTotals(q, split.range, picked);
  // With hours, the project's exact instants are asked.
  const cover = t.hours && cutDays(t) ? (t.hours.windows[0] ?? null) : null;
  const exact = (v: number) => {
    m.visitors = v;
    delete m.visitorsAtLeast;
    delete m.visitorsAtMost;
  };
  if (m.visitors === null && !cover) {
    const stored = await storedPeriodVisitors(s, t, filters, [{ id: "0", ...split.range }]).catch(
      () => new Map<string, number>(),
    );
    const week = stored.get("0");
    if (week !== undefined) {
      exact(week);
      if (t.tz !== picked.tz) other("visitors");
      notes.push(
        `visitors is the connector's own number for this ISO week or month (its days), stored over raw and totals days alike.${zoneNote(t, picked.tz)}`,
      );
    }
  }
  const visitors = m.visitors === null;
  const visits = visitsRanged(m as unknown as TotalsMetrics);
  if (!visitors && !visits) return;
  const { start, end } = split.range;
  const filtered = filters.length > 0;
  const a = await askRange(s, t, filters, split.range, visits, cover);
  if ("visitors" in a) {
    // The exact hours could not be counted: the connector's whole days answered (askRange).
    const hours = cover && !a.whole;
    // GA4's whole days, or its own days in another time zone: other instants than the range's.
    const elsewhere = !!a.whole || (!hours && t.tz !== picked.tz);
    if (visitors) {
      exact(a.visitors);
      if (elsewhere) other("visitors");
      notes.push(
        a.whole
          ? wholeDaysNote(t.tz, a.whole)
          : hours
            ? askedNote(start, end, picked.tz, filtered, "", "visitors", false)
            : `${askedNote(start, end, t.tz, filtered)}${zoneNote(t, picked.tz)}`,
      );
    }
    if (visits && a.visits !== undefined) {
      exactVisits(m as unknown as TotalsMetrics, a.visits, t.tz === picked.tz || !!hours);
      if (elsewhere) other("visits");
      const n = a.whole
        ? wholeDaysNote(t.tz, a.whole, "", "visits")
        : hours
          ? askedNote(start, end, picked.tz, filtered, "", "visits", false)
          : `${askedNote(start, end, t.tz, filtered, "", "visits")}${zoneNote(t, picked.tz, "visits")}`;
      if (!notes.includes(n)) notes.push(n);
    }
    if (a.countedAt && (visitors || (visits && a.visits !== undefined))) {
      const n = countedNote(a.countedAt, picked.tz);
      if (!notes.includes(n)) notes.push(n);
      meta.countedAt = a.countedAt;
    }
  } else if (!a.quiet) {
    if (visitors) notes.push(fallbackNote(start, end, a.reason));
    if (visits) notes.push(fallbackNote(start, end, a.reason, "", true, "visits"));
  }
}
