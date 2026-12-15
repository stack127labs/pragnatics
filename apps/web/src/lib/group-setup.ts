// The page group setup pop-up (routes/groups/setup.tsx): its draft and the
// pure rules it runs on, tested in group-setup.test.ts. New group and Edit
// open the same pop-up; nothing is saved until Create group or Save, which
// turn the draft into API calls (planSave) and run them one by one (runSave).
//
// How the draft maps to the API (docs/api.md, "Page groups"):
//   Path rule      include rules: starts_with, ends_with, contains
//   Sitemap        sitemap rules (the file's path)
//   Paste, Upload  pages listed with source "manual" (calls of 10,000)
//   API            pages a script sends (source "import"); nothing to save
//   Leave out      exclude rules: group-wide, so they are rows of their own
// Saved listed pages are taken off by the way they got in (DELETE …/pages
// with `source`), and previews count that as done (`unlist`).

import { api } from "./api.ts";
import {
  type AddPagesAnswer,
  breadcrumbText,
  count,
  DEFAULT_SITEMAP_REFRESH_HOURS,
  type ExcludeKind,
  type GroupPage,
  type GroupRule,
  INCLUDE_KINDS,
  type IncludeKind,
  inBatches,
  isExclude,
  MAX_PAGES,
  type PageGroup,
  type PreviewAnswer,
  refreshLabel,
  ruleValueShown,
  type SitemapFileState,
  sameRule,
  sitemapKey,
  sitemapShown,
} from "./page-groups.ts";
import { plainNotes } from "./plain-notes.ts";

// ---------------------------------------------------------------------------
// The draft
// ---------------------------------------------------------------------------

/** Ways a page gets on a group's list (breadcrumbs are left out for alpha). */
export const SOURCES = ["manual", "import", "sitemap", "redirect"] as const;
export type Source = (typeof SOURCES)[number];
/** Every way, for a preview that counts rules only. */
const ALL_SOURCES = [...SOURCES, "breadcrumb"] as const;

export interface SitemapDraft {
  /** Sitemap file path or full URL (`/blog.xml`, `https://example.com/blog.xml`). */
  value: string;
  /** Custom refresh interval in hours (1..720); omitted or 24 means every day. */
  refreshHours?: number;
}

export interface GroupDraft {
  name: string;
  /** Path rules: any one matches. */
  includes: GroupRule[];
  /** Sitemap rules, each with its file and optional custom refresh interval. */
  sitemaps: SitemapDraft[];
  /** Exclude rules: they leave pages out of the whole group. */
  excludes: GroupRule[];
  /** New pages to list by hand (pasted or uploaded). */
  pages: string[];
  /** Saved listed pages to take off: every page listed that way, or some. */
  unlist: Partial<Record<Source, true | string[]>>;
  /** The API way is picked: its row shows before a script sends anything. */
  api: boolean;
}

export const emptyDraft = (name = ""): GroupDraft => ({
  name,
  includes: [],
  sitemaps: [],
  excludes: [],
  pages: [],
  unlist: {},
  api: false,
});

const isInclude = (kind: string): kind is IncludeKind =>
  (INCLUDE_KINDS as readonly string[]).includes(kind);

const customHours = (hours?: number) =>
  hours !== undefined && hours !== DEFAULT_SITEMAP_REFRESH_HOURS ? hours : undefined;

/** A saved group as a draft to edit. */
export function draftFromGroup(group: PageGroup): GroupDraft {
  return {
    ...emptyDraft(group.name),
    includes: group.rules.filter((r) => isInclude(r.kind)),
    sitemaps: group.rules
      .filter((r) => r.kind === "sitemap")
      .map((r) => {
        const refreshHours = customHours(r.refreshHours);
        return refreshHours !== undefined ? { value: r.value, refreshHours } : { value: r.value };
      }),
    excludes: group.rules.filter((r) => isExclude(r.kind)),
    api: (group.pages.import ?? 0) > 0,
  };
}

/** Every rule the draft gives the group. */
export function draftRules(d: Pick<GroupDraft, "includes" | "sitemaps" | "excludes">) {
  return [
    ...d.includes,
    ...d.sitemaps.map((s) => {
      const refreshHours = customHours(s.refreshHours);
      return {
        kind: "sitemap" as const,
        value: s.value,
        ...(refreshHours !== undefined ? { refreshHours } : {}),
      };
    }),
    ...d.excludes,
  ];
}

const bareSitemap = (v: string) => v.replace(/^\/+/, "");
/** Whether two sitemap values name one file, in any spelling (`/café.xml`, `caf%C3%A9.xml`, `https://SITE.com/a.xml`). */
export const sameSitemap = (a: string, b: string) => sitemapKey(a) === sitemapKey(b);

/** Saved listed pages of one way that stay listed (the draft doesn't take them all off). */
export function keepsSource(saved: PageGroup | null, d: GroupDraft, source: Source) {
  return (saved?.pages[source] ?? 0) > 0 && d.unlist[source] !== true;
}

/** Whether the draft gives the group at least one way in (Create group needs one; API counts). */
export function hasWays(saved: PageGroup | null, d: GroupDraft): boolean {
  return (
    d.includes.length > 0 ||
    d.sitemaps.length > 0 ||
    d.pages.length > 0 ||
    d.api ||
    SOURCES.some((s) => keepsSource(saved, d, s)) ||
    (saved?.pages.breadcrumb ?? 0) > 0
  );
}

/** The draft with the page taken off (unlistPage) or put back (relistPage). */
export function unlistPage(d: GroupDraft, source: Source, page: string): GroupDraft {
  const now = d.unlist[source];
  if (now === true) return d;
  const pages = now ?? [];
  if (pages.includes(page)) return d;
  return { ...d, unlist: { ...d.unlist, [source]: [...pages, page] } };
}

export function relistPage(d: GroupDraft, source: Source, page: string): GroupDraft {
  const now = d.unlist[source];
  if (!Array.isArray(now)) return d;
  const pages = now.filter((p) => p !== page);
  const unlist = { ...d.unlist };
  if (pages.length) unlist[source] = pages;
  else delete unlist[source];
  return { ...d, unlist };
}

/**
 * "Change them" on a way's saved pages: Paste a list opens with the new pages,
 * and the pages taken off there so far stay taken off.
 */
export function pasteFromListed(local: GroupDraft): { draft: GroupDraft; start: string[] } {
  return { draft: local, start: local.pages };
}

/** Whether a saved page is taken off in the draft. */
export function isUnlisted(d: GroupDraft, source: Source, page: string) {
  const now = d.unlist[source];
  return now === true || (now?.includes(page) ?? false);
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const INCLUDE_WORDS: Record<IncludeKind, string> = {
  starts_with: "starts with",
  ends_with: "ends with",
  contains: "contains",
};

const EXCLUDE_WORDS: Record<ExcludeKind, string> = {
  exclude_starts_with: "Leaves out: starts with",
  exclude_ends_with: "Leaves out: ends with",
  exclude_contains: "Leaves out: contains",
  exclude_exact: "Leaves out:",
};

/** A chip's words before its value: "Starts with", "One page". */
export function chipWords(rule: GroupRule): string {
  const kind = rule.kind.replace(/^exclude_/, "");
  const words: Record<string, string> = {
    starts_with: "Starts with",
    ends_with: "Ends with",
    contains: "Contains",
    exact: "One page",
    sitemap: "Sitemap",
  };
  return words[kind] ?? kind;
}

/** A chip's words: "Starts with /blog", "One page /blog/old-post". */
export const chipText = (rule: GroupRule) => `${chipWords(rule)} ${ruleValueShown(rule)}`;

/**
 * The words beside the API screen's number of pages the group has from the
 * site's script: "0 pages received yet", "1 page received", "12 pages received".
 */
export function receivedUnit(n: number | null | undefined) {
  if (!n) return "pages received yet";
  return n === 1 ? "page received" : "pages received";
}

/** A sitemap value as shown/edited: a full URL as is, else a path with its first slash (still encoded). */
export const sitemapPath = (value: string) =>
  /^https?:\/\//i.test(value.trim()) ? value.trim() : `/${bareSitemap(value)}`;

/**
 * A sitemap value as shown: a full URL on the project's primary domain is
 * shortened to its path (`/sitemaps/guides.xml`) so the filename isn't cut off;
 * URLs on other domains keep their host. Escapes are decoded (`/café.xml`).
 */
export function sitemapPathShown(value: string, hostnames?: readonly string[]): string {
  const full = sitemapPath(value);
  const primary = hostnames?.[0]
    ?.trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "")
    .replace(/^www\./, "");
  if (primary && /^https?:\/\//i.test(full)) {
    try {
      const u = new URL(full);
      const host = u.hostname.toLowerCase().replace(/^www\./, "");
      if (host === primary && !u.port) return sitemapShown(`${u.pathname}${u.search}`);
    } catch {}
  }
  return sitemapShown(full);
}

/** What one "Pages come from" row says, without its count. */
export function rowText(
  row: SourceRow,
  hostnames?: readonly string[],
): { text: string; value?: string } {
  switch (row.kind) {
    case "rule":
      return {
        text: `Path ${INCLUDE_WORDS[row.rule.kind as IncludeKind] ?? row.rule.kind}`,
        value: row.rule.value,
      };
    case "sitemap": {
      const custom = customHours(row.refreshHours);
      return {
        text: custom !== undefined ? `Sitemap (${refreshLabel(custom)})` : "Sitemap",
        value: sitemapPathShown(row.value, hostnames),
      };
    }
    case "exclude":
      return { text: EXCLUDE_WORDS[row.rule.kind as ExcludeKind], value: row.rule.value };
    case "listed":
      return { text: LISTED_WORDS[row.source] };
    case "breadcrumb":
      return { text: row.text };
  }
}

export const LISTED_WORDS: Record<Source, string> = {
  manual: "Pages added by hand",
  import: "Sent by API",
  sitemap: "Pages read from sitemaps",
  redirect: "Moved URLs",
};

// ---------------------------------------------------------------------------
// "Pages come from"
// ---------------------------------------------------------------------------

export type SourceRow =
  | { id: string; kind: "rule"; rule: GroupRule }
  | { id: string; kind: "sitemap"; value: string; refreshHours?: number }
  | { id: string; kind: "listed"; source: Source }
  /** Pages the site reader lists from breadcrumbs: shown, not editable (alpha). */
  | { id: string; kind: "breadcrumb"; text: string }
  | { id: string; kind: "exclude"; rule: GroupRule };

/**
 * What feeds the group, one row each: path rules, sitemap files, listed pages
 * by the way they got in, breadcrumbs (read only), then what exclude rules
 * leave out. Pages read from
 * sitemaps get a row of their own only when no sitemap rule is left (with one,
 * they are its pages).
 */
export function sourceRows(saved: PageGroup | null, d: GroupDraft): SourceRow[] {
  const rows: SourceRow[] = [];
  for (const rule of d.includes)
    rows.push({ id: `rule ${rule.kind} ${rule.value}`, kind: "rule", rule });
  for (const s of d.sitemaps)
    rows.push({
      id: `sitemap ${s.value}`,
      kind: "sitemap",
      value: s.value,
      ...(s.refreshHours !== undefined ? { refreshHours: s.refreshHours } : {}),
    });
  if (keepsSource(saved, d, "manual") || d.pages.length)
    rows.push({ id: "listed manual", kind: "listed", source: "manual" });
  if (keepsSource(saved, d, "import") || d.api)
    rows.push({ id: "listed import", kind: "listed", source: "import" });
  if (keepsSource(saved, d, "redirect"))
    rows.push({ id: "listed redirect", kind: "listed", source: "redirect" });
  if (keepsSource(saved, d, "sitemap") && d.sitemaps.length === 0)
    rows.push({ id: "listed sitemap", kind: "listed", source: "sitemap" });
  const crumbs = saved ? breadcrumbText(saved) : null;
  if (crumbs) rows.push({ id: "breadcrumb", kind: "breadcrumb", text: crumbs });
  for (const rule of d.excludes)
    rows.push({ id: `exclude ${rule.kind} ${rule.value}`, kind: "exclude", rule });
  return rows;
}

/** The draft without a row (its ✕). */
export function removeRow(d: GroupDraft, row: SourceRow): GroupDraft {
  switch (row.kind) {
    case "rule":
      return { ...d, includes: d.includes.filter((r) => !sameRule(r, row.rule)) };
    case "sitemap":
      return { ...d, sitemaps: d.sitemaps.filter((s) => s.value !== row.value) };
    case "exclude":
      return { ...d, excludes: d.excludes.filter((r) => !sameRule(r, row.rule)) };
    case "breadcrumb":
      return d;
    case "listed": {
      const next = { ...d, unlist: { ...d.unlist, [row.source]: true as const } };
      if (row.source === "manual") next.pages = [];
      if (row.source === "import") next.api = false;
      return next;
    }
  }
}

/** Rules put in by a method screen, in place of the ones it was opened with (Edit). */
export function replaceRules<T>(list: T[], before: T[], after: T[], same: (a: T, b: T) => boolean) {
  const at = before.length ? list.findIndex((x) => before.some((b) => same(x, b))) : -1;
  const rest = list.filter((x) => !before.some((b) => same(x, b)));
  const fresh = after.filter((x) => !rest.some((r) => same(r, x)));
  if (at === -1) return [...rest, ...fresh];
  const place = Math.min(at, rest.length);
  return [...rest.slice(0, place), ...fresh, ...rest.slice(place)];
}

// ---------------------------------------------------------------------------
// Previews: what to ask POST …/groups/preview
// ---------------------------------------------------------------------------

export interface PreviewBody {
  rules: GroupRule[];
  pages?: string[];
  group?: string;
  unlist?: { source: string; pages?: string[] }[];
}

/** The most pages one preview takes (the API's limit, MAX_PREVIEW_PAGES). */
export const MAX_PREVIEW_PAGES = 50_000;
/** The most bytes of pages one preview sends (the API takes bodies up to 5 MB). */
const PREVIEW_BYTES = 4_000_000;
const utf8 = new TextEncoder();

/**
 * New pages in parts for previews: up to 50,000 pages and 4 MB each, so a list
 * of up to 50,000 ordinary URLs is counted in one preview, its repeats in
 * another spelling (`/a`, `/a/`) and the pages a rule also matches once. A
 * longer list's parts are added up (see totalBodies).
 */
export function previewBatches(pages: string[]): string[][] {
  const out: string[][] = [];
  let part: string[] = [];
  let bytes = 0;
  for (const page of pages) {
    // As sent: JSON-escaped, quoted, with a comma.
    const size = utf8.encode(JSON.stringify(page)).length + 1;
    if (part.length && (part.length >= MAX_PREVIEW_PAGES || bytes + size > PREVIEW_BYTES)) {
      out.push(part);
      part = [];
      bytes = 0;
    }
    part.push(page);
    bytes += size;
  }
  if (part.length) out.push(part);
  return out;
}

/** The saved group's listed pages as the draft leaves them, for a preview with `group`. */
export function unlistBody(d: GroupDraft): { source: string; pages?: string[] }[] {
  const out: { source: string; pages?: string[] }[] = [];
  for (const s of SOURCES) {
    const u = d.unlist[s];
    if (u === true) out.push({ source: s });
    else if (u?.length) out.push({ source: s, pages: u });
  }
  return out;
}

/** Only rules count: every listed page of the saved group left out. */
const rulesOnly = (savedId: string | null): Pick<PreviewBody, "group" | "unlist"> =>
  savedId ? { group: savedId, unlist: ALL_SOURCES.map((source) => ({ source })) } : {};

/**
 * New pages with the draft's exclude rules and nothing else. With a saved
 * group, `group` is still sent (every listing left out), since its saved
 * exclude rules may be in the form only it knows (`other.com/café`).
 */
const pagesBody = (
  savedId: string | null,
  excludes: GroupRule[],
  pages: string[],
): PreviewBody => ({
  rules: excludes,
  pages,
  ...rulesOnly(savedId),
});

/**
 * The previews for the group as the draft would make it: one with the rules,
 * the saved group and the new pages (previewBatches: up to 50,000). A longer
 * list's other parts are previews of their own, counted on top, so a page in
 * two parts, or in a later part and matched by a rule, counts twice until
 * saved (home says so).
 */
export function totalBodies(savedId: string | null, d: GroupDraft): PreviewBody[] {
  const [first = [], ...rest] = previewBatches(d.pages);
  const main: PreviewBody = { rules: draftRules(d), pages: first };
  if (savedId) {
    main.group = savedId;
    const unlist = unlistBody(d);
    if (unlist.length) main.unlist = unlist;
  }
  return [main, ...rest.map((pages) => pagesBody(savedId, d.excludes, pages))];
}

/** One row's own previews: what it brings in (or, for an exclude row, leaves out of the draft). */
export function rowBodies(savedId: string | null, d: GroupDraft, row: SourceRow): PreviewBody[] {
  switch (row.kind) {
    case "rule":
      return [{ rules: [row.rule, ...d.excludes], ...rulesOnly(savedId) }];
    case "sitemap":
      return [
        { rules: [{ kind: "sitemap", value: row.value }, ...d.excludes], ...rulesOnly(savedId) },
      ];
    case "exclude":
      return totalBodies(savedId, { ...d, excludes: [row.rule] });
    case "listed":
      return listedBodies(savedId, d, row.source);
    case "breadcrumb":
      // Its saved pages only: every other way left out.
      return savedId
        ? [
            {
              rules: d.excludes,
              pages: [],
              group: savedId,
              unlist: ALL_SOURCES.filter((s) => s !== "breadcrumb").map((source) => ({ source })),
            },
          ]
        : [];
  }
}

/** The pages listed one way, as the draft leaves them (manual: with the new pages). */
export function listedBodies(savedId: string | null, d: GroupDraft, source: Source): PreviewBody[] {
  const fresh = source === "manual" ? previewBatches(d.pages) : [];
  if (!savedId) return fresh.map((pages) => pagesBody(null, d.excludes, pages));
  const unlist = ALL_SOURCES.filter((s) => s !== source).map(
    (s) =>
      ({ source: s }) as {
        source: string;
        pages?: string[];
      },
  );
  const own = d.unlist[source];
  if (own === true) unlist.push({ source });
  else if (own?.length) unlist.push({ source, pages: own });
  const [first = [], ...rest] = fresh;
  return [
    { rules: d.excludes, pages: first, group: savedId, unlist },
    ...rest.map((pages) => pagesBody(savedId, d.excludes, pages)),
  ];
}

/** A method screen's preview: what its rules or pages bring in, less the draft's exclude rules. */
export function methodBodies(
  savedId: string | null,
  input: { rules?: GroupRule[]; pages?: string[] },
  excludes: GroupRule[],
): PreviewBody[] {
  if (input.rules) {
    if (!input.rules.length) return [];
    return [{ rules: [...input.rules, ...excludes], ...rulesOnly(savedId) }];
  }
  return previewBatches(input.pages ?? []).map((pages) => pagesBody(savedId, excludes, pages));
}

/** What a few previews add up to. */
export interface Counted {
  pages: number;
  pageviews: number | null;
  excluded: number;
  notes: string[];
  /**
   * A sitemap file still being read (`reading`), or waiting for the site
   * reader (`busy`): the numbers so far, asked again soon. Null: final.
   */
  reading: "reading" | "busy" | null;
  /** Per-file states returned by on-demand sitemap reads, when any sitemap rule is previewed. */
  sitemaps?: SitemapFileState[];
}

/** How a preview stands on its sitemap files: still reading, waiting for the site reader, or done. */
export function sitemapReading(answer: PreviewAnswer | undefined): Counted["reading"] {
  const states = answer?.sitemaps ?? [];
  if (states.some((s) => s.state === "reading")) return "reading";
  if (states.some((s) => s.state === "busy")) return "busy";
  return null;
}

/** How soon to ask a preview again: every 3 seconds while a file is read, 15 while the site reader is busy. */
export function reaskAfter(answer: PreviewAnswer | undefined): number | false {
  const reading = sitemapReading(answer);
  return reading === "reading" ? 3_000 : reading === "busy" ? 15_000 : false;
}

export function sumPreviews(answers: (PreviewAnswer | undefined)[]): Counted | null {
  if (!answers.length || answers.some((a) => !a)) return null;
  const list = answers as PreviewAnswer[];
  const sitemaps = list.flatMap((a) => a.sitemaps ?? []);
  return {
    pages: list.reduce((t, a) => t + a.pages, 0),
    pageviews: list.some((a) => a.pageviews === null)
      ? null
      : list.reduce((t, a) => t + (a.pageviews ?? 0), 0),
    excluded: list.reduce((t, a) => t + a.excluded.count, 0),
    // In plain words (the API's notes are written for scripts and AI apps).
    notes: plainNotes(
      list.flatMap((a) => a.meta?.notes ?? []),
      list.find((a) => a.meta?.connector)?.meta?.connector?.name ?? "the source",
    ),
    reading: list.some((a) => sitemapReading(a) === "reading")
      ? "reading"
      : list.some((a) => sitemapReading(a) === "busy")
        ? "busy"
        : null,
    ...(sitemaps.length ? { sitemaps } : {}),
  };
}

export const previewApi = (projectId: string, body: PreviewBody, signal?: AbortSignal) =>
  api<PreviewAnswer>(`/projects/${encodeURIComponent(projectId)}/groups/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

export type Step =
  | { kind: "create"; name: string }
  | { kind: "rename"; name: string }
  | { kind: "removeRule"; rule: GroupRule }
  | { kind: "addRule"; rule: GroupRule }
  | { kind: "unlistSource"; source: Source }
  | { kind: "unlistPages"; source: Source; pages: string[] }
  | { kind: "addPages"; pages: string[] };

const refreshOf = (r: Pick<GroupRule, "refreshHours">) =>
  r.refreshHours ?? DEFAULT_SITEMAP_REFRESH_HOURS;
const sameSaved = (a: GroupRule, b: GroupRule) =>
  a.kind === b.kind && (a.kind === "sitemap" ? sameSitemap(a.value, b.value) : a.value === b.value);
const sameSavedRuleAndSchedule = (a: GroupRule, b: GroupRule) =>
  sameSaved(a, b) && (a.kind !== "sitemap" || refreshOf(a) === refreshOf(b));

/**
 * The API calls that turn the saved group (null: none yet) into the draft:
 * make or rename it, rules to remove then rules to add (changing only a
 * sitemap's refresh interval updates it in place via addRule), listed pages
 * to take off, then new pages in calls of 10,000. Pages taken off are always
 * sent for a saved group, whatever its cached counts say: a script may have
 * sent pages since the list was read (taking off what isn't there removes
 * nothing).
 */
export function planSave(saved: PageGroup | null, d: GroupDraft): Step[] {
  const steps: Step[] = [];
  const name = d.name.trim();
  if (!saved) steps.push({ kind: "create", name });
  else if (name !== saved.name) steps.push({ kind: "rename", name });
  const want = draftRules(d);
  const have = saved?.rules ?? [];
  for (const rule of have)
    if (!want.some((r) => sameSaved(r, rule))) steps.push({ kind: "removeRule", rule });
  for (const rule of want)
    if (!have.some((r) => sameSavedRuleAndSchedule(r, rule))) steps.push({ kind: "addRule", rule });
  for (const source of SOURCES) {
    const u = d.unlist[source];
    if (!saved || !u) continue;
    if (u === true) steps.push({ kind: "unlistSource", source });
    else for (const pages of inBatches(u)) steps.push({ kind: "unlistPages", source, pages });
  }
  for (const pages of inBatches(d.pages)) steps.push({ kind: "addPages", pages });
  return steps;
}

/** The draft after a step went through, so a retry doesn't send it again. */
export function afterStep(d: GroupDraft, step: Step): GroupDraft {
  switch (step.kind) {
    case "addPages": {
      const sent = new Set(step.pages);
      return { ...d, pages: d.pages.filter((p) => !sent.has(p)) };
    }
    case "unlistSource":
    case "unlistPages": {
      const unlist = { ...d.unlist };
      if (step.kind === "unlistSource") delete unlist[step.source];
      else {
        const left = (unlist[step.source] as string[]).filter((p) => !step.pages.includes(p));
        if (left.length) unlist[step.source] = left;
        else delete unlist[step.source];
      }
      return { ...d, unlist };
    }
    default:
      // Names and rules are compared with the saved group, which is read again.
      return d;
  }
}

/**
 * The saved group after a step went through, as this pop-up knows it, so a
 * retry plans against what is saved even when reading the groups again fails
 * (a rule removed is not removed twice, a group made is not made twice).
 */
export function savedAfter(
  saved: PageGroup | null,
  step: Step,
  made?: { id: string },
): PageGroup | null {
  if (step.kind === "create")
    return made ? { id: made.id, name: step.name, rules: [], pages: {} } : saved;
  if (!saved) return saved;
  switch (step.kind) {
    case "rename":
      return { ...saved, name: step.name };
    case "removeRule":
      return { ...saved, rules: saved.rules.filter((r) => !sameSaved(r, step.rule)) };
    case "addRule":
      return {
        ...saved,
        rules: [...saved.rules.filter((r) => !sameSaved(r, step.rule)), step.rule],
      };
    case "unlistSource": {
      const pages = { ...saved.pages };
      delete pages[step.source];
      return { ...saved, pages };
    }
    case "addPages":
      return {
        ...saved,
        pages: { ...saved.pages, manual: (saved.pages.manual ?? 0) + step.pages.length },
      };
    default:
      return saved;
  }
}

/** The draft with a rule as the API stored it, in its place. */
/** A rule as the API answered it stored, else as sent. */
function storedRule(sent: GroupRule, stored: unknown): GroupRule {
  const r = stored as Partial<GroupRule> | null;
  if (!r || typeof r.kind !== "string" || typeof r.value !== "string" || r.kind !== sent.kind)
    return sent;
  return {
    kind: r.kind,
    value: r.value,
    ...(typeof r.refreshHours === "number" ? { refreshHours: r.refreshHours } : {}),
  } as GroupRule;
}

export function swapRule(d: GroupDraft, sent: GroupRule, stored: unknown): GroupDraft {
  const to = storedRule(sent, stored);
  if (to.value === sent.value && refreshOf(to) === refreshOf(sent)) return d;
  const swap = (list: GroupRule[]) => list.map((x) => (sameRule(x, sent) ? to : x));
  if (sent.kind === "sitemap")
    return {
      ...d,
      sitemaps: d.sitemaps.map((s) =>
        s.value === sent.value
          ? {
              value: to.value,
              ...(customHours(to.refreshHours) !== undefined
                ? { refreshHours: to.refreshHours }
                : {}),
            }
          : s,
      ),
    };
  return isExclude(sent.kind)
    ? { ...d, excludes: swap(d.excludes) }
    : { ...d, includes: swap(d.includes) };
}

/** The calls a save makes; groupApi's shape, so tests can pass their own. */
export interface SaveApi {
  create(projectId: string, name: string): Promise<{ id: string }>;
  rename(projectId: string, groupId: string, name: string): Promise<unknown>;
  addRule(projectId: string, groupId: string, rule: GroupRule): Promise<unknown>;
  removeRule(projectId: string, groupId: string, rule: GroupRule): Promise<unknown>;
  addPages(projectId: string, groupId: string, pages: string[]): Promise<AddPagesAnswer>;
  unlistPages(
    projectId: string,
    groupId: string,
    pages: string[],
    source: Source,
  ): Promise<unknown>;
  unlistSource(projectId: string, groupId: string, source: Source): Promise<unknown>;
}

export interface SaveResult {
  /** The group's ID: made by the first step on a new group. */
  groupId: string | null;
  /** The saved group after the steps that went through (savedAfter). */
  saved: PageGroup | null;
  /** The draft less what went through. */
  draft: GroupDraft;
  /** The API's message for the step that failed, with what it was doing. */
  error: string | null;
  /** Lines that weren't pages, from the adds. */
  invalid: number;
}

/** What a step was doing, for an error: "Adding pages 10,001–20,000". */
export function stepText(step: Step, offset = 0): string {
  switch (step.kind) {
    case "create":
      return "Making the group";
    case "rename":
      return "Renaming the group";
    case "addRule":
      return `Adding the rule "${chipText(step.rule)}"`;
    case "removeRule":
      return `Removing the rule "${chipText(step.rule)}"`;
    case "unlistSource":
      return `Taking off ${LISTED_WORDS[step.source].toLowerCase()}`;
    case "unlistPages":
      return `Taking off ${count(step.pages.length)} ${step.pages.length === 1 ? "page" : "pages"}`;
    case "addPages":
      return `Adding pages ${count(offset + 1)}–${count(offset + step.pages.length)}`;
  }
}

/**
 * Runs the steps one after another and stops at the first that fails; what
 * went through is taken out of the draft (see afterStep), so pressing the
 * button again sends only the rest.
 */
export async function runSave(
  calls: SaveApi,
  projectId: string,
  saved: PageGroup | null,
  steps: Step[],
  draft: GroupDraft,
  onStep?: (done: number, total: number) => void,
): Promise<SaveResult> {
  let base = saved;
  let groupId = saved?.id ?? null;
  let d = draft;
  let invalid = 0;
  let sent = 0;
  for (const [i, step] of steps.entries()) {
    let done: Step = step;
    try {
      if (step.kind === "create") {
        groupId = (await calls.create(projectId, step.name)).id;
        base = savedAfter(base, step, { id: groupId });
      } else {
        if (!groupId) throw new Error("The group isn't made yet.");
        if (step.kind === "rename") await calls.rename(projectId, groupId, step.name);
        else if (step.kind === "addRule") {
          // Kept as stored (`/Blog/` is stored `/blog`), so a retry compares like with like.
          const stored = await calls.addRule(projectId, groupId, step.rule);
          d = swapRule(d, step.rule, stored);
          done = { kind: "addRule", rule: storedRule(step.rule, stored) };
        } else if (step.kind === "removeRule")
          await calls.removeRule(projectId, groupId, step.rule);
        else if (step.kind === "unlistSource")
          await calls.unlistSource(projectId, groupId, step.source);
        else if (step.kind === "unlistPages")
          await calls.unlistPages(projectId, groupId, step.pages, step.source);
        else invalid += (await calls.addPages(projectId, groupId, step.pages)).invalid.count;
      }
    } catch (e) {
      return {
        groupId,
        saved: base,
        draft: d,
        error: `${stepText(step, sent)}: ${(e as Error).message}`,
        invalid,
      };
    }
    if (step.kind === "addPages") sent += step.pages.length;
    if (step.kind !== "create") base = savedAfter(base, done);
    d = afterStep(d, step);
    onStep?.(i + 1, steps.length);
  }
  return { groupId, saved: base, draft: d, error: null, invalid };
}

// ---------------------------------------------------------------------------
// Pasted and uploaded lists
// ---------------------------------------------------------------------------

/** Header names a file's first row may have. */
const HEADERS = new Set([
  "url",
  "urls",
  "page",
  "pages",
  "path",
  "paths",
  "loc",
  "address",
  "link",
]);

/** The first cell of a CSV or TSV line, quotes taken off. */
function firstCell(line: string): string {
  if (line.startsWith('"')) {
    let out = "";
    for (let i = 1; i < line.length; i++) {
      const c = line[i];
      if (c === '"') {
        if (line[i + 1] === '"') {
          out += '"';
          i++;
        } else break;
      } else out += c;
    }
    return out;
  }
  const cut = line.search(/[,;\t]/);
  return cut === -1 ? line : line.slice(0, cut);
}

/** Whether a line is a page the API takes: a path (`/about`) or a full URL. */
export const isPageLine = (line: string) =>
  line.startsWith("/") || /^[a-z][a-z0-9+.-]*:\/\/[^\s/?#]+/i.test(line);

export interface PageLines {
  /** Pages to add, each once, in order. */
  pages: string[];
  /** Lines that aren't pages: their line number (from 1) and text. */
  invalid: { line: number; text: string }[];
  /** A header row was skipped. */
  header: boolean;
  /** Lines with text. */
  lines: number;
}

/**
 * The pages in a pasted list or a file: one URL or path per line; from a CSV
 * or TSV file (or a pasted spreadsheet column, with tabs) the first column,
 * and a first-row header ("url", "page") is skipped. Blank lines and repeats
 * are dropped; lines that aren't pages are counted with their line numbers.
 */
export function readPageLines(text: string, options: { columns?: boolean } = {}): PageLines {
  const seen = new Set<string>();
  const out: PageLines = { pages: [], invalid: [], header: false, lines: 0 };
  const lines = text.replace(/^﻿/, "").split(/\r\n|\r|\n/);
  let first = true;
  lines.forEach((raw, i) => {
    let line = raw.trim();
    if (!line) return;
    if (options.columns || line.includes("\t")) line = firstCell(line).trim();
    if (!line) return;
    out.lines++;
    const isFirst = first;
    first = false;
    if (isFirst && HEADERS.has(line.toLowerCase())) {
      out.header = true;
      return;
    }
    if (!isPageLine(line)) {
      out.invalid.push({ line: i + 1, text: line });
      return;
    }
    if (seen.has(line)) return;
    seen.add(line);
    out.pages.push(line);
  });
  return out;
}

/** Line numbers in words: "line 4", "lines 4, 9 and 12", "lines 4, 9, 12 and 30 more". */
export function lineNumbers(invalid: { line: number }[], shown = 3): string {
  const n = invalid.map((x) => count(x.line));
  if (n.length === 1) return `line ${n[0]}`;
  if (n.length <= shown) return `lines ${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
  return `lines ${n.slice(0, shown).join(", ")} and ${count(n.length - shown)} more`;
}

/** Whether a file is read by its first column (CSV, TSV). */
export const isTableFile = (name: string) => /\.(csv|tsv)$/i.test(name);

/** A sum of numbers in words: "1,204 pages". */
export const pagesText = (n: number) => `${count(n)} ${n === 1 ? "page" : "pages"}`;

// ---------------------------------------------------------------------------
// The API method's code
// ---------------------------------------------------------------------------

export type SnippetLang = "curl" | "javascript" | "python";

/** The code a site's script runs to send pages to this group (source "import" by default). */
export function apiSnippet(
  lang: SnippetLang,
  where: { origin: string; projectId: string; groupId: string },
): string {
  const url = `${where.origin.replace(/\/$/, "")}/api/projects/${where.projectId}/groups/${where.groupId}/pages`;
  switch (lang) {
    case "curl":
      return [
        `curl -X POST "${url}" \\`,
        `  -H "Authorization: Bearer $PRAGNATICS_KEY" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"pages": ["/blog/new-post"]}'`,
      ].join("\n");
    case "javascript":
      return [
        `await fetch("${url}", {`,
        `  method: "POST",`,
        `  headers: {`,
        `    Authorization: \`Bearer \${process.env.PRAGNATICS_KEY}\`,`,
        `    "Content-Type": "application/json",`,
        `  },`,
        `  body: JSON.stringify({ pages: ["/blog/new-post"] }),`,
        `});`,
      ].join("\n");
    case "python":
      return [
        "import os",
        "import requests",
        "",
        "requests.post(",
        `    "${url}",`,
        `    headers={"Authorization": f"Bearer {os.environ['PRAGNATICS_KEY']}"},`,
        `    json={"pages": ["/blog/new-post"]},`,
        ")",
      ].join("\n");
  }
}

// ---------------------------------------------------------------------------
// A saved group's listed pages (the "Pages added by hand" screen)
// ---------------------------------------------------------------------------

/** Pages a screen of the list shows at once. */
export const LIST_PAGE_SIZE = 50;

export interface ListedAnswer {
  total: number;
  pages: GroupPage[];
  more: boolean;
}

export const listedPagesApi = (
  projectId: string,
  groupId: string,
  q: { source: Source; search: string; offset: number },
) =>
  api<ListedAnswer>(
    `/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}/pages?${new URLSearchParams(
      {
        source: q.source,
        limit: String(LIST_PAGE_SIZE),
        offset: String(q.offset),
        ...(q.search.trim() ? { search: q.search.trim() } : {}),
      },
    )}`,
  );

/** The most a pasted or uploaded list sends in one call. */
export { MAX_PAGES };
