// Reading single pages: which are due, old URLs with traffic, and a page's status, redirect, breadcrumbs and internal links.

import { type Database, holdPageRules } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { MAX_PAGE_LINKS, parseBreadcrumbs, parseLinks } from "../parse.ts";
import { bareHost, keyFor } from "./addresses.ts";
import { MAX_PAGE_BYTES, OLD_URL_BATCH } from "./limits.ts";
import { type Get, NOT_NOW } from "./session.ts";
import type { Db, Settings } from "./types.ts";

/** Failed reads are tried again a day, 3 days, then every week after the last try. */
const retryAfter = sql`(case least(read_failures, 3) when 1 then interval '1 day'
  when 2 then interval '3 days' else interval '7 days' end)`;

/**
 * Whether a page is due to be read at `at`: never read; changed since its
 * last read (its sitemap's last-changed date); a failed read whose wait is
 * over; read before links were kept (links_read_at is null: read once more,
 * the first full pass for internal links); or no last-changed date and read
 * 27 to 33 days ago (spread by page, so a big site's pages don't all come due
 * on one day).
 */
export function dueForReading(at: Date) {
  const time = at.toISOString();
  return sql`(read_at is null
    or (read_failures = 0 and links_read_at is null)
    or (read_failures = 0 and lastmod is not null and lastmod > read_at)
    or (read_failures > 0 and read_at + ${retryAfter} <= ${time}::timestamptz)
    or (read_failures = 0 and lastmod is null and read_at + interval '27 days'
      + (abs(hashtext(page_key)) % 145) * interval '1 hour' <= ${time}::timestamptz))`;
}

/**
 * Old URLs to check: page keys with traffic in the primary analytics
 * connector (single pageviews, or daily page totals), most visited first,
 * on the site's hostnames, not in the sitemap and not checked yet (or a
 * failed check that is due again).
 */
export async function oldUrls(
  db: Db,
  projectId: string,
  rules: Settings,
  connectorId: string,
  at: Date,
) {
  const hosts = [
    ...new Set(rules.hostnames.flatMap((h) => [bareHost(h), `www.${bareHost(h)}`])),
  ].filter((h) => h !== "www.");
  const rows = await db.execute<{ page_key: string }>(sql`
    with traffic as (
      select page_key, count(*)::float8 as n from pageviews
      where connector_id = ${connectorId} group by page_key
      union all
      select page_key, sum(coalesce(pageviews, visits, 1))::float8 from totals_breakdowns
      where connector_id = ${connectorId} and kind = 'page' and page_key is not null group by page_key
    )
    select t.page_key from traffic t
    where (left(t.page_key, 1) = '/'
        or regexp_replace(lower(split_part(split_part(t.page_key, '/', 1), '?', 1)), ':[0-9]+$', '')
          in (select jsonb_array_elements_text(${JSON.stringify(hosts)}::jsonb)))
      and not exists (select 1 from site_pages s where s.project_id = ${projectId} and s.page_key = t.page_key
        and (s.in_sitemap or s.read_failures = 0 or s.read_at + ${retryAfter} > ${at.toISOString()}::timestamptz))
    group by t.page_key order by sum(t.n) desc, t.page_key limit ${OLD_URL_BATCH}`);
  return rows.map((r) => r.page_key);
}

/**
 * Whether the connector still has traffic on this page key (pageviews, or
 * daily page totals), as oldUrls found it. Old URLs are written only while
 * it does, so a key a re-count moved meanwhile is never stored again.
 */
function hasTraffic(connectorId: string, pageKey: string) {
  return sql`(exists (select 1 from pageviews where connector_id = ${connectorId} and page_key = ${pageKey})
    or exists (select 1 from totals_breakdowns
      where connector_id = ${connectorId} and kind = 'page' and page_key = ${pageKey}))`;
}

/** An old URL the reader can't make an address for: recorded, so it isn't looked at again. */
export async function skipOldUrl(
  db: Db,
  projectId: string,
  settings: Settings,
  connectorId: string,
  pageKey: string,
  now: () => Date,
) {
  await db.transaction(async (tx) => {
    await holdPageRules(tx, projectId, settings);
    await tx.execute(sql`
      insert into site_pages (project_id, page_key, url, read_at)
      select ${projectId}, ${pageKey}, ${pageKey}, ${now().toISOString()}::timestamptz
      where ${hasTraffic(connectorId, pageKey)}
      on conflict (project_id, page_key) do update set read_at = excluded.read_at, read_failures = 0`);
  });
}

/**
 * Reads one page: its HTTP status, where it redirects, and its breadcrumbs.
 * Sitemap pages follow redirects; old URLs (`oldUrlsOf`: the pageviews'
 * connector they come from) record the redirect target. A read that fails
 * (no answer, a server error, 429) keeps what an earlier read found and
 * counts a failure, so the page is tried again later (dueForReading). False
 * when the site's wait goes past the deadline, so nothing was asked.
 */
export async function readPage(
  db: Db,
  projectId: string,
  settings: Settings,
  page: { page_key: string; url: string },
  get: Get,
  now: () => Date,
  oldUrlsOf?: string,
) {
  const follow = oldUrlsOf === undefined;
  let breadcrumbs: string[] | null = null;
  let redirectTo: string | null = null;
  /** Links to the site's own pages (page keys); none for a redirect or an error. */
  let links: PageLinkKeys = { keys: [], leftOut: 0 };
  const response = await get(page.url, follow, MAX_PAGE_BYTES);
  if (response?.status === NOT_NOW) return false;
  // -1: robots.txt asks Pragnatics not to read it.
  const status = response?.status ?? null;
  const failed = status === null || status >= 500 || status === 429;
  if (response && !failed) {
    // Followed redirects end on another page; others report where they point.
    const target =
      response.finalUrl !== page.url
        ? response.finalUrl
        : response.status >= 300 && response.status < 400
          ? response.location
          : null;
    if (target) {
      const key = keyFor(target, settings);
      if (key && key !== page.page_key) redirectTo = key;
    }
    if (response.body) breadcrumbs = parseBreadcrumbs(response.body);
    // The page's own links: only when it answered itself (2xx, no redirect
    // followed), so a redirect target's links are never this page's.
    if (response.body && !target && response.status >= 200 && response.status < 300)
      links = linkKeys(response.body, response.finalUrl, settings, page.page_key);
  }
  const crumbs = breadcrumbs
    ? `{${breadcrumbs.map((b) => `"${b.replace(/["\\]/g, "\\$&")}"`).join(",")}}`
    : null;
  const at = now().toISOString();
  await db.transaction(async (tx) => {
    await holdPageRules(tx, projectId, settings);
    // The key was read a moment ago from site pages or pageviews: written
    // only while it is still there, so a key a re-count moved meanwhile is
    // never stored again (the next read finds the new one).
    if (oldUrlsOf === undefined)
      await tx.execute(sql`
        update site_pages set read_at = ${at}::timestamptz,
          ${
            failed
              ? sql`read_failures = read_failures + 1, status = coalesce(status, ${status})`
              : sql`read_failures = 0, status = ${status},
          breadcrumbs = coalesce(${crumbs}::text[], breadcrumbs), redirect_to = ${redirectTo}`
          }
        where project_id = ${projectId} and page_key = ${page.page_key}`);
    else
      await tx.execute(sql`
        insert into site_pages (project_id, page_key, url, read_at, status, breadcrumbs, redirect_to, read_failures)
        select ${projectId}, ${page.page_key}, ${page.url}, ${at}::timestamptz, ${status}, ${crumbs}::text[], ${redirectTo}, ${failed ? 1 : 0}
        where ${hasTraffic(oldUrlsOf, page.page_key)}
        on conflict (project_id, page_key) do update set read_at = excluded.read_at,
          ${
            failed
              ? sql`read_failures = site_pages.read_failures + 1,
          status = coalesce(site_pages.status, excluded.status)`
              : sql`read_failures = 0, status = excluded.status,
          breadcrumbs = coalesce(excluded.breadcrumbs, site_pages.breadcrumbs), redirect_to = excluded.redirect_to`
          }`);
    // A read that answered replaces the page's links (none for a redirect or an
    // error); a failed read keeps what an earlier read found. Only for a row
    // written just now (an old URL is written only while it has traffic).
    if (!failed) await saveLinks(tx, projectId, page.page_key, links, at);
  });
  return true;
}

/** A page's links to the site's own pages to save, and how many it had that can't be. */
export interface PageLinkKeys {
  keys: string[];
  /** Internal links found but not kept: a key too long (LINK_KEY_BYTES), or past MAX_PAGE_LINKS. */
  leftOut: number;
}

/**
 * The longest page key kept in site_links, in bytes: both keys of a link and
 * the project ID go in one index entry, which Postgres caps at 2,704 bytes.
 * A longer key (a page key is a whole address's path and query) is left out
 * and counted, never written (that would fail the page's whole read).
 */
export const LINK_KEY_BYTES = 1000;

const tooLong = (key: string) => Buffer.byteLength(key, "utf8") > LINK_KEY_BYTES;

/**
 * The page keys a page links to on the site's own hostnames (keyFor: other
 * sites have none), each once, without the page itself: the first
 * MAX_PAGE_LINKS of them that fit an index (LINK_KEY_BYTES). The rest are
 * counted in `leftOut`, and so are all of them when the page's own key is too
 * long to keep.
 */
export function linkKeys(
  html: string,
  pageUrl: string,
  settings: Settings,
  self: string,
): PageLinkKeys {
  const internal = new Set<string>();
  for (const url of parseLinks(html, pageUrl)) {
    const key = keyFor(url, settings);
    if (key && key !== self) internal.add(key);
  }
  if (tooLong(self)) return { keys: [], leftOut: internal.size };
  const keys: string[] = [];
  let leftOut = 0;
  for (const key of internal)
    if (keys.length >= MAX_PAGE_LINKS || tooLong(key)) leftOut++;
    else keys.push(key);
  return { keys, leftOut };
}

/**
 * Replaces a page's links (site_links) and marks them saved, with how many
 * were left out, when its row was read at `at`. The links are written in a
 * savepoint: if writing them fails, the page's read still counts, its old
 * links go and every link it has is counted as left out (coverage says links
 * are incomplete), so one bad link never stops a run or blocks the page.
 */
async function saveLinks(
  tx: Pick<Database, "execute" | "transaction">,
  projectId: string,
  pageKey: string,
  links: PageLinkKeys,
  at: string,
) {
  const [row] = await tx.execute<{ n: number }>(sql`
    update site_pages set links_read_at = ${at}::timestamptz, links_left_out = ${links.leftOut}
    where project_id = ${projectId} and page_key = ${pageKey} and read_at = ${at}::timestamptz
    returning 1 as n`);
  if (!row) return;
  const clear = sql`delete from site_links where project_id = ${projectId} and from_key = ${pageKey}`;
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(clear);
      if (links.keys.length)
        await sp.execute(sql`
          insert into site_links (project_id, from_key, to_key)
          select ${projectId}::uuid, ${pageKey}, k
          from jsonb_array_elements_text(${JSON.stringify(links.keys)}::jsonb) as k
          on conflict do nothing`);
    });
  } catch {
    await tx.execute(clear);
    await tx.execute(sql`
      update site_pages set links_left_out = ${links.keys.length + links.leftOut}
      where project_id = ${projectId} and page_key = ${pageKey}`);
  }
}
