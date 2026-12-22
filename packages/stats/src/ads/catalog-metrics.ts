// How ad rows count toward each catalog metric, written as SQL, and which metrics the stored rows can have.
import {
  AD_BASE_METRICS,
  AD_METRIC_KEYS,
  AD_METRICS,
  type AdMetricDef,
  type AdMetricKey,
} from "@pragnatics/core";
import { type SQL, sql } from "drizzle-orm";
import type { Db } from "./networks.ts";

// ---------------------------------------------------------------------------
// Catalog metrics (packages/core/src/ad-metrics.ts)
// ---------------------------------------------------------------------------

export const isBase = (k: string) => (AD_BASE_METRICS as readonly string[]).includes(k);
/**
 * A metric's value in one row of metricRows: a base column, or its key in
 * the row's metrics, read once per row into its own column.
 */
export const rowValue = (k: string) => {
  if (!/^[a-z_]+$/.test(k)) throw new Error(`Bad ad metric key ${k}`);
  return sql.raw(isBase(k) ? k : `"metric:${k}"`);
};

/**
 * The rows of `table` that `where` picks, as `table`, with each catalog
 * metric of the row's metrics as its own numeric column (rowValue). With
 * `stored` (storedKeys), a metric the rows don't store is a null constant,
 * which Postgres folds away: the sums then skip the tests of every metric
 * the rows can't have.
 */
export function metricRows(
  table: "ad_daily" | "ad_pages",
  where: SQL,
  stored?: ReadonlySet<string>,
): SQL {
  // A key the rows don't store (storedKeys) is null on each.
  const reads = AD_METRIC_KEYS.filter((k) => !isBase(k)).map((k) => {
    if (!/^[a-z_]+$/.test(k)) throw new Error(`Bad ad metric key ${k}`);
    return sql.raw(
      !stored || stored.has(k)
        ? `(metrics->>'${k}')::numeric as "metric:${k}"`
        : `null::numeric as "metric:${k}"`,
    );
  });
  const t = sql.raw(table);
  return sql`(select ${t}.*, ${sql.join(reads, sql`, `)} from ${t} where ${where}) ${t}`;
}
/** A stand-in weight: the first of `keys` above 0 the row has, else 1 (each row counts once). */
const proxyOf = (keys: readonly string[] = []) =>
  sql`coalesce(${sql.join([...keys.map((k) => sql`nullif(${rowValue(k)}, 0)`), sql`1`], sql`, `)})`;

/**
 * One way a row counts toward a metric: when, its part and its base
 * (sum(part) ÷ sum(base)), and the metric keys `when` needs a value of.
 */
export interface Part {
  when: SQL;
  part: SQL;
  base: SQL;
  needs: string[];
}

/**
 * How rows count toward one metric, exactly (by counts, or the network's
 * own value with its real denominator) or only approximately (the network's
 * own value with a stand-in weight). The answers and meta.metrics use these
 * same rules, so meta.metrics names exactly the connectors that count.
 */
function metricParts(key: AdMetricKey): { exact: Part[]; approx: Part | null; scale: number } {
  const m = AD_METRICS[key] as AdMetricDef;
  const v = rowValue(key);
  const one = sql`1`;
  if (m.combine === "sum" || m.combine === "single" || m.combine === "latest")
    return {
      exact: [{ when: sql`${v} is not null`, part: v, base: one, needs: [key] }],
      approx: null,
      scale: 1,
    };
  if (m.combine === "derived") {
    const num = rowValue(m.num);
    const den = rowValue(m.den);
    const counts = sql`(${den} > 0 and ${num} is not null)`;
    const exact: Part[] = [{ when: counts, part: num, base: den, needs: [m.num, m.den] }];
    if (!m.own) return { exact, approx: null, scale: m.scale };
    // The network's own value with the real denominator: exact (value × den).
    exact.push({
      when: sql`(not ${counts} and ${v} is not null and ${den} > 0)`,
      part: sql`${v} * ${den} / ${sql.raw(String(m.scale))}`,
      base: den,
      needs: [key, m.den],
    });
    const w = proxyOf(m.proxy);
    return {
      exact,
      approx: {
        when: sql`(${v} is not null and not coalesce(${den} > 0, false))`,
        part: sql`${v} * ${w}`,
        base: w,
        needs: [key],
      },
      scale: m.scale,
    };
  }
  if (m.combine !== "weighted") throw new Error(`Ad metric ${key} has no combine rule`);
  const exact: Part[] = [];
  let noWeight = sql`true`;
  if (m.weight) {
    const w = rowValue(m.weight);
    exact.push({
      when: sql`(${v} is not null and ${w} > 0)`,
      part: sql`${v} * ${w}`,
      base: w,
      needs: [key, m.weight],
    });
    noWeight = sql`not coalesce(${w} > 0, false)`;
  }
  const p = proxyOf(m.proxy);
  return {
    exact,
    approx: {
      when: sql`(${v} is not null and ${noWeight})`,
      part: sql`${v} * ${p}`,
      base: p,
      needs: [key],
    },
    scale: 1,
  };
}

/**
 * Whether a metric's own values are counted (contributions: the third
 * count), and can be over rows whose stored metrics are `stored`.
 */
export function ownCounted(key: AdMetricKey, stored?: ReadonlySet<string>) {
  const def = AD_METRICS[key] as AdMetricDef;
  const counted = def.combine === "weighted" || (def.combine === "derived" && def.own);
  return counted && (!stored || isBase(key) || stored.has(key));
}

/**
 * metricParts less the parts no row can count by: over rows whose stored
 * metrics are `stored` (storedKeys), a part whose `when` needs a metric they
 * don't store is false on every row (its sums null, its counts 0). The same
 * values, flags and counts, with fewer sums to work out per row.
 */
export function liveParts(key: AdMetricKey, stored?: ReadonlySet<string>) {
  const all = metricParts(key);
  if (!stored) return all;
  const live = (p: Part) => p.needs.every((k) => isBase(k) || stored.has(k));
  return {
    exact: all.exact.filter(live),
    approx: all.approx && live(all.approx) ? all.approx : null,
    scale: all.scale,
  };
}

export const cases = (parts: Part[], pick: (p: Part) => SQL) =>
  sql`case ${sql.join(
    parts.map((p) => sql`when ${p.when} then ${pick(p)}`),
    sql` `,
  )} end`;
const ratioOf = (parts: Part[], scale: number) =>
  sql`sum(${cases(parts, (p) => p.part)}) / nullif(sum(${cases(parts, (p) => p.base)}), 0) * ${sql.raw(String(scale))}`;

/**
 * One metric over a group of rows, as numeric SQL: the exact value where any
 * row counts exactly, else the approximate one (`approximate`: whether it
 * is). Never a mix of the two.
 */
export function metricAgg(key: AdMetricKey): { value: SQL; approximate: SQL } {
  const m = AD_METRICS[key] as AdMetricDef;
  const v = rowValue(key);
  if (m.combine === "sum") return { value: sql`sum(${v})`, approximate: sql`null::boolean` };
  // Users can't be added up: only one connector's one day has a value.
  if (m.combine === "single")
    return {
      value: sql`case when count(${v}) = 1 then max(${v}) end`,
      approximate: sql`null::boolean`,
    };
  // A score: the newest day's (of several URLs that day, the highest).
  if (m.combine === "latest")
    return {
      value: sql`(array_agg(${v} order by date desc, ${v} desc) filter (where ${v} is not null))[1]`,
      approximate: sql`null::boolean`,
    };
  const { exact, approx, scale } = metricParts(key);
  const e = exact.length ? ratioOf(exact, scale) : sql`null::numeric`;
  if (!approx) return { value: e, approximate: sql`null::boolean` };
  const a = ratioOf([approx], 1);
  return {
    value: sql`coalesce(${e}, ${a})`,
    approximate: sql`case when ${e} is null and ${a} is not null then true end`,
  };
}

/** One metric's value for the answer: money as exact text (trimmed later), the rest as numbers (4 decimals). */
export function metricValue(key: AdMetricKey): SQL {
  const m = AD_METRICS[key] as AdMetricDef;
  const { value } = metricAgg(key);
  return m.unit === "money" ? sql`(${value})::text` : sql`round(${value}, 4)`;
}

/** jsonb of every metric key → `each(key)` (nulls left out), in parts (jsonb_build_object takes 100 arguments). */
export const perMetric = (keys: readonly AdMetricKey[], each: (k: AdMetricKey) => SQL) => {
  if (!keys.length) return sql`'{}'::jsonb`;
  const parts: SQL[] = [];
  for (let i = 0; i < keys.length; i += 40)
    parts.push(
      sql`jsonb_build_object(${sql.join(
        keys.slice(i, i + 40).map((k) => sql`${sql.raw(`'${k}'`)}, ${each(k)}`),
        sql`, `,
      )})`,
    );
  return sql`jsonb_strip_nulls(${sql.join(parts, sql` || `)})`;
};
/** Metrics that can be approximate (a network's own value without its real denominator). */
export const APPROXIMABLE = new Set(AD_METRIC_KEYS.filter((k) => metricParts(k).approx !== null));

/**
 * The catalog metrics stored in the metrics of the rows `where` picks. Each
 * network gives a few of the catalog's metrics: the sums are worked out only
 * for the metrics these rows can have a value for (canHave), not for every
 * metric on every row (millions of page rows on a large site).
 */
async function storedKeys(db: Db, table: "ad_daily" | "ad_pages", where: SQL) {
  const t = sql.raw(table);
  const rows = await db.execute<{ id: string; key: string }>(sql`
    select distinct connector_id::text as id, k as key
    from ${t} cross join jsonb_object_keys(${t}.metrics) k where ${where}`);
  const byConnector = new Map<string, Set<string>>();
  for (const x of rows) {
    const own = byConnector.get(x.id) ?? new Set<string>();
    own.add(x.key);
    byConnector.set(x.id, own);
  }
  return { all: new Set(rows.map((x) => x.key)), byConnector };
}

/** The rows' connectors and currencies, and the catalog metrics they store (storedKeys). */
export interface RowFacts {
  currencies: { id: string; currency: string }[];
  stored: Set<string>;
  /** Per connector with rows (one without metrics: none). */
  storedBy: Map<string, Set<string>>;
}

/**
 * RowFacts of the rows `where` picks: two reads of them, at once (each a
 * scan of millions of page rows with a group filter).
 */
export async function rowFacts(
  db: Db,
  table: "ad_daily" | "ad_pages",
  where: SQL,
): Promise<RowFacts> {
  const [currencies, stored] = await Promise.all([
    db.execute<{ id: string; currency: string }>(sql`
      select distinct connector_id as id, currency from ${sql.raw(table)} where ${where}`),
    storedKeys(db, table, where),
  ]);
  // Every connector with rows, those without metrics too (none stored).
  const storedBy = new Map(
    [...new Set(currencies.map((c) => String(c.id)))].map((id) => [
      id,
      stored.byConnector.get(id) ?? new Set<string>(),
    ]),
  );
  return { currencies, stored: stored.all, storedBy };
}

/**
 * Whether a metric can have a value over rows whose stored metrics are
 * `stored`: every way a row counts toward it (metricParts) needs the
 * metric's own value, except a derived metric's counts (its num and den).
 * The others are null on every such row: their values, approximate flags and
 * contributions are null, and left out, as when they are worked out.
 */
function canHave(key: AdMetricKey, stored: ReadonlySet<string>) {
  const has = (k: string) => isBase(k) || stored.has(k);
  if (has(key)) return true;
  const m = AD_METRICS[key] as AdMetricDef;
  return m.combine === "derived" && has(m.num) && has(m.den);
}

/** The metrics the sums work out: all (`stored` absent), or those that can have a value. */
export const metricKeys = (stored?: ReadonlySet<string>) =>
  stored ? AD_METRIC_KEYS.filter((k) => canHave(k, stored)) : AD_METRIC_KEYS;
