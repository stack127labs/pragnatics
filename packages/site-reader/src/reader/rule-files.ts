// The sitemap files a project knows: from its rules, its earlier reads and its search connectors, where each is read and when each is due.

import { DEFAULT_SITEMAP_REFRESH_HOURS, projectPageRules, sitemapRuleValue } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { normalFileUrl, siteOrigin } from "./addresses.ts";
import { HOUR } from "./limits.ts";
import type { Session } from "./session.ts";
import type { Db } from "./types.ts";

/** Sitemap files the project's Search Console and Bing connectors know (not gone). */
export async function connectorSitemaps(db: Db, projectId: string) {
  const rows = await db.execute<{ url: string }>(sql`
    select url from (
      select distinct on (s.connector_id, s.path) s.path as url, s.gone
      from gsc_sitemaps s join project_connectors pc on pc.connector_id = s.connector_id and pc.project_id = ${projectId}
      order by s.connector_id, s.path, s.day desc
    ) g where not g.gone
    union
    select url from (
      select distinct on (b.connector_id, b.url) b.url, b.gone
      from bing_sitemaps b join project_connectors pc on pc.connector_id = b.connector_id and pc.project_id = ${projectId}
      order by b.connector_id, b.url, b.day desc
    ) b where not b.gone`);
  return rows.map((r) => r.url);
}

/**
 * A sitemap rule's value as the URL to read (normalFileUrl): a full URL as
 * is, else a path on the site. A bare file name (`blog.xml`) is a file of
 * the site whose address ends with it, as the daily read matches it: the
 * first of `known` (files the reader has read, then the ones robots.txt
 * lists), else at the site's root.
 */
export function ruleFileUrl(value: string, origin: string, known: string[]) {
  const clean = sitemapRuleValue(value);
  if (/^https?:\/\//i.test(clean)) return normalFileUrl(clean);
  if (!clean.includes("/")) {
    const found = known.find((u) => u.endsWith(`/${clean}`));
    if (found) return normalFileUrl(found);
  }
  return normalFileUrl(`${origin}/${clean}`);
}

/**
 * The URL each sitemap rule value is read at, as readSitemapFiles works it
 * out from the files the reader knows (a bare file name only robots.txt
 * lists, and no read has met yet, is read at robots.txt's address but
 * keyed here at the site's root). Null when the project has no hostnames.
 */
export async function ruleFileUrls(
  db: Db,
  projectId: string,
  values: string[],
  origin?: string,
): Promise<Map<string, string> | null> {
  const site = origin ?? siteOrigin(await projectPageRules(db, projectId));
  if (!site) return null;
  const bare = values.some((v) => !sitemapRuleValue(v).includes("/"));
  const known = bare ? (await knownFiles(db, projectId)).map((k) => k.url) : [];
  return new Map(values.map((v) => [v, ruleFileUrl(v, site, known)]));
}

/**
 * Sitemap files the reader knows: the ones it has read that listed pages
 * (site_sitemap_files), then the ones it has recorded pages from (site_pages,
 * from before files were kept), then ones read with no pages, then files
 * whose last read failed (`failed`). So a file with no pages never comes
 * before one that lists pages.
 */
export async function knownFiles(db: Db, projectId: string) {
  const rows = await db.execute<{ f: string; rank: number }>(sql`
    select f, min(rank) as rank from (
      select url as f, case when status = 'failed' then 3 when pages > 0 then 0 else 2 end as rank
      from site_sitemap_files where project_id = ${projectId}
      union all
      select distinct f, 1 from site_pages s, unnest(s.sitemaps) f where s.project_id = ${projectId}
    ) x group by f order by min(rank), f limit 5000`);
  // In one spelling: an older read may have recorded a file in another
  // (`café.xml` unencoded), which a bare file name must still find.
  const known = new Map<string, boolean>();
  for (const r of rows) {
    const url = normalFileUrl(r.f);
    if (!known.has(url)) known.set(url, Number(r.rank) === 3);
  }
  return [...known].map(([url, failed]) => ({ url, failed }));
}

/** Each sitemap rule value (normalized) and its shortest refresh interval in hours (default 24). */
export async function ruleSchedules(db: Db, projectId: string) {
  const rules = await db.execute<{ value: string; refresh_hours: number | null }>(sql`
    select r.value, min(coalesce(r.refresh_hours, ${DEFAULT_SITEMAP_REFRESH_HOURS}))::int as refresh_hours
    from page_group_rules r join page_groups g on g.id = r.group_id
    where g.project_id = ${projectId} and r.kind = 'sitemap'
    group by r.value order by r.value`);
  const byValue = new Map<string, number>();
  for (const r of rules) {
    const value = sitemapRuleValue(r.value);
    const hours = r.refresh_hours ?? DEFAULT_SITEMAP_REFRESH_HOURS;
    const prev = byValue.get(value);
    if (prev === undefined || hours < prev) byValue.set(value, hours);
  }
  return [...byValue].map(([value, refreshHours]) => ({ value, refreshHours }));
}

/** Last attempt and last clean read timestamps (ms) of every recorded sitemap file of the project. */
export async function fileTimestamps(db: Db, projectId: string) {
  const rows = await db.execute<{
    url: string;
    last_attempt_at: string | null;
    last_ok_at: string | null;
  }>(sql`
    select url, last_attempt_at, last_ok_at from site_sitemap_files
    where project_id = ${projectId}`);
  return new Map(
    rows.map((r) => [
      normalFileUrl(r.url),
      {
        lastAttemptAt: r.last_attempt_at ? Date.parse(r.last_attempt_at) : null,
        lastOkAt: r.last_ok_at ? Date.parse(r.last_ok_at) : null,
      },
    ]),
  );
}

/**
 * Splits sitemap rules for the daily read into `later` (due now) and `deferred`
 * (rules with refresh_hours > 24 already read cleanly within their window).
 */
export async function scheduledRuleFiles(
  db: Db,
  projectId: string,
  origin: string,
  site: Session,
  at: Date,
): Promise<{ later: string[]; deferred: string[] }> {
  const schedules = await ruleSchedules(db, projectId);
  const slow = schedules.filter((s) => s.refreshHours > DEFAULT_SITEMAP_REFRESH_HOURS);
  const timestamps = slow.length ? await fileTimestamps(db, projectId) : new Map();
  const knownForSlow = slow.some((s) => !s.value.includes("/"))
    ? [
        ...(await knownFiles(db, projectId)).map((k) => k.url),
        ...site.robotsSitemaps().map(normalFileUrl),
      ]
    : [];
  const later: string[] = [];
  const deferred: string[] = [];
  for (const s of schedules) {
    if (s.refreshHours > DEFAULT_SITEMAP_REFRESH_HOURS) {
      const url = ruleFileUrl(s.value, origin, knownForSlow);
      const ts = timestamps.get(url);
      if (ts?.lastOkAt && at.getTime() - ts.lastOkAt < s.refreshHours * HOUR) {
        deferred.push(url);
        continue;
      }
    }
    later.push(s.value);
  }
  return { later, deferred };
}
