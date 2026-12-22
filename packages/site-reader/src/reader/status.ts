// What the reader knows about a project's site, for status commands and the API, with the crawl-delay note.
import { sql } from "drizzle-orm";
import { dueForReading } from "./page-read.ts";
import type { Db } from "./types.ts";

/** The quiet note for a site that asks for a long wait between requests, or null. */
export function crawlDelayNote(seconds: number | null | undefined) {
  if (!seconds || seconds <= 1) return null;
  const wait =
    seconds < 120
      ? `${Math.round(seconds)}-second`
      : seconds < 7200
        ? `${Math.round(seconds / 60)}-minute`
        : `${Math.round(seconds / 3600)}-hour`;
  return `This site asks for a ${wait} wait between requests, so pages are read slowly.`;
}

/** What the reader knows about a project's site, for status commands and the API. */
export async function siteStatus(db: Db, projectId: string, at = new Date()) {
  const [row] = await db.execute<{
    in_sitemap: number;
    read: number;
    waiting: number;
    failing: number;
    with_breadcrumbs: number;
    old_urls: number;
    redirects: number;
    blocked: number;
    sitemaps_read_at: string | null;
    /** A sitemap read that goes on over several days: when it goes on (the daily limit of files is reached). */
    sitemaps_paused_until: string | null;
    /** Sitemap files still to read in the read going on. */
    sitemap_files_queued: number | null;
    last_error: string | null;
    /** Seconds between requests the site asks for (robots.txt Crawl-delay). */
    crawl_delay: number | null;
    /** A quiet note for the app, such as "This site asks for a 30-second wait between requests, so pages are read slowly." */
    note: string | null;
    /** Sitemap files the site reader has read cleanly for this project, for the group picker. */
    sitemaps: { url: string; pages: number }[];
  }>(sql`
    select
      count(*) filter (where in_sitemap)::int as in_sitemap,
      count(*) filter (where in_sitemap and read_at is not null and read_failures = 0)::int as read,
      count(*) filter (where in_sitemap and ${dueForReading(at)})::int as waiting,
      count(*) filter (where read_failures > 0)::int as failing,
      count(*) filter (where breadcrumbs is not null)::int as with_breadcrumbs,
      count(*) filter (where not in_sitemap and read_at is not null)::int as old_urls,
      count(*) filter (where redirect_to is not null)::int as redirects,
      count(*) filter (where status = -1)::int as blocked,
      st.sitemaps_read_at, st.sitemap_progress ->> 'pausedUntil' as sitemaps_paused_until,
      jsonb_array_length(st.sitemap_progress -> 'queue') as sitemap_files_queued,
      st.last_error, st.crawl_delay, null as note, '[]'::jsonb as sitemaps
    from (select ${projectId}::uuid as project_id) p
    left join site_reader_state st on st.project_id = p.project_id
    left join site_pages s on s.project_id = p.project_id
    group by st.sitemaps_read_at, st.sitemap_progress, st.last_error, st.crawl_delay`);
  if (row) {
    row.note = crawlDelayNote(row.crawl_delay);
    const files = await db.execute<{ url: string; pages: number }>(sql`
      select url, pages::int as pages from site_sitemap_files
      where project_id = ${projectId} and status in ('ok', 'partial') and pages > 0 and gone_reads = 0
      order by url limit 200`);
    row.sitemaps = files.map((f) => ({ url: f.url, pages: Number(f.pages) }));
  }
  return row;
}
