import { type Database, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { PragnaticsError } from "./errors.ts";
import type { CheckBreakdown, Totals } from "./records.ts";

const { pageviews, visitors, events, syncCheckValues } = schema;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;

export const MAX_CHECK_DIFFERENCES = 100;

/** Affected visits include any clipped pageview, even when it isn't the landing page. */
export async function deferredCampaigns(db: Tx, connectorId: string, from?: Date, to?: Date) {
  const range =
    from && to
      ? sql`and viewed_at >= ${from.toISOString()}::timestamptz and viewed_at < ${to.toISOString()}::timestamptz`
      : sql``;
  const [row] = await db.execute<{ visits: number; reason: string | null }>(sql`
    select count(distinct visit_id)::int as visits, min(source_campaign ->> 'recoveryDeferred') as reason
    from ${pageviews}
    where connector_id = ${connectorId} and source_campaign ? 'recoveryDeferred' ${range}
  `);
  return row;
}

/** Compare the service's staged values inside PostgreSQL. Only totals and the top differences leave SQL. */
export async function compareDayMetrics(
  db: Tx,
  connectorId: string,
  from: Date,
  to: Date,
  types: readonly CheckBreakdown[],
  remote: Totals,
) {
  const start = from.toISOString();
  const end = to.toISOString();
  const [row] = await db.execute<{
    pragnatics: Totals;
    differenceCount: number;
    serviceHigher: boolean;
    serviceActivityHigher: boolean;
    details: schema.CheckDifference[];
  }>(sql`
    with views as materialized (
      select visit_id, visitor_id, viewed_at, url_path, hostname, referrer_domain, source_campaign
      from ${pageviews}
      where connector_id = ${connectorId} and viewed_at >= ${start}::timestamptz
        and viewed_at < ${end}::timestamptz
    ), actions as materialized (
      select visit_id, visitor_id, name, engagement_only
      from ${events}
      where connector_id = ${connectorId} and occurred_at >= ${start}::timestamptz
        and occurred_at < ${end}::timestamptz
    ), session_visits as (
      select visit_id, visitor_id, count(*) as views,
        floor(extract(epoch from max(viewed_at) - min(viewed_at))) as seconds
      from views group by visit_id, visitor_id
    ), engaged as (
      select distinct visit_id, visitor_id from actions
    ), totals as (
      select coalesce(sum(s.views), 0) as pageviews, count(distinct s.visit_id) as visits,
        count(distinct s.visitor_id) as visitors,
        count(*) filter (where s.views = 1 and e.visit_id is null) as bounces,
        coalesce(sum(s.seconds), 0) as totaltime
      from session_visits s left join engaged e using (visit_id, visitor_id)
    ), requested as (
      select value as kind from jsonb_array_elements_text(${JSON.stringify(types)}::jsonb)
    ), counts as (
      select d.kind, d.value, count(distinct p.visitor_id) as count
      from views p left join ${visitors} v on v.id = p.visitor_id
      cross join lateral (values
        ('path', p.url_path),
        ('referrer', case when p.referrer_domain <> regexp_replace(p.hostname, '^www.', '')
          then p.referrer_domain end),
        ('utmSource', p.source_campaign ->> 'utmSource'),
        ('utmMedium', p.source_campaign ->> 'utmMedium'),
        ('utmCampaign', p.source_campaign ->> 'utmCampaign'),
        ('utmContent', p.source_campaign ->> 'utmContent'),
        ('utmTerm', p.source_campaign ->> 'utmTerm'),
        ('country', v.country), ('device', v.device), ('browser', v.browser), ('os', v.os)
      ) d(kind, value)
      join requested r on r.kind = d.kind
      where d.value <> ''
      group by d.kind, d.value
      union all
      select 'event', name, count(*) from actions
      where not engagement_only and name <> '' and exists (select 1 from requested where kind = 'event')
      group by name
    ), remote as (
      select metric, value, count from ${syncCheckValues}
      join requested on requested.kind = metric
      where connector_id = ${connectorId} and day = ${start.slice(0, 10)}
    ), differences as materialized (
      select coalesce(c.kind, r.metric) as metric, coalesce(c.value, r.value) as value,
        coalesce(c.count, 0) as pragnatics, coalesce(r.count, 0) as source
      from counts c full join remote r on c.kind = r.metric and c.value = r.value
      where coalesce(c.count, 0) <> coalesce(r.count, 0)
      union all
      select l.key, null, l.value::bigint, r.value::bigint
      from totals t cross join lateral jsonb_each_text(to_jsonb(t)) l
      join jsonb_each_text(${JSON.stringify(remote)}::jsonb) r on l.key = r.key
      where l.value::bigint <> r.value::bigint
    ), difference_totals as (
      select count(*)::float8 as "differenceCount",
        coalesce(bool_or(source > pragnatics), false) as "serviceHigher",
        coalesce(bool_or(source > pragnatics and metric not in ('bounces', 'totaltime')), false)
          as "serviceActivityHigher"
      from differences
    ), top_differences as (
      select * from differences order by abs(pragnatics - source) desc, metric, value
      limit ${MAX_CHECK_DIFFERENCES}
    )
    select to_jsonb(totals) as pragnatics, difference_totals.*,
      coalesce((select jsonb_agg(jsonb_strip_nulls(to_jsonb(d))
        order by abs(pragnatics - source) desc, metric, value) from top_differences d), '[]'::jsonb) as details
      from totals cross join difference_totals
  `);
  if (!row) throw new PragnaticsError("Database did not return day comparison");
  if (remote.bounces === undefined) delete row.pragnatics.bounces;
  if (remote.totaltime === undefined) delete row.pragnatics.totaltime;
  return row;
}
