// What a project keeps by page key besides stored rows, built again: page group lists and rules, site pages and links, and its sitemap read.

import { pageKeyOf, pathRuleValue, storedPageKey } from "@pragnatics/core";
import { type Database, pageRulesKey, pageRulesOf, projectPageRules } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { type BatchResult, RECOUNT_BATCH } from "./recount-steps.ts";
import type { Tx } from "./rules.ts";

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
