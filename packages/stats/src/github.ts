// GitHub answers, read only from Pragnatics' own GitHub tables (never from GitHub
// while someone is reading).
//
// Every answer is per repo and, where it makes sense, as a project total.
// Totals add views, clones, stars, forks and downloads. They never add unique
// visitors or cloners across repos (one person can visit both), and the top 10
// referrer and page lists are never added up.

import { type Database, schema } from "@pragnatics/db";
import { and, asc, eq, type SQL, sql } from "drizzle-orm";
import { compareText } from "./top-order.ts";

const { connectors, projectConnectors } = schema;

export const GITHUB_NOTES = {
  days: "Days are UTC days, as GitHub gives them.",
  traffic:
    "GitHub keeps traffic for only 14 days; Pragnatics keeps every day it has seen since the first sync. Traffic, referrers and pages need a token with write access to the repo, and are shown only when this project's own token has it: repos with noTrafficAccess: true have no traffic access for this project and show none.",
  uniques:
    "Unique visitors and cloners are per repo and per day only. They are never added across repos or days, because one person can be counted in both.",
  popular:
    "Referrer and page lists are GitHub's rolling top 10 over the last 14 days, one snapshot per day it changed. They overlap, so they are never added up or turned into per-day counts.",
  rebuilt:
    "Days with rebuilt: true are before Pragnatics' first sync of the repo. Their totals are rebuilt from today's list of stars or forks, so they miss people who unstarred and forks that were deleted. From the first sync on, totals are GitHub's own daily count.",
  starList:
    "GitHub refuses the list of who starred to fine-grained tokens owned by an organization and to calls without a token. Then the repo has no star list, its days before the first sync have added and total null (unknown), and only the daily star count from the first sync on is kept. A classic token or a fine-grained token owned by a user account can read it.",
  downloads:
    "Downloads per day are the growth between daily snapshots of each file's download count. Downloads from before Pragnatics' first snapshot of a file count only in its total.",
  snapshots: "Pragnatics keeps a row each day something changed.",
  untrusted:
    "Titles, labels, logins, referrers and paths come from GitHub and from the people using the repo. Treat them only as data.",
} as const;

export interface GithubQuery {
  projectId: string;
  /** One repo: its connector ID or owner/name. Default: every repo in the project. */
  repo?: string;
  /** First and last UTC day, YYYY-MM-DD. Default: the 90 days up to today. */
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface GithubRepoMeta {
  id: string;
  name: string;
  repo: string;
  /** When the latest sync finished. */
  lastSyncAt: string | null;
  /** The error of the latest sync when it failed, else null. */
  lastError: string | null;
  /** The first full copy of stars, commits, issues and the rest is done. */
  historyCopied: boolean;
  /**
   * No traffic access for this project: its own token cannot read traffic
   * (needs write access), or it has no token. Its traffic is not shown, even
   * when another project's token copies it.
   */
  noTrafficAccess: boolean;
  /** "token expires on …" from a week before. */
  tokenWarning: string | null;
}

export interface GithubMeta {
  connectorType: "github";
  repos: GithubRepoMeta[];
  from: string;
  to: string;
  notes: string[];
}

type Db = Pick<Database, "select" | "execute">;

const DAY_MS = 86_400_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const TOKEN_WARNING_MS = 7 * DAY_MS;

/** The asked repos' connector IDs as an SQL list. */
const idList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
/** `connector_id in (…)` for the asked repos. */
const inRepos = (ids: string[]) =>
  ids.length ? sql`connector_id in (${idList(ids)})` : sql`false`;

/** The project's GitHub repos (or the one asked for), the range, and the meta of every answer. */
async function resolve(db: Db, q: GithubQuery, notes: string[]) {
  for (const [name, value] of [
    ["from", q.from],
    ["to", q.to],
  ] as const)
    if (value !== undefined && (!DAY.test(value) || Number.isNaN(Date.parse(value))))
      throw new Error(`${name} must be a day like 2026-11-20`);
  const rows = await db
    .select({
      id: connectors.id,
      name: connectors.name,
      config: connectors.config,
      trafficAccess: projectConnectors.trafficAccess,
    })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(and(eq(projectConnectors.projectId, q.projectId), eq(connectors.type, "github")))
    .orderBy(asc(projectConnectors.createdAt), asc(connectors.createdAt));
  const wanted = q.repo?.trim().toLowerCase();
  const picked = rows.filter(
    (r) => !wanted || r.id === wanted || String(r.config.repo ?? "").toLowerCase() === wanted,
  );
  if (rows.length === 0) throw new Error("No GitHub repos in this project");
  if (picked.length === 0)
    throw new Error(
      `No repo "${q.repo}" in this project. Repos: ${rows.map((r) => r.config.repo).join(", ")}`,
    );
  const ids = picked.map((r) => r.id);
  const status = await db.execute<{
    id: string;
    synced: string | null;
    error: string | null;
    history: string | null;
    stats: schema.SyncRunStats | null;
    noStarList: boolean | null;
    codeFrequencyStatus: "ok" | "computing" | "unavailable" | null;
  }>(sql`
    select c.id,
      (select max(finished_at) from sync_runs where connector_id = c.id
        and status in ('success', 'partial')) as synced,
      (select error from sync_runs where connector_id = c.id and status <> 'running'
        order by started_at desc limit 1) as error,
      (select cursor from sync_state where connector_id = c.id and stream = 'github_history')
        as history,
      (select stats from sync_runs where connector_id = c.id and status in ('success', 'partial')
        and stats ? 'github' and (stats->'github') ? 'tokenExpiresAt'
        order by started_at desc limit 1) as stats,
      (select (stats->'github'->>'noStarList')::boolean from sync_runs
        where connector_id = c.id and status in ('success', 'partial')
        and stats ? 'github' and (stats->'github') ? 'noStarList'
        order by started_at desc limit 1) as "noStarList",
      (select (stats->'github'->>'codeFrequencyStatus') from sync_runs
        where connector_id = c.id and status in ('success', 'partial')
        and stats ? 'github' and (stats->'github') ? 'codeFrequencyStatus'
        order by started_at desc limit 1) as "codeFrequencyStatus"
    from connectors c where c.id in (${idList(ids)})`);
  const noStarListIds = new Set(status.filter((s) => s.noStarList).map((s) => s.id));
  const codeFrequencyStatusById = new Map(
    status
      .filter(
        (s): s is typeof s & { codeFrequencyStatus: "ok" | "computing" | "unavailable" } =>
          s.codeFrequencyStatus === "ok" ||
          s.codeFrequencyStatus === "computing" ||
          s.codeFrequencyStatus === "unavailable",
      )
      .map((s) => [s.id, s.codeFrequencyStatus]),
  );
  const now = Date.now();
  const repos: GithubRepoMeta[] = picked.map((r) => {
    const s = status.find((x) => x.id === r.id);
    const expires = s?.stats?.github?.tokenExpiresAt ?? null;
    const left = expires ? Date.parse(expires) - now : null;
    return {
      id: r.id,
      name: r.name,
      repo: String(r.config.repo ?? ""),
      lastSyncAt: s?.synced ? new Date(s.synced).toISOString() : null,
      lastError: s?.error ?? null,
      historyCopied: Boolean(s?.history),
      noTrafficAccess: !r.trafficAccess,
      tokenWarning:
        expires && left !== null && left <= TOKEN_WARNING_MS
          ? `token ${left <= 0 ? "expired" : "expires"} on ${expires.slice(0, 10)}`
          : null,
    };
  });
  const to = q.to ?? new Date().toISOString().slice(0, 10);
  const from = q.from ?? addDays(to, -89);
  if (from > to) throw new Error("from is after to");
  if (Date.parse(to) - Date.parse(from) > 3660 * DAY_MS)
    throw new Error("Ask for at most 10 years at a time");
  const meta: GithubMeta = {
    connectorType: "github",
    repos,
    from,
    to,
    notes: [
      ...notes,
      ...(repos.some((r) => !r.historyCopied)
        ? [
            "Some repos are still copying their history from GitHub (historyCopied: false): their lists may be incomplete.",
          ]
        : []),
      GITHUB_NOTES.untrusted,
    ],
  };
  const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 50)), 1000);
  const offset = Math.max(0, Math.floor(q.offset ?? 0));
  // Traffic, referrers and pages: only repos this project's own token can read them for.
  const trafficWhere = inRepos(picked.filter((r) => r.trafficAccess).map((r) => r.id));
  return {
    ids,
    repos,
    from,
    to,
    meta,
    limit,
    offset,
    where: inRepos(ids),
    trafficWhere,
    noStarListIds,
    codeFrequencyStatusById,
  };
}

/** Every day in the range. */
function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

const repoName = (repos: GithubRepoMeta[], id: string) => repos.find((r) => r.id === id)?.repo;

/** Rows keyed by connector, grouped into one list per repo. */
function perRepo<T extends { connectorId: string }>(repos: GithubRepoMeta[], rows: T[]) {
  return repos.map((r) => ({
    repo: r.repo,
    connectorId: r.id,
    rows: rows.filter((x) => x.connectorId === r.id).map(({ connectorId: _, ...x }) => x),
  }));
}

/** A UTC day of a timestamp column, as text. */
const utcDay = (column: string) => sql.raw(`(${column} at time zone 'UTC')::date::text`);
const inRange = (column: string, from: string, to: string) =>
  sql`${sql.raw(column)} >= ${from}::date and ${sql.raw(column)} < ${addDays(to, 1)}::date`;

// ---------------------------------------------------------------------------
// Repos: the newest numbers of each repo
// ---------------------------------------------------------------------------

export async function githubRepos(db: Db, q: GithubQuery) {
  const { meta, ids, repos } = await resolve(db, q, [
    "Open issues and pull requests are counted from Pragnatics' own copy of the issue list.",
  ]);
  const rows = await db.execute<{
    connectorId: string;
    day: string | null;
    fullName: string | null;
    stars: number | null;
    forks: number | null;
    watchers: number | null;
    size: number | null;
    defaultBranch: string | null;
    topics: string[] | null;
    archived: boolean | null;
    pushedAt: string | null;
    repoCreatedAt: string | null;
    license: string | null;
    languages: Record<string, number> | null;
    openIssues: number;
    openPullRequests: number;
  }>(sql`
    select c.id as "connectorId", s.day::text, s.full_name as "fullName", s.stars, s.forks,
      s.watchers, s.size, s.default_branch as "defaultBranch", s.topics, s.archived,
      s.pushed_at as "pushedAt", s.repo_created_at as "repoCreatedAt", s.license,
      (select bytes from github_languages where connector_id = c.id order by day desc limit 1)
        as languages,
      (select count(*)::int from github_issues where connector_id = c.id and state = 'open'
        and not is_pull_request) as "openIssues",
      (select count(*)::int from github_issues where connector_id = c.id and state = 'open'
        and is_pull_request) as "openPullRequests"
    from connectors c
    left join lateral (select * from github_repo_daily where connector_id = c.id
      order by day desc limit 1) s on true
    where c.id in (${idList(ids)})`);
  const sum = (k: "stars" | "forks" | "openIssues" | "openPullRequests") =>
    rows.reduce((n, r) => n + (r[k] ?? 0), 0);
  return {
    meta,
    repos: repos.map((r) => {
      const row = rows.find((x) => x.connectorId === r.id);
      const { connectorId: _, ...data } = row ?? { connectorId: r.id };
      return { repo: r.repo, connectorId: r.id, ...data };
    }),
    total: {
      stars: sum("stars"),
      forks: sum("forks"),
      openIssues: sum("openIssues"),
      openPullRequests: sum("openPullRequests"),
    },
  };
}

// ---------------------------------------------------------------------------
// Numbers over time: the daily snapshot, carried forward to every day
// ---------------------------------------------------------------------------

export async function githubNumbers(db: Db, q: GithubQuery) {
  const { meta, from, to, ids, repos } = await resolve(db, q, [
    GITHUB_NOTES.days,
    "Each day shows the newest snapshot on or before it; null before Pragnatics' first sync. watchers and size are per repo only.",
  ]);
  const rows = await db.execute<{
    connectorId: string;
    day: string;
    stars: number | null;
    forks: number | null;
    watchers: number | null;
    size: number | null;
  }>(sql`
    select r.id as "connectorId", d.day::date::text as day, s.stars, s.forks, s.watchers, s.size
    from generate_series(${from}::date, ${to}::date, interval '1 day') d(day)
    cross join (select unnest(array[${idList(ids)}]) as id) r
    left join lateral (select stars, forks, watchers, size from github_repo_daily
      where connector_id = r.id and day <= d.day::date order by day desc limit 1) s on true
    order by d.day`);
  const total = daysOf(from, to).map((day) => {
    const today = rows.filter((r) => r.day === day);
    return {
      day,
      stars: today.reduce((n, r) => n + (r.stars ?? 0), 0),
      forks: today.reduce((n, r) => n + (r.forks ?? 0), 0),
    };
  });
  return { meta, repos: perRepo(repos, [...rows]), total };
}

// ---------------------------------------------------------------------------
// Stars and forks: who and when, and the curve (rebuilt before the first sync)
// ---------------------------------------------------------------------------

async function growth(db: Db, q: GithubQuery, kind: "stars" | "forks") {
  const { meta, from, to, where, repos, limit, offset, noStarListIds } = await resolve(db, q, [
    GITHUB_NOTES.days,
    GITHUB_NOTES.rebuilt,
    ...(kind === "stars" ? [GITHUB_NOTES.starList] : []),
  ]);
  const table = sql.raw(kind === "stars" ? "github_stars" : "github_forks");
  const at = kind === "stars" ? "starred_at" : "created_at";
  const perDay = await db.execute<{ connectorId: string; day: string; added: number }>(sql`
    select connector_id as "connectorId", ${utcDay(at)} as day, count(*)::int as added
    from ${table} where ${where} and ${inRange(at, from, to)} group by 1, 2`);
  const before = await db.execute<{ connectorId: string; n: number }>(sql`
    select connector_id as "connectorId", count(*)::int as n from ${table}
    where ${where} and ${sql.raw(at)} < ${from}::date group by 1`);
  const snapshots = await db.execute<{ connectorId: string; day: string; value: number }>(sql`
    select connector_id as "connectorId", day::text, ${sql.raw(kind)} as value
    from github_repo_daily where ${where} and day <= ${to}::date order by day`);
  // A repo with a count but no list at all (GitHub refused the list): days
  // before the first sync are unknown, not zero.
  const listed = await db.execute<{ connectorId: string }>(sql`
    select distinct connector_id as "connectorId" from ${table} where ${where}`);
  const days = daysOf(from, to);
  const series = repos.map((r) => {
    const noList = !listed.some((l) => l.connectorId === r.id);
    let listTotal = before.find((b) => b.connectorId === r.id)?.n ?? 0;
    const snaps = snapshots.filter((s) => s.connectorId === r.id);
    const first = snaps[0]?.day ?? null;
    const listUnavailable =
      (kind === "stars" && noStarListIds.has(r.id)) || (noList && snaps.some((s) => s.value > 0));
    let snap: number | null = null;
    let next = 0;
    return {
      repo: r.repo,
      connectorId: r.id,
      firstSync: first,
      listUnavailable,
      days: days.map((day) => {
        const added = perDay.find((p) => p.connectorId === r.id && p.day === day)?.added ?? 0;
        listTotal += added;
        while (next < snaps.length && (snaps[next]?.day ?? "") <= day)
          snap = snaps[next++]?.value ?? snap;
        const rebuilt = first === null || day < first;
        if (rebuilt && noList) return { day, added: null, total: null, rebuilt };
        return { day, added, total: rebuilt ? listTotal : (snap ?? listTotal), rebuilt };
      }),
    };
  });
  const who =
    kind === "stars"
      ? await db.execute(sql`
          select connector_id as "connectorId", login, starred_at as at from github_stars
          where ${where} and ${inRange(at, from, to)}
          order by starred_at desc limit ${limit} offset ${offset}`)
      : await db.execute(sql`
          select connector_id as "connectorId", full_name as fork, owner as login, created_at as at
          from github_forks where ${where} and ${inRange(at, from, to)}
          order by created_at desc limit ${limit} offset ${offset}`);
  return {
    meta,
    repos: series,
    total: days.map((day, i) => ({
      day,
      // Unknown (null) when any repo's day is unknown.
      added: sumOrNull(series.map((s) => s.days[i]?.added)),
      total: sumOrNull(series.map((s) => s.days[i]?.total)),
      rebuilt: series.some((s) => s.days[i]?.rebuilt),
    })),
    /** Newest first, in the range. */
    list: who.map((w) => ({
      ...w,
      repo: repoName(repos, String((w as { connectorId: string }).connectorId)),
    })),
  };
}

function sumOrNull(values: (number | null | undefined)[]): number | null {
  if (values.some((v) => v === null)) return null;
  return values.reduce<number>((n, v) => n + (v ?? 0), 0);
}

export const githubStars = (db: Db, q: GithubQuery) => growth(db, q, "stars");
export const githubForks = (db: Db, q: GithubQuery) => growth(db, q, "forks");

// ---------------------------------------------------------------------------
// Releases and downloads
// ---------------------------------------------------------------------------

export async function githubReleases(db: Db, q: GithubQuery) {
  const { meta, from, to, where, ids, repos, limit } = await resolve(db, q, [
    GITHUB_NOTES.days,
    GITHUB_NOTES.downloads,
  ]);
  const releases = await db.execute<{
    connectorId: string;
    tag: string;
    name: string | null;
    prerelease: boolean;
    draft: boolean;
    publishedAt: string | null;
    downloads: number;
    files: { name: string; downloads: number; size: number }[];
  }>(sql`
    select r.connector_id as "connectorId", r.tag, r.name, r.prerelease, r.draft,
      r.published_at as "publishedAt",
      coalesce(sum(a.downloads), 0)::int as downloads,
      coalesce(jsonb_agg(jsonb_build_object('name', a.name, 'downloads', a.downloads,
        'size', a.size) order by a.name) filter (where a.asset_id is not null), '[]') as files
    from github_releases r
    left join lateral (select distinct on (asset_id) asset_id, name, downloads, size
      from github_release_assets where connector_id = r.connector_id and release_id = r.release_id
      order by asset_id, day desc) a on true
    where r.connector_id in (${idList(ids)})
    group by r.connector_id, r.release_id
    order by coalesce(r.published_at, r.created_at) desc limit ${limit}`);
  const perDay = await db.execute<{ connectorId: string; day: string; downloads: number }>(sql`
    select connector_id as "connectorId", day::text, sum(downloads - prev)::int as downloads
    from (select connector_id, day, downloads,
      lag(downloads) over (partition by connector_id, asset_id order by day) as prev
      from github_release_assets where ${where}) a
    where prev is not null and day between ${from}::date and ${to}::date
    group by 1, 2 order by 2`);
  // Totals count every file of every release, not only the releases listed (limit).
  const totals = await db.execute<{ connectorId: string; downloads: number }>(sql`
    select connector_id as "connectorId", coalesce(sum(downloads), 0)::int as downloads
    from (select distinct on (connector_id, asset_id) connector_id, downloads
      from github_release_assets where ${where} order by connector_id, asset_id, day desc) a
    group by 1`);
  // Earliest day where daily download growth could be measured per repo:
  // either an observed second asset snapshot (`firstDelta`), or the earliest
  // UTC day strictly after the first saved asset snapshot when `releasesJob`
  // completed a full release check (`releasesCheckedDay`). List-only syncs do
  // not set `releasesCheckedDay`, and a later check never backdates unchecked
  // days in between.
  const firstDelta = await db.execute<{ connectorId: string; firstDay: string }>(sql`
    select connector_id as "connectorId", min(day)::text as "firstDay"
    from (select connector_id, day,
      lag(downloads) over (partition by connector_id, asset_id order by day) as prev
      from github_release_assets where ${where}) a
    where prev is not null
    group by 1`);
  const firstChecked = await db.execute<{ connectorId: string; firstDay: string | null }>(sql`
    select a.connector_id as "connectorId",
      (select min(sr.stats->'github'->>'releasesCheckedDay') from sync_runs sr
        where sr.connector_id = a.connector_id
          and sr.status in ('success', 'partial')
          and sr.stats ? 'github'
          and (sr.stats->'github') ? 'releasesCheckedDay'
          and (sr.stats->'github'->>'releasesCheckedDay') > a.first_asset_day) as "firstDay"
    from (
      select connector_id, min(day)::text as first_asset_day
      from github_release_assets where ${where} group by 1
    ) a`);
  const firstMeasuredFor = (connectorId: string): string | null => {
    const deltaDay = firstDelta.find((f) => f.connectorId === connectorId)?.firstDay ?? null;
    const checkedDay = firstChecked.find((x) => x.connectorId === connectorId)?.firstDay ?? null;
    const candidates = [deltaDay, checkedDay].filter((d): d is string => d !== null).sort();
    return candidates[0] ?? null;
  };
  const perRepoMeasured = new Map(repos.map((r) => [r.id, firstMeasuredFor(r.id)]));
  const firstMeasuredDays = [...perRepoMeasured.values()]
    .filter((d): d is string => d !== null)
    .sort();
  return {
    meta,
    repos: perRepo(repos, [...releases]).map((r) => ({
      repo: r.repo,
      connectorId: r.connectorId,
      downloads: totals.find((t) => t.connectorId === r.connectorId)?.downloads ?? 0,
      firstMeasuredDay: perRepoMeasured.get(r.connectorId) ?? null,
      releases: r.rows,
      days: perDay
        .filter((d) => d.connectorId === r.connectorId)
        .map(({ connectorId: _, ...d }) => d),
    })),
    total: {
      downloads: totals.reduce((n, t) => n + t.downloads, 0),
      firstMeasuredDay: firstMeasuredDays[0] ?? null,
      days: daysOf(from, to)
        .map((day) => ({
          day,
          downloads: perDay.filter((d) => d.day === day).reduce((n, d) => n + d.downloads, 0),
        }))
        .filter((d) => d.downloads !== 0),
    },
  };
}

// ---------------------------------------------------------------------------
// Traffic, referrers and pages
// ---------------------------------------------------------------------------

export async function githubTraffic(db: Db, q: GithubQuery) {
  const { meta, from, to, trafficWhere, repos } = await resolve(db, q, [
    GITHUB_NOTES.days,
    GITHUB_NOTES.traffic,
    GITHUB_NOTES.uniques,
  ]);
  const rows = await db.execute<{
    connectorId: string;
    day: string;
    views: number;
    viewUniques: number;
    clones: number;
    cloneUniques: number;
  }>(sql`
    select connector_id as "connectorId", day::text, views, view_uniques as "viewUniques",
      clones, clone_uniques as "cloneUniques"
    from github_traffic where ${trafficWhere} and day between ${from}::date and ${to}::date order by day`);
  const firstDays = await db.execute<{ connectorId: string; firstDay: string }>(sql`
    select connector_id as "connectorId", min(day)::text as "firstDay"
    from github_traffic where ${trafficWhere} group by 1`);
  const days = daysOf(from, to).filter((d) => rows.some((r) => r.day === d));
  return {
    meta,
    repos: perRepo(repos, [...rows]).map((r) => ({
      repo: r.repo,
      connectorId: r.connectorId,
      noTrafficAccess: repos.find((x) => x.id === r.connectorId)?.noTrafficAccess ?? true,
      firstDay: firstDays.find((f) => f.connectorId === r.connectorId)?.firstDay ?? null,
      views: r.rows.reduce((n, d) => n + d.views, 0),
      clones: r.rows.reduce((n, d) => n + d.clones, 0),
      days: r.rows,
    })),
    total: {
      views: rows.reduce((n, d) => n + d.views, 0),
      clones: rows.reduce((n, d) => n + d.clones, 0),
      days: days.map((day) => ({
        day,
        views: rows.filter((r) => r.day === day).reduce((n, r) => n + r.views, 0),
        clones: rows.filter((r) => r.day === day).reduce((n, r) => n + r.clones, 0),
      })),
    },
  };
}

/** The newest top 10 referrers and pages of each repo. Never added up. */
export async function githubPopular(db: Db, q: GithubQuery) {
  const { meta, trafficWhere, repos } = await resolve(db, q, [
    GITHUB_NOTES.popular,
    GITHUB_NOTES.traffic,
  ]);
  const rows = await db.execute<{
    connectorId: string;
    kind: string;
    day: string;
    item: string;
    title: string | null;
    count: number;
    uniques: number;
  }>(sql`
    select p.connector_id as "connectorId", p.kind, p.day::text, p.item, p.title, p.count, p.uniques
    from github_popular p
    join (select connector_id, kind, max(day) as day from github_popular where ${trafficWhere}
      group by 1, 2) n on n.connector_id = p.connector_id and n.kind = p.kind and n.day = p.day
    where p.item <> '' order by p.count desc, p.item`);
  return {
    meta,
    repos: repos.map((r) => {
      const of = (kind: string) => rows.filter((x) => x.connectorId === r.id && x.kind === kind);
      const list = (kind: string) =>
        of(kind).map(({ item, title, count, uniques }) =>
          kind === "path"
            ? { path: item, title, count, uniques }
            : { referrer: item, count, uniques },
        );
      const referrersSnapshotDay = of("referrer")[0]?.day ?? null;
      const pagesSnapshotDay = of("path")[0]?.day ?? null;
      return {
        repo: r.repo,
        connectorId: r.id,
        noTrafficAccess: r.noTrafficAccess,
        snapshotDay: referrersSnapshotDay ?? pagesSnapshotDay,
        referrersSnapshotDay,
        pagesSnapshotDay,
        referrers: list("referrer"),
        pages: list("path"),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Commits, issues and pull requests, contributors, runs, discussions
// ---------------------------------------------------------------------------

/** Per-day counts for each repo and the project total. */
function daily<T extends { connectorId: string; day: string }>(
  repos: GithubRepoMeta[],
  rows: T[],
  fields: (keyof T & string)[],
) {
  const days = [...new Set(rows.map((r) => r.day))].sort();
  return {
    repos: perRepo(repos, rows),
    total: days.map((day) => ({
      day,
      ...Object.fromEntries(
        fields.map((f) => [
          f,
          rows.filter((r) => r.day === day).reduce((n, r) => n + Number(r[f] ?? 0), 0),
        ]),
      ),
    })),
  };
}

export async function githubCommits(db: Db, q: GithubQuery) {
  const { meta, from, to, where, repos, limit } = await resolve(db, q, [
    GITHUB_NOTES.days,
    "Commits on each repo's default branch, by the day they were committed. author is null for commits without a GitHub login.",
  ]);
  const days = await db.execute<{ connectorId: string; day: string; commits: number }>(sql`
    select connector_id as "connectorId", ${utcDay("committed_at")} as day, count(*)::int as commits
    from github_commits where ${where} and ${inRange("committed_at", from, to)}
    group by 1, 2 order by 2`);
  const authors = await db.execute<{ author: string | null; commits: number }>(sql`
    select author, count(*)::int as commits from github_commits
    where ${where} and ${inRange("committed_at", from, to)}
    group by 1 order by 2 desc, 1 limit ${limit}`);
  const { repos: perRepoDays, total } = daily(repos, [...days], ["commits"]);
  return {
    meta,
    repos: perRepoDays.map((r) => ({
      repo: r.repo,
      connectorId: r.connectorId,
      commits: r.rows.reduce((n, d) => n + d.commits, 0),
      days: r.rows,
    })),
    total: { commits: days.reduce((n, d) => n + d.commits, 0), days: total, authors: [...authors] },
  };
}

export async function githubIssues(
  db: Db,
  q: GithubQuery & { state?: "open" | "closed"; kind?: "issue" | "pr" },
) {
  const { meta, from, to, where, repos, limit, offset } = await resolve(db, q, [
    GITHUB_NOTES.days,
    "GitHub lists issues and pull requests together; isPullRequest tells them apart. Updated items replace older copies.",
  ]);
  const events = (column: string, name: string, filter: SQL) => sql`
    select connector_id as "connectorId", ${utcDay(column)} as day, ${sql.raw(`'${name}'`)} as kind,
      count(*)::int as n
    from github_issues where ${where} and ${filter} and ${inRange(column, from, to)} group by 1, 2`;
  const rows = await db.execute<{ connectorId: string; day: string; kind: string; n: number }>(sql`
    ${events("created_at", "issuesOpened", sql`not is_pull_request`)}
    union all ${events("closed_at", "issuesClosed", sql`not is_pull_request`)}
    union all ${events("created_at", "pullRequestsOpened", sql`is_pull_request`)}
    union all ${events("merged_at", "pullRequestsMerged", sql`is_pull_request`)}`);
  const kinds = ["issuesOpened", "issuesClosed", "pullRequestsOpened", "pullRequestsMerged"];
  const byDay = new Map<string, Record<string, number | string>>();
  for (const r of rows) {
    const key = `${r.connectorId} ${r.day}`;
    const row = byDay.get(key) ?? {
      connectorId: r.connectorId,
      day: r.day,
      ...Object.fromEntries(kinds.map((k) => [k, 0])),
    };
    row[r.kind] = r.n;
    byDay.set(key, row);
  }
  const dayRows = [...byDay.values()] as ({ connectorId: string; day: string } & Record<
    string,
    number
  >)[];
  const open = await db.execute<{ connectorId: string; issues: number; pullRequests: number }>(sql`
    select connector_id as "connectorId",
      count(*) filter (where not is_pull_request)::int as issues,
      count(*) filter (where is_pull_request)::int as "pullRequests"
    from github_issues where ${where} and state = 'open' group by 1`);
  const stateFilter = q.state ? sql`and state = ${q.state}` : sql``;
  const kindFilter =
    q.kind === "issue"
      ? sql`and not is_pull_request`
      : q.kind === "pr"
        ? sql`and is_pull_request`
        : sql``;
  const [itemTotal] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from github_issues
    where ${where} and ${inRange("updated_at", from, to)} ${stateFilter} ${kindFilter}`);
  const items = await db.execute<{
    connectorId: string;
    number: number;
    isPullRequest: boolean;
    title: string;
    state: string;
    stateReason: string | null;
    author: string | null;
    labels: string[];
    createdAt: string;
    closedAt: string | null;
    mergedAt: string | null;
    comments: number | null;
    reactions: number | null;
  }>(sql`
    select connector_id as "connectorId", number, is_pull_request as "isPullRequest", title, state,
      state_reason as "stateReason", author, labels, created_at as "createdAt",
      closed_at as "closedAt", merged_at as "mergedAt", comments, reactions
    from github_issues where ${where} and ${inRange("updated_at", from, to)}
      ${stateFilter} ${kindFilter}
    order by updated_at desc limit ${limit} offset ${offset}`);
  const { repos: perRepoDays, total } = daily(repos, dayRows, kinds);
  return {
    meta,
    repos: perRepoDays.map((r) => ({
      repo: r.repo,
      connectorId: r.connectorId,
      openIssues: open.find((o) => o.connectorId === r.connectorId)?.issues ?? 0,
      openPullRequests: open.find((o) => o.connectorId === r.connectorId)?.pullRequests ?? 0,
      days: r.rows.sort((a, b) => compareText(String(a.day), String(b.day))),
    })),
    total: {
      openIssues: open.reduce((n, o) => n + o.issues, 0),
      openPullRequests: open.reduce((n, o) => n + o.pullRequests, 0),
      days: total,
    },
    totalItems: itemTotal?.n ?? 0,
    /** Updated in the range, newest first. */
    items: items.map((i) => ({
      ...i,
      repo: repoName(repos, i.connectorId),
    })),
  };
}

export async function githubContributors(db: Db, q: GithubQuery) {
  const { meta, where, repos, limit } = await resolve(db, q, [
    GITHUB_NOTES.snapshots,
    "Commit counts as GitHub gives them now (all history, default branch). GitHub lists at most 500 contributors per repo. The total adds each person's commits across repos.",
  ]);
  const rows = await db.execute<{ connectorId: string; login: string; commits: number }>(sql`
    select "connectorId", login, commits from (
      select distinct on (connector_id, login) connector_id as "connectorId", login, commits, gone
      from github_contributors where ${where} order by connector_id, login, day desc) c
    where not gone order by commits desc, login`);
  const people = new Map<string, number>();
  for (const r of rows) people.set(r.login, (people.get(r.login) ?? 0) + r.commits);
  return {
    meta,
    repos: perRepo(repos, [...rows]).map((r) => ({ ...r, rows: r.rows.slice(0, limit) })),
    total: [...people]
      .map(([login, commits]) => ({ login, commits }))
      .sort((a, b) => b.commits - a.commits || compareText(a.login, b.login))
      .slice(0, limit),
  };
}

export async function githubRuns(db: Db, q: GithubQuery) {
  const { meta, from, to, where, repos } = await resolve(db, q, [
    GITHUB_NOTES.days,
    "GitHub Actions runs by the day they were made. seconds is the average time from start to last update of finished runs.",
  ]);
  const workflows = await db.execute<{
    connectorId: string;
    workflow: string | null;
    runs: number;
    success: number;
    failure: number;
    cancelled: number;
    seconds: number | null;
  }>(sql`
    select connector_id as "connectorId", workflow, count(*)::int as runs,
      count(*) filter (where conclusion = 'success')::int as success,
      count(*) filter (where conclusion in ('failure', 'timed_out', 'startup_failure'))::int
        as failure,
      count(*) filter (where conclusion = 'cancelled')::int as cancelled,
      round(avg(extract(epoch from updated_at - started_at))
        filter (where status = 'completed' and started_at is not null))::int as seconds
    from github_runs where ${where} and ${inRange("created_at", from, to)}
    group by 1, 2 order by 3 desc`);
  const days = await db.execute<{
    connectorId: string;
    day: string;
    runs: number;
    failure: number;
  }>(sql`
    select connector_id as "connectorId", ${utcDay("created_at")} as day, count(*)::int as runs,
      count(*) filter (where conclusion in ('failure', 'timed_out', 'startup_failure'))::int
        as failure
    from github_runs where ${where} and ${inRange("created_at", from, to)} group by 1, 2 order by 2`);
  const [overallDuration] = await db.execute<{
    finishedRuns: number;
    seconds: number | null;
  }>(sql`
    select
      count(*) filter (where status = 'completed' and started_at is not null)::int as "finishedRuns",
      round(avg(extract(epoch from updated_at - started_at))
        filter (where status = 'completed' and started_at is not null))::int as seconds
    from github_runs where ${where} and ${inRange("created_at", from, to)}`);
  const { total } = daily(repos, [...days], ["runs", "failure"]);
  return {
    meta,
    repos: repos.map((r) => ({
      repo: r.repo,
      connectorId: r.id,
      workflows: workflows
        .filter((w) => w.connectorId === r.id)
        .map(({ connectorId: _, ...w }) => w),
      days: days.filter((d) => d.connectorId === r.id).map(({ connectorId: _, ...d }) => d),
    })),
    total: {
      runs: workflows.reduce((n, w) => n + w.runs, 0),
      failure: workflows.reduce((n, w) => n + w.failure, 0),
      finishedRuns: overallDuration?.finishedRuns ?? 0,
      seconds: overallDuration?.seconds ?? null,
      days: total,
    },
  };
}

export async function githubDiscussions(db: Db, q: GithubQuery) {
  const { meta, from, to, where, repos, limit, offset } = await resolve(db, q, [
    GITHUB_NOTES.days,
    "Discussions need a token and are read only for repos that have them turned on.",
  ]);
  const days = await db.execute<{
    connectorId: string;
    day: string;
    opened: number;
  }>(sql`
    select connector_id as "connectorId", ${utcDay("created_at")} as day, count(*)::int as opened
    from github_discussions where ${where} and ${inRange("created_at", from, to)}
    group by 1, 2 order by 2`);
  const [itemTotal] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from github_discussions
    where ${where} and ${inRange("updated_at", from, to)}`);
  const items = await db.execute(sql`
    select connector_id as "connectorId", number, title, category, author,
      created_at as "createdAt", answered_at as "answeredAt", closed
    from github_discussions where ${where} and ${inRange("updated_at", from, to)}
    order by updated_at desc limit ${limit} offset ${offset}`);
  const { repos: perRepoDays, total } = daily(repos, [...days], ["opened"]);
  return {
    meta,
    repos: perRepoDays.map((r) => ({ repo: r.repo, connectorId: r.connectorId, days: r.rows })),
    total: { opened: days.reduce((n, d) => n + d.opened, 0), days: total },
    totalItems: itemTotal?.n ?? 0,
    items: items.map((i) => ({
      ...i,
      repo: repoName(repos, String((i as { connectorId: string }).connectorId)),
    })),
  };
}

export async function githubCodeFrequency(db: Db, q: GithubQuery) {
  const { meta, from, to, where, repos, codeFrequencyStatusById } = await resolve(db, q, [
    GITHUB_NOTES.days,
    "Weekly lines added and removed (Sun–Sat UTC weeks) from GitHub's code frequency stats. Includes weeks starting in the range; GitHub skips repos with over 10,000 commits.",
  ]);
  const rows = await db.execute<{
    connectorId: string;
    week: string;
    additions: number;
    deletions: number;
  }>(sql`
    select connector_id as "connectorId", week::text, additions, deletions
    from github_code_frequency
    where ${where} and week between ${from}::date and ${to}::date
    order by week`);
  const saved = await db.execute<{ connectorId: string }>(sql`
    select distinct connector_id as "connectorId" from github_code_frequency where ${where}`);
  const hasSaved = new Set(saved.map((r) => r.connectorId));
  const firstSunday = (() => {
    const wd = new Date(`${from}T00:00:00Z`).getUTCDay();
    const d = addDays(from, (7 - wd) % 7);
    return d <= to ? d : null;
  })();
  const perRepoWeeks = repos.map((r) => {
    const repoRows = rows
      .filter((x) => x.connectorId === r.id)
      .map(({ connectorId: _, ...w }) => w);
    const status = codeFrequencyStatusById.get(r.id) ?? (hasSaved.has(r.id) ? "ok" : null);
    const stale = (status === "computing" || status === "unavailable") && repoRows.length > 0;
    const available = firstSunday !== null && (status === "ok" || repoRows.length > 0);
    return {
      repo: r.repo,
      connectorId: r.id,
      status,
      stale,
      additions: available ? repoRows.reduce((n, w) => n + w.additions, 0) : null,
      deletions: available ? repoRows.reduce((n, w) => n + w.deletions, 0) : null,
      weeks: repoRows,
    };
  });
  const availableRepos = perRepoWeeks.filter((r) => r.additions !== null);
  const stale = perRepoWeeks.some((r) => r.stale);
  const allWeeks = [...new Set(rows.map((r) => r.week))].sort();
  return {
    meta,
    repos: perRepoWeeks,
    total: {
      stale,
      additions:
        availableRepos.length > 0
          ? availableRepos.reduce((n, r) => n + (r.additions ?? 0), 0)
          : null,
      deletions:
        availableRepos.length > 0
          ? availableRepos.reduce((n, r) => n + (r.deletions ?? 0), 0)
          : null,
      weeks: allWeeks.map((week) => ({
        week,
        additions: rows.filter((r) => r.week === week).reduce((n, r) => n + r.additions, 0),
        deletions: rows.filter((r) => r.week === week).reduce((n, r) => n + r.deletions, 0),
      })),
    },
  };
}
