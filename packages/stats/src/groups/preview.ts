// Which pages a group would take before it is saved.

import { sitemapFilesNamed } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { PREVIEW_GROUP_ID, type PreviewGroup } from "../group-tables.ts";
import { overview, type StatsStores, top } from "../stats.ts";
import { countedConnector, counting, NO_ANALYTICS, pagesMeta } from "./counted.ts";
import { MAX_PAGES_PER_CALL, MAX_PREVIEW_PAGES, type RuleKind } from "./kinds.ts";
import { checkSource, INVALID_EXAMPLES, removalKeys } from "./listed-pages.ts";
import { group, pageRules } from "./lookup.ts";
import { type GroupPage, listedTable, membersOrListed, seenHow } from "./members.ts";
import { pageKeyForms } from "./page-keys.ts";
import { cleanRule, exactRows } from "./rules.ts";

/** At most this many pages in a preview's sample. */
const PREVIEW_SAMPLE = 50;
/** At most this many rules in a preview. */
const MAX_PREVIEW_RULES = 200;

/**
 * Which pages a group would take, before it is saved: rules (path, exclude
 * or sitemap) and listed pages (URLs or paths), counted like a saved group.
 * Answers the matched pages, their pageviews in the last 30 days, a sample
 * of the busiest pages with how each got in, and the pages exclude rules
 * remove. Read only.
 */
export async function previewGroup(
  s: StatsStores,
  projectId: string,
  input: {
    rules: { kind: string; value: string }[];
    pages?: string[];
    /** A saved group (ID or name): its listed pages are in the preview too, as when saved. */
    group?: string;
    /**
     * With `group`: listed pages to count as taken off, as if removed first: a
     * whole way (`{source: "manual"}`) or some of its pages (`{source, pages}`).
     */
    unlist?: { source: string; pages?: string[] }[];
    connector?: string;
    /**
     * Reads sitemap rules' files the site reader hasn't read lately, and says
     * how far each got (the API's on-demand reads, @pragnatics/site-reader
     * SitemapReads). Without it, sitemap rules count what was read before.
     */
    readSitemaps?: (files: string[]) => Promise<SitemapFileState[]>;
    /** For tests. */
    now?: Date;
  },
) {
  const { db } = s;
  const p = await pageRules(db, projectId);
  if (!Array.isArray(input.rules)) throw new Error('Send "rules" as a list of {kind, value}');
  if (input.rules.length > MAX_PREVIEW_RULES)
    throw new Error(`At most ${MAX_PREVIEW_RULES} rules in a preview`);
  if ((input.pages?.length ?? 0) > MAX_PREVIEW_PAGES)
    throw new Error(`At most ${MAX_PREVIEW_PAGES} pages in a preview`);
  const saved = input.group === undefined ? null : await group(db, projectId, input.group);
  // A saved exclude_exact rule, as GET …/groups shows it (its page): the
  // spellings it stores. A new one: every form of its page, as saving it
  // stores them all.
  const spellings = new Map<string, string[]>();
  for (const r of saved ? await exactRows(db, saved.id) : [])
    spellings.set(r.page, [...(spellings.get(r.page) ?? []), r.value]);
  const rules = input.rules.flatMap((r) => {
    if (!r || typeof r.kind !== "string" || typeof r.value !== "string")
      throw new Error('Send each rule as {"kind": "...", "value": "..."}');
    const stored = r.kind === "exclude_exact" ? spellings.get(r.value.trim()) : undefined;
    return (stored ?? cleanRule(p, r.kind as RuleKind, r.value)).map((value) => ({
      kind: r.kind,
      value,
    }));
  });
  // Listed pages: the saved group's, as stored (less the ones taken off),
  // the sitemap rules' pages and the ones sent, all read in Postgres (a
  // group can list 500,000 pages). Every form of a sent page is listed, as
  // adding it stores them all (pageKeyForms).
  const unlist = input.unlist ?? [];
  if (!Array.isArray(unlist)) throw new Error('Send "unlist" as a list of {source, pages}');
  if (unlist.length && !saved) throw new Error('"unlist" needs "group"');
  // Whole ways taken off, and (page key, way) pairs taken off.
  const offWays: string[] = [];
  const offPages: { k: string; w: string }[] = [];
  let unlisted = 0;
  for (const u of unlist) {
    checkSource(u?.source);
    if (u.pages === undefined) continue;
    if (!Array.isArray(u.pages) || u.pages.some((x) => typeof x !== "string"))
      throw new Error(
        'Send "unlist" pages as a list of URLs or paths, or page keys the group lists',
      );
    unlisted += u.pages.length;
  }
  if (unlisted > MAX_PAGES_PER_CALL)
    throw new Error(`At most ${MAX_PAGES_PER_CALL} pages to take off in a preview`);
  for (const u of unlist) {
    if (u.pages === undefined) {
      offWays.push(u.source);
      continue;
    }
    // Pages as removing them reads them: URLs, paths, or the group's listed keys.
    const forms = await removalKeys(db, p, (saved as { id: string }).id, u.pages);
    for (const key of [...forms.values()].flat()) offPages.push({ k: key, w: u.source });
  }
  const sent = new Set<string>();
  const invalid: string[] = [];
  for (const page of input.pages ?? []) {
    if (typeof page !== "string") throw new Error('Send "pages" as a list of URLs or paths');
    if (!page.trim()) continue;
    try {
      for (const key of pageKeyForms(p, page)) sent.add(key);
    } catch {
      invalid.push(page.trim().slice(0, 300));
    }
  }
  const notes: string[] = [];
  const sitemaps = [...new Set(rules.filter((r) => r.kind === "sitemap").map((r) => r.value))];
  // Files not read lately are read first (up to a short wait).
  const files = sitemaps.length && input.readSitemaps ? await input.readSitemaps(sitemaps) : null;
  // Each note once (files not read because too many were asked for share one).
  for (const f of files ?? []) if (f.note && !notes.includes(f.note)) notes.push(f.note);
  // What the site reader has read from those sitemap files (matched in one
  // spelling, also files an older read stored in another).
  const named = sitemaps.length ? await sitemapFilesNamed(db, projectId, sitemaps) : [];
  const parts: SQL[] = [];
  if (saved)
    parts.push(sql`select page_key, source as way from page_group_pages
      where group_id = ${saved.id}
        and source not in (select jsonb_array_elements_text(${JSON.stringify(offWays)}::jsonb))
        and not exists (select 1 from jsonb_to_recordset(${JSON.stringify(offPages)}::jsonb) o(k text, w text)
          where o.k = page_key and o.w = source)`);
  const fromSitemaps = named.length
    ? sql`select distinct s.page_key, 'rule: sitemap ' || n.value as way
      from site_pages s cross join lateral unnest(s.sitemaps) sf(f)
      join jsonb_to_recordset(${JSON.stringify(named)}::jsonb) n(value text, file text) on n.file = sf.f
      where s.project_id = ${projectId} and s.in_sitemap`
    : null;
  if (fromSitemaps) parts.push(fromSitemaps);
  if (sent.size)
    parts.push(sql`select k as page_key, 'listed' as way
      from jsonb_array_elements_text(${JSON.stringify([...sent])}::jsonb) k`);
  const listedRows = parts.length
    ? sql.join(parts, sql` union all `)
    : sql`select null::text as page_key, null::text as way where false`;
  const [listed, sitemapPages] = await Promise.all([
    listedTable(db, listedRows),
    fromSitemaps
      ? db.execute<{ found: boolean }>(sql`select exists (${fromSitemaps}) as found`)
      : Promise.resolve([{ found: false }]),
  ]);
  if (sitemaps.length && !sitemapPages[0]?.found && !files)
    notes.push("Pragnatics hasn't read these sitemap files yet, so they add no pages so far.");
  const asked = await countedConnector(db, projectId, input.connector);
  // The first pages by page key: enough to fill the sample after the busiest.
  const {
    total: size,
    pages,
    excluded,
    from,
    note,
  } = await membersOrListed(s, listed, rules, asked, {
    limit: PREVIEW_SAMPLE * 2,
    offset: 0,
  });
  const preview: PreviewGroup = {
    listed,
    rules: rules.filter((r) => r.kind !== "sitemap"),
  };
  const stores = counting(s);
  const ask = {
    projectId,
    now: input.now,
    connector: from?.id,
    range: "last_30_days" as const,
    filters: [{ field: "group" as const, values: [PREVIEW_GROUP_ID] }],
    previewGroup: preview,
  };
  const [total, busiest] =
    from && size
      ? await Promise.all([
          overview(stores, ask),
          top(stores, { ...ask, by: "page", sort: "pageviews", limit: PREVIEW_SAMPLE }),
        ])
      : [null, null];
  // How the busiest pages got in: their listed ways, read for them alone.
  const busy = (busiest?.rows ?? []).map((r) => r.value as string);
  const ways = new Map<string, string[]>();
  if (busy.length)
    for (const r of await db.execute<{ page_key: string; ways: string[] }>(sql`
      select page_key, array_agg(distinct way) as ways from (${listedRows}) l
      where page_key in (select jsonb_array_elements_text(${JSON.stringify(busy)}::jsonb))
      group by page_key`))
      ways.set(r.page_key, r.ways);
  const sample: GroupPage[] = [];
  for (const r of busiest?.rows ?? []) {
    const page = r.value as string;
    const how = seenHow(ways.get(page), rules, page);
    if (how) sample.push({ page, how, pageviews: r.pageviews });
  }
  const inSample = new Set(sample.map((x) => x.page));
  for (const { page, how } of pages) {
    if (sample.length >= PREVIEW_SAMPLE) break;
    if (!inSample.has(page)) sample.push({ page, how, pageviews: from ? 0 : null });
  }
  if (!from) notes.push(note ?? NO_ANALYTICS);
  return {
    pages: size,
    pageviews: from ? (total?.current.pageviews ?? 0) : null,
    sample,
    excluded,
    invalid: { count: invalid.length, examples: invalid.slice(0, INVALID_EXAMPLES) },
    ...(files ? { sitemaps: files } : {}),
    meta: pagesMeta(from, total?.meta ?? null, notes),
  };
}

/** What a preview knows about one sitemap rule's file (@pragnatics/site-reader SitemapReads). */
export interface SitemapFileState {
  file: string;
  state: "read" | "reading" | "busy" | "failed";
  pages: number;
  note: string | null;
}
