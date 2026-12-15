// Pragnatics' own tag (connector type `pragnatics`, docs/script-tracker.md):
// its status for the app (GET /api/projects/:project/connectors/:connector/tag-status)
// and the CLI, and the worker's clean-up of old salts and hour counts.

import {
  type DropReason,
  deleteExpiredSalts,
  type GeoStatus,
  TAG_CLICK_IDS,
  tagConfig,
} from "@pragnatics/core";
import type { Database, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { SetupProblem } from "./setup.ts";

type Connector = typeof schema.connectors.$inferSelect;

/** Where the script and the receiving end are (instance settings). */
export interface TagAddresses {
  /** PRAGNATICS_PUBLIC_URL, without a trailing slash. */
  publicUrl: string;
  /** PRAGNATICS_SCRIPT_PATH, default /p.js. */
  scriptPath: string;
  /** PRAGNATICS_COLLECT_PATH, default /api/p. */
  collectPath: string;
}

export interface TagStatus {
  siteId: string;
  scriptUrl: string;
  collectUrl: string;
  /** The line to put in every page's <head>. */
  snippet: string;
  /** The newest kept hit, or null. */
  lastHitAt: string | null;
  /** Kept hits (pageviews and events) in the last 24 hours. */
  hitsLast24h: number;
  /**
   * Hits not counted in the last 24 hours, by reason. `invalid`: rows the
   * database refused for their data; `lost`: hits not kept while the
   * database was down or too much was waiting.
   */
  dropped24h: Record<DropReason, number>;
  geo: GeoStatus;
  /**
   * Set when hits come with forwarding headers from a proxy PRAGNATICS_TRUST_PROXY
   * doesn't trust: every visitor then looks like the same person.
   */
  proxyWarning: string | null;
  /** A softer note: hits come from a local or private address without forwarding headers. */
  proxyNote: string | null;
}

/** What the receiving end noticed about the proxy setting since the server started. */
export interface TagProxyStatus {
  proxyWarning: string | null;
  proxyNote: string | null;
}

/** Text made safe inside a double-quoted HTML attribute. */
const attrText = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The snippet for a site: one script tag, deferred, with the site's public ID. When the
 * receiving address isn't the script's default (/api/p on the script's own server), the tag
 * names it with data-api, or the script would send hits where nothing takes them. The
 * project's kept query parameters go in data-keep-params, since the script sends no other
 * query parameters than UTM tags and click IDs (a comma or % in a name is written %2C or %25).
 */
export const tagSnippet = (
  scriptUrl: string,
  siteId: string,
  collectUrl?: string,
  keepParams: readonly string[] = [],
) => {
  const own = new URL("/api/p", scriptUrl).href;
  const api = collectUrl && collectUrl !== own ? ` data-api="${collectUrl}"` : "";
  const allowed = keepParams.filter((k) => !TAG_CLICK_IDS.includes(k.toLowerCase()));
  const keep = allowed.length
    ? ` data-keep-params="${attrText(allowed.map((k) => k.replace(/%/g, "%25").replace(/,/g, "%2C")).join(","))}"`
    : "";
  return `<script defer referrerpolicy="no-referrer" src="${scriptUrl}" data-site="${siteId}"${api}${keep}></script>`;
};

/**
 * A tag connector's status. Hit counts are per UTC hour, so "the last 24
 * hours" is this hour and the 23 before it.
 */
export async function tagStatus(
  db: Pick<Database, "execute">,
  row: Pick<Connector, "id" | "type" | "name" | "config" | "queryAllowlist">,
  addresses: TagAddresses,
  geo: GeoStatus,
  proxy: TagProxyStatus = { proxyWarning: null, proxyNote: null },
): Promise<TagStatus> {
  if (row.type !== "pragnatics")
    throw new SetupProblem(`"${row.name}" is not a Pragnatics tag, so it has no tag status`);
  const { siteId, filterBots } = tagConfig(row.config);
  const base = addresses.publicUrl.replace(/\/+$/, "");
  const scriptUrl = `${base}${addresses.scriptPath}`;
  const collectUrl = `${base}${addresses.collectPath}`;
  const [r] = await db.execute<{
    last: string | null;
    kept: number;
    bots: number;
    domains: number;
    opt_out: number;
    rate_limited: number;
    invalid: number;
    lost: number;
  }>(sql`
    select greatest(
        (select max(viewed_at) from pageviews where connector_id = ${row.id}${filterBots ? sql` and not is_bot` : sql``}),
        (select max(occurred_at) from events where connector_id = ${row.id} and not engagement_only${filterBots ? sql` and not is_bot` : sql``}))::text as last,
      coalesce(sum(kept), 0)::int as kept, coalesce(sum(bots), 0)::int as bots,
      coalesce(sum(domains), 0)::int as domains, coalesce(sum(opt_out), 0)::int as opt_out,
      coalesce(sum(rate_limited), 0)::int as rate_limited,
      coalesce(sum(invalid), 0)::int as invalid, coalesce(sum(lost), 0)::int as lost
    from tag_hit_counts
    where connector_id = ${row.id} and hour >= (date_trunc('hour', now() at time zone 'UTC') at time zone 'UTC') - interval '23 hours'`);
  const kept = r?.kept ?? 0;
  const bots = r?.bots ?? 0;
  return {
    siteId,
    scriptUrl,
    collectUrl,
    snippet: tagSnippet(scriptUrl, siteId, collectUrl, row.queryAllowlist),
    lastHitAt: r?.last ? new Date(r.last).toISOString() : null,
    hitsLast24h: filterBots ? kept : kept + bots,
    dropped24h: {
      bots: filterBots ? bots : 0,
      domains: r?.domains ?? 0,
      optOut: r?.opt_out ?? 0,
      rateLimited: r?.rate_limited ?? 0,
      invalid: r?.invalid ?? 0,
      lost: r?.lost ?? 0,
    },
    geo,
    proxyWarning: proxy.proxyWarning,
    proxyNote: proxy.proxyNote,
  };
}

/**
 * The worker's share of the tag's upkeep, each run: salts whose period has
 * ended are deleted (also for a site without hits, whose server never
 * notices the period change), and hour counts older than 8 days.
 */
export async function tagChores(db: Database, now = new Date()) {
  const salts = await deleteExpiredSalts(db, now);
  await db.execute(
    sql`delete from tag_hit_counts where hour < ${new Date(now.getTime() - 8 * 86_400_000).toISOString()}::timestamptz`,
  );
  return { salts };
}
