import { type DaysAsk, windowDays as windowDaysOf } from "@pragnatics/core/zone-ask";
import type { Filter } from "../filters.ts";
import { dayStart, type TotalsHours, type Window } from "../hours.ts";
import { addDays, type DateRange } from "../range.ts";
import {
  askedNote,
  askRangeVisitors,
  askStepVisitors,
  countedNote,
  fallbackNote,
  GROUP_DAYS,
  type RangeVisitorsAnswer,
  type StepVisitorsAnswer,
  type StepVisitorsAsk,
  stepsAskedNote,
  stepsFallbackNote,
  wholeDaysNote,
  wholeStepsNote,
} from "../range-visitors.ts";
import type { OtherWindow, StatsStores } from "../stats.ts";
import { isoOf, later, sooner } from "./dates.ts";
import { ga4Counted, type TotalsMetrics } from "./metrics.ts";
import { pushOnce } from "./notes.ts";
import { connectorZoneOn } from "./property-changes.ts";
import type { Totals } from "./question.ts";
import type { Bounds } from "./visitors.ts";

/** The longest project day (25 hours, the day clocks go back), in milliseconds. */
const ONE_DAY_MS = 25 * 3_600_000;

/**
 * Asks the connector for its own visitors of [start, end) (its days) with the
 * filters; `visits`: its visits are needed too (a kept answer without them is
 * asked again).
 */
export async function askRange(
  s: StatsStores,
  t: Totals,
  filters: Filter[],
  range: DateRange,
  visits: boolean,
  /** Exact instants (days cut by hours): asked as those hours of the connector's days. */
  cover: Window | null = null,
): Promise<RangeVisitorsAnswer> {
  const ask = (window: Window | null) =>
    askRangeVisitors(
      {
        projectId: t.projectId,
        connector: t.connector,
        ...(window ? windowAsk(t, window) : { start: range.start, end: range.end }),
        filters,
        visits,
      },
      s.rangeVisitors,
    );
  // A page group: GA4's whole days, as its stored answers (askedSteps),
  // except one project day (today, yesterday, a one-day range): GA4's whole
  // days are then up to a day off the hours its other numbers count (New
  // York's today against India's today), so its exact hours are asked, and
  // only when GA4 can't count them its whole days, with the usual note.
  if (cover && cover.to - cover.from > ONE_DAY_MS && filters.some((f) => f.field === "group")) {
    const whole = await ask(null);
    return "visitors" in whole ? { ...whole, whole: GROUP_DAYS } : whole;
  }
  const a = await ask(cover);
  if (!cover || "visitors" in a || a.quiet) return a;
  // The exact hours could not be counted (GA4 left data out of a long range,
  // or did not answer): the range's dates as the connector's whole days, as
  // before hours existed. Never a range where
  // that number was exact.
  const whole = await ask(null);
  return "visitors" in whole ? { ...whole, whole: a.reason } : a;
}

/** A range ask of exact instants: the connector's days that hold them, and the instants. */
export function windowAsk(t: Pick<Totals, "tz" | "connector">, w: Window) {
  // Built in @pragnatics/core, as the sync builds the presets it asks ahead.
  return windowDaysOf(w, connectorZoneOn(t.connector), t.tz) as Required<DaysAsk>;
}

/**
 * Visits that are a range: rows of several pages (or events) added up, which
 * count a visit with two of them twice (TOTALS_NOTES.split). The connector
 * can be asked for its own number.
 */
export const visitsRanged = (m: { visits: number | null; visitsAtLeast?: number }) =>
  m.visits === null && m.visitsAtLeast !== undefined;

/**
 * The connector's own visits for numbers whose visits were a range: with a
 * page or page group filter, the visits with a page view of a matching page
 * (GA4 is asked for page_view events only, as raw days count visits); with an
 * event filter, the visits with a matching event. Pages per visit again
 * (`perVisit`, when the visits cover the same days as the pageviews): the
 * matching pageviews over those visits, as raw days count it. The engagement
 * numbers stay null: the connector was not asked for the engaged visits and
 * time of those visits.
 */
export function exactVisits(m: TotalsMetrics, visits: number, perVisit: boolean) {
  m.visits = visits;
  delete m.visitsAtLeast;
  delete m.visitsAtMost;
  if (perVisit && m.pageviews !== null)
    m.pagesPerVisit = visits ? Math.round((m.pageviews / visits) * 100) / 100 : null;
}

/**
 * Overview numbers whose visitors are not exact (a range that is not one day,
 * ISO week or month, or several values together), or whose visits are a range
 * (visitsRanged): the connector's own numbers for the range when it can give
 * them, with a note each; else the range stays, and a note says why. `what`
 * names the compared period in notes. True when visitors got a number.
 */
export async function askedVisitors(
  s: StatsStores,
  t: Totals,
  filters: Filter[],
  list: {
    m: TotalsMetrics;
    range: DateRange;
    what: string;
    cover?: Window | null;
    /** The connector's own stored visitors of the asked dates, as before hours (exact). */
    stored?: number;
    /**
     * The stored rows of the period are not copied yet (pagesBlanked): its
     * visits are asked too, and when the connector can't answer, the note
     * on the rows not copied says enough.
     */
    blank?: boolean;
    /** GA4 counted the number a little earlier (RangeVisitorsAnswer countedAt): when. */
    counted?: (at: string) => void;
    /** A number of other instants than `cover` (GA4's whole days): which (Meta otherWindow). */
    other?: (name: OtherWindow) => void;
  }[],
  notes: string[],
) {
  if (t.metricPages !== undefined) return false;
  // Asked also when the stored breakdown has no visitors at all (no bounds):
  // the connector can still count the range's people with the filters.
  const open = list
    .map((x) => ({
      ...x,
      visitors: x.m.visitors === null,
      visits: visitsRanged(x.m) || (!!x.blank && x.m.visits === null),
    }))
    .filter((x) => x.visitors || x.visits);
  const answers = await Promise.all(
    open.map((x) => askRange(s, t, filters, x.range, x.visits, x.cover ?? null)),
  );
  // Days cut by hours: the numbers are the project's days, in its time zone.
  const zone = (x: { cover?: Window | null }) =>
    x.cover && t.hours ? { tz: t.hours.ptz, own: false } : { tz: t.tz, own: true };
  const filtered = filters.length > 0;
  open.forEach((x, i) => {
    const a = answers[i] as RangeVisitorsAnswer;
    const { start, end } = x.range;
    if ("visitors" in a) {
      const z = a.whole ? { tz: t.tz, own: true } : zone(x);
      const note = (name: "visitors" | "visits") =>
        a.whole
          ? wholeDaysNote(t.tz, a.whole, x.what, name)
          : askedNote(start, end, z.tz, filtered, x.what, name, z.own);
      if (x.visitors) {
        x.m.visitors = a.visitors;
        delete x.m.visitorsAtLeast;
        delete x.m.visitorsAtMost;
        pushOnce(notes, note("visitors"));
        if (a.whole) x.other?.("visitors");
      }
      if (x.visits && a.visits !== undefined) {
        // Whole days: the visits cover other hours than the pageviews.
        exactVisits(x.m, a.visits, !a.whole);
        pushOnce(notes, note("visits"));
        if (a.whole) x.other?.("visits");
      }
      if (a.countedAt && (x.visitors || (x.visits && a.visits !== undefined))) {
        pushOnce(notes, countedNote(a.countedAt, t.hours?.ptz ?? t.tz, x.what));
        x.counted?.(a.countedAt);
      }
    } else if (!a.quiet && !x.blank) {
      // Neither the exact hours nor the whole days could be asked: the
      // stored visitors of the connector's whole days, as before hours, when
      // they are one exact number, never a range.
      // A stored 0 beside page views is a day whose rows aren't copied yet
      // (GA4's today, before its first page report), never 0 people: no
      // number and no range ("at least 0" says nothing).
      const none = x.stored === 0 && (x.m.pageviews ?? 0) > 0;
      if (none) {
        delete x.m.visitorsAtLeast;
        delete x.m.visitorsAtMost;
      }
      if (x.visitors && x.stored !== undefined && !none) {
        x.m.visitors = x.stored;
        delete x.m.visitorsAtLeast;
        delete x.m.visitorsAtMost;
        pushOnce(notes, wholeDaysNote(t.tz, a.reason, x.what));
        if (x.cover) x.other?.("visitors");
      } else if (x.visitors)
        notes.push(fallbackNote(start, end, a.reason, x.what, x.m.visitorsAtLeast !== undefined));
      if (x.visits) notes.push(fallbackNote(start, end, a.reason, x.what, true, "visits"));
    }
  });
  return open.some((x) => x.visitors && x.m.visitors !== null);
}

/** Stored visitors as before hours, when they are one exact number: `{ stored }`. */
export const exactOf = (b: Bounds | undefined): { stored?: number } =>
  b && b.atMost !== null && b.atLeast === b.atMost ? { stored: b.atLeast } : {};

/** One chart step: its first day (not cut to the range) and its numbers. */
type StepPoint = { first: string; m: TotalsMetrics };

/**
 * Chart steps whose visitors are not exact (several values together, a step
 * cut by the range, a breakdown without visitors), or whose visits are a
 * range (visitsRanged): the connector's own numbers for every such step,
 * asked at once per period, with a note; else their range stays, and a note
 * says why. `perVisit`: the steps' visits cover the same days as their
 * pageviews (exactVisits). True when any step got visitors.
 */
export async function askedSteps(
  s: StatsStores,
  t: Pick<Totals, "projectId" | "connector" | "tz" | "metricPages"> & {
    hours?: Pick<TotalsHours, "ptz">;
  },
  filters: Filter[],
  step: StepVisitorsAsk["step"],
  list: {
    steps: StepPoint[];
    range: DateRange;
    what: string;
    /** Each step's exact instants (hours cut the days): StepVisitorsAsk.windows. */
    windows?: Record<string, { from: string; to: string }>;
    /** A step's stored visitors as before hours (exact), by its first day. */
    stored?: Record<string, number>;
    /** Steps of other instants than their `windows` (GA4's whole days): which numbers (Meta otherWindow). */
    other?: (name: OtherWindow) => void;
  }[],
  notes: string[],
  perVisit = true,
  /** Steps GA4 counted a little earlier (StepVisitorsAnswer countedAt): when (the oldest). */
  counted?: (at: string) => void,
) {
  if (t.metricPages !== undefined) return false;
  // GA4's week dimension (and the weeks the sync keeps) are ISO weeks,
  // Monday to Sunday: weeks that start on another day are asked step by step
  // for their own instants, the connector's whole days when hours don't cut
  // them (as before page groups' kept weeks).
  const isoWeeks =
    step !== "week" ||
    list.every((x) => x.steps.every((p) => new Date(`${p.first}T00:00:00Z`).getUTCDay() === 1));
  const zoneOn = connectorZoneOn(t.connector);
  const ownWindows = (steps: StepPoint[], range: DateRange) =>
    Object.fromEntries(
      steps.map((p) => {
        const start = later(p.first, range.start);
        const end = sooner(addDays(p.first, 7), range.end);
        return [
          p.first,
          {
            from: isoOf(dayStart(start, zoneOn(start))),
            to: isoOf(dayStart(end, zoneOn(end))),
          },
        ];
      }),
    );
  const asks = list
    .map((x) => {
      const visitors = x.steps.filter((p) => p.m.visitors === null);
      const visits = x.steps.filter((p) => visitsRanged(p.m));
      const open = x.steps.filter((p) => visitors.includes(p) || visits.includes(p));
      const own = !x.windows && !isoWeeks;
      return {
        ...x,
        ...(own ? { windows: ownWindows(open, x.range) } : {}),
        /** Windows of the connector's own whole days (weeks not ISO weeks), not cut by hours. */
        own,
        visitors,
        visits,
        open,
      };
    })
    .filter((x) => x.open.length > 0);
  // A page group's day, ISO week and month steps are GA4's own days (asked
  // ahead and stored by the sync, ga4-group-visitors.ts), never cut by hours:
  // one consistent line, with one note, instead of steps missing the time limit.
  const groupDays = step !== "hour" && isoWeeks && filters.some((f) => f.field === "group");
  const answers = await Promise.all(
    asks.map((x) =>
      askStepVisitors(
        {
          projectId: t.projectId,
          connector: t.connector,
          start: x.range.start,
          end: x.range.end,
          filters,
          visits: x.visits.length > 0,
          step,
          steps: x.open.map((p) => p.first),
          ...(x.windows && !groupDays ? { ...windowDays(t, x.windows), windows: x.windows } : {}),
        },
        s.rangeVisitors,
      ),
    ),
  );
  // Steps of exact hours the connector could not count (GA4 left data out,
  // or did not answer): their dates as the connector's whole days, asked
  // without hours, as before hours existed.
  const wholes = await Promise.all(
    asks.map(async (x, i) => {
      const a = answers[i] as StepVisitorsAnswer;
      if (!x.windows || x.own || step === "hour" || (!("visitors" in a) && a.quiet)) return null;
      if (groupDays)
        return "visitors" in a
          ? {
              keys: new Set([...Object.keys(a.visitors), ...Object.keys(a.visits ?? {})]),
              why: GROUP_DAYS,
            }
          : null;
      const got = "visitors" in a ? a : null;
      const left = x.open.filter(
        (p) =>
          (x.visitors.includes(p) && got?.visitors[p.first] === undefined) ||
          (x.visits.includes(p) && got?.visits?.[p.first] === undefined),
      );
      if (!left.length) return null;
      const b = await askStepVisitors(
        {
          projectId: t.projectId,
          connector: t.connector,
          start: x.range.start,
          end: x.range.end,
          filters,
          visits: x.visits.length > 0,
          step,
          steps: left.map((p) => p.first),
        },
        s.rangeVisitors,
      );
      if (!("visitors" in b)) return null;
      const merged = {
        visitors: { ...(got?.visitors ?? {}) },
        visits: { ...(got?.visits ?? {}) },
        saved: false,
      };
      const keys = new Set<string>();
      for (const p of left) {
        const v = b.visitors[p.first];
        if (v !== undefined && merged.visitors[p.first] === undefined) {
          merged.visitors[p.first] = v;
          keys.add(p.first);
        }
        const w = b.visits?.[p.first];
        if (w !== undefined && merged.visits[p.first] === undefined) {
          merged.visits[p.first] = w;
          keys.add(p.first);
        }
      }
      if (!keys.size) return null;
      answers[i] = { ...merged, ...(b.missing ? { missing: b.missing } : {}) };
      return { keys, why: got ? (got.missing ?? "") : (a as { reason: string }).reason };
    }),
  );
  let any = false;
  const filtered = filters.length > 0;
  // Steps neither asked way could count: their stored visitors of the
  // connector's whole days, as before hours, when one exact number.
  const storedSteps = (x: (typeof asks)[number], why: string) => {
    let n = 0;
    for (const p of x.visitors) {
      const v = x.stored?.[p.first];
      if (p.m.visitors !== null || v === undefined) continue;
      p.m.visitors = v;
      delete p.m.visitorsAtLeast;
      delete p.m.visitorsAtMost;
      ga4Counted(p.m, "visitors");
      n++;
    }
    if (n) pushOnce(notes, wholeStepsNote(n, t.tz, why, x.what));
    if (n && x.windows && !x.own) x.other?.("visitors");
    any ||= n > 0;
  };
  asks.forEach((x, i) => {
    const a = answers[i] as Awaited<ReturnType<typeof askStepVisitors>>;
    const whole = wholes[i];
    // Steps asked by their instants are the project's, in its time zone.
    const zone = x.windows && !x.own && t.hours ? t.hours.ptz : t.tz;
    const own = x.own || !(x.windows && t.hours);
    if ("visitors" in a) {
      let n = 0;
      let w = 0;
      for (const p of x.visitors) {
        const v = a.visitors[p.first];
        if (v === undefined) continue;
        p.m.visitors = v;
        delete p.m.visitorsAtLeast;
        delete p.m.visitorsAtMost;
        ga4Counted(p.m, "visitors");
        if (whole?.keys.has(p.first)) w++;
        else n++;
      }
      if (n) notes.push(stepsAskedNote(n, step, zone, filtered, x.what, "visitors", own));
      if (w && whole) {
        pushOnce(notes, wholeStepsNote(w, t.tz, whole.why, x.what));
        x.other?.("visitors");
      }
      if (a.countedAt) {
        pushOnce(notes, countedNote(a.countedAt, t.hours?.ptz ?? t.tz, x.what));
        counted?.(a.countedAt);
      }
      const missing = a.missing ?? "it gave no number for them";
      storedSteps(x, missing);
      // Steps the connector gave no number for keep their range.
      const left = x.visitors.filter((p) => p.m.visitors === null);
      if (left.length)
        notes.push(
          stepsFallbackNote(
            left.length,
            missing,
            x.what,
            left.some((p) => p.m.visitorsAtLeast !== undefined),
          ),
        );
      let nv = 0;
      let wv = 0;
      for (const p of x.visits) {
        const v = a.visits?.[p.first];
        if (v === undefined) continue;
        const asWhole = whole?.keys.has(p.first) ?? false;
        exactVisits(p.m, v, perVisit && !asWhole);
        ga4Counted(p.m, "visits");
        if (asWhole) wv++;
        else nv++;
      }
      if (nv) notes.push(stepsAskedNote(nv, step, zone, filtered, x.what, "visits", own));
      if (wv && whole) {
        pushOnce(notes, wholeStepsNote(wv, t.tz, whole.why, x.what, "visits"));
        x.other?.("visits");
      }
      const leftVisits = x.visits.length - nv - wv;
      if (leftVisits) notes.push(stepsFallbackNote(leftVisits, missing, x.what, true, "visits"));
      any ||= n + w > 0;
    } else if (!a.quiet) {
      storedSteps(x, a.reason);
      const left = x.visitors.filter((p) => p.m.visitors === null);
      if (left.length)
        notes.push(
          stepsFallbackNote(
            left.length,
            a.reason,
            x.what,
            left.some((p) => p.m.visitorsAtLeast !== undefined),
          ),
        );
      if (x.visits.length)
        notes.push(stepsFallbackNote(x.visits.length, a.reason, x.what, true, "visits"));
    }
  });
  return any;
}

/** The connector's days that hold every window (ISO instants) of a step ask. */
function windowDays(
  t: Pick<Totals, "tz" | "connector">,
  windows: Record<string, { from: string; to: string }>,
) {
  const list = Object.values(windows);
  const from = Math.min(...list.map((w) => Date.parse(w.from)));
  const to = Math.max(...list.map((w) => Date.parse(w.to)));
  const { start, end } = windowAsk(t, { from, to });
  return { start, end };
}
