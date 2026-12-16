import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { AnalyticsEngine } from "@pragnatics/analytics";
import { type Database, isAnalytics, sql } from "@pragnatics/db";
import { etagOfBuffer } from "./compress.ts";

export interface CachedJson {
  json: Buffer;
  br?: Buffer;
  gz?: Buffer;
  etag: string;
  bytes: number;
}

const MAX_ENTRIES = 500;
const MAX_BYTES = 24 * 1024 * 1024;

/** Paths under `/api/projects/:project/...` whose GET answers are pure reads of project data. */
const CACHEABLE_PROJECT_SUFFIX =
  /^\/(stats\/(overview|over-time|top|detail|events\/properties|key-events)|capabilities|cards\/(glance|groups|indexing|links|backlinks)|groups|gsc\/(totals|over-time|queries|query|pages|page|countries|devices|appearance|branded|sitemaps|inspection|inspection\/summary)|bing\/(totals|terms|term|pages|page|positions|crawl|crawl\/pages|sitemaps|issues|backlinks)|ads\/(totals|over-time|pages|page)|github\/[a-z-]+|sitemaps)$/;

export function isCacheableProjectPath(pathname: string, projectId: string): boolean {
  const prefix = `/api/projects/${projectId}`;
  if (!pathname.startsWith(prefix)) return false;
  return CACHEABLE_PROJECT_SUFFIX.test(pathname.slice(prefix.length));
}

function canonicalQuery(searchParams: URLSearchParams): string {
  if (![...searchParams.keys()].length) return "";
  const entries = [...searchParams.entries()].sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
  );
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

async function fileStamp(path: string): Promise<string> {
  const s = await stat(path, { bigint: true }).catch(() => null);
  return s ? `${s.ino}:${s.mtimeNs}:${s.size}` : "0";
}

/**
 * Version-validated LRU response cache + single-flight deduplicator for
 * read-only project API endpoints.
 *
 * Every request validates a live, lightweight project version key (single-flighted
 * across concurrent requests on the same dashboard load), so HTTP writes, syncs
 * and counting copy refreshes show at once. The check runs on every request, so
 * it must stay far cheaper than the answers: index lookups only, never a count
 * of a table that grows with the site (its pages, links, pageviews or events).
 * What it leaves out, the site reader's progress between two finished sitemap
 * reads, shows within a minute: a version never lasts longer (minuteBucket).
 */
export class ApiResponseCache {
  private entries = new Map<string, CachedJson>();
  private totalBytes = 0;
  private epochs = new Map<string, number>();
  private globalEpoch = 0;
  private inflight = new Map<string, Promise<CachedJson>>();
  private inflightVersions = new Map<string, Promise<string>>();

  constructor(
    private db: Database,
    private analytics: AnalyticsEngine,
  ) {}

  /** Invalidates cached answers for one project immediately after a write route. */
  bumpProject(projectId: string) {
    this.epochs.set(projectId, (this.epochs.get(projectId) ?? 0) + 1);
    // A check that started before the write must not answer requests after it.
    this.inflightVersions.delete(projectId);
  }

  /** Invalidates cached answers across all projects (global mutations). */
  bumpAll() {
    this.globalEpoch++;
    this.inflightVersions.clear();
  }

  /** Live version fingerprint for one project (single-flighted across concurrent calls). */
  async versionOf(projectId: string): Promise<string> {
    const running = this.inflightVersions.get(projectId);
    if (running) return running;
    const load = this.computeVersion(projectId);
    this.inflightVersions.set(projectId, load);
    try {
      return await load;
    } finally {
      if (this.inflightVersions.get(projectId) === load) this.inflightVersions.delete(projectId);
    }
  }

  private async computeVersion(projectId: string): Promise<string> {
    const epoch = `${this.globalEpoch}:${this.epochs.get(projectId) ?? 0}`;
    const [row] = await this.db.execute<{
      p_sig: string | null;
      c_sig: string | null;
      dirty: number;
      g_sig: string | null;
      s_sig: string | null;
      r_sig: string | null;
      d_sig: string | null;
      analytics_ids: string[] | null;
    }>(sql`
      with pc as (
        select c.id, c.type, c.status, c.updated_at, c.raw_kept_from, pc.is_primary
        from project_connectors pc
        join connectors c on c.id = pc.connector_id
        where pc.project_id = ${projectId}
      )
      select
        (select p.name || '|' || p.time_zone || '|' || p.week_start || '|' || coalesce(p.raw_keep_months::text, '') || '|' || coalesce(array_to_string(p.breadcrumb_levels, ','), '')
          from projects p where p.id = ${projectId}) as p_sig,
        (select string_agg(id::text || ':' || status || ':' || is_primary::text || ':' || extract(epoch from updated_at)::text || ':' || coalesce(raw_kept_from::text, ''), ',' order by id)
          from pc) as c_sig,
        (select count(*)::int from analytics_dirty where connector_id in (select id from pc)) as dirty,
        (select (select count(*)::text || ':' || coalesce(max(created_at)::text, '') from page_groups where project_id = ${projectId})
          || '|' || (select count(*)::text from page_group_rules r join page_groups g on g.id = r.group_id where g.project_id = ${projectId})
          || '|' || (select count(*)::text from page_group_pages gp join page_groups g on g.id = gp.group_id where g.project_id = ${projectId})) as g_sig,
        (select coalesce(sitemaps_read_at::text, '') from site_reader_state where project_id = ${projectId}) as s_sig,
        (select count(*)::text || ':' || coalesce(max(finished_at)::text, '') from sync_runs where connector_id in (select id from pc)) as r_sig,
        -- Per connector, so each max is one step in (connector_id, time); bots too
        -- (a tag may keep them).
        coalesce((select string_agg(concat_ws(':',
            (select max(p.viewed_at) from pageviews p where p.connector_id = pc.id),
            (select max(e.occurred_at) from events e where e.connector_id = pc.id)), ',' order by pc.id)
          from pc where pc.type = 'pragnatics'), '')
          || '|' || coalesce((select count(*)::text || ':' || max(read_at)::text from gsc_day_state where connector_id in (select id from pc where type = 'gsc')), '')
          || '|' || coalesce((select count(*)::text || ':' || max(read_at)::text from ad_day_state where connector_id in (select id from pc where type not in ('umami', 'pragnatics', 'ga4', 'gsc', 'bing', 'github'))), '')
          || '|' || coalesce((select max(day)::text || ':' || count(*)::text from bing_daily where connector_id in (select id from pc where type = 'bing')), '')
          || '|' || coalesce((select max(week)::text || ':' || count(*)::text from bing_pages where connector_id in (select id from pc where type = 'bing')), '')
          || '|' || coalesce((select max(day)::text || ':' || count(*)::text from bing_backlinks where connector_id in (select id from pc where type = 'bing')), '')
          || '|' || coalesce((select max(day)::text || ':' || count(*)::text from gsc_url_inspection where connector_id in (select id from pc where type = 'gsc')), '')
          || '|' || coalesce((select max(date)::text || ':' || count(*)::text from gsc_daily where connector_id in (select id from pc where type = 'gsc')), '')
          || '|' || coalesce((select max(date)::text || ':' || count(*)::text from ad_daily where connector_id in (select id from pc where type not in ('umami', 'pragnatics', 'ga4', 'gsc', 'bing', 'github'))), '')
          || '|' || coalesce((select max(day)::text || ':' || count(*)::text from github_repo_daily where connector_id in (select id from pc where type = 'github')), '') as d_sig,
        (select array_agg(id::text order by id) from pc where type in ('umami', 'pragnatics', 'ga4')) as analytics_ids
    `);
    const ids = row?.analytics_ids ?? [];
    const copyStamps = await Promise.all(
      ids.map(async (id) => {
        const folder = join(this.analytics.dir, id.toLowerCase());
        const [p, m] = await Promise.all([
          fileStamp(join(folder, "profile.json")),
          fileStamp(join(folder, "manifest.json")),
        ]);
        return `${id}=${p}/${m}`;
      }),
    );
    // Minute bucket ensures relative ranges/incomplete-hour flags stay current at minute boundaries.
    const minuteBucket = Math.floor(Date.now() / 60_000);
    return [
      epoch,
      minuteBucket,
      row?.p_sig ?? "",
      row?.c_sig ?? "",
      row?.dirty ?? 0,
      row?.g_sig ?? "",
      row?.s_sig ?? "",
      row?.r_sig ?? "",
      row?.d_sig ?? "",
      copyStamps.join(";"),
    ].join("#");
  }

  /** Gets a cached response or runs `compute` with single-flight coalescing. */
  async getOrCompute(
    projectId: string,
    pathname: string,
    searchParams: URLSearchParams,
    compute: () => Promise<unknown>,
  ): Promise<{ entry: CachedJson; hit: boolean }> {
    const version = await this.versionOf(projectId);
    const key = `${projectId}\n${version}\n${pathname}?${canonicalQuery(searchParams)}`;
    const existing = this.entries.get(key);
    if (existing) {
      // Refresh LRU order.
      this.entries.delete(key);
      this.entries.set(key, existing);
      return { entry: existing, hit: true };
    }
    const running = this.inflight.get(key);
    if (running) {
      return { entry: await running, hit: true };
    }
    const task = (async (): Promise<CachedJson> => {
      const value = await compute();
      const json = Buffer.from(JSON.stringify(value), "utf8");
      const entry: CachedJson = {
        json,
        etag: etagOfBuffer(json),
        bytes: json.length,
      };
      this.set(key, entry);
      return entry;
    })();
    this.inflight.set(key, task);
    try {
      return { entry: await task, hit: false };
    } finally {
      if (this.inflight.get(key) === task) this.inflight.delete(key);
    }
  }

  private set(key: string, entry: CachedJson) {
    if (entry.bytes > MAX_BYTES / 4) return;
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.entries.delete(key);
    }
    while (this.entries.size >= MAX_ENTRIES || this.totalBytes + entry.bytes > MAX_BYTES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      const dropped = this.entries.get(oldest);
      this.entries.delete(oldest);
      if (dropped) this.totalBytes -= dropped.bytes;
    }
    this.entries.set(key, entry);
    this.totalBytes += entry.bytes;
  }
}

export { isAnalytics };
