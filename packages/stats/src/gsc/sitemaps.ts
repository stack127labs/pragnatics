// The sitemaps submitted to Search Console, as Google last reported them.
import { sql } from "drizzle-orm";
import { type Db, GSC_NOTES, type GscQuery } from "./question.ts";
import { iso, resolve } from "./resolve.ts";

// ---------------------------------------------------------------------------
// Sitemaps and URL inspection (snapshots)
// ---------------------------------------------------------------------------

type GscSitemapRow = {
  path: string;
  day: string;
  type: string | null;
  isIndex: boolean | null;
  isPending: boolean | null;
  lastSubmitted: string | null;
  lastDownloaded: string | null;
  warnings: number | null;
  errors: number | null;
  contents: { type?: string; submitted?: number | string }[] | null;
  gone: boolean;
};

/** URLs a sitemap lists, every content type together (Google's submitted counts). */
const submittedUrls = (contents: GscSitemapRow["contents"]) =>
  Array.isArray(contents) ? contents.reduce((n, c) => n + (Number(c?.submitted) || 0), 0) : null;

/**
 * Sitemaps Google knows now, then the removed ones (gone, with the day they
 * went and their last known values). urls is the submitted count of every
 * content type together. totals.urls leaves index sitemaps out, so URLs are
 * not counted twice. Not a range: Google's newest answer.
 */
export async function gscSitemaps(db: Db, q: GscQuery) {
  const r = await resolve(db, q, [
    GSC_NOTES.snapshots,
    "submitted is the URL count per content type, urls all types together (as of Google's last read, lastDownloaded). Google's indexed count is always 0 now, so Pragnatics does not keep it. An index sitemap (isIndex) counts its sitemaps' URLs again, so totals.urls leaves index sitemaps out. gone: true with goneOn: Google stopped listing it that day (the other fields are its last known values).",
  ]);
  const columns = sql`path, day::text, type, is_index as "isIndex", is_pending as "isPending",
    last_submitted as "lastSubmitted", last_downloaded as "lastDownloaded",
    warnings::float8 as warnings, errors::float8 as errors, contents, gone`;
  const rows = await db.execute<GscSitemapRow>(sql`
    select ${columns} from gsc_sitemaps where connector_id = ${r.connector.id} order by path, day`);
  const byPath = new Map<string, GscSitemapRow[]>();
  for (const row of rows) byPath.set(row.path, [...(byPath.get(row.path) ?? []), row]);
  const sitemaps = [...byPath.values()].map((history) => {
    const newest = history.at(-1) as GscSitemapRow;
    const known = history.filter((h) => !h.gone).at(-1) ?? newest;
    return {
      ...known,
      day: newest.day,
      isIndex: known.isIndex === true,
      lastSubmitted: iso(known.lastSubmitted),
      lastDownloaded: iso(known.lastDownloaded),
      urls: submittedUrls(known.contents),
      gone: newest.gone,
      goneOn: newest.gone ? newest.day : null,
    };
  });
  sitemaps.sort((a, b) => Number(a.gone) - Number(b.gone) || (a.path < b.path ? -1 : 1));
  const now = sitemaps.filter((s) => !s.gone);
  const sum = (list: typeof now, f: (s: (typeof now)[number]) => number | null) =>
    list.reduce((n, s) => n + (f(s) ?? 0), 0);
  const changes = await db.execute(sql`
    select ${columns} from gsc_sitemaps
    where connector_id = ${r.connector.id} and day between ${r.from} and ${r.to}
    order by day desc, path limit ${r.limit}`);
  return {
    meta: r.meta,
    totals: {
      sitemaps: now.length,
      urls: sum(
        now.filter((s) => !s.isIndex),
        (s) => s.urls,
      ),
      indexUrls: sum(
        now.filter((s) => s.isIndex),
        (s) => s.urls,
      ),
      errors: sum(now, (s) => s.errors),
      warnings: sum(now, (s) => s.warnings),
      pending: now.filter((s) => s.isPending).length,
      removed: sitemaps.length - now.length,
    },
    sitemaps,
    changes: [...changes],
  };
}
