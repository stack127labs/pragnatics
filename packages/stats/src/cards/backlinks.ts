// Bing's backlinks for a group or the whole site.

import { normalizeHost } from "@pragnatics/core";
import { sql } from "drizzle-orm";
import { LINKS_LISTED } from "./links.ts";
import { groupOf, inGroupPg } from "./scope.ts";
import { projectConnectors, source } from "./sources.ts";
import type { CardSource, Db } from "./values.ts";

// ---------------------------------------------------------------------------
// Backlinks for a group (Bing)
// ---------------------------------------------------------------------------

export interface GroupBacklinks {
  scope: { group: { id: string; name: string } };
  /**
   * The backlinks' source: Bing for now. If an SEO data source is added it
   * comes first and Bing is the fallback; `source` names which answered.
   */
  source: CardSource | null;
  label: string | null;
  /** Null with `reason` when no source has backlinks for the site. */
  links: number | null;
  /** Distinct linking sites (domains), and the top ones. */
  sites: number | null;
  topSites: { domain: string; links: number }[];
  /** The group's pages with the most links from other sites. */
  topPages: { pageKey: string; links: number; sites: number }[];
  reason?: string;
}

/** Bing's backlinks summed over a group's pages (each link once, gone ones left out). */
export async function groupBacklinks(
  db: Db,
  q: { projectId: string; group: string },
): Promise<GroupBacklinks> {
  const g = await groupOf(db, q.projectId, q.group);
  return {
    scope: { group: g },
    ...(await backlinksOver(db, q.projectId, g.id)),
  };
}

export interface SiteBacklinks extends Omit<GroupBacklinks, "scope"> {
  scope: { site: true };
}

/**
 * Bing's backlinks of the whole website (as groupBacklinks, every page): each
 * link to a page once (a page's addresses share its page key), gone ones left out.
 */
export async function siteBacklinks(db: Db, q: { projectId: string }): Promise<SiteBacklinks> {
  return { scope: { site: true }, ...(await backlinksOver(db, q.projectId, null)) };
}

/** Bing's backlinks of a group's pages (`groupId`), or of every page (null). */
async function backlinksOver(
  db: Db,
  projectId: string,
  groupId: string | null,
): Promise<Omit<GroupBacklinks, "scope">> {
  const all = await projectConnectors(db, projectId);
  const bing = all.filter((c) => c.type === "bing");
  const base = { topSites: [], topPages: [] };
  if (!bing.length)
    return {
      ...base,
      source: null,
      label: null,
      links: null,
      sites: null,
      reason: groupId
        ? "Connect Bing to see the sites that link to these pages. Google's API gives no backlinks."
        : "Connect Bing to see the sites that link to this site. Google's API gives no backlinks.",
    };
  const ids = sql.join(
    bing.map((c) => sql`${c.connectorId}::uuid`),
    sql`, `,
  );
  const [any] = await db.execute<{ any: boolean }>(
    sql`select exists (select 1 from bing_backlinks where connector_id in (${ids})) as any`,
  );
  const named = { source: source(bing[0] as CardSource), label: "Bing" };
  if (!any?.any)
    return {
      ...base,
      ...named,
      links: null,
      sites: null,
      reason: "Bing hasn't reported any backlinks for this site yet.",
    };
  const links = await db.execute<{ pageKey: string; sourceUrl: string }>(sql`
    with b as (
      select distinct on (connector_id, page, source_url) page_key, source_url, gone from bing_backlinks
      where connector_id in (${ids}) order by connector_id, page, source_url, day desc
    )
    select page_key as "pageKey", source_url as "sourceUrl" from b
    where not gone${groupId ? sql` and ${inGroupPg(sql.raw("b.page_key"), groupId)}` : sql``}`);
  const host = (u: string) => {
    try {
      return normalizeHost(new URL(u).hostname);
    } catch {
      return u;
    }
  };
  const bySite = new Map<string, number>();
  const byPage = new Map<string, { links: number; sites: Set<string> }>();
  const seen = new Set<string>();
  for (const l of links) {
    const once = `${l.pageKey} ${l.sourceUrl}`;
    if (seen.has(once)) continue;
    seen.add(once);
    const d = host(l.sourceUrl);
    bySite.set(d, (bySite.get(d) ?? 0) + 1);
    const p = byPage.get(l.pageKey) ?? { links: 0, sites: new Set<string>() };
    p.links++;
    p.sites.add(d);
    byPage.set(l.pageKey, p);
  }
  return {
    ...base,
    ...named,
    links: seen.size,
    sites: bySite.size,
    topSites: [...bySite]
      .map(([domain, n]) => ({ domain, links: n }))
      .sort((a, b) => b.links - a.links || (a.domain < b.domain ? -1 : 1))
      .slice(0, LINKS_LISTED),
    topPages: [...byPage]
      .map(([pageKey, p]) => ({ pageKey, links: p.links, sites: p.sites.size }))
      .sort((a, b) => b.links - a.links || (a.pageKey < b.pageKey ? -1 : 1))
      .slice(0, LINKS_LISTED),
  };
}
