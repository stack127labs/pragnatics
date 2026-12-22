// One batch of stored rows whose page keys are built again: a table's month, and the visits' entry and exit pages.
import { buildPageKey, keptParamNames, pageKeyOf } from "@pragnatics/core";
import { ANALYTICS_BLOCK, markAnalytics, type PageRules } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { type BatchResult, nextMonth, RECOUNT_BATCH, type Table } from "./recount-steps.ts";
import type { Tx } from "./rules.ts";

/**
 * A query string that holds a kept parameter (SQL regular expression): named
 * as the rules keep it, in any spelling the page key builder reads as that
 * name (`%69d=1` is `id=1`; keptParamNames), so every query string that can
 * change a key is built again. The others (most, such as campaign tags and
 * click IDs, also encoded ones) count as no query, so the re-count's map
 * stays as small as the site's pages.
 */
export const keptQueryPattern = (allowlist: readonly string[]) =>
  `(^|[?&])${keptParamNames(allowlist)}(=|&|$)`;

/**
 * One batch of a table's month: the next RECOUNT_BATCH distinct sources after
 * `after` (in order), their keys built again. Answers the rows changed and
 * where the next batch starts.
 */
export async function tableBatch(
  tx: Tx,
  t: Table,
  c: { id: string; rules: PageRules },
  month: string,
  after: string[] | null,
  size = RECOUNT_BATCH,
): Promise<BatchResult> {
  const to = nextMonth(month);
  const time = sql.raw(t.time);
  const inMonth = t.timestamp
    ? sql`${time} >= ${month}::timestamptz and ${time} < ${to}::timestamptz`
    : sql`${time} >= ${month}::date and ${time} < ${to}::date`;
  const extra = t.where ? sql`and ${sql.raw(t.where)}` : sql``;
  const table = sql.raw(t.name);
  // A map from what was stored to its key: a temporary table, so the update is one join.
  await tx.execute(sql`create temporary table if not exists page_key_map
    (h text not null, p text not null, q text not null, k text not null) on commit drop`);
  await tx.execute(sql`truncate page_key_map`);
  if (t.source === "raw") {
    const keep = c.rules.queryAllowlist.length > 0;
    const kept = keptQueryPattern(c.rules.queryAllowlist);
    // The query only matters when it may hold a kept parameter.
    const queryOf = (column: string) =>
      keep
        ? sql`case when ${sql.raw(column)} ~ ${kept} then ${sql.raw(column)} else '' end`
        : sql`''`;
    const [ap, aq, ah] = after ?? [];
    const sources = await tx.execute<{ h: string; p: string; q: string }>(sql`
      select distinct url_path as p, ${queryOf("url_query")} as q, coalesce(hostname, '') as h
      from ${table} where connector_id = ${c.id} and ${inMonth} ${extra}
        ${after ? sql`and (url_path, ${queryOf("url_query")}, coalesce(hostname, '')) > (${ap}::text, ${aq}::text, ${ah}::text)` : sql``}
      order by 1, 2, 3 limit ${size}`);
    if (!sources.length) return { rows: 0, next: null };
    await fillMap(
      tx,
      sources.map((s) => ({
        ...s,
        k: buildPageKey({ hostname: s.h || null, path: s.p, query: s.q || null }, c.rules).pageKey,
      })),
    );
    const query = keep ? sql`and ${queryOf("t.url_query")} = m.q` : sql``;
    const changed = await tx.execute<{ part: string; n: number }>(sql`
      with u as (
        update ${table} t set page_key = m.k from page_key_map m
        where t.connector_id = ${c.id} and ${sql.raw(`t.${t.time}`)} >= ${month}::timestamptz
          and ${sql.raw(`t.${t.time}`)} < ${to}::timestamptz ${t.where ? sql.raw(`and t.${t.where}`) : sql``}
          and coalesce(t.hostname, '') = m.h and t.url_path = m.p ${query}
          and t.page_key is distinct from m.k
        returning ${sql.raw(`t.${t.time}`)} as at
      )
      select (at at time zone 'UTC')::date::text as part, count(*)::int as n from u group by 1`);
    if (t.copy)
      await markAnalytics(
        tx,
        c.id,
        t.copy,
        changed.map((r) => r.part),
      );
    const last = sources[sources.length - 1] as { h: string; p: string; q: string };
    return {
      rows: changed.reduce((n, r) => n + Number(r.n), 0),
      next: sources.length < size ? null : [last.p, last.q, last.h],
    };
  }
  const column = sql.raw(t.source);
  const sources = await tx.execute<{ p: string }>(sql`
    select distinct ${column} as p from ${table}
    where connector_id = ${c.id} and ${inMonth} ${extra}
      ${after ? sql`and ${column} > ${after[0]}::text` : sql``}
    order by 1 limit ${size}`);
  if (!sources.length) return { rows: 0, next: null };
  await fillMap(
    tx,
    sources.map((s) => ({ h: "", p: s.p, q: "", k: (t.keyOf ?? pageKeyOf)(s.p, c.rules) })),
  );
  const changed = await tx.execute<{ part: string; n: number }>(sql`
    with u as (
      update ${table} t set page_key = m.k from page_key_map m
      where t.connector_id = ${c.id} and ${sql.raw(`t.${t.time}`)} >= ${month}::date
        and ${sql.raw(`t.${t.time}`)} < ${to}::date ${t.where ? sql.raw(`and t.${t.where}`) : sql``}
        and ${sql.raw(`t.${t.source}`)} = m.p and t.page_key is distinct from m.k
      returning ${sql.raw(`t.${t.time}`)} as at
    )
    select ${t.dayParts ? sql`at::date::text` : sql`''`} as part, count(*)::int as n from u group by 1`);
  const n = changed.reduce((x, r) => x + Number(r.n), 0);
  if (n && t.copy)
    await markAnalytics(
      tx,
      c.id,
      t.copy,
      t.dayParts ? changed.map((r) => r.part) : [month.slice(0, 7)],
    );
  const last = sources[sources.length - 1] as { p: string };
  return { rows: n, next: sources.length < size ? null : [last.p] };
}

async function fillMap(tx: Tx, rows: { h: string; p: string; q: string; k: string }[]) {
  for (let i = 0; i < rows.length; i += 5000)
    await tx.execute(sql`
      insert into page_key_map (h, p, q, k)
      select h, p, q, k from jsonb_to_recordset(${JSON.stringify(rows.slice(i, i + 5000))}::jsonb)
        as x(h text, p text, q text, k text)`);
  await tx.execute(sql`analyze page_key_map`);
}

/**
 * Entry and exit pages of a batch of the visits that started in a month (the
 * next RECOUNT_BATCH by ID after `after`), from their pageviews.
 */
export async function visitsBatch(
  tx: Tx,
  connectorId: string,
  month: string,
  after: string[] | null,
  size = RECOUNT_BATCH,
): Promise<BatchResult> {
  const to = nextMonth(month);
  const from = Number(after?.[0] ?? 0);
  const inMonth = sql`connector_id = ${connectorId} and started_at >= ${month}::timestamptz and started_at < ${to}::timestamptz`;
  const [batch] = await tx.execute<{ last: string | null; n: number }>(sql`
    select max(id)::text as last, count(*)::int as n from (
      select id from visits where ${inMonth} and id > ${from} order by id limit ${size}) b`);
  if (!batch?.last) return { rows: 0, next: null };
  const changed = await tx.execute<{ part: string; n: number }>(sql`
    with v as (
      select id, started_at, ended_at from visits
      where ${inMonth} and id > ${from} and id <= ${batch.last}::bigint
    ), pv as (
      select p.visit_id, p.page_key, p.viewed_at, p.source_pageview_id from pageviews p join v on v.id = p.visit_id
      where p.connector_id = ${connectorId} and p.viewed_at >= ${month}::timestamptz
        and p.viewed_at between v.started_at and v.ended_at
    ), en as (
      select distinct on (visit_id) visit_id, page_key from pv order by visit_id, viewed_at, source_pageview_id
    ), ex as (
      select distinct on (visit_id) visit_id, page_key from pv
      order by visit_id, viewed_at desc, source_pageview_id desc
    ), u as (
      update visits t set entry_page_key = en.page_key, exit_page_key = ex.page_key
      from en join ex using (visit_id)
      where t.id = en.visit_id
        and (t.entry_page_key is distinct from en.page_key or t.exit_page_key is distinct from ex.page_key)
      returning t.id
    )
    select floor(id / ${ANALYTICS_BLOCK})::bigint::text as part, count(*)::int as n from u group by 1`);
  await markAnalytics(
    tx,
    connectorId,
    "visits",
    changed.map((r) => r.part),
  );
  return {
    rows: changed.reduce((n, r) => n + Number(r.n), 0),
    next: Number(batch.n) < size ? null : [batch.last],
  };
}
