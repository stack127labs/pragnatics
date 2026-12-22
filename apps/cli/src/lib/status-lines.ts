// The lines `status` and other commands print for each kind of connector.

import {
  AD_NETWORKS,
  type AdType,
  adSettings,
  BING_LIMITS,
  BigQueryClient,
  checkBigQuery,
  Ga4Client,
  GSC_LIMITS,
  ga4Config,
  type parseServiceAccount,
} from "@pragnatics/connectors";
import { GeoLookup, readGeoSettings } from "@pragnatics/core";
import type { createDb } from "@pragnatics/db";
import {
  adsSummary,
  type BigQueryState,
  bigQueryState,
  bingSummary,
  copiedSpans,
  ga4Summary,
  githubSummary,
  gscSummary,
  type HistoryEstimate,
  propertyChangeNotes,
  tagStatus,
  tooBigNote,
} from "@pragnatics/sync";
import { eq, sql } from "drizzle-orm";
import { type Conn, connectors, syncRejects, type syncRuns, type syncState } from "./db.ts";

/** The status lines of an ad network connector. */
export async function adsStatus(
  conn: ReturnType<typeof createDb>,
  connector: typeof connectors.$inferSelect,
  cursors: (typeof syncState.$inferSelect)[],
  last: typeof syncRuns.$inferSelect | undefined,
) {
  const type = connector.type as AdType;
  const settings = adSettings(type, connector.config);
  console.log(
    `  ${AD_NETWORKS[type].title}: ${settings.domain ?? settings.id} (${settings.id}), days in ${settings.timeZone ?? "a time zone the network does not give"}, ${settings.pageLimit} pages a day`,
  );
  const cursor = (stream: string) =>
    cursors.find((c) => c.stream === stream)?.cursor?.toISOString() ?? "never";
  console.log(`  daily job last done: ${cursor("ads_daily")}`);
  console.log(`  first copy done: ${cursor("ads_history")}`);
  const [d] = await conn.db.execute<{
    days: number;
    first: string | null;
    newest: string | null;
    fresh: number;
    capped: number;
    pending: number;
  }>(sql`
    select count(*)::int as days, min(date)::text as first, max(date)::text as newest,
      count(*) filter (where state = 'fresh')::int as fresh,
      count(*) filter (where pages_capped)::int as capped,
      count(*) filter (where not pages)::int as pending
    from ad_day_state where connector_id = ${connector.id}`);
  if (!d?.days) console.log("  stored: nothing yet");
  else
    console.log(
      `  stored: ${d.days} days (${d.first} to ${d.newest}), ${d.fresh} read again until final, ${AD_NETWORKS[type].pages ? `${d.pending} without pages yet` : "no page rows (the network gives none)"}${d.capped ? `, ${d.capped} at the page limit` : ""}`,
    );
  const currencies = await conn.db.execute<{ currency: string; revenue: string }>(sql`
    select currency, sum(revenue)::text as revenue from ad_daily
    where connector_id = ${connector.id} group by currency order by currency`);
  for (const c of currencies) console.log(`  revenue stored: ${c.revenue ?? 0} ${c.currency}`);
  const rejected = await conn.db.$count(syncRejects, eq(syncRejects.connectorId, connector.id));
  if (rejected > 0)
    console.log(`  set aside: ${rejected} rows (pnpm cli rejects --connector ${connector.id})`);
  if (last)
    console.log(
      `  last run: ${last.status} (${last.trigger}) started ${last.startedAt.toISOString()}` +
        (last.error ? ` — ${last.error}` : last.stats.ads ? ` — ${adsSummary(last.stats)}` : ""),
    );
}

/** The status lines of a Search Console connector. */
export async function gscStatus(
  conn: ReturnType<typeof createDb>,
  connector: typeof connectors.$inferSelect,
  cursors: (typeof syncState.$inferSelect)[],
  last: typeof syncRuns.$inferSelect | undefined,
) {
  const config = connector.config as {
    siteUrl?: string;
    inspectLimit?: number;
    queryPageLimit?: number;
  };
  console.log(
    `  property: ${config.siteUrl}, URL inspection: ${config.inspectLimit ?? GSC_LIMITS.inspectLimit.default} pages a week, query pages: ${config.queryPageLimit ?? GSC_LIMITS.queryPageLimit.default} a day`,
  );
  const cursor = (stream: string) =>
    cursors.find((c) => c.stream === stream)?.cursor?.toISOString() ?? "never";
  console.log(`  daily job last done: ${cursor("gsc_daily")}`);
  console.log(`  first copy of 16 months done: ${cursor("gsc_history")}`);
  console.log(`  URL inspection last done: ${cursor("gsc_weekly")}`);
  const types = await conn.db.execute<{
    type: string;
    days: number;
    first: string;
    newest: string;
    fresh: number;
    capped: number;
  }>(sql`
    select d.search_type as type, count(*)::int as days, min(d.date)::text as first,
      max(d.date)::text as newest,
      count(*) filter (where s.state = 'fresh')::int as fresh,
      count(*) filter (where cardinality(s.row_cap) > 0)::int as capped
    from gsc_daily d left join gsc_day_state s on s.connector_id = d.connector_id
      and s.search_type = d.search_type and s.date = d.date
    where d.connector_id = ${connector.id} group by d.search_type order by d.search_type`);
  if (!types.length) console.log("  stored: nothing yet");
  for (const t of types)
    console.log(
      `  stored ${t.type}: ${t.days} days (${t.first} to ${t.newest}, Pacific), ${t.fresh} still fresh${t.capped ? `, ${t.capped} at Google's row limit` : ""}`,
    );
  const rejected = await conn.db.$count(syncRejects, eq(syncRejects.connectorId, connector.id));
  if (rejected > 0)
    console.log(
      `  set aside: ${rejected} Search Console rows or pages (pnpm cli rejects --connector ${connector.id})`,
    );
  if (last)
    console.log(
      `  last run: ${last.status} (${last.trigger}) started ${last.startedAt.toISOString()}` +
        (last.error ? ` — ${last.error}` : last.stats.gsc ? ` — ${gscSummary(last.stats)}` : ""),
    );
}

/** The BigQuery export lines of a GA4 connector. */
export function printBigQuery(state: BigQueryState | null) {
  if (!state) {
    console.log("  BigQuery export: not checked yet (the next sync checks it)");
    return;
  }
  console.log(`  BigQuery export: ${state.status}, checked ${state.checkedAt}`);
  console.log(`    ${state.message}`);
  const copied = copiedSpans(state);
  if (copied.length)
    console.log(
      `    raw days (copied from BigQuery): ${copied.map(([a, b]) => (a === b ? a : `${a} to ${b}`)).join(", ")}; every other day is totals from the Data API`,
    );
  if (state.keyEvents?.length)
    console.log(`    key events: ${state.keyEvents.map((k) => k.name).join(", ")}`);
  const big = tooBigNote(state);
  if (big) console.log(`    ${big}`);
  if (state.lastError && state.retryAt)
    console.log(`    last copy failed (${state.lastError}); tries again after ${state.retryAt}`);
}

/** A one-line BigQuery check with a key being saved (not stored: the sync stores its own check). */
export async function tellBigQuery(
  key: ReturnType<typeof parseServiceAccount>,
  propertyId: string,
) {
  try {
    const link = await checkBigQuery(
      new Ga4Client({ key }),
      new BigQueryClient({ key }),
      propertyId,
      new Date(),
    );
    console.log(`  BigQuery export: ${link.status}. ${link.message}`);
  } catch (error) {
    console.log(`  BigQuery export: not checked (${(error as Error).message})`);
  }
}

/** The status lines of a GA4 connector. */
export async function ga4Status(
  conn: ReturnType<typeof createDb>,
  connector: typeof connectors.$inferSelect,
  cursors: (typeof syncState.$inferSelect)[],
  last: typeof syncRuns.$inferSelect | undefined,
) {
  const config = ga4Config(connector.config);
  console.log(
    `  property: ${config.propertyId}, time zone ${config.timeZone}, currency ${config.currency}, page split: up to ${config.splitLimit} rows a request, BigQuery: up to ${config.bigQueryMaxGb} GB a day table${config.serviceLevel === "GOOGLE_ANALYTICS_360" ? ", Analytics 360" : ""}`,
  );
  for (const note of propertyChangeNotes(connector.config)) console.log(`  ${note}`);
  if (typeof connector.config.firstDay === "string")
    console.log(`  first day with data: ${connector.config.firstDay}`);
  const cursor = (stream: string) =>
    cursors.find((c) => c.stream === stream)?.cursor?.toISOString() ?? "never";
  console.log(`  daily job last done: ${cursor("ga4_daily")}`);
  console.log(`  first copy done: ${cursor("ga4_history")}`);
  console.log(`  week and month users per breakdown done: ${cursor("ga4_periods")}`);
  printBigQuery(bigQueryState(connector.config));
  const pause = cursors.find((c) => c.stream === "properties")?.cursor;
  if (pause && pause > new Date()) console.log(`  waiting for GA4 until ${pause.toISOString()}`);
  const [stored] = await conn.db.execute<{
    days: number;
    first: string | null;
    newest: string | null;
    cut: number;
    pages: number;
  }>(sql`
    select count(*)::int as days, min(date)::text as first, max(date)::text as newest,
      (select count(*)::int from totals_day_state where connector_id = ${connector.id}
        and period = 'day' and kind = 'page_split' and row_limit) as cut,
      (select count(*)::int from totals_breakdowns where connector_id = ${connector.id}
        and kind = 'page') as pages
    from totals_days where connector_id = ${connector.id}`);
  console.log(
    stored?.days
      ? `  stored: ${stored.days} days (${stored.first} to ${stored.newest}, ${config.timeZone}), ${stored.pages} page rows${stored.cut ? `, ${stored.cut} days at the page split limit` : ""}`
      : "  stored: nothing yet",
  );
  const rejected = await conn.db.$count(syncRejects, eq(syncRejects.connectorId, connector.id));
  if (rejected > 0)
    console.log(`  set aside: ${rejected} GA4 rows (pnpm cli rejects --connector ${connector.id})`);
  if (last)
    console.log(
      `  last run: ${last.status} (${last.trigger}) started ${last.startedAt.toISOString()}` +
        (last.error ? ` — ${last.error}` : last.stats.ga4 ? ` — ${ga4Summary(last.stats)}` : ""),
    );
}

/** The status lines of a GitHub connector. */
export async function githubStatus(
  conn: ReturnType<typeof createDb>,
  connector: typeof connectors.$inferSelect,
  cursors: (typeof syncState.$inferSelect)[],
  last: typeof syncRuns.$inferSelect | undefined,
) {
  const config = connector.config as { repo?: string; repoId?: number };
  console.log(`  repo: ${config.repo} (ID ${config.repoId})`);
  const cursor = (stream: string) =>
    cursors.find((c) => c.stream === stream)?.cursor?.toISOString() ?? "never";
  console.log(`  daily job last done: ${cursor("github_daily")}`);
  console.log(`  full history copied: ${cursor("github_history")}`);
  const [counts] = await conn.db.execute<{
    stars: number;
    commits: number;
    issues: number;
    days: number;
  }>(sql`
    select (select count(*)::int from github_stars where connector_id = ${connector.id}) as stars,
      (select count(*)::int from github_commits where connector_id = ${connector.id}) as commits,
      (select count(*)::int from github_issues where connector_id = ${connector.id}) as issues,
      (select count(*)::int from github_traffic where connector_id = ${connector.id}) as days`);
  console.log(
    `  stored: ${counts?.stars ?? 0} stars, ${counts?.commits ?? 0} commits, ${counts?.issues ?? 0} issues and PRs, ${counts?.days ?? 0} traffic days`,
  );
  const rejected = await conn.db.$count(syncRejects, eq(syncRejects.connectorId, connector.id));
  if (rejected > 0)
    console.log(
      `  set aside: ${rejected} GitHub rows (pnpm cli rejects --connector ${connector.id})`,
    );
  if (last)
    console.log(
      `  last run: ${last.status} (${last.trigger}) started ${last.startedAt.toISOString()}` +
        (last.error
          ? ` — ${last.error}`
          : last.stats.github
            ? ` — ${githubSummary(last.stats)}`
            : ""),
    );
}

export const n = (x: number) => Math.round(x).toLocaleString("en-US");

export function duration(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** The history copy estimate in plain lines: when each stage is ready. */
export function describeEstimate(e: HistoryEstimate | null, service: string) {
  if (!e) return ["Time left: not measured yet"];
  const when = (stage: "mainData" | "checks" | "properties") => {
    const seconds = e[stage];
    if (seconds === null) return "not measured yet";
    if (seconds === 0) return "ready";
    return `${e.atLeast[stage] ? "at least " : "about "}${duration(seconds)}`;
  };
  return [
    `Main data (pageviews, visits, visitors, events): ${when("mainData")}${e.pageviewsLeft ? ` (${n(e.pageviewsLeft)} pageviews left)` : ""}`,
    `Checked against ${service}: ${when("checks")}${e.checkDaysLeft ? ` (${n(e.checkDaysLeft)} days left)` : ""}`,
    `Event properties: ${when("properties")}${e.propertyEventsLeft ? ` (${n(e.propertyEventsLeft)} events left)` : ""}`,
  ];
}

/** The status lines of a Bing connector. */
export async function bingStatus(
  conn: ReturnType<typeof createDb>,
  connector: typeof connectors.$inferSelect,
  cursors: (typeof syncState.$inferSelect)[],
  last: typeof syncRuns.$inferSelect | undefined,
) {
  const config = connector.config as { siteUrl?: string; pageLimit?: number; pairLimit?: number };
  console.log(
    `  site: ${config.siteUrl}, weekly limits: ${config.pageLimit ?? BING_LIMITS.pageLimit.default} pages, ${config.pairLimit ?? BING_LIMITS.pairLimit.default} pairs`,
  );
  const cursor = (stream: string) =>
    cursors.find((c) => c.stream === stream)?.cursor?.toISOString() ?? "never";
  console.log(`  daily job last done: ${cursor("bing_daily")}`);
  console.log(`  weekly job last done for week: ${cursor("bing_weekly").slice(0, 10)}`);
  const [counts] = await conn.db.execute<{
    days: number;
    latest: string | null;
    week: string | null;
  }>(sql`
    select (select count(*)::int from bing_daily where connector_id = ${connector.id}) as days,
      (select max(day)::text from bing_daily where connector_id = ${connector.id}) as latest,
      (select max(week)::text from bing_pages where connector_id = ${connector.id}) as week`);
  console.log(
    `  stored: ${counts?.days ?? 0} days (newest ${counts?.latest ?? "-"}), newest week ${counts?.week ?? "-"}`,
  );
  const rejected = await conn.db.$count(syncRejects, eq(syncRejects.connectorId, connector.id));
  if (rejected > 0)
    console.log(
      `  set aside: ${rejected} Bing rows or pages (pnpm cli rejects --connector ${connector.id})`,
    );
  if (last)
    console.log(
      `  last run: ${last.status} (${last.trigger}) started ${last.startedAt.toISOString()}` +
        (last.error ? ` — ${last.error}` : last.stats.bing ? ` — ${bingSummary(last.stats)}` : ""),
    );
}

/** Where the tag's script and hits are, from this server's settings. */
export function tagAddresses() {
  const port = process.env.PRAGNATICS_API_PORT?.trim() || "3100";
  const publicUrl = (
    process.env.PRAGNATICS_PUBLIC_URL?.trim() || `http://127.0.0.1:${port}`
  ).replace(/\/+$/, "");
  return {
    publicUrl,
    scriptPath: process.env.PRAGNATICS_SCRIPT_PATH?.trim() || "/p.js",
    collectPath: process.env.PRAGNATICS_COLLECT_PATH?.trim() || "/api/p",
  };
}

/** The tag's status, with the addresses this server's settings give. */
export async function printTagStatus(conn: Conn, connectorId: string) {
  const [row] = await conn.db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!row) throw new Error(`No connector with ID ${connectorId}`);
  const geoSettings = readGeoSettings(process.env);
  const geo = new GeoLookup(geoSettings);
  await geo.load();
  const s = await tagStatus(conn.db, row, tagAddresses(), geo.status());
  console.log(`  Site ID: ${s.siteId}`);
  console.log("  Put this in every page's <head>:");
  console.log(`    ${s.snippet}`);
  console.log(`  Hits go to ${s.collectUrl}`);
  console.log(
    `  Last 24 hours: ${s.hitsLast24h} hits counted; not counted: ${s.dropped24h.bots} bots, ${s.dropped24h.domains} other domains, ${s.dropped24h.optOut} opt-outs, ${s.dropped24h.rateLimited} over the rate limit, ${s.dropped24h.invalid} refused by the database, ${s.dropped24h.lost} lost while the database was down or busy. Last hit: ${s.lastHitAt ?? "none yet"}.`,
  );
  console.log(
    `  Locations: ${
      s.geo.source === "none"
        ? geoSettings.source === "none"
          ? "off (PRAGNATICS_GEO_DB=none)"
          : `none yet (the worker downloads the database into ${geoSettings.dir})`
        : `${s.geo.source === "dbip" ? "DB-IP Lite" : "MaxMind GeoLite"}, updated ${s.geo.updatedAt}. ${s.geo.credit ? `${s.geo.credit.text} (${s.geo.credit.url})` : ""}`
    }`,
  );
}

/** A connector's keys in one line: whose they are and whether they last worked. */
export async function keysLine(conn: Conn, connectorId: string) {
  const keys = await conn.db.execute<{ name: string; ok: string | null; error: string | null }>(sql`
    select p.name, k.last_ok_at::text as ok, k.last_error as error from connector_credentials k
    join projects p on p.id = k.project_id where k.connector_id = ${connectorId}
    order by k.created_at`);
  if (!keys.length) return "none";
  return keys
    .map(
      (k) =>
        `from "${k.name}" (${k.error ? `refused: ${k.error}` : k.ok ? `last worked ${new Date(k.ok).toISOString()}` : "not used yet"})`,
    )
    .join(", ");
}
