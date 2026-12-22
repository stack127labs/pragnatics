// Top pages by ad revenue with RPM, and one page's numbers and days.

import { AD_METRIC_KEYS, type AdMetricKey } from "@pragnatics/core";
import { type SQL, sql } from "drizzle-orm";
import { addDays } from "../range.ts";
import type { StatsStores } from "../stats.ts";
import { holdsSearch, SEARCH_MAX } from "../top-order.ts";
import { metricAgg, metricRows, type RowFacts } from "./catalog-metrics.ts";
import { metricsMeta } from "./metrics-meta.ts";
import { gives } from "./networks.ts";
import {
  ADS_PAGE_SORTS,
  AdsCurrencyMixed,
  type AdsDayPoint,
  type AdsNumbers,
  type AdsQuery,
} from "./question.ts";
import { addNote, both, type Resolved, resolve, shortPageDays } from "./resolve.ts";
import { dayViews, primaryViews } from "./site-pageviews.ts";
import { SUMS, type SumRow, shape } from "./sums.ts";

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

export interface AdsPagesQuery extends AdsQuery {
  /** Keep pages whose page key contains this (any case). */
  search?: string;
  /** One of ADS_PAGE_SORTS. Default revenue. */
  sort?: string;
  dir?: "asc" | "desc";
}

/**
 * The one currency of the page rows asked (null: none). Page revenue is
 * added only in one currency, across connectors and within one connector
 * (a network can change an account's currency): else AdsCurrencyMixed.
 */
async function oneCurrency(
  s: StatsStores,
  r: Resolved,
  what: string,
  where: SQL | RowFacts["currencies"],
) {
  const rows = Array.isArray(where)
    ? where
    : await s.db.execute<{ id: string; currency: string }>(sql`
    select distinct connector_id as id, currency from ad_pages where ${where}`);
  const all = [...new Set(rows.map((x) => x.currency))].sort();
  if (all.length <= 1) return all[0] ?? r.currency ?? r.meta.connectors[0]?.currency ?? null;
  const connectorIds = new Set(rows.map((x) => x.id));
  throw new AdsCurrencyMixed(
    connectorIds.size > 1
      ? `${what} can't add up ad connectors in different currencies (${all.join(", ")}): ask for one connector (connector=ID or name).`
      : `${what} can't add up revenue in different currencies (${all.join(", ")}): the network changed the currency in this range, so ask for a range in one currency.`,
  );
}

/**
 * Pages by Pragnatics page key (the network's URLs that share a key are added
 * up), with revenue, RPM, network pageviews, and the primary analytics
 * connector's pageviews and Pragnatics RPM next to them. Sort, search and
 * paging like gsc/pages.
 */
export async function adsPages(s: StatsStores, q: AdsPagesQuery) {
  const r = await resolve(s, q);
  // Only when a network in view gives page rows (not Ad Manager, MGID or Sovrn).
  if (gives(r.list, "pages"))
    addNote(
      r,
      "Pages are grouped by Pragnatics page key: the network's addresses that share a key are added up (urls lists up to 5). atLeast: true when an ad connector's day in the range hit the page row limit, the network listed only part of that day's pages, or that day's page rows may be wrong or incomplete (its page list kept changing while it was read), and the page has no row of that connector on that day. On such a day (meta.incompleteDays) a page's row is not exact either: it may be over or under.",
    );
  const search = q.search?.trim() || undefined;
  if (search && search.length > SEARCH_MAX)
    throw new Error(`search can be at most ${SEARCH_MAX} characters`);
  const sort = q.sort?.trim() || "revenue";
  const metricSort = (AD_METRIC_KEYS as readonly string[]).includes(sort);
  if (!(ADS_PAGE_SORTS as readonly string[]).includes(sort) && !metricSort)
    throw new Error(
      `ads/pages can't sort by "${sort}". Sort by one of: ${ADS_PAGE_SORTS.join(", ")}, or a metric key (meta.metrics)`,
    );
  if (q.dir !== undefined && q.dir !== "asc" && q.dir !== "desc")
    throw new Error('dir must be "asc" or "desc"');
  const dir = q.dir ?? (sort === "page" ? "asc" : "desc");
  const by: Record<string, SQL> = {
    page: sql`page_key`,
    revenue: sql`sum(revenue)`,
    rpm: sql`sum(revenue) filter (where pageviews > 0) / nullif(sum(pageviews), 0)`,
    impressions: sql`sum(impressions)`,
    networkPageviews: sql`sum(pageviews)`,
    ...(metricSort ? { [sort]: metricAgg(sort as AdMetricKey).value } : {}),
  };
  // Days whose page rows hit the limit, are partial (the network listed
  // only part of its pages) or may be incomplete (pages_incomplete), per
  // connector: a page is "at least" when a connector has such a day and the
  // page has no row of that connector on that day.
  const capped = r.empty(r.range) ? [] : await shortPageDays(s.db, r, r.from, r.to);
  const onCapped = capped.length
    ? sql`count(distinct connector_id::text || ' ' || date::text) filter (where (connector_id, date) in (${sql.join(
        capped.map((c) => sql`(${c.id}::uuid, ${c.date}::date)`),
        sql`, `,
      )}))::int`
    : sql`0`;
  // The pages rows: those of r.facts("ad_pages", r.from, r.to).
  const matching = sql`${r.within(r.from, r.to)} and ${r.pagesWhere}
    ${search ? sql`and ${holdsSearch(sql`lower(page_key)`, search)}` : sql``}`;
  // The page keys of this page of the list first, by the sort alone, and
  // how many match (counted before the limit): every metric of 200,000
  // pages, to show 50, was most of the time on a large site. Then the
  // numbers of those pages only. Their rows are all the rows of those keys
  // in the range: the group and search tests are on the page key alone.
  // Read while the currency and metrics are (each reads every page row).
  const ordered = async () => {
    if (r.empty(r.range)) return [];
    const sorted = metricSort
      ? metricRows("ad_pages", matching, await r.stored("ad_pages", r.from, r.to))
      : sql`ad_pages where ${matching}`;
    return s.db.execute<{ pageKey: string; total: number }>(sql`
    select page_key as "pageKey", count(*) over ()::int as total
    from ${sorted}
    group by page_key
    order by ${by[sort]} ${sql.raw(dir)} nulls last, sum(revenue) desc nulls last, page_key
    limit ${r.limit + 1} offset ${r.offset}`);
  };
  const reading = ordered();
  // Awaited below; an error before then (currency) must not go unhandled.
  reading.catch(() => {});
  const currency = await oneCurrency(
    s,
    r,
    "Pages",
    (await r.facts("ad_pages", r.from, r.to)).currencies,
  );
  await metricsMeta(s, r, "ad_pages", await r.picked("ad_pages", r.from, r.to));
  const order = await reading;
  const [count] = r.empty(r.range)
    ? [{ total: 0 }]
    : order.length || !r.offset
      ? [{ total: order[0]?.total ?? 0 }]
      : // Past the last page: no row carries the count.
        await s.db.execute<{ total: number }>(sql`
    select count(distinct page_key)::int as total from ad_pages where ${matching}`);
  const keys = order.slice(0, r.limit).map((x) => x.pageKey);
  const found = keys.length
    ? await s.db.execute<
        SumRow & { page: string; pageKey: string; urls: string[]; days: number; capped: number }
      >(sql`
    select (array_agg(page order by revenue desc nulls last, page))[1] as page, page_key as "pageKey",
      (array_agg(distinct page))[1:5] as urls, ${SUMS},
      count(distinct date)::int as days, ${onCapped} as capped
    from ${metricRows(
      "ad_pages",
      sql`${r.within(r.from, r.to)} and page_key in (${sql.join(
        keys.map((k) => sql`${k}`),
        sql`, `,
      )})`,
    )}
    group by page_key`)
    : [];
  const byKey = new Map(found.map((x) => [x.pageKey, x]));
  const shown = keys.flatMap((k) => byKey.get(k) ?? []);
  const views = await primaryViews(s, r, q.projectId, { keys: shown.map((x) => x.pageKey) });
  return {
    meta: r.meta,
    currency,
    total: count?.total ?? 0,
    more: order.length > r.limit,
    pages: shown.map((x) => ({
      page: x.page,
      pageKey: x.pageKey,
      urls: x.urls,
      ...shape(x, views.byKey ? (views.byKey.get(x.pageKey) ?? 0) : null),
      days: x.days,
      atLeast: x.capped < capped.length,
    })),
  };
}

export interface AdsPageQuery extends AdsQuery {
  /** Pragnatics' page key (/blog) or the network's address for it. */
  page: string;
}

/** One page: its totals and days, per connector and (one currency) combined. */
export async function adsPage(s: StatsStores, q: AdsPageQuery) {
  if (!q.page?.trim()) throw new Error("Send page, a page key like /blog or the page's address");
  if (q.filters?.length) throw new Error("ads/page takes no filters");
  const r = await resolve(s, q);
  const asked = q.page.trim();
  // The page key of the address asked, as stored, else the text as a key.
  const [found] = await s.db.execute<{ key: string }>(sql`
    select page_key as key from ad_pages where ${r.within(r.from, r.to)}
      and (page_key = ${asked} or page = ${asked}) order by date desc limit 1`);
  const key = found?.key ?? asked;
  const where = sql`${r.within(r.from, r.to)} and page_key = ${key}`;
  const currency = await oneCurrency(s, r, "A page", where);
  const [, views, allRows, perConnector, byDay, short] = await Promise.all([
    metricsMeta(s, r, "ad_pages", { where }),
    primaryViews(s, r, q.projectId, { keys: [key], byDay: true }),
    s.db.execute<SumRow & { urls: string[] | null }>(sql`
      select ${SUMS}, (array_agg(distinct page))[1:5] as urls from ${metricRows("ad_pages", where)}`),
    s.db.execute<SumRow & { id: string }>(sql`
      select connector_id as id, ${SUMS} from ${metricRows("ad_pages", where)} group by connector_id`),
    s.db.execute<SumRow & { date: string }>(sql`
      select date::text as date, ${SUMS} from ${metricRows("ad_pages", where)} group by date`),
    r.empty(r.range) ? Promise.resolve([]) : shortPageDays(s.db, r, r.from, r.to),
  ]);
  const [all] = allRows;
  const dayMap = new Map(byDay.map((x) => [x.date, x]));
  const fresh = new Set(r.meta.freshDays);
  const days: AdsDayPoint[] = [];
  if (!r.empty(r.range))
    for (let d = r.from; d <= r.to; d = addDays(d, 1))
      days.push({
        date: d,
        ...shape(dayMap.get(d), dayViews(views, d)),
        fresh: fresh.has(d),
      });
  const keyViews = views.byKey ? (views.byKey.get(key) ?? 0) : null;
  // As in ads/pages: at least when a connector left pages out on a day and
  // this page has no row of that connector that day.
  const had = new Set(
    short.length
      ? (
          await s.db.execute<{ id: string; date: string }>(sql`
      select distinct connector_id::text as id, date::text as date from ad_pages
      where ${where} and (connector_id, date) in (${sql.join(
        short.map((c) => sql`(${c.id}::uuid, ${c.date}::date)`),
        sql`, `,
      )})`)
        ).map((x) => `${x.id} ${x.date}`)
      : [],
  );
  const missing = short.filter((c) => !had.has(`${c.id} ${c.date}`));
  const atLeast = (n: AdsNumbers, id?: string): AdsNumbers =>
    missing.some((c) => id === undefined || c.id === id) ? { ...n, atLeast: true } : n;
  if (missing.length)
    both(
      r,
      "totals.atLeast (and connectors[].totals.atLeast): on a day in the range a network left pages out of its page rows (meta.cappedDays, meta.partialDays, meta.incompleteDays) and this page has no row that day, so its numbers are at least these; its RPMs and share of the site's revenue are too.",
      "On some days in this range the network left pages out of its page list and this page had no row, so its numbers marked ≥ may be higher.",
    );
  return {
    meta: r.meta,
    currency,
    page: key,
    urls: all?.urls ?? [],
    totals: r.empty(r.range) ? null : atLeast(shape(all, keyViews)),
    days,
    connectors: r.list.map((c) => ({
      id: c.id,
      name: c.name,
      totals: atLeast(
        shape(
          perConnector.find((x) => x.id === c.id),
          keyViews,
        ),
        c.id,
      ),
    })),
  };
}
