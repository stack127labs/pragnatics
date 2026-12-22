// Adds up ad rows (revenue, impressions, clicks, pageviews and every catalog metric) and shapes the sums into an answer's numbers.

import { AD_METRIC_KEYS, AD_METRICS, type AdMetricDef, type AdMetricKey } from "@pragnatics/core";
import { type SQL, sql } from "drizzle-orm";
import {
  APPROXIMABLE,
  cases,
  isBase,
  liveParts,
  metricAgg,
  metricKeys,
  metricRows,
  metricValue,
  ownCounted,
  type Part,
  perMetric,
  rowValue,
} from "./catalog-metrics.ts";
import type { AdsNumbers } from "./question.ts";

const ratio = (num: number | null, den: number | null) =>
  num === null || den === null || den <= 0
    ? null
    : Math.round((num / den) * 1000 * 10_000) / 10_000;
const toNumber = (v: string | number | null | undefined) =>
  v === null || v === undefined ? null : Number(v);

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

export type SumRow = {
  revenue: string | null;
  /** Revenue of the rows with network pageviews only: RPM's revenue. */
  rpmRevenue: string | null;
  impressions: string | number | null;
  clicks: string | number | null;
  pageviews: string | number | null;
  metrics?: Record<string, number | string> | null;
  approximate?: Record<string, boolean> | null;
};

/** The sums of a group of metricRows: base numbers, every metric and which are approximate. */
export const SUMS = sql`sum(revenue)::text as revenue,
  sum(revenue) filter (where pageviews > 0)::text as "rpmRevenue",
  sum(impressions)::bigint as impressions,
  sum(clicks)::bigint as clicks, sum(pageviews)::bigint as pageviews,
  ${perMetric(AD_METRIC_KEYS, metricValue)} as metrics,
  ${perMetric([...APPROXIMABLE], (k) => metricAgg(k).approximate)} as approximate`;

/** A group's metrics for the answer: money as trimmed exact text, the rest as numbers. */
function metricsOf(row: SumRow | undefined): Record<string, number | string> {
  const out: Record<string, number | string> = {};
  for (const [k, v] of Object.entries(row?.metrics ?? {})) {
    if (v === null || v === undefined) continue;
    out[k] = typeof v === "string" ? trimDecimal(v) : Number(v);
  }
  return out;
}

/** The keys of a group's metrics that are approximate (never added up exactly). */
const approximateOf = (row: SumRow | undefined, metrics: Record<string, number | string>) =>
  Object.keys(row?.approximate ?? {}).filter((k) => k in metrics);

/** The metrics without money (a revenue in more than one currency can't be added). */
const withoutMoney = (metrics: Record<string, number | string>) =>
  Object.fromEntries(
    Object.entries(metrics).filter(([k]) => AD_METRICS[k]?.unit !== "money"),
  ) as Record<string, number | string>;

/**
 * SUMS and contributions in two steps, for millions of rows (a group's page
 * rows): sums per connector and day first, which Postgres can split across
 * its workers (SUMS can't be: `latest` sorts each group's rows), then those
 * added up per connector and day, per connector, per day and in all
 * (grouping sets) from a few hundred rows. Numeric sums of sums are exact,
 * so the values are SUMS' own: a ratio is the sums of its parts and bases,
 * `single` the count and the highest value, `latest` the newest day's
 * highest value. `level`: grouping() of connector and date, 1 for each left
 * out. `counts` (per connector, level 1): contributions' counts.
 *
 * With `storedBy`, the first step is per connector, each with only the
 * sums its own stored metrics can have (liveParts): each network stores a
 * few of the catalog's metrics, and every network's sums on every row was
 * most of the time with several. A sum no row of a connector can have is
 * its value over no rows there (null, or a count of 0).
 */
export function stagedSums(
  table: "ad_daily" | "ad_pages",
  where: SQL,
  stored: ReadonlySet<string>,
  storedBy?: ReadonlyMap<string, ReadonlySet<string>>,
): SQL {
  /** A first-step sum, over rows that store `stored`. */
  type First = (stored: ReadonlySet<string>) => SQL;
  const first: First[] = [];
  const part = (agg: First) => {
    const name = sql.raw(`"p${first.length}"`);
    first.push(agg);
    return name;
  };
  const summed = (agg: First) => sql`sum(${part(agg)})`;
  const has = (k: string, st: ReadonlySet<string>) => isBase(k) || st.has(k);
  /** sum(), null when no row can have a value. */
  const sumOf =
    (k: string, agg: SQL): First =>
    (st) =>
      has(k, st) ? agg : sql`null::numeric`;
  /** count(), 0 when no row can count. */
  const countOf =
    (k: string, agg: SQL): First =>
    (st) =>
      has(k, st) ? agg : sql`0::bigint`;
  /** The parts' sum of `pick`, over the parts the rows can count by. */
  const sumParts =
    (key: AdMetricKey, approx: boolean, pick: (p: Part) => SQL): First =>
    (st) => {
      const live = liveParts(key, st);
      const parts = approx ? (live.approx ? [live.approx] : []) : live.exact;
      return parts.length ? sql`sum(${cases(parts, pick)})` : sql`null::numeric`;
    };
  /** Rows matching any of the parts' `when`, over the parts the rows can count by. */
  const countParts =
    (key: AdMetricKey, approx: boolean): First =>
    (st) => {
      const live = liveParts(key, st);
      const parts = approx ? (live.approx ? [live.approx] : []) : live.exact;
      return parts.length
        ? sql`count(*) filter (where ${sql.join(
            parts.map((p) => p.when),
            sql` or `,
          )})`
        : sql`0::bigint`;
    };
  const ratio = (key: AdMetricKey, approx: boolean, scale: number) =>
    sql`${summed(sumParts(key, approx, (p) => p.part))} / nullif(${summed(
      sumParts(key, approx, (p) => p.base),
    )}, 0) * ${sql.raw(String(scale))}`;
  const keys = metricKeys(stored);
  const values = new Map<AdMetricKey, { value: SQL; approximate: SQL }>();
  for (const key of keys) {
    const m = AD_METRICS[key] as AdMetricDef;
    const v = rowValue(key);
    if (m.combine === "sum")
      values.set(key, {
        value: summed(sumOf(key, sql`sum(${v})`)),
        approximate: sql`null::boolean`,
      });
    else if (m.combine === "single")
      values.set(key, {
        value: sql`case when ${summed(countOf(key, sql`count(${v})`))} = 1 then max(${part(
          sumOf(key, sql`max(${v})`),
        )}) end`,
        approximate: sql`null::boolean`,
      });
    else if (m.combine === "latest") {
      const top = part(sumOf(key, sql`max(${v})`));
      values.set(key, {
        value: sql`(array_agg(${top} order by date desc, ${top} desc) filter (where ${top} is not null))[1]`,
        approximate: sql`null::boolean`,
      });
    } else {
      const { exact, approx, scale } = liveParts(key, stored);
      const e = exact.length ? ratio(key, false, scale) : sql`null::numeric`;
      if (!approx) values.set(key, { value: e, approximate: sql`null::boolean` });
      else {
        const a = ratio(key, true, 1);
        values.set(key, {
          value: sql`coalesce(${e}, ${a})`,
          approximate: sql`case when ${e} is null and ${a} is not null then true end`,
        });
      }
    }
  }
  const value = (k: AdMetricKey) => {
    const m = AD_METRICS[k] as AdMetricDef;
    const x = values.get(k)?.value ?? sql`null::numeric`;
    return m.unit === "money" ? sql`(${x})::text` : sql`round(${x}, 4)`;
  };
  const metrics = perMetric(keys, value);
  const approximate = perMetric(
    keys.filter((k) => APPROXIMABLE.has(k)),
    (k) => values.get(k)?.approximate ?? sql`null::boolean`,
  );
  const counts = perMetric(keys, (k) => {
    const { exact, approx } = liveParts(k, stored);
    const e = exact.length ? summed(countParts(k, false)) : sql`0`;
    const a = approx ? summed(countParts(k, true)) : sql`0`;
    const own = ownCounted(k, stored)
      ? summed((st) => (ownCounted(k, st) ? sql`count(${rowValue(k)})` : sql`0::bigint`))
      : sql`0`;
    return sql`case when ${e} + ${a} > 0 then jsonb_build_array(${e}, ${a}, ${own}) end`;
  });
  const base = (agg: SQL) => summed(() => agg);
  const second = sql`connector_id as id, date::text as date, grouping(connector_id, date) as level,
    ${base(sql`sum(revenue)`)}::text as revenue,
    ${base(sql`sum(revenue) filter (where pageviews > 0)`)}::text as "rpmRevenue",
    ${base(sql`sum(impressions)`)}::bigint as impressions,
    ${base(sql`sum(clicks)`)}::bigint as clicks,
    ${base(sql`sum(pageviews)`)}::bigint as pageviews,
    ${metrics} as metrics, ${approximate} as approximate, ${counts} as counts`;
  const perDay = (rows: SQL, st: ReadonlySet<string>) =>
    sql`select connector_id, date, ${sql.join(
      first.map((f, i) => sql`${f(st)} as ${sql.raw(`"p${i}"`)}`),
      sql`, `,
    )}
      from ${metricRows(table, rows, st)} group by connector_id, date`;
  const days =
    storedBy && storedBy.size > 1
      ? sql.join(
          [...storedBy].map(([id, st]) => perDay(sql`${where} and connector_id = ${id}::uuid`, st)),
          sql` union all `,
        )
      : perDay(where, stored);
  return sql`select ${second}
    from (${days}) per_day
    group by grouping sets ((connector_id, date), (connector_id), (date), ())`;
}

export function shape(row: SumRow | undefined, views: number | null): AdsNumbers {
  const revenue = row?.revenue ?? null;
  const networkPageviews = toNumber(row?.pageviews);
  const money = revenue === null ? null : Number(revenue);
  // RPM: only revenue of the connectors and days with network pageviews,
  // over those pageviews (a network without pageviews, such as Ad Manager,
  // would else add revenue to a combined RPM and no pageviews).
  const rpmMoney = row?.rpmRevenue == null ? null : Number(row.rpmRevenue);
  return {
    revenue: revenue === null ? null : trimDecimal(revenue),
    impressions: toNumber(row?.impressions),
    clicks: toNumber(row?.clicks),
    networkPageviews,
    rpm: ratio(rpmMoney, networkPageviews),
    pageviews: views,
    pragnaticsRpm: ratio(money, views),
    ...metricsAndApprox(row),
  };
}

/** A group's metrics and which of them are approximate. */
export function metricsAndApprox(row: SumRow | undefined, noMoney = false) {
  const all = metricsOf(row);
  const metrics = noMoney ? withoutMoney(all) : all;
  return { metrics, approximate: approximateOf(row, metrics) };
}

/** "12.3400" → "12.34"; "5.000" → "5". Exact: only zeros are removed. */
const trimDecimal = (v: string) => (v.includes(".") ? v.replace(/\.?0+$/, "") : v);
