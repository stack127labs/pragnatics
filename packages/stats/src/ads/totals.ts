// Ad totals for a range, per connector and combined, and the series per day.

import { addDays, type DateRange } from "../range.ts";
import type { StatsStores } from "../stats.ts";
import { type Given, metricsMeta } from "./metrics-meta.ts";
import { currencies } from "./networks.ts";
import type { AdsDayPoint, AdsNumbers, AdsQuery } from "./question.ts";
import { addNote, both, type Resolved, resolve, shortPageDays } from "./resolve.ts";
import { dayViews, primaryViews, type Views } from "./site-pageviews.ts";
import { metricsAndApprox, type SumRow, shape, stagedSums } from "./sums.ts";

/** One period's totals and days, per connector and (one currency) combined. */
async function period(
  s: StatsStores,
  r: Resolved,
  range: DateRange,
  projectId: string,
  fresh: string[],
  skipViews = false,
) {
  const from = range.start;
  const to = addDays(range.end, -1);
  if (r.empty(range))
    return {
      currency: null,
      mixed: false,
      totals: null,
      days: [] as AdsDayPoint[],
      connectors: r.list.map((c) => ({
        id: c.id,
        currency: null as string | null,
        mixed: false,
        totals: null,
        days: [] as AdsDayPoint[],
      })),
    };
  // This period's own currencies: a compared period can have other ones.
  const own = r.rowsOf(from, to);
  const [facts, stored] = await Promise.all([
    r.facts(own.table, from, to),
    r.stored(own.table, from, to),
  ]);
  const { currency, currencyOf } = currencies(r.list, facts.currencies);
  const sub = { ...r, from, to };
  const [views, totals] = await Promise.all([
    skipViews
      ? Promise.resolve<Views>({ total: null, byDay: null, byKey: null })
      : primaryViews(s, sub, projectId, { byDay: true, compared: range === r.prev }),
    // Per connector and day, per connector, per day and all, and the
    // metrics' contributions: one read of the rows, not one each (millions of
    // page rows with a group filter).
    s.db.execute<
      SumRow & {
        id: string | null;
        date: string | null;
        level: number;
        counts: Record<string, [number, number, number]>;
      }
    >(stagedSums(own.table, own.where, stored, facts.storedBy)),
  ]);
  const at = (level: number) => totals.filter((x) => x.level === level);
  const rows = at(0) as (SumRow & { id: string; date: string })[];
  const totalsRows = at(1) as (SumRow & { id: string })[];
  const given: Given = new Map(at(1).map((x) => [x.id as string, x.counts]));
  const freshSet = new Set(fresh);
  const series = (pick: (date: string) => SumRow | undefined): AdsDayPoint[] => {
    const out: AdsDayPoint[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const row = pick(d);
      out.push({
        date: d,
        ...shape(row, dayViews(views, d)),
        fresh: freshSet.has(d),
      });
    }
    return out;
  };
  const connectors = r.list.map((c) => {
    const mine = new Map(rows.filter((x) => x.id === c.id).map((x) => [x.date, x]));
    const own = currencyOf(c.id);
    return {
      id: c.id,
      currency: own,
      mixed: own === null && mine.size > 0,
      totals:
        own === null && mine.size > 0
          ? {
              ...shape(
                totalsRows.find((x) => x.id === c.id),
                views.total,
              ),
              revenue: null,
              rpm: null,
              pragnaticsRpm: null,
              ...metricsAndApprox(
                totalsRows.find((x) => x.id === c.id),
                true,
              ),
            }
          : shape(
              totalsRows.find((x) => x.id === c.id),
              views.total,
            ),
      days: series((d) => mine.get(d)),
    };
  });
  // Revenue stored, but not in one currency (connectors differ, or one changed).
  const mixed = !currency && totalsRows.length > 0;
  if (!currency)
    return { currency, mixed, totals: null, days: [] as AdsDayPoint[], connectors, given };
  const [all] = at(3);
  const byDay = at(2) as (SumRow & { date: string })[];
  const dayMap = new Map(byDay.map((x) => [x.date, x]));
  return {
    currency,
    mixed: false,
    totals: shape(all, views.total),
    days: series((d) => dayMap.get(d)),
    connectors,
    given,
  };
}

/**
 * Totals for a range: revenue, impressions, clicks, network pageviews, RPM
 * and Pragnatics RPM, per day too, and with compare the period before. Every
 * connector's own numbers are in `connectors`; `totals` and `days` add them
 * up when they share one currency (else null).
 */
export async function adsTotals(s: StatsStores, q: AdsQuery) {
  const r = await resolve(s, q, { compare: true });
  const skipViews = Boolean(q.skipViews);
  const [now, was] = await Promise.all([
    period(s, r, r.range, q.projectId, r.meta.freshDays, skipViews),
    r.prev ? period(s, r, r.prev, q.projectId, [], skipViews) : null,
  ]);
  // A range without ad data asks no pageviews: still say whether it could.
  if (!skipViews && !r.meta.pragnaticsRpm) await primaryViews(s, r, q.projectId, { keys: [] });
  // A group's page rows: on days the networks left pages out, its numbers are at least these.
  if (r.grouped) {
    const short = async (range: DateRange, totals: AdsNumbers | null) => {
      if (!totals || r.empty(range)) return;
      if ((await shortPageDays(s.db, r, range.start, addDays(range.end, -1))).length)
        totals.atLeast = true;
    };
    await Promise.all([
      short(r.range, now.totals),
      r.prev && was ? short(r.prev, was.totals) : Promise.resolve(),
    ]);
    if (now.totals?.atLeast || was?.totals?.atLeast)
      both(
        r,
        "totals.atLeast (and previous.atLeast): on a day in that period a network left pages out of its page rows (meta.cappedDays, meta.partialDays, meta.incompleteDays for the range), so the group's numbers are at least these; a change between them is not exact.",
        "On some days the ad networks left pages out of their page lists, so the group's numbers marked ≥ may be higher, and they aren't compared.",
      );
  }
  // The metrics of the range, and of the compared period on their own
  // (their contributions read with the periods' sums).
  const { table } = r.rowsOf(r.from, r.to);
  await metricsMeta(
    s,
    r,
    table,
    { ...(await r.picked(table, r.from, r.to)), given: now.given },
    r.prev
      ? { ...(await r.picked(table, r.prev.start, addDays(r.prev.end, -1))), given: was?.given }
      : undefined,
  );
  // One connector's own revenue changed currency within the range (different
  // connectors in different currencies are said by the note on currency).
  if (now.connectors.some((c) => c.mixed))
    addNote(
      r,
      "A connector's revenue in this range is in more than one currency (the network changed it), so that connector's revenue and the combined totals and days are null (connectors[].mixedCurrency says which); pick a range in one currency.",
    );
  if (was?.mixed)
    addNote(
      r,
      "The compared period has revenue in more than one currency, so previous is null; each connector's previous numbers are in connectors (connectors[].previousCurrency).",
    );
  return {
    meta: r.meta,
    currency: r.currency,
    totals: now.totals,
    // The compared period's own currency: it can differ from the asked range's.
    ...(was ? { previous: was.totals, previousCurrency: was.currency } : {}),
    days: now.days,
    ...(was ? { previousDays: was.days } : {}),
    connectors: now.connectors.map((c) => {
      const before = was?.connectors.find((x) => x.id === c.id);
      const m = r.meta.connectors.find((x) => x.id === c.id);
      return {
        id: c.id,
        name: m?.name,
        type: m?.type,
        currency: m?.currency ?? null,
        // This connector's own revenue in the range is in more than one currency.
        mixedCurrency: c.mixed,
        totals: c.totals,
        ...(before ? { previous: before.totals, previousCurrency: before.currency } : {}),
        days: c.days,
        // Each network's own compared days: which of them still miss late numbers.
        ...(before ? { previousDays: before.days } : {}),
      };
    }),
  };
}

/** The per-day series only (a chart): the same days as ads/totals, without compare. */
export async function adsOverTime(s: StatsStores, q: AdsQuery) {
  const r = await resolve(s, q);
  const now = await period(s, r, r.range, q.projectId, r.meta.freshDays);
  const { table } = r.rowsOf(r.from, r.to);
  await metricsMeta(s, r, table, { ...(await r.picked(table, r.from, r.to)), given: now.given });
  // A range without ad data asks no pageviews: still say whether it could.
  if (!r.meta.pragnaticsRpm) await primaryViews(s, r, q.projectId, { keys: [] });
  return {
    meta: r.meta,
    currency: r.currency,
    days: now.days,
    connectors: now.connectors.map((c) => ({
      id: c.id,
      name: r.meta.connectors.find((x) => x.id === c.id)?.name,
      currency: r.meta.connectors.find((x) => x.id === c.id)?.currency ?? null,
      days: c.days,
    })),
  };
}
