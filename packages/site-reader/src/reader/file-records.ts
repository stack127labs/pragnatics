// How each sitemap file's read went: its record, the gone count, and saving them.
import type { Database } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { HOUR } from "./limits.ts";
import type { Db } from "./types.ts";

/**
 * How one sitemap file's read went (site_sitemap_files). `gone`: the file
 * answered 404 or 410, or listed no pages after listing some (a daily read
 * only): full daily reads in a row that found it so, this one included.
 */
export type FileRecord = {
  status: "ok" | "partial" | "failed";
  pages: number;
  error: string | null;
  gone?: number;
  /**
   * A bare-name rule's guess at the site's root that failed (5xx, no
   * answer): it holds back only the groups whose rules led to it, not the
   * whole read.
   */
  guess?: boolean;
};

/**
 * Full daily reads in a row a sitemap file must answer 404 or 410, or list no
 * pages after listing some, before it counts as gone (or empty) for good:
 * the groups whose rules lead to it then drop the pages it listed. A 5xx, a
 * timeout or no answer never counts, and any other answer starts the count
 * again. Until then the file is a failed read, and those groups keep their
 * pages.
 */
export const GONE_READS = 3;

/**
 * A file's gone count goes up at most once in this time, so reads asked for
 * again the same day (a re-count clears sitemaps_read_at, or a read whose
 * state couldn't be saved runs again) count as one day.
 */
const GONE_EVERY_MS = 20 * HOUR;

/** Whether a file's read lets its groups drop pages it no longer lists: read in full, or gone for good. */
export const readCleanly = (r: FileRecord | undefined) =>
  r?.status === "ok" || (r?.status === "failed" && (r.gone ?? 0) >= GONE_READS);

/** Why an index whose files aren't all read yet (a read that goes on in the next run) is partial. */
const NOT_YET = "not all its sitemap files are read yet";
/** Why an index that lists a file on another site is partial. */
export const LISTS_ELSEWHERE = "it lists a sitemap file on another site, which isn't read";

/**
 * These index files still have files to read: partial (unless they are
 * already partial or failed for another reason).
 */
export function markPending(records: Map<string, FileRecord>, pending: Iterable<string>) {
  for (const url of pending) {
    const r = records.get(url);
    if (r?.status === "ok") Object.assign(r, { status: "partial", error: NOT_YET });
  }
}

/**
 * What the walks of one read share: the files read (each fetched once,
 * however many indexes or rules lead to it) and how each went.
 */
export type Walked = { seen: Set<string>; records: Map<string, FileRecord> };

/**
 * Saves how each file's read went. A file read in full gets last_ok_at, so
 * it is fresh for a day. `final` (the end of a daily read, when it ended):
 * each file's gone_reads is set from this read (0 unless it was gone), and
 * gone_at when the count went up. Otherwise a file that answered (`ok` or
 * `partial`, also in a read on demand) starts its count again, and a failed
 * read leaves it as it is.
 */
export async function saveFileRecords(
  db: Pick<Database, "execute">,
  projectId: string,
  records: Map<string, FileRecord>,
  final: Date | null = null,
  when: Date | null = final,
) {
  // Longer addresses don't fit the key; such a file is read again when asked.
  const rows = [...records].filter(([url]) => url.length <= 2_000);
  const at = final?.toISOString() ?? null;
  const stampAt = when?.toISOString() ?? null;
  const stamp = stampAt ? sql`${stampAt}::timestamptz` : sql`now()`;
  for (let i = 0; i < rows.length; i += 1000)
    await db.execute(sql`
      insert into site_sitemap_files (project_id, url, status, pages, error, last_attempt_at, last_ok_at, gone_reads, gone_at)
      select ${projectId}, x.url, x.status, x.pages, x.error, ${stamp}, case when x.status = 'ok' then ${stamp} end,
        ${final ? sql`coalesce(x.gone, 0)` : sql`0`},
        case when ${final ? sql`coalesce(x.gone, 0) > 0` : sql`false`} then ${at}::timestamptz end
      from jsonb_to_recordset(${JSON.stringify(
        rows.slice(i, i + 1000).map(([url, r]) => ({ url, ...r })),
      )}::jsonb) as x(url text, status text, pages int, error text, gone int)
      on conflict (project_id, url) do update set status = excluded.status, pages = excluded.pages,
        error = excluded.error, last_attempt_at = excluded.last_attempt_at,
        last_ok_at = coalesce(excluded.last_ok_at, site_sitemap_files.last_ok_at),
        ${
          final
            ? sql`gone_reads = excluded.gone_reads,
        gone_at = case when excluded.gone_reads = 0 then null
          when excluded.gone_reads > site_sitemap_files.gone_reads then excluded.gone_at
          else site_sitemap_files.gone_at end`
            : sql`gone_reads = case when excluded.status = 'failed' then site_sitemap_files.gone_reads else 0 end,
        gone_at = case when excluded.status = 'failed' then site_sitemap_files.gone_at end`
        }`);
}

/**
 * Files a read on demand found answering (`ok` or `partial`) no longer count
 * as gone in a daily read under way either: their count leaves its saved
 * progress (`files`). Else that read's last save would put back the count
 * this read set back to 0 (saveFileRecords), and its groups would drop the
 * pages of a file that answers. The daily read still has the file as
 * failed, so its groups are held back this time.
 */
export async function answeredSince(
  db: Pick<Database, "execute">,
  projectId: string,
  records: Map<string, FileRecord>,
) {
  const urls = [...records].filter(([, r]) => r.status !== "failed").map(([url]) => url);
  if (!urls.length) return;
  const list = sql`array(select jsonb_array_elements_text(${JSON.stringify(urls)}::jsonb))`;
  const counted = sql`k = any(${list}) and v ? 'gone'`;
  await db.execute(sql`
    update site_reader_state set sitemap_progress = jsonb_set(sitemap_progress, '{files}', (
      select jsonb_object_agg(k, case when ${counted} then (v - 'gone') || case
          when (v->>'gone')::int >= ${GONE_READS}
          then jsonb_build_object('error', ${"it counted as gone, but a read on demand found it since"}::text)
          else '{}'::jsonb end
        else v end)
      from jsonb_each(sitemap_progress->'files') e(k, v)))
    where project_id = ${projectId} and jsonb_typeof(sitemap_progress->'files') = 'object'
      and exists (select 1 from jsonb_each(sitemap_progress->'files') e(k, v) where ${counted})`);
}

/** Whether a sitemap file listed pages before: its last read, or pages still on the list from it. */
export async function hadPages(db: Db, projectId: string, url: string) {
  const [row] = await db.execute<{ had: boolean }>(sql`
    select exists (select 1 from site_sitemap_files where project_id = ${projectId} and url = ${url} and pages > 0)
      or exists (select 1 from site_pages where project_id = ${projectId} and in_sitemap and ${url} = any(sitemaps)) as had`);
  return Boolean(row?.had);
}

/**
 * Full daily reads in a row that found the file gone, this one included:
 * site_sitemap_files.gone_reads plus this read, unless the count already
 * went up less than GONE_EVERY_MS ago (gone_at), so it counts once a day.
 */
export async function goneReads(db: Db, projectId: string, url: string, now: Date) {
  const [row] = await db.execute<{ n: number; at: number | null }>(sql`
    select gone_reads as n, (extract(epoch from gone_at) * 1000)::float8 as at
    from site_sitemap_files where project_id = ${projectId} and url = ${url}`);
  const n = row?.n ?? 0;
  const recent = row?.at != null && now.getTime() - Number(row.at) < GONE_EVERY_MS;
  return n > 0 && recent ? n : n + 1;
}
