// Checks, adds and removes a group's rules.

import { pathRuleValue } from "@pragnatics/core";
import {
  DEFAULT_SITEMAP_REFRESH_HOURS,
  MAX_SITEMAP_REFRESH_HOURS,
  MIN_SITEMAP_REFRESH_HOURS,
  type PageRules,
  sitemapRuleValue,
} from "@pragnatics/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { RULE_KINDS, type RuleKind } from "./kinds.ts";
import {
  type Db,
  group,
  NO_HOSTNAMES,
  pageGroupRules,
  pageRules,
  type ReadDb,
  writeWithRules,
} from "./lookup.ts";
import { pageKeyForms } from "./page-keys.ts";

/**
 * A rule's values as stored. Path rules are written like page keys
 * (pathRuleValue), so a `starts_with` rule of `/Blog/` becomes `/blog` when
 * the page rules lowercase paths, and `/caf%C3%A9/` becomes `/café`.
 * `exclude_exact` takes a page URL or path and stores every form of its page
 * key (pageKeyForms), as stored pageviews may hold any of them; the first is
 * the page as written, the rule's `page`.
 */
export function cleanRule(p: PageRules, kind: RuleKind, value: string): string[] {
  if (!RULE_KINDS.includes(kind)) throw new Error(`Unknown rule: ${kind}`);
  const clean = value.trim();
  if (!clean) throw new Error("A rule needs some text to match");
  if (clean.length > 2000) throw new Error("A rule can be at most 2,000 characters");
  if (kind === "sitemap") {
    if (!p.hostnames.length) throw new Error(NO_HOSTNAMES);
    if (/\s/.test(clean)) throw new Error("A sitemap URL or path can't contain spaces");
    if (clean.startsWith("//"))
      throw new Error("Include https:// in a full sitemap URL, or start a path with /");
    if (/^[a-z][a-z0-9+.-]*:/i.test(clean) && !/^https?:\/\//i.test(clean))
      throw new Error(
        "A sitemap URL must start with http:// or https://, or be a path like /sitemap.xml",
      );
    if (/^https?:\/\//i.test(clean)) {
      let parsed: URL;
      try {
        parsed = new URL(clean);
      } catch {
        throw new Error("Enter a valid sitemap URL (for example https://example.com/sitemap.xml)");
      }
      if (!parsed.hostname)
        throw new Error("Enter a valid sitemap URL (for example https://example.com/sitemap.xml)");
      if (!parsed.pathname || parsed.pathname === "/")
        throw new Error(
          "Include the sitemap file path (for example https://example.com/sitemap.xml)",
        );
    }
    const stored = sitemapRuleValue(clean);
    if (!stored || stored === "/")
      throw new Error("Include the sitemap file path (for example /sitemap.xml)");
    // A path like /sitemaps/blog.xml (as GET …/sitemaps lists it) matches by
    // its end, like a file name: sitemaps/blog.xml.
    return [stored];
  }
  if (kind === "exclude_exact") return pageKeyForms(p, clean);
  // Written like page keys: `/caf%C3%A9/` is `/café`, as stored pages are.
  return [pathRuleValue(kind, clean, p)];
}

/** Validates a sitemap file URL or path for a project and returns its normalized rule value. */
export async function validateSitemapRule(
  db: ReadDb,
  projectId: string,
  value: string,
): Promise<string> {
  const p = await pageRules(db, projectId);
  return cleanRule(p, "sitemap", value)[0] as string;
}

/** Validates an optional sitemap refresh interval (1..720 hours; null or 24h stores null = default). */
function cleanRefreshHours(kind: RuleKind, refreshHours?: number | null): number | null {
  if (refreshHours === undefined || refreshHours === null) return null;
  if (kind !== "sitemap") throw new Error("Only sitemap rules can set an update interval");
  if (
    !Number.isInteger(refreshHours) ||
    refreshHours < MIN_SITEMAP_REFRESH_HOURS ||
    refreshHours > MAX_SITEMAP_REFRESH_HOURS
  )
    throw new Error(
      `Sitemap update interval must be a whole number of hours between ${MIN_SITEMAP_REFRESH_HOURS} and ${MAX_SITEMAP_REFRESH_HOURS} (30 days)`,
    );
  return refreshHours === DEFAULT_SITEMAP_REFRESH_HOURS ? null : refreshHours;
}

/**
 * Adds a rule (path, sitemap or exclude). Adding one that is there is safe:
 * an `exclude_exact` page whose every form a saved rule already stores (like
 * `/caf%C3%A9` after `/café`) is that rule, and a `sitemap` rule that is
 * already there updates its `refreshHours`. Answers the rule as listGroups
 * shows it.
 */
export async function addRule(
  db: Db,
  projectId: string,
  name: string,
  kind: RuleKind,
  value: string,
  refreshHours?: number | null,
) {
  if (!RULE_KINDS.includes(kind)) throw new Error(`Unknown rule: ${kind}`);
  const storedRefresh = cleanRefreshHours(kind, refreshHours);
  // Written with the page rules as they are when it commits (writeWithRules).
  return writeWithRules(db, projectId, async (tx, p) => {
    const g = await group(tx, projectId, name);
    const stored = new Map<string, Set<string>>();
    if (kind === "exclude_exact")
      for (const r of await exactRows(tx, g.id))
        stored.set(r.page, (stored.get(r.page) ?? new Set()).add(r.value));
    // A saved rule as listGroups shows it (`other.com/café` is not a URL).
    if (stored.has(value.trim())) return { kind, value: value.trim() };
    const values = cleanRule(p, kind, value);
    let page: string | null = null;
    if (kind === "exclude_exact") {
      page = values[0] as string;
      for (const [shown, forms] of stored)
        if (values.every((v) => forms.has(v))) return { kind, value: shown };
    }
    if (kind === "sitemap") {
      const storedValue = values[0] as string;
      const existing = await tx.execute<{ id: string }>(sql`
        select id from page_group_rules
        where group_id = ${g.id} and kind = 'sitemap' and page is null and value = ${storedValue}`);
      if (!existing[0] && /^https?:\/\//i.test(storedValue)) {
        const parsed = new URL(storedValue);
        const norm = (h: string) =>
          h
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, "")
            .replace(/\/.*$/, "")
            .replace(/:\d+$/, "")
            .replace(/\.+$/, "")
            .replace(/^www\./, "");
        const target = norm(parsed.hostname);
        const onProject = p.hostnames.some((h) => norm(h) === target);
        if (!onProject) {
          // Allow CDN/external origins already seen via robots.txt, Search Console or Bing for this project.
          const originOf = (u: URL) =>
            `${u.protocol}//${u.hostname.toLowerCase().replace(/\.+$/, "")}${u.port ? `:${u.port}` : ""}`;
          const targetOrigin = originOf(parsed);
          const known = await tx.execute<{ url: string }>(sql`
            select url from site_sitemap_files where project_id = ${projectId}
            union all
            select url from (
              select distinct on (g.connector_id, g.path) g.path as url, g.gone
              from gsc_sitemaps g
              join project_connectors pc on pc.connector_id = g.connector_id and pc.project_id = ${projectId}
              order by g.connector_id, g.path, g.day desc
            ) latest_gsc where not gone
            union all
            select b.url from bing_sitemaps b
            join project_connectors pc on pc.connector_id = b.connector_id and pc.project_id = ${projectId}`);
          const allowed = known.some((r) => {
            try {
              return originOf(new URL(r.url)) === targetOrigin;
            } catch {
              return false;
            }
          });
          if (!allowed)
            throw new Error(
              `${parsed.hostname} is not one of this project's domains. Use a sitemap on this project's domain, or add ${parsed.hostname} in Project settings.`,
            );
        }
      }
      if (existing[0]) {
        await tx
          .update(pageGroupRules)
          .set({ refreshHours: storedRefresh })
          .where(eq(pageGroupRules.id, existing[0].id));
      } else {
        await tx
          .insert(pageGroupRules)
          .values({
            groupId: g.id,
            kind,
            value: storedValue,
            page: null,
            refreshHours: storedRefresh,
          })
          .onConflictDoNothing();
      }
      return {
        kind,
        value: storedValue,
        ...(storedRefresh !== null ? { refreshHours: storedRefresh } : {}),
      };
    }
    await tx
      .insert(pageGroupRules)
      .values(values.map((v) => ({ groupId: g.id, kind, value: v, page })))
      .onConflictDoNothing();
    return { kind, value: page ?? (values[0] as string) };
  });
}

/** A group's `exclude_exact` rows: their page (the rule) and spelling. */
export async function exactRows(db: ReadDb, groupId: string) {
  return db.execute<{ page: string; value: string }>(sql`
    select coalesce(page, value) as page, value from page_group_rules
    where group_id = ${groupId} and kind = 'exclude_exact'`);
}

/**
 * Removes a rule, given its value as stored, as shown or as it was added.
 * An `exclude_exact` rule goes with every stored form of its page: the rule
 * shown with that value (its `page`), else the rules with that spelling.
 */
export async function removeRule(
  db: Db,
  projectId: string,
  name: string,
  kind: string,
  value: string,
) {
  const g = await group(db, projectId, name);
  const values = [value];
  if (RULE_KINDS.includes(kind as RuleKind))
    try {
      values.push(...cleanRule(await pageRules(db, projectId), kind as RuleKind, value));
    } catch {}
  let match = inArray(pageGroupRules.value, [...new Set(values)]);
  if (kind === "exclude_exact") {
    // The rule shown (or added) with this value, else the rules storing it.
    const shown = new Set([value.trim(), values[1]]);
    const asked = new Set(values);
    const rows = await exactRows(db, g.id);
    let pages = rows.filter((r) => shown.has(r.page));
    if (!pages.length) pages = rows.filter((r) => asked.has(r.value));
    if (!pages.length) throw new Error(`Group "${g.name}" has no ${kind} rule "${value}"`);
    const page = sql`coalesce(${pageGroupRules.page}, ${pageGroupRules.value})`;
    match = inArray(page, [...new Set(pages.map((r) => r.page))]);
  }
  const removed = await db
    .delete(pageGroupRules)
    .where(and(eq(pageGroupRules.groupId, g.id), eq(pageGroupRules.kind, kind as RuleKind), match))
    .returning();
  if (removed.length === 0) throw new Error(`Group "${g.name}" has no ${kind} rule "${value}"`);
}
