// The chart over time of a range with both raw and totals days.

import { dayStart } from "../hours.ts";
import { addDays, type Step } from "../range.ts";
import {
  overTime as anyOverTime,
  type Metrics,
  type OverTime,
  type StatsQuery,
  type StatsStores,
  unknownNumbers,
} from "../stats.ts";
import { chartSteps } from "../step-spans.ts";
import {
  askedSteps,
  otherWindowOf,
  storedPeriodVisitors,
  type Totals,
  type TotalsMetrics,
  visitsRanged,
} from "../totals.ts";
import { addParts, noRevenue } from "./add-parts.ts";
import { answerParts, nextMonthStart, oks, partQuery } from "./answer-parts.ts";
import { mixedMeta } from "./meta.ts";
import type { Split } from "./split-range.ts";
import { type Picked, wholeTotals, zoneNote } from "./whole-visitors.ts";

// ---------------------------------------------------------------------------
// 2. Over time
// ---------------------------------------------------------------------------

export async function mixedOverTime(
  s: StatsStores,
  q: StatsQuery & { step?: Step },
  split: Split,
  picked?: Picked,
): Promise<OverTime> {
  const fallback = (() => {
    const days =
      (Date.parse(`${split.range.end}T00:00:00Z`) - Date.parse(`${split.range.start}T00:00:00Z`)) /
      86_400_000;
    return days <= 90 ? "day" : days <= 366 ? "week" : "month";
  })();
  const step: Step = q.step ?? fallback;
  // Parts never ask the connector for their steps' visitors: the steps still
  // without them are asked once below, over the whole range (a step in two
  // parts is asked whole).
  const parts = { ...s, rangeVisitors: undefined };
  const answers = await answerParts(split, (p) => anyOverTime(parts, { ...partQuery(q, p), step }));
  const { meta, clash } = mixedMeta(split, answers);
  // A step in two parts (a week across a switch, or a day where the parts
  // meet in two time zones) is one point with both parts added.
  const points = new Map<string, Metrics>();
  const joined = new Set<string>();
  for (const a of oks(answers))
    for (const p of a.points) {
      const there = points.get(p.time);
      if (there) joined.add(p.time);
      points.set(p.time, there ? addParts<Metrics>(there, p.current) : p.current);
    }
  // A whole ISO week or month in two parts: the connector's own stored number.
  const hourly = split.parts.some((p) => p.totalsBounds);
  if (
    picked &&
    q.metricPages === undefined &&
    !hourly &&
    (step === "week" || step === "month") &&
    !meta.parts?.some((p) => p.unavailable)
  ) {
    const t = wholeTotals(q, split.range, picked);
    const whole = [...joined].flatMap((time) => {
      const start = time.slice(0, 10);
      const end = step === "week" ? addDays(start, 7) : nextMonthStart(start);
      return start >= split.range.start && end <= split.range.end ? [{ id: time, start, end }] : [];
    });
    const stored = whole.length
      ? await storedPeriodVisitors(s, t, q.filters ?? [], whole).catch(() => new Map())
      : new Map<string, number>();
    for (const [time, visitors] of stored) {
      const m = points.get(time);
      if (!m) continue;
      m.visitors = visitors;
      delete m.visitorsAtLeast;
      delete m.visitorsAtMost;
      if (t.tz !== picked.tz) otherWindowOf(meta)("visitors");
    }
    if (stored.size)
      meta.notes?.push(
        `Chart steps that are a whole ISO week or month with both kinds of days use the connector's own visitors for that week or month (its days, in ${t.tz}).`,
      );
  }
  // Steps still without exact visitors (totals days, or both kinds): the
  // connector's own number for each step's days. Steps on raw days only are
  // counted exactly from single visits and keep their count. Not when a part
  // could not answer: its days are left out of the other numbers.
  if (
    picked &&
    q.metricPages === undefined &&
    step !== "hour" &&
    !meta.parts?.some((p) => p.unavailable)
  ) {
    const t = wholeTotals(q, split.range, picked);
    meta.notes ??= [];
    const before = meta.notes.length;
    const visitsAsked = [...points.values()].some((m) =>
      visitsRanged(m as unknown as TotalsMetrics),
    );
    await askedSteps(
      s,
      t,
      q.filters ?? [],
      step,
      [
        {
          steps: [...points].map(([time, m]) => ({
            first: time.slice(0, 10),
            m: m as unknown as TotalsMetrics,
          })),
          range: split.range,
          what: "",
          ...(hourly && t.hours ? { windows: stepWindows([...points.keys()], step, t) } : {}),
          other: otherWindowOf(meta),
        },
      ],
      meta.notes,
      t.tz === picked.tz || hourly,
      (at) => {
        if (!meta.countedAt || at < meta.countedAt) meta.countedAt = at;
      },
    );
    const zone = hourly
      ? ""
      : zoneNote(t, picked.tz, visitsAsked ? "visitors and visits" : "visitors");
    if (zone && meta.notes.length > before) {
      meta.notes[before] += zone;
      // The steps' visitors (and visits) cover the connector's own days, in another time zone.
      otherWindowOf(meta)("visitors");
      if (visitsAsked) otherWindowOf(meta)("visits");
    }
  }
  // A step where two parts in two time zones meet (the old rule, without
  // hours) holds a piece of a step of each zone: a day is then blank, never
  // drawn as one day; a week or month off by less than a day is drawn, its
  // number the exact count of its instants (points[].seam names them). A
  // step a left-out part cuts is blank too. The answer's totals are counted
  // apart and keep every hour.
  const chart = chartSteps({ meta, step, points: [...points].map(([time]) => ({ time })) });
  const kinds = new Map(chart.map((x) => [x.time, x]));
  const list = (kind: string) =>
    chart.filter((x) => x.kind === kind).map((x) => x.time.slice(0, 10));
  const steps = (days: string[], one: string, many: string) =>
    `${days.length > 1 ? "Chart steps" : "Chart step"} ${days.join(", ")} ${days.length > 1 ? many : one}`;
  // The days counted: the project's, or a tool compare chart's in GA4's days.
  const ours = `${picked?.projectTz && picked.projectTz !== picked.tz ? "the chart's" : "the project's"} days`;
  const blankSeams = list("blankSeam");
  const seams = list("seam");
  const gaps = list("gap");
  if (blankSeams.length || seams.length || gaps.length) meta.notes ??= [];
  if (blankSeams.length)
    meta.notes?.push(
      `${steps(blankSeams, "has", "have")} no numbers: the connector's days and ${ours} meet there in two time zones, so ${blankSeams.length > 1 ? "they cover" : "it covers"} more or less than one step.`,
    );
  if (seams.length)
    meta.notes?.push(
      `${steps(seams, "counts", "count")} exactly the instants in points[].seam: the connector's days and ${ours} meet there in two time zones, so ${seams.length > 1 ? "they cover" : "it covers"} a few hours more or less than one step.`,
    );
  if (gaps.length)
    meta.notes?.push(
      `${steps(gaps, "has", "have")} no numbers: part of ${gaps.length > 1 ? "them is" : "it is"} left out of this answer.`,
    );
  return {
    meta,
    step,
    points: [...points].map(([time, current]) => {
      const x = kinds.get(time);
      const blank = x?.kind === "blankSeam" || x?.kind === "gap";
      return {
        time,
        current: blank ? unknownNumbers(current) : noRevenue(current, clash),
        ...(x?.seam ? { seam: x.seam } : {}),
      };
    }),
  };
}

/** Each chart step's exact instants in the project's time zone, inside the range (ISO). */
function stepWindows(times: string[], step: Step, t: Totals) {
  const h = t.hours;
  const w = h?.windows[0];
  if (!h || !w) return {};
  return Object.fromEntries(
    times.flatMap((time) => {
      const start = time.slice(0, 10);
      const end =
        step === "day"
          ? addDays(start, 1)
          : step === "week"
            ? addDays(start, 7)
            : nextMonthStart(start);
      const from = Math.max(dayStart(start, h.ptz), w.from);
      const to = Math.min(dayStart(end, h.ptz), w.to);
      return from < to
        ? [[start, { from: new Date(from).toISOString(), to: new Date(to).toISOString() }]]
        : [];
    }),
  );
}
