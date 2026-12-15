// `compare=connector:ID` (docs/api.md, "Stats"): the asked connector's
// numbers, compared with the same time counted by another website analytics
// connector of the project (Umami next to GA4 or the Pragnatics tag). The two
// tools are never added or joined into one number: the answer keeps each
// one's own numbers in `current` and `previous`, and `meta.previous.connector`
// names the tool the compared numbers come from.
//
// - The same time: a tool whose raw rows hold every visit of the asked
//   answer's window (Umami, the tag, GA4's days copied whole from its
//   export: rawCovers) is counted over exactly the asked answer's instants:
//   the whole window (`meta.range.from` and `to`) for the totals, and each
//   chart step's own instants (stepSpans: GA4's days in its own time zone,
//   each part of a mixed range) for the chart. Any other tool is asked for
//   the same days, and its numbers count only when they cover exactly the
//   same instants. A tool whose days are in another time zone (GA4 totals
//   days without hours) counts other hours: no compared totals then, never
//   a different window. `meta.previous` states the window the compared
//   tool counted.
// - The chart in GA4's days (chartZone): with GA4 on either side in another
//   time zone than the project's, both tools' charts are counted in GA4's
//   days on the asked dates (`meta.chartTimeZone`), so every day, week and
//   month is the same instants for both. Hours stay the project's.
// - Whole data on both sides (wholeWindow): when either tool lacks part of
//   the window (history still copying, GA4 not in yet, data that starts
//   after its first day, a stalled copy, hours left out), no compared totals
//   and no change (all null, `meta.previous.noData`). A tool has its data
//   up to its copy cursor (a synced copy, however recent: a range that ends
//   after it is not compared), to what GA4 has sent, and up to now for the
//   tag (dataInUntil). A tool's first day, started partway through, is not
//   all of that day.
// - The chart shows all of the compared tool's own data: a step has its
//   number whenever that tool has all of the step (from its first data, up
//   to its end), whether or not the asked tool has data there (the tag
//   started last week, Umami's line still shows the whole month); else null
//   (a gap).
// - A page or page group question reads GA4's page report, copied apart
//   from the site's numbers: no minute of its window (or of a chart step)
//   may be missing from it (pageGapsOf), not even the small part a change
//   between two periods tolerates (NOT_IN_YET_SHARE).
// - Each number over the same instants (notCompared): a number either tool
//   counted over other instants than its answer's (`meta.otherWindow`: GA4's
//   whole days when it couldn't count the project's exact hours; GA4's
//   count of an earlier time, `meta.countedAt`), or gave as no one exact
//   number (visitors "at least"), has no compared number and no change, in
//   the totals and at every chart step (where only the compared tool's own
//   number counts). Pages per visit goes with visits.
// - The same tool as the asked one: no compared numbers at all, as compare=none.

import { CountingCopyNotReady } from "@pragnatics/analytics";
import { type AnalyticsConnectorRow, analyticsConnector, schema } from "@pragnatics/db";
import { eq } from "drizzle-orm";
import { type Span, spanIn } from "./not-in-yet.ts";
import { addDays, daysBetween, today } from "./range.ts";
import {
  type Change,
  change,
  dataSpanOf,
  type Meta,
  type MetricName,
  type Metrics,
  type OverTime,
  type Overview,
  overTime,
  overview,
  pageGapsOf,
  rawCovers,
  resolveMetricPages,
  type StatsQuery,
  type StatsStores,
  unknownNumbers,
} from "./stats.ts";
import { type StepSpans, stepSpans } from "./step-spans.ts";
import { connectorTimeZone } from "./totals.ts";

export { type StepSpans, stepSpans };

/** The address form of a tool comparison: `connector:` and the connector's ID. */
export const COMPARE_CONNECTOR = "connector:";

/**
 * The `compare` parameter as the stats questions take it: `previous`, `year`
 * and `none` as they are; `connector:ID` as `compareWith` (compare `none`).
 */
export function compareParam(
  value: string | null | undefined,
): Pick<StatsQuery, "compare" | "compareWith"> {
  if (value?.startsWith(COMPARE_CONNECTOR)) {
    const id = value.slice(COMPARE_CONNECTOR.length).trim();
    return id ? { compare: "none", compareWith: id } : { compare: "none" };
  }
  return value ? { compare: value as StatsQuery["compare"] } : {};
}

/** Errors that mean "this tool can't answer these days" (no copy yet, nothing it can count), not a bug. */
async function settled<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CountingCopyNotReady || (error as Error)?.constructor === Error)
      return null;
    throw error;
  }
}

type Window = Pick<Meta, "range" | "notInYet" | "unavailable" | "copy">;

/** The two answers counted the same instants. */
export const sameWindow = (a: Pick<Meta, "range">, b: Pick<Meta, "range">) =>
  Date.parse(a.range.from) === Date.parse(b.range.from) &&
  Date.parse(a.range.to) === Date.parse(b.range.to);

/**
 * Whether a connector's answer (`meta`, for question `q`) has all of its
 * window: its history is copied there, GA4 has sent every hour of it, no
 * hours are left out, its data starts by the window's first instant (a tool
 * that started partway through the first day doesn't have all of it) and
 * reaches the window's end (or now; a synced copy's cursor is always a
 * little before now, so a window that is still going on is not whole for it).
 * A page or page group question's page data has every instant of it too.
 */
export async function wholeWindow(s: StatsStores, q: StatsQuery, meta: Window): Promise<boolean> {
  if (meta.notInYet || meta.unavailable?.length || !meta.copy.rangeComplete) return false;
  const now = (q.now ?? new Date()).getTime();
  const [span, gaps] = await Promise.all([dataSpanOf(s, q), pageGapsOf(s, q)]);
  return covers({ ...span, gaps }, Date.parse(meta.range.from), Date.parse(meta.range.to), now);
}

/**
 * The tool has all of from–to (up to now): its data starts by `from`,
 * reaches the end, and none of its page data in between is missing.
 */
const covers = (
  d: Awaited<ReturnType<typeof dataSpanOf>> & { gaps: Span[] },
  from: number,
  to: number,
  now: number,
) => {
  const end = Math.min(to, now);
  return d.from !== undefined && d.from <= from && d.until >= end && spanIn(d.gaps, from, end) <= 0;
};

/** The tool's data span and page gaps for a chart's steps. */
const spanFor = async (s: StatsStores, q: StatsQuery, step: OverTime["step"]) => {
  const [span, gaps] = await Promise.all([dataSpanOf(s, q), pageGapsOf(s, q, step)]);
  return { ...span, gaps };
};

/** The compared tool, and its question for the asked answer's days (null: the same tool). */
async function otherOf(s: StatsStores, q: StatsQuery, meta: Meta) {
  const other = await analyticsConnector(s.db, q.projectId, q.compareWith);
  if (other.id === meta.connector.connectorId) return null;
  const { compareWith: _, ...rest } = q;
  const ask: StatsQuery = {
    ...rest,
    connector: other.id,
    range: { from: meta.range.start, to: meta.range.end },
    compare: "none",
  };
  return { ask, tool: { connectorId: other.id, name: other.name, type: other.type } };
}

/** The answer's own question: without the comparison. */
const alone = (q: StatsQuery): StatsQuery => {
  const { compareWith: _, ...rest } = q;
  return { ...rest, compare: "none" };
};

/**
 * The numbers not compared between two answers (`metas`, and their numbers
 * `numbers`): counted over other instants than the answer's (Meta
 * otherWindow, countedAt), or not one exact number (visitors or visits null,
 * as "at least" or a range). Pages per visit goes with visits.
 */
export function notCompared(
  metas: Pick<Meta, "otherWindow" | "countedAt">[],
  numbers: Pick<Metrics, "visitors" | "visits">[],
): Set<MetricName> {
  const out = new Set<MetricName>();
  for (const m of metas) {
    for (const n of m.otherWindow ?? []) out.add(n);
    if (m.countedAt) out.add("visitors").add("visits");
  }
  for (const n of numbers) {
    if (n.visitors === null) out.add("visitors");
    if (n.visits === null) out.add("visits");
  }
  if (out.has("visits")) out.add("pagesPerVisit");
  return out;
}

/** The compared numbers without `names`: null, never a range, and no change. */
function withhold(previous: Metrics, changes: Change, names: Set<MetricName>): Metrics {
  const out: Record<string, unknown> = { ...previous };
  for (const n of names) {
    out[n] = null;
    delete out[`${n}AtLeast`];
    delete out[`${n}AtMost`];
    changes[n] = null;
  }
  return out as unknown as Metrics;
}

/**
 * `meta.previous`: the window the compared tool counted (`counted`: its own
 * days), or the asked one (the same instants, or none counted).
 */
const previousMeta = (
  counted: Pick<Meta, "range">,
  tool: NonNullable<NonNullable<Meta["previous"]>["connector"]>,
  noData: boolean,
): NonNullable<Meta["previous"]> => ({
  start: counted.range.start,
  end: counted.range.end,
  from: counted.range.from,
  to: counted.range.to,
  ...(noData ? { noData: true } : {}),
  connector: tool,
});

/** An instant (ms) as a DayStart: its UTC local time. */
const utcStart = (ms: number) => ({ day: new Date(ms).toISOString().slice(0, 23), tz: "UTC" });

/**
 * The compared tool's question over exactly the asked answer's instants
 * (`meta.range.from` to `to`), when its raw rows hold every visit of them
 * (rawCovers); else `ask` (the same days, counted as that tool counts them).
 */
export async function toolAsk(s: StatsStores, ask: StatsQuery, meta: Pick<Meta, "range">) {
  const from = Date.parse(meta.range.from);
  const to = Date.parse(meta.range.to);
  if (!(await rawCovers(s, ask, from, to).catch(() => false))) return ask;
  return { ...ask, bounds: { start: utcStart(from), end: utcStart(to) } } as StatsQuery;
}

/** The headline numbers, compared with the same time counted by another tool. */
export async function toolOverview(s: StatsStores, q0: StatsQuery): Promise<Overview> {
  // Resolve metricFilters once on the asked connector so both tools count the exact same matched pages.
  let q = q0;
  if (q0.metricFilters?.length) {
    const matched = await resolveMetricPages(s, alone(q0));
    q = { ...q0, metricFilters: undefined, metricPages: matched };
  }
  const own = alone(q);
  const now = await overview(s, own);
  const other = await otherOf(s, q, now.meta);
  if (!other) return now;
  const ask = await toolAsk(s, other.ask, now.meta);
  const was = await settled(() => overview(s, ask));
  const same = !!was && sameWindow(now.meta, was.meta);
  const whole =
    same &&
    (await wholeWindow(s, own, now.meta)) &&
    (await wholeWindow(s, ask, (was as Overview).meta));
  const meta = {
    ...now.meta,
    // The same instants: the asked answer's dates name them.
    previous: previousMeta(now.meta, other.tool, !whole),
  };
  if (!whole || !was)
    return {
      meta,
      current: now.current,
      previous: unknownNumbers(now.current),
      change: unknownNumbers(change(now.current, now.current)),
    };
  const changes = change(now.current, was.current);
  // Revenue in two currencies is never compared.
  if (now.meta.currency && was.meta.currency && now.meta.currency !== was.meta.currency)
    changes.revenue = null;
  const off = notCompared([now.meta, was.meta], [now.current, was.current]);
  return {
    meta,
    current: now.current,
    previous: withhold(was.current, changes, off),
    change: changes,
  };
}

/**
 * The time zone a tool compare chart is drawn in (`step`: its step): a GA4
 * Source's own when it is not the project's; with another Source, the
 * compared GA4's when it is not the project's; else none (the project's).
 * A GA4 Source in the project's zone keeps its own exact days (another
 * GA4's line then has gaps where its days differ). GA4 totals its days without
 * hours in its time zone, while Umami, the tag and GA4's export rows hold
 * every visit and can count any day: in GA4's days both tools count every
 * day, week and month over the same instants. Hours are the same instants
 * in every zone.
 */
async function chartZone(
  s: StatsStores,
  q: StatsQuery,
  step: OverTime["step"],
  asked: AnalyticsConnectorRow,
  other: AnalyticsConnectorRow,
): Promise<string | undefined> {
  if (step === "hour") return undefined;
  if (asked.type !== "ga4" && other.type !== "ga4") return undefined;
  const [project] = await s.db
    .select({ tz: schema.projects.timeZone })
    .from(schema.projects)
    .where(eq(schema.projects.id, q.projectId));
  const off = (t: AnalyticsConnectorRow) =>
    t.type === "ga4" && !!project && connectorTimeZone(t) !== project.tz;
  if (asked.type === "ga4") return off(asked) ? connectorTimeZone(asked) : undefined;
  return off(other) ? connectorTimeZone(other) : undefined;
}

/** Presets that count back from today: drawn in another zone, they keep their number of days. */
const ROLLING = new Set<unknown>(["last_7_days", "last_30_days", "last_90_days", undefined]);

/**
 * The chart's dates in another time zone (`zone`) than the project's
 * (`range`, the asked answer's): the same dates, ending no later than today
 * there (a day that hasn't started there has nothing to draw). A rolling
 * preset (last 7, 30 or 90 days) moves back by as many days, so it keeps
 * its number of steps; other ranges only lose the days not started. Null:
 * none of its days has started there (the project's days are drawn).
 */
export function zoneRange(
  q: Pick<StatsQuery, "range" | "now">,
  range: { start: string; end: string },
  zone: string,
): { from: string; to: string } | null {
  const last = today(zone, q.now ?? new Date());
  if (range.end <= last) return { from: range.start, to: range.end };
  const ahead = daysBetween({ start: last, end: range.end });
  const from = ROLLING.has(q.range) ? addDays(range.start, -ahead) : range.start;
  return from > last ? null : { from, to: last };
}

/**
 * The time zone of the compared answer's days where they are not the
 * chart's (`zone`): a GA4 in another zone, or days raw data retention saved
 * in another zone. Undefined: all its days are the chart's.
 */
const otherZone = (was: Pick<Meta, "timeZone" | "parts">, zone: string) =>
  [was.timeZone, ...(was.parts ?? []).map((p) => p.timeZone)].find((z) => !!z && z !== zone);

/**
 * The chart, with the other tool's steps as the compared points: matched by
 * time (the same instants and step), null where the other tool has no number
 * or lacks part of the step (its first data inside it, not in yet, not copied
 * yet, its page data not copied yet, its days in another time zone). The
 * asked tool's own data doesn't matter here: the other tool's line shows
 * every step it has whole. With GA4 in another time zone than the project's,
 * both tools count GA4's days (chartZone; `meta.chartTimeZone` names it) on
 * the asked range's dates, up to today there (zoneRange). A compared tool
 * whose days are in yet another zone (`meta.previous.timeZone`) has gaps
 * where its steps are not the chart's instants.
 */
export async function toolOverTime(
  s: StatsStores,
  q0: StatsQuery & { step?: OverTime["step"] },
): Promise<OverTime> {
  type Ask = StatsQuery & { step?: OverTime["step"] };
  // Resolve metricFilters once on the asked connector so both tools chart the exact same matched pages.
  let q = q0;
  if (q0.metricFilters?.length) {
    const matched = await resolveMetricPages(s, alone(q0));
    q = { ...q0, metricFilters: undefined, metricPages: matched };
  }
  let own: Ask = alone(q);
  let now = await overTime(s, own);
  const other = await otherOf(s, q, now.meta);
  if (!other) return now;
  const zone = await chartZone(
    s,
    q,
    now.step,
    await analyticsConnector(s.db, q.projectId, now.meta.connector.connectorId),
    await analyticsConnector(s.db, q.projectId, other.tool.connectorId),
  );
  // The same dates, each a day in GA4's time zone, up to today there.
  const range = zone ? zoneRange(q, now.meta.range, zone) : null;
  if (zone && range) {
    const ask: Ask = { ...own, range, step: now.step, timeZone: zone };
    const inZone = await overTime(s, ask);
    // Only when the asked tool counts every one of its days as GA4's (a
    // GA4 without hours in a third zone, or days saved in another zone,
    // can't): else the project's days, as without GA4.
    if (otherZone(inZone.meta, zone) === undefined && inZone.step === now.step) {
      own = ask;
      now = inZone;
      now.meta.chartTimeZone = zone;
      other.ask = { ...other.ask, range, timeZone: zone };
    }
  }
  const at = (q.now ?? new Date()).getTime();
  const whole = async (ask: StatsQuery, was: OverTime | null) =>
    !!was && (await wholeWindow(s, own, now.meta)) && (await wholeWindow(s, ask, was.meta));
  const gaps = () =>
    now.points.map((p) => ({ ...p, previousTime: p.time, previous: unknownNumbers(p.current) }));
  // Every step whole for the tool (its data, its page data) and over the
  // same instants as the asked step (`spans`, the asked chart's; `theirs`,
  // the tool's own when it counted its own steps): its number; else a gap.
  // `apart`: some step's instants were not the asked step's.
  const drawn = async (ask: StatsQuery, was: OverTime, spans: StepSpans[], theirs = spans) => {
    const span = await spanFor(s, ask, now.step);
    const numbers = new Map(was.points.map((p) => [p.time, p.current]));
    const steps = new Map(spans.map((x) => [x.time, x.spans]));
    const ownSpans = new Map(theirs.map((x) => [x.time, x.spans]));
    let apart = false;
    const points = now.points.map((p) => {
      const parts = steps.get(p.time) ?? [];
      const same = sameSpans(parts, ownSpans.get(p.time) ?? []);
      if (!same && parts.length) apart = true;
      const all =
        parts.length > 0 &&
        (parts[0] as Span).from < at &&
        same &&
        parts.every((x) => covers(span, x.from, x.to, at));
      const got = all ? numbers.get(p.time) : undefined;
      if (!got) return { ...p, previousTime: p.time, previous: unknownNumbers(p.current) };
      // Counted over other instants (either answer's window): not drawn;
      // the asked tool's own number at this step doesn't matter.
      const off = notCompared([now.meta, was.meta], [got]);
      return { ...p, previousTime: p.time, previous: withhold(got, {}, off) };
    });
    return { points, apart };
  };
  // A tool that holds every visit: counted over exactly the asked steps' instants.
  const exact = await toolAsk(s, other.ask, now.meta);
  if (exact !== other.ask) {
    const spans = stepSpans(now);
    const was = await settled(() =>
      overTime(s, { ...exact, step: now.step, stepSpans: spans } as Ask),
    );
    return {
      ...now,
      meta: {
        ...now.meta,
        previous: previousMeta(now.meta, other.tool, !(await whole(exact, was))),
      },
      points: was ? (await drawn(exact, was, spans)).points : gaps(),
    };
  }
  const was = await settled(() => overTime(s, { ...other.ask, step: now.step }));
  // A step it can't give: no compared numbers. Else each step over the
  // same instants (its days in another time zone: only the steps that are
  // the same instants anyway).
  const same = !!was && was.step === now.step;
  const got = same && was ? await drawn(other.ask, was, stepSpans(now), stepSpans(was)) : null;
  const apartIn = got?.apart && was ? otherZone(was.meta, now.meta.timeZone) : undefined;
  const previous = previousMeta(
    now.meta,
    other.tool,
    !same || !!got?.apart || !(await whole(other.ask, was)),
  );
  return {
    ...now,
    meta: { ...now.meta, previous: apartIn ? { ...previous, timeZone: apartIn } : previous },
    points: got ? got.points : gaps(),
  };
}

/** Two steps' instants are the same. */
const sameSpans = (a: Span[], b: Span[]) =>
  a.length === b.length && a.every((x, i) => x.from === b[i]?.from && x.to === b[i]?.to);
