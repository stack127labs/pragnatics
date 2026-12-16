// "Did this project's data change since I loaded?" (docs/api.md,
// Updates). The dashboard asks about once a minute while a page is open and
// refetches its stats only when the answer changed, so it must be cheap: one
// small index-backed query and a file check per connector, no counting.
//
// What "changed" means per connector type:
// - Website analytics connectors (umami, pragnatics, ga4): their answers come from
//   the counting copy (packages/analytics), so the time it last changed
//   (AnalyticsEngine.changedAt). It moves only when a part was rewritten,
//   that is when a sync stored rows, not on runs that found nothing new.
// - Bing, Search Console, GitHub and ad networks: answers come from their Postgres tables,
//   so the finish time of the newest finished sync run that wrote rows
//   (stats.<type>.rows above 0; stats.ads.rows for ad networks), failed runs too: jobs store rows as they go,
//   so a run that failed later may still have written some. Runs that wrote
//   nothing don't count.
// - Every type: the connector's own changes (settings, name, paused or active),
//   from connectors.updated_at.
// The project's stamp also covers which connectors it has and which is
// primary, its name, time zone and breadcrumb levels, and the site reader's
// last finished sitemap read.

import { createHash } from "node:crypto";
import { AD_TYPES, isAnalytics } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import type { StatsStores } from "./stats.ts";

/** Connector types whose answers come from their own Postgres tables, with rows counted per run. */
const ROW_COUNTED = ["bing", "gsc", "github", ...AD_TYPES] as const;

export interface ConnectorUpdate {
  id: string;
  name: string;
  type: string;
  status: string;
  primary: boolean;
  /** When what this connector shows last changed (its data or its settings). */
  changedAt: string;
}

export interface ProjectUpdates {
  projectId: string;
  /** Changes whenever anything below changes. Compare with the one you loaded with. */
  stamp: string;
  connectors: ConnectorUpdate[];
  /** When the site reader last finished reading the sitemaps (page groups). */
  siteReadAt: string | null;
}

type Row = {
  id: string;
  name: string;
  type: string;
  status: string;
  is_primary: boolean;
  updated_at: string;
  rows_at: string | null;
};

const iso = (v: string | Date | null) => (v === null ? null : new Date(v).toISOString());
const later = (a: string | null, b: string) => (a !== null && a > b ? a : b);

export async function projectUpdates(s: StatsStores, projectId: string): Promise<ProjectUpdates> {
  const [[project], rows] = await Promise.all([
    s.db.execute<{
      name: string;
      time_zone: string;
      week_start: number;
      breadcrumb_levels: number[];
      site_read_at: string | null;
    }>(sql`
      select p.name, p.time_zone, p.week_start, p.breadcrumb_levels,
        (select r.sitemaps_read_at from site_reader_state r where r.project_id = p.id) as site_read_at
      from projects p where p.id = ${projectId}`),
    // The newest run that wrote rows: read backwards on sync_runs_connector_started_desc_idx
    // and stops at the first match (a day of runs at most for these types).
    s.db.execute<Row>(sql`
      select c.id, c.name, c.type, c.status, pc.is_primary, c.updated_at,
        case when c.type in (${sql.join(
          ROW_COUNTED.map((t) => sql`${t}`),
          sql`, `,
        )}) then (
          select r.finished_at from sync_runs r
          where r.connector_id = c.id and r.finished_at is not null
            and coalesce((r.stats -> (case when c.type in (${sql.join(
              AD_TYPES.map((t) => sql`${t}`),
              sql`, `,
            )}) then 'ads' else c.type end) ->> 'rows')::bigint, 0) > 0
          order by r.started_at desc limit 1
        ) end as rows_at
      from project_connectors pc join connectors c on c.id = pc.connector_id
      where pc.project_id = ${projectId}
      order by pc.created_at, c.created_at`),
  ]);
  if (!project) throw new Error(`No project with ID ${projectId}`);
  const connectors = await Promise.all(
    rows.map(async (r): Promise<ConnectorUpdate> => {
      const data = isAnalytics(r.type) ? iso(await s.analytics.changedAt(r.id)) : iso(r.rows_at);
      return {
        id: r.id,
        name: r.name,
        type: r.type,
        status: r.status,
        primary: r.is_primary,
        changedAt: later(data, new Date(r.updated_at).toISOString()),
      };
    }),
  );
  const siteReadAt = iso(project.site_read_at);
  const stamp = createHash("sha256")
    .update(
      JSON.stringify([
        project.name,
        project.time_zone,
        project.week_start,
        project.breadcrumb_levels,
        siteReadAt,
        connectors,
      ]),
    )
    .digest("hex")
    .slice(0, 16);
  return { projectId, stamp, connectors, siteReadAt };
}
