// Page rules: how a site's addresses become page keys. They belong to the connectors (rows are
// stored with them), and a project shows and changes them as one set for all
// its website connectors, so pages from Umami, GA4, Search Console, Bing and
// ad networks keep matching.
//
// - changeProjectPageRules: checks a change and saves it on every connector of
//   the project, asking each one for a re-count.
// - recountPageKeys: builds every stored page key of a connector again from
//   what the service gave (the raw URL, path and query; GA4's stored page; a
//   Search Console, Bing or ad network URL), one table and month at a time,
//   in batches, so it can stop at any batch and continue in the next run;
//   then the page group lists and rules and site pages of its projects.
// - runPageKeyRecounts: the worker's (and CLI's) turn: each waiting re-count,
//   under the connector's sync lock, with empty hostnames filled from the
//   service first (asked again later when the service can't be reached).

import { parseServiceAccount } from "@pragnatics/connectors";
import {
  adPageKey,
  buildPageKey,
  decryptSecret,
  keptParamNames,
  normalizeHost,
  pageKeyOf,
  pathRuleValue,
  storedPageKey,
  TAG_CLICK_IDS,
} from "@pragnatics/core";
import {
  ANALYTICS_BLOCK,
  type AnalyticsKind,
  analyticsMonths,
  assertDatabaseCurrent,
  type createDb,
  type Database,
  eq,
  lockPageRules,
  MAINTENANCE_LOCK,
  markAnalytics,
  type PageRules,
  pageRulesKey,
  pageRulesOf,
  projectPageRules,
  schema,
} from "@pragnatics/db";
import { and, inArray, ne, sql } from "drizzle-orm";
import { connectorKeys } from "./credentials.ts";
import { describeError } from "./errors.ts";
import { type SetupClients, SetupProblem, serviceClients } from "./setup.ts";

const { connectors, projectConnectors, syncWindowWork } = schema;
type Connector = typeof connectors.$inferSelect;
type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;

/** At most this many hostnames and kept query parameters. */
export const PAGE_RULE_LIST_MAX = 50;

export const PAGE_RULE_KEYS = [
  "hostnames",
  "queryAllowlist",
  "lowercasePaths",
  "mergeSlashes",
  "mergeHostnames",
] as const;
export type PageRuleKey = (typeof PAGE_RULE_KEYS)[number];

/**
 * A hostname as typed: `https://www.example.com/blog` and `WWW.Example.com`
 * are `www.example.com`. Throws a SetupProblem when it isn't one.
 */
export function hostnameOf(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new SetupProblem("Each hostname must be text, for example example.com");
  const text = value.trim();
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname;
  } catch {
    throw new SetupProblem(`"${text}" is not a hostname. Write it like example.com`);
  }
  host = host.toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host))
    throw new SetupProblem(`"${text}" is not a hostname. Write it like example.com`);
  return host;
}

/** The hostname of a Search Console or Bing site (`sc-domain:example.com`, `https://www.example.com/`). */
export function siteHost(siteUrl: string): string | null {
  const text = siteUrl.trim();
  if (/^sc-domain:/i.test(text)) return text.slice(10).trim().toLowerCase() || null;
  try {
    return new URL(text).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Adds hostnames to a list, once each (www. and the bare hostname count as one). */
export function addHosts(list: string[], more: Iterable<string | null | undefined>): string[] {
  const out = [...list];
  for (const host of more) {
    if (!host) continue;
    if (!out.some((h) => normalizeHost(h) === normalizeHost(host))) out.push(host.toLowerCase());
  }
  return out;
}

/**
 * Checks page rule changes as sent (API, CLI, add-site form). Unknown keys
 * and wrong values are refused with a SetupProblem that says what to send.
 */
export function checkPageRules(changes: Record<string, unknown>): Partial<PageRules> {
  const out: Partial<PageRules> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (!(PAGE_RULE_KEYS as readonly string[]).includes(key))
      throw new SetupProblem(`Unknown page rule "${key}". Send ${PAGE_RULE_KEYS.join(", ")}`);
    const k = key as PageRuleKey;
    if (k === "hostnames" || k === "queryAllowlist") {
      if (!Array.isArray(value)) throw new SetupProblem(`Send "${k}" as a list`);
      if (value.length > PAGE_RULE_LIST_MAX)
        throw new SetupProblem(`"${k}" takes at most ${PAGE_RULE_LIST_MAX} values`);
      if (k === "hostnames") out.hostnames = addHosts([], value.map(hostnameOf));
      else {
        const names: string[] = [];
        for (const v of value) {
          const name = typeof v === "string" ? v.trim() : "";
          if (!name || name.length > 100 || /[\s&=?#]/.test(name))
            throw new SetupProblem(
              `Query parameters are names like id or page (no spaces, &, =, ? or #), not ${JSON.stringify(v)}`,
            );
          // U+FFFD is also what any broken UTF-8 reads as, so no pattern
          // (GA4's, the re-count's) can say which spellings are this name.
          if (/[\uFFFD]|\p{Cs}/u.test(name))
            throw new SetupProblem(
              `Query parameter names must be whole characters (not U+FFFD or half of a pair): ${JSON.stringify(v)}`,
            );
          if (TAG_CLICK_IDS.includes(name.toLowerCase()))
            throw new SetupProblem(
              `"${name}" is an ad click ID and can't be kept as a query parameter (Pragnatics keeps only the kind of ad click, never its ID).`,
            );
          if (!names.includes(name)) names.push(name);
        }
        out.queryAllowlist = names;
      }
    } else {
      if (typeof value !== "boolean") throw new SetupProblem(`Send "${k}" as true or false`);
      out[k] = value;
    }
  }
  return out;
}

export const sameRules = (a: PageRules, b: PageRules) =>
  JSON.stringify(pageRulesOf(a)) === JSON.stringify(pageRulesOf(b));

/** The page rules that differ between two sets, in PAGE_RULE_KEYS order. */
export const pageRuleDifferences = (a: PageRules, b: PageRules): PageRuleKey[] => {
  const x = pageRulesOf(a);
  const y = pageRulesOf(b);
  return PAGE_RULE_KEYS.filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]));
};

/** A page rule in words, for messages: "Treat /About and /about as the same page: yes". */
export function describePageRule(key: PageRuleKey, rules: PageRules): string {
  const r = pageRulesOf(rules);
  const yes = (v: boolean) => (v ? "yes" : "no");
  switch (key) {
    case "hostnames":
      return `hostnames: ${r.hostnames.join(", ") || "none"}`;
    case "queryAllowlist":
      return `query parameters kept: ${r.queryAllowlist.join(", ") || "none"}`;
    case "lowercasePaths":
      return `/About and /about are one page: ${yes(r.lowercasePaths)}`;
    case "mergeSlashes":
      return `/page and /page/ are one page: ${yes(r.mergeSlashes)}`;
    case "mergeHostnames":
      return `all hostnames are one site: ${yes(r.mergeHostnames)}`;
  }
}

/** A re-count's state as answers show it. */
export interface RecountState {
  /** Waiting or under way since. */
  since: string;
  error: string | null;
}

/** Where the re-count keeps what it found about stored events (sync_window_work). */
const WORK_SCOPE = "page-rules";
const EVENTS_WITHOUT_QUERY = "events-without-query";

/**
 * Every website connector that must keep the same page rules as this
 * project's: its own, and those of every project that shares one of them
 * (and so on), so a shared connector's pages keep matching in each project
 * that uses it. With the projects they are in.
 */
export async function linkedRuleConnectors(
  db: Pick<Database, "execute">,
  projectId: string,
): Promise<{ connectorIds: string[]; projectIds: string[] }> {
  const rows = await db.execute<{ project_id: string; connector_id: string }>(sql`
    with recursive linked(project_id) as (
      select ${projectId}::uuid
      union
      select other.project_id from linked
      join project_connectors mine on mine.project_id = linked.project_id
      join connectors c on c.id = mine.connector_id and c.type <> 'github'
      join project_connectors other on other.connector_id = mine.connector_id
    )
    select l.project_id::text as project_id, pc.connector_id::text as connector_id
    from linked l
    join project_connectors pc on pc.project_id = l.project_id
    join connectors c on c.id = pc.connector_id and c.type <> 'github'
    order by pc.created_at, pc.connector_id`);
  return {
    connectorIds: [...new Set(rows.map((r) => r.connector_id))],
    projectIds: [...new Set([projectId, ...rows.map((r) => r.project_id)])],
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-10-02" → "2 Oct 2026": a day people read, the same in every browser. */
export function plainDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]} ${y}`;
}

/** "from 2 Oct 2025 to 23 Nov 2026", or "on 2 Oct 2025" for one day. */
export const dayRange = (from: string, to: string) =>
  from === to ? `on ${plainDay(from)}` : `from ${plainDay(from)} to ${plainDay(to)}`;

/** The project's page rules, its website connectors with their re-counts, and notes to show. */
export async function projectPageSettings(
  db: Pick<Database, "select" | "execute" | "delete">,
  projectId: string,
) {
  const rules = await projectPageRules(db, projectId);
  const rows = await db
    .select({
      id: connectors.id,
      name: connectors.name,
      type: connectors.type,
      recount: connectors.pageKeysRecount,
    })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(and(eq(projectConnectors.projectId, projectId), ne(connectors.type, "github")))
    .orderBy(projectConnectors.createdAt);
  const notes: string[] = [];
  for (const r of rows.filter((c) => c.type === "ga4")) {
    // Days read before Pragnatics asked GA4 for each page's hostname (and
    // query string) keep plain paths: their pages can't be split by
    // hostname or query parameter until they are read again.
    const [old] = await db.execute<{ from: string; to: string }>(sql`
      select min(date)::text as "from", max(date)::text as "to" from totals_breakdowns
      where connector_id = ${r.id} and kind = 'page' and path like '/%'`);
    // GA4 has no history copy to run again: the note says what it means only.
    if (old?.from)
      notes.push(
        `${r.name}: ${old.from === old.to ? `${plainDay(old.from)} was` : `days ${dayRange(old.from, old.to)} were`} copied before Pragnatics kept GA4's hostnames and query strings. On those days, pages can't be split by hostname or query string; the case and slash rules still apply.`,
      );
  }
  if (rules.queryAllowlist.length)
    for (const r of rows) {
      const range = await eventsWithoutQuery(db, r.id);
      if (range)
        notes.push(
          `${r.name}: events ${dayRange(range.from, range.to)} were stored before Pragnatics kept their query strings, so they stay under the page without ${rules.queryAllowlist.map((q) => `?${q}=`).join(" or ")}.${r.type === "umami" ? " Copy its history again (its connector settings, History copy) to split them by query parameter." : ""}`,
        );
    }
  // The tag's snippet lists the kept parameters (data-keep-params), and the script sends no
  // others: a snippet copied before the list's last change, or before data-keep-params
  // existed, doesn't send them. Shown under the fields where the list is edited, while it
  // isn't empty (when it last changed is not stored).
  if (rules.queryAllowlist.length)
    for (const r of rows.filter((c) => c.type === "pragnatics"))
      notes.push(
        `${r.name}: copy its snippet again from its connector page. A snippet copied before you last changed these query parameters, or before Pragnatics started listing them in it, doesn't send them.`,
      );
  for (const r of rows)
    if (r.recount?.fillHostnames && r.recount.hostnamesRetryAt)
      notes.push(
        `${r.name}: Pragnatics could not ask the service for the site's hostnames yet; it tries again later. You can also type them above.`,
      );
  return {
    rules: pageRulesOf(rules),
    connectors: rows.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      recount:
        r.recount && !r.recount.counted
          ? ({ since: r.recount.requestedAt, error: r.recount.error ?? null } as RecountState)
          : null,
    })),
    notes,
  };
}

/**
 * The days of a connector's events stored before events kept their query
 * string (url_query null on an event with a path), as the last re-count
 * found them, or null. Checked again here, within those days: once a fresh
 * import has replaced them, the record goes.
 */
async function eventsWithoutQuery(
  db: Pick<Database, "select" | "execute" | "delete">,
  connectorId: string,
): Promise<{ from: string; to: string } | null> {
  const lane = and(
    eq(syncWindowWork.connectorId, connectorId),
    eq(syncWindowWork.scope, WORK_SCOPE),
    eq(syncWindowWork.key, EVENTS_WITHOUT_QUERY),
  );
  const [row] = await db.select({ value: syncWindowWork.value }).from(syncWindowWork).where(lane);
  if (!row) return null;
  const range = JSON.parse(row.value.encoded) as { from: string; to: string };
  const [left] = await db.execute<{ from: string | null; to: string | null }>(sql`
    select (min(occurred_at) at time zone 'UTC')::date::text as "from",
      (max(occurred_at) at time zone 'UTC')::date::text as "to"
    from events where connector_id = ${connectorId}
      and occurred_at >= ${range.from}::date and occurred_at < ${range.to}::date + 1
      and url_path is not null and url_query is null`);
  if (!left?.from || !left.to) {
    await db.delete(syncWindowWork).where(lane);
    return null;
  }
  return { from: left.from, to: left.to };
}

/**
 * Changes the project's page rules: saved on each website connector that
 * must keep the same rules (linkedRuleConnectors: this project's, and those
 * of every project sharing one of them) whose rules differ, each asked for a
 * re-count. `check` runs with those connectors locked and can refuse (a
 * shared connector the caller may not change in every project that uses
 * it). Answers what changed and which connectors re-count.
 */
export async function changeProjectPageRules(
  db: Database,
  projectId: string,
  changes: Record<string, unknown>,
  options: { check?: (tx: Pick<Database, "select">, connectorIds: string[]) => Promise<void> } = {},
): Promise<{
  changed: Record<string, { from: unknown; to: unknown }>;
  recount: { id: string; name: string }[];
}> {
  if (!Object.keys(changes).length) throw new SetupProblem("Send at least one page rule to change");
  const wanted = checkPageRules(changes);
  return db.transaction(async (tx) => {
    const { connectorIds, projectIds } = await linkedRuleConnectors(tx, projectId);
    // Every writer of page keys in these projects waits, and none is half way
    // (lockPageRules): keys are built with the old rules or the new ones.
    await lockPageRules(tx, projectIds, "exclusive");
    const rows = connectorIds.length
      ? await tx
          .select({ connector: connectors })
          .from(connectors)
          .where(inArray(connectors.id, connectorIds))
          .orderBy(connectors.id)
          .for("update")
      : [];
    if (!rows.length)
      throw new SetupProblem(
        "This project has no website connector yet. Page rules are set when the first one is added.",
      );
    // Who uses them, read again under the locks: a project linked meanwhile counts.
    const locked = await linkedRuleConnectors(tx, projectId);
    if (
      locked.connectorIds.some((id) => !connectorIds.includes(id)) ||
      locked.projectIds.some((id) => !projectIds.includes(id))
    )
      throw new SetupProblem("The project's connectors changed meanwhile. Try again.");
    await options.check?.(tx, connectorIds);
    const current = await projectPageRules(tx, projectId);
    const next: PageRules = { ...pageRulesOf(current), ...wanted };
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of PAGE_RULE_KEYS)
      if (JSON.stringify(current[key]) !== JSON.stringify(next[key]))
        changed[key] = { from: current[key], to: next[key] };
    const recount: { id: string; name: string }[] = [];
    const requestedAt = new Date().toISOString();
    for (const { connector: c } of rows) {
      if (sameRules(c, next)) continue;
      await tx
        .update(connectors)
        .set({ ...next, pageKeysRecount: { requestedAt }, updatedAt: new Date() })
        .where(eq(connectors.id, c.id));
      recount.push({ id: c.id, name: c.name });
    }
    return { changed, recount };
  });
}

// ---------------------------------------------------------------------------
// The re-count
// ---------------------------------------------------------------------------

interface Table {
  name: string;
  /** The column steps are cut by (one step a month). */
  time: string;
  timestamp?: boolean;
  /** `raw`: hostname, url_path and url_query. Otherwise one column with a URL or path. */
  source: "raw" | string;
  /** Which rows have page keys. */
  where?: string;
  /** The counting copy's part this table's rows are in (packages/analytics). */
  copy?: AnalyticsKind;
  /** The copy's parts are days (totals_hours: one file per day), not months. */
  dayParts?: boolean;
  /** How the source column becomes a key, as its sync builds it: pageKeyOf unless said. */
  keyOf?: (page: string, rules: PageRules) => string;
}

/** Every table whose rows keep a page key, in the order they are re-counted. */
const TABLES: Table[] = [
  { name: "pageviews", time: "viewed_at", timestamp: true, source: "raw", copy: "pageviews" },
  {
    name: "events",
    time: "occurred_at",
    timestamp: true,
    source: "raw",
    where: "url_path is not null",
    copy: "events",
  },
  // visits: entry and exit pages, from the pageviews just re-counted (see visitsStep).
  { name: "visits", time: "started_at", timestamp: true, source: "visits", copy: "visits" },
  {
    name: "totals_breakdowns",
    time: "date",
    source: "path",
    // Month rows too (raw data retention's page_month and entry_page_month):
    // two paths that become one key are both counted for it (their numbers
    // add up; their visitors are at least the larger and at most the sum).
    where: "kind in ('page', 'entry_page', 'page_split', 'page_month', 'entry_page_month')",
    copy: "totals_breakdowns",
  },
  {
    name: "totals_period_visitors",
    time: "start",
    source: "value",
    where: "kind in ('page', 'entry_page')",
    copy: "totals_period_visitors",
  },
  { name: "gsc_pages", time: "date", source: "page" },
  { name: "gsc_query_pages", time: "date", source: "page" },
  { name: "gsc_url_inspection", time: "day", source: "page" },
  { name: "bing_pages", time: "week", source: "page" },
  { name: "bing_page_terms", time: "week", source: "page" },
  { name: "bing_positions", time: "week", source: "page" },
  { name: "bing_url_info", time: "day", source: "page" },
  { name: "bing_backlinks", time: "day", source: "page" },
  // Ad networks' pages: built as the ad sync builds them (adPageKey).
  { name: "ad_pages", time: "date", source: "page", keyOf: adPageKey },
  { name: "ad_pages_next", time: "date", source: "page", keyOf: adPageKey },
  // GA4's hours of totals days: built from
  // the path as the daily rows are. Last, so a re-count saved before these
  // were added keeps its place (steps are numbered by this list).
  // Pages of hour reads not finished yet first: a read swaps its staged rows
  // in with the keys they have, so a re-count stopped between these two steps
  // can only bring in rows already re-keyed.
  {
    name: "totals_hours_stage",
    time: "date",
    source: "path",
    where: "kind in ('page', 'entry_page')",
  },
  {
    name: "totals_hours",
    time: "date",
    source: "path",
    where: "kind in ('page', 'entry_page')",
    copy: "totals_hours",
    dayParts: true,
  },
];

/**
 * Distinct sources (or visits) done in one transaction: a month of a big
 * site is many batches, so the re-count's memory stays small and it can
 * stop at the deadline within a month.
 */
export const RECOUNT_BATCH = 5000;

/** The smallest batch: one that ran out of time is halved down to this. */
export const RECOUNT_MIN_BATCH = 100;
/** How far past the re-count's deadline one statement may run before it is stopped. */
export const RECOUNT_GRACE_MS = 30_000;

/**
 * Sources in the next batch: as many as fit in half the time left at the
 * last batch's pace (`msPerSource`), at least RECOUNT_MIN_BATCH and at most
 * `full`. Without a pace yet: `hint` (the size left by a batch that ran out
 * of time), else `full`.
 */
export function recountBatchSize(a: {
  full: number;
  hint?: number;
  left: number | null;
  msPerSource: number | null;
}): number {
  const min = Math.min(RECOUNT_MIN_BATCH, a.full);
  if (a.left === null || a.msPerSource === null)
    return Math.max(min, Math.min(a.full, a.hint ?? a.full));
  const fit = Math.floor(a.left / 2 / Math.max(a.msPerSource, 1e-6));
  return Math.max(min, Math.min(a.full, fit));
}

/** Postgres stopped a statement at statement_timeout (57014), anywhere in the error's causes. */
const isStatementTimeout = (error: unknown) => {
  for (let e = error; e; e = (e as { cause?: unknown }).cause)
    if ((e as { code?: unknown }).code === "57014") return true;
  return false;
};

/** A step's place: the table's index and the month, comparable as text. */
const stepId = (table: number, month: string) => `${String(table).padStart(2, "0")}:${month}`;
/**
 * The last steps: page group lists and rules, and site pages, of each of
 * the connector's projects (in project ID order), then the note on events
 * stored without their query string.
 */
const referencesStep = (projectId: string) => stepId(TABLES.length, `references:${projectId}`);
/** A project's group rules, after its keys (rebuildProjectRules). */
const rulesStep = (projectId: string) => `${referencesStep(projectId)}:rules`;
const EVENTS_NOTE_STEP = stepId(TABLES.length + 1, "events");

/** Months (YYYY-MM-01) with rows of this connector in the table, first to last. */
async function monthsOf(db: Tx, t: Table, connectorId: string): Promise<string[]> {
  const [range] = await db.execute<{ first: string | null; last: string | null }>(sql`
    select (min(${sql.raw(t.time)}) ${t.timestamp ? sql.raw("at time zone 'UTC'") : sql``})::date::text as first,
      (max(${sql.raw(t.time)}) ${t.timestamp ? sql.raw("at time zone 'UTC'") : sql``})::date::text as last
    from ${sql.raw(t.name)} where connector_id = ${connectorId}`);
  if (!range?.first || !range.last) return [];
  return analyticsMonths(range.first, range.last).map((m) => `${m}-01`);
}

const nextMonth = (month: string) => {
  const d = new Date(`${month}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
};

/**
 * A query string that holds a kept parameter (SQL regular expression): named
 * as the rules keep it, in any spelling the page key builder reads as that
 * name (`%69d=1` is `id=1`; keptParamNames), so every query string that can
 * change a key is built again. The others (most, such as campaign tags and
 * click IDs, also encoded ones) count as no query, so the re-count's map
 * stays as small as the site's pages.
 */
export const keptQueryPattern = (allowlist: readonly string[]) =>
  `(^|[?&])${keptParamNames(allowlist)}(=|&|$)`;

/** One batch: how many rows changed, and the last source done (null: the month is done). */
interface BatchResult {
  rows: number;
  next: string[] | null;
}

/**
 * One batch of a table's month: the next RECOUNT_BATCH distinct sources after
 * `after` (in order), their keys built again. Answers the rows changed and
 * where the next batch starts.
 */
async function tableBatch(
  tx: Tx,
  t: Table,
  c: { id: string; rules: PageRules },
  month: string,
  after: string[] | null,
  size = RECOUNT_BATCH,
): Promise<BatchResult> {
  const to = nextMonth(month);
  const time = sql.raw(t.time);
  const inMonth = t.timestamp
    ? sql`${time} >= ${month}::timestamptz and ${time} < ${to}::timestamptz`
    : sql`${time} >= ${month}::date and ${time} < ${to}::date`;
  const extra = t.where ? sql`and ${sql.raw(t.where)}` : sql``;
  const table = sql.raw(t.name);
  // A map from what was stored to its key: a temporary table, so the update is one join.
  await tx.execute(sql`create temporary table if not exists page_key_map
    (h text not null, p text not null, q text not null, k text not null) on commit drop`);
  await tx.execute(sql`truncate page_key_map`);
  if (t.source === "raw") {
    const keep = c.rules.queryAllowlist.length > 0;
    const kept = keptQueryPattern(c.rules.queryAllowlist);
    // The query only matters when it may hold a kept parameter.
    const queryOf = (column: string) =>
      keep
        ? sql`case when ${sql.raw(column)} ~ ${kept} then ${sql.raw(column)} else '' end`
        : sql`''`;
    const [ap, aq, ah] = after ?? [];
    const sources = await tx.execute<{ h: string; p: string; q: string }>(sql`
      select distinct url_path as p, ${queryOf("url_query")} as q, coalesce(hostname, '') as h
      from ${table} where connector_id = ${c.id} and ${inMonth} ${extra}
        ${after ? sql`and (url_path, ${queryOf("url_query")}, coalesce(hostname, '')) > (${ap}::text, ${aq}::text, ${ah}::text)` : sql``}
      order by 1, 2, 3 limit ${size}`);
    if (!sources.length) return { rows: 0, next: null };
    await fillMap(
      tx,
      sources.map((s) => ({
        ...s,
        k: buildPageKey({ hostname: s.h || null, path: s.p, query: s.q || null }, c.rules).pageKey,
      })),
    );
    const query = keep ? sql`and ${queryOf("t.url_query")} = m.q` : sql``;
    const changed = await tx.execute<{ part: string; n: number }>(sql`
      with u as (
        update ${table} t set page_key = m.k from page_key_map m
        where t.connector_id = ${c.id} and ${sql.raw(`t.${t.time}`)} >= ${month}::timestamptz
          and ${sql.raw(`t.${t.time}`)} < ${to}::timestamptz ${t.where ? sql.raw(`and t.${t.where}`) : sql``}
          and coalesce(t.hostname, '') = m.h and t.url_path = m.p ${query}
          and t.page_key is distinct from m.k
        returning ${sql.raw(`t.${t.time}`)} as at
      )
      select (at at time zone 'UTC')::date::text as part, count(*)::int as n from u group by 1`);
    if (t.copy)
      await markAnalytics(
        tx,
        c.id,
        t.copy,
        changed.map((r) => r.part),
      );
    const last = sources[sources.length - 1] as { h: string; p: string; q: string };
    return {
      rows: changed.reduce((n, r) => n + Number(r.n), 0),
      next: sources.length < size ? null : [last.p, last.q, last.h],
    };
  }
  const column = sql.raw(t.source);
  const sources = await tx.execute<{ p: string }>(sql`
    select distinct ${column} as p from ${table}
    where connector_id = ${c.id} and ${inMonth} ${extra}
      ${after ? sql`and ${column} > ${after[0]}::text` : sql``}
    order by 1 limit ${size}`);
  if (!sources.length) return { rows: 0, next: null };
  await fillMap(
    tx,
    sources.map((s) => ({ h: "", p: s.p, q: "", k: (t.keyOf ?? pageKeyOf)(s.p, c.rules) })),
  );
  const changed = await tx.execute<{ part: string; n: number }>(sql`
    with u as (
      update ${table} t set page_key = m.k from page_key_map m
      where t.connector_id = ${c.id} and ${sql.raw(`t.${t.time}`)} >= ${month}::date
        and ${sql.raw(`t.${t.time}`)} < ${to}::date ${t.where ? sql.raw(`and t.${t.where}`) : sql``}
        and ${sql.raw(`t.${t.source}`)} = m.p and t.page_key is distinct from m.k
      returning ${sql.raw(`t.${t.time}`)} as at
    )
    select ${t.dayParts ? sql`at::date::text` : sql`''`} as part, count(*)::int as n from u group by 1`);
  const n = changed.reduce((x, r) => x + Number(r.n), 0);
  if (n && t.copy)
    await markAnalytics(
      tx,
      c.id,
      t.copy,
      t.dayParts ? changed.map((r) => r.part) : [month.slice(0, 7)],
    );
  const last = sources[sources.length - 1] as { p: string };
  return { rows: n, next: sources.length < size ? null : [last.p] };
}

async function fillMap(tx: Tx, rows: { h: string; p: string; q: string; k: string }[]) {
  for (let i = 0; i < rows.length; i += 5000)
    await tx.execute(sql`
      insert into page_key_map (h, p, q, k)
      select h, p, q, k from jsonb_to_recordset(${JSON.stringify(rows.slice(i, i + 5000))}::jsonb)
        as x(h text, p text, q text, k text)`);
  await tx.execute(sql`analyze page_key_map`);
}

/**
 * Entry and exit pages of a batch of the visits that started in a month (the
 * next RECOUNT_BATCH by ID after `after`), from their pageviews.
 */
async function visitsBatch(
  tx: Tx,
  connectorId: string,
  month: string,
  after: string[] | null,
  size = RECOUNT_BATCH,
): Promise<BatchResult> {
  const to = nextMonth(month);
  const from = Number(after?.[0] ?? 0);
  const inMonth = sql`connector_id = ${connectorId} and started_at >= ${month}::timestamptz and started_at < ${to}::timestamptz`;
  const [batch] = await tx.execute<{ last: string | null; n: number }>(sql`
    select max(id)::text as last, count(*)::int as n from (
      select id from visits where ${inMonth} and id > ${from} order by id limit ${size}) b`);
  if (!batch?.last) return { rows: 0, next: null };
  const changed = await tx.execute<{ part: string; n: number }>(sql`
    with v as (
      select id, started_at, ended_at from visits
      where ${inMonth} and id > ${from} and id <= ${batch.last}::bigint
    ), pv as (
      select p.visit_id, p.page_key, p.viewed_at, p.source_pageview_id from pageviews p join v on v.id = p.visit_id
      where p.connector_id = ${connectorId} and p.viewed_at >= ${month}::timestamptz
        and p.viewed_at between v.started_at and v.ended_at
    ), en as (
      select distinct on (visit_id) visit_id, page_key from pv order by visit_id, viewed_at, source_pageview_id
    ), ex as (
      select distinct on (visit_id) visit_id, page_key from pv
      order by visit_id, viewed_at desc, source_pageview_id desc
    ), u as (
      update visits t set entry_page_key = en.page_key, exit_page_key = ex.page_key
      from en join ex using (visit_id)
      where t.id = en.visit_id
        and (t.entry_page_key is distinct from en.page_key or t.exit_page_key is distinct from ex.page_key)
      returning t.id
    )
    select floor(id / ${ANALYTICS_BLOCK})::bigint::text as part, count(*)::int as n from u group by 1`);
  await markAnalytics(
    tx,
    connectorId,
    "visits",
    changed.map((r) => r.part),
  );
  return {
    rows: changed.reduce((n, r) => n + Number(r.n), 0),
    next: Number(batch.n) < size ? null : [batch.last],
  };
}

/** Page group path rule kinds whose value is written like a page key. */
const PATH_RULES = new Set([
  "starts_with",
  "ends_with",
  "contains",
  "exclude_starts_with",
  "exclude_ends_with",
  "exclude_contains",
]);

/**
 * What a project keeps by page key besides the stored rows, built again with
 * its page rules: page group lists (merged when two keys become one, keeping
 * each source and the earliest added time), path rule values and
 * `exclude_exact` pages, site pages (from their URL; two that become one
 * keep the union of their sitemaps and the newest read) and internal links
 * (site_links, both ends; two that become one are one). One batch: the next
 * `size` keys after `after` (in order), so a big project is many short
 * transactions, each holding its page rules only for its batch (the group
 * rules are a step of their own: rebuildProjectRules). The rules are already the new
 * ones, so a writer between batches saves keys built with them, and a key
 * moved onto one still ahead is read again there and stays. Answers how
 * many keys moved, and the last key done (null: the project is done).
 */
export async function rebuildProjectKeys(
  tx: Tx,
  projectId: string,
  after: string | null = null,
  size = RECOUNT_BATCH,
): Promise<BatchResult> {
  const rules = pageRulesOf(await projectPageRules(tx, projectId));
  await tx.execute(sql`create temporary table if not exists page_key_moves
    (o text primary key, n text not null) on commit drop`);
  await tx.execute(sql`truncate page_key_moves`);
  // The batch's keys, with each site page's URL: the first `size` after
  // `after` of each place a key is kept, so each batch reads only its own.
  const from = after ?? "";
  const keys = await tx.execute<{ k: string; url: string | null }>(sql`
    select k, (select s.url from site_pages s where s.project_id = ${projectId} and s.page_key = k) as url
    from (
      (select p.page_key as k from page_group_pages p join page_groups g on g.id = p.group_id
        where g.project_id = ${projectId} and p.page_key > ${from} order by 1 limit ${size})
      union (select page_key from site_pages
        where project_id = ${projectId} and page_key > ${from} order by 1 limit ${size})
      union (select redirect_to from site_pages
        where project_id = ${projectId} and redirect_to > ${from} order by 1 limit ${size})
      union (select from_key from site_links
        where project_id = ${projectId} and from_key > ${from} order by 1 limit ${size})
      union (select to_key from site_links
        where project_id = ${projectId} and to_key > ${from} order by 1 limit ${size})
    ) keys order by k limit ${size}`);
  const moves = keys
    .map((r) => ({
      o: r.k,
      n: r.url && /^https?:\/\//i.test(r.url) ? pageKeyOf(r.url, rules) : storedPageKey(r.k, rules),
    }))
    .filter((m) => m.n !== m.o && m.n);
  if (moves.length)
    await tx.execute(sql`
      insert into page_key_moves (o, n)
      select o, n from jsonb_to_recordset(${JSON.stringify(moves)}::jsonb) as x(o text, n text)`);
  const moved = moves.length;
  const last = keys.length < size ? null : (keys[keys.length - 1] as { k: string }).k;
  if (moved) {
    // Taken out first, then put back under the new keys: a new key can be
    // another row's old one.
    await tx.execute(sql`create temporary table if not exists page_group_pages_moved
      (group_id uuid, page_key text, source text, added_at timestamptz) on commit drop`);
    await tx.execute(sql`truncate page_group_pages_moved`);
    await tx.execute(sql`
      with d as (
        delete from page_group_pages p using page_groups g, page_key_moves m
        where g.id = p.group_id and g.project_id = ${projectId} and m.o = p.page_key
        returning p.group_id, m.n, p.source, p.added_at
      )
      insert into page_group_pages_moved select * from d`);
    await tx.execute(sql`
      insert into page_group_pages (group_id, page_key, source, added_at)
      select group_id, page_key, source, min(added_at) from page_group_pages_moved group by 1, 2, 3
      on conflict (group_id, page_key, source)
        do update set added_at = least(page_group_pages.added_at, excluded.added_at)`);
    await tx.execute(sql`create temporary table if not exists site_pages_moved
      (like site_pages) on commit drop`);
    await tx.execute(sql`truncate site_pages_moved`);
    await tx.execute(sql`
      with d as (
        delete from site_pages s using page_key_moves m
        where s.project_id = ${projectId} and m.o = s.page_key
        returning s.project_id, m.n, s.url, s.sitemaps, s.sitemap_seen_at, s.lastmod,
          s.in_sitemap, s.read_at, s.status, s.breadcrumbs, s.redirect_to, s.read_failures,
          s.links_read_at, s.links_left_out
      )
      insert into site_pages_moved (project_id, page_key, url, sitemaps, sitemap_seen_at, lastmod,
        in_sitemap, read_at, status, breadcrumbs, redirect_to, read_failures, links_read_at,
        links_left_out)
      select * from d`);
    await tx.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, sitemap_seen_at, lastmod,
        in_sitemap, read_at, status, breadcrumbs, redirect_to, read_failures, links_read_at,
        links_left_out)
      select b.project_id, b.page_key, b.url, coalesce(f.sitemaps, '{}'), a.sitemap_seen_at,
        a.lastmod, a.in_sitemap, a.read_at, b.status, b.breadcrumbs,
        case when b.read_at is null then a.redirect_to else b.redirect_to end, b.read_failures,
        b.links_read_at, b.links_left_out
      from (
        select distinct on (page_key) * from site_pages_moved
        order by page_key, read_at desc nulls last, in_sitemap desc, url
      ) b
      join (
        select page_key, max(sitemap_seen_at) as sitemap_seen_at, max(lastmod) as lastmod,
          bool_or(in_sitemap) as in_sitemap, max(read_at) as read_at,
          -- None read yet: a redirect one of them was found with.
          (array_agg(redirect_to order by in_sitemap desc, url)
            filter (where redirect_to is not null))[1] as redirect_to
        from site_pages_moved group by page_key
      ) a using (page_key)
      left join (
        select page_key, array_agg(distinct file) as sitemaps
        from site_pages_moved, unnest(sitemaps) as file group by page_key
      ) f using (page_key)
      on conflict (project_id, page_key) do update set
        sitemaps = array(select distinct unnest(site_pages.sitemaps || excluded.sitemaps)),
        sitemap_seen_at = greatest(site_pages.sitemap_seen_at, excluded.sitemap_seen_at),
        lastmod = greatest(site_pages.lastmod, excluded.lastmod),
        in_sitemap = site_pages.in_sitemap or excluded.in_sitemap,
        url = case when excluded.read_at > site_pages.read_at or site_pages.read_at is null
          then excluded.url else site_pages.url end,
        status = case when excluded.read_at > site_pages.read_at or site_pages.read_at is null
          then excluded.status else site_pages.status end,
        read_failures = case when excluded.read_at > site_pages.read_at or site_pages.read_at is null
          then excluded.read_failures else site_pages.read_failures end,
        breadcrumbs = case when excluded.read_at > site_pages.read_at or site_pages.read_at is null
          then excluded.breadcrumbs else site_pages.breadcrumbs end,
        links_read_at = case when excluded.read_at > site_pages.read_at or site_pages.read_at is null
          then excluded.links_read_at else site_pages.links_read_at end,
        links_left_out = case when excluded.read_at > site_pages.read_at or site_pages.read_at is null
          then excluded.links_left_out else site_pages.links_left_out end,
        -- The newest read's redirect, none when it had none; neither read
        -- yet: either one's.
        redirect_to = case
          when excluded.read_at is null and site_pages.read_at is null
            then coalesce(site_pages.redirect_to, excluded.redirect_to)
          when excluded.read_at > site_pages.read_at or site_pages.read_at is null
            then excluded.redirect_to else site_pages.redirect_to end,
        read_at = greatest(site_pages.read_at, excluded.read_at)`);
    await tx.execute(sql`
      update site_pages s set redirect_to = m.n from page_key_moves m
      where s.project_id = ${projectId} and s.redirect_to = m.o`);
    // A page never redirects to itself (`/A → /a` once both are `/a`).
    await tx.execute(sql`
      update site_pages s set redirect_to = null from page_key_moves m
      where s.project_id = ${projectId} and s.page_key = m.n and s.redirect_to = s.page_key`);
    // Internal links under the new keys, at either end; two that become one
    // are one, and a page never links to itself.
    await tx.execute(sql`
      with d as (
        delete from site_links l
        where l.project_id = ${projectId} and (l.from_key in (select o from page_key_moves)
          or l.to_key in (select o from page_key_moves))
        returning l.from_key, l.to_key
      )
      insert into site_links (project_id, from_key, to_key)
      select ${projectId}::uuid, coalesce(mf.n, d.from_key), coalesce(mt.n, d.to_key) from d
      left join page_key_moves mf on mf.o = d.from_key
      left join page_key_moves mt on mt.o = d.to_key
      where coalesce(mf.n, d.from_key) <> coalesce(mt.n, d.to_key)
      on conflict do nothing`);
  }
  return { rows: moved, next: last === null ? null : [last] };
}

/**
 * A project's page group rules built again with its page rules: path rule
 * values written like page keys, and exclude_exact pages with their
 * spellings; two that become one are one rule (the older, or the one not
 * changed). One batch: the next `size` rules after `after` (group, added
 * time, ID), so even one group with many rules is many short transactions.
 * A rule that would take the value of one not done yet that changes too
 * is done with it, in the same batch (a rule built again stays the same).
 * Answers how many rules changed, and the last rule done (null: the
 * project is done). `after` may also be a group alone: the groups up to it
 * are done.
 */
export async function rebuildProjectRules(
  tx: Tx,
  projectId: string,
  after: string[] | null = null,
  size = RECOUNT_BATCH,
): Promise<BatchResult> {
  const rules = pageRulesOf(await projectPageRules(tx, projectId));
  type Rule = {
    id: string;
    group_id: string;
    kind: string;
    value: string;
    page: string | null;
    created_at: string;
  };
  const from =
    after && after.length >= 3
      ? sql`and (r.group_id, r.created_at, r.id) >
          (${after[0]}::uuid, ${after[1]}::timestamptz, ${after[2]}::uuid)`
      : after?.[0]
        ? sql`and r.group_id > ${after[0]}::uuid`
        : sql``;
  const batchRows = await tx.execute<Rule>(sql`
    select r.id::text as id, r.group_id::text as group_id, r.kind, r.value, r.page,
      r.created_at::text as created_at
    from page_group_rules r join page_groups g on g.id = r.group_id
    where g.project_id = ${projectId} and r.kind <> 'sitemap' ${from}
    order by r.group_id, r.created_at, r.id limit ${size}`);
  if (!batchRows.length) return { rows: 0, next: null };
  const lastRow = batchRows[batchRows.length - 1] as Rule;
  const next = batchRows.length < size ? null : [lastRow.group_id, lastRow.created_at, lastRow.id];
  const built = (r: Rule) => {
    const value =
      r.kind === "exclude_exact"
        ? storedPageKey(r.value, rules)
        : PATH_RULES.has(r.kind)
          ? pathRuleValue(r.kind, r.value, rules)
          : r.value;
    const page = r.page === null ? null : storedPageKey(r.page, rules);
    return value && (value !== r.value || page !== r.page) ? { ...r, value, page } : null;
  };
  const ruleId = (r: { group_id: string; kind: string; value: string; page: string | null }) =>
    JSON.stringify([r.group_id, r.kind, r.page ?? "", r.value]);
  // The batch, and the rules outside it that hold a value one of it takes:
  // one that changes too is done now; one that stays keeps its value.
  const batch = new Map<string, Rule>(batchRows.map((r) => [r.id, r]));
  const changed = new Map<string, Rule>();
  const taken = new Set<string>();
  let todo = [...batchRows];
  while (todo.length) {
    const moving: Rule[] = [];
    for (const r of todo) {
      const b = built(r);
      if (b) {
        changed.set(r.id, b);
        moving.push(b);
      } else taken.add(ruleId(r));
    }
    todo = [];
    if (!moving.length) break;
    const holders = await tx.execute<Rule>(sql`
      select r.id::text as id, r.group_id::text as group_id, r.kind, r.value, r.page,
        r.created_at::text as created_at
      from page_group_rules r
      join jsonb_to_recordset(${JSON.stringify(moving)}::jsonb)
        as x(group_id uuid, kind text, value text, page text)
        on r.group_id = x.group_id and r.kind = x.kind and r.value = x.value
          and coalesce(r.page, '') = coalesce(x.page, '')`);
    for (const h of holders)
      if (!batch.has(h.id)) {
        batch.set(h.id, h);
        todo.push(h);
      }
  }
  // Changed in place (each keeps its ID and added time). A rule that
  // becomes one already there, or one an older rule becomes, goes.
  const order = [...changed.values()].sort(
    (a, b) =>
      (a.group_id < b.group_id ? -1 : a.group_id > b.group_id ? 1 : 0) ||
      (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const gone: string[] = [];
  const kept: Rule[] = [];
  for (const r of order) {
    if (taken.has(ruleId(r))) gone.push(r.id);
    else {
      taken.add(ruleId(r));
      kept.push(r);
    }
  }
  if (gone.length)
    await tx.execute(sql`
      delete from page_group_rules where id in (
        select x::uuid from jsonb_array_elements_text(${JSON.stringify(gone)}::jsonb) x)`);
  if (kept.length) {
    const list = JSON.stringify(kept);
    // Through a value no rule has first, so two rules trading values never clash.
    await tx.execute(sql`
      update page_group_rules r set value = 'moving:' || r.id::text, page = null
      from jsonb_to_recordset(${list}::jsonb) as x(id uuid) where r.id = x.id`);
    await tx.execute(sql`
      update page_group_rules r set value = x.value, page = x.page
      from jsonb_to_recordset(${list}::jsonb) as x(id uuid, value text, page text)
      where r.id = x.id`);
  }
  return { rows: changed.size, next };
}

/** Records the days of a connector's events stored before they kept their query string (S7 note), or clears it. */
async function noteEventsWithoutQuery(tx: Tx, connectorId: string) {
  const [range] = await tx.execute<{ from: string | null; to: string | null }>(sql`
    select (min(occurred_at) at time zone 'UTC')::date::text as "from",
      (max(occurred_at) at time zone 'UTC')::date::text as "to"
    from events where connector_id = ${connectorId} and url_path is not null and url_query is null`);
  const lane = and(
    eq(syncWindowWork.connectorId, connectorId),
    eq(syncWindowWork.scope, WORK_SCOPE),
    eq(syncWindowWork.key, EVENTS_WITHOUT_QUERY),
  );
  if (!range?.from || !range.to) {
    await tx.delete(syncWindowWork).where(lane);
    return;
  }
  const value = { encoded: JSON.stringify({ from: range.from, to: range.to }) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId, scope: WORK_SCOPE, key: EVENTS_WITHOUT_QUERY, value })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value },
    });
}

/**
 * After a re-count: the project's sitemap read starts over when it was made
 * with other page rules than the project's now. Progress saved with the
 * current rules (pageRulesKey) is kept, with its daily pause, and so is a
 * read finished after the rules changed (`since`: a read with the old
 * rules saves nothing after that). Older progress, or progress without its
 * rules, is cleared, and the last read time with it, so the reader reads
 * again on its next run.
 */
export async function forgetOldSitemapReads(
  db: Pick<Database, "select" | "execute">,
  projectId: string,
  since: string,
) {
  const rules = pageRulesKey(await projectPageRules(db, projectId));
  await db.execute(sql`
    update site_reader_state set sitemap_progress = null, sitemaps_read_at = null
    where project_id = ${projectId}
      and not coalesce(sitemap_progress ->> 'rules' = ${rules}, false)
      and not (sitemap_progress is null
        and coalesce(sitemaps_read_at >= ${since}::timestamptz, true))`);
}

/**
 * Builds every stored page key of a connector again with its current page
 * rules, from where the last run stopped; then, for each project that uses
 * it, the page group lists and rules and site pages (rebuildProjectKeys).
 * Each batch (up to RECOUNT_BATCH sources of a table's month, fewer when
 * time is short: recountBatchSize) is its own transaction and can run again
 * safely; a statement still running RECOUNT_GRACE_MS after the deadline is
 * stopped (the run stops, and the next starts with half the batch). Answers `done`, or `stopped` when
 * the deadline came first (progress is kept). Rows a sync writes meanwhile
 * already get the current rules.
 *
 * Run it through runPageKeyRecounts, which holds the connector's sync lock.
 */
export async function recountPageKeys(
  db: Database,
  connectorId: string,
  options: {
    deadline?: Date;
    log?: (message: string) => void;
    now?: () => Date;
    /** Sources per batch at most (tests): RECOUNT_BATCH. */
    batchSize?: number;
    /** How far past the deadline one statement may run (tests): RECOUNT_GRACE_MS. */
    graceMs?: number;
  } = {},
): Promise<{ status: "done" | "stopped" | "none"; rows: number }> {
  const now = options.now ?? (() => new Date());
  const full = options.batchSize ?? RECOUNT_BATCH;
  const graceMs = options.graceMs ?? RECOUNT_GRACE_MS;
  const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!c?.pageKeysRecount || c.pageKeysRecount.counted) return { status: "none", rows: 0 };
  const { requestedAt } = c.pageKeysRecount;
  const rules = pageRulesOf(c);
  const mine = and(
    eq(connectors.id, c.id),
    sql`${connectors.pageKeysRecount}->>'requestedAt' = ${requestedAt}`,
  );
  // How long a source took in this run's last batch: the next batch takes
  // only as many as fit in the time left (recountBatchSize). The first one
  // starts at the size a batch that ran out of time last left (batchSize).
  let msPerSource: number | null = null;
  /** Runs one batch of a step with the state as saved; null when a newer change came or time is up. */
  const batch = async (
    id: string,
    work: (tx: Tx, after: string[] | null, size: number) => Promise<BatchResult>,
  ): Promise<BatchResult | null> => {
    const [state] = await db
      .select({ recount: connectors.pageKeysRecount })
      .from(connectors)
      .where(eq(connectors.id, c.id));
    const r = state?.recount;
    // A newer change started it again, with other rules: the next run does it.
    if (!r || r.requestedAt !== requestedAt) return null;
    if (r.done && id <= r.done) return { rows: 0, next: null };
    const at = now().getTime();
    if (options.deadline && at >= options.deadline.getTime()) return null;
    const after = r.cursor?.step === id ? r.cursor.after : null;
    const left = options.deadline ? options.deadline.getTime() - at : null;
    const size = recountBatchSize({ full, hint: r.batchSize, left, msPerSource });
    const started = performance.now();
    try {
      const result = await db.transaction(async (tx) => {
        // No statement of the batch runs long past the deadline: one that
        // would is stopped, and the batch is done again, smaller, next time.
        if (left !== null)
          await tx.execute(
            sql.raw(
              `set local statement_timeout = ${Math.min(2 ** 31 - 1, Math.max(1000, Math.ceil(left + graceMs)))}`,
            ),
          );
        const result = await work(tx, after, size);
        const { cursor: _, ...rest } = r;
        await tx
          .update(connectors)
          .set({
            pageKeysRecount: result.next
              ? { ...r, cursor: { step: id, after: result.next } }
              : { ...rest, done: id },
          })
          .where(mine);
        return result;
      });
      msPerSource = (performance.now() - started) / size;
      return result;
    } catch (error) {
      if (!isStatementTimeout(error)) throw error;
      const smaller = Math.max(RECOUNT_MIN_BATCH, Math.floor(size / 2));
      await db
        .update(connectors)
        .set({
          pageKeysRecount: sql`${connectors.pageKeysRecount} || ${JSON.stringify({ batchSize: smaller })}::jsonb`,
        })
        .where(mine);
      options.log?.(
        `${c.name}: a re-count batch of ${size} ran out of time; the next run goes on with ${smaller}`,
      );
      return null;
    }
  };
  let rows = 0;
  for (const [index, t] of TABLES.entries()) {
    const months = await monthsOf(db, t, c.id);
    for (const month of months) {
      const id = stepId(index, month);
      for (;;) {
        const result = await batch(id, (tx, after, size) =>
          t.source === "visits"
            ? visitsBatch(tx, c.id, month, after, size)
            : tableBatch(tx, t, { id: c.id, rules }, month, after, size),
        );
        if (!result) return { status: "stopped", rows };
        rows += result.rows;
        if (!result.next) break;
      }
    }
  }
  // Page group lists and rules, and site pages, of each project that uses
  // it: each project its own step, in batches of keys, each its own
  // transaction under the project's page rules (exclusive), so no writer
  // saves a key built with the old rules or read before the move, and none
  // waits longer than a batch. A stop goes on from the last batch done.
  const projectIds = await db
    .select({ id: projectConnectors.projectId })
    .from(projectConnectors)
    .where(eq(projectConnectors.connectorId, c.id))
    .orderBy(projectConnectors.projectId);
  for (const p of projectIds)
    for (const [id, rebuild] of [
      [
        referencesStep(p.id),
        (tx: Tx, after: string[] | null, size: number) =>
          rebuildProjectKeys(tx, p.id, after?.[0] ?? null, size),
      ],
      [
        rulesStep(p.id),
        (tx: Tx, after: string[] | null, size: number) =>
          rebuildProjectRules(tx, p.id, after, size),
      ],
    ] as const)
      for (;;) {
        const refs = await batch(id, async (tx, after, size) => {
          await lockPageRules(tx, [p.id], "exclusive");
          return rebuild(tx, after, size);
        });
        if (!refs) return { status: "stopped", rows };
        rows += refs.rows;
        if (!refs.next) break;
      }
  const note = await batch(EVENTS_NOTE_STEP, async (tx) => {
    await noteEventsWithoutQuery(tx, c.id);
    return { rows: 0, next: null };
  });
  if (!note) return { status: "stopped", rows };
  // Done: only hostnames still to ask (the service could not be reached) keep a state.
  const [last] = await db
    .select({ recount: connectors.pageKeysRecount })
    .from(connectors)
    .where(eq(connectors.id, c.id));
  const waitForHosts = last?.recount?.fillHostnames && last.recount.hostnamesRetryAt;
  await db
    .update(connectors)
    .set({
      pageKeysRecount: waitForHosts
        ? {
            requestedAt,
            counted: true,
            fillHostnames: true,
            hostnameTries: last.recount?.hostnameTries,
            hostnamesRetryAt: last.recount?.hostnamesRetryAt,
          }
        : null,
    })
    .where(mine);
  // Sitemap reads made with the old rules: read again soon, from the start,
  // with the new ones (a read under way with the old rules saves no state:
  // holdPageRules in the reader).
  for (const p of projectIds) await forgetOldSitemapReads(db, p.id, requestedAt);
  options.log?.(`${c.name}: page keys re-counted with its page rules (${rows} rows changed)`);
  return { status: "done", rows };
}

// ---------------------------------------------------------------------------
// Hostnames from the service
// ---------------------------------------------------------------------------

/**
 * The site's hostnames as the service knows them: a Umami website's domain,
 * a GA4 property's web stream addresses, a Search Console or Bing site.
 * Umami and GA4 are asked live with `secret` (the connector's key as saved).
 */
export async function sourceHostnames(
  c: Pick<Connector, "type" | "config">,
  secret: string | null,
  clients: SetupClients = serviceClients,
): Promise<string[]> {
  const config = c.config;
  if (c.type === "gsc" || c.type === "bing")
    return addHosts([], [siteHost(String(config.siteUrl ?? ""))]);
  if (!secret) return [];
  if (c.type === "umami") {
    const website = await clients
      .umami(String(config.baseUrl), JSON.parse(secret), {
        publicOnly: config.publicOnly === true,
      })
      .website(String(config.websiteId));
    return website.domain ? addHosts([], [hostOfDomain(website.domain)]) : [];
  }
  if (c.type === "ga4") {
    const ga4 = clients.ga4(parseServiceAccount(secret));
    return addHosts([], await ga4.webStreamHosts(String(config.propertyId)));
  }
  return [];
}

/** A Umami website's domain as typed there (`example.com`, `https://example.com/`). */
const hostOfDomain = (domain: string) => {
  try {
    return hostnameOf(domain);
  } catch {
    return null;
  }
};

/** Waits between tries to ask a service for hostnames: 1 hour, doubling, at most a week. */
export const hostnameRetryWait = (tries: number) =>
  Math.min(7 * 24, 2 ** Math.max(0, tries - 1)) * 3_600_000;

/** Connector types whose hostnames are asked from the service with the connector's key. */
const KEYED_HOSTS = new Set(["umami", "ga4"]);

/**
 * The hostnames a connector's stored pages are on (pageviews, events, GA4
 * pages, Search Console, Bing and ad network URLs), as page keys write them
 * (normalizeHost: no www., port or case). `more`: there are more than
 * `limit`, and only some are given.
 */
export async function storedHosts(
  db: Pick<Database, "execute">,
  connectorId: string,
  limit = 100,
): Promise<{ hosts: string[]; more: boolean }> {
  const rows = await db.execute<{ h: string }>(sql`
    select distinct regexp_replace(regexp_replace(regexp_replace(regexp_replace(
      lower(trim(h)), '^.*@', ''), ':[0-9]+$', ''), '[.]+$', ''), '^www[.]', '') as h
    from (
      select hostname as h from pageviews where connector_id = ${connectorId}
      union select hostname from events where connector_id = ${connectorId}
      union select substring(path from '(?i)^https?://([^/?#]+)') from totals_breakdowns
        where connector_id = ${connectorId} and kind = 'page'
      union select substring(page from '(?i)^https?://([^/?#]+)') from gsc_pages where connector_id = ${connectorId}
      union select substring(page from '(?i)^https?://([^/?#]+)') from bing_pages where connector_id = ${connectorId}
      union select substring(page from '(?i)^(?:https?:)?//([^/?#]+)') from ad_pages where connector_id = ${connectorId}
    ) x where nullif(trim(h), '') is not null
    limit ${limit + 1}`);
  const hosts = new Set<string>();
  for (const r of rows.slice(0, limit)) {
    const host = normalizeHost(r.h);
    if (host) hosts.add(host);
  }
  return { hosts: [...hosts], more: rows.length > limit };
}

/** A stored hostname the service's own hostnames confirm: one of them, or a subdomain of one. */
const confirmedBy = (found: string[]) => (host: string) =>
  found.some((f) => {
    const site = normalizeHost(f);
    return host === site || host.endsWith(`.${site}`);
  });

/**
 * Fills a connector's empty hostnames once (connectors added before setup
 * saved them): from its own service, else from the other connectors of its
 * projects (their hostnames, or their Search Console or Bing site).
 *
 * Empty hostnames made every hostname one site, so no stored page may move:
 * the hostnames are filled only when the service confirms every hostname
 * the stored pages are on (each is a found hostname or a subdomain of one),
 * and then all of them are saved, as one site (merge_hostnames) when pages
 * are on any but the main one. Otherwise they stay empty (and merged, as
 * migration 0034 set it for pages on several hostnames); the owner can type
 * them in Page addresses.
 *
 * Answers the hostnames saved (none: left empty), and `failed` when the
 * service could not be asked (no key to ask with, or it could not be
 * reached) and nothing else knew them: asked again later.
 */
async function fillHostnames(
  db: Database,
  c: Connector,
  secretKey: string | undefined,
  clients: SetupClients,
  log: (message: string) => void,
): Promise<{ hosts: string[]; failed: boolean }> {
  let hosts: string[] = [];
  let failed = false;
  try {
    const [key] = secretKey ? await connectorKeys(db, c.id) : [];
    const secret = key && secretKey ? decryptSecret(key.secretEncrypted, secretKey) : null;
    if (KEYED_HOSTS.has(c.type) && !secret) {
      failed = true;
      log(
        `${c.name}: could not read its hostnames from the service: ${
          secretKey ? "its key is not saved" : "PRAGNATICS_SECRET_KEY is not set"
        }`,
      );
    } else hosts = await sourceHostnames(c, secret, clients);
  } catch (error) {
    failed = true;
    log(`${c.name}: could not read its hostnames from the service: ${describeError(error)}`);
  }
  if (!hosts.length) {
    const others = await db.execute<{
      type: string;
      hostnames: string[];
      config: Record<string, unknown>;
    }>(sql`
      select o.type, o.hostnames, o.config from project_connectors l
      join project_connectors ol on ol.project_id = l.project_id and ol.connector_id <> l.connector_id
      join connectors o on o.id = ol.connector_id
      where l.connector_id = ${c.id} and o.type <> 'github'
      order by ol.is_primary desc, ol.created_at`);
    for (const o of others) {
      hosts = addHosts(hosts, o.hostnames);
      if (o.type === "gsc" || o.type === "bing")
        hosts = addHosts(hosts, [siteHost(String(o.config.siteUrl ?? ""))]);
    }
  }
  if (!hosts.length) return { hosts, failed };
  // Stored pages on a hostname other than the main one were paths too:
  // they stay one site with it (merge_hostnames).
  const { hosts: seen, more } = await storedHosts(db, c.id, PAGE_RULE_LIST_MAX);
  const main = normalizeHost(hosts[0] as string);
  const merge = seen.some((h) => h !== main);
  const unconfirmed = seen.filter((h) => !confirmedBy(hosts)(h));
  const all = addHosts(hosts, seen);
  if (unconfirmed.length || more || all.length > PAGE_RULE_LIST_MAX) {
    log(
      `${c.name}: hostnames left empty, so every hostname stays one site: ${
        unconfirmed.length
          ? `its stored pages are also on ${unconfirmed.slice(0, 5).join(", ")}${unconfirmed.length > 5 ? " and more" : ""}, which the service does not list`
          : `its stored pages are on more than ${PAGE_RULE_LIST_MAX} hostnames`
      }`,
    );
    if (seen.length > 1 || more)
      await db
        .update(connectors)
        .set({ mergeHostnames: true })
        .where(and(eq(connectors.id, c.id), sql`cardinality(${connectors.hostnames}) = 0`));
    return { hosts: [], failed: false };
  }
  hosts = all;
  await db.transaction(async (tx) => {
    // Hostnames are page rules: writers of the connector's projects wait.
    const projects = await tx
      .select({ id: projectConnectors.projectId })
      .from(projectConnectors)
      .where(eq(projectConnectors.connectorId, c.id));
    await lockPageRules(
      tx,
      projects.map((p) => p.id),
      "exclusive",
    );
    await tx
      .update(connectors)
      .set({
        hostnames: hosts,
        ...(merge ? { mergeHostnames: true } : {}),
      })
      .where(and(eq(connectors.id, c.id), sql`cardinality(${connectors.hostnames}) = 0`));
  });
  return { hosts, failed: false };
}

export type RecountStatus = "done" | "stopped" | "none" | "busy" | "failed";

/**
 * The worker's turn (and the CLI's, for some connectors): every connector
 * with a waiting re-count, oldest first, each under the maintenance lock
 * (shared) and its sync lock (a running sync is left alone: `busy`; the next
 * run continues), until the deadline. Empty hostnames are filled from the
 * service first; when the service can't be asked, the re-count goes on and
 * the hostnames are asked again later (1 hour, doubling, at most a week), and
 * once they are found, stored keys are counted again with them.
 */
export async function runPageKeyRecounts(
  conn: Conn,
  options: {
    deadline: Date;
    secretKey?: string;
    clients?: SetupClients;
    log?: (message: string) => void;
    now?: () => Date;
    /** Only these connectors (the CLI's project). */
    connectorIds?: string[];
  },
): Promise<{ connectorId: string; name: string; status: RecountStatus; rows: number }[]> {
  const { db } = conn;
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => new Date());
  const waiting = await db
    .select({ id: connectors.id, name: connectors.name })
    .from(connectors)
    .where(
      and(
        sql`${connectors.pageKeysRecount} is not null`,
        options.connectorIds ? inArray(connectors.id, options.connectorIds) : undefined,
      ),
    )
    .orderBy(sql`${connectors.pageKeysRecount}->>'requestedAt'`);
  const out: { connectorId: string; name: string; status: RecountStatus; rows: number }[] = [];
  for (const [i, w] of waiting.entries()) {
    if (now() >= options.deadline) break;
    const lock = await conn.sql.reserve();
    let maintenance = false;
    let held = false;
    try {
      const [m] = await lock<{ locked: boolean }[]>`
        select pg_try_advisory_lock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0)) as locked`;
      if (!m?.locked) {
        // Database maintenance (an upgrade) is under way: everything waits.
        for (const rest of waiting.slice(i))
          out.push({ connectorId: rest.id, name: rest.name, status: "busy", rows: 0 });
        break;
      }
      maintenance = true;
      await assertDatabaseCurrent(db);
      const [l] = await lock<{ locked: boolean }[]>`
        select pg_try_advisory_lock(hashtextextended(${`pragnatics-sync:${w.id}`}, 0)) as locked`;
      if (!l?.locked) {
        out.push({ connectorId: w.id, name: w.name, status: "busy", rows: 0 });
        continue;
      }
      held = true;
      const [c] = await db.select().from(connectors).where(eq(connectors.id, w.id));
      const r = c?.pageKeysRecount;
      if (!c || !r) continue;
      if (r.fillHostnames && (!r.hostnamesRetryAt || now().toISOString() >= r.hostnamesRetryAt)) {
        const before = c.hostnames.length;
        const { hosts, failed } = before
          ? { hosts: c.hostnames, failed: false }
          : await fillHostnames(db, c, options.secretKey, options.clients ?? serviceClients, log);
        if (failed) {
          // Asked again later; the re-count goes on with what is known.
          const tries = (r.hostnameTries ?? 0) + 1;
          const retryAt = new Date(now().getTime() + hostnameRetryWait(tries)).toISOString();
          await db
            .update(connectors)
            .set({
              pageKeysRecount: sql`${connectors.pageKeysRecount} || ${JSON.stringify({ hostnameTries: tries, hostnamesRetryAt: retryAt })}::jsonb`,
            })
            .where(eq(connectors.id, c.id));
          log(`${c.name}: hostnames asked again after ${retryAt}`);
          if (r.counted) {
            out.push({ connectorId: c.id, name: c.name, status: "none", rows: 0 });
            continue;
          }
        } else {
          if (!before && hosts.length)
            log(`${c.name}: hostnames filled from its service: ${hosts.join(", ")}`);
          const {
            fillHostnames: _f,
            hostnameTries: _t,
            hostnamesRetryAt: _r,
            counted,
            ...rest
          } = r;
          // Hostnames found after the keys were counted without them: count again.
          const again = counted && !before && hosts.length > 0;
          await db
            .update(connectors)
            .set({
              pageKeysRecount: counted
                ? again
                  ? { requestedAt: now().toISOString() }
                  : null
                : rest,
            })
            .where(eq(connectors.id, c.id));
          if (counted && !again) {
            out.push({ connectorId: c.id, name: c.name, status: "done", rows: 0 });
            continue;
          }
        }
      } else if (r.counted) continue;
      const result = await recountPageKeys(db, c.id, { deadline: options.deadline, log, now });
      out.push({ connectorId: c.id, name: c.name, status: result.status, rows: result.rows });
    } catch (error) {
      const message = describeError(error).slice(0, 500);
      log(`${w.name}: page key re-count stopped: ${message}`);
      await db
        .update(connectors)
        .set({
          pageKeysRecount: sql`${connectors.pageKeysRecount} || ${JSON.stringify({ error: message })}::jsonb`,
        })
        .where(and(eq(connectors.id, w.id), sql`${connectors.pageKeysRecount} is not null`))
        .catch(() => {});
      out.push({ connectorId: w.id, name: w.name, status: "failed", rows: 0 });
    } finally {
      if (held)
        await lock`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${w.id}`}, 0))`.catch(
          () => {},
        );
      if (maintenance)
        await lock`select pg_advisory_unlock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0))`.catch(
          () => {},
        );
      lock.release();
    }
  }
  return out;
}

/** Whether any of these connectors has a re-count waiting or under way. */
export async function recountWaiting(db: Pick<Database, "select">, connectorIds: string[]) {
  if (!connectorIds.length) return false;
  const rows = await db
    .select({ id: connectors.id })
    .from(connectors)
    .where(
      and(
        inArray(connectors.id, connectorIds),
        sql`${connectors.pageKeysRecount} is not null`,
        sql`not coalesce((${connectors.pageKeysRecount}->>'counted')::boolean, false)`,
      ),
    );
  return rows.length > 0;
}
