// status: each connector once, with the projects using it, keys, cursors and checks.

import { analyticsDir } from "@pragnatics/analytics";
import { isAdType, serviceName } from "@pragnatics/connectors";
import { deferredCampaigns, PRAGNATICS_VERSION, RELEASE_CHANNEL } from "@pragnatics/core";
import { WEEK_START_NAMES, type WeekStart } from "@pragnatics/core/range";
import {
  assertDatabaseCurrent,
  checkDatabase,
  connectorProjects,
  pauseReason,
  requireEnv,
} from "@pragnatics/db";
import { pauseText, retentionPause, storageStatus, umamiAddressReview } from "@pragnatics/sync";
import { desc, eq, sql } from "drizzle-orm";
import {
  connectors,
  db,
  eventProperties,
  events,
  pageviews,
  projects,
  syncChecks,
  syncRejects,
  syncRuns,
  syncState,
  visitors,
  visits,
} from "../lib/db.ts";
import {
  adsStatus,
  bingStatus,
  ga4Status,
  githubStatus,
  gscStatus,
  keysLine,
  printTagStatus,
} from "../lib/status-lines.ts";

export const statusCommands: Record<string, () => Promise<void>> = {
  async status() {
    console.log(`Pragnatics ${PRAGNATICS_VERSION} (${RELEASE_CHANNEL})`);
    const info = await checkDatabase(requireEnv("DATABASE_URL"));
    console.log(`Database: ok — ${info.database}, PostgreSQL ${info.serverVersion}`);
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      const all = await conn.db.select().from(projects).orderBy(projects.name);
      console.log(
        all.length
          ? "\nProjects (name, slug in the app's addresses, type, id):"
          : "\nNo projects yet. Add one with: pnpm cli project add --name NAME",
      );
      for (const p of all)
        console.log(
          `  ${p.name}  /p/${p.slug}  ${p.type}  ${p.id}  ${p.timeZone}, weeks from ${WEEK_START_NAMES[p.weekStart as WeekStart] ?? "Monday"}, raw rows ${p.rawKeepMonths === null ? "kept for good" : `kept ${p.rawKeepMonths} months`}`,
        );
      // Free disk space where the counting copy lives, and the database's size.
      const disk = await storageStatus(conn.db, analyticsDir());
      console.log(
        `\nDisk: ${disk.freeBytes === null ? "free space unknown" : `${(disk.freeBytes / 1024 ** 3).toFixed(1)} GB free of ${((disk.totalBytes ?? 0) / 1024 ** 3).toFixed(1)} GB`} (${disk.path})${disk.databaseBytes === null ? "" : `; database ${(disk.databaseBytes / 1024 ** 3).toFixed(2)} GB`}`,
      );
      if (disk.warning) console.log(`  WARNING: ${disk.warning}`);
      // Each connector once, with the projects that use it.
      const rows = await conn.db.select().from(connectors).orderBy(connectors.createdAt);
      if (rows.length === 0)
        console.log(
          "\nNo connectors yet. Add one with: pnpm cli connector add-umami (or add-pragnatics, add-ga4, add-gsc, add-bing, add-github)",
        );
      for (const connector of rows) {
        const cursors = await conn.db
          .select()
          .from(syncState)
          .where(eq(syncState.connectorId, connector.id));
        const [last] = await conn.db
          .select()
          .from(syncRuns)
          .where(eq(syncRuns.connectorId, connector.id))
          .orderBy(desc(syncRuns.startedAt))
          .limit(1);
        const days =
          typeof connector.config.propertiesDays === "number"
            ? connector.config.propertiesDays
            : null;
        const [counts] = await conn.db.execute<{
          pageviews: number;
          events: number;
          properties: number;
          done: number;
          waiting: number;
          outsideLimit: number;
          unsummarized: number;
          unresolvedVisitors: number;
          campaignQueriesAtLimit: number;
        }>(sql`
          select
            (select count(*)::int from ${pageviews} where connector_id = ${connector.id}) as pageviews,
            e.events, e.done, e.waiting, e."outsideLimit",
            v.unsummarized, v."campaignQueriesAtLimit",
            (select count(*)::int from ${visitors}
              where connector_id = ${connector.id} and legacy_attributes_pending) as "unresolvedVisitors",
            (select count(*)::int from ${eventProperties} p join ${events} e on e.id = p.event_id and e.occurred_at = p.occurred_at where e.connector_id = ${connector.id}) as properties
          from (
            select count(*) filter (where not engagement_only)::int as events,
              count(*) filter (where has_properties and properties_fetched_at is not null)::int as done,
              count(*) filter (where has_properties and properties_fetched_at is null and
                (${days}::float8 is null or occurred_at >= date_trunc('hour', now() - ${days}::float8 * interval '1 day')))::int as waiting,
              count(*) filter (where has_properties and properties_fetched_at is null and
                occurred_at < date_trunc('hour', now() - ${days}::float8 * interval '1 day'))::int as "outsideLimit"
            from ${events} where connector_id = ${connector.id}
          ) e cross join (
            select count(*) filter (where summary_updated_at is null)::int as unsummarized,
              count(*) filter (where campaign_query_at_source_limit)::int as "campaignQueriesAtLimit"
            from ${visits} where connector_id = ${connector.id}
          ) v`);
        const checks = await conn.db
          .select({
            status: syncChecks.status,
            current: sql<boolean>`${syncChecks.details} is not null`,
            n: sql<number>`count(*)::int`,
          })
          .from(syncChecks)
          .where(eq(syncChecks.connectorId, connector.id))
          .groupBy(syncChecks.status, sql`${syncChecks.details} is not null`);

        const users = await connectorProjects(conn.db, connector.id);
        console.log(`\n${connector.name} (${connector.type}, ${connector.status})`);
        console.log(`  connector id: ${connector.id}`);
        console.log(
          `  used by: ${users.map((u) => `${u.name}${u.primary ? " (primary)" : ""}`).join(", ") || "no project"}`,
        );
        const paused = await pauseReason(conn.db, connector.id);
        if (paused) console.log(`  paused: ${paused}`);
        // Raw data retention can pause itself (a step too large to save in time).
        const retention = retentionPause(connector.config);
        if (retention) console.log(`  ${pauseText(retention, connector.id)}`);
        // Pragnatics' own tag: no key and no sync.
        if (connector.type === "pragnatics") {
          console.log(
            `  stored: ${counts?.pageviews ?? 0} pageviews, ${counts?.events ?? 0} events, ${counts?.properties ?? 0} event properties`,
          );
          await printTagStatus(conn, connector.id);
          continue;
        }
        console.log(`  keys: ${await keysLine(conn, connector.id)}`);
        if (connector.type === "bing") {
          await bingStatus(conn, connector, cursors, last);
          continue;
        }
        if (connector.type === "github") {
          await githubStatus(conn, connector, cursors, last);
          continue;
        }
        if (connector.type === "gsc") {
          await gscStatus(conn, connector, cursors, last);
          continue;
        }
        if (connector.type === "ga4") {
          await ga4Status(conn, connector, cursors, last);
          continue;
        }
        if (isAdType(connector.type)) {
          await adsStatus(conn, connector, cursors, last);
          continue;
        }
        for (const c of cursors)
          console.log(`  ${c.stream} cursor: ${c.cursor?.toISOString() ?? "-"}`);
        console.log(
          `  stored: ${counts?.pageviews ?? 0} pageviews, ${counts?.events ?? 0} events, ${counts?.properties ?? 0} event properties`,
        );
        const current = checks.filter((c) => c.current);
        if (current.length > 0)
          console.log(
            `  exact daily checks: ${current.map((c) => `${c.n} ${c.status}`).join(", ")}`,
          );
        const legacy = checks.filter((c) => !c.current).reduce((sum, c) => sum + c.n, 0);
        if (legacy) console.log(`  checks waiting for the new comparison: ${legacy}`);
        console.log(
          `  event properties: ${counts?.done ?? 0} events processed, ${counts?.waiting ?? 0} waiting` +
            (counts?.outsideLimit
              ? `, ${counts.outsideLimit} older than the configured limit`
              : ""),
        );
        if (last?.stats.propertyEventsPerSecond !== undefined)
          console.log(
            `  last property transfer: ${last.stats.propertyEventsProcessed ?? 0} events at ${last.stats.propertyEventsPerSecond.toFixed(2)} events/s`,
          );
        if (last?.stats.propertiesRetryAt && new Date(last.stats.propertiesRetryAt) > new Date())
          console.log(
            `  next ${serviceName(connector.type)} request no earlier than ${last.stats.propertiesRetryAt}`,
          );
        console.log(
          `  visitors with unresolved legacy attributes: ${counts?.unresolvedVisitors ?? 0}`,
        );
        if (counts?.unsummarized)
          console.log(
            `  visits waiting for summaries: ${counts.unsummarized} (pnpm cli backfill-visits)`,
          );
        if (counts?.campaignQueriesAtLimit)
          console.log(
            `  landing queries at Umami's length limit: ${counts.campaignQueriesAtLimit} (click IDs beyond the limit are unavailable)`,
          );
        const campaigns = await deferredCampaigns(conn.db, connector.id);
        if (campaigns?.visits)
          console.log(
            `  unverified campaign tags: ${campaigns.visits} visits (pnpm cli checks --connector ${connector.id})`,
          );
        const rejected = await conn.db.$count(
          syncRejects,
          eq(syncRejects.connectorId, connector.id),
        );
        if (rejected > 0)
          console.log(
            `  set aside: ${rejected} rows from ${serviceName(connector.type)} could not be read (pnpm cli rejects --connector ${connector.id})`,
          );
        if (last) {
          console.log(
            `  last run: ${last.status} (${last.trigger}) started ${last.startedAt.toISOString()}` +
              (last.error ? ` — ${last.error}` : ""),
          );
        }
      }
      const review = await umamiAddressReview(conn.db);
      if (review.length)
        console.log(
          `\n${review.length} Umami connectors were added before address checks: review them once with pnpm cli connector umami-addresses`,
        );
    } finally {
      await conn.close();
    }
  },
};
