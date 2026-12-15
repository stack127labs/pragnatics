// Pragnatics CLI. Secrets are never passed on the command line: commands take the
// NAME of an environment variable that holds the value (for example
// --api-key-env UMAMI_API_KEY).

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  AnalyticsEngine,
  analyticsDir,
  analyticsWaiting,
  dropChunkedParts,
  markAllAnalytics,
  refreshAllAnalytics,
  refreshAnalytics,
} from "@pragnatics/analytics";
import {
  AD_NETWORKS,
  AD_TYPES,
  type AdType,
  adSettings,
  BING_LIMITS,
  BigQueryClient,
  BingClient,
  bingConfig,
  checkBigQuery,
  Ga4Client,
  GSC_LIMITS,
  ga4Config,
  ga4Key,
  gscConfig,
  isAdType,
  parseServiceAccount,
  serviceName,
  type UmamiAuth,
} from "@pragnatics/connectors";
import {
  backfillVisitSummaries,
  deferredCampaigns,
  GeoLookup,
  PRAGNATICS_VERSION,
  projectSlugBase,
  projectTimeZone,
  projectWeekStart,
  RELEASE_CHANNEL,
  readGeoSettings,
  TAG_SALT_PERIODS,
  type TagSaltPeriod,
  tagConfig,
} from "@pragnatics/core";
import { WEEK_START_NAMES, type WeekStart } from "@pragnatics/core/range";
import {
  ANALYTICS_TYPES,
  analyticsConnector,
  assertDatabaseCurrent,
  checkDatabase,
  connectorProjects,
  createDb,
  deleteConnector,
  inArray,
  pauseReason,
  requireEnv,
  schema,
  setPrimary,
  unlinkConnector,
} from "@pragnatics/db";
import { checkTag, readSite, siteStatus } from "@pragnatics/site-reader";
import {
  addPages,
  addRule,
  type Breakdown,
  type Compare,
  capabilities,
  createGroup,
  deleteGroup,
  detail,
  eventProperties as eventPropertyNames,
  groupPages,
  keyEvents,
  listGroups,
  overTime,
  overview,
  type Preset,
  parseFilter,
  parseMetricFilter,
  type RuleKind,
  removePages,
  removeRule,
  renameGroup,
  type StatsQuery,
  type Step,
  setBreadcrumbLevels,
  top,
} from "@pragnatics/stats";
import {
  type AddResult,
  type AdKey,
  adCurrency,
  addConnector,
  adSecret,
  adsSummary,
  type BigQueryState,
  bigQueryState,
  bingSummary,
  changeProjectPageRules,
  changeSettings,
  copiedSpans,
  copyHistory,
  estimateHistory,
  ga4Help,
  ga4PropertyId,
  ga4RangeVisitors,
  ga4Summary,
  githubSummary,
  gscSummary,
  type HistoryEstimate,
  historyCopyStatus,
  inSpans,
  pauseText,
  projectPageSettings,
  propertyChangeNotes,
  recentTurns,
  resumeRetention,
  retentionPause,
  runDueConnectors,
  runPageKeyRecounts,
  saveBigQueryCheck,
  serviceClients,
  setConnectorKey,
  setUmamiAddressAccess,
  storageStatus,
  syncConnector,
  tagStatus,
  tooBigNote,
  umamiAddressReview,
  withKeys,
  workLeft,
} from "@pragnatics/sync";
import { desc, eq, sql } from "drizzle-orm";
import { commandName } from "./aliases.ts";
import * as people from "./people.ts";

/**
 * Brings the counting copy of the connector a question reads (`connector`, else
 * the project's primary) up to date before answering (at most 5 minutes).
 */
async function freshCounts(
  conn: ReturnType<typeof createDb>,
  projectId: string,
  connector?: string,
) {
  const { id } = await analyticsConnector(conn.db, projectId, connector);
  const result = await refreshAnalytics(conn, id, {
    deadline: new Date(Date.now() + 5 * 60_000),
  });
  if (result.parts)
    console.error(
      `Counting copy: updated ${result.parts} parts in ${(result.ms / 1000).toFixed(1)} s`,
    );
  if (result.waiting)
    console.error(
      `Counting copy: ${result.waiting} parts still waiting, so the newest data may be missing. Run pnpm cli analytics refresh.`,
    );
  // GA4's own visitors for any range, when the
  // key that decrypts connector keys is set.
  const key = process.env.PRAGNATICS_SECRET_KEY;
  return {
    db: conn.db,
    analytics: new AnalyticsEngine(),
    ...(key ? { rangeVisitors: ga4RangeVisitors({ db: conn.db, secretKey: key }) } : {}),
  };
}

const {
  projects,
  connectors,
  syncState,
  syncRuns,
  syncChecks,
  syncRejects,
  pageviews,
  visits,
  visitors,
  events,
  eventProperties,
} = schema;

const [command = "status", ...rest] = process.argv.slice(2);

function args(options: NonNullable<Parameters<typeof parseArgs>[0]>["options"]) {
  return parseArgs({ args: rest, options, allowPositionals: false }).values as Record<
    string,
    string | boolean | undefined
  >;
}

function need(values: Record<string, unknown>, name: string): string {
  const value = values[name];
  if (typeof value !== "string" || value === "") throw new Error(`Missing --${name}`);
  return value;
}

function fromEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Environment variable ${name} is empty or not set`);
  return value;
}

const list = (value: unknown) =>
  typeof value === "string"
    ? value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

function db() {
  return createDb(requireEnv("DATABASE_URL"));
}

/** Umami credentials from env variable names: an API key, or username and password. */
function umamiAuth(values: Record<string, unknown>): UmamiAuth {
  if (typeof values["api-key-env"] === "string") return { apiKey: fromEnv(values["api-key-env"]) };
  if (typeof values["username-env"] === "string" && typeof values["password-env"] === "string")
    return {
      username: fromEnv(values["username-env"]),
      password: fromEnv(values["password-env"]),
    };
  throw new Error("Give --api-key-env NAME, or --username-env NAME and --password-env NAME");
}

/** A whole number option, or undefined when not given. */
function whole(values: Record<string, unknown>, name: string): number | undefined {
  const value = values[name];
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`--${name} must be a whole number`);
  return number;
}

/** Bing limits from --page-limit and --pair-limit, checked like stored settings. */
function bingLimits(values: Record<string, unknown>) {
  const limits: { pageLimit?: number; pairLimit?: number } = {};
  const pages = whole(values, "page-limit");
  const pairs = whole(values, "pair-limit");
  if (pages !== undefined) limits.pageLimit = pages;
  if (pairs !== undefined) limits.pairLimit = pairs;
  bingConfig({ siteUrl: "https://example.com/", ...limits });
  return limits;
}

/** Search Console limits from --inspect-limit and --query-page-limit, checked like stored settings. */
function gscLimits(values: Record<string, unknown>) {
  const limits: { inspectLimit?: number; queryPageLimit?: number } = {};
  const inspect = whole(values, "inspect-limit");
  const pairs = whole(values, "query-page-limit");
  if (inspect !== undefined) limits.inspectLimit = inspect;
  if (pairs !== undefined) limits.queryPageLimit = pairs;
  gscConfig({ siteUrl: "sc-domain:example.com", ...limits });
  return limits;
}

/** An ad network named with --network. */
function adNetwork(values: Record<string, unknown>): AdType {
  const network = need(values, "network");
  if (!isAdType(network)) throw new Error(`--network must be one of ${AD_TYPES.join(", ")}`);
  return network;
}

/** The options each ad network's key is read from (environment variable names). */
const AD_KEY_OPTIONS = {
  "refresh-token-env": { type: "string" },
  "token-env": { type: "string" },
  "api-key-env": { type: "string" },
  "client-id-env": { type: "string" },
  "client-secret-env": { type: "string" },
  "key-env": { type: "string" },
  "publisher-id": { type: "string" },
  "client-id": { type: "string" },
  currency: { type: "string" },
} as const;

/** An ad network's key from environment variables, or null when none is given. */
function adKeyFrom(type: AdType, v: Record<string, unknown>): AdKey | null {
  const env = (name: string) => (typeof v[name] === "string" ? fromEnv(v[name] as string) : null);
  switch (type) {
    case "adsense": {
      const refreshToken = env("refresh-token-env");
      return refreshToken ? { type, refreshToken } : null;
    }
    case "mediavine": {
      const token = env("token-env");
      return token ? { type, token } : null;
    }
    case "ezoic": {
      const apiKey = env("api-key-env");
      return apiKey ? { type, apiKey } : null;
    }
    case "raptive": {
      const clientId = env("client-id-env");
      const clientSecret = env("client-secret-env");
      if (!clientId && !clientSecret) return null;
      if (!clientId || !clientSecret)
        throw new Error("Raptive needs both --client-id-env NAME and --client-secret-env NAME");
      return { type, clientId, clientSecret };
    }
    case "gam": {
      const key = env("key-env");
      return key ? { type, key } : null;
    }
    case "mgid": {
      const token = env("token-env");
      if (!token) return null;
      const clientId = typeof v["client-id"] === "string" ? v["client-id"].trim() : "";
      if (!clientId) throw new Error("MGID needs --client-id ID with --token-env NAME");
      return { type, clientId, token, ...currencyOption(v) };
    }
    case "sovrn": {
      const apiKey = env("api-key-env");
      if (!apiKey) return null;
      const publisherId = typeof v["publisher-id"] === "string" ? v["publisher-id"].trim() : "";
      if (!publisherId) throw new Error("Sovrn needs --publisher-id ID with --api-key-env NAME");
      return { type, publisherId, apiKey };
    }
    case "freestar": {
      const token = env("token-env");
      return token ? { type, token, ...currencyOption(v) } : null;
    }
  }
}

/** --currency CODE (MGID and Freestar: their APIs don't say their currency). Checked by setup. */
const currencyOption = (v: Record<string, unknown>) =>
  typeof v.currency === "string" && v.currency.trim() ? { currency: v.currency.trim() } : {};

const AD_KEY_HELP: Record<AdType, string> = {
  adsense:
    "--refresh-token-env NAME (a refresh token from Sign in with Google in the app; the server needs PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID and _SECRET)",
  mediavine: "--token-env NAME (a Mediavine personal access token)",
  ezoic: "--api-key-env NAME (the Ezoic API key)",
  raptive: "--client-id-env NAME --client-secret-env NAME (a Raptive Creator API credential)",
  gam: "--key-env NAME (a Google service account key file's JSON; add its email as a user in Ad Manager)",
  mgid: "--client-id ID --token-env NAME --currency CODE (the MGID client ID and API token, and the ISO 4217 currency of the account's revenue, e.g. USD: MGID's API doesn't say it)",
  sovrn: "--publisher-id ID --api-key-env NAME (the Sovrn Publisher ID and an Ad Exchange API key)",
  freestar:
    "--token-env NAME --currency CODE (a Freestar API token: Site Configuration → API Tokens, and the ISO 4217 currency of the account's revenue, e.g. USD: Freestar's API doesn't say it)",
};

/** The status lines of an ad network connector. */
async function adsStatus(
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
async function gscStatus(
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

/** The GA4 limits from --split-limit and --bigquery-max-gb, checked like stored settings. */
function ga4Limits(values: Record<string, unknown>) {
  const split = whole(values, "split-limit");
  const maxGb = whole(values, "bigquery-max-gb");
  const limits = {
    ...(split === undefined ? {} : { splitLimit: split }),
    ...(maxGb === undefined ? {} : { bigQueryMaxGb: maxGb }),
  };
  ga4Config({ propertyId: "1", ...limits });
  return limits;
}

/** The BigQuery export lines of a GA4 connector. */
function printBigQuery(state: BigQueryState | null) {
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
async function tellBigQuery(key: ReturnType<typeof parseServiceAccount>, propertyId: string) {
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
async function ga4Status(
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

/** --type website|github; website when left out. */
function projectType(value: unknown): schema.ProjectType {
  if (value === undefined) return "website";
  if (!(schema.PROJECT_TYPES as readonly unknown[]).includes(value))
    throw new Error(`--type must be ${schema.PROJECT_TYPES.join(" or ")}`);
  return value as schema.ProjectType;
}

/** The status lines of a GitHub connector. */
async function githubStatus(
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

const n = (x: number) => Math.round(x).toLocaleString("en-US");

function duration(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** The history copy estimate in plain lines: when each stage is ready. */
function describeEstimate(e: HistoryEstimate | null, service: string) {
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
async function bingStatus(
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

type Conn = ReturnType<typeof createDb>;

const secretKey = () => requireEnv("PRAGNATICS_SECRET_KEY");

/** What an add command did, in the lines the CLI has always printed. */
function printAdded(result: AddResult, v: Record<string, unknown>) {
  const { connector } = result;
  if (result.linked) {
    console.log(
      `Linked the connector already in Pragnatics: ${connector.name} (${connector.id}). Its data is there at once; no new copy is made. It keeps its own settings.`,
    );
    const aligned = result.pageRulesAligned;
    if (aligned)
      console.log(
        `  Page rules: ${aligned.kept === "project" ? "the connector now keeps this project's" : "this project now keeps the connector's"} (${Object.keys(aligned.changed).join(", ")} changed); ${aligned.connectorIds.length} connector(s) count their stored pages again.`,
      );
  } else {
    console.log(
      connector.type === "pragnatics"
        ? `New connector: ${connector.name} (${connector.id}). Hits are counted as they arrive.`
        : `New connector: ${connector.name} (${connector.id}). The first copy starts with the next sync.`,
    );
    const given = ["hostnames", "query-allowlist", ...Object.keys(PAGE_RULE_FLAGS)]
      .filter((k) => k !== "page-rules")
      .some((k) => v[k] !== undefined);
    if (result.pageRulesFromPrimary)
      console.log(
        `  Page rules copied from the project's other website connectors${given ? "; the page rule flags are not used (change them with project page-rules)" : ""}.`,
      );
  }
  if (result.primary) console.log("  It is the project's primary analytics connector.");
}

/** Page rule flags of add-* commands, for the project's first website connector. */
const PAGE_RULE_FLAGS = {
  /** A connector already in Pragnatics with other page rules: which set both keep. */
  "page-rules": { type: "string" },
  "case-sensitive": { type: "boolean" },
  "keep-slashes": { type: "boolean" },
  "merge-hostnames": { type: "boolean" },
} as const;

/**
 * --hostnames, --query-allowlist, --case-sensitive, --keep-slashes and
 * --merge-hostnames, for a project without a website connector yet (later
 * ones copy the project's rules). No --hostnames: the service's own.
 */
const pageRules = (v: Record<string, unknown>) => ({
  hostnames: list(v.hostnames),
  queryAllowlist: list(v["query-allowlist"]),
  ...(v["case-sensitive"] ? { lowercasePaths: false } : {}),
  ...(v["keep-slashes"] ? { mergeSlashes: false } : {}),
  ...(v["merge-hostnames"] ? { mergeHostnames: true } : {}),
  ...(v["page-rules"] === undefined ? {} : { pageRules: linkRules(v["page-rules"]) }),
});

/** --page-rules: project or connector. */
function linkRules(value: unknown): "project" | "connector" {
  if (value === "project" || value === "connector") return value;
  throw new Error(
    "--page-rules takes project (keep this project's) or connector (use the connector's)",
  );
}

/** yes/no (or true/false, on/off) as a boolean, for page rule flags. */
function yesNo(value: unknown, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  const text = String(value).toLowerCase();
  if (["yes", "true", "on"].includes(text)) return true;
  if (["no", "false", "off"].includes(text)) return false;
  throw new Error(`--${flag} takes yes or no`);
}

/** The tag's settings flags (add-pragnatics, set-pragnatics). */
const TAG_FLAGS = {
  "salt-period": { type: "string" },
  "filter-bots": { type: "string" },
  "respect-dnt": { type: "string" },
  "respect-gpc": { type: "string" },
} as const;

function tagFlags(v: Record<string, unknown>) {
  const out: {
    saltPeriod?: TagSaltPeriod;
    filterBots?: boolean;
    respectDnt?: boolean;
    respectGpc?: boolean;
  } = {};
  const period = v["salt-period"];
  if (period !== undefined) {
    if (!(TAG_SALT_PERIODS as readonly unknown[]).includes(period))
      throw new Error(`--salt-period takes ${TAG_SALT_PERIODS.join(", ")}`);
    out.saltPeriod = period as TagSaltPeriod;
  }
  const bots = yesNo(v["filter-bots"], "filter-bots");
  if (bots !== undefined) out.filterBots = bots;
  const dnt = yesNo(v["respect-dnt"], "respect-dnt");
  if (dnt !== undefined) out.respectDnt = dnt;
  const gpc = yesNo(v["respect-gpc"], "respect-gpc");
  if (gpc !== undefined) out.respectGpc = gpc;
  return out;
}

/** Where the tag's script and hits are, from this server's settings. */
function tagAddresses() {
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
async function printTagStatus(conn: Conn, connectorId: string) {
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

/** A connector of one type, or a clear error. */
async function connectorOf(conn: Conn, id: string, type: string) {
  const [row] = await conn.db.select().from(connectors).where(eq(connectors.id, id));
  if (row?.type !== type) throw new Error(`No ${type} connector with ID ${id}`);
  return row;
}

/** The project whose key a set command changes: --project, or the only project using it. */
async function keyProject(conn: Conn, connectorId: string, given: unknown) {
  const users = await connectorProjects(conn.db, connectorId);
  const names = users.map((u) => `"${u.name}" (${u.id})`).join(", ");
  if (typeof given === "string") {
    const match = users.find((u) => u.id === given);
    if (!match)
      throw new Error(`Project ${given} does not use this connector. Projects that do: ${names}`);
    return match;
  }
  const [only] = users;
  if (only && users.length === 1) return only;
  throw new Error(
    users.length
      ? `Each project that uses this connector has its own key: give --project ID (${names})`
      : "No project uses this connector. Add it to a project with connector add-umami, add-ga4, add-gsc, add-bing, add-ads or add-github.",
  );
}

/** A connector's keys in one line: whose they are and whether they last worked. */
async function keysLine(conn: Conn, connectorId: string) {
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

/** Whether the project is a GitHub one: page rules and the site reader are for websites. */
async function isGithubProject(conn: ReturnType<typeof db>, projectId: string) {
  const [p] = await conn.db
    .select({ type: projects.type })
    .from(projects)
    .where(eq(projects.id, projectId));
  return p?.type === "github";
}
const GITHUB_NO_PAGES =
  "This is a GitHub project: page rules are for website connectors, so they don't apply here.";
const GITHUB_NO_SITE =
  "This is a GitHub project: the site reader reads websites, so it doesn't apply here.";

const commands: Record<string, () => Promise<void>> = {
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

  /** A project. Its type (website or github) is chosen now and never changes. */
  /**
   * The project's page rules (how addresses become page keys), for all its
   * website connectors. With a flag, changes them: stored pages are then
   * re-counted by the worker (or by project recount).
   */
  async "project:page-rules"() {
    const v = args({
      project: { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      "lowercase-paths": { type: "string" },
      "merge-slashes": { type: "string" },
      "merge-hostnames": { type: "string" },
    });
    const projectId = need(v, "project");
    const changes: Record<string, unknown> = {};
    if (v.hostnames !== undefined) changes.hostnames = list(v.hostnames);
    if (v["query-allowlist"] !== undefined) changes.queryAllowlist = list(v["query-allowlist"]);
    for (const [flag, key] of [
      ["lowercase-paths", "lowercasePaths"],
      ["merge-slashes", "mergeSlashes"],
      ["merge-hostnames", "mergeHostnames"],
    ] as const) {
      const value = yesNo(v[flag], flag);
      if (value !== undefined) changes[key] = value;
    }
    const conn = db();
    try {
      if (await isGithubProject(conn, projectId)) {
        console.log(GITHUB_NO_PAGES);
        if (Object.keys(changes).length) process.exitCode = 1;
        return;
      }
      if (Object.keys(changes).length) {
        const { changed, recount } = await changeProjectPageRules(conn.db, projectId, changes);
        if (!Object.keys(changed).length) console.log("No change: the page rules were already so.");
        for (const [key, c] of Object.entries(changed))
          console.log(`${key}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`);
        if (recount.length)
          console.log(
            `Stored pages of ${recount.map((r) => r.name).join(", ")} are re-counted by the worker's next run (or now: pnpm cli project recount --project ${projectId}).`,
          );
      }
      const s = await projectPageSettings(conn.db, projectId);
      const r = s.rules;
      const yes = (b: boolean) => (b ? "yes" : "no");
      console.log(
        [
          `Hostnames: ${r.hostnames.join(", ") || "(any)"}`,
          `Query parameters kept: ${r.queryAllowlist.join(", ") || "(none)"}`,
          `Treat /About and /about as the same page: ${yes(r.lowercasePaths)}`,
          `Treat /page and /page/ as the same page: ${yes(r.mergeSlashes)}`,
          `Treat all hostnames as one site: ${yes(r.mergeHostnames)}`,
          ...s.connectors
            .filter((c) => c.recount)
            .map(
              (c) =>
                `${c.name}: re-count waiting since ${c.recount?.since}${c.recount?.error ? ` (last problem: ${c.recount.error})` : ""}`,
            ),
          ...s.notes,
        ].join("\n"),
      );
    } finally {
      await conn.close();
    }
  },

  /** Re-counts stored page keys now, for connectors whose page rules changed. */
  async "project:recount"() {
    const v = args({ project: { type: "string" }, minutes: { type: "string" } });
    const projectId = need(v, "project");
    const deadline = new Date(Date.now() + Number(v.minutes ?? 30) * 60_000);
    const conn = db();
    try {
      const s = await projectPageSettings(conn.db, projectId);
      // The worker's way: under the maintenance and sync locks, with empty
      // hostnames filled from the service first.
      const results = await runPageKeyRecounts(conn, {
        deadline,
        secretKey: process.env.PRAGNATICS_SECRET_KEY,
        connectorIds: s.connectors.map((c) => c.id),
        log: (m) => console.log(m),
      });
      if (!results.length) console.log("No re-count is waiting.");
      for (const r of results) {
        if (r.status === "stopped")
          console.log(`${r.name}: out of time; run again or let the worker continue.`);
        if (r.status === "busy") {
          console.log(
            `${r.name}: busy (a sync or database maintenance is running); run again later or let the worker continue.`,
          );
          process.exitCode = 1;
        }
        if (r.status === "failed") process.exitCode = 1;
      }
    } finally {
      await conn.close();
    }
  },

  /** Saving a connector's raw rows as totals goes on now after it paused itself. */
  async "retention:resume"() {
    const v = args({ connector: { type: "string" } });
    const connectorId = need(v, "connector");
    const conn = db();
    try {
      console.log(
        (await resumeRetention(conn.db, connectorId))
          ? "Raw data retention goes on from the worker's next run."
          : "Raw data retention was not paused for this connector.",
      );
    } finally {
      await conn.close();
    }
  },

  async "project:add"() {
    const v = args({
      name: { type: "string" },
      type: { type: "string" },
      "time-zone": { type: "string" },
      "week-start": { type: "string" },
    });
    const conn = db();
    try {
      const name = need(v, "name");
      const [row] = await conn.db
        .insert(projects)
        .values({
          name,
          type: projectType(v.type),
          // Any IANA name, saved canonically (Asia/Calcutta → Asia/Kolkata).
          timeZone: v["time-zone"] ? await projectTimeZone(conn.db, v["time-zone"]) : "UTC",
          weekStart: v["week-start"] ? projectWeekStart(v["week-start"]) : 1,
          slug: projectSlugBase(name),
        })
        .returning();
      console.log(
        `Project created: ${row?.name} (${row?.id}), a ${row?.type} project at /p/${row?.slug}`,
      );
    } finally {
      await conn.close();
    }
  },

  /**
   * An Umami website. A website already in Pragnatics is linked after a live
   * check with the given key; otherwise a new connector is made.
   */
  async "connector:add-umami"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      url: { type: "string" },
      "website-id": { type: "string" },
      "api-key-env": { type: "string" },
      "username-env": { type: "string" },
      "password-env": { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "no-events": { type: "boolean" },
      "properties-days": { type: "string" },
      "salt-period": { type: "string" },
    });
    const projectId = need(v, "project");
    // Left out: the default (90 days); "all": all history.
    const given = v["properties-days"] as string | undefined;
    const propertiesDays = given === undefined ? undefined : given === "all" ? null : Number(given);
    if (
      typeof propertiesDays === "number" &&
      (!Number.isSafeInteger(propertiesDays) || propertiesDays < 1 || propertiesDays > 100_000)
    )
      throw new Error('--properties-days must be a whole number of days (1 to 100000) or "all"');
    const saltPeriod = (v["salt-period"] as string | undefined) ?? "month";
    if (!(schema.SALT_PERIODS as readonly string[]).includes(saltPeriod))
      throw new Error(`--salt-period must be ${schema.SALT_PERIODS.join(", ")}`);
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        {
          type: "umami",
          url: need(v, "url"),
          websiteId: need(v, "website-id"),
          auth: umamiAuth(v),
        },
        secretKey(),
        {
          name: v.name as string | undefined,
          ...pageRules(v),
          config: {
            importEvents: !v["no-events"],
            ...(propertiesDays === undefined ? {} : { propertiesDays }),
          },
          saltPeriod: saltPeriod as (typeof schema.SALT_PERIODS)[number],
          // Whoever runs the CLI runs the server: any address, as before.
          umamiAddress: { privateAllowedBy: "cli" },
        },
      );
      printAdded(result, v);
    } finally {
      await conn.close();
    }
  },

  /**
   * An ad network's site or account (AdSense, Mediavine, Ezoic, Raptive, Ad
   * Manager, MGID, Sovrn, Freestar). The
   * key is read from environment variables. Without --site, lists the sites
   * the key can read (or takes the only one).
   */
  async "connector:add-ads"() {
    const v = args({
      project: { type: "string" },
      network: { type: "string" },
      name: { type: "string" },
      site: { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "page-limit": { type: "string" },
      ...AD_KEY_OPTIONS,
    });
    const projectId = need(v, "project");
    const type = adNetwork(v);
    const key = adKeyFrom(type, v);
    if (!key) throw new Error(`Give the key: ${AD_KEY_HELP[type]}`);
    // MGID and Freestar: the currency is checked before any call.
    adCurrency(key);
    const pageLimit = whole(v, "page-limit");
    let site = v.site as string | undefined;
    if (!site) {
      const sites = await serviceClients.ads(type, adSecret(key), null).sites();
      const list = sites
        .map((s) => `${s.id}${(s.domain ?? s.name) ? ` (${s.domain ?? s.name})` : ""}`)
        .join(", ");
      if (sites.length !== 1 || type === "adsense")
        throw new Error(
          sites.length
            ? `Give --site. The key can read: ${list}${type === "adsense" ? ". pub-… alone is the whole account" : ""}`
            : "The key can read no site.",
        );
      site = sites[0]?.id ?? "";
    }
    const conn = db();
    try {
      const result = await addConnector(conn.db, projectId, { ...key, site }, secretKey(), {
        name: v.name as string | undefined,
        ...pageRules(v),
        config: pageLimit === undefined ? {} : { pageLimit },
      });
      printAdded(result, v);
      if (!result.linked)
        console.log(
          "  The first sync copies up to 3 years of revenue, newest first, then reads the last 3 days again every day, and older days' totals until they are final. pnpm cli status shows how far it is.",
        );
    } finally {
      await conn.close();
    }
  },

  /** A project's new key for an ad connector, or a new page limit. The site cannot change. */
  async "connector:set-ads"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "page-limit": { type: "string" },
      ...AD_KEY_OPTIONS,
    });
    const conn = db();
    try {
      const id = need(v, "connector");
      const [row] = await conn.db.select().from(connectors).where(eq(connectors.id, id));
      if (!row || !isAdType(row.type)) throw new Error(`No ad network connector with ID ${id}`);
      const type = row.type;
      const key = adKeyFrom(type, v);
      const pageLimit = whole(v, "page-limit");
      if (!key && pageLimit === undefined)
        throw new Error(`Give ${AD_KEY_HELP[type]}, or --page-limit N`);
      const keyFor = key ? await keyProject(conn, row.id, v.project) : null;
      // The key first: a refused key changes nothing.
      if (key && keyFor) await setConnectorKey(conn.db, keyFor.id, row.id, key, secretKey());
      if (pageLimit !== undefined) await changeSettings(conn.db, row.id, { pageLimit });
      console.log(
        `Updated: ${keyFor ? `the key of "${keyFor.name}"` : ""}${keyFor && pageLimit !== undefined ? ", " : ""}${pageLimit !== undefined ? `${pageLimit} pages a day` : ""}.`,
      );
    } finally {
      await conn.close();
    }
  },

  /** A Bing Webmaster Tools site. The site must be verified in that Bing account. */
  async "connector:add-bing"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      "api-key-env": { type: "string" },
      "site-url": { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "page-limit": { type: "string" },
      "pair-limit": { type: "string" },
    });
    const projectId = need(v, "project");
    const apiKey = fromEnv(need(v, "api-key-env"));
    const limits = bingLimits(v);
    const conn = db();
    try {
      let siteUrl = v["site-url"] as string | undefined;
      if (!siteUrl) {
        // Without --site-url, the account's only verified site.
        const sites = (await new BingClient({ apiKey }).userSites()).filter((s) => s.verified);
        if (sites.length !== 1)
          throw new Error(
            sites.length
              ? `Give --site-url. Verified sites: ${sites.map((s) => s.url).join(", ")}`
              : "This Bing account has no verified sites. Verify the site in Bing first.",
          );
        siteUrl = sites[0]?.url ?? "";
      }
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "bing", apiKey, siteUrl },
        secretKey(),
        { name: v.name as string | undefined, ...pageRules(v), config: limits },
      );
      printAdded(result, v);
    } finally {
      await conn.close();
    }
  },

  /**
   * A Google Search Console property. The service account key (its JSON file's
   * text) is read from an environment variable. A property already in Pragnatics
   * is linked after the same live check with this key.
   */
  async "connector:add-gsc"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      site: { type: "string" },
      "key-env": { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "inspect-limit": { type: "string" },
      "query-page-limit": { type: "string" },
    });
    const projectId = need(v, "project");
    const siteUrl = need(v, "site");
    const key = fromEnv(need(v, "key-env"));
    const limits = gscLimits(v);
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "gsc", key, siteUrl },
        secretKey(),
        { name: v.name as string | undefined, ...pageRules(v), config: limits },
      );
      printAdded(result, v);
      if (!result.linked)
        console.log(
          "  The first sync copies the last 16 months, one day at a time, newest first. pnpm cli status shows how far it is.",
        );
    } finally {
      await conn.close();
    }
  },

  /** A project's new service account key, or new limits. The property cannot change. */
  async "connector:set-gsc"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "key-env": { type: "string" },
      "inspect-limit": { type: "string" },
      "query-page-limit": { type: "string" },
    });
    const limits = gscLimits(v);
    const keyEnv = v["key-env"] as string | undefined;
    if (!keyEnv && Object.keys(limits).length === 0)
      throw new Error("Give --key-env NAME, --inspect-limit N or --query-page-limit N");
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "gsc");
      const config = gscConfig({ ...row.config, ...limits });
      const keyFor = keyEnv ? await keyProject(conn, row.id, v.project) : null;
      // The key first: a refused key changes nothing.
      if (keyEnv && keyFor)
        await setConnectorKey(
          conn.db,
          keyFor.id,
          row.id,
          { type: "gsc", key: fromEnv(keyEnv) },
          secretKey(),
        );
      if (Object.keys(limits).length) await changeSettings(conn.db, row.id, limits);
      console.log(
        `Updated: ${keyFor ? `the service account key of "${keyFor.name}", ` : ""}URL inspection of ${config.inspectLimit} pages a week, ${config.queryPageLimit} query pages a day.`,
      );
    } finally {
      await conn.close();
    }
  },

  /**
   * A Google Analytics 4 property, with the same kind of service account key
   * as Search Console (read from an environment variable). Without
   * --property, it lists the properties the key can read (Admin API). A
   * property already in Pragnatics is linked after the same live check.
   */
  async "connector:add-ga4"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      property: { type: "string" },
      "key-env": { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "split-limit": { type: "string" },
    });
    const projectId = need(v, "project");
    const plain = fromEnv(need(v, "key-env"));
    const key = parseServiceAccount(plain);
    const limits = ga4Limits(v);
    if (typeof v.property !== "string" || !v.property) {
      const ga4 = new Ga4Client({ key });
      let list: Awaited<ReturnType<Ga4Client["properties"]>>;
      try {
        list = await ga4.properties();
      } catch (error) {
        throw new Error(
          `Give --property ID (the numeric property ID, Admin → Property details). Pragnatics could not list the properties this key can read: ${(error as Error).message}. Listing needs the Google Analytics Admin API turned on; it is optional.`,
        );
      }
      if (!list.length)
        throw new Error(`This key can read no GA4 property yet. ${ga4Help(ga4.email)}`);
      throw new Error(
        `Give --property ID. This key can read:\n${list.map((p) => `  ${p.propertyId}  ${p.displayName}${p.account ? ` (account "${p.account}")` : ""}`).join("\n")}`,
      );
    }
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "ga4", key: plain, propertyId: v.property },
        secretKey(),
        { name: v.name as string | undefined, ...pageRules(v), config: limits },
      );
      printAdded(result, v);
      if (!result.linked) {
        for (const line of result.notes) console.log(`  ${line}`);
        console.log(
          "  The first sync copies from the property's first day, one month per table, newest month first. pnpm cli status shows how far it is.",
        );
        await tellBigQuery(key, ga4PropertyId(v.property));
      }
    } finally {
      await conn.close();
    }
  },

  /**
   * Checks the property's BigQuery export now (link, daily export, the key's
   * access, the dataset and its day tables) with the connector's saved keys,
   * and keeps the answer. The sync copies the day tables by itself.
   */
  async "connector:check-ga4"() {
    const v = args({ connector: { type: "string" } });
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "ga4");
      const config = ga4Config(row.config);
      const { state, days } = await withKeys(
        conn.db,
        row,
        requireEnv("PRAGNATICS_SECRET_KEY"),
        (m) => console.log(m),
        async (secret) => {
          const key = ga4Key(secret);
          return saveBigQueryCheck(
            conn.db,
            row.id,
            new Ga4Client({ key, serviceLevel: config.serviceLevel }),
            new BigQueryClient({ key }),
            config.propertyId,
            new Date(),
            (m) => console.log(m),
          );
        },
      );
      console.log(`${row.name} (property ${config.propertyId})`);
      printBigQuery(state);
      if (state.status === "ready") {
        const waiting = days.filter((d) => !inSpans(copiedSpans(state), d));
        console.log(
          waiting.length
            ? `  ${waiting.length} day table(s) not copied yet: the next sync copies them (pnpm cli sync --connector ${row.id}).`
            : "  Every day table is copied.",
        );
      }
    } finally {
      await conn.close();
    }
  },

  /** A project's new service account key, or a new page split limit. The property cannot change. */
  async "connector:set-ga4"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "key-env": { type: "string" },
      "split-limit": { type: "string" },
      "bigquery-max-gb": { type: "string" },
    });
    const limits = ga4Limits(v);
    const keyEnv = v["key-env"] as string | undefined;
    if (!keyEnv && Object.keys(limits).length === 0)
      throw new Error("Give --key-env NAME, --split-limit N or --bigquery-max-gb N");
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "ga4");
      const config = ga4Config({ ...row.config, ...limits });
      const keyFor = keyEnv ? await keyProject(conn, row.id, v.project) : null;
      // The key first: a refused key changes nothing.
      if (keyEnv && keyFor) {
        const plain = fromEnv(keyEnv);
        await setConnectorKey(conn.db, keyFor.id, row.id, { type: "ga4", key: plain }, secretKey());
        await tellBigQuery(parseServiceAccount(plain), config.propertyId);
      }
      if (Object.keys(limits).length) await changeSettings(conn.db, row.id, limits);
      console.log(
        `Updated: ${keyFor ? `the service account key of "${keyFor.name}", ` : ""}page split of up to ${config.splitLimit} rows a request; a day with more is asked in pieces (for days read from now on). BigQuery: up to ${config.bigQueryMaxGb} GB billed per day table; bigger days keep GA4's daily totals.`,
      );
    } finally {
      await conn.close();
    }
  },

  /**
   * A GitHub repo in a GitHub project. The token is optional for public repos
   * (60 calls an hour without one); it is read from an environment variable.
   */
  async "connector:add-github"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      repo: { type: "string" },
      "token-env": { type: "string" },
    });
    const projectId = need(v, "project");
    const tokenEnv = v["token-env"] as string | undefined;
    const token = tokenEnv ? fromEnv(tokenEnv) : null;
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "github", repo: need(v, "repo"), token },
        secretKey(),
        { name: v.name as string | undefined },
      );
      printAdded(result, v);
      for (const line of result.notes) console.log(`  ${line}`);
    } finally {
      await conn.close();
    }
  },

  /**
   * Pragnatics' own tag (docs/script-tracker.md): no key, no sync.
   * Prints the snippet to put on the site's pages.
   */
  async "connector:add-pragnatics"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      ...TAG_FLAGS,
    });
    const projectId = need(v, "project");
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "pragnatics", ...tagFlags(v) },
        secretKey(),
        { name: v.name as string | undefined, ...pageRules(v) },
      );
      printAdded(result, v);
      await printTagStatus(conn, result.connector.id);
    } finally {
      await conn.close();
    }
  },

  /** A tag's settings: visitor ID reset, Do Not Track, Global Privacy Control. */
  async "connector:set-pragnatics"() {
    const v = args({ connector: { type: "string" }, ...TAG_FLAGS });
    const changes = tagFlags(v);
    if (!Object.keys(changes).length)
      throw new Error("Give --salt-period, --respect-dnt yes|no or --respect-gpc yes|no");
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "pragnatics");
      const { changed } = await changeSettings(conn.db, row.id, changes);
      for (const [key, c] of Object.entries(changed))
        console.log(`${key}: ${String(c.from)} → ${String(c.to)}`);
      console.log("The server uses the new settings within 30 seconds.");
    } finally {
      await conn.close();
    }
  },

  /** A tag's snippet, its recent hits and the location database. */
  async "connector:tag-status"() {
    const v = args({ connector: { type: "string" } });
    const conn = db();
    try {
      await printTagStatus(conn, (await connectorOf(conn, need(v, "connector"), "pragnatics")).id);
    } finally {
      await conn.close();
    }
  },

  /** Opens the tag's site and says why visits may not arrive (the app's "Check my site"). */
  async "connector:tag-check"() {
    const v = args({ connector: { type: "string" }, url: { type: "string" } });
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "pragnatics");
      const { publicUrl, scriptPath, collectPath } = tagAddresses();
      const r = await checkTag({
        siteId: tagConfig(row.config).siteId,
        hostnames: row.hostnames,
        scriptUrl: `${publicUrl}${scriptPath}`,
        collectUrl: `${publicUrl}${collectPath}`,
        publicUrl,
        url: typeof v.url === "string" ? v.url : undefined,
      });
      console.log(`${r.result}: ${r.url}`);
      console.log(`  ${r.message}`);
      if (r.result !== "ok") process.exitCode = 1;
    } finally {
      await conn.close();
    }
  },

  /** A project's new Bing API key, or new page and pair limits. The site cannot change. */
  async "connector:set-bing"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "api-key-env": { type: "string" },
      "page-limit": { type: "string" },
      "pair-limit": { type: "string" },
    });
    const limits = bingLimits(v);
    const keyEnv = v["api-key-env"] as string | undefined;
    if (!keyEnv && Object.keys(limits).length === 0)
      throw new Error("Give --api-key-env NAME, --page-limit N or --pair-limit N");
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "bing");
      const config = bingConfig({ ...row.config, ...limits });
      const keyFor = keyEnv ? await keyProject(conn, row.id, v.project) : null;
      // The key first: a refused key changes nothing.
      if (keyEnv && keyFor)
        await setConnectorKey(
          conn.db,
          keyFor.id,
          row.id,
          { type: "bing", apiKey: fromEnv(keyEnv) },
          secretKey(),
        );
      if (Object.keys(limits).length) await changeSettings(conn.db, row.id, limits);
      console.log(
        `Updated: ${keyFor ? `the API key of "${keyFor.name}", ` : ""}${config.pageLimit} pages and ${config.pairLimit} pairs a week.`,
      );
    } finally {
      await conn.close();
    }
  },

  /** A project's new token for a GitHub repo, or --no-token to remove that project's token. */
  async "connector:set-github"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "token-env": { type: "string" },
      "no-token": { type: "boolean" },
    });
    const tokenEnv = v["token-env"] as string | undefined;
    if (!tokenEnv && !v["no-token"]) throw new Error("Give --token-env NAME or --no-token");
    const token = tokenEnv ? fromEnv(tokenEnv) : null;
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "github");
      const keyFor = await keyProject(conn, row.id, v.project);
      const { notes } = await setConnectorKey(
        conn.db,
        keyFor.id,
        row.id,
        { type: "github", token },
        secretKey(),
      );
      console.log(
        `Updated: ${token ? "new token" : "no token"} from "${keyFor.name}" for ${String(row.config.repo)}.`,
      );
      for (const line of notes) console.log(`  ${line}`);
    } finally {
      await conn.close();
    }
  },

  /** A project's new Umami key (or username and password). */
  async "connector:set-umami-credentials"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "api-key-env": { type: "string" },
      "username-env": { type: "string" },
      "password-env": { type: "string" },
    });
    const auth = umamiAuth(v);
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "umami");
      const keyFor = await keyProject(conn, row.id, v.project);
      await setConnectorKey(conn.db, keyFor.id, row.id, { type: "umami", auth }, secretKey());
      console.log(`Credentials of "${keyFor.name}" updated.`);
    } finally {
      await conn.close();
    }
  },

  /**
   * Umami connectors added before Pragnatics stored who may point it at an
   * address: their sync isn't checked for a public address. Review each once.
   */
  async "connector:umami-addresses"() {
    const conn = db();
    try {
      const rows = await umamiAddressReview(conn.db);
      if (!rows.length) {
        console.log("Every Umami connector is marked public only or private allowed.");
        return;
      }
      console.log(
        `${rows.length} Umami connectors were added before address checks; their sync may reach any address:`,
      );
      for (const r of rows)
        console.log(`  ${r.name}  ${r.baseUrl}  ${r.id}  added ${r.createdAt.toISOString()}`);
      console.log(
        "Mark each: pnpm cli connector set-umami-address --connector ID --public-only (checked on every connection)\n" +
          "       or: pnpm cli connector set-umami-address --connector ID --allow-private (a Umami on this machine or its network)",
      );
    } finally {
      await conn.close();
    }
  },

  /** Marks a Umami connector public only or private allowed (connector umami-addresses). */
  async "connector:set-umami-address"() {
    const v = args({
      connector: { type: "string" },
      "public-only": { type: "boolean" },
      "allow-private": { type: "boolean" },
    });
    if (Boolean(v["public-only"]) === Boolean(v["allow-private"]))
      throw new Error("Give one of --public-only or --allow-private");
    const conn = db();
    try {
      const row = await setUmamiAddressAccess(
        conn.db,
        need(v, "connector"),
        v["public-only"] ? "public-only" : "allow-private",
        "cli",
      );
      console.log(
        v["public-only"]
          ? `"${row.name}" connects only to a public address from its next sync.`
          : `"${row.name}" may connect to a private or local address.`,
      );
    } finally {
      await conn.close();
    }
  },

  /** Removes a connector from a project, with that project's key. Its data stays. */
  async "connector:unlink"() {
    const v = args({ project: { type: "string" }, connector: { type: "string" } });
    const conn = db();
    try {
      const result = await conn.db.transaction((tx) =>
        unlinkConnector(tx, need(v, "project"), need(v, "connector")),
      );
      console.log(`Removed "${result.removed.name}" from the project. Its data stays.`);
      if (result.wasPrimary)
        console.log(
          result.primary
            ? `It was the primary. "${result.primary.name}" (${result.primary.id}) is the primary now.`
            : "It was the primary. The project has no website analytics connector left, so it has no primary.",
        );
      const reason = await pauseReason(conn.db, result.removed.id);
      if (reason) console.log(`The connector is paused: ${reason}.`);
    } finally {
      await conn.close();
    }
  },

  /** Deletes a connector that no project uses, and all its data. */
  async "connector:delete"() {
    const v = args({ connector: { type: "string" } });
    const conn = db();
    try {
      const gone = await conn.db.transaction((tx) => deleteConnector(tx, need(v, "connector")));
      console.log(`Deleted "${gone.name}" and all its data.`);
    } finally {
      await conn.close();
    }
  },

  /** Makes a linked website analytics connector the project's primary. */
  async "connector:set-primary"() {
    const v = args({ project: { type: "string" }, connector: { type: "string" } });
    const conn = db();
    try {
      const primary = await conn.db.transaction((tx) =>
        setPrimary(tx, need(v, "project"), need(v, "connector")),
      );
      console.log(
        `"${primary.name}" is the project's primary analytics connector now. Nothing was copied or deleted.`,
      );
    } finally {
      await conn.close();
    }
  },

  async sync() {
    const v = args({
      connector: { type: "string" },
      minutes: { type: "string" },
      "until-done": { type: "boolean" },
    });
    const minutes = Number(v.minutes ?? 10);
    const conn = db();
    try {
      for (;;) {
        const results = await runDueConnectors(conn, {
          trigger: "manual",
          force: true,
          connectorId: v.connector as string | undefined,
          deadline: new Date(Date.now() + minutes * 60_000),
          secretKey: requireEnv("PRAGNATICS_SECRET_KEY"),
          log: (m) => console.log(`  ${m}`),
        });
        let more = false;
        for (const r of results) {
          const o = r.outcome;
          if (o.status === "failed") {
            console.log(`${r.name}: failed — ${o.error}`);
            process.exitCode = 1;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.bing) {
            console.log(`${r.name}: ${o.status} — ${bingSummary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.gsc) {
            console.log(`${r.name}: ${o.status} — ${gscSummary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.ga4) {
            console.log(`${r.name}: ${o.status} — ${ga4Summary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.ads) {
            console.log(`${r.name}: ${o.status} — ${adsSummary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.github) {
            console.log(`${r.name}: ${o.status} — ${githubSummary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if (o.status === "success" || o.status === "partial") {
            const s = o.stats;
            console.log(
              `${r.name}: ${o.status} — ${s.pageviews} pageviews, ${s.events} events, ${s.properties} properties, ${s.checkedDays} days checked (${s.mismatchedDays} not matching, ${s.repairedDays ?? 0} re-imported), ${s.rejected ?? 0} rows set aside, ${s.requests} requests`,
            );
            if (s.propertiesRetryAt)
              console.log(`  Umami requests resume after ${s.propertiesRetryAt}`);
            more ||= o.status === "partial" && !s.propertiesRetryAt;
          } else {
            console.log(`${r.name}: ${o.status}${o.status === "skipped" ? ` — ${o.reason}` : ""}`);
          }
        }
        if (!v["until-done"] || !more || process.exitCode) break;
      }
      for (const r of await refreshAllAnalytics(conn, {
        deadline: new Date(Date.now() + 10 * 60_000),
      }))
        if (r.parts) console.log(`Counting copy: updated ${r.parts} parts for ${r.connectorId}`);
    } finally {
      await conn.close();
    }
  },

  /** Copies the whole history: a short test run, an estimate, then turns until done. */
  async "history-copy"() {
    if (rest[0] === "status") {
      rest.shift();
      const v = args({ connector: { type: "string" } });
      const connectorId = need(v, "connector");
      const conn = db();
      try {
        await assertDatabaseCurrent(conn.db);
        const [row] = await conn.db
          .select({ type: connectors.type })
          .from(connectors)
          .where(eq(connectors.id, connectorId));
        // A copy asked for from the app or the API, which the worker runs.
        const { copy } = await historyCopyStatus(conn, { id: connectorId, type: row?.type ?? "" });
        if (copy)
          console.log(
            `Background copy (${copy.mode}, asked ${copy.requestedAt}): ${copy.status}${copy.stopRequestedAt && copy.status === "running" ? ", stopping after this turn" : ""}${copy.message ? ` — ${copy.message}` : ""}`,
          );
        const turns = await recentTurns(conn, connectorId);
        if (turns.length === 0) {
          console.log("No sync has run for this connector yet.");
          return;
        }
        const estimate = estimateHistory(turns, await workLeft(conn, connectorId, new Date()));
        const service = serviceName(row?.type ?? "");
        if (estimate?.properties === 0) console.log("History copy is complete.");
        else for (const line of describeEstimate(estimate, service)) console.log(line);
      } finally {
        await conn.close();
      }
      return;
    }
    const v = args({
      connector: { type: "string" },
      "estimate-only": { type: "boolean" },
      all: { type: "boolean" },
      "test-minutes": { type: "string" },
      minutes: { type: "string" },
    });
    const connectorId = need(v, "connector");
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      const [found] = await conn.db
        .select({ id: connectors.id, type: connectors.type })
        .from(connectors)
        .where(eq(connectors.id, connectorId));
      if (!found) throw new Error(`No connector with ID ${connectorId}`);
      const service = serviceName(found.type);
      const start = Date.now();
      // The estimate after the test run, and when each stage was actually ready.
      let first: { at: number; estimate: HistoryEstimate } | undefined;
      const reached: Partial<Record<"mainData" | "checks" | "properties", number>> = {};
      const stages = ["mainData", "checks", "properties"] as const;
      const reach = (upTo: number) => {
        for (const stage of stages.slice(0, upTo)) reached[stage] ??= Date.now();
      };
      console.log(`Test run: measuring ${service}'s speed...`);
      const result = await copyHistory(conn, connectorId, {
        secretKey: requireEnv("PRAGNATICS_SECRET_KEY"),
        testMinutes: Number(v["test-minutes"] ?? 2),
        turnMinutes: Number(v.minutes ?? 10),
        estimateOnly: v["estimate-only"] === true,
        all: v.all === true,
        log: (m) => console.log(`  ${m}`),
        // Stats answers can show what is copied so far while the copy goes on.
        async afterTurn() {
          const counted = await refreshAnalytics(conn, connectorId, {
            deadline: new Date(Date.now() + 5 * 60_000),
          });
          if (counted.parts)
            console.log(
              `  Counting copy: updated ${counted.parts} parts in ${(counted.ms / 1000).toFixed(1)} s`,
            );
        },
        onTurn(turn, outcome, estimate) {
          const label = turn === 1 ? "Test run" : `Turn ${turn}`;
          if (outcome.status === "failed") {
            console.log(`${label}: failed — ${outcome.error}`);
            return;
          }
          if (outcome.status === "skipped") return;
          const s = outcome.stats;
          console.log(
            `${label} (${duration((Date.now() - start) / 1000)} so far): ${n(s.pageviews ?? 0)} pageviews, ${n(s.events ?? 0)} events, ${n(s.propertyEventsProcessed ?? 0)} event properties, ${n(s.checkedDays ?? 0)} days checked. Copied up to ${s.dataCursor ?? "not started"}.`,
          );
          if (!estimate || outcome.status !== "partial") return;
          for (const line of describeEstimate(estimate, service)) console.log(`  ${line}`);
          if (turn === 1) first = { at: Date.now(), estimate };
          if (estimate.mainData === 0) reach(1);
          if (estimate.checks === 0) reach(2);
        },
      });
      const accuracy = () => {
        if (!first) return;
        const names = { mainData: "Main data", checks: "Checks", properties: "Event properties" };
        for (const stage of stages) {
          const estimated = first.estimate[stage];
          const at = reached[stage];
          // Stages already done at the test run have nothing to compare.
          if (!estimated || at === undefined) continue;
          const actual = (at - first.at) / 1000;
          const off = actual > 0 ? ((estimated - actual) / actual) * 100 : 0;
          console.log(
            `  ${names[stage]}: estimated after the test run ${duration(estimated)}, took ${duration(actual)} (${off >= 0 ? "+" : ""}${off.toFixed(1)}%)`,
          );
        }
      };
      const unresolved = (days: number) => {
        if (days > 0)
          console.log(
            `  ${n(days)} days could not be fully checked or still differ from ${service}. See: pnpm cli checks --connector ${connectorId}`,
          );
      };
      if (result.status === "done") {
        reach(3);
        console.log(
          `History copy is complete after ${result.turns} turns and ${duration(result.ms / 1000)}.`,
        );
        accuracy();
        unresolved(result.unresolvedDays);
      } else if (result.status === "main-ready") {
        reach(2);
        console.log(
          `Main data is copied and checked after ${duration(result.ms / 1000)}. Event properties continue in the background with the regular sync worker.`,
        );
        unresolved(result.unresolvedDays);
        const e = result.estimate;
        if (e?.propertyEventsLeft)
          console.log(
            `  ${n(e.propertyEventsLeft)} events left, ${e.properties === null ? "time not measured yet" : `about ${duration(e.properties)}`}. See: pnpm cli history-copy status --connector ${connectorId}`,
          );
        accuracy();
      } else if (result.status === "estimated")
        console.log(
          "Estimate only. Run the same command without --estimate-only to copy everything; it continues from here.",
        );
      else {
        // "continues" only comes with a deadline, which the CLI never gives.
        console.log(
          `History copy stopped: ${result.status === "stopped" ? result.reason : "it ran out of time"}`,
        );
        process.exitCode = 1;
      }
    } finally {
      await conn.close();
    }
  },

  async checks() {
    const v = args({ connector: { type: "string" }, all: { type: "boolean" } });
    const conn = db();
    try {
      const connectorId = need(v, "connector");
      const [row] = await conn.db
        .select({ type: connectors.type })
        .from(connectors)
        .where(eq(connectors.id, connectorId));
      const service = serviceName(row?.type ?? "");
      const rows = await conn.db
        .select()
        .from(syncChecks)
        .where(eq(syncChecks.connectorId, connectorId))
        .orderBy(syncChecks.day);
      for (const r of rows) {
        if (
          !v.all &&
          r.status === "match" &&
          r.details !== null &&
          !r.comparison &&
          !r.repairCursor
        )
          continue;
        // Bing checks hold clicks and impressions; Umami checks pageviews, visits and visitors.
        const totals = (t: typeof r.pragnatics) =>
          "clicks" in t
            ? `${t.clicks}/${t.impressions}`
            : `${t.pageviews}/${t.visits}/${t.visitors}`;
        const names = "clicks" in r.pragnatics ? "clicks/impressions" : "pageviews/visits/visitors";
        console.log(
          `${r.day} ${(r.details === null ? "legacy" : r.status).padEnd(12)} ${r.repairs > 0 ? `repair attempts ${r.repairs}  ` : ""}pragnatics ${totals(r.pragnatics)}  ${service} ${totals(r.source)}  (${names})`,
        );
        if (r.reason) console.log(`  ${r.reason}`);
        if (r.comparison && r.reason !== "Day check in progress.")
          console.log("  Comparison in progress.");
        if (r.differenceCount !== null && r.differenceCount > (r.details?.length ?? 0))
          console.log(
            `  Showing the ${r.details?.length ?? 0} largest of ${r.differenceCount} differences.`,
          );
        for (const diff of r.details ?? [])
          console.log(
            `  ${diff.metric}${diff.value === undefined ? "" : ` ${JSON.stringify(diff.value)}`}: Pragnatics ${diff.pragnatics}, ${service} ${diff.source}`,
          );
      }
      for (const row of rows)
        if (row.repairCursor)
          console.log(
            row.recoverCampaigns
              ? `  ${row.day} campaign recovery resumes at ${row.repairCursor.toISOString()} with pnpm cli reimport --connector ${row.connectorId} --from ${row.day} --recover-campaigns`
              : `  ${row.day} repair resumes at ${row.repairCursor.toISOString()}`,
          );
      const matched = rows.filter((r) => r.status === "match" && r.details !== null).length;
      console.log(`${matched} of ${rows.length} days match.`);
    } finally {
      await conn.close();
    }
  },

  async "backfill-visits"() {
    args({});
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      const updated = await backfillVisitSummaries(conn.db, (n) => {
        if (n % 10_000 === 0) console.log(`Summarized ${n} visits`);
      });
      console.log(`Summarized ${updated} visits.`);
    } finally {
      await conn.close();
    }
  },

  /** Asks the stats layer a question and prints the answer as JSON. */
  async stats() {
    const question = rest.shift() ?? "";
    const v = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        connector: { type: "string" },
        range: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        compare: { type: "string" },
        filter: { type: "string", multiple: true },
        "metric-filter": { type: "string", multiple: true },
        having: { type: "string", multiple: true },
        by: { type: "string" },
        key: { type: "string" },
        limit: { type: "string" },
        offset: { type: "string" },
        step: { type: "string" },
        item: { type: "string" },
        event: { type: "string" },
      },
    }).values;
    if (!v.project) throw new Error("Missing --project");
    const metricFilters = (v["metric-filter"] ?? []).map(parseMetricFilter);
    const q: StatsQuery = {
      projectId: v.project,
      connector: v.connector,
      range: v.from ? { from: v.from, to: v.to ?? v.from } : ((v.range as Preset) ?? undefined),
      compare: (v.compare as Compare) ?? "none",
      filters: (v.filter ?? []).map(parseFilter),
      ...(metricFilters.length ? { metricFilters } : {}),
    };
    const conn = db();
    try {
      const s = await freshCounts(conn, v.project, v.connector);
      const started = Date.now();
      let answer: unknown;
      if (question === "overview") answer = await overview(s, q);
      else if (question === "over-time")
        answer = await overTime(s, { ...q, step: v.step as Step | undefined });
      else if (question === "top") {
        if (!v.by) throw new Error("Missing --by, for example --by page");
        const having = (v.having ?? []).map(parseMetricFilter);
        answer = await top(s, {
          ...q,
          by: v.by as Breakdown,
          key: v.key,
          limit: v.limit ? Number(v.limit) : undefined,
          offset: v.offset ? Number(v.offset) : undefined,
          ...(having.length ? { having } : {}),
        });
      } else if (question === "detail") {
        if (!v.item) throw new Error("Missing --item, for example --item page^=/blog");
        answer = await detail(s, { ...q, item: parseFilter(v.item) });
      } else if (question === "event-properties") {
        if (!v.event) throw new Error("Missing --event NAME");
        answer = await eventPropertyNames(s, { ...q, event: v.event });
      } else if (question === "key-events")
        answer = await keyEvents(s, {
          ...q,
          limit: v.limit ? Number(v.limit) : undefined,
          offset: v.offset ? Number(v.offset) : undefined,
        });
      else if (question === "capabilities") answer = await capabilities(s, v.project);
      else
        throw new Error(
          "Ask one of: overview, over-time, top, detail, event-properties, key-events, capabilities",
        );
      console.log(JSON.stringify(answer, null, 2));
      console.error(`Answered in ${Date.now() - started} ms`);
    } finally {
      await conn.close();
    }
  },

  /** Page groups: list, add, delete, rename, rules and pages. */
  async group() {
    const action = rest.shift() ?? "list";
    const sub = action === "rule" ? (rest.shift() ?? "") : "";
    const v = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        connector: { type: "string" },
        name: { type: "string" },
        to: { type: "string" },
        "starts-with": { type: "string" },
        "ends-with": { type: "string" },
        contains: { type: "string" },
        sitemap: { type: "string" },
        "exclude-starts-with": { type: "string" },
        "exclude-ends-with": { type: "string" },
        "exclude-contains": { type: "string" },
        "exclude-page": { type: "string" },
        levels: { type: "string" },
        page: { type: "string", multiple: true },
        file: { type: "string" },
        limit: { type: "string" },
        offset: { type: "string" },
      },
    }).values;
    if (!v.project) throw new Error("Missing --project");
    const projectId = v.project;
    const name = () => {
      if (!v.name) throw new Error("Missing --name");
      return v.name;
    };
    const rule = (): [RuleKind, string] => {
      const flags = {
        "starts-with": "starts_with",
        "ends-with": "ends_with",
        contains: "contains",
        sitemap: "sitemap",
        "exclude-starts-with": "exclude_starts_with",
        "exclude-ends-with": "exclude_ends_with",
        "exclude-contains": "exclude_contains",
        "exclude-page": "exclude_exact",
      } as const satisfies Record<string, RuleKind>;
      const given = (Object.keys(flags) as (keyof typeof flags)[]).filter(
        (k) => v[k] !== undefined,
      );
      if (given.length !== 1)
        throw new Error(
          "Give one of --starts-with TEXT, --ends-with TEXT, --contains TEXT, --sitemap FILE, --exclude-starts-with TEXT, --exclude-ends-with TEXT, --exclude-contains TEXT or --exclude-page URL",
        );
      const flag = given[0] as keyof typeof flags;
      return [flags[flag], v[flag] as string];
    };
    // Pages from --page (by hand) or from a file with one URL or path per line
    // (--file -, standard input), which counts as sent by the site's own script.
    const pages = (): { list: string[]; how: "manual" | "import" } => {
      if (v.file) {
        const text = readFileSync(v.file === "-" ? 0 : v.file, "utf8");
        return {
          list: text
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean),
          how: "import",
        };
      }
      if (v.page?.length) return { list: v.page, how: "manual" };
      throw new Error(
        "Give --page URL (repeatable) or --file PATH (one URL per line, - for stdin)",
      );
    };
    const conn = db();
    try {
      const d = conn.db;
      if (action === "list") {
        for (const g of await listGroups(d, projectId)) {
          const rules = g.rules.map((r) => `${r.kind} ${r.value}`).join(", ") || "none";
          const listed =
            Object.entries(g.pages)
              .map(([how, count]) => `${count} ${how}`)
              .join(", ") || "none";
          console.log(`${g.name} (${g.id}): rules ${rules}; listed pages ${listed}`);
        }
      } else if (action === "add")
        console.log(`Created page group "${(await createGroup(d, projectId, name())).name}"`);
      else if (action === "delete") {
        await deleteGroup(d, projectId, name());
        console.log(`Deleted page group "${name()}"`);
      } else if (action === "rename") {
        if (!v.to) throw new Error("Missing --to NEW_NAME");
        await renameGroup(d, projectId, name(), v.to);
        console.log(`Renamed "${name()}" to "${v.to}"`);
      } else if (action === "rule" && sub === "add") {
        const added = await addRule(d, projectId, name(), ...rule());
        console.log(`Added rule: ${added.kind} ${added.value}`);
      } else if (action === "rule" && sub === "remove") {
        await removeRule(d, projectId, name(), ...rule());
        console.log("Removed the rule");
      } else if (action === "breadcrumbs") {
        if (v.levels === undefined)
          throw new Error("Missing --levels, for example --levels 2,3 (or --levels none)");
        const levels = v.levels === "none" ? [] : v.levels.split(",").map((l) => Number(l.trim()));
        const set = await setBreadcrumbLevels(d, projectId, levels);
        console.log(
          set.length
            ? `The site reader will make page groups from breadcrumb levels ${set.join(", ")}`
            : "Breadcrumb groups are off",
        );
      } else if (action === "add-pages") {
        const { list, how } = pages();
        const result = await addPages(d, projectId, name(), list, how);
        console.log(`${result.added} pages added (${result.alreadyThere} were already listed)`);
        if (result.invalid.count)
          console.log(
            `${result.invalid.count} lines are not page URLs or paths and were skipped, for example: ${result.invalid.examples.slice(0, 5).join(", ")}`,
          );
      } else if (action === "remove-pages") {
        console.log(
          `${(await removePages(d, projectId, name(), pages().list)).removed} pages removed`,
        );
      } else if (action === "pages") {
        const result = await groupPages(
          await freshCounts(conn, projectId, v.connector),
          projectId,
          name(),
          {
            limit: v.limit ? Number(v.limit) : undefined,
            offset: v.offset ? Number(v.offset) : undefined,
            connector: v.connector,
          },
        );
        for (const p of result.pages)
          console.log(
            `${p.page}  (${p.how.join(", ")})${p.pageviews === null ? "" : `  ${p.pageviews} pageviews in 30 days`}`,
          );
        if (result.more) console.log("More pages: use --offset");
        if (result.excluded.count)
          console.log(
            `${result.excluded.count} pages left out by exclude rules, for example: ${result.excluded.sample
              .slice(0, 5)
              .map((x) => x.page)
              .join(", ")}`,
          );
      } else
        throw new Error(
          "Use group list, add, delete, rename, rule add, rule remove, add-pages, remove-pages or pages",
        );
    } finally {
      await conn.close();
    }
  },

  /** Reads the site for page groups now (the worker also does this by itself), or shows progress. */
  async site() {
    const action = rest.shift() ?? "status";
    const v = parseArgs({
      args: rest,
      allowPositionals: false,
      // --origin (local testing only): read the site at this address, like http://127.0.0.1:8099.
      options: {
        project: { type: "string" },
        minutes: { type: "string" },
        origin: { type: "string" },
      },
    }).values;
    if (!v.project) throw new Error("Missing --project");
    const conn = db();
    try {
      if (await isGithubProject(conn, v.project)) {
        console.log(GITHUB_NO_SITE);
        if (action === "read") process.exitCode = 1;
        return;
      }
      if (action === "read") {
        const minutes = Number(v.minutes ?? 10);
        const result = await readSite(conn.db, v.project, {
          deadline: new Date(Date.now() + minutes * 60_000),
          origin: v.origin?.replace(/\/+$/, ""),
          log: (m) => console.log(m),
        });
        if (result.status === "skipped" || result.status === "stopped")
          console.log(`${result.status === "skipped" ? "Skipped" : "Paused"}: ${result.reason}`);
        else if (result.status === "more" && result.pausedUntil)
          console.log(
            `Read today's limit of sitemap files; the read goes on after ${result.pausedUntil} (the worker does it).`,
          );
        else if (result.status === "more")
          console.log("Out of time; run again or let the worker continue.");
        else console.log("Done.");
      } else if (action === "status") {
        const s = await siteStatus(conn.db, v.project);
        if (!s) throw new Error("No site data");
        console.log(
          [
            `Sitemap pages: ${s.in_sitemap} (${s.read} read, ${s.waiting} waiting), last sitemap read ${s.sitemaps_read_at ?? "never"}`,
            `Pages with breadcrumbs: ${s.with_breadcrumbs}`,
            `Old URLs checked: ${s.old_urls} (${s.redirects} redirect), blocked by robots.txt: ${s.blocked}`,
            `Last problem: ${s.last_error ?? "none"}`,
            `Wait between requests: ${s.crawl_delay ? `${s.crawl_delay} seconds (the site's Crawl-delay)` : "1 second"}`,
            ...(s.sitemaps_paused_until
              ? [
                  `Sitemap read paused until ${s.sitemaps_paused_until} (${s.sitemap_files_queued ?? 0} files still to read)`,
                ]
              : []),
            ...(s.note ? [`Note: ${s.note}`] : []),
          ].join("\n"),
        );
      } else throw new Error("Use site read or site status");
    } finally {
      await conn.close();
    }
  },

  /** The counting copy that stats answers read (one per analytics connector): refresh, rebuild or show what is waiting. */
  async analytics() {
    const action = rest.shift() ?? "status";
    if (action === "unchunk") {
      // Files only, no database: run with the worker stopped, before an older
      // release starts (scripts/macos/install-pragnatics.sh does).
      const reset = await dropChunkedParts();
      console.log(
        reset.length
          ? `Removed chunked parts from ${reset.length} counting copies (${reset.join(", ")}); the worker builds them again.`
          : "No counting copy has chunked parts.",
      );
      return;
    }
    const v = args({ connector: { type: "string" }, minutes: { type: "string" } });
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      const deadline = new Date(Date.now() + Number(v.minutes ?? 30) * 60_000);
      const log = (m: string) => console.log(`  ${m}`);
      if (action === "rebuild") {
        const connectorId = need(v, "connector");
        await markAllAnalytics(conn, connectorId);
        console.log(await refreshAnalytics(conn, connectorId, { deadline, log }));
      } else if (action === "refresh") {
        const one = typeof v.connector === "string" ? v.connector : undefined;
        const results = one
          ? [{ connectorId: one, ...(await refreshAnalytics(conn, one, { deadline, log })) }]
          : await refreshAllAnalytics(conn, { deadline, log });
        for (const r of results)
          console.log(
            `${r.connectorId}: ${r.status}, ${r.parts} parts rewritten in ${(r.ms / 1000).toFixed(1)} s, ${r.waiting} waiting`,
          );
      } else if (action === "status") {
        console.log(`Folder: ${analyticsDir()}`);
        const rows = await conn.db
          .select()
          .from(connectors)
          .where(inArray(connectors.type, [...ANALYTICS_TYPES]))
          .orderBy(connectors.name);
        for (const c of rows)
          console.log(`${c.name} (${c.id}): ${await analyticsWaiting(conn, c.id)} parts waiting`);
      } else
        throw new Error(
          "Use analytics status, refresh [--connector ID], rebuild --connector ID or unchunk",
        );
    } finally {
      await conn.close();
    }
  },

  async help() {
    console.log(`Commands
  status                                                Each connector once: the projects using it, keys, cursors, checks
  project add --name NAME [--type website|github] [--time-zone ZONE] [--week-start monday|sunday|saturday]
                                                        The type never changes (default website)
  connector add-umami --project ID [--name NAME] --url URL --website-id ID --api-key-env NAME
    [--hostnames example.com,docs.example.com] [--query-allowlist id,page]
    [--case-sensitive] [--keep-slashes] [--merge-hostnames]
                                                        Page rules (every add-* takes them), for the project's first
                                                        website connector; later ones copy the project's. Without
                                                        --hostnames: the service's own
    [--page-rules project|connector]                    A connector already in Pragnatics with other page rules than
                                                        the project's: keep the project's or use the connector's
    --properties-days DAYS|all                          Optional, days of event properties to copy (default 90; all: all history)
  connector umami-addresses                             Umami connectors added before address checks, to mark once
  connector set-umami-address --connector ID --public-only|--allow-private
                                                        Public only: checked for a public address on every connection
  connector set-umami-credentials --connector ID [--project ID] --api-key-env NAME
  connector add-bing --project ID [--name NAME] --api-key-env NAME [--site-url URL] [--hostnames ...]
    [--page-limit 1000] [--pair-limit 2000]             Bing Webmaster Tools (the site must be verified in Bing)
  connector set-bing --connector ID [--project ID] [--api-key-env NAME] [--page-limit N] [--pair-limit N]
  connector add-gsc --project ID --site SITE --key-env NAME [--name NAME] [--hostnames ...]
    [--inspect-limit 100] [--query-page-limit 50000]    Google Search Console with a service account key (JSON);
                                                        SITE is sc-domain:site.com or https://site.com/
  connector set-gsc --connector ID [--project ID] [--key-env NAME] [--inspect-limit N] [--query-page-limit N]
  connector add-ga4 --project ID --key-env NAME [--property ID] [--name NAME] [--hostnames ...]
    [--split-limit 50000]                               Google Analytics 4 with a service account key (JSON);
                                                        without --property, lists the properties the key can read
  connector set-ga4 --connector ID [--project ID] [--key-env NAME] [--split-limit N] [--bigquery-max-gb N]
  connector check-ga4 --connector ID                    Checks the GA4 BigQuery export (link, daily export, access,
                                                        day tables) with the saved key and keeps the answer
  connector add-pragnatics --project ID [--name NAME] [--hostnames example.com] [--salt-period monthly]
    [--respect-dnt yes|no] [--respect-gpc yes|no]       Pragnatics' own tag: no key; prints the snippet for the site's
                                                        pages. Hostnames (the domains it counts) are needed unless
                                                        the project has them. Salt period: daily, weekly, monthly
                                                        (default) or never. DNT and GPC are counted unless set to yes
  connector set-pragnatics --connector ID [--salt-period P] [--filter-bots yes|no] [--respect-dnt yes|no] [--respect-gpc yes|no]
  connector tag-status --connector ID                   The tag's snippet, hits of the last 24 hours, location database
  connector tag-check --connector ID [--url URL]        Opens the site's page and says why visits may not arrive
  connector add-github --project ID --repo OWNER/NAME [--name NAME] [--token-env NAME]
                                                        A repo in a GitHub project (token optional for public repos)
  connector add-ads --project ID --network adsense|mediavine|ezoic|raptive|gam|mgid|sovrn|freestar
    [--site ID] [--name NAME] [--page-limit 5000] [--hostnames ...]
                                                        An ad network's revenue. The key, from environment variables:
                                                        adsense --refresh-token-env, mediavine --token-env,
                                                        ezoic --api-key-env, raptive --client-id-env --client-secret-env,
                                                        gam --key-env (service account JSON), mgid --client-id --token-env,
                                                        sovrn --publisher-id --api-key-env, freestar --token-env.
                                                        mgid and freestar also need --currency CODE (ISO 4217, e.g. USD):
                                                        their APIs don't say which currency revenue is in.
                                                        Without --site, lists the sites the key can read
  connector set-ads --connector ID [--project ID] [key options as add-ads] [--page-limit N]
  connector set-github --connector ID [--project ID] --token-env NAME | --no-token
                                                        add-* links a connector already in Pragnatics after a live check with
                                                        the given key (no new copy); set-* change that project's key.
                                                        Without --name: "PROJECT SERVICE" (a repo's owner/name for GitHub)
  project page-rules --project ID [--hostnames A,B] [--query-allowlist id,page]
    [--lowercase-paths yes|no] [--merge-slashes yes|no] [--merge-hostnames yes|no]
                                                        Show or change how addresses become pages (all the
                                                        project's website connectors); stored pages are re-counted
  project recount --project ID [--minutes 30]           Re-count stored pages now (the worker does it too)
  retention resume --connector ID                       Go on saving raw rows as totals after retention paused
                                                        itself (a step too large to save in time; status says)
  connector unlink --project ID --connector ID          Remove a connector from a project, with its key (the data stays)
  connector set-primary --project ID --connector ID     The default connector of the project's website analytics answers
  connector delete --connector ID                       Delete a connector no project uses, and all its data
  sync [--connector ID] [--until-done]
  history-copy --connector ID [--estimate-only] [--all] Test run, estimate, then copy all history
                                                        (event properties continue in the background unless --all)
  history-copy status --connector ID                    Progress and time left
  checks --connector ID [--all]                         Show differing UTC days and metric values
  reimport --connector ID --from YYYY-MM-DD [--to YYYY-MM-DD]
    --recover-campaigns                                 Deliberately recover clipped tags beyond automatic limits
  backfill-visits                                       Compute missing summaries in batches
  rejects --connector ID
  stats QUESTION --project ID [--connector ID|NAME] [--range last_30_days | --from DATE --to DATE] [--compare previous|year]
    [--filter country=US,IN] [--filter page^=/blog] [--filter '!group=Blog'] [--filter property.plan=pro]
    QUESTION is overview, over-time [--step day], top --by page|country|... [--key NAME] [--limit N],
    detail --item page^=/blog, event-properties --event NAME, key-events, or capabilities (what each
    connector can show). The project's primary connector answers unless --connector names another.
  group list --project ID                               Page groups (name and ID) with their rules and listed pages
  group add|delete --project ID --name NAME             --name takes a group's name or ID
  group rename --project ID --name NAME --to NEW_NAME
  group rule add|remove --project ID --name NAME --starts-with TEXT | --ends-with TEXT | --contains TEXT
                                                        | --sitemap FILE (every page in that sitemap file)
                                                        | --exclude-starts-with TEXT | --exclude-ends-with TEXT
                                                        | --exclude-contains TEXT | --exclude-page URL
                                                        (exclude rules remove pages, even listed ones)
  group breadcrumbs --project ID --levels 2,3           Make groups from breadcrumb levels (none turns it off)
  group add-pages|remove-pages --project ID --name NAME --page URL [--page URL] | --file PATH (- for stdin)
  group pages --project ID --name NAME [--connector ID|NAME] [--limit N]
                                                        Pages in a group and how each got in
  site read --project ID [--minutes 10] [--origin URL]  Read sitemaps, breadcrumbs and redirects now
  site status --project ID                              What the site reader has read
  analytics status                                      The counting copy stats read (one per connector), and parts waiting
  analytics refresh [--connector ID]                    Rewrite what changed (the worker does this too)
  analytics rebuild --connector ID                      Rewrite a connector's whole counting copy
  analytics unchunk                                     Before running an older release: drop chunked parts (worker stopped)
  setup-code                                            The one-time code for making the first admin
  user list                                             Accounts
  user set-password --email EMAIL [--password-env VAR]  A new starting password (from VAR, else asked for);
                                                        ends their sessions, they must change it at sign-in
  user admin --email EMAIL [--off]                      Make someone an admin, or not
  user delete --email EMAIL                             Delete an account, its keys and app approvals
  member list|add|role|remove --project ID [--email EMAIL] [--role manager|viewer]
  member add --project ID --email EMAIL --role manager|viewer [--name NAME --password-env VAR]
                                                        Adds an account; with a name and a starting password
                                                        (from VAR) makes one, which must change it at sign-in
  audit [--limit 50]                                    Who changed people, keys, apps and projects`);
  },

  /** Re-imports whole UTC days and checks them again. */
  async reimport() {
    const v = args({
      connector: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      minutes: { type: "string" },
      "recover-campaigns": { type: "boolean" },
    });
    const day = (text: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text))
        throw new Error(`Use YYYY-MM-DD dates (got "${text}")`);
      return new Date(`${text}T00:00:00Z`);
    };
    const from = day(need(v, "from"));
    const last = day((v.to as string | undefined) ?? need(v, "from"));
    if (last < from) throw new Error("--to is before --from");
    const minutes = Number(v.minutes ?? 10);
    const connectorId = need(v, "connector");
    const conn = db();
    try {
      for (let d = from; d <= last; d = new Date(d.getTime() + 86_400_000)) {
        const next = new Date(d.getTime() + 86_400_000);
        const outcome = await syncConnector(conn, connectorId, {
          trigger: "reimport",
          reimport: { from: d, to: next, recoverCampaigns: v["recover-campaigns"] === true },
          deadline: new Date(Date.now() + minutes * 60_000),
          secretKey: requireEnv("PRAGNATICS_SECRET_KEY"),
          log: (m) => console.log(`  ${m}`),
        });
        const label = d.toISOString().slice(0, 10);
        if (outcome.status === "failed") throw new Error(`${label}: ${outcome.error}`);
        if (outcome.status === "skipped") throw new Error(`${label}: skipped — ${outcome.reason}`);
        if (outcome.status === "partial") {
          const nextStep =
            next > new Date()
              ? "run again with more --minutes or wait until the UTC day ends"
              : "rerun the same date to continue";
          throw new Error(`${label}: ran out of time; ${nextStep}`);
        }
        console.log(
          `${label}: re-imported ${outcome.stats.pageviews} pageviews, ${outcome.stats.events} events`,
        );
      }
    } finally {
      await conn.close();
    }
  },

  /** The one-time code for making the first admin. */
  async "setup-code"() {
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      await people.showSetupCode(conn);
    } finally {
      await conn.close();
    }
  },

  async user() {
    const action = rest.shift() ?? "list";
    const v = args({
      email: { type: "string" },
      off: { type: "boolean" },
      "password-env": { type: "string" },
    });
    const conn = db();
    try {
      await people.user(conn, action, v);
    } finally {
      await conn.close();
    }
  },

  async member() {
    const action = rest.shift() ?? "list";
    const v = args({
      project: { type: "string" },
      email: { type: "string" },
      role: { type: "string" },
      name: { type: "string" },
      "password-env": { type: "string" },
    });
    const conn = db();
    try {
      await people.member(conn, action, v);
    } finally {
      await conn.close();
    }
  },

  async audit() {
    const v = args({ limit: { type: "string" } });
    const conn = db();
    try {
      await people.audit(conn, v);
    } finally {
      await conn.close();
    }
  },

  /** Rows from the service that could not be read and were set aside. */
  async rejects() {
    const v = args({ connector: { type: "string" } });
    const conn = db();
    try {
      const rows = await conn.db
        .select()
        .from(syncRejects)
        .where(eq(syncRejects.connectorId, need(v, "connector")))
        .orderBy(desc(syncRejects.lastSeenAt))
        .limit(50);
      for (const r of rows)
        console.log(`${r.lastSeenAt.toISOString()} ${r.kind} ${r.sourceId}: ${r.reason}`);
      console.log(`${rows.length === 50 ? "Latest 50" : rows.length} rows set aside.`);
    } finally {
      await conn.close();
    }
  },
};

const name = commandName(command, rest);

const run = commands[name === "--help" ? "help" : name];
if (!run) {
  console.error(`Unknown command "${command}". Run pnpm cli help for commands`);
  process.exitCode = 1;
} else {
  try {
    await run();
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}
