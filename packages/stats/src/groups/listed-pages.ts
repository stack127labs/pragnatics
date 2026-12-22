// Adds and removes the pages listed in a group by hand, by scripts or by the site reader.
import { type PageRules, schema } from "@pragnatics/db";
import { and, eq, inArray } from "drizzle-orm";
import { type AddMethod, MAX_PAGES_PER_CALL } from "./kinds.ts";
import {
  type Db,
  group,
  pageGroupPages,
  pageRules,
  type ReadDb,
  type WriteTx,
  writeWithRules,
} from "./lookup.ts";
import { otherSpellings, pageKeyForms, pageKeysFor } from "./page-keys.ts";

function checkCount(pages: string[]) {
  if (pages.length === 0) throw new Error("Give at least one page");
  if (pages.length > MAX_PAGES_PER_CALL)
    throw new Error(`At most ${MAX_PAGES_PER_CALL} pages at a time; send the rest in another call`);
}

/** At most this many examples of lines that are not pages. */
export const INVALID_EXAMPLES = 20;

/**
 * Adds pages (URLs or paths, one per line from a pasted list or file).
 * Already listed pages are left as they are. Blank lines are skipped; lines
 * that are not a page URL or path are counted and skipped, with examples.
 */
export async function addPages(
  db: Db,
  projectId: string,
  name: string,
  pages: string[],
  how: AddMethod = "manual",
) {
  checkCount(pages);
  if (how !== "manual" && how !== "import") throw new Error('source is "manual" or "import"');
  // Written with the page rules as they are when it commits (writeWithRules).
  return writeWithRules(db, projectId, (tx, p) => addPagesWith(tx, p, projectId, name, pages, how));
}

async function addPagesWith(
  db: WriteTx,
  p: PageRules,
  projectId: string,
  name: string,
  pages: string[],
  how: AddMethod,
) {
  const g = await group(db, projectId, name);
  const good: string[] = [];
  const invalid: string[] = [];
  for (const line of pages) {
    if (!line.trim()) continue;
    try {
      pageKeyForms(p, line);
      good.push(line);
    } catch {
      invalid.push(line.trim().slice(0, 300));
    }
  }
  const keys = pageKeysFor(p, good);
  const there = new Set<string>();
  for (let i = 0; i < keys.length; i += 1000) {
    const rows = await db
      .selectDistinct({ pageKey: pageGroupPages.pageKey })
      .from(pageGroupPages)
      .where(
        and(
          eq(pageGroupPages.groupId, g.id),
          inArray(pageGroupPages.pageKey, keys.slice(i, i + 1000)),
        ),
      );
    for (const r of rows) there.add(r.pageKey);
  }
  const all = [...new Set(good.flatMap((page) => pageKeyForms(p, page)))];
  for (let i = 0; i < all.length; i += 1000)
    await db
      .insert(pageGroupPages)
      .values(all.slice(i, i + 1000).map((pageKey) => ({ groupId: g.id, pageKey, source: how })))
      .onConflictDoNothing();
  const added = keys.filter((k) => !there.has(k)).length;
  return {
    added,
    alreadyThere: keys.length - added,
    pages: keys.length,
    invalid: { count: invalid.length, examples: invalid.slice(0, INVALID_EXAMPLES) },
  };
}

/** How a page got into a group (listed pages). */
export type ListedSource = (typeof schema.PAGE_GROUP_SOURCES)[number];
const isSource = (s: unknown): s is ListedSource =>
  typeof s === "string" && (schema.PAGE_GROUP_SOURCES as readonly string[]).includes(s);
export const checkSource = (s: unknown): ListedSource => {
  if (!isSource(s)) throw new Error(`source is one of ${schema.PAGE_GROUP_SOURCES.join(", ")}`);
  return s;
};

/**
 * Removes pages from a group, however they got in, or with `source` only the
 * way they got in that way (a page also sent by the site's scripts stays). Path
 * rules still match.
 */
export async function removePages(
  db: Db,
  projectId: string,
  name: string,
  pages: string[],
  source?: string,
) {
  checkCount(pages);
  const from = source === undefined ? undefined : checkSource(source);
  const p = await pageRules(db, projectId);
  const g = await group(db, projectId, name);
  const forms = [...(await removalKeys(db, p, g.id, pages)).values()];
  const main = new Set(forms.map((f) => f[0] as string));
  const keys = [...new Set(forms.flat())];
  let removed = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const rows = await db
      .delete(pageGroupPages)
      .where(
        and(
          eq(pageGroupPages.groupId, g.id),
          inArray(pageGroupPages.pageKey, keys.slice(i, i + 1000)),
          from ? eq(pageGroupPages.source, from) : undefined,
        ),
      )
      .returning();
    removed += rows.filter((r) => main.has(r.pageKey)).length;
  }
  return { removed };
}

/**
 * The page keys to take off a group for each page given: a URL or path in
 * every spelling (pageKeyForms), or a page key the group lists, as it is
 * (the pages list shows keys, and another host's are like `other.com/a`,
 * which is not a URL), with its other spellings. The first key is the main one.
 */
export async function removalKeys(db: ReadDb, p: PageRules, groupId: string, pages: string[]) {
  const forms = new Map<string, string[]>();
  const keys: string[] = [];
  for (const page of pages) {
    try {
      forms.set(page, pageKeyForms(p, page));
    } catch {
      keys.push(page.trim());
    }
  }
  if (!keys.length) return forms;
  const listed = new Set<string>();
  for (let i = 0; i < keys.length; i += 1000) {
    const rows = await db
      .select({ key: pageGroupPages.pageKey })
      .from(pageGroupPages)
      .where(
        and(
          eq(pageGroupPages.groupId, groupId),
          inArray(pageGroupPages.pageKey, keys.slice(i, i + 1000)),
        ),
      );
    for (const r of rows) listed.add(r.key);
  }
  for (const page of pages) {
    if (forms.has(page)) continue;
    const key = page.trim();
    if (!listed.has(key))
      throw new Error(`Not a page URL or path, or a page the group lists: ${key}`);
    forms.set(page, [key, ...otherSpellings(p, key)]);
  }
  return forms;
}

/** Takes every page listed one way (`manual`, `import`…) off a group's list: `{removed}` page keys. */
export async function removeListed(db: Db, projectId: string, name: string, source: string) {
  const from = checkSource(source);
  const g = await group(db, projectId, name);
  const rows = await db
    .delete(pageGroupPages)
    .where(and(eq(pageGroupPages.groupId, g.id), eq(pageGroupPages.source, from)))
    .returning();
  return { removed: rows.length };
}
