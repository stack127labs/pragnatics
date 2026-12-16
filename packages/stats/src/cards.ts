// The shared cards of the page group page and the Page report
// (docs/api.md, "Cards"): one answer shape for a group (`{ group }`),
// for one page (`{ page }`) and for the whole website (`{ site: true }`, the
// website's section pages: no filter, each source's own site numbers).
//
// - glance: the Quick glance numbers. Each one comes wholly from one source,
//   named with it, and its compared number from that same source. Visitors,
//   pageviews, bounce rate and visit duration come from one website
//   analytics connector: the one asked for (`source`), else the primary.
//   Never another tool's numbers in its place: a number it can't give for
//   this scope (GA4 has no bounce rate or visit duration for page rows), or
//   days it has no data for, stay unknown. Two analytics sources are never
//   added (they count the same people). Search clicks add
//   Google and Bing (allowed: different people's clicks); the average
//   position is Google's, else Bing's, never a mix. Revenue adds ad networks
//   in one currency only.
// - links: internal links from the site reader's own reads (site_links).
// - backlinks: Bing's backlinks for a group or the site (a page's are in the
//   page report).
// - groups: the groups list's cards, one answer for every group on a page.

import { CountingCopyNotReady } from "@pragnatics/analytics";
import { normalizeHost } from "@pragnatics/core";
import { addDays } from "@pragnatics/core/range";
import {
  analyticsConnector,
  ConnectorNotFound,
  type Database,
  inGroupSql,
  isAd,
  isAnalytics,
  projectPageRules,
} from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import {
  AdsCurrencyMixed,
  type AdsNumbers,
  type AdsPragnaticsRpm,
  adsPage,
  adsTotals,
} from "./ads.ts";
import { bingPage, bingTotals } from "./bing.ts";
import { notCompared, sameWindow, toolAsk, wholeWindow } from "./compare-tool.ts";
import type { Filter } from "./filters.ts";
import { groupTables } from "./group-tables.ts";
import { groupIdOf } from "./groups.ts";
import { gscTotals } from "./gsc.ts";
import { bingWeeksAtLeast } from "./page-report.ts";
import type { Compare, Preset } from "./range.ts";
import { countedTip, type RangeVisitorsAsk, type StepVisitorsAsk } from "./range-visitors.ts";
import {
  batchRawGroupSeries,
  firstDataDayOf,
  lateRows,
  type Metrics,
  type Overview,
  overTime,
  overview,
  type StatsQuery,
  type StatsStores,
  top,
} from "./stats.ts";

type Db = Pick<Database, "execute" | "select">;

/** A group (its ID or exact name), one page (its page key) or the whole website. */
export type CardScope = { group: string } | { page: string } | { site: true };

/** A connector a number comes from. */
export interface CardSource {
  connectorId: string;
  type: string;
  name: string;
}

/** First and last day a number covers (each source's own days, inclusive). */
export interface CardDays {
  from: string;
  to: string;
}

/**
 * One number of a card. `value` and `previous` always come from the same
 * `sources`; null is unknown (never 0 for a number nobody has), with `reason`.
 */
export interface CardValue<V = number> {
  value: V | null;
  /** The compared period's number (same sources); null when not asked or unknown. */
  previous: V | null;
  /** % change, one decimal; null when the two periods can't be compared. */
  change: number | null;
  /** The value is a lower bound: the real number may be higher. */
  atLeast?: true;
  /** Visitors only: the highest the real number can be, with atLeast (null: not known). */
  atMost?: number | null;
  /** The compared value is a lower bound. */
  previousAtLeast?: true;
  /**
   * `compare=connector:ID`: the tool the compared number comes from (the same
   * days, counted by it), and its label ("Umami"). Absent for a compared period.
   */
  previousSource?: CardSource;
  previousLabel?: string;
  /** Where the number comes from: one connector, or the ones added up (search, revenue). */
  sources: CardSource[];
  /** The source label to show: "Umami", "Google + Bing", "Mediavine", "2 networks". Null without sources. */
  label: string | null;
  /** The days the value covers, and the compared days. */
  days: CardDays | null;
  previousDays?: CardDays | null;
  /** Value null: why, in one short plain sentence. */
  reason?: string;
  /** One short plain sentence about the value (not exact, not compared). */
  note?: string;
  /**
   * Visitors only: GA4 counted the value a little earlier (ISO; a page
   * group's long range, a count from the last 2½ hours), and `counted`
   * says when in one short sentence for the number's tooltip (not a line of
   * its own). The value is GA4's exact count then.
   */
  countedAt?: string;
  counted?: string;
}

export interface MoneyValue extends CardValue<string> {
  /** ISO 4217; null when unknown. */
  currency: string | null;
}

export interface SearchClicks extends CardValue {
  /** Each engine's own part of an added number. */
  parts: {
    source: "google" | "bing";
    value: number | null;
    previous: number | null;
    atLeast?: true;
    days: CardDays | null;
    /** Value null: why this engine's part isn't known (left out of the sum, never 0). */
    reason?: string;
  }[];
}

export interface Glance {
  scope: { group: { id: string; name: string } } | { page: string } | { site: true };
  /** The primary website analytics connector; null when the project has none. */
  primary: CardSource | null;
  /** The website analytics connector the four analytics numbers come from (`source`, else the primary); null without one. */
  source: CardSource | null;
  metrics: {
    visitors: CardValue;
    pageviews: CardValue;
    bounceRate: CardValue;
    avgVisitDuration: CardValue;
    searchClicks: SearchClicks;
    position: CardValue;
    revenue: MoneyValue;
    rpm: MoneyValue;
  };
  /** Plain notes from the sources (not in yet, still copying), each once. */
  notes: string[];
}

export interface CardQuery {
  projectId: string;
  scope: CardScope;
  /** A preset (each source ends it at its own newest day), or custom days. Default last_30_days. */
  range?: Preset;
  from?: string;
  to?: string;
  compare?: Compare;
  /**
   * `source=ID` (or `connector:ID`, or its exact name): the website analytics
   * connector the analytics numbers come from. Default: the primary.
   */
  source?: string;
  /**
   * `compare=connector:ID`: another website analytics connector of the
   * project; each analytics number is compared with the same days counted by
   * it (compare is then `none`; search and revenue aren't compared).
   */
  compareWith?: string;
  now?: Date;
}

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

export interface ProjectConnector extends CardSource {
  primary: boolean;
  /** The project's time zone: when a card says a time ("Counted by GA4 at 14:00"). */
  projectTz?: string;
}

/** The project's connectors, oldest first. */
export async function projectConnectors(db: Db, projectId: string): Promise<ProjectConnector[]> {
  const rows = await db.execute<{
    id: string;
    type: string;
    name: string;
    primary: boolean;
    tz: string;
  }>(sql`
    select c.id::text as id, c.type, c.name, pc.is_primary as primary, p.time_zone as tz
    from project_connectors pc join connectors c on c.id = pc.connector_id
      join projects p on p.id = pc.project_id
    where pc.project_id = ${projectId} order by pc.created_at, c.created_at, c.id`);
  return rows.map((r) => ({
    connectorId: r.id,
    type: r.type,
    name: r.name,
    primary: r.primary,
    projectTz: r.tz,
  }));
}

/**
 * The website analytics connector a card's analytics numbers come from:
 * `wanted` (its ID, `connector:ID`, or its exact name) when given, else the
 * primary (else the oldest). Only that one: never another tool's numbers in
 * its place. Null when the project has none; an unknown `wanted` is an error.
 */
export function analyticsSourceOf<
  T extends { connectorId: string; type: string; name: string; primary: boolean },
>(all: T[], wanted?: string): T | null {
  const tools = all.filter((c) => isAnalytics(c.type));
  const asked = wanted
    ?.trim()
    .replace(/^connector:/, "")
    .trim()
    .toLowerCase();
  if (asked) {
    const match = tools.find((c) => c.connectorId === asked || c.name.toLowerCase() === asked);
    if (!match)
      throw new ConnectorNotFound(
        `No website analytics connector "${wanted}" in this project. ${
          tools.length
            ? `Connectors: ${tools.map((c) => `"${c.name}" (${c.connectorId})`).join(", ")}`
            : "It has none."
        }`,
      );
    return match;
  }
  return tools.find((c) => c.primary) ?? tools[0] ?? null;
}

const source = (c: CardSource): CardSource => ({
  connectorId: c.connectorId,
  type: c.type,
  name: c.name,
});

const SERVICE: Record<string, string> = {
  umami: "Umami",
  ga4: "GA4",
  pragnatics: "Pragnatics tag",
  gsc: "Google",
  bing: "Bing",
  adsense: "AdSense",
  mediavine: "Mediavine",
  ezoic: "Ezoic",
  raptive: "Raptive",
  gam: "Ad Manager",
  mgid: "MGID",
  sovrn: "Sovrn",
  freestar: "Freestar",
};

/** The label of one source: the service's short name ("Umami", "GA4", "Pragnatics tag", "Mediavine"), as the web names services. */
export const serviceLabel = (c: { type: string; name: string }) => SERVICE[c.type] ?? c.name;

const empty = <V>(reason: string): CardValue<V> => ({
  value: null,
  previous: null,
  change: null,
  sources: [],
  label: null,
  days: null,
  reason,
});

const pct = (a: number | null, b: number | null) =>
  a === null || b === null || !b ? null : Math.round(((a - b) / b) * 1000) / 10;

/** Errors the stats layer gives for people (not a bug): the copy isn't ready, no data. */
function known(error: unknown): string | null {
  const e = error as Error & { code?: unknown };
  if (error instanceof CountingCopyNotReady) return e.message;
  if (e?.constructor === Error || typeof e?.code === "string") return e.message;
  return null;
}

/**
 * What one connector's answer says of one metric: the number (with its
 * range for visitors), no traffic at all, or that it can't give it (why).
 */
function readMetric(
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

function analyticsValue(a: Overview, m: AnalyticsMetric, c: ProjectConnector) {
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

/** The scope as a stats filter; null for the whole website (no filter). */
const scopeFilter = (scope: CardScope, groupId?: string): Filter | null =>
  "group" in scope
    ? { field: "group", values: [groupId ?? scope.group] }
    : "page" in scope
      ? { field: "page", op: "is", values: [scope.page] }
      : null;

/** The scope's filter as the stats routes take them: none for the whole website. */
const filtersOf = (filter: Filter | null): Filter[] => (filter ? [filter] : []);

/**
 * An analytics answer for one connector, or why there is none. `firstDay`:
 * the project's day of the connector's first data (undefined: not known),
 * so a source that started inside the range is never shown as covering it.
 */
export type AnalyticsAnswer = { ok: Overview; firstDay?: string } | { error: string };

/** A source's answer's days: the range, and the project's day of its first data (undefined: not known). */
interface Reach {
  range: { start: string; end: string };
  firstDay?: string;
}

const reachOf = (a: { ok: Overview; firstDay?: string }): Reach => ({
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
function ownDays(v: CardValue, a: Reach): CardValue {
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
async function analyticsNumbers(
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

/** A Search Console, Bing or ad answer that can't be given: why, in its own words. */
async function settle<T>(
  p: Promise<T>,
): Promise<{ ok: T } | { error: string; currencyMixed?: true }> {
  try {
    return { ok: await p };
  } catch (error) {
    if (error instanceof AdsCurrencyMixed)
      return { error: (error as Error).message, currencyMixed: true };
    const why = known(error);
    if (why === null) throw error;
    return { error: why };
  }
}

interface EngineNumbers {
  /** Null: unknown (never 0), with `reason`. */
  clicks: number | null;
  reason?: string;
  previous: number | null;
  atLeast: boolean;
  previousAtLeast: boolean;
  /** The two periods can be compared (same number of days, both with data). */
  comparable: boolean;
  position: number | null;
  previousPosition: number | null;
  days: CardDays | null;
  previousDays: CardDays | null;
}

const weightedPosition = (weeks: readonly { position: number | null; impressions: number }[]) => {
  const w = weeks.filter((x) => x.position !== null && x.impressions > 0);
  const shown = w.reduce((n, x) => n + x.impressions, 0);
  return shown
    ? Math.round((w.reduce((n, x) => n + (x.position as number) * x.impressions, 0) / shown) * 10) /
        10
    : null;
};

async function googleNumbers(s: StatsStores, q: CardQuery, filter: Filter | null) {
  const g = await gscTotals(s.db, {
    projectId: q.projectId,
    range: q.range,
    from: q.from,
    to: q.to,
    compare: q.compare,
    filters: filtersOf(filter),
    now: q.now,
  });
  const prev = g.meta.previous;
  const out: EngineNumbers = {
    clicks: g.meta.range.noData ? null : (g.totals?.clicks ?? 0),
    ...(g.meta.range.noData ? { reason: "Google has no numbers for these days." } : {}),
    previous: prev && !prev.noData ? (g.previous?.clicks ?? 0) : null,
    // Google's row limit cut the page rows on a day: the pages' clicks are at least these.
    atLeast: !!g.totals?.atLeast,
    previousAtLeast: !!(prev && !prev.noData && g.previous?.atLeast),
    comparable: !!prev && !prev.noData && !prev.partial && !g.meta.range.noData,
    position: g.totals?.position ?? null,
    previousPosition: prev && !prev.noData ? (g.previous?.position ?? null) : null,
    days: g.meta.range.noData ? null : { from: g.meta.from, to: g.meta.to },
    previousDays: prev ? { from: prev.start, to: addDays(prev.end, -1) } : null,
  };
  return out;
}

async function bingNumbers(
  s: StatsStores,
  q: CardQuery,
  filter: Filter | null,
): Promise<EngineNumbers> {
  const t = await bingTotals(s.db, {
    projectId: q.projectId,
    range: q.range,
    from: q.from,
    to: q.to,
    compare: q.compare,
    filters: filtersOf(filter),
    now: q.now,
  });
  const prev = t.meta.previous;
  const weeks = (w: { from: string | null; to: string | null; count: number } | undefined) =>
    w?.count && w.from && w.to ? { from: w.from, to: w.to } : null;
  if (!filter) {
    // The whole website: Bing's own daily site numbers (exact), as its page
    // shows them; the position from its weekly top pages (null without a whole week).
    const noData = t.meta.range.noData;
    const had = !!prev && !prev.noData;
    return {
      clicks: noData ? null : (t.totals?.clicks ?? 0),
      ...(noData ? { reason: "Bing has no numbers for these days." } : {}),
      previous: had ? (t.previous?.clicks ?? 0) : null,
      atLeast: false,
      previousAtLeast: false,
      comparable: had && !prev?.partial && !noData,
      position: noData ? null : (t.totals?.position ?? null),
      previousPosition: had ? (t.previous?.position ?? null) : null,
      days: noData ? null : { from: t.meta.from, to: t.meta.to },
      previousDays: prev ? { from: prev.start, to: addDays(prev.end, -1) } : null,
    };
  }
  if (filter.field === "group") {
    const comparable = !!prev && !prev.noData && !prev.partial && !t.meta.range.noData;
    // No totals: none of the pages was in Bing's weekly top 100 (their clicks
    // aren't known: unknown, not 0), or the range holds no whole Bing week.
    return {
      clicks: t.totals ? t.totals.clicks : null,
      ...(t.totals
        ? {}
        : {
            reason: t.meta.weeks.count
              ? BING_NOT_LISTED
              : "Bing counts whole weeks, and these days hold none.",
          }),
      previous: prev && !prev.noData && t.previous ? t.previous.clicks : null,
      atLeast: !!(t.totals as { atLeast?: boolean } | null)?.atLeast,
      previousAtLeast: !!(t.previous as { atLeast?: boolean } | null | undefined)?.atLeast,
      comparable,
      position: t.totals?.position ?? null,
      previousPosition: t.previous?.position ?? null,
      days: weeks(t.meta.weeks),
      previousDays: weeks(prev?.weeks),
    };
  }
  // One page: its weeks outside Bing's top 100 are summed from its search
  // terms (at least), as the page report does (bingWeeksAtLeast).
  const page = (filter.values[0] ?? "") as string;
  const sum = (b: Awaited<ReturnType<typeof bingPage>>) => ({
    clicks: b.meta.weeks.count ? b.weeks.reduce((n, w) => n + w.clicks, 0) : null,
    atLeast: bingWeeksAtLeast(b.weeks, b.meta.weeks.count),
    position: weightedPosition(b.weeks),
    weeks: weeks(b.meta.weeks),
  });
  const now = sum(
    await bingPage(s.db, {
      projectId: q.projectId,
      page,
      range: q.range,
      from: q.from,
      to: q.to,
      limit: 1,
      now: q.now,
    }),
  );
  const was =
    prev && !prev.noData
      ? sum(
          await bingPage(s.db, {
            projectId: q.projectId,
            page,
            from: prev.start,
            to: addDays(prev.end, -1),
            limit: 1,
            now: q.now,
          }),
        )
      : null;
  return {
    clicks: now.clicks,
    ...(now.clicks === null
      ? { reason: "Bing counts whole weeks, and these days hold none." }
      : {}),
    previous: was?.clicks ?? null,
    atLeast: now.atLeast,
    previousAtLeast: !!was?.atLeast,
    comparable: !!was && !prev?.partial && now.clicks !== null && was.clicks !== null,
    position: now.position,
    previousPosition: was?.position ?? null,
    days: now.weeks,
    previousDays: was?.weeks ?? null,
  };
}

/** Why Bing's part of a group's clicks isn't known. */
const BING_NOT_LISTED =
  "None of these pages was in Bing's top 100 pages in these weeks, so Bing's clicks for them aren't known.";

const engineSource = (connectors: ProjectConnector[], type: "gsc" | "bing"): CardSource[] =>
  connectors.filter((c) => c.type === type).map(source);

/**
 * Search clicks (Google and Bing added: they are different people's clicks)
 * and the average position (Google's, else Bing's: positions are never mixed).
 */
async function searchNumbers(
  s: StatsStores,
  q: CardQuery,
  all: ProjectConnector[],
  filter: Filter | null,
): Promise<{ clicks: SearchClicks; position: CardValue }> {
  const gSources = engineSource(all, "gsc");
  const bSources = engineSource(all, "bing");
  const noSearch = "Connect Google Search Console or Bing to see search clicks.";
  if (!gSources.length && !bSources.length)
    return {
      clicks: { ...empty(noSearch), parts: [] },
      position: empty("Connect Google Search Console or Bing to see the average position."),
    };
  const [google, bing] = await Promise.all([
    gSources.length ? settle(googleNumbers(s, q, filter)) : null,
    bSources.length ? settle(bingNumbers(s, q, filter)) : null,
  ]);
  const engines = [
    google && "ok" in google ? { key: "google" as const, n: google.ok, sources: gSources } : null,
    bing && "ok" in bing ? { key: "bing" as const, n: bing.ok, sources: bSources } : null,
  ].filter((e) => e !== null);
  const errors = [google, bing].flatMap((e) => (e && "error" in e ? [e.error] : []));
  const compared = (q.compare ?? "none") !== "none";

  // Clicks: the engines with a number, added. An engine whose number isn't
  // known is left out of the sum (never counted as 0), its part kept with why.
  const withClicks = engines.filter((e) => e.n.clicks !== null);
  const unknown = engines.filter((e) => e.n.clicks === null);
  const unknownPart = (e: (typeof engines)[number]) => ({
    source: e.key,
    value: null,
    previous: null,
    days: e.n.days,
    ...(e.n.reason ? { reason: e.n.reason } : {}),
  });
  let clicks: SearchClicks;
  if (!withClicks.length)
    clicks = {
      ...empty(
        unknown.find((e) => e.n.reason)?.n.reason ??
          errors[0] ??
          "No search numbers for this range yet.",
      ),
      parts: unknown.map(unknownPart),
    };
  else {
    const value = withClicks.reduce((n, e) => n + (e.n.clicks as number), 0);
    // An engine without an earlier number would show its whole count as growth: no previous then.
    const allEarlier = compared && withClicks.every((e) => e.n.previous !== null);
    const previous = allEarlier
      ? withClicks.reduce((n, e) => n + (e.n.previous as number), 0)
      : null;
    const atLeast = withClicks.some((e) => e.n.atLeast);
    const previousAtLeast = allEarlier && withClicks.some((e) => e.n.previousAtLeast);
    // A bound on either side: no change.
    const comparable =
      allEarlier && withClicks.every((e) => e.n.comparable) && !atLeast && !previousAtLeast;
    const sources = withClicks.flatMap((e) => e.sources);
    const both = withClicks.length === 2;
    const only = withClicks[0]?.key === "google" ? "Google" : "Bing";
    // A connected engine left out (its number isn't known, or it couldn't answer): said once.
    const missing = unknown[0];
    const leftOut =
      !both && gSources.length && bSources.length
        ? missing?.n.reason
          ? `${missing.n.reason} These are ${only}'s clicks only.`
          : only === "Google"
            ? "Bing has no numbers for these days, so these are Google's clicks only."
            : "Google has no numbers for these days, so these are Bing's clicks only."
        : null;
    const bounded = withClicks.filter((e) => e.n.atLeast).map((e) => e.key);
    const atLeastNote = !atLeast
      ? null
      : bounded.length === 2
        ? "Google and Bing left some pages out of their reports, so the clicks may be higher."
        : bounded[0] === "google"
          ? "Google left some pages out of its reports on some days, so the clicks may be higher."
          : "Bing lists only its top pages each week, so the clicks may be higher.";
    const notes = [
      atLeastNote,
      leftOut,
      !atLeast && previousAtLeast
        ? "Some pages were left out of the earlier period's reports, so no change is shown."
        : null,
    ].filter((n) => n !== null);
    const note = notes.length
      ? notes.join(" ")
      : compared && previous === null
        ? "No earlier search data to compare with."
        : both && filter
          ? "Google's days and Bing's whole weeks, added."
          : null;
    clicks = {
      value,
      previous,
      change: comparable ? pct(value, previous) : null,
      ...(atLeast ? { atLeast: true as const } : {}),
      ...(previousAtLeast && previous !== null ? { previousAtLeast: true as const } : {}),
      sources,
      label: both ? "Google + Bing" : only,
      days: both ? null : (withClicks[0]?.n.days ?? null),
      ...(compared && !both ? { previousDays: withClicks[0]?.n.previousDays ?? null } : {}),
      parts: [
        ...withClicks.map((e) => ({
          source: e.key,
          value: e.n.clicks,
          previous: e.n.previous,
          ...(e.n.atLeast ? { atLeast: true as const } : {}),
          days: e.n.days,
        })),
        ...unknown.map(unknownPart),
      ],
      ...(note ? { note } : {}),
    };
  }

  // Position: Google's, else Bing's.
  const pos = engines.find((e) => e.n.position !== null);
  const position: CardValue = pos
    ? {
        value: pos.n.position,
        previous: compared ? pos.n.previousPosition : null,
        // Lower is better: the change is in places, not %.
        change:
          compared && pos.n.previousPosition !== null && pos.n.position !== null
            ? Math.round((pos.n.position - pos.n.previousPosition) * 10) / 10
            : null,
        sources: pos.sources,
        label: pos.key === "google" ? "Google" : "Bing",
        days: pos.n.days,
        ...(compared ? { previousDays: pos.n.previousDays } : {}),
        ...(pos.key === "bing" && gSources.length
          ? { note: "Google has no position for this here, so this is Bing's." }
          : {}),
      }
    : empty(
        errors[0] ??
          (!filter
            ? "The site had no search impressions in this range."
            : filter.field === "group"
              ? "These pages had no search impressions in this range."
              : "This page had no search impressions in this range."),
      );
  return { clicks, position };
}

/** One ad answer (ads/totals for a group, ads/page for a page), as revenueNumbers reads it. */
interface AdsAnswer {
  currency: string | null;
  totals: AdsNumbers | null;
  previous: AdsNumbers | null;
  previousCurrency: string | null;
  /** Each network's own revenue now and in the compared period (null: none). */
  connectors: {
    id: string;
    currency: string | null;
    mixed: boolean;
    revenue: string | null;
    previous: string | null;
  }[];
  days: CardDays;
  previousDays: CardDays | null;
  /** Why Pragnatics RPM is null (meta.pragnaticsRpm.reason), if it is. */
  rpmReason: AdsPragnaticsRpm["reason"];
  /** ads/totals: how many of each period's days the networks have data for. */
  coverage: {
    days: number;
    previousDays: number | null;
    previousNoData: boolean;
    partial: boolean;
  } | null;
}

/** Revenue and RPM (revenue per 1,000 pageviews), ad networks added in one currency. */
async function revenueNumbers(
  s: StatsStores,
  q: CardQuery,
  all: ProjectConnector[],
  filter: Filter | null,
  options: { skipViews?: boolean } = {},
): Promise<{ revenue: MoneyValue; rpm: MoneyValue }> {
  const ads = all.filter((c) => isAd(c.type));
  const noAds = (what: string) => ({
    ...empty<string>(`Connect an ad network to see ${what}.`),
    currency: null,
  });
  if (!ads.length)
    return {
      revenue: noAds("revenue"),
      rpm: { ...noAds("RPM"), value: null } as MoneyValue,
    };
  const span = { range: q.range, from: q.from, to: q.to, now: q.now };
  // A group or the whole website: ads/totals (the site: no filter, as the ads page).
  const answer = await settle<AdsAnswer>(
    filter?.field !== "page"
      ? adsTotals(s, {
          projectId: q.projectId,
          ...span,
          compare: q.compare,
          filters: filtersOf(filter),
          ...(options.skipViews ? { skipViews: true } : {}),
        }).then((a) => ({
          currency: a.currency ?? null,
          totals: a.totals,
          previous: a.previous ?? null,
          previousCurrency: a.previousCurrency ?? null,
          connectors: a.connectors.map((c) => ({
            id: c.id,
            currency: c.currency,
            mixed: c.mixedCurrency,
            revenue: c.totals?.revenue ?? null,
            previous: c.previous?.revenue ?? null,
          })),
          days: { from: a.meta.from as string, to: a.meta.to as string },
          previousDays: a.meta.previous
            ? { from: a.meta.previous.start as string, to: addDays(a.meta.previous.end, -1) }
            : null,
          rpmReason: a.meta.pragnaticsRpm?.reason ?? null,
          // How many of each period's days the networks have data for.
          coverage: {
            days: a.meta.range.days,
            previousDays: a.meta.previous?.days ?? null,
            previousNoData: !!a.meta.previous?.noData,
            partial: !!a.meta.previous?.partial,
          },
        }))
      : adsPage(s, { projectId: q.projectId, page: filter.values[0] ?? "", ...span }).then((a) => ({
          currency: a.currency ?? null,
          totals: a.totals,
          previous: null,
          previousCurrency: null,
          connectors: a.connectors.map((c) => ({
            id: c.id,
            currency: a.currency ?? null,
            mixed: false,
            revenue: c.totals?.revenue ?? null,
            previous: null,
          })),
          days: { from: a.meta.from as string, to: a.meta.to as string },
          previousDays: null,
          rpmReason: a.meta.pragnaticsRpm?.reason ?? null,
          coverage: null,
        })),
  );
  const mixedWhy = "Revenue comes in more than one currency, so it isn't added up.";
  if ("error" in answer) {
    const why = answer.currencyMixed ? mixedWhy : answer.error;
    return {
      revenue: { ...empty<string>(why), currency: null },
      rpm: { ...empty<string>(why), currency: null },
    };
  }
  const a = answer.ok;
  const earning = a.connectors.filter((c) => c.revenue !== null);
  const sources = ads.filter((c) => earning.some((e) => e.id === c.connectorId)).map(source);
  const shown = sources.length ? sources : ads.map(source);
  const label =
    shown.length === 1 ? serviceLabel(shown[0] as CardSource) : `${shown.length} networks`;
  const t = a.totals;
  // No combined totals while networks have revenue: it is in more than one
  // currency (networks differ, or one changed its own), never "no revenue".
  const mixed =
    !t &&
    (a.connectors.some((c) => c.mixed) || new Set(earning.map((c) => c.currency ?? "?")).size > 1);
  if (mixed)
    return {
      revenue: { ...empty<string>(mixedWhy), sources: shown, label, days: a.days, currency: null },
      rpm: { ...empty<string>(mixedWhy), sources: shown, label, days: a.days, currency: null },
    };
  if (!t || t.revenue === null)
    return {
      revenue: {
        ...empty<string>(
          !filter
            ? "No ad revenue in this range."
            : filter.field === "group"
              ? "No ad revenue from these pages in this range."
              : "No ad revenue from this page in this range.",
        ),
        sources: shown,
        label,
        days: a.days,
        currency: a.currency,
      },
      rpm: {
        ...empty<string>("No revenue in this range."),
        sources: shown,
        label,
        days: a.days,
        currency: a.currency,
      },
    };
  const compared = (q.compare ?? "none") !== "none" && filter?.field !== "page";
  // The compared number counts only when it is in the same currency and comes
  // from the same networks the label names; and a change only when both
  // periods cover the same number of days and neither side is a bound.
  const sameCurrency = a.previousCurrency === null || a.previousCurrency === a.currency;
  const before = a.connectors.filter((c) => c.previous !== null).map((c) => c.id);
  const sameNetworks =
    before.length === earning.length && earning.every((c) => before.includes(c.id));
  const prev = a.previous && sameCurrency && sameNetworks ? a.previous : null;
  const partial = !!a.coverage?.partial;
  const exact = !t.atLeast && !prev?.atLeast;
  const compareNote = !compared
    ? null
    : !a.previous && a.connectors.some((c) => c.previous !== null)
      ? "The earlier revenue is in more than one currency, so it isn't compared."
      : a.coverage?.previousNoData || !a.previous || a.previous.revenue === null
        ? "No earlier ad revenue to compare with."
        : !sameCurrency
          ? "The earlier revenue is in another currency, so it isn't compared."
          : !sameNetworks
            ? "Different ad networks had revenue in the earlier period, so it isn't compared."
            : partial
              ? `Revenue isn't compared: the ad networks have data for ${a.coverage?.days} ${a.coverage?.days === 1 ? "day" : "days"} of this range and ${a.coverage?.previousDays} of the earlier one.`
              : !exact
                ? "One of the two periods is a lowest possible number, so no change is shown."
                : null;
  const canChange = !!prev && !partial && exact;
  const revenueNote = [
    t.atLeast
      ? "On some days the ad networks left pages out of their reports, so revenue may be higher."
      : null,
    compareNote,
  ].filter((n) => n !== null);
  const revenue: MoneyValue = {
    value: t.revenue,
    previous: prev ? prev.revenue : null,
    change:
      canChange && prev?.revenue != null ? pct(Number(t.revenue), Number(prev.revenue)) : null,
    ...(t.atLeast ? { atLeast: true as const } : {}),
    ...(prev?.atLeast ? { previousAtLeast: true as const } : {}),
    sources: shown,
    label,
    days: a.days,
    ...(a.previousDays ? { previousDays: a.previousDays } : {}),
    currency: a.currency,
    ...(revenueNote.length ? { note: revenueNote.join(" ") } : {}),
  };
  const rpmOf = (n: { pragnaticsRpm: number | null } | null) =>
    n?.pragnaticsRpm === null || n?.pragnaticsRpm === undefined ? null : n.pragnaticsRpm.toFixed(2);
  const rpmNow = rpmOf(t);
  const rpmWas = rpmOf(prev);
  // Revenue is compared but the earlier RPM is missing (the site's pageviews
  // start inside or after the earlier period): no change, said once.
  const rpmCompareNote =
    compareNote === null && compared && prev && rpmNow !== null && rpmWas === null
      ? "RPM isn't compared: your site's pageviews don't cover the earlier period."
      : compareNote;
  const rpm: MoneyValue = {
    value: rpmNow,
    previous: rpmWas,
    change:
      rpmNow !== null && rpmWas !== null && canChange ? pct(Number(rpmNow), Number(rpmWas)) : null,
    ...(t.atLeast ? { atLeast: true as const } : {}),
    sources: shown,
    label,
    days: a.days,
    ...(a.previousDays ? { previousDays: a.previousDays } : {}),
    currency: a.currency,
    ...(rpmNow === null
      ? {
          reason:
            a.rpmReason === "incomplete_hours"
              ? "Some hours of site traffic are missing, so Pragnatics RPM is unavailable."
              : a.rpmReason === "not_covered"
                ? "Your site's pageviews start partway through this range, so RPM can't be worked out."
                : "RPM needs pageviews from website analytics for the same days.",
        }
      : {
          note: [
            "Revenue per 1,000 pageviews counted by the primary analytics connector; close, not exact.",
            rpmCompareNote,
          ]
            .filter((n) => n !== null)
            .join(" "),
        }),
  };
  return { revenue, rpm };
}

/** The group's ID and name (by ID or exact name). */
async function groupOf(db: Db, projectId: string, ref: string) {
  const id = await groupIdOf(db, projectId, ref);
  const [g] = await db.execute<{ id: string; name: string }>(sql`
    select id::text as id, name from page_groups where id = ${id}::uuid`);
  if (!g) throw new Error(`No page group "${ref}" in this project`);
  return g;
}

/**
 * The Quick glance numbers for a group, a page or the whole website
 * (docs/api.md, "Cards"): each number from one source, named, with its
 * compared number from the same source. The whole website takes no filter:
 * each source's own site numbers, as its own page shows them.
 */
/** All time has no days before it: it compares with nothing, whatever was asked. */
const allTimeAlone = <Q extends { range?: Preset; from?: string; compare?: Compare }>(q: Q): Q =>
  !q.from && q.range === "all_time" && q.compare && q.compare !== "none"
    ? { ...q, compare: "none" }
    : q;

export async function glance(s: StatsStores, q0: CardQuery): Promise<Glance> {
  const q = allTimeAlone(q0);
  const all = await projectConnectors(s.db, q.projectId);
  const group = "group" in q.scope ? await groupOf(s.db, q.projectId, q.scope.group) : null;
  const filter = scopeFilter(q.scope, group?.id);
  // The primary, even when the stored flag is missing (the oldest analytics connector).
  const primary = analyticsSourceOf(all);
  const from = analyticsSourceOf(all, q.source);
  const [analytics, search, money] = await Promise.all([
    analyticsNumbers(s, q, from, filter),
    searchNumbers(s, q, all, filter),
    revenueNumbers(s, q, all, filter),
  ]);
  return {
    scope: group ? { group } : "page" in q.scope ? { page: q.scope.page } : { site: true },
    primary: primary ? source(primary) : null,
    source: from ? source(from) : null,
    metrics: {
      ...analytics.values,
      searchClicks: search.clicks,
      position: search.position,
      revenue: money.revenue,
      rpm: money.rpm,
    },
    notes: analytics.notes,
  };
}

// ---------------------------------------------------------------------------
// Internal links (site_links, saved by the site reader)
// ---------------------------------------------------------------------------

/** Linking pages listed for a page, and group pages listed without links in. */
export const LINKS_LISTED = 20;

/**
 * How much of the site the reader has read for links: pages in its sitemaps
 * whose links are saved, of all pages in its sitemaps. The site reader reads
 * every website project's pages (site-reader, readSite). `state`: `off` (it
 * can't: not a website, no domain in the page rules, or a finished sitemap
 * read found no pages), `reading` (the first full pass isn't done),
 * `partial` (every page read, but some pages' links couldn't all be kept:
 * `leftOut`), `done`.
 */
export interface LinksCoverage {
  state: "off" | "reading" | "partial" | "done";
  pages: number;
  read: number;
  /** Read pages with links the reader found but couldn't keep (a very long address, or too many). */
  leftOut: number;
  /** One plain sentence for the page; null when done. */
  note: string | null;
}

const leftOutNote = (n: number) =>
  `On ${n.toLocaleString("en-US")} ${n === 1 ? "page" : "pages"} Pragnatics couldn't keep every link (a very long address, or more than 5,000 links on one page), so some internal links are missing.`;

export async function linksCoverage(db: Db, projectId: string): Promise<LinksCoverage> {
  const [[row], rules] = await Promise.all([
    db.execute<{
      pages: number;
      read: number;
      leftOut: number;
      type: string | null;
      sitemapsRead: boolean;
    }>(sql`
      with sp as (
        select
          (count(*) filter (where in_sitemap))::int as pages,
          (count(*) filter (where in_sitemap and links_read_at is not null))::int as read,
          (count(*) filter (where links_read_at is not null and links_left_out > 0))::int as "leftOut"
        from site_pages where project_id = ${projectId}
      )
      select sp.pages, sp.read, sp."leftOut",
        (select type from projects where id = ${projectId}) as type,
        exists (select 1 from site_reader_state where project_id = ${projectId}
          and sitemaps_read_at is not null) as "sitemapsRead"
      from sp`),
    projectPageRules(db, projectId),
  ]);
  const pages = row?.pages ?? 0;
  const read = row?.read ?? 0;
  const leftOut = row?.leftOut ?? 0;
  const off = (note: string): LinksCoverage => ({ state: "off", pages, read, leftOut, note });
  if (row?.type !== "website") return off("Internal links are only for websites.");
  // The reader reads the site at the first hostname of the project's page rules (siteOrigin).
  if (!rules.hostnames.length)
    return off(
      "Pragnatics can't read this site's pages because the project has no domain set, so internal links aren't known.",
    );
  if (!pages && read === 0 && row.sitemapsRead)
    return off(
      "Pragnatics found no pages in this site's sitemap, so it can't read them for internal links.",
    );
  if (!pages)
    return {
      state: "reading",
      pages,
      read,
      leftOut,
      note: "Still reading your site: internal links show once its sitemap and pages are read.",
    };
  if (read < pages)
    return {
      state: "reading",
      pages,
      read,
      leftOut,
      note: `Still reading your site (${read.toLocaleString("en-US")} of ${pages.toLocaleString("en-US")} pages so far), so some internal links may be missing.`,
    };
  if (leftOut) return { state: "partial", pages, read, leftOut, note: leftOutNote(leftOut) };
  return { state: "done", pages, read, leftOut, note: null };
}

/** Links from pages that answered when last read (2xx) count; a page's links are as of its last read. */
const LIVE_FROM = sql`exists (select 1 from site_pages f where f.project_id = l.project_id
  and f.page_key = l.from_key and f.status between 200 and 299)`;

export interface PageLinks {
  scope: { page: string };
  coverage: LinksCoverage;
  /** Distinct pages of the site that link to this page; null while no page is read for links. */
  linkingPages: number | null;
  /** Up to LINKS_LISTED linking pages: the site's most linked-to pages first, then by key. */
  top: { pageKey: string; url: string | null }[];
  /** Pages this page links to (its own read), or null when it hasn't been read for links. */
  linksOut: number | null;
}

/** Internal links to one page. */
export async function pageLinks(
  db: Db,
  q: { projectId: string; page: string },
): Promise<PageLinks> {
  const coverage = await linksCoverage(db, q.projectId);
  if (coverage.state === "off" || coverage.read === 0)
    return { scope: { page: q.page }, coverage, linkingPages: null, top: [], linksOut: null };
  const [[counts], top] = await Promise.all([
    db.execute<{ linking: number; out: number | null }>(sql`
      select (select count(*)::int from site_links l where l.project_id = ${q.projectId}
          and l.to_key = ${q.page} and ${LIVE_FROM}) as linking,
        (select case when s.links_read_at is null then null else
          (select count(*)::int from site_links o where o.project_id = s.project_id and o.from_key = s.page_key) end
         from site_pages s where s.project_id = ${q.projectId} and s.page_key = ${q.page}) as out`),
    // Linking pages that are linked to most themselves first (the site's main pages), then by key.
    db.execute<{ pageKey: string; url: string | null }>(sql`
      select l.from_key as "pageKey", f.url,
        (select count(*) from site_links i where i.project_id = l.project_id and i.to_key = l.from_key) as weight
      from site_links l join site_pages f on f.project_id = l.project_id and f.page_key = l.from_key
      where l.project_id = ${q.projectId} and l.to_key = ${q.page} and f.status between 200 and 299
      order by weight desc, l.from_key limit ${LINKS_LISTED}`),
  ]);
  return {
    scope: { page: q.page },
    coverage,
    linkingPages: counts?.linking ?? 0,
    top: top.map((t) => ({ pageKey: t.pageKey, url: t.url })),
    linksOut: counts?.out ?? null,
  };
}

export interface GroupLinks {
  scope: { group: { id: string; name: string } };
  coverage: LinksCoverage;
  /** The group's pages the reader knows (site_pages, in a sitemap, answered 2xx). */
  pages: number;
  /** Of those, pages that at least one other page of the site links to. Null (and the rest) while no page is read for links. */
  withLinksIn: number | null;
  /** Pages no other page links to ("orphans"): count, and the first LINKS_LISTED by key. */
  orphans: { count: number; pages: { pageKey: string; url: string | null }[] } | null;
  /** Links from the group's pages to other group pages, and to the rest of the site. */
  linksWithin: number | null;
  linksToSite: number | null;
}

/**
 * Internal links of a group: its pages the site reader knows (in a sitemap
 * and answering), how many have links in from any page of the site, and
 * those with none. The group's pages are matched as every group answer does
 * (listed pages and rules: groupTakes in SQL, inGroupSql).
 */
export async function groupLinks(
  db: Db,
  q: { projectId: string; group: string },
): Promise<GroupLinks> {
  const g = await groupOf(db, q.projectId, q.group);
  return {
    scope: { group: g },
    ...(await linksOver(db, q.projectId, inGroupPg(sql.raw("s.page_key"), g.id))),
  };
}

export interface SiteLinks extends Omit<GroupLinks, "scope"> {
  scope: { site: true };
}

/**
 * Internal links of the whole website: every page in its sitemaps the site
 * reader knows (as groupLinks, without the group test). `linksWithin`: links
 * between those pages; `linksToSite`: links from them to the site's other
 * addresses (pages not in a sitemap, or not opening fine).
 */
export async function siteLinks(db: Db, q: { projectId: string }): Promise<SiteLinks> {
  return { scope: { site: true }, ...(await linksOver(db, q.projectId, sql`true`)) };
}

/** The links numbers of the sitemap pages `inScope` takes (a test on `s.page_key`). */
async function linksOver(
  db: Db,
  projectId: string,
  inScope: SQL,
): Promise<Omit<GroupLinks, "scope">> {
  const coverage = await linksCoverage(db, projectId);
  // The scope's pages in the sitemap that open fine, or aren't read yet
  // (status null): "of this group's N pages" counts them all.
  const members = sql`(select s.page_key, s.url, s.status from site_pages s
    where s.project_id = ${projectId} and s.in_sitemap
      and (s.status is null or s.status between 200 and 299)
      and ${inScope})`;
  // No page read for links: links in aren't known, so skip heavy site_links scans.
  if (coverage.state === "off" || coverage.read === 0) {
    const [countRow] = await db.execute<{ pages: number }>(
      sql`select count(*)::int as pages from ${members} m`,
    );
    return {
      coverage,
      pages: countRow?.pages ?? 0,
      withLinksIn: null,
      orphans: null,
      linksWithin: null,
      linksToSite: null,
    };
  }
  const [[row], orphans] = await Promise.all([
    db.execute<{
      pages: number;
      read: number;
      withIn: number;
      readWithIn: number;
      within: number;
      toSite: number;
    }>(sql`
      with m as materialized ${members},
      linked as (select distinct l.to_key from site_links l join m on m.page_key = l.to_key
        where l.project_id = ${projectId} and l.from_key <> l.to_key and ${LIVE_FROM}),
      out as (select l.to_key, (l.to_key in (select page_key from m)) as inside from site_links l
        join m on m.page_key = l.from_key where l.project_id = ${projectId})
      select (select count(*)::int from m) as pages,
        (select count(*)::int from m where status is not null) as "read",
        (select count(*)::int from linked) as "withIn",
        (select count(*)::int from linked join m on m.page_key = linked.to_key
          where m.status is not null) as "readWithIn",
        (select count(*)::int from out where inside) as within,
        (select count(*)::int from out where not inside) as "toSite"`),
    db.execute<{ pageKey: string; url: string }>(sql`
      with m as materialized ${members}
      select m.page_key as "pageKey", m.url from m
      where m.status is not null and not exists (select 1 from site_links l where l.project_id = ${projectId}
        and l.to_key = m.page_key and ${LIVE_FROM})
      order by m.page_key limit ${LINKS_LISTED}`),
  ]);
  const pages = row?.pages ?? 0;
  const withIn = row?.withIn ?? 0;
  return {
    coverage,
    pages,
    withLinksIn: withIn,
    // Orphans only among pages read: a page not read yet isn't known to be one.
    orphans: {
      count: (row?.read ?? 0) - (row?.readWithIn ?? 0),
      pages: orphans,
    },
    linksWithin: row?.within ?? 0,
    linksToSite: row?.toSite ?? 0,
  };
}

/** Whether a page key is in a group, in Postgres: the same test as every group answer (inGroupSql). */
const inGroupPg = (key: ReturnType<typeof sql.raw>, groupId: string) =>
  inGroupSql(key, sql`${groupId}::uuid`);

// ---------------------------------------------------------------------------
// Backlinks for a group (Bing)
// ---------------------------------------------------------------------------

export interface GroupBacklinks {
  scope: { group: { id: string; name: string } };
  /**
   * The backlinks' source: Bing for now. If an SEO data source is added it
   * comes first and Bing is the fallback; `source` names which answered.
   */
  source: CardSource | null;
  label: string | null;
  /** Null with `reason` when no source has backlinks for the site. */
  links: number | null;
  /** Distinct linking sites (domains), and the top ones. */
  sites: number | null;
  topSites: { domain: string; links: number }[];
  /** The group's pages with the most links from other sites. */
  topPages: { pageKey: string; links: number; sites: number }[];
  reason?: string;
}

/** Bing's backlinks summed over a group's pages (each link once, gone ones left out). */
export async function groupBacklinks(
  db: Db,
  q: { projectId: string; group: string },
): Promise<GroupBacklinks> {
  const g = await groupOf(db, q.projectId, q.group);
  return {
    scope: { group: g },
    ...(await backlinksOver(db, q.projectId, g.id)),
  };
}

export interface SiteBacklinks extends Omit<GroupBacklinks, "scope"> {
  scope: { site: true };
}

/**
 * Bing's backlinks of the whole website (as groupBacklinks, every page): each
 * link to a page once (a page's addresses share its page key), gone ones left out.
 */
export async function siteBacklinks(db: Db, q: { projectId: string }): Promise<SiteBacklinks> {
  return { scope: { site: true }, ...(await backlinksOver(db, q.projectId, null)) };
}

/** Bing's backlinks of a group's pages (`groupId`), or of every page (null). */
async function backlinksOver(
  db: Db,
  projectId: string,
  groupId: string | null,
): Promise<Omit<GroupBacklinks, "scope">> {
  const all = await projectConnectors(db, projectId);
  const bing = all.filter((c) => c.type === "bing");
  const base = { topSites: [], topPages: [] };
  if (!bing.length)
    return {
      ...base,
      source: null,
      label: null,
      links: null,
      sites: null,
      reason: groupId
        ? "Connect Bing to see the sites that link to these pages. Google's API gives no backlinks."
        : "Connect Bing to see the sites that link to this site. Google's API gives no backlinks.",
    };
  const ids = sql.join(
    bing.map((c) => sql`${c.connectorId}::uuid`),
    sql`, `,
  );
  const [any] = await db.execute<{ any: boolean }>(
    sql`select exists (select 1 from bing_backlinks where connector_id in (${ids})) as any`,
  );
  const named = { source: source(bing[0] as CardSource), label: "Bing" };
  if (!any?.any)
    return {
      ...base,
      ...named,
      links: null,
      sites: null,
      reason: "Bing hasn't reported any backlinks for this site yet.",
    };
  const links = await db.execute<{ pageKey: string; sourceUrl: string }>(sql`
    with b as (
      select distinct on (connector_id, page, source_url) page_key, source_url, gone from bing_backlinks
      where connector_id in (${ids}) order by connector_id, page, source_url, day desc
    )
    select page_key as "pageKey", source_url as "sourceUrl" from b
    where not gone${groupId ? sql` and ${inGroupPg(sql.raw("b.page_key"), groupId)}` : sql``}`);
  const host = (u: string) => {
    try {
      return normalizeHost(new URL(u).hostname);
    } catch {
      return u;
    }
  };
  const bySite = new Map<string, number>();
  const byPage = new Map<string, { links: number; sites: Set<string> }>();
  const seen = new Set<string>();
  for (const l of links) {
    const once = `${l.pageKey} ${l.sourceUrl}`;
    if (seen.has(once)) continue;
    seen.add(once);
    const d = host(l.sourceUrl);
    bySite.set(d, (bySite.get(d) ?? 0) + 1);
    const p = byPage.get(l.pageKey) ?? { links: 0, sites: new Set<string>() };
    p.links++;
    p.sites.add(d);
    byPage.set(l.pageKey, p);
  }
  return {
    ...base,
    ...named,
    links: seen.size,
    sites: bySite.size,
    topSites: [...bySite]
      .map(([domain, n]) => ({ domain, links: n }))
      .sort((a, b) => b.links - a.links || (a.domain < b.domain ? -1 : 1))
      .slice(0, LINKS_LISTED),
    topPages: [...byPage]
      .map(([pageKey, p]) => ({ pageKey, links: p.links, sites: p.sites.size }))
      .sort((a, b) => b.links - a.links || (a.pageKey < b.pageKey ? -1 : 1))
      .slice(0, LINKS_LISTED),
  };
}

// ---------------------------------------------------------------------------
// The groups list's cards
// ---------------------------------------------------------------------------

/** Groups answered at most per request (the list pages through them). */
export const GROUP_CARDS = { default: 24, max: 100 };
/**
 * How long one groups list waits for GA4 in all, from its start: each group's
 * own asks (its visitors, the compared period, its chart's steps) queue for
 * the property one at a time, so a list of many groups would wait for each in
 * turn. Asks not answered by then go on and are kept for the next view; the
 * cards show their range now. Kept answers are read whatever the time.
 */
export const GROUP_CARDS_GA4_MS = 4000;

export interface GroupCard {
  id: string;
  name: string;
  /** Pages in the group (as groupPages counts them); null when they can't be counted. */
  pages: number | null;
  visitors: CardValue;
  /**
   * Visitors (and pageviews) per step, from the same source as `visitors`.
   * `incomplete`: the step is still going on (or GA4 sent only part of it);
   * left out when finished.
   */
  series: {
    time: string;
    visitors: number | null;
    pageviews: number | null;
    incomplete?: true;
  }[];
  /** Null when no search engine (Search Console, Bing) is connected. */
  searchClicks: SearchClicks | null;
  /** Null when no ad network is connected. */
  revenue: MoneyValue | null;
}

export interface GroupCards {
  groups: GroupCard[];
  /** More groups after these (send offset). */
  more: boolean;
  total: number;
  /** The visitors' and series' source for every group (one per project). */
  source: CardSource | null;
  step: string | null;
  notes: string[];
}

/** Runs `f` over `items`, `limit` at a time, in order. */
async function pool<T, R>(items: T[], limit: number, f: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await f(items[i] as T);
      }
    }),
  );
  return out;
}

/**
 * The groups list's cards for a range: per group its visitors (one source for
 * the whole list, as the Quick glance takes it: `source`, else the primary,
 * over its own days) with the compared number, a small series of
 * the group's chart, search clicks, revenue (with ad networks) and page
 * count. Groups by name, paged (`limit`, `offset`); visitors for all of them
 * come from one counting copy query, the series and the search and ad
 * numbers per group, a few at a time.
 */
export async function groupCards(
  s0: StatsStores,
  q0: Omit<CardQuery, "scope"> & {
    limit?: number;
    offset?: number;
    pages?: Map<string, number>;
    /** For tests: GROUP_CARDS_GA4_MS. */
    ga4Ms?: number;
  },
): Promise<GroupCards> {
  const q = allTimeAlone(q0);
  // What GA4 has sent and copied: read once for every card's questions. GA4
  // is waited for GROUP_CARDS_GA4_MS in all.
  const ga4 = s0.rangeVisitors;
  const steps = ga4?.steps;
  const signal = AbortSignal.timeout(q.ga4Ms ?? GROUP_CARDS_GA4_MS);
  const sharedGroups = s0.sharedGroups ?? groupTables(s0.db, q.projectId);
  sharedGroups.catch(() => {});
  const s: StatsStores = {
    ...s0,
    sharedGroups,
    sharedPicked: s0.sharedPicked ?? new Map(),
    sharedMeta: s0.sharedMeta ?? new Map(),
    lateShared: s0.lateShared ?? new Map(),
    ...(ga4
      ? {
          rangeVisitors: Object.assign(
            (ask: RangeVisitorsAsk) => ga4({ ...ask, signal }),
            steps ? { steps: (ask: StepVisitorsAsk) => steps({ ...ask, signal }) } : {},
          ),
        }
      : {}),
  };
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? GROUP_CARDS.default), 1), GROUP_CARDS.max);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const [groups, all] = await Promise.all([
    s.db.execute<{ id: string; name: string }>(sql`
      select id::text as id, name from page_groups where project_id = ${q.projectId} order by name, id`),
    projectConnectors(s.db, q.projectId),
  ]);
  const shown = groups.slice(offset, offset + limit);
  const notes: string[] = [];
  const range = q.from ? { from: q.from, to: q.to ?? q.from } : (q.range ?? "last_30_days");
  const compare = q.compare ?? "none";

  // Visitors of every shown group, in one list, from the one source the
  // Quick glance takes (`source`, else the primary); never another tool's.
  // Its numbers must be in for these days by the same rule as the Quick
  // glance (readMetric, on the source's overview for the range): a source
  // whose numbers aren't in yet (GA4's today) is never read as 0 from a list
  // that has no rows for it.
  const chosen = analyticsSourceOf(all, q.source);
  type List = Awaited<ReturnType<typeof top>>;
  let from: ProjectConnector | null = null;
  let rows = new Map<string, List["rows"][number]>();
  let meta: List["meta"] | null = null;
  let reach: Reach | undefined;
  let previousUnknown = false;
  const got =
    shown.length && chosen
      ? await (async () => {
          const ask = { projectId: q.projectId, connector: chosen.connectorId, range, now: q.now };
          const [ov, list] = await Promise.all([
            overview(s, { ...ask, compare }).then(
              async (ok): Promise<AnalyticsAnswer> => ({
                ok,
                firstDay: await firstDataDayOf(s, ask),
              }),
              (error): AnalyticsAnswer => {
                const why = known(error);
                if (why === null) throw error;
                return { error: why };
              },
            ),
            settle(
              top(s, {
                ...ask,
                compare,
                by: "group",
                values: shown.map((g) => g.id),
                limit: shown.length,
              }),
            ),
          ]);
          const read = readMetric(ov, "visitors");
          const why =
            read.kind === "value"
              ? "error" in list
                ? list.error
                : null
              : read.kind === "missing"
                ? read.why
                : null;
          if (why && !notes.includes(why)) notes.push(why);
          return read.kind === "missing" ? null : { c: chosen, a: { ov, list } };
        })()
      : null;
  if (got && "ok" in got.a.list) {
    from = got.c;
    meta = got.a.list.ok.meta;
    rows = new Map(got.a.list.ok.rows.map((r) => [r.value as string, r]));
    if ("ok" in got.a.ov) reach = reachOf(got.a.ov);
    // What the source's overview knows of these days and the compared ones
    // (numbers not in yet, no earlier data), which the list doesn't mark.
    if ("ok" in got.a.ov) {
      const ov = got.a.ov.ok;
      meta = {
        ...meta,
        ...(ov.meta.notInYet && !meta.notInYet ? { notInYet: ov.meta.notInYet } : {}),
        ...(meta.previous && ov.meta.previous
          ? {
              previous: {
                ...meta.previous,
                ...(ov.meta.previous.noData ? { noData: true } : {}),
                ...(ov.meta.previous.partial ? { partial: true } : {}),
              },
            }
          : {}),
      };
      // The compared period's numbers aren't in yet: unknown for every group.
      if (ov.previous && ov.previous.visitors === null && ov.previous.visitorsAtLeast === undefined)
        previousUnknown = true;
    }
    if (meta.notInYet && !notes.includes(meta.notInYet)) notes.push(meta.notInYet);
  }
  // Groups without visitors now have no row, so the list holds no compared
  // number for them: ask the compared period for exactly those groups (the
  // same days the list compared with), so 4 visitors before and none now
  // shows 4, not 0.
  type Row = List["rows"][number];
  let earlier = new Map<string, Row>();
  let earlierUnknown = false;
  const quiet = shown.filter((g) => !rows.has(g.id)).map((g) => g.id);
  if (from && meta?.previous && !meta.previous.noData && !meta.notInYet && quiet.length) {
    const was = await settle(
      top(s, {
        projectId: q.projectId,
        connector: from.connectorId,
        range: { from: meta.previous.start, to: meta.previous.end },
        compare: "none",
        by: "group",
        values: quiet,
        limit: quiet.length,
        now: q.now,
      }),
    );
    if ("ok" in was && !was.ok.meta.notInYet)
      earlier = new Map(was.ok.rows.map((r) => [r.value as string, r]));
    else earlierUnknown = true;
  }
  // GA4's page reports not all copied for these days or the compared ones:
  // each group's row (or 0 without one) marked as its own answer would be
  // (lateRows), read once for all (the same days for every group).
  const late =
    from && meta && shown[0]
      ? lateRows(
          s,
          {
            projectId: q.projectId,
            connector: from.connectorId,
            range,
            compare,
            filters: [{ field: "group", values: [shown[0].id] }],
            now: q.now,
          },
          meta,
        ).catch(() => undefined)
      : Promise.resolve(undefined);
  const step = meta ? seriesStep(meta.range.start, meta.range.end) : null;
  // Batch all shown groups' sparkline series into ONE DuckDB query on pure raw ranges.
  const batchedSeries =
    from && step && meta?.days === "raw"
      ? await batchRawGroupSeries(s, {
          projectId: q.projectId,
          connector: from.connectorId,
          range,
          step: step as "day" | "week" | "month",
          groupIds: shown.map((g) => g.id),
          now: q.now,
        }).catch(() => null)
      : null;
  const hasSearch = all.some((c) => c.type === "gsc" || c.type === "bing");
  const hasAds = all.some((c) => isAd(c.type));
  const cards = await pool(shown, 12, async (g): Promise<GroupCard> => {
    const filter: Filter = { field: "group", values: [g.id] };
    const scoped = { ...q, scope: { group: g.id } };
    // The visitors (with the group's own answer when the list's isn't exact),
    // alongside the series and the search and ad numbers.
    const visitorsOf = async (): Promise<CardValue> => {
      const row = rows.get(g.id);
      let visitors: CardValue;
      if (!from || !meta)
        visitors = empty(
          notes[0] ?? "Connect the Pragnatics tag, Umami or Google Analytics to see visitors.",
        );
      else if (!row && meta.notInYet)
        // No row while the source hasn't sent all its numbers: unknown, not 0.
        visitors = { ...empty(meta.notInYet), sources: [source(from)], label: serviceLabel(from) };
      else if ((await late)?.none && s.rangeVisitors) {
        // No page numbers of these days copied: the group's own answer,
        // which asks GA4 for the group's visitors.
        const own = await settle(
          overview(s, {
            projectId: q.projectId,
            connector: from.connectorId,
            range,
            compare,
            filters: [filter],
            now: q.now,
          }),
        );
        if ("ok" in own) {
          visitors = analyticsValue(own.ok, "visitors", from);
          const why = own.ok.meta.notInYet;
          if (why && visitors.value === null) visitors.reason = why;
        } else
          visitors = { ...empty(own.error), sources: [source(from)], label: serviceLabel(from) };
        if (reach) visitors = ownDays(visitors, reach);
      } else {
        const m: Metrics | undefined = row as unknown as Metrics | undefined;
        const before = row?.previous ?? earlier.get(g.id) ?? zeroRow();
        const marks = await late;
        const listed: Overview = {
          meta,
          current: (m ?? zeroRow()) as Metrics,
          ...(compare !== "none" ? { previous: before as Metrics } : {}),
          ...(row?.change ? { change: row.change } : {}),
        };
        // Page numbers not all copied: unknown, not 0 with −100%.
        const answer = marks ? marks.apply(listed) : listed;
        visitors = analyticsValue(answer, "visitors", from);
        if (compare !== "none" && !row?.change)
          visitors.change = pct(
            visitors.previousAtLeast ? null : (visitors.value as number | null),
            visitors.previous,
          );
        if (marks) {
          // No change of a part against a whole.
          visitors.change = null;
          const why = marks.note();
          if (why && visitors.value === null) visitors.reason = why;
        }
        // The compared period of a group without visitors now couldn't be read: unknown, not 0.
        if (compare !== "none" && !row && earlierUnknown && !meta.previous?.noData) {
          visitors.previous = null;
          visitors.change = null;
          delete visitors.previousAtLeast;
        }
        // The compared period's numbers aren't in yet: unknown, not 0.
        if (previousUnknown) {
          visitors.previous = null;
          visitors.change = null;
          delete visitors.previousAtLeast;
        }
        // A compared period only partly covered by the source's data, or numbers
        // not all in yet (a part against a whole): no change.
        if (meta.previous?.partial || meta.notInYet) visitors.change = null;
        // Not exact in the list (GA4's totals days: a group's visitors there are
        // a range): the group's own answer, as its group page asks it
        // (stats/overview with the group filter), which reads GA4's stored
        // answer for the group, or asks GA4, when it can.
        if (visitors.atLeast || visitors.previousAtLeast) {
          const own = await settle(
            overview(s, {
              projectId: q.projectId,
              connector: from.connectorId,
              range,
              compare,
              filters: [filter],
              now: q.now,
            }),
          );
          if ("ok" in own) visitors = analyticsValue(own.ok, "visitors", from);
        }
        // A source that started inside the range: its own days.
        if (reach) visitors = ownDays(visitors, reach);
      }
      return visitors;
    };
    const [visitors, series, search, money] = await Promise.all([
      visitorsOf(),
      batchedSeries
        ? null
        : from && step
          ? settle(
              overTime(s, {
                projectId: q.projectId,
                connector: from.connectorId,
                range,
                step: step as "day" | "week" | "month",
                filters: [filter],
                now: q.now,
              }),
            )
          : null,
      hasSearch ? searchNumbers(s, scoped, all, filter).then((x) => x.clicks) : null,
      hasAds
        ? revenueNumbers(s, scoped, all, filter, { skipViews: true }).then((x) => x.revenue)
        : null,
    ]);
    return {
      id: g.id,
      name: g.name,
      pages: q.pages?.get(g.id) ?? null,
      visitors,
      series: batchedSeries
        ? (batchedSeries.get(g.id) ?? [])
        : series && "ok" in series
          ? series.ok.points.map((p) => ({
              time: p.time,
              visitors: p.current.visitors,
              pageviews: p.current.pageviews,
              ...(p.incomplete ? { incomplete: true as const } : {}),
            }))
          : [],
      searchClicks: search,
      revenue: money,
    };
  });
  return {
    groups: cards,
    more: offset + limit < groups.length,
    total: groups.length,
    source: from ? source(from) : null,
    step,
    notes,
  };
}

const zeroRow = () => ({ visitors: 0, visits: 0, pageviews: 0 });

/** The sparkline's step: days up to 2 months, weeks up to about a year, else months. */
export function seriesStep(start: string, end: string): "day" | "week" | "month" {
  const n = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
  return n <= 62 ? "day" : n <= 371 ? "week" : "month";
}
