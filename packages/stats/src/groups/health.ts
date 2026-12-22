// A group's health card: its pages by source, pages with views, Google index status and Bing data.

import { CountingCopyNotReady, type ExtraTable } from "@pragnatics/analytics";
import { filtersBots } from "@pragnatics/core";
import { ruleTest, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { type BingWeeks, coveredWeeks } from "../bing.ts";
import {
  type GroupDays,
  type GroupRange,
  groupDays,
  otherDays,
  otherDaysNotes,
  viewedPagesSql,
} from "../group-days.ts";
import { GSC_INDEX_STATUSES, gscPageKeyStatuses } from "../gsc.ts";
import { sitePartSql } from "../site-health.ts";
import type { StatsStores } from "../stats.ts";
import { askedDays, countedConnector, NO_ANALYTICS } from "./counted.ts";
import { group, type ReadDb } from "./lookup.ts";
import { memberCtes, memberTables, savedListed, savedRules } from "./members.ts";

/** The health card's sources: every way a listed page can get in, and `rule`. */
export const HEALTH_SOURCES = [...schema.PAGE_GROUP_SOURCES, "rule"] as const;

/** The project's connectors of one type, oldest first. */
async function connectorIdsOf(db: ReadDb, projectId: string, type: "gsc" | "bing") {
  const rows = await db.execute<{ id: string }>(sql`
    select c.id::text as id from project_connectors pc join connectors c on c.id = pc.connector_id
    where pc.project_id = ${projectId} and c.type = ${type}
    order by pc.created_at, c.id`);
  return rows.map((r) => r.id);
}

const KEY_COLUMNS = { page_key: "VARCHAR" } as const;
const keyTable = (keys: string[]): ExtraTable => ({
  columns: KEY_COLUMNS,
  rows: [...new Set(keys)].map((page_key) => ({ page_key })),
});

/**
 * A group's health for the dashboard (docs/api.md, Page groups): its
 * pages by how they got in, how many had views in the range, Google's index
 * status from URL inspection, and what Bing's stored data shows of them.
 * Every count is of the same pages as groupPages (`pages.total`), matched by
 * page key, in one counting copy query.
 */
export async function groupHealth(
  s: StatsStores,
  projectId: string,
  name: string,
  options: { range?: GroupRange; connector?: string; now?: Date } = {},
) {
  const { db } = s;
  const g = await group(db, projectId, name);
  const rules = (await savedRules(db, g.id)).filter((r) => ruleTest(r.kind));
  const listed = await savedListed(db, g.id);
  const asked = await countedConnector(db, projectId, options.connector);
  const notes: string[] = [];
  let days: GroupDays | null = null;
  if (asked)
    try {
      days = await groupDays(s, projectId, asked, options.range, options.now);
    } catch (error) {
      if (!(error instanceof CountingCopyNotReady)) throw error;
      notes.push(error.message);
    }
  else notes.push(NO_ANALYTICS);
  const from = days ? asked : null;
  // The asked days, also without a counting copy (for Bing's weeks).
  const range = days?.range ?? (await askedDays(db, projectId, options.range, options.now));
  if (days) notes.push(...days.notes);
  if (days && from) notes.push(...otherDaysNotes(await otherDays(s, from.id, days, "page")));

  // Google: each inspected page key's best status (every Search Console connector).
  const gscIds = await connectorIdsOf(db, projectId, "gsc");
  const statuses = gscIds.length ? await gscPageKeyStatuses(db, gscIds) : [];
  // Bing: pages in its weekly top 100 in the range's whole weeks, and pages with a last crawl.
  const bingIds = await connectorIdsOf(db, projectId, "bing");
  let bingWeeks: BingWeeks | null = null;
  let inResults: string[] = [];
  let crawled: string[] = [];
  if (bingIds.length) {
    const ids = sql.join(
      bingIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const [w] = await db.execute<{ first: string | null; newest: string | null }>(sql`
      select min(week)::text as first, max(week)::text as newest from bing_pages
      where connector_id in (${ids})`);
    const weeks = coveredWeeks(range, w?.newest ?? null, w?.first ?? null);
    bingWeeks = { from: weeks.from, to: weeks.to, count: weeks.count };
    if (weeks.first && weeks.last)
      inResults = (
        await db.execute<{ k: string }>(sql`
        select distinct page_key as k from bing_pages where connector_id in (${ids})
          and week between ${weeks.first} and ${weeks.last} and impressions > 0`)
      ).map((r) => r.k);
    else
      notes.push(
        "The range holds no whole Bing week (Friday to Thursday), so bing.inResults is 0: pick a longer range.",
      );
    crawled = (
      await db.execute<{ k: string }>(sql`
      select distinct page_key as k from (
        select distinct on (connector_id, page) page_key, last_crawled_at from bing_url_info
        where connector_id in (${ids}) order by connector_id, page, day desc) i
      where last_crawled_at is not null`)
    ).map((r) => r.k);
  }

  // The site reader's last read of each page: its status, where it redirects
  // and its failed reads in a row (a failed read keeps the old status).
  const siteRows = await db.execute<{
    k: string;
    status: number | null;
    redirect: boolean;
    failures: number;
  }>(sql`
    select page_key as k, status, (redirect_to is not null) as redirect,
      read_failures as failures from site_pages
    where project_id = ${projectId} and (read_at is not null or read_failures > 0)`);
  // Each page's site part as the Crawling and index page counts it (site-health.ts):
  // a page the reader has no row for is not read.
  const sitePart = sql.raw(
    sitePartSql({
      status: "sr.status",
      moved: "coalesce(sr.redirect, 0) = 1",
      failures: "coalesce(sr.failures, 0)",
    }),
  );
  const counts = (source: string) =>
    sql`count(*) filter (where list_contains(k.ways, ${source}))::int`;
  const query = sql`
    ${memberCtes(rules, from)},
    kept as materialized (select page_key, ways from member where kept and not removed),
    ${from && days ? sql`viewed as materialized (${viewedPagesSql(days, filtersBots(from))}),` : sql``}
    ruled as (select distinct page_key from ways
      where starts_with(way, 'rule: ') and not starts_with(way, 'rule: exclude_'))
    select count(*)::int as total,
      ${sql.join(
        schema.PAGE_GROUP_SOURCES.map((src) => sql`${counts(src)} as ${sql.raw(`"${src}"`)}`),
        sql`, `,
      )},
      (count(*) filter (where k.page_key in (select page_key from ruled)))::int as rule,
      ${from && days ? sql`(count(*) filter (where k.page_key in (select page_key from viewed)))::int` : sql`null::int`} as "withViews",
      ${sql.join(
        STATUS_KEYS.map(
          (st) => sql`(count(*) filter (where gs.status = ${st}))::int as ${sql.raw(`"g_${st}"`)}`,
        ),
        sql`, `,
      )},
      max(gs.day) as "asOf",
      (count(*) filter (where k.page_key in (select page_key from bing_results)))::int as "inResults",
      (count(*) filter (where k.page_key in (select page_key from bing_crawled)))::int as crawled,
      (count(*) filter (where k.page_key in (select page_key from bing_results)
        or k.page_key in (select page_key from bing_crawled)))::int as "bingKnown",
      (count(*) filter (where ${sitePart} = 'ok'))::int as "siteOk",
      (count(*) filter (where ${sitePart} = 'redirects'))::int as "siteRedirect",
      (count(*) filter (where ${sitePart} = 'not_found'))::int as "siteGone",
      (count(*) filter (where ${sitePart} = 'errors'))::int as "siteError",
      (count(*) filter (where ${sitePart} = 'blocked'))::int as "siteBlocked",
      (count(*) filter (where ${sitePart} = 'not_read'))::int as "siteNotRead"
    from kept k left join gsc_status gs on gs.page_key = k.page_key
    left join site_read sr on sr.page_key = k.page_key`;
  const tables = {
    ...memberTables(listed, rules),
    gsc_status: {
      columns: { page_key: "VARCHAR", status: "VARCHAR", day: "VARCHAR" },
      rows: statuses.map((x) => ({ page_key: x.pageKey, status: x.status, day: x.day })),
    },
    bing_results: keyTable(inResults),
    bing_crawled: keyTable(crawled),
    site_read: {
      columns: { page_key: "VARCHAR", status: "BIGINT", redirect: "BIGINT", failures: "BIGINT" },
      rows: siteRows.map((x) => ({
        page_key: x.k,
        status: x.status == null ? null : Number(x.status),
        redirect: x.redirect ? 1 : 0,
        failures: Number(x.failures),
      })),
    },
  } as const;
  type Row = Record<string, number | string | null>;
  const [row] = await (from
    ? // Every day: rule-matched pages are pages with traffic at any time.
      s.analytics.query<Row>(from.id, query, { tables })
    : s.analytics.queryTables<Row>(query, tables));
  const n = (k: string) => Number(row?.[k] ?? 0);
  const total = n("total");
  const withViews = row?.withViews == null ? null : Number(row.withViews);
  const byStatus = Object.fromEntries(STATUS_KEYS.map((st) => [st, n(`g_${st}`)])) as Record<
    (typeof STATUS_KEYS)[number],
    number
  >;
  const inspected = STATUS_KEYS.reduce((sum, st) => sum + byStatus[st], 0);
  if (gscIds.length)
    notes.push(
      "google counts each page once by page key, from Search Console's URL inspection (Google's newest answer per URL; Pragnatics inspects the pages it checks weekly, not every page): indexed when any of Google's URLs for it is indexed, notIndexed when inspected and none is, notInspected without an inspection.",
    );
  if (siteRows.length)
    notes.push(
      "site is Pragnatics' own read of each page (its sitemap pages, and old addresses with traffic), as last read: ok answered 2xx, redirects answered 3xx or led elsewhere, notFound 404 or 410, errors any other answer or a last read that failed (the site was down or slow), blocked robots.txt asks Pragnatics not to read it, notRead not read yet.",
    );
  if (bingIds.length)
    notes.push(
      "Bing has no index status per page. bing.inResults: the group's pages in Bing's weekly top 100 pages with impressions in the whole weeks of the range (bing.weeks); bing.crawled: pages with a last crawl date in Bing's page info (read weekly for the top pages only; not a range); bing.neither: the rest. inResults and crawled overlap.",
    );
  return {
    group: { id: g.id, name: g.name },
    range,
    pages: {
      total,
      bySource: Object.fromEntries(HEALTH_SOURCES.map((src) => [src, n(src)])) as Record<
        (typeof HEALTH_SOURCES)[number],
        number
      >,
    },
    views: withViews === null ? null : { withViews, withoutViews: total - withViews },
    google: gscIds.length
      ? {
          indexed: byStatus.indexed,
          notIndexed: inspected - byStatus.indexed,
          notInspected: total - inspected,
          byStatus,
          asOf: (row?.asOf as string | null) ?? null,
        }
      : null,
    bing: bingIds.length
      ? {
          inResults: n("inResults"),
          crawled: n("crawled"),
          neither: total - n("bingKnown"),
          weeks: bingWeeks,
        }
      : null,
    // Pragnatics' own site reader: each page's answer when it was last read.
    site: siteRows.length
      ? {
          ok: n("siteOk"),
          redirects: n("siteRedirect"),
          notFound: n("siteGone"),
          errors: n("siteError"),
          blocked: n("siteBlocked"),
          notRead: n("siteNotRead"),
        }
      : null,
    meta: {
      connector: from ? { connectorId: from.id, name: from.name } : null,
      range: days ? { start: range.start, end: range.end } : null,
      copy: null,
      notes,
    },
  };
}

const STATUS_KEYS = Object.keys(GSC_INDEX_STATUSES) as (keyof typeof GSC_INDEX_STATUSES)[];
