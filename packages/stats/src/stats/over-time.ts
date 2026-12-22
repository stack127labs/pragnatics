// The chart over time: the numbers for each hour, day, week or month in the range.

import { type SQL, sql } from "drizzle-orm";
import { answerable, joinOverTime, mixedOverTime } from "../mixed.ts";
import { addDays, autoStep, type DateRange, type Step, today, weekShiftDays } from "../range.ts";
import { totalsOverTime } from "../totals.ts";
import { type OverTime, unknownNumbers } from "./answer.ts";
import { firstDataMarks, NO_DATA_BEFORE, noDataBeforeNote } from "./first-data.ts";
import { lateSteps } from "./late.ts";
import { prepareMetricFilters } from "./metric-pages.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { type Counts, count, metrics } from "./raw-counts.ts";
import { ts } from "./raw-rows.ts";
import { meta, type Resolved, resolve } from "./resolve.ts";
import { pick, route, separateCompare } from "./route.ts";
import { label, markIncomplete, nextMonthStart, STEPS, stepAfter, stepBefore } from "./steps.ts";

/**
 * The numbers for each hour, day, week or month in the range. Steps with no
 * data are zero. Compared steps line up by position: the first day with the
 * first day of the compared period.
 */
export async function overTime(
  s0: StatsStores,
  q: StatsQuery & { step?: Step },
): Promise<OverTime> {
  const s =
    s0.sharedPicked && s0.sharedMeta
      ? s0
      : {
          ...s0,
          sharedPicked: s0.sharedPicked ?? new Map(),
          sharedMeta: s0.sharedMeta ?? new Map(),
        };
  const answer = await overTimeOf(s, q);
  // Another connector's exact steps (compare-tool.ts): judged there, by this
  // connector's data, never by the steps' labels.
  if (q.stepSpans) return answer;
  // Steps that start later than now have no numbers yet (unknown, not 0): a
  // chart of today stops at the current hour instead of falling to 0.
  const now = q.now ?? new Date();
  const local = today(answer.meta.timeZone, now);
  for (const p of answer.points)
    if (stepAfter(p.time, now.getTime(), local)) p.current = unknownNumbers(p.current);
  const [, first] = await Promise.all([lateSteps(s, q, answer), firstDataMarks(s, q, answer.meta)]);
  if (first.at === undefined) return markIncomplete(answer, now);
  // Steps that end before the connector's first data have no numbers
  // (unknown), not zeros: a chart never draws months of 0 before a site was
  // connected, and Traffic by hour never averages them in.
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
    if (stepBefore(nowEnds[i], first)) {
      if (p.current.pageviews !== null || p.current.visitors !== null) blanked = true;
      p.current = unknownNumbers(p.current);
    }
    if (p.previous && (first.noData || stepBefore(prevEnds[i], first)))
      p.previous = unknownNumbers(p.previous);
  });
  if (blanked && first.day) {
    const note = noDataBeforeNote(first.day);
    if (!answer.meta.notes?.some((n) => n.startsWith(NO_DATA_BEFORE)))
      answer.meta.notes = [note, ...(answer.meta.notes ?? [])];
  }
  return markIncomplete(answer, now);
}

async function overTimeOf(s: StatsStores, q0: StatsQuery & { step?: Step }): Promise<OverTime> {
  const { db } = s;
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const before0 = separateCompare(q0, picked, way0);
  const { q, way, before } = await prepareMetricFilters(s, q0, picked, way0, before0);
  if (before) {
    const now = await overTime(s, { ...q, compare: "none" });
    return joinOverTime(now, await answerable(() => overTime(s, { ...before, step: now.step })));
  }
  if (way.days === "mixed") return mixedOverTime(s, q, way.split, picked);
  if (way.days === "totals") return (await totalsOverTime(s, q, way.totals)) as OverTime;
  const r = await resolve(s, q, picked);
  if (q.stepSpans) return spannedOverTime(s, q, r, q.stepSpans);
  const step = q.step ?? autoStep(r.range);
  if (!STEPS.includes(step)) throw new Error(`Unknown chart step: ${step}`);
  const unit = sql.raw(`'${step}'`);
  // Weeks start on the project's week start: SQL's weeks start on Monday, so
  // the time is moved forward before cutting it to its week and back after.
  const shift = step === "week" ? weekShiftDays(r.weekStart) : 0;
  const days = sql.raw(`interval '${shift} days'`);
  const trunc = (local: SQL) =>
    shift
      ? sql`(date_trunc('week', ${local} + ${days}) - ${days})`
      : sql`date_trunc(${unit}, ${local})`;
  // Hours carry the UTC offset, so the repeated hour when clocks go back is
  // two steps, not one.
  // Postgres lists the steps, and the counting copy (DuckDB) labels the rows;
  // both write the same key, for example 2026-11-01T01:00|-240.
  const offset = (col: SQL) =>
    sql`(extract(epoch from (${col} at time zone ${r.tz}) - (${col} at time zone 'UTC')) / 60)::int`;
  // Rows are grouped by a number and labelled once per step: for hours, the
  // local hour's epoch seconds times 10,000 plus the UTC offset in minutes + 1,000.
  const bucket = (col: string) => {
    const c = sql.raw(col);
    const local = trunc(sql`${c} at time zone ${r.tz}`);
    if (step !== "hour") return local;
    const minutes = sql`date_diff('minute', ${c} at time zone 'UTC', ${c} at time zone ${r.tz})`;
    return sql`(epoch(${local})::bigint * 10000 + ${minutes} + 1000)`;
  };
  const format = (k: SQL) =>
    step === "hour"
      ? sql`strftime(make_timestamp((${k} // 10000) * 1000000), '%Y-%m-%dT%H:%M') || '|' || ((${k} % 10000) - 1000)::varchar`
      : sql`strftime(${k}, '%Y-%m-%dT%H:%M')`;
  const counting = count(s, r, q.filters ?? [], {
    views: bucket("p.viewed_at"),
    events: { key: bucket("e.occurred_at") },
    format,
    firstSeenKey: bucket,
  });
  // Hours start at the project's hour that holds `from`: a raw range cut at
  // a connector's day start (mixed.ts, rawEdges) can begin mid-hour, as
  // 10:30 in India for New York's midnight, and rows are grouped by the
  // project's whole hours. Rows are still read from the exact instant.
  const hourOf = (t: Date) =>
    sql`(${ts(t)} - ((${ts(t)} at time zone ${r.tz}) - date_trunc('hour', ${ts(t)} at time zone ${r.tz})))`;
  // An hour step is a local hour with its UTC offset, as the rows are keyed.
  // Clocks can move by half an hour (Australia/Lord_Howe), so the instants are
  // walked every 15 minutes and each step listed once, labelled with its first
  // local time: the half hour left after clocks go forward 30 minutes is
  // 02:30+11:00, the half hour repeated after they go back is 01:30+10:30.
  const localCalendarSeries = (range: DateRange): { key: string; time: string }[] => {
    const out: { key: string; time: string }[] = [];
    if (step === "day") {
      for (let d = range.start; d < range.end; d = addDays(d, 1)) {
        const t = `${d}T00:00`;
        out.push({ key: t, time: t });
      }
    } else if (step === "week") {
      const dow = new Date(Date.parse(`${range.start}T00:00:00Z`)).getUTCDay();
      const back = (dow - r.weekStart + 7) % 7;
      for (let d = addDays(range.start, -back); d < range.end; d = addDays(d, 7)) {
        const t = `${d}T00:00`;
        out.push({ key: t, time: t });
      }
    } else {
      for (let d = `${range.start.slice(0, 7)}-01`; d < range.end; d = nextMonthStart(d)) {
        const t = `${d}T00:00`;
        out.push({ key: t, time: t });
      }
    }
    return out;
  };
  const series = async (range: DateRange, from: Date, to: Date) =>
    step === "hour"
      ? await db.execute<{ key: string; time: string }>(sql`
            with b as (
              select b from generate_series(${hourOf(from)}, ${ts(to)} - interval '1 microsecond', interval '15 minutes') b
              union select ${ts(to)} - interval '1 microsecond'),
            k as (
              select b, to_char(date_trunc('hour', b at time zone ${r.tz}), 'YYYY-MM-DD"T"HH24:MI') as hour,
                ${offset(sql`b`)} as off
              from b)
            select hour || '|' || off as key,
              to_char(min(b) at time zone ${r.tz}, 'YYYY-MM-DD"T"HH24:MI') || '|' || off as time
            from k group by hour, off order by min(b)`)
      : localCalendarSeries(range);
  const [rows, m, times, prevTimes] = await Promise.all([
    counting,
    meta(s, r),
    series(r.range, r.from, r.to),
    r.prev && r.prevFrom && r.prevTo ? series(r.prev, r.prevFrom, r.prevTo) : [],
  ]);
  const byPeriodKey = new Map<string, Counts>();
  for (const x of rows) byPeriodKey.set(`${x.period}:${x.key}`, x);
  const find = (p: number, key: string | undefined) =>
    key === undefined ? undefined : byPeriodKey.get(`${p}:${key}`);
  return {
    meta: m,
    step,
    points: times.map((t, i) => ({
      time: label(t.time),
      current: metrics(find(0, t.key), r.has),
      ...(r.prev
        ? {
            previousTime: label(prevTimes[i]?.time),
            previous: metrics(find(1, prevTimes[i]?.key), r.has),
          }
        : {}),
    })),
  };
}

/** An instant (ms) as SQL, from a number only. */
const instant = (ms: number) => {
  if (!Number.isFinite(ms)) throw new Error("A chart step's instant is not a time");
  return sql.raw(`'${new Date(ms).toISOString()}'::timestamptz`);
};

/**
 * A chart of another connector's exact steps (StatsQuery stepSpans): each
 * row counted in the step whose spans hold it, in one question. Steps are
 * labels of a chart answer (dates, hours with their offset), checked before
 * they go into SQL.
 */
async function spannedOverTime(
  s: StatsStores,
  q: StatsQuery & { step?: Step },
  r: Resolved,
  steps: NonNullable<StatsQuery["stepSpans"]>,
): Promise<OverTime> {
  const name = (time: string) => {
    if (!/^[0-9T:.+\-Z]+$/.test(time)) throw new Error(`Unknown chart step: ${time}`);
    return sql.raw(`'${time}'`);
  };
  const whens = steps.flatMap((x) => x.spans.map((span) => ({ time: x.time, span })));
  const bucket = (col: string) => {
    const c = sql.raw(col);
    if (!whens.length) return sql`null::varchar`;
    const cases = whens.map(
      ({ time, span }) =>
        sql`when ${c} >= ${instant(span.from)} and ${c} < ${instant(span.to)} then ${name(time)}`,
    );
    return sql`(case ${sql.join(cases, sql` `)} end)`;
  };
  const [rows, m] = await Promise.all([
    count(s, r, q.filters ?? [], {
      views: bucket("p.viewed_at"),
      events: { key: bucket("e.occurred_at") },
      firstSeenKey: bucket,
    }),
    meta(s, r),
  ]);
  return {
    meta: m,
    step: q.step ?? "day",
    points: steps.map((x) => ({
      time: x.time,
      current: metrics(
        rows.find((row) => row.period === 0 && row.key === x.time),
        r.has,
      ),
    })),
  };
}
