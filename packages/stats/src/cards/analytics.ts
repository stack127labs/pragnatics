// The glance's analytics numbers (visitors, pageviews, bounce rate, visit duration), each from one analytics source.

import { analyticsConnector } from "@pragnatics/db";
import { notCompared, sameWindow, toolAsk, wholeWindow } from "../compare-tool.ts";
import type { Filter } from "../filters.ts";
import { countedTip } from "../range-visitors.ts";
import {
  firstDataDayOf,
  type Overview,
  overview,
  type StatsQuery,
  type StatsStores,
} from "../stats.ts";
import { filtersOf } from "./scope.ts";
import { type ProjectConnector, serviceLabel, source } from "./sources.ts";
import {
  type CardDays,
  type CardQuery,
  type CardSource,
  type CardValue,
  empty,
  known,
  pct,
} from "./values.ts";

/** The analytics numbers, in the tile order. */
export const ANALYTICS_METRICS = [
  "visitors",
  "pageviews",
  "bounceRate",
  "avgVisitDuration",
] as const;
type AnalyticsMetric = (typeof ANALYTICS_METRICS)[number];

const METRIC_WORDS: Record<AnalyticsMetric, string> = {
  visitors: "visitor count",
  pageviews: "pageview count",
  bounceRate: "bounce rate",
  avgVisitDuration: "visit duration",
};

/**
 * What one connector's answer says of one metric: the number (with its
 * range for visitors), no traffic at all, or that it can't give it (why).
 */
export function readMetric(
  a: AnalyticsAnswer,
  m: AnalyticsMetric,
): { kind: "value" } | { kind: "none"; why: string } | { kind: "missing"; why: string } {
  if ("error" in a) return { kind: "missing", why: a.error };
  const cur = a.ok.current;
  const v = cur[m];
  if (v !== null) return { kind: "value" };
  if (m === "visitors" && cur.visitorsAtLeast !== undefined) return { kind: "value" };
  const traffic = cur.visits ?? cur.pageviews;
  if (traffic === 0) return { kind: "none", why: "No visits in this range." };
  if (traffic !== null) return { kind: "missing", why: `gives no ${METRIC_WORDS[m]} here` };
  return {
    kind: "missing",
    why: a.ok.meta.notInYet ?? "No numbers for this range yet.",
  };
}

const days = (r: { start: string; end: string } | undefined | null): CardDays | null =>
  r ? { from: r.start, to: r.end } : null;

export function analyticsValue(a: Overview, m: AnalyticsMetric, c: ProjectConnector) {
  const cur = a.current;
  const prev = a.previous;
  const out: CardValue = {
    value: cur[m],
    previous: prev ? prev[m] : null,
    change: a.change?.[m] ?? null,
    sources: [source(c)],
    label: serviceLabel(c),
    days: days(a.meta.range),
    ...(a.meta.previous ? { previousDays: days(a.meta.previous) } : {}),
  };
  if (m === "visitors") {
    if (cur.visitors === null && cur.visitorsAtLeast !== undefined) {
      out.value = cur.visitorsAtLeast;
      out.atLeast = true;
      out.atMost = cur.visitorsAtMost ?? null;
      out.change = null;
      out.note =
        "Visitors can't be counted exactly for these days, so this is the lowest it can be.";
    }
    if (prev && prev.visitors === null && prev.visitorsAtLeast !== undefined) {
      out.previous = prev.visitorsAtLeast;
      out.previousAtLeast = true;
      out.change = null;
    }
    if (cur.visitors !== null && a.meta.countedAt) {
      out.countedAt = a.meta.countedAt;
      out.counted = countedTip(a.meta.countedAt, c.projectTz ?? a.meta.timeZone);
    }
  }
  // No earlier data: no compared number, and no sentence (the tile shows no "vs").
  if (a.meta.previous?.noData) {
    out.previous = null;
    out.change = null;
  }
  return out;
}

/**
 * An analytics answer for one connector, or why there is none. `firstDay`:
 * the project's day of the connector's first data (undefined: not known),
 * so a source that started inside the range is never shown as covering it.
 */
export type AnalyticsAnswer = { ok: Overview; firstDay?: string } | { error: string };

/** A source's answer's days: the range, and the project's day of its first data (undefined: not known). */
export interface Reach {
  range: { start: string; end: string };
  firstDay?: string;
}

export const reachOf = (a: { ok: Overview; firstDay?: string }): Reach => ({
  range: a.ok.meta.range,
  ...(a.firstDay ? { firstDay: a.firstDay } : {}),
});

/** The first day of the range the source has data for (the range's own first day when it covers it all). */
function coveredFrom(a: Reach) {
  const { start } = a.range;
  return a.firstDay && a.firstDay > start ? a.firstDay : start;
}

/**
 * A value whose source has data only from inside the range: its days start
 * at its first day, never the whole range's days (no note: the chart's empty
 * days show it).
 */
export function ownDays(v: CardValue, a: Reach): CardValue {
  const from = coveredFrom(a);
  if (from === a.range.start || !v.days || from > v.days.to) return v;
  return { ...v, days: { from, to: v.days.to } };
}

const CONNECT_ANALYTICS =
  "Connect the Pragnatics tag, Umami or Google Analytics to see visitors and pageviews.";

/**
 * The four analytics numbers from one source's answer (`c`, the chosen
 * source): each number as it gives it, over its own days; a number it can't
 * give stays unknown with why ("GA4 gives no visit duration here."), never
 * taken from another tool. Null `c`: the project has no analytics connector.
 */
export function analyticsValues(
  c: ProjectConnector | null,
  a: AnalyticsAnswer | null,
): Record<AnalyticsMetric, CardValue> {
  const values = {} as Record<AnalyticsMetric, CardValue>;
  for (const m of ANALYTICS_METRICS) {
    if (!c || !a) {
      values[m] = empty(CONNECT_ANALYTICS);
      continue;
    }
    const read = readMetric(a, m);
    if (read.kind === "value" && "ok" in a)
      values[m] = ownDays(analyticsValue(a.ok, m, c), reachOf(a));
    else if (read.kind === "none" && "ok" in a)
      values[m] = ownDays(
        {
          ...empty(read.why),
          sources: [source(c)],
          label: serviceLabel(c),
          days: days(a.ok.meta.range),
        },
        reachOf(a),
      );
    else {
      const why = read.kind === "value" ? "No numbers for this range yet." : read.why;
      values[m] = empty(why.startsWith("gives no ") ? `${serviceLabel(c)} ${why}.` : why);
    }
  }
  return values;
}

/** The four analytics numbers for a scope (analyticsValues), the source asked with the scope's filter. */
export async function analyticsNumbers(
  s: StatsStores,
  q: CardQuery,
  c: ProjectConnector | null,
  filter: Filter | null,
): Promise<{ values: Record<AnalyticsMetric, CardValue>; notes: string[] }> {
  const notes: string[] = [];
  if (!c) return { values: analyticsValues(null, null), notes };
  const range = q.from ? { from: q.from, to: q.to ?? q.from } : (q.range ?? "last_30_days");
  const ask: StatsQuery = {
    projectId: q.projectId,
    connector: c.connectorId,
    range,
    compare: q.compare ?? "none",
    filters: filtersOf(filter),
    now: q.now,
  };
  const a: AnalyticsAnswer = await overview(s, ask).then(
    async (ok) => ({ ok, firstDay: await firstDataDayOf(s, ask) }),
    (error) => {
      const why = known(error);
      if (why === null) throw error;
      return { error: why };
    },
  );
  if ("ok" in a && a.ok.meta.notInYet) notes.push(a.ok.meta.notInYet);
  const values = analyticsValues(c, a);
  if (q.compareWith)
    await withTool(s, q, values, filter, new Map([[c.connectorId, { q: ask, a }]]));
  return { values, notes };
}

/**
 * `compare=connector:ID`: each analytics number's compared number is the same
 * number counted by that tool over the same instants as the number's own
 * answer (its source stays as asked): a tool whose raw rows hold every visit
 * is counted over exactly those instants (toolAsk). None (null) when either
 * tool lacks part of those days (compare-tool.ts, wholeWindow), when the tool
 * counts other hours (its days in another time zone), when either tool
 * counted that number over other instants or gave no one exact number of it
 * (notCompared: GA4's whole days for visitors, "at least"), and none for a
 * number that already comes from that tool. Changes `values` in place.
 */
async function withTool(
  s: StatsStores,
  q: CardQuery,
  values: Record<AnalyticsMetric, CardValue>,
  filter: Filter | null,
  asked: Map<string, { q: StatsQuery; a: AnalyticsAnswer }>,
) {
  const other = await analyticsConnector(s.db, q.projectId, q.compareWith);
  const tool: CardSource = { connectorId: other.id, type: other.type, name: other.name };
  const once = <T>(map: Map<string, Promise<T>>, key: string, run: () => Promise<T>) => {
    let p = map.get(key);
    if (!p) {
      p = run();
      map.set(key, p);
    }
    return p;
  };
  const answers = new Map<string, Promise<{ ask: StatsQuery; a: Overview } | null>>();
  // The tool is asked for the same days, or counted over exactly the
  // answer's instants when its raw rows hold every visit (toolAsk).
  const answer = (d: CardDays, mine: Pick<Overview["meta"], "range">) =>
    once(answers, `${d.from}/${d.to}/${mine.range.from}/${mine.range.to}`, async () => {
      const ask = await toolAsk(
        s,
        {
          projectId: q.projectId,
          connector: other.id,
          range: { from: d.from, to: d.to },
          compare: "none",
          filters: filtersOf(filter),
          now: q.now,
        },
        mine,
      );
      return overview(s, ask).then(
        (a) => ({ ask, a }),
        (error) => {
          if (known(error) === null) throw error;
          return null;
        },
      );
    });
  const wholes = new Map<string, Promise<boolean>>();
  const whole = (key: string, ask: StatsQuery, a: Overview) =>
    once(wholes, key, () => wholeWindow(s, ask, a.meta));
  /** The tool's answer for a number: the same instants as its own answer, both whole; else null. */
  const compared = async (v: CardValue) => {
    const id = v.sources[0]?.connectorId;
    const own = id ? asked.get(id) : undefined;
    if (!own || !("ok" in own.a) || !v.days) return null;
    const mine = own.a.ok;
    // A number over fewer days than its answer (its source started inside the range).
    if (v.days.from !== mine.meta.range.start || v.days.to !== mine.meta.range.end) return null;
    const got = await answer(v.days, mine.meta);
    if (!got || !sameWindow(mine.meta, got.a.meta)) return null;
    if (!(await whole(`own:${id}`, own.q, mine))) return null;
    if (
      !(await whole(
        `tool:${v.days.from}/${v.days.to}/${mine.meta.range.from}/${mine.meta.range.to}`,
        got.ask,
        got.a,
      ))
    )
      return null;
    return { mine, got: got.a };
  };
  for (const m of ANALYTICS_METRICS) {
    const v = values[m];
    if (v.value === null || !v.days || v.sources.some((c) => c.connectorId === other.id)) continue;
    const both = await compared(v);
    // A number either tool counted over other instants, or gave as no one
    // exact number ("at least"), is not compared (compare-tool.ts, notCompared).
    const off =
      !both ||
      v.atLeast ||
      notCompared([both.mine.meta, both.got.meta], [both.mine.current, both.got.current]).has(m);
    const previous = off ? null : (both.got.current[m] ?? null);
    values[m] = {
      ...v,
      previous,
      change: previous === null ? null : pct(v.value, previous),
      previousDays: v.days,
      previousSource: tool,
      previousLabel: serviceLabel(other),
    };
  }
}
