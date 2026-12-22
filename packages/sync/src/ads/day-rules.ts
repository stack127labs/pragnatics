// Rules about one stored day: when it may be read again (new metrics, incomplete pages, a raised page limit), when it is final, and whether its page rows are only part of its revenue.

import { AD_FINAL, type AdDay, type AdType, addDay } from "@pragnatics/connectors";
import { sql } from "drizzle-orm";
import {
  ADS_REREAD_DAYS,
  adDayState,
  METRIC_RETRY_MS,
  METRIC_TRIES,
  PAGE_RETRY_MAX_MS,
  PAGE_RETRY_MS,
  PAGE_TRIES,
  V,
} from "./context.ts";

/** A day may be read again for its metrics: tries left, the last one a while ago. */
export const retryOk = (
  now: Date,
) => sql`(metrics_tries_version < ${V} or metrics_tries < ${METRIC_TRIES})
  and (metrics_tried_at is null
    or metrics_tried_at < ${new Date(now.getTime() - METRIC_RETRY_MS).toISOString()}::timestamptz)`;
/**
 * SQL (on ad_day_state `s`): a day whose pages ended incomplete may be read
 * again now: tries left, and its wait over (an hour after the first, then
 * twice as long each time, at most a day).
 */
export const incompleteDue = (
  now: Date,
) => sql`s.pages and s.pages_incomplete and s.pages_tries < ${PAGE_TRIES}
  and (s.pages_tried_at is null or s.pages_tried_at <= ${now.toISOString()}::timestamptz
    - least(${PAGE_RETRY_MAX_MS}, ${PAGE_RETRY_MS} * power(2, greatest(s.pages_tries - 1, 0)))
      * interval '1 millisecond')`;
/** A day's totals or page rows lack metrics of the current catalog. */
export const metricsOld = sql`(metrics_version < ${V} or (pages and pages_metrics_version < ${V}))`;
/**
 * The state of a read that came back without some metrics: one more try,
 * and the totals' (or page rows') version goes below the current one, also
 * for a day read in full before (a nightly re-read of a recent day), so the
 * day is read again (an hour later at the earliest, at most METRIC_TRIES times).
 */
export const tried = (now: Date, what: "totals" | "pages") => ({
  metricsTries: sql`case when ${adDayState.metricsTriesVersion} = ${V} then ${adDayState.metricsTries} + 1 else 1 end`,
  metricsTriesVersion: V,
  metricsTriedAt: now,
  ...(what === "totals"
    ? { metricsVersion: sql`least(${adDayState.metricsVersion}, ${V - 1})` }
    : { pagesMetricsVersion: sql`least(${adDayState.pagesMetricsVersion}, ${V - 1})` }),
});

/** Days in a list, as SQL `date in (…)`. */
export const inDays = (column: unknown, days: string[]) =>
  sql`${column} in (${sql.join(
    days.map((d) => sql`${d}::date`),
    sql`, `,
  )})`;

/** The last day of a day's month. */
const monthEnd = (day: string) => {
  const [y = 0, m = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/**
 * Whether a day read now is final: outside the last 3 days, and either marked
 * final by the network (`flag` networks, AD_FINAL) or past its month's end
 * plus the network's margin. A day not final stays "fresh": its totals are
 * read again in every daily job (pages only in the last 3 days).
 */
export function dayFinal(
  type: AdType,
  day: string,
  today: string,
  row: Pick<AdDay, "final"> | undefined,
): boolean {
  if (day >= addDay(today, -ADS_REREAD_DAYS)) return false;
  const rule = AD_FINAL[type];
  if (rule.by === "flag" && row?.final === true) return true;
  return today > addDay(monthEnd(day), rule.marginDays);
}

/**
 * Whether a day's stored page rows add up to less than its revenue (beyond
 * rounding: more than 0.01 and more than 1% short): the network listed only
 * part of its pages (Mediavine lists only its top pages per day). Revenue
 * only: Mediavine's pageviews arrive days late. Migration 0029 uses the same rule.
 */
export const partialPages = (connectorId: string, date: string) => sql`coalesce((
  select coalesce(d.revenue, 0) - coalesce((select sum(p.revenue) from ad_pages p
      where p.connector_id = d.connector_id and p.date = d.date), 0)
    > greatest(0.01, coalesce(d.revenue, 0) * 0.01)
  from ad_daily d where d.connector_id = ${connectorId} and d.date = ${date}::date), false)`;

/**
 * SQL (on ad_day_state `s`): a day whose page rows stopped at a lower page
 * limit than `limit` (the connector's now): it may have more pages to keep.
 */
export const cappedBelow = (limit: number) =>
  sql`s.pages and s.pages_capped and coalesce(s.pages_limit, 0) < ${limit}`;
