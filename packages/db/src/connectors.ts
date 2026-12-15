// Shared connectors. A connector is one exact
// place Pragnatics copies from (one Umami website, one Bing site, one GitHub repo). Projects use it
// through project_connectors, so its data is copied once however many
// projects use it. A website project has any number of website analytics
// connectors, exactly one of them primary while it has any, and any number
// of Search Console and Bing connectors whose properties do not overlap
// (example.com and example.de; never a domain property and a URL-prefix
// property of the same site, which would count the same searches twice).
// A GitHub project has only GitHub repos.

import { and, asc, eq, exists, inArray, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import {
  connectorCredentials,
  connectors,
  type ProjectType,
  projectConnectors,
  projects,
  syncWindowWork,
} from "./schema.ts";

type Db = Pick<Database, "select" | "insert" | "update" | "delete" | "execute">;

/**
 * Connector types that are website analytics connectors: any of them can be a
 * project's primary. Each fills Pragnatics' tables (raw pageviews and events, or
 * day totals), and every one has a counting
 * copy (DuckDB) that the stats layer reads.
 */
export const ANALYTICS_TYPES = ["umami", "pragnatics", "ga4"] as const;
export const isAnalytics = (type: string) => (ANALYTICS_TYPES as readonly string[]).includes(type);

/**
 * Ad network connectors: each reads one ad account or
 * site's own revenue reports. A website project can have any number of them.
 */
export const AD_TYPES = [
  "adsense",
  "mediavine",
  "ezoic",
  "raptive",
  "gam",
  "mgid",
  "sovrn",
  "freestar",
] as const;
export type AdType = (typeof AD_TYPES)[number];
export const isAd = (type: string) => (AD_TYPES as readonly string[]).includes(type);

interface Slot {
  project: ProjectType;
  /** Connector types that share the limit. */
  group: readonly string[];
  /** What the group is called in messages. */
  label: string;
  max: number;
}

const SLOTS: Record<string, Slot> = {
  umami: {
    project: "website",
    group: ANALYTICS_TYPES,
    label: "website analytics connector",
    max: Infinity,
  },
  pragnatics: {
    project: "website",
    group: ANALYTICS_TYPES,
    label: "website analytics connector",
    max: Infinity,
  },
  ga4: {
    project: "website",
    group: ANALYTICS_TYPES,
    label: "website analytics connector",
    max: Infinity,
  },
  gsc: { project: "website", group: ["gsc"], label: "Search Console", max: 20 },
  bing: { project: "website", group: ["bing"], label: "Bing", max: 20 },
  github: { project: "github", group: ["github"], label: "GitHub repo", max: Infinity },
  ...Object.fromEntries(
    AD_TYPES.map((type) => [
      type,
      { project: "website", group: [type], label: "ad network connector", max: Infinity },
    ]),
  ),
};

/** A connector that does not fit its project: answered with a clear message. */
export class ConnectorNotAllowed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorNotAllowed";
  }
}

/** The project has no such connector, or no primary: answered with 404. */
export class ConnectorNotFound extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorNotFound";
  }
}

/**
 * What makes a connector unique for its type. Umami: base URL (lowercase, no
 * trailing slash) and website ID. Bing: the site URL as Bing lists it.
 * Search Console: the property exactly as Google lists it
 * (`sc-domain:example.com` or `https://example.com/`). GitHub: the numeric
 * repo ID. GA4: the numeric property ID. Pragnatics' tag: its site ID.
 * Migration 0015 fills the same keys in SQL.
 * Ad networks: AdSense `pub-…|<site ID or all>`, Mediavine and Raptive the
 * site ID, Ezoic the domain ID, Ad Manager the network code, MGID, Sovrn and
 * Freestar the domain.
 */
export function sourceKey(type: string, config: Record<string, unknown>): string {
  const text = (name: string) => {
    const value = config[name];
    if ((typeof value !== "string" && typeof value !== "number") || String(value).trim() === "")
      throw new ConnectorNotAllowed(`A ${type} connector needs ${name}`);
    return String(value).trim();
  };
  if (type === "umami")
    return `${text("baseUrl").replace(/\/+$/, "").toLowerCase()}|${text("websiteId").toLowerCase()}`;
  if (type === "bing" || type === "gsc") return text("siteUrl");
  if (type === "github") return text("repoId");
  if (type === "ga4") return text("propertyId");
  // Pragnatics' own tag: its public site ID (random, made when it is added).
  if (type === "pragnatics") return text("siteId");
  // AdSense: the account, and the AdSense site the reports are cut to (or "all").
  if (type === "adsense") return `${text("accountId")}|${String(config.siteId ?? "all")}`;
  // Mediavine and Raptive: the network's site ID; Ezoic: its domain ID;
  // Ad Manager: the network code; MGID, Sovrn and Freestar: the domain.
  if (["mediavine", "raptive", "mgid", "sovrn", "freestar"].includes(type)) return text("siteId");
  if (type === "ezoic") return text("domainId");
  if (type === "gam") return text("networkCode");
  throw new ConnectorNotAllowed(`Unknown connector type "${type}"`);
}

/** The connector already in Pragnatics with this type and key (sourceKey), if any. */
export async function findConnector(db: Pick<Database, "select">, type: string, key: string) {
  const [row] = await db
    .select()
    .from(connectors)
    .where(and(eq(connectors.type, type), eq(connectors.sourceKey, key)));
  return row;
}

/**
 * Throws ConnectorNotAllowed when a connector of this type never goes in this
 * kind of project (a GitHub repo in a website project, or the other way round).
 * Returns the project's name.
 */
export async function assertProjectType(
  db: Pick<Database, "select">,
  projectId: string,
  type: string,
): Promise<string> {
  const slot = SLOTS[type];
  if (!slot) throw new ConnectorNotAllowed(`Unknown connector type "${type}"`);
  const [project] = await db
    .select({ name: projects.name, type: projects.type })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) throw new ConnectorNotAllowed(`No project with ID ${projectId}`);
  if (project.type !== slot.project)
    throw new ConnectorNotAllowed(
      slot.project === "github"
        ? `"${project.name}" is a website project. GitHub repos go in a GitHub project: make one with the project type GitHub (pnpm cli project add --name NAME --type github).`
        : `"${project.name}" is a GitHub project, which has only GitHub repos. A ${slot.label.endsWith("connector") ? slot.label : `${slot.label} connector`} goes in a website project.`,
    );
  return project.name;
}

/** Search Console and Bing: the search properties a project can have several of. */
export const SEARCH_TYPES = ["gsc", "bing"] as const;
const isSearch = (type: string) => (SEARCH_TYPES as readonly string[]).includes(type);

/**
 * What part of the web a Search Console or Bing property covers: a domain
 * (sc-domain:example.com, the host and every subdomain, any scheme and path),
 * or a URL prefix (scheme, host and path). Bing sites are URL prefixes, and
 * Bing counts both schemes of a host as one site, so their scheme is left out.
 * Null when the text is neither.
 */
export function propertyScope(
  type: string,
  siteUrl: string,
): { domain: string } | { scheme: string | null; host: string; path: string } | null {
  const text = siteUrl.trim();
  if (text.startsWith("sc-domain:")) {
    const domain = text.slice("sc-domain:".length).toLowerCase().replace(/\.$/, "");
    return domain ? { domain } : null;
  }
  try {
    const u = new URL(text);
    return {
      scheme: type === "bing" ? null : u.protocol,
      host: u.hostname.toLowerCase().replace(/\.$/, ""),
      // Paths keep their case: /Blog/ and /blog/ are different prefixes.
      path: u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`,
    };
  } catch {
    return null;
  }
}

const underDomain = (host: string, domain: string) =>
  host === domain || host.endsWith(`.${domain}`);

/**
 * Whether two properties of one type can count the same searches: a domain
 * property and anything on its host or subdomains; two URL prefixes on one
 * host (and scheme) where one path starts the other. Text that is neither
 * overlaps only when it is the same.
 */
export function propertiesOverlap(type: string, a: string, b: string): boolean {
  const x = propertyScope(type, a);
  const y = propertyScope(type, b);
  if (!x || !y) return a.trim().toLowerCase() === b.trim().toLowerCase();
  if ("domain" in x && "domain" in y)
    return underDomain(x.domain, y.domain) || underDomain(y.domain, x.domain);
  if ("domain" in x) return underDomain((y as { host: string }).host, x.domain);
  if ("domain" in y) return underDomain(x.host, y.domain);
  if (x.host !== y.host || (x.scheme && y.scheme && x.scheme !== y.scheme)) return false;
  return x.path.startsWith(y.path) || y.path.startsWith(x.path);
}

/**
 * Throws ConnectorNotAllowed when a connector of this type may not join the
 * project, or when this connector is already in it. Search Console and Bing:
 * a project can have several, but never two whose properties overlap
 * (`siteUrl`, when known): the same searches would be counted twice.
 */
export async function assertConnectorFits(
  db: Pick<Database, "select">,
  projectId: string,
  type: string,
  connectorId?: string,
  siteUrl?: string,
): Promise<void> {
  const name = await assertProjectType(db, projectId, type);
  const slot = SLOTS[type] as Slot;
  const project = { name };
  const linked = await db
    .select({ id: connectors.id, name: connectors.name, config: connectors.config })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(
      and(eq(projectConnectors.projectId, projectId), inArray(connectors.type, [...slot.group])),
    );
  const same = linked.find((c) => c.id === connectorId);
  if (same) throw new ConnectorNotAllowed(`"${project.name}" already has "${same.name}"`);
  if (linked.length >= slot.max)
    throw new ConnectorNotAllowed(
      `"${project.name}" already has ${linked.length} ${slot.label} connectors (${linked.map((c) => `"${c.name}"`).join(", ")}). A website project has at most ${slot.max}.`,
    );
  if (isSearch(type) && siteUrl) {
    const overlap = linked.find((c) =>
      propertiesOverlap(type, String(c.config.siteUrl ?? ""), siteUrl),
    );
    if (overlap)
      throw new ConnectorNotAllowed(
        `${siteUrl} overlaps ${String(overlap.config.siteUrl)} ("${overlap.name}"), which "${project.name}" already has: both would count the same searches. Keep one of them (a domain property covers every URL-prefix property of its site), or put the other in its own project.`,
      );
  }
}

/** A project's Search Console or Bing connector, as the stats read it. */
export interface SearchConnector {
  id: string;
  name: string;
  /** The property (siteUrl). */
  site: string;
}

/**
 * The project's connector of one search type that an answer reads: the one
 * `wanted` names (its ID), else the first one added. `all` lists every one,
 * oldest first, so an answer can say which others there are. Throws
 * ConnectorNotFound when there is none, or `wanted` is not one of them.
 */
export async function searchConnectorOf(
  db: Pick<Database, "select">,
  projectId: string,
  type: "gsc" | "bing",
  wanted?: string,
): Promise<{ connector: SearchConnector; all: SearchConnector[] }> {
  const label = type === "gsc" ? "Search Console" : "Bing";
  const rows = await db
    .select({ id: connectors.id, name: connectors.name, config: connectors.config })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(and(eq(projectConnectors.projectId, projectId), eq(connectors.type, type)))
    .orderBy(asc(projectConnectors.createdAt), asc(connectors.id));
  const all = rows.map((r) => ({ id: r.id, name: r.name, site: String(r.config.siteUrl ?? "") }));
  if (!all.length) throw new ConnectorNotFound(`No ${label} connector in this project`);
  if (!wanted) return { connector: all[0] as SearchConnector, all };
  const found = all.find((c) => c.id === wanted);
  if (!found)
    throw new ConnectorNotFound(
      `No ${label} connector ${wanted} in this project. It has: ${all.map((c) => `"${c.name}" (${c.id}, ${c.site})`).join(", ")}`,
    );
  return { connector: found, all };
}

/**
 * The note an answer for one connector carries when the project has several
 * connectors of its type: which one it is for, and how to ask for another.
 * `combinable`: the answer adds every connector up when none is named (search
 * numbers); else it is per connector only (snapshots: sitemaps, URL
 * inspection, crawl). Null with one.
 */
export function searchConnectorNote(
  type: "gsc" | "bing",
  chosen: SearchConnector,
  all: SearchConnector[],
  combinable = false,
): string | null {
  if (all.length < 2) return null;
  const label = type === "gsc" ? "Search Console" : "Bing";
  const others = all.filter((c) => c.id !== chosen.id);
  return `This project has ${all.length} ${label} connectors. This answer is for "${chosen.name}" (${chosen.site}) only${
    combinable
      ? " (connector was sent; without it the answer adds up every connector)"
      : ": this answer is per connector, never added up"
  }. For another, send connector=ID: ${others.map((c) => `"${c.name}" ${c.id} (${c.site})`).join(", ")}.`;
}

/**
 * The note of an answer that adds up every connector of its type (a project
 * with several, one per site; their properties never overlap, so no search
 * is counted twice).
 */
export function searchCombinedNote(type: "gsc" | "bing", all: SearchConnector[]): string {
  const label = type === "gsc" ? "Search Console" : "Bing";
  return `This answer adds up the project's ${all.length} ${label} connectors (one per site; their properties never overlap, so no search is counted twice): ${all
    .map((c) => `"${c.name}" ${c.id} (${c.site})`)
    .join(
      ", ",
    )}. Clicks and impressions are summed, CTR is clicks ÷ impressions, position is the impression-weighted average. For one site, send connector=ID.`;
}

/**
 * Where a search connector's full daily read keeps the newest day it read
 * (sync_window_work, one row per key: `gsc:<search type>`, `bing:day`,
 * `bing:crawl`, `bing:week`). Value: `encoded` is the day, `at` when the read
 * finished (its daily cursor). Saved only at the end of a daily run that read
 * everything due, with the cursor: a run cut short (one that stored its newest
 * days first and ran out of time, or failed after storing them) leaves the
 * last full run's day, so no other connector counts a day as read that this
 * one never finished reading.
 */
export const SEARCH_READ_SCOPE = "search_read";

/** Saves the newest days a full daily run read (days null: nothing stored for that key). */
export async function saveSearchRead(
  db: Pick<Database, "insert">,
  connectorId: string,
  days: Record<string, string | null>,
  at: Date,
) {
  const rows = Object.entries(days)
    .filter((e): e is [string, string] => e[1] !== null)
    .map(([key, day]) => ({
      connectorId,
      scope: SEARCH_READ_SCOPE,
      key,
      value: { encoded: day, at: at.toISOString() },
    }));
  if (!rows.length) return;
  await db
    .insert(syncWindowWork)
    .values(rows)
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: sql`excluded.value` },
    });
}

/** One connector's reads, for a combined answer's newest day. */
export interface SearchRead {
  /** Its own newest stored (or read) day. */
  read: string | null;
  /** When its last full daily read finished (its daily cursor). */
  cursor: string | null;
  /** The newest day its last full daily read read (saveSearchRead), and when. */
  lent: string | null;
  lentAt: string | null;
}

/**
 * Each connector's newest day read, for a combined answer's common newest day.
 * A search engine gives no row for a day without impressions, so a quiet
 * property's newest stored day can be long before the day it was last read
 * up to. A connector counts as read up to its own newest stored (or read) day
 * and to the newest day every other connector's last full daily read read
 * (`lent`), when that read finished at or before its own (`cursor`): its own
 * later read would have stored that day too, had the day had data. Never
 * another connector's newest stored day: a run cut short stores newer days
 * than it finished reading. Never the newest day with data alone, so a quiet
 * site does not cut every other site's days.
 */
export function searchNewestRead(each: SearchRead[]): (string | null)[] {
  const at = (v: string | null) => (v === null ? Number.NaN : Date.parse(v));
  return each.map((e) => {
    let newest = e.read;
    const mine = at(e.cursor);
    if (!Number.isNaN(mine))
      for (const o of each)
        if (o.lent !== null && at(o.lentAt) <= mine && (newest === null || o.lent > newest))
          newest = o.lent;
    return newest;
  });
}

/** A connector whose last full daily read is this many days older than another's is behind. */
export const SEARCH_BEHIND_DAYS = 3;

/**
 * Which connectors are behind: their last full daily read (`cursor`, null:
 * none yet) is more than SEARCH_BEHIND_DAYS days older than another
 * connector's. A connector behind does not hold the combined answer's newest
 * day back (searchCommonNewest): its numbers count up to its own newest day,
 * and the coverage note names it.
 */
export function searchBehind(each: Pick<SearchRead, "cursor">[]): boolean[] {
  const times = each.map((e) => (e.cursor === null ? Number.NaN : Date.parse(e.cursor)));
  const limit = SEARCH_BEHIND_DAYS * 86_400_000;
  return times.map((mine, i) =>
    times.some(
      (other, j) => j !== i && !Number.isNaN(other) && (Number.isNaN(mine) || other - mine > limit),
    ),
  );
}

/**
 * A combined answer's newest day: the earliest newest day read of the
 * connectors not behind (all of them when every one with a day is behind).
 */
export function searchCommonNewest(read: (string | null)[], behind: boolean[]): string | null {
  const earliest = (list: (string | null)[]) =>
    list.filter((v): v is string => v !== null).sort()[0] ?? null;
  return earliest(read.filter((_, i) => !behind[i])) ?? earliest(read);
}

/**
 * The note of a combined answer with a page filter. Totals and the page list
 * filter rows the same way, by page key or full URL, never by host: a page
 * key matches every site's page with that key.
 */
export const SEARCH_PAGE_FILTER_NOTE =
  "The page filter matches every site's page with that page key (page keys have no host), in the totals and the page list alike: filter by the page's full URL, or send connector=ID, for one site.";

/** One connector's days in a combined answer. */
export interface SearchCoverage extends SearchConnector {
  firstDay: string | null;
  newestDay: string | null;
  /**
   * Its last full daily read is more than SEARCH_BEHIND_DAYS days older than
   * another connector's (searchBehind): it does not hold the answer's newest
   * day back, and counts only up to its own newestDay. Set only when true.
   */
  behind?: true;
}

/**
 * The note of a combined answer whose connectors cover different days, or
 * null when they cover the same ones. `newest` is the combined answer's
 * newest day (the earliest newest day of the connectors not behind).
 */
export function searchCoverageNote(
  type: "gsc" | "bing",
  coverage: SearchCoverage[],
  newest: string | null,
): string | null {
  const firsts = new Set(coverage.map((c) => c.firstDay));
  const newests = new Set(coverage.map((c) => c.newestDay));
  const behind = coverage.filter((c) => c.behind);
  if (firsts.size < 2 && newests.size < 2 && !behind.length) return null;
  const label = type === "gsc" ? "Search Console" : "Bing";
  const days = `The ${label} connectors cover different days: ${coverage
    .map((c) =>
      c.newestDay ? `"${c.name}" from ${c.firstDay} to ${c.newestDay}` : `"${c.name}" has no data`,
    )
    .join("; ")}.`;
  const late = behind.map(
    (c) =>
      ` "${c.name}" (${c.site}) is behind: its last full daily read finished more than ${SEARCH_BEHIND_DAYS} days before another connector's, so it does not hold this answer back. ${
        c.newestDay
          ? `Its numbers are included only up to ${c.newestDay}, the last day it covers; later days count only the other connectors.`
          : "It has no data: its numbers are not included."
      }`,
  );
  const end = newest
    ? `, and the answer ends at ${behind.length ? "the newest day the other connectors have in common" : "their common newest day"}, ${newest}`
    : "";
  return `${days}${late.join("")} Days only some of them cover count only those connectors${end} (meta.coverage).`;
}

/**
 * Links a connector to a project. The first website analytics connector a
 * project gets becomes its primary; later ones do not change it.
 * `trafficAccess`: a GitHub repo's traffic, checked with this project's own
 * token. Run it in a transaction: the connector row stays locked until it
 * ends, so deleteConnector cannot remove it at the same time.
 */
export async function linkConnector(
  db: Db,
  projectId: string,
  connectorId: string,
  options: { trafficAccess?: boolean } = {},
) {
  // The project's row lock: two links to one project at once take turns, so
  // both can't pass the overlapping Search Console / Bing check or both
  // become primary. Run inside a transaction.
  await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update");
  const [connector] = await db
    .select({ type: connectors.type, config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, connectorId))
    .for("no key update");
  if (!connector) throw new ConnectorNotFound(`No connector with ID ${connectorId}`);
  await assertConnectorFits(
    db,
    projectId,
    connector.type,
    connectorId,
    typeof connector.config.siteUrl === "string" ? connector.config.siteUrl : undefined,
  );
  const [primary] = await db
    .select({ id: projectConnectors.connectorId })
    .from(projectConnectors)
    .where(and(eq(projectConnectors.projectId, projectId), eq(projectConnectors.isPrimary, true)));
  const isPrimary = isAnalytics(connector.type) && !primary;
  await db.insert(projectConnectors).values({
    projectId,
    connectorId,
    isPrimary,
    trafficAccess: connector.type === "github" && options.trafficAccess === true,
  });
  return { primary: isPrimary };
}

/** Whether this project's own token can read the GitHub repo's traffic. */
export async function setTrafficAccess(
  db: Pick<Database, "update" | "select">,
  connectorId: string,
  projectId: string,
  trafficAccess: boolean,
  /**
   * The encrypted key that was tested. When given, the flag is set only while
   * that exact key is still the project's key: an answer for a key removed or
   * replaced in the meantime must not grant access.
   */
  testedKey?: string,
) {
  await db
    .update(projectConnectors)
    .set({ trafficAccess })
    .where(
      and(
        eq(projectConnectors.connectorId, connectorId),
        eq(projectConnectors.projectId, projectId),
        testedKey === undefined
          ? undefined
          : exists(
              db
                .select({ one: sql`1` })
                .from(connectorCredentials)
                .where(
                  and(
                    eq(connectorCredentials.connectorId, connectorId),
                    eq(connectorCredentials.projectId, projectId),
                    eq(connectorCredentials.secretEncrypted, testedKey),
                  ),
                ),
            ),
      ),
    );
}

/** Saves the key a project added for a connector (replacing that project's earlier key). */
export async function saveCredential(
  db: Db,
  connectorId: string,
  projectId: string,
  secretEncrypted: string,
) {
  await db
    .insert(connectorCredentials)
    .values({ connectorId, projectId, secretEncrypted })
    .onConflictDoUpdate({
      target: [connectorCredentials.connectorId, connectorCredentials.projectId],
      set: { secretEncrypted, lastOkAt: null, lastError: null, createdAt: sql`now()` },
    });
}

/**
 * Removes the key a project added, and with it the project's traffic access.
 * A connector left without a key is paused.
 */
export async function removeCredential(db: Db, connectorId: string, projectId: string) {
  await db
    .delete(connectorCredentials)
    .where(
      and(
        eq(connectorCredentials.connectorId, connectorId),
        eq(connectorCredentials.projectId, projectId),
      ),
    );
  await setTrafficAccess(db, connectorId, projectId, false);
}

/** Connector types that need no key: a GitHub repo (public repos), Pragnatics' own tag. */
export const KEYLESS_TYPES = ["github", "pragnatics"] as const;

/**
 * Pauses connectors that no project links, or that need a key and have none
 * (a GitHub repo syncs without one, Pragnatics' tag has none); makes the
 * others active again.
 */
export async function updateConnectorStatus(db: Pick<Database, "execute">, ids: string[]) {
  if (!ids.length) return;
  await db.execute(sql`
    with wanted as (
      select c.id, case
        when not exists (select 1 from project_connectors l where l.connector_id = c.id) then 'paused'
        when c.type not in ('github', 'pragnatics')
          and not exists (select 1 from connector_credentials k where k.connector_id = c.id) then 'paused'
        else 'active' end as status
      from connectors c where c.id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
    )
    update connectors c set status = w.status, updated_at = now()
    from wanted w where w.id = c.id and c.status <> w.status`);
}

/** Why a paused connector is paused, in plain words, or null when it isn't. */
export async function pauseReason(db: Pick<Database, "execute">, connectorId: string) {
  const [row] = await db.execute<{ status: string; links: number; keys: number; type: string }>(sql`
    select status, type,
      (select count(*)::int from project_connectors where connector_id = c.id) as links,
      (select count(*)::int from connector_credentials where connector_id = c.id) as keys
    from connectors c where c.id = ${connectorId}`);
  if (row?.status !== "paused") return null;
  if (!row.links)
    return `no project uses it; its data stays until pnpm cli connector delete --connector ${connectorId}`;
  if (!row.keys && !(KEYLESS_TYPES as readonly string[]).includes(row.type))
    return "it needs a key: add one with the connector's set command for a project that uses it";
  return "paused";
}

/** The project's link to a connector, or a clear 404. */
async function link(db: Pick<Database, "select">, projectId: string, connectorId: string) {
  const [row] = await db
    .select({
      name: connectors.name,
      type: connectors.type,
      isPrimary: projectConnectors.isPrimary,
    })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(
      and(
        eq(projectConnectors.projectId, projectId),
        eq(projectConnectors.connectorId, connectorId),
      ),
    );
  if (!row) throw new ConnectorNotFound(`No connector ${connectorId} in this project`);
  return row;
}

/**
 * Removes a connector from a project, with that project's key. The data
 * stays. When it was the primary, the oldest remaining analytics connector
 * becomes primary. A connector no project uses any more is paused.
 */
export async function unlinkConnector(db: Db, projectId: string, connectorId: string) {
  const removed = await link(db, projectId, connectorId);
  await db
    .delete(projectConnectors)
    .where(
      and(
        eq(projectConnectors.projectId, projectId),
        eq(projectConnectors.connectorId, connectorId),
      ),
    );
  let primary: { id: string; name: string } | null = null;
  if (removed.isPrimary) {
    const [next] = await db
      .select({ id: connectors.id, name: connectors.name })
      .from(projectConnectors)
      .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
      .where(
        and(
          eq(projectConnectors.projectId, projectId),
          inArray(connectors.type, [...ANALYTICS_TYPES]),
        ),
      )
      .orderBy(asc(projectConnectors.createdAt), asc(connectors.createdAt))
      .limit(1);
    if (next) {
      await setPrimary(db, projectId, next.id);
      primary = next;
    }
  }
  await updateConnectorStatus(db, [connectorId]);
  return {
    removed: { id: connectorId, name: removed.name },
    wasPrimary: removed.isPrimary,
    primary,
  };
}

/** Makes a linked website analytics connector the project's primary. Nothing is copied or deleted. */
export async function setPrimary(db: Db, projectId: string, connectorId: string) {
  const row = await link(db, projectId, connectorId);
  if (!isAnalytics(row.type))
    throw new ConnectorNotAllowed(
      `"${row.name}" is a ${row.type} connector. Only a website analytics connector can be primary.`,
    );
  await db
    .update(projectConnectors)
    .set({ isPrimary: false })
    .where(and(eq(projectConnectors.projectId, projectId), eq(projectConnectors.isPrimary, true)));
  await db
    .update(projectConnectors)
    .set({ isPrimary: true })
    .where(
      and(
        eq(projectConnectors.projectId, projectId),
        eq(projectConnectors.connectorId, connectorId),
      ),
    );
  return { id: connectorId, name: row.name };
}

/**
 * Deletes a connector and all its data. Refused while any project uses it.
 * Run it in a transaction: it locks the connector row first, so a link made
 * at the same time either finishes before the check (and is seen) or waits
 * and then finds no connector.
 */
export async function deleteConnector(db: Db, connectorId: string) {
  const [locked] = await db
    .select({ id: connectors.id })
    .from(connectors)
    .where(eq(connectors.id, connectorId))
    .for("update");
  if (!locked) throw new ConnectorNotFound(`No connector with ID ${connectorId}`);
  const users = await db
    .select({ name: projects.name })
    .from(projectConnectors)
    .innerJoin(projects, eq(projects.id, projectConnectors.projectId))
    .where(eq(projectConnectors.connectorId, connectorId));
  if (users.length)
    throw new ConnectorNotAllowed(
      `Still used by ${users.map((u) => `"${u.name}"`).join(", ")}. Remove it from those projects first (pnpm cli connector unlink).`,
    );
  const [gone] = await db
    .delete(connectors)
    .where(eq(connectors.id, connectorId))
    .returning({ name: connectors.name });
  if (!gone) throw new ConnectorNotFound(`No connector with ID ${connectorId}`);
  return gone;
}

export interface LinkedConnector {
  id: string;
  name: string;
  type: string;
  status: string;
  primary: boolean;
  /** How often the connector resets visitor IDs (null: never). */
  saltPeriod: string | null;
}

/** A project's connectors, oldest link first. */
export async function connectorsOfProject(
  db: Pick<Database, "select">,
  projectId: string,
): Promise<LinkedConnector[]> {
  return db
    .select({
      id: connectors.id,
      name: connectors.name,
      type: connectors.type,
      status: connectors.status,
      primary: projectConnectors.isPrimary,
      saltPeriod: connectors.saltPeriod,
    })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(eq(projectConnectors.projectId, projectId))
    .orderBy(asc(projectConnectors.createdAt), asc(connectors.createdAt));
}

/** The projects that use a connector, by name. */
export async function connectorProjects(db: Pick<Database, "select">, connectorId: string) {
  return db
    .select({ id: projects.id, name: projects.name, primary: projectConnectors.isPrimary })
    .from(projectConnectors)
    .innerJoin(projects, eq(projects.id, projectConnectors.projectId))
    .where(eq(projectConnectors.connectorId, connectorId))
    .orderBy(projects.name);
}

/** How a connector's addresses become page keys (@pragnatics/core buildPageKey). */
export interface PageRules {
  hostnames: string[];
  lowercasePaths: boolean;
  queryAllowlist: string[];
  mergeSlashes: boolean;
  mergeHostnames: boolean;
}

/** A connector row's page rules, as buildPageKey takes them. */
export const pageRulesOf = (c: PageRules): PageRules => ({
  hostnames: c.hostnames,
  lowercasePaths: c.lowercasePaths,
  queryAllowlist: c.queryAllowlist,
  mergeSlashes: c.mergeSlashes,
  mergeHostnames: c.mergeHostnames,
});

export interface AnalyticsConnectorRow extends PageRules {
  id: string;
  name: string;
  /** umami, pragnatics or ga4. The stats layer never branches on it. */
  type: string;
  primary: boolean;
  config: Record<string, unknown>;
  /** How often the connector resets visitor IDs (null: never), so new visitors are unknown. */
  saltPeriod: string | null;
}

/**
 * The website analytics connector a question reads: the one named by `connector`
 * (connector ID or name in this project), else the project's primary.
 */
export async function analyticsConnector(
  db: Pick<Database, "select">,
  projectId: string,
  connector?: string,
): Promise<AnalyticsConnectorRow> {
  const rows = await db
    .select({
      id: connectors.id,
      name: connectors.name,
      type: connectors.type,
      primary: projectConnectors.isPrimary,
      config: connectors.config,
      hostnames: connectors.hostnames,
      lowercasePaths: connectors.lowercasePaths,
      queryAllowlist: connectors.queryAllowlist,
      mergeSlashes: connectors.mergeSlashes,
      mergeHostnames: connectors.mergeHostnames,
      saltPeriod: connectors.saltPeriod,
    })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(
      and(
        eq(projectConnectors.projectId, projectId),
        inArray(connectors.type, [...ANALYTICS_TYPES]),
      ),
    )
    .orderBy(asc(projectConnectors.createdAt));
  const wanted = connector?.trim().toLowerCase();
  if (wanted) {
    const match = rows.find((r) => r.id === wanted || r.name.toLowerCase() === wanted);
    if (!match)
      throw new ConnectorNotFound(
        `No website analytics connector "${connector}" in this project. ${
          rows.length
            ? `Connectors: ${rows.map((r) => `"${r.name}" (${r.id})`).join(", ")}`
            : "It has none."
        }`,
      );
    return match;
  }
  const primary = rows.find((r) => r.primary);
  if (!primary)
    throw new ConnectorNotFound(
      "No website analytics connector in this project, so there is no primary to answer from. Add one with pnpm cli connector add-umami.",
    );
  return primary;
}

const DEFAULT_RULES: PageRules = {
  hostnames: [],
  lowercasePaths: true,
  queryAllowlist: [],
  mergeSlashes: true,
  mergeHostnames: false,
};

/**
 * The page rules the project's site reader and page groups use: those of its
 * primary analytics connector, else of its first website connector, so their
 * page keys match the stored rows. `connectorId` is the primary, if any.
 */
export async function projectPageRules(
  db: Pick<Database, "select">,
  projectId: string,
): Promise<PageRules & { connectorId: string | null }> {
  const rows = await db
    .select({
      id: connectors.id,
      type: connectors.type,
      primary: projectConnectors.isPrimary,
      hostnames: connectors.hostnames,
      lowercasePaths: connectors.lowercasePaths,
      queryAllowlist: connectors.queryAllowlist,
      mergeSlashes: connectors.mergeSlashes,
      mergeHostnames: connectors.mergeHostnames,
    })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(eq(projectConnectors.projectId, projectId))
    .orderBy(asc(projectConnectors.createdAt), asc(connectors.createdAt));
  const primary = rows.find((r) => r.primary);
  const rules = primary ?? rows.find((r) => r.type !== "github") ?? DEFAULT_RULES;
  return { connectorId: primary?.id ?? null, ...pageRulesOf(rules) };
}

/**
 * A project's page rules as one comparable value: two writes built page keys
 * with the same rules when their keys are equal.
 */
export const pageRulesKey = (rules: PageRules) => JSON.stringify(pageRulesOf(rules));

/**
 * Locks the page rules of these projects until the transaction ends (an
 * advisory lock per project, taken in one order). Writers that build page
 * keys take it `shared` (holdPageRules); whatever changes the rules or
 * rebuilds a project's stored keys with them takes it `exclusive`, so no key
 * built with the old rules is written after the change, or during the
 * rebuild. Must be called in a transaction.
 */
export async function lockPageRules(
  tx: Pick<Database, "execute">,
  projectIds: Iterable<string>,
  mode: "shared" | "exclusive",
) {
  for (const id of [...new Set(projectIds)].sort()) {
    const key = `pragnatics-page-rules:${id}`;
    await tx.execute(
      mode === "shared"
        ? sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`
        : sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`,
    );
  }
}

/** The page rules changed since a writer built its page keys (holdPageRules). */
export class PageRulesChanged extends Error {
  constructor() {
    super(
      "The project's page rules changed meanwhile, so nothing built with the old rules was saved. The next run uses the new ones.",
    );
    this.name = "PageRulesChanged";
  }
}

/**
 * In a writer's transaction, before it writes page keys built with `rules`:
 * holds the project's page rules (shared) to the end of the transaction, and
 * throws PageRulesChanged when they are no longer `rules`. Answers them.
 */
export async function holdPageRules(
  tx: Pick<Database, "select" | "execute">,
  projectId: string,
  rules: PageRules,
) {
  await lockPageRules(tx, [projectId], "shared");
  const current = await projectPageRules(tx, projectId);
  if (pageRulesKey(current) !== pageRulesKey(rules)) throw new PageRulesChanged();
  return current;
}
