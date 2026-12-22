// Numbers GA4 has not sent yet: marks them unknown in overviews, list rows and chart steps.

import {
  ga4InUntil,
  joinSpans,
  notInYetNote,
  pagesNote,
  pagesNotIn,
  periodIn,
  type Span,
  spanIn,
  stepInstant,
} from "../not-in-yet.ts";
import { type Step, today } from "../range.ts";
import {
  countedSteps,
  kindFor,
  pagesBlanked,
  resolveTotals,
  retentionKeptFrom,
  stepCuts,
} from "../totals.ts";
import { type Meta, type OverTime, type Overview, unknownNumbers } from "./answer.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { type Picked, pick, route } from "./route.ts";

/**
 * The instants a page or page group question's page data isn't copied yet
 * (compare-tool.ts): GA4's page report days not copied whole (pagesNotIn),
 * as the question counts them (`step`: a chart's step, whose steps cut
 * days). Empty when the question reads no page data, for another connector,
 * or when everything is copied. A comparison of two tools needs none of
 * these (not even the small part a change tolerates).
 */
export async function pageGapsOf(s: StatsStores, q: StatsQuery, step?: Step): Promise<Span[]> {
  const now = (q.now ?? new Date()).getTime();
  try {
    const p = await pick(s, q);
    return (await pagesOf(s, q, p, now, step)) ?? [];
  } catch {
    // Can't tell: the whole time isn't known to be copied.
    return [{ from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY }];
  }
}

/**
 * Numbers GA4 has not sent yet (lateMarks): unknown, not 0, and no change
 * against part of a period. Changes `answer` in place.
 */
export function lateOverview(
  late: LateMarks | undefined,
  answer: Pick<Overview, "meta" | "current" | "previous" | "change">,
  first: { noData?: boolean; none?: boolean },
) {
  if (!late) return;
  const current = first.none ? null : late.period(answer.meta.range);
  const previous = answer.previous && !first.noData ? late.period(answer.meta.previous) : null;
  // A period only its page reports are missing for: the totals answer made
  // its stored numbers unknown and kept GA4's own visitors (pagesBlanked).
  const kept = (m: object, p: { from: string; to: string } | undefined) =>
    pagesBlanked.has(m) && late.sitePeriod(p) !== "none";
  if (current === "none" && !kept(answer.current, answer.meta.range))
    answer.current = unknownNumbers(answer.current);
  if (previous === "none" && answer.previous && !kept(answer.previous, answer.meta.previous))
    answer.previous = unknownNumbers(answer.previous);
  if ((current || previous) && answer.change) answer.change = unknownNumbers(answer.change);
  late.note(
    current === "none"
      ? late.today
        ? "today"
        : "range"
      : previous === "none"
        ? "earlier"
        : current || previous
          ? "part"
          : null,
  );
}

/**
 * When GA4 has not sent all of an answer's numbers up to now (not-in-yet.ts):
 * how much of a period is in, and the note (first in the notes, and
 * `meta.notInYet`). Undefined when all is in, or for another connector.
 * `step`: a chart's step (the one it was drawn with), whose steps cut days.
 */
export async function lateMarks(s: StatsStores, q: StatsQuery, meta: Meta, step?: Step) {
  // A part of a mixed range: the whole range is marked (mixed.ts adds the parts).
  if (q.part) return undefined;
  const now = (q.now ?? new Date()).getTime();
  const inUntil = await pick(s, q)
    .then(async (p) => ({
      site: await ga4InUntil(s, p.connector, p.profile, now),
      // Never in the way of the site's marks.
      pages: await pagesOf(s, q, p, now, step).catch(() => undefined),
      tz: p.tz,
    }))
    .catch(() => undefined);
  if (!inUntil || (inUntil.site === undefined && inUntil.pages === undefined)) return undefined;
  const { site, pages } = inUntil;
  // What isn't in yet: everything after the site's instant, and each page
  // day not copied whole (each period and step judged by its own days).
  const gaps = joinSpans([
    ...(site !== undefined ? [{ from: site, to: Number.POSITIVE_INFINITY }] : []),
    ...(pages ?? []),
  ]);
  const at = gaps[0]?.from as number;
  // The page reports end first: the note says so, not that GA4 hasn't sent.
  const byPages = pages?.[0] !== undefined && (site === undefined || pages[0].from < site);
  // Not one stretch up to now: the note gives no "up to" time.
  const some = gaps.length > 1 || (gaps[0]?.to ?? now) < now;
  const range = meta.range;
  const rangeTo = Date.parse(range.to);
  const trailingStop = Number.isNaN(rangeTo) ? now : Math.min(now, rangeTo);
  // Only a gap running up to the end of the asked range (capped at now) counts
  // as trailing; an older gap inside the range stays settled.
  const trailingGap = gaps.filter((g) => g.from < trailingStop && g.to >= trailingStop);
  const periodAt = (notIn: number | Span[], p: { from: string; to: string } | undefined) => {
    const from = Date.parse(p?.from ?? "");
    const to = Date.parse(p?.to ?? "");
    return Number.isNaN(from) || Number.isNaN(to) ? null : periodIn(notIn, now, { from, to });
  };
  return {
    at,
    now,
    /** How long [from, to) is not in yet. */
    out: (from: number, to: number) => spanIn(gaps, from, to),
    /** How long [from, to) sits in the trailing gap up to min(now, range.to). */
    trailingOut: (from: number, to: number) => spanIn(trailingGap, from, to),
    /** How long [from, to) GA4 hasn't sent of the site's numbers (page reports aside). */
    siteOut: (from: number, to: number) =>
      site === undefined ? 0 : spanIn([{ from: site, to: Number.POSITIVE_INFINITY }], from, to),
    period: (p: { from: string; to: string } | undefined) => periodAt(gaps, p),
    /** How much of a period GA4 has sent of the site's numbers (page reports aside). */
    sitePeriod: (p: { from: string; to: string } | undefined) =>
      site === undefined ? null : periodAt(site, p),
    /** The asked range is today. */
    today: range.start === range.end && range.start === today(meta.timeZone, new Date(now)),
    note: (what: Parameters<typeof notInYetNote>[0] | null) => {
      if (!what) return;
      const note = byPages
        ? pagesNote(what, at, inUntil.tz, now, some)
        : notInYetNote(what, at, inUntil.tz, now);
      meta.notInYet = note;
      meta.notes = [note, ...(meta.notes ?? []).filter((n) => n !== note)];
    },
  };
}

/**
 * A page or page group question on GA4's totals days: the spans its copied
 * page reports don't hold yet (pagesNotIn). A chart's steps cut days as the
 * chart counts them (`step`); not for an hourly chart, which reads only
 * hours.
 */
async function pagesOf(s: StatsStores, q: StatsQuery, p: Picked, now: number, step?: Step) {
  if (p.connector.type !== "ga4" || !p.profile.totals || step === "hour") return undefined;
  const way = route(q, p);
  const t =
    way.days === "totals"
      ? way.totals
      : way.days === "mixed"
        ? resolveTotals(
            q,
            p.connector,
            p.tz,
            p.profile.totals,
            p.weekStart,
            retentionKeptFrom(p.profile, p.connector),
            p.projectTz,
          )
        : null;
  const pageLike = q.metricFilters?.length
    ? [...(q.filters ?? []), { field: "page" as const, values: ["/"] }]
    : (q.filters ?? []);
  if (!t || kindFor(t, pageLike) !== "page") return undefined;
  return pagesNotIn(s, step ? stepCuts(t, step) : t, p.profile.raw.days, now);
}

/**
 * Numbers not in yet for a list's rows that all ask alike (the groups list:
 * each group's page reports are the same days): lateMarks read once for
 * `q`, and `apply` marks one row's answer as overview() marks it. Undefined
 * when everything of these periods (their meta) is in. `none`: nothing of
 * the asked period is in.
 */
export async function lateRows(
  s: StatsStores,
  q: StatsQuery,
  meta: Pick<Meta, "range" | "previous" | "timeZone">,
) {
  const m = { ...meta } as Meta;
  const late = await lateMarks(s, q, m);
  const current = late?.period(meta.range) ?? null;
  if (!late || (current === null && late.period(meta.previous) === null)) return undefined;
  return {
    none: current === "none",
    apply: <A extends Pick<Overview, "current" | "previous" | "change">>(answer: A): A => {
      const a = { ...answer, meta: m };
      lateOverview(late, a, { noData: meta.previous?.noData });
      return { ...answer, current: a.current, previous: a.previous, change: a.change };
    },
    /** The note (after apply). */
    note: () => m.notInYet,
  };
}

type LateMarks = NonNullable<Awaited<ReturnType<typeof lateMarks>>>;

/**
 * Chart steps GA4 has not sent yet (not-in-yet.ts) are unknown, not 0: a
 * step whose asked days (the step cut to the range: a week that starts
 * before the range counts from the range's start) start after the instant
 * GA4 sent its numbers up to, and an hour that ends after it. A day, week or
 * month GA4 sent part of keeps its numbers. One note when a step had numbers
 * (0s) before, unless the answer already has one (a detail's overview).
 */
export async function lateSteps(
  s: StatsStores,
  q: StatsQuery,
  answer: Pick<OverTime, "meta" | "step" | "points">,
) {
  const late = await lateMarks(s, q, answer.meta, answer.step);
  if (!late) return;
  const tz = answer.meta.timeZone;
  const hourly = answer.step === "hour";
  // How much of a step GA4 hasn't sent: "all" (blanked), "part" (a day,
  // week or month GA4 sent part of: kept, but marked incomplete) or "none".
  const state = (
    time: string | undefined,
    end: string | undefined,
    range: { from: string; to: string } | undefined,
    outOf = late.out,
  ): "all" | "part" | "none" => {
    if (!time) return "none";
    const from = Math.max(stepInstant(time, tz), Date.parse(range?.from ?? "") || -Infinity);
    const to = Math.min(
      end ? stepInstant(end, tz) : Number.NaN,
      Date.parse(range?.to ?? "") || Infinity,
    );
    if (!(from < late.now)) return "none";
    // A step judged by its own instants up to now: an hour when any of it
    // isn't in, any other step when none of it is (as one wholly after the
    // instant GA4 has sent up to).
    const stop = Math.max(Math.min(Number.isNaN(to) ? from + 1 : to, late.now), from + 1);
    const out = outOf(from, stop);
    if (hourly && !Number.isNaN(to)) return out > 0 ? "all" : "none";
    if (out >= stop - from) return "all";
    // Only a trailing gap running up to now marks a step as still in progress;
    // an older page-report gap in the middle of a range stays settled.
    return outOf === late.out && late.trailingOut(from, stop) > 0 ? "part" : "none";
  };
  const open = (...at: Parameters<typeof state>) => state(...at) === "all";
  // A step only its page reports are missing for keeps the numbers GA4
  // itself counted for exactly that step, stored or asked (countedSteps).
  const blank = <T extends object>(
    m: T,
    ...at: [string | undefined, string | undefined, { from: string; to: string } | undefined]
  ): T => {
    const out = unknownNumbers(m);
    const kept = countedSteps.get(m);
    if (!kept || open(...at, late.siteOut)) return out;
    for (const name of kept)
      (out as Record<string, unknown>)[name] = (m as Record<string, unknown>)[name];
    return out;
  };
  const ends = (times: (string | undefined)[], to: string | undefined) =>
    times.map((_, i) => times[i + 1] ?? to);
  const nowEnds = ends(
    answer.points.map((p) => p.time),
    answer.meta.range.to,
  );
  const prevEnds = ends(
    answer.points.map((p) => p.previousTime),
    answer.meta.previous?.to,
  );
  let blanked = false;
  answer.points.forEach((p, i) => {
    const sent = state(p.time, nowEnds[i], answer.meta.range);
    if (sent === "all") {
      if (p.current.pageviews !== null || p.current.visitors !== null) blanked = true;
      p.current = blank(p.current, p.time, nowEnds[i], answer.meta.range);
    } else if (sent === "part") p.incomplete = true;
    if (p.previous && open(p.previousTime, prevEnds[i], answer.meta.previous))
      p.previous = blank(p.previous, p.previousTime, prevEnds[i], answer.meta.previous);
  });
  if (!blanked || answer.meta.notInYet) return;
  late.note(late.period(answer.meta.range) === "none" ? (late.today ? "today" : "range") : "steps");
}
