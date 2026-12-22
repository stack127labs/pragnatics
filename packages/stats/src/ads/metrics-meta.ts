// What meta.metrics says of each catalog metric: which connectors count toward it, exactly or approximately.

import {
  AD_METRIC_KEYS,
  AD_METRIC_TRIES,
  AD_METRICS,
  AD_METRICS_VERSION,
  type AdMetricDef,
} from "@pragnatics/core";
import { type SQL, sql } from "drizzle-orm";
import type { StatsStores } from "../stats.ts";
import {
  liveParts,
  metricKeys,
  metricRows,
  ownCounted,
  perMetric,
  rowValue,
} from "./catalog-metrics.ts";
import type { Db } from "./networks.ts";
import type { AdsMetricMeta } from "./question.ts";
import { addNote, both, type Resolved } from "./resolve.ts";

/**
 * Per connector and metric: rows that count exactly and approximately, by
 * the same rules as the values (metricParts), over the rows `where` picks.
 */
async function contributions(
  db: Db,
  table: "ad_daily" | "ad_pages",
  { where, stored, storedBy }: Omit<Picked, "given">,
): Promise<Given> {
  const read = (rows: SQL, stored?: ReadonlySet<string>) =>
    db.execute<{
      id: string;
      counts: Record<string, [number, number, number]>;
    }>(sql`
    select connector_id::text as id, ${perMetric(metricKeys(stored), (k) => {
      const { exact, approx } = liveParts(k, stored);
      const e = exact.length
        ? sql`count(*) filter (where ${sql.join(
            exact.map((p) => p.when),
            sql` or `,
          )})`
        : sql`0`;
      const a = approx ? sql`count(*) filter (where ${approx.when})` : sql`0`;
      // Rows with the network's own value (a derived metric's own, or a weighted one).
      const own = ownCounted(k, stored) ? sql`count(${rowValue(k)})` : sql`0`;
      return sql`case when ${e} + ${a} > 0 then jsonb_build_array(${e}, ${a}, ${own}) end`;
    })} as counts
    from ${metricRows(table, rows, stored)} group by connector_id`);
  // Per connector with its own stored metrics (each network stores a few:
  // all networks' on every row is many more counts per row), at once.
  const rows = storedBy
    ? (
        await Promise.all(
          [...storedBy.keys()].map((id) =>
            read(sql`${where} and connector_id = ${id}::uuid`, storedBy.get(id)),
          ),
        )
      ).flat()
    : await read(where, stored);
  return new Map(rows.map((r) => [r.id, r.counts]));
}

/** Per connector: the rows of each metric that count exactly, approximately and with its own value (contributions). */
export type Given = Map<string, Record<string, [number, number, number]>>;

/**
 * meta.metrics (the metrics the answer has values for, with the connectors
 * that count toward each: exactly or approximately, and how many rows),
 * notes on which connectors a combined metric leaves out and which are
 * approximate, and stored days whose metrics are not read in full yet.
 * Connectors are listed in `order` (the answer's connectors).
 */
async function metricsList(
  s: StatsStores,
  table: "ad_daily" | "ad_pages",
  picked: Omit<Picked, "given">,
  order: readonly string[],
  known?: Given,
) {
  const read = known ?? (await contributions(s.db, table, picked));
  const at = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const given: Given = new Map([...read].sort(([a], [b]) => at(a) - at(b)));
  const meta: AdsMetricMeta[] = [];
  for (const key of AD_METRIC_KEYS) {
    const def = AD_METRICS[key] as AdMetricDef;
    const rows: AdsMetricMeta["rows"] = {};
    for (const [id, counts] of given) {
      const c = counts[key];
      if (c) rows[id] = { exact: Number(c[0]), approximate: Number(c[1]) };
    }
    const ids = Object.keys(rows);
    if (!ids.length) continue;
    const approximate = ids.filter((id) => (rows[id]?.approximate ?? 0) > 0);
    const averaged = ids.filter((id) => Number(given.get(id)?.[key]?.[2] ?? 0) > 0);
    meta.push({
      key,
      label: def.label,
      unit: def.unit,
      combine: def.combine,
      description: def.description,
      connectors: ids,
      averaged,
      approximate,
      rows,
    });
  }
  return { meta, connectors: [...given.keys()] };
}

/** Rows an answer adds up: `where` on the table, and (when read) the catalog metrics they store. */
interface Picked {
  where: SQL;
  stored?: ReadonlySet<string>;
  storedBy?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Their contributions, when already read (period). */
  given?: Given;
}

export async function metricsMeta(
  s: StatsStores,
  r: Resolved,
  table: "ad_daily" | "ad_pages",
  now: Picked,
  compared?: Picked,
) {
  const order = r.list.map((c) => c.id);
  const { meta, connectors } = await metricsList(s, table, now, order, now.given);
  r.meta.metrics = meta;
  if (compared)
    r.meta.previousMetrics = (await metricsList(s, table, compared, order, compared.given)).meta;
  const name = (id: string) => r.list.find((c) => c.id === id)?.name ?? id;
  if (meta.length) {
    addNote(
      r,
      "metrics holds every other number the networks give (meta.metrics lists them with label, unit, how each adds up and which connectors count toward it, with how many rows: sum is added up; single is a count that can't be added up, given only for one connector's one day; derived is worked out from the sums, counting only rows that give both of its numbers, as rpm does; weighted is the networks' own values averaged by the metric's real denominator; latest is a network's score, the newest day's). A value is exact where any row counts exactly; a metric only networks without its real denominator give is their own values averaged by a stand-in weight, listed in approximate (and meta.metrics[].approximate names the connectors). A metric no network in view gives is absent, never 0.",
    );
    const leftOut = new Map<string, string[]>();
    for (const m of meta) {
      const out = connectors.filter((id) => !m.connectors.includes(id)).map(name);
      if (out.length && connectors.length > 1) {
        const k = out.map((x) => `"${x}"`).join(", ");
        leftOut.set(k, [...(leftOut.get(k) ?? []), m.key]);
      }
    }
    for (const [names, keys] of leftOut)
      both(
        r,
        `Combined ${keys.join(", ")} count only the connectors that give ${keys.length === 1 ? "it" : "them"}: ${keys.length === 1 ? "it leaves" : "they leave"} out ${names}.`,
        `${keys.map((k) => AD_METRICS[k]?.label ?? k).join(", ")} leave out ${names.replaceAll('"', "")}, which ${names.includes(",") ? "do" : "does"} not give ${keys.length === 1 ? "it" : "them"}.`,
      );
    const approx = meta.filter((m) => m.approximate.length);
    if (approx.length)
      both(
        r,
        `${approx.map((m) => m.key).join(", ")}: some networks give only their own value without its real denominator; their rows are averaged by a stand-in weight and never mixed with exact rows: a combined value is exact when any connector counts exactly (the approximate connectors are then left out), else approximate (listed in approximate).`,
        `${approx.map((m) => m.label).join(", ")}: where a network gives only its own number, it is that number averaged over the ${table === "ad_pages" ? "pages and days" : "days"}: close, not exact.`,
      );
  }
  // Days in view whose metrics are not read in full (pages: the page rows').
  const version =
    table === "ad_pages" ? sql.raw("pages_metrics_version") : sql.raw("metrics_version");
  const triesLeft = sql`(metrics_tries_version < ${AD_METRICS_VERSION} or metrics_tries < ${AD_METRIC_TRIES})`;
  const [left] = await s.db.execute<{ pending: number; incomplete: number }>(sql`
    select count(*) filter (where ${version} < ${AD_METRICS_VERSION} and ${triesLeft})::int as pending,
      count(*) filter (where ${version} < ${AD_METRICS_VERSION} and not ${triesLeft})::int as incomplete
    from ad_day_state
    where ${r.within(r.from, r.to)} ${table === "ad_pages" ? sql`and pages` : sql``}`);
  const pending = left?.pending ?? 0;
  const incomplete = left?.incomplete ?? 0;
  r.meta.metricsPendingDays = pending;
  r.meta.metricsIncompleteDays = incomplete;
  const what = table === "ad_pages" ? "page rows of" : "";
  if (pending)
    both(
      r,
      `${pending} stored day(s) in this range${what ? " (their page rows)" : ""} are not read again yet for metrics added since they were read (the sync reads them, newest first): until then metrics leaves out those days' new metrics.`,
      `Pragnatics is reading older days again to add new ad metrics: ${pending} ${pending === 1 ? "day" : "days"} in this range ${pending === 1 ? "is" : "are"} not done yet, so the other metrics leave ${pending === 1 ? "it" : "them"} out for now.`,
    );
  if (incomplete)
    both(
      r,
      `${incomplete} stored day(s) in this range${what ? " (their page rows)" : ""} came without some metrics after ${AD_METRIC_TRIES} reads (the network failed to give them): their other numbers are complete, and they are read again when the metric catalog changes.`,
      `For ${incomplete} ${incomplete === 1 ? "day" : "days"} in this range the network did not give some ad metrics after several tries, so those metrics leave ${incomplete === 1 ? "it" : "them"} out.`,
    );
}
