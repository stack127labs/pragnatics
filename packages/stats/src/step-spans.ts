// A chart step's exact instants (compare-tool.ts, mixed.ts).
//
// A mixed range's parts (meta.parts) each count their own days: raw days in
// the project's time zone, totals days counted whole in the connector's
// (the old rule, without hours). Where two such parts meet, a step can hold
// a piece of a step of each zone: India's 24 November from 10:30 only, or
// New York's whole 9 December plus India's 9 December up to 10:30 (34.5
// hours). Such a day is not one day of any clock, so it is never drawn: it
// has no instants here (stepSpans), and mixed charts leave it blank
// (chartSteps). A week or month that is off by less than a day (the seam
// moves its edge by the zones' few hours) is drawn, with its exact instants.

import { dayStart } from "./hours.ts";
import { joinSpans, type Span, stepInstant } from "./not-in-yet.ts";
import { addDays, type Step } from "./range.ts";
import type { Meta } from "./stats.ts";

/** A chart's step: its time and its instants (the spans it counts). */
export interface StepSpans {
  time: string;
  spans: Span[];
}

/** The first day of the step after a day, week or month step's first day. */
const nextStepDay = (day: string, step: Step) => {
  if (step === "day") return addDays(day, 1);
  if (step === "week") return addDays(day, 7);
  const [y = 0, m = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};

type Answer = {
  meta: Pick<Meta, "parts" | "range" | "timeZone">;
  step: Step;
  points: { time: string }[];
};

/** The runs of instants an answer counted, each in the time zone of its days. */
const runsOf = ({ meta }: Answer) =>
  (meta.parts
    ? meta.parts.flatMap((p) =>
        p.unavailable || !p.from || !p.to
          ? []
          : [{ tz: p.timeZone ?? meta.timeZone, from: p.from, to: p.to }],
      )
    : [{ tz: meta.timeZone, from: meta.range.from, to: meta.range.to }]
  ).map((r) => ({ tz: r.tz, from: Date.parse(r.from), to: Date.parse(r.to) }));

/** A day in ms: a week or month step off by less than this is still drawn. */
const DAY = 86_400_000;

/**
 * Where two parts' days meet inside a chart step, in two time zones: the
 * exact instants the step holds (ISO, [from, to)) and the time zones of its
 * first and last pieces (the earlier part's, then the later part's).
 */
export interface Seam {
  from: string;
  to: string;
  fromTimeZone: string;
  toTimeZone: string;
}

/**
 * What a chart step is:
 * - `whole`: one whole step of one clock (or all of it the range holds).
 * - `seam`: a week or month where two parts in two time zones meet, short
 *   or long by less than a day: drawn, its numbers the exact count of its
 *   instants (`seam` names them).
 * - `blankSeam`: a day (or a week or month off by a day or more) where two
 *   parts in two time zones meet: blank.
 * - `gap`: a step a left-out part cuts (meta.parts unavailable): blank.
 * - `empty`: no instants of any part (all left out, or outside the range).
 */
export type StepKind = "whole" | "seam" | "blankSeam" | "gap" | "empty";

/**
 * Each step's instants (the step in the time zone of each run that counted
 * it, cut to that run) and its kind. Whole: inside one day, week or month
 * of one of the runs' time zones, and all of it but what the range's own
 * start or end cuts off (never a piece of a step of one clock, nor more
 * than one step). Hours are always whole (each run's own hours).
 */
export function chartSteps(
  answer: Answer,
): { time: string; spans: Span[]; kind: StepKind; seam?: Seam }[] {
  const { step, points } = answer;
  const runs = runsOf(answer).sort((a, b) => a.from - b.from);
  const from = Math.min(...runs.map((r) => r.from));
  const to = Math.max(...runs.map((r) => r.to));
  const zones = [...new Set(runs.map((r) => r.tz))];
  const endOf = (time: string, tz: string, next: string | undefined, runTo: number) =>
    step === "hour"
      ? next
        ? stepInstant(next, tz)
        : runTo
      : dayStart(nextStepDay(time.slice(0, 10), step), tz);
  // Where two runs in two time zones touch: the earlier run's end.
  const meets = runs.flatMap((r, i) => {
    const n = runs[i + 1];
    return n && r.to === n.from && r.tz !== n.tz ? [{ at: r.to, before: r.tz, after: n.tz }] : [];
  });
  return points.map((p, i) => {
    const next = points[i + 1]?.time;
    const spans = joinSpans(
      runs.flatMap((run) => {
        const a = Math.max(stepInstant(p.time, run.tz), run.from);
        const b = Math.min(endOf(p.time, run.tz, next, run.to), run.to);
        return a < b ? [{ from: a, to: b }] : [];
      }),
    );
    const base = { time: p.time, spans };
    if (step === "hour") return { ...base, kind: "whole" as const };
    if (!spans.length) return { ...base, kind: "empty" as const };
    const only = spans.length === 1 ? (spans[0] as Span) : undefined;
    const start = (tz: string) => Math.max(stepInstant(p.time, tz), from);
    const end = (tz: string) => Math.min(endOf(p.time, tz, next, to), to);
    // Inside one clock's step, each end that step's own edge or the range's.
    const whole =
      !!only &&
      zones.some(
        (tz) =>
          stepInstant(p.time, tz) <= only.from &&
          only.to <= endOf(p.time, tz, next, to) &&
          (only.from === start(tz) || only.from === from) &&
          (only.to === end(tz) || only.to === to),
      );
    if (whole) return { ...base, kind: "whole" as const };
    const lo = Math.min(...zones.map((tz) => stepInstant(p.time, tz)));
    const hi = Math.max(...zones.map((tz) => endOf(p.time, tz, next, to)));
    const meet = meets.find((m) => lo < m.at && m.at < hi);
    if (!meet) return { ...base, kind: "gap" as const };
    const first = spans[0] as Span;
    const last = spans.at(-1) as Span;
    const seam: Seam = {
      from: new Date(first.from).toISOString(),
      to: new Date(last.to).toISOString(),
      fromTimeZone: meet.before,
      toTimeZone: meet.after,
    };
    // A week or month from one clock's step start to the other's step end,
    // off by less than a day from the first clock's step (as the range cuts it).
    const near =
      (step === "week" || step === "month") &&
      !!only &&
      only.from === start(meet.before) &&
      only.to === end(meet.after) &&
      Math.abs(only.to - only.from - (end(meet.before) - start(meet.before))) < DAY;
    return { ...base, kind: near ? ("seam" as const) : ("blankSeam" as const), seam };
  });
}

/**
 * Each chart step's exact instants: the step in the time zone of each run of
 * days that counted it (a part of a mixed range: GA4's totals days in its
 * own time zone, raw days in the project's), cut to that run's instants.
 * A step two parts share (where they meet) has both pieces when together
 * they are one whole step, or a week or month off by less than a day; else
 * none: it is not drawn.
 */
export function stepSpans(answer: Answer): StepSpans[] {
  return chartSteps(answer).map((x) => ({
    time: x.time,
    spans: x.kind === "whole" || x.kind === "seam" ? x.spans : [],
  }));
}
