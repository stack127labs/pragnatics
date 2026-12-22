// A project's connectors for the app: each one's label, status, first sync and key state.
import { AD_TYPES, adSiteId } from "@pragnatics/connectors";
import { sql } from "drizzle-orm";
import { nextSyncAt, syncEvery } from "../due.ts";
import type { Db } from "./problems.ts";

// ---------------------------------------------------------------------------
// A project's connectors, for the app
// ---------------------------------------------------------------------------

export interface ConnectorItem {
  id: string;
  type: string;
  name: string;
  /** What it reads: sc-domain:x.com, owner/repo, GA4 property name (id), a site, a Umami website. */
  label: string;
  /** Only website analytics connectors are ever primary. */
  primary: boolean;
  status: "ok" | "syncing" | "failing" | "paused" | "waiting";
  lastSyncAt: string | null;
  lastError: string | null;
  /** While the first copy runs; null when it is done (or not known). */
  firstSync: { done: false; detail: string } | null;
  /** This project's key. */
  key: {
    has: boolean;
    lastWorkedAt: string | null;
    refusedAt: string | null;
    refusedReason: string | null;
    /** GitHub: when the token expires, as GitHub said in the latest sync that used it. */
    expiresAt: string | null;
  };
  github?: { traffic: boolean };
  /**
   * GA4: what the last check of the property's BigQuery export found
   * (packages/connectors/src/ga4/bigquery.ts, BigQueryLink): `status`, and
   * whether the streaming export is on. Null before the first check.
   */
  bigQuery?: { status: string; streaming: boolean } | null;
  /**
   * When it syncs: `every` is the regular sync (Umami every 15 minutes, the
   * others once a day); `nextAt` when the next one is due (may be past: due
   * now), null while paused or while a sync or history copy runs, and
   * always for Pragnatics' tag (`pragnatics`), which has no sync.
   */
  schedule: { every: "15m" | "1d"; nextAt: string | null };
}

type ItemRow = {
  id: string;
  type: string;
  name: string;
  status: string;
  config: Record<string, unknown>;
  is_primary: boolean;
  traffic: boolean;
  has_key: boolean;
  last_ok: string | null;
  key_error: string | null;
  key_since: string | null;
  newest_key: boolean;
  last_sync: string | null;
  run_status: string | null;
  run_error: string | null;
  running: boolean;
  runs: number;
  run_since_key: string | null;
  token_expires: string | null;
  history_done: boolean;
  data_cursor: string | null;
  days: number;
  cooldown: string | null;
  daily_cursor: string | null;
  prev_status: string | null;
  prev_finished: string | null;
  copying: boolean;
  added: string;
};

/** The daily job's stream, per type (the *Due functions' cursor). */
const DAILY_STREAM: Record<string, string> = {
  gsc: "gsc_daily",
  ga4: "ga4_daily",
  github: "github_daily",
  bing: "bing_daily",
  ...Object.fromEntries(AD_TYPES.map((t) => [t, "ads_daily"])),
};

const date = (value: string | null) => (value ? new Date(value) : null);

/** The stream whose cursor says the first copy is done, per type. */
const HISTORY_STREAM: Record<string, string> = {
  gsc: "gsc_history",
  ga4: "ga4_history",
  github: "github_history",
  bing: "bing_daily",
  ...Object.fromEntries(AD_TYPES.map((t) => [t, "ads_history"])),
};

const iso = (value: string | null) => (value ? new Date(value).toISOString() : null);

function label(row: Pick<ItemRow, "type" | "name" | "config">): string {
  const c = row.config;
  if (row.type === "gsc" || row.type === "bing") return String(c.siteUrl ?? row.name);
  if (row.type === "github") return String(c.repo ?? row.name);
  if (row.type === "ga4") {
    const id = String(c.propertyId ?? "");
    if (typeof c.propertyName === "string" && c.propertyName) return `${c.propertyName} (${id})`;
    return row.name.includes(id) ? row.name : `${row.name} (${id})`;
  }
  if (row.type === "umami")
    return `${String(c.baseUrl ?? "")}/websites/${String(c.websiteId ?? "")}`;
  if (row.type === "pragnatics") return `Site ID ${String(c.siteId ?? "")}`;
  if ((AD_TYPES as readonly string[]).includes(row.type)) {
    const id = adSiteId(row.type, c);
    return typeof c.domain === "string" && c.domain ? `${c.domain} (${id})` : id;
  }
  return row.name;
}

function firstSync(row: ItemRow): ConnectorItem["firstSync"] {
  if (row.history_done) return null;
  if (!row.runs) return { done: false, detail: "Waiting for the first sync" };
  switch (row.type) {
    case "gsc":
      return {
        done: false,
        detail: `Copying 16 months, newest first: ${Math.min(16, Math.floor(row.days / 30.44))} of 16 months`,
      };
    case "ga4":
      return {
        done: false,
        detail: `Copying from the property's first day, newest month first: ${row.days} days so far`,
      };
    case "github":
      return { done: false, detail: "Copying the repo's whole history" };
    case "bing":
      return { done: false, detail: "Copying what Bing Webmaster Tools keeps" };
    default:
      if ((AD_TYPES as readonly string[]).includes(row.type))
        return {
          done: false,
          detail: `Copying up to 3 years of revenue, newest first: ${row.days} days so far`,
        };
      return {
        done: false,
        detail: row.data_cursor
          ? `Copying the whole history, oldest first: copied up to ${row.data_cursor.slice(0, 10)}`
          : "Copying the whole history, oldest first",
      };
  }
}

function status(row: ItemRow): ConnectorItem["status"] {
  if (row.status === "paused") return "paused";
  // Pragnatics' tag has no sync: hits arrive as they happen.
  if (row.type === "pragnatics") return "ok";
  if (row.running) return "syncing";
  if (row.status === "error" || row.run_status === "failed") return "failing";
  if (!row.last_sync) return "waiting";
  return "ok";
}

/** A project's connectors (or one of them), oldest link first, with this project's key state. */
export async function listConnectors(
  db: Pick<Db, "execute">,
  projectId: string,
  connectorIds?: string[],
): Promise<ConnectorItem[]> {
  const only = connectorIds?.length
    ? sql`and c.id in (${sql.join(
        connectorIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`
    : sql``;
  const history = sql.join(
    Object.entries(HISTORY_STREAM).map(
      ([type, stream]) =>
        sql`when ${type} then exists (select 1 from sync_state s where s.connector_id = c.id and s.stream = ${stream} and s.cursor is not null)`,
    ),
    sql` `,
  );
  const daily = sql.join(
    Object.entries(DAILY_STREAM).map(
      ([type, stream]) =>
        sql`when ${type} then (select s.cursor::text from sync_state s where s.connector_id = c.id and s.stream = ${stream})`,
    ),
    sql` `,
  );
  // Ad connectors: the days read so far.
  const adDays = sql.join(
    AD_TYPES.map(
      (type) =>
        sql`when ${type} then (select count(*)::int from ad_day_state d where d.connector_id = c.id)`,
    ),
    sql` `,
  );
  const rows = await db.execute<ItemRow>(sql`
    select c.id, c.type, c.name, c.status, c.config, l.is_primary, c.created_at::text as added,
      l.traffic_access as traffic,
      k.connector_id is not null as has_key, k.last_ok_at::text as last_ok,
      k.last_error as key_error, k.created_at::text as key_since,
      coalesce(k.last_ok_at is not null and k.last_ok_at >= all (select o.last_ok_at
        from connector_credentials o where o.connector_id = c.id and o.last_ok_at is not null),
        false) as newest_key,
      (select max(r.finished_at)::text from sync_runs r where r.connector_id = c.id
        and r.status in ('success', 'partial')) as last_sync,
      lr.status as run_status, lr.error as run_error,
      exists (select 1 from sync_runs r where r.connector_id = c.id and r.finished_at is null
        and r.started_at > now() - interval '6 hours') as running,
      (select count(*)::int from sync_runs r where r.connector_id = c.id) as runs,
      (select max(r.started_at)::text from sync_runs r where r.connector_id = c.id
        and r.started_at >= k.created_at) as run_since_key,
      (select r.stats -> 'github' ->> 'tokenExpiresAt' from sync_runs r
        where r.connector_id = c.id and r.stats -> 'github' ? 'tokenExpiresAt'
        order by r.started_at desc limit 1) as token_expires,
      case c.type ${history}
        when 'pragnatics' then true
        else exists (select 1 from sync_runs r where r.connector_id = c.id
          and r.trigger <> 'reimport' and (r.stats ->> 'dataCaughtUp')::boolean) end as history_done,
      (select s.cursor::text from sync_state s where s.connector_id = c.id and s.stream = 'data') as data_cursor,
      case c.type
        when 'gsc' then (select count(distinct d.date)::int from gsc_day_state d where d.connector_id = c.id)
        when 'ga4' then (select count(*)::int from totals_days d where d.connector_id = c.id)
        ${adDays}
        else 0 end as days,
      (select s.cursor::text from sync_state s where s.connector_id = c.id
        and s.stream = 'properties') as cooldown,
      case c.type ${daily} else null end as daily_cursor,
      pr.status as prev_status, pr.finished_at::text as prev_finished,
      exists (select 1 from history_copies h where h.connector_id = c.id
        and h.status in ('queued', 'running')) as copying
    from project_connectors l
    join connectors c on c.id = l.connector_id
    left join connector_credentials k on k.connector_id = c.id and k.project_id = l.project_id
    left join lateral (select r.status, r.error from sync_runs r where r.connector_id = c.id
      and r.finished_at is not null order by r.started_at desc limit 1) lr on true
    -- The run the worker's due check reads (schedule.ts, the *Due functions):
    -- Umami leaves out re-imports of chosen days.
    left join lateral (select r.status, r.finished_at from sync_runs r where r.connector_id = c.id
      and r.status <> 'running' and (c.type <> 'umami' or r.trigger <> 'reimport')
      order by r.started_at desc limit 1) pr on true
    where l.project_id = ${projectId} ${only}
    order by l.created_at, c.created_at`);
  return rows.map((row) => {
    const nextAt = nextSyncAt({
      type: row.type,
      // Pragnatics' tag never syncs: no next time.
      paused: row.status !== "active" || row.type === "pragnatics",
      running: row.running || row.copying,
      cooldownUntil: date(row.cooldown),
      last: row.prev_status
        ? { status: row.prev_status, finishedAt: date(row.prev_finished) }
        : undefined,
      dailyCursor: date(row.daily_cursor),
      addedAt: new Date(row.added),
    });
    const item: ConnectorItem = {
      id: row.id,
      type: row.type,
      name: row.name,
      label: label(row),
      primary: row.is_primary,
      status: status(row),
      lastSyncAt: iso(row.last_sync),
      lastError: row.run_status === "failed" ? row.run_error : null,
      firstSync: firstSync(row),
      key: {
        has: row.has_key,
        lastWorkedAt: iso(row.last_ok),
        refusedReason: row.key_error,
        // Not stored: the start of the newest run since the key was saved,
        // the run that refused it at the latest.
        refusedAt: row.key_error ? iso(row.run_since_key) : null,
        expiresAt:
          row.type === "github" && row.has_key && row.newest_key ? iso(row.token_expires) : null,
      },
      schedule: { every: syncEvery(row.type), nextAt: nextAt?.toISOString() ?? null },
    };
    if (row.type === "github") item.github = { traffic: row.traffic };
    if (row.type === "ga4") {
      const link = row.config.bigQuery as { status?: unknown; streaming?: unknown } | undefined;
      item.bigQuery =
        link && typeof link.status === "string"
          ? { status: link.status, streaming: link.streaming === true }
          : null;
    }
    return item;
  });
}
