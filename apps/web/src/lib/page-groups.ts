// Page groups (/p/SLUG/groups and /p/SLUG/groups/GROUP_ID): the API's
// answers, their queries, and the pure rules the screens use (tested in
// page-groups.test.ts; the setup pop-up's own in group-setup.ts). A group is a named set of pages: listed pages and
// pages an include rule matches, less pages an exclude rule matches
// (the contract in docs/api.md,
// "Page groups").
//
//   GET    /api/projects/ID/groups?numbers=false        every group and its rules (fast)
//   GET    /api/projects/ID/groups                      the same with each group's numbers
//   POST   /api/projects/ID/groups              {name}  make one → {id, name}
//   PATCH  /api/projects/ID/groups/GROUP        {name}  rename
//   DELETE /api/projects/ID/groups/GROUP                delete
//   POST   /api/projects/ID/groups/GROUP/rules  {kind, value}
//   DELETE /api/projects/ID/groups/GROUP/rules?kind=&value=
//   GET    /api/projects/ID/groups/GROUP/pages?source=&search=&limit=&offset=
//   POST   /api/projects/ID/groups/GROUP/pages  {pages, source: "manual"}
//   DELETE /api/projects/ID/groups/GROUP/pages  {pages, source} or {source}
//   POST   /api/projects/ID/groups/preview      {rules, pages?, group?, unlist?}  nothing saved
//   GET    /api/projects/ID/sitemaps            the files Bing and Search Console know (404 without either)
//
// Breadcrumb groups are left out for alpha: nothing here mentions them.

import { queryOptions } from "@tanstack/react-query";
import { api } from "./api.ts";
import { LOCALE } from "./locale.ts";
import { queryClient } from "./query.ts";

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

export const INCLUDE_KINDS = ["starts_with", "ends_with", "contains"] as const;
export const EXCLUDE_KINDS = [
  "exclude_starts_with",
  "exclude_ends_with",
  "exclude_contains",
  "exclude_exact",
] as const;
export type IncludeKind = (typeof INCLUDE_KINDS)[number];
export type ExcludeKind = (typeof EXCLUDE_KINDS)[number];
export type RuleKind = IncludeKind | "sitemap" | ExcludeKind;

export interface GroupRule {
  kind: RuleKind;
  value: string;
  /** Sitemap rules only: custom refresh interval in hours (1 to 720; omitted = 24 hours). */
  refreshHours?: number;
}

/** What the counted numbers stand on: the connector, the 30 days, what is missing. */
export interface GroupsMeta {
  connector: { connectorId: string; name: string } | null;
  range: { start: string; end: string } | null;
  notes: string[];
}

export interface PageGroup {
  id: string;
  name: string;
  rules: GroupRule[];
  /** Listed pages by how they got in: {manual: 3, sitemap: 120}. */
  pages: Record<string, number>;
  /** Made by the site reader from breadcrumbs at this level; null for other groups. */
  breadcrumbLevel?: number | null;
  /** Every page in the group and its pageviews in the last 30 days; null when they can't be counted. */
  numbers?: { pages: number; pageviews30d: number | null } | null;
}

export interface GroupsAnswer {
  groups: PageGroup[];
  meta?: GroupsMeta;
}

/** A page in a group and how it got in: `manual`, `rule: starts_with /blog`… */
export interface GroupPage {
  page: string;
  how: string[];
  /** Last 30 days; null without an analytics connector. */
  pageviews?: number | null;
}

export interface Excluded {
  count: number;
  sample: GroupPage[];
}

export interface GroupPagesAnswer {
  group: { id: string; name: string };
  total: number;
  pageviews: number | null;
  pages: GroupPage[];
  more: boolean;
  excluded: Excluded;
  meta: GroupsMeta;
}

export interface PreviewAnswer {
  pages: number;
  pageviews: number | null;
  sample: GroupPage[];
  excluded: Excluded;
  invalid: { count: number; examples: string[] };
  /** Sitemap rules' files: read now when not read lately (docs/api.md, Page groups). */
  sitemaps?: SitemapFileState[];
  meta: GroupsMeta;
}

/**
 * One sitemap rule's file in a preview. `reading`: still being read (ask
 * again in a few seconds); `busy`: the site reader is reading the site (ask
 * again later); `failed`: it can't be read now (`note` says why).
 */
export interface SitemapFileState {
  file: string;
  state: "read" | "reading" | "busy" | "failed";
  pages: number;
  note: string | null;
  code?: "other_domain";
}

export interface AddPagesAnswer {
  added: number;
  alreadyThere: number;
  pages: number;
  invalid: { count: number; examples: string[] };
}

/** One sitemap file Bing or Search Console knows (GET …/sitemaps). */
export interface SitemapRow {
  path: string;
  bing: { listed: boolean; url: string | null; isIndex: boolean; urlCount: number | null } | null;
  google: { listed: boolean; url: string | null; isIndex: boolean; urls: number | null } | null;
}

export interface SitemapsAnswer {
  sitemaps: SitemapRow[];
}

/** One sitemap file the site reader has read with pages (GET …/site). */
export interface SiteSitemapFile {
  url: string;
  pages: number;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/groups`;
const groupPath = (projectId: string, groupId: string) =>
  `${base(projectId)}/${encodeURIComponent(groupId)}`;

/**
 * Every group and its rules, without numbers: quick to answer. The analytics
 * page shares it (the Groups tab, the chips).
 */
export const groupsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["groups", projectId],
    queryFn: (ctx) =>
      api<GroupsAnswer>(`${base(projectId)}?numbers=false`, { signal: ctx?.signal }),
    staleTime: 5 * 60_000,
  });

/** Each group's numbers by its ID, counted on the server (slower): the list and the editor fill them in. */
export interface GroupNumbers {
  numbers: Map<string, PageGroup["numbers"]>;
  meta?: GroupsMeta;
}

/** `source`: the analytics connector ID the pages are counted from (the page's Source); default the primary. */
export const groupNumbersQuery = (projectId: string, source?: string) =>
  queryOptions({
    queryKey: ["groups", projectId, "numbers", source ?? null],
    queryFn: async (ctx): Promise<GroupNumbers> => {
      const a = await api<GroupsAnswer>(
        source ? `${base(projectId)}?connector=${encodeURIComponent(source)}` : base(projectId),
        { signal: ctx?.signal },
      );
      return { numbers: new Map(a.groups.map((g) => [g.id, g.numbers ?? null])), meta: a.meta };
    },
    staleTime: 5 * 60_000,
  });

/**
 * The site reader's quiet note for the project, or null: a site that asks for
 * a long wait between requests (robots.txt Crawl-delay) has its pages read
 * slowly, so sitemap and breadcrumb groups fill in slowly (GET …/site, `note`).
 */
export const siteNoteQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["groups", projectId, "site"],
    queryFn: async (ctx) =>
      (
        await api<{ note?: string | null } | null>(
          `/projects/${encodeURIComponent(projectId)}/site`,
          { signal: ctx?.signal },
        )
      )?.note ?? null,
    staleTime: 5 * 60_000,
  });

/**
 * After any change to a group: the group answers and every analytics answer
 * of the project ask again, since group names and numbers are in them.
 */
export const refreshGroups = (projectId: string) =>
  queryClient.invalidateQueries({
    predicate: ({ queryKey: [kind, ...rest] }) =>
      ((kind === "groups" || kind === "stats") && rest[0] === projectId) ||
      (kind === "filter-values" && rest.includes(projectId)),
  });

/** Sitemap files the site reader has read cleanly (works without Bing or Search Console). */
export const siteSitemapsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["groups", projectId, "site-sitemaps"],
    queryFn: async (): Promise<SiteSitemapFile[]> => {
      try {
        const answer = await api<{ sitemaps?: SiteSitemapFile[] } | null>(
          `/projects/${encodeURIComponent(projectId)}/site`,
        );
        return Array.isArray(answer?.sitemaps) ? answer.sitemaps : [];
      } catch {
        return [];
      }
    },
    staleTime: 5 * 60_000,
  });

/** The sitemap files for a sitemap rule; null when the project has no Bing or Search Console. */
export const sitemapsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["sitemaps", projectId],
    queryFn: async () => {
      try {
        return await api<SitemapsAnswer>(`/projects/${encodeURIComponent(projectId)}/sitemaps`);
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      }
    },
    staleTime: 5 * 60_000,
  });

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/** The changes a person with write access makes. Each throws the API's message. */
export const groupApi = {
  create: (projectId: string, name: string) =>
    api<{ id: string; name: string }>(base(projectId), json("POST", { name })),
  rename: (projectId: string, groupId: string, name: string) =>
    api<{ ok: true }>(groupPath(projectId, groupId), json("PATCH", { name })),
  remove: (projectId: string, groupId: string) =>
    api<{ ok: true }>(groupPath(projectId, groupId), { method: "DELETE" }),
  addRule: (projectId: string, groupId: string, rule: GroupRule) =>
    api<GroupRule>(`${groupPath(projectId, groupId)}/rules`, json("POST", rule)),
  removeRule: (projectId: string, groupId: string, rule: GroupRule) =>
    api<{ ok: true }>(
      `${groupPath(projectId, groupId)}/rules?${new URLSearchParams({ kind: rule.kind, value: rule.value })}`,
      { method: "DELETE" },
    ),
  addPages: (projectId: string, groupId: string, pages: string[]) =>
    api<AddPagesAnswer>(
      `${groupPath(projectId, groupId)}/pages`,
      json("POST", { pages, source: "manual" }),
    ),
  /** Takes pages off the list, only their listing this way (a page a script also sent stays). */
  unlistPages: (projectId: string, groupId: string, pages: string[], source: string) =>
    api<{ removed: number }>(
      `${groupPath(projectId, groupId)}/pages`,
      json("DELETE", { pages, source }),
    ),
  /** Takes every page listed this way off the list. */
  unlistSource: (projectId: string, groupId: string, source: string) =>
    api<{ removed: number }>(`${groupPath(projectId, groupId)}/pages`, json("DELETE", { source })),
  /** Forces an immediate re-read of one sitemap file (updates saved groups too). */
  reloadSitemap: (projectId: string, file: string) =>
    api<{ sitemaps: SitemapFileState[] }>(
      `${base(projectId)}/sitemaps/reload`,
      json("POST", { file }),
    ),
};

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

/** A rule's test in words, without its value: "Starts with". */
export const RULE_TEST: Record<RuleKind, string> = {
  starts_with: "Starts with",
  ends_with: "Ends with",
  contains: "Contains",
  sitemap: "In sitemap",
  exclude_starts_with: "Starts with",
  exclude_ends_with: "Ends with",
  exclude_contains: "Contains",
  exclude_exact: "Is exactly",
};

export const isExclude = (kind: string): kind is ExcludeKind =>
  (EXCLUDE_KINDS as readonly string[]).includes(kind);
export const isRuleKind = (kind: string): kind is RuleKind =>
  kind === "sitemap" || (INCLUDE_KINDS as readonly string[]).includes(kind) || isExclude(kind);

/**
 * A sitemap file as people read it, escapes decoded: `caf%C3%A9.xml` is
 * `café.xml`. Only for showing: values stay encoded everywhere else (rules,
 * previews, the picker's choice). Escapes that aren't text (`%2F`, a broken
 * one) stay as they are.
 */
export function sitemapShown(value: string): string {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

/** A rule's value as shown: a sitemap file decoded (sitemapShown), others as stored. */
export const ruleValueShown = (rule: GroupRule) =>
  rule.kind === "sitemap" ? sitemapShown(rule.value) : rule.value;

/** A rule in words: "Starts with /blog", "In sitemap blog.xml", "Leaves out: is exactly /old". */
export function ruleText(rule: GroupRule): string {
  const test = RULE_TEST[rule.kind] ?? rule.kind;
  if (isExclude(rule.kind)) return `Leaves out: ${test.toLowerCase()} ${rule.value}`;
  return `${test} ${ruleValueShown(rule)}`;
}

/** How listed pages got in, for counts: "3 added by hand". Breadcrumbs have breadcrumbText. */
const LISTED: Record<string, [one: string, many: string]> = {
  manual: ["added by hand", "added by hand"],
  import: ["imported", "imported"],
  sitemap: ["from a sitemap", "from sitemaps"],
  redirect: ["moved URL", "moved URLs"],
};

/** Listed pages by how they got in: ["3 added by hand", "120 from sitemaps"]. */
export function listedParts(pages: Record<string, number>): string[] {
  const out: string[] = [];
  for (const [source, words] of Object.entries(LISTED)) {
    const n = pages[source] ?? 0;
    if (n > 0) out.push(`${count(n)} ${n === 1 ? words[0] : words[1]}`);
  }
  return out;
}

/**
 * Pages the site reader lists from breadcrumbs: "From breadcrumbs, level 2"
 * for a group it made at a level, else "From breadcrumbs" (another group
 * with a breadcrumb's name). Null when there are none. Not editable for alpha.
 */
export function breadcrumbText(group: Pick<PageGroup, "pages" | "breadcrumbLevel">) {
  const level = group.breadcrumbLevel ?? null;
  if (level === null && !(group.pages.breadcrumb ?? 0)) return null;
  return level === null ? "From breadcrumbs" : `From breadcrumbs, level ${level}`;
}

/** At most this many rules are named in a summary; the rest are "+ N more". */
export const SUMMARY_RULES = 3;

/**
 * How pages get into a group, in one line: breadcrumbs, include rules,
 * sitemap rules, listed pages by source, then the exclude rules. "Starts
 * with /blog · 2 added by hand · Leaves out: starts with /blog/old", "From
 * breadcrumbs, level 2: 120 pages". With nothing: "No rules or pages yet".
 */
export function groupSummary(
  group: Pick<PageGroup, "rules" | "pages" | "breadcrumbLevel">,
): string {
  const order = (k: string) => (isExclude(k) ? 2 : k === "sitemap" ? 1 : 0);
  const rules = [...group.rules]
    .filter((r) => isRuleKind(r.kind))
    .sort((a, b) => order(a.kind) - order(b.kind));
  const includes = rules.filter((r) => !isExclude(r.kind));
  const excludes = rules.filter((r) => isExclude(r.kind));
  const named = (list: GroupRule[], text: (r: GroupRule) => string) => {
    const shown = list.slice(0, SUMMARY_RULES).map(text);
    const more = list.length - shown.length;
    return more > 0 ? [...shown, `+ ${count(more)} more`] : shown;
  };
  const crumbs = breadcrumbText(group);
  const fromCrumbs = group.pages.breadcrumb ?? 0;
  const parts = [
    ...(crumbs ? [`${crumbs}: ${count(fromCrumbs)} ${fromCrumbs === 1 ? "page" : "pages"}`] : []),
    ...named(includes, ruleText),
    ...listedParts(group.pages),
    ...(excludes.length
      ? [
          `Leaves out: ${named(excludes, (r) => `${RULE_TEST[r.kind].toLowerCase()} ${r.value}`).join(", ")}`,
        ]
      : []),
  ];
  return parts.length ? parts.join(" · ") : "No rules or pages yet";
}

/** How listed pages got in, as a rule line says it (no counts). */
const LISTED_WORDS: Record<string, string> = {
  manual: "Added by hand",
  import: "Imported",
  sitemap: "From sitemaps",
  redirect: "Moved URLs",
};

/**
 * The group page's line under its name: only its rules in words, no
 * counts (the page count is the first chip; groupSummary, with the counts,
 * is the line's tooltip). Breadcrumbs, include rules, then the exclude
 * rules; listed pages by how they got in only when there is no rule.
 * "In sitemap blog.xml · Leaves out: starts with /blog/old".
 */
export function groupRuleLine(
  group: Pick<PageGroup, "rules" | "pages" | "breadcrumbLevel">,
): string {
  const rules = group.rules.filter((r) => isRuleKind(r.kind));
  const includes = rules
    .filter((r) => !isExclude(r.kind))
    .sort((a, b) => (a.kind === "sitemap" ? 1 : 0) - (b.kind === "sitemap" ? 1 : 0));
  const excludes = rules.filter((r) => isExclude(r.kind));
  const named = (list: GroupRule[], text: (r: GroupRule) => string) => {
    const shown = list.slice(0, SUMMARY_RULES).map(text);
    const more = list.length - shown.length;
    return more > 0 ? [...shown, `+ ${count(more)} more`] : shown;
  };
  const crumbs = breadcrumbText(group);
  const listed =
    crumbs || includes.length
      ? []
      : Object.entries(LISTED_WORDS)
          .filter(([source]) => (group.pages[source] ?? 0) > 0)
          .map(([, words]) => words);
  const parts = [
    ...(crumbs ? [crumbs] : []),
    ...named(includes, ruleText),
    ...listed,
    ...(excludes.length
      ? [
          `Leaves out: ${named(excludes, (r) => `${RULE_TEST[r.kind].toLowerCase()} ${r.value}`).join(", ")}`,
        ]
      : []),
  ];
  return parts.length ? parts.join(" · ") : "No rules or pages yet";
}

/** A `how` from the API in words: "rule: starts_with /blog" → "Starts with /blog". */
export function howText(how: string): string {
  const rule = /^rule: (\S+) (.*)$/.exec(how);
  if (rule) {
    const [, kind = "", value = ""] = rule;
    return isRuleKind(kind) ? ruleText({ kind, value }) : how;
  }
  switch (how) {
    case "manual":
      return "Added by hand";
    case "import":
      return "Imported";
    case "sitemap":
      return "From a sitemap";
    case "redirect":
      return "Moved URL";
    case "breadcrumb":
      return "From breadcrumbs";
    default:
      // "listed" in a preview.
      return "Listed";
  }
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

const counter = new Intl.NumberFormat(LOCALE);
export const count = (n: number) => counter.format(n);
/** Pageviews, or "—" when they can't be counted. */
export const views = (n: number | null | undefined) =>
  n === null || n === undefined ? "—" : counter.format(n);
/** "1 pageview", "396 pageviews", "— pageviews" when they can't be counted. */
export const viewsText = (n: number | null | undefined) =>
  `${views(n)} ${n === 1 ? "pageview" : "pageviews"}`;

/** "1–50 of 431" for a screen of pages. */
export function pageRange(offset: number, shown: number, total: number): string {
  if (total === 0 || shown === 0) return `0 of ${count(total)}`;
  return `${count(offset + 1)}–${count(offset + shown)} of ${count(total)}`;
}

// ---------------------------------------------------------------------------
// Rules being typed
// ---------------------------------------------------------------------------

export const sameRule = (a: GroupRule, b: GroupRule) => a.kind === b.kind && a.value === b.value;

/** A rule as typed, ready to add; an error when it can't be. */
export function typedRule(kind: RuleKind, value: string): { rule?: GroupRule; error?: string } {
  const v = value.trim();
  if (!v) return {};
  if (v.length > 2000) return { error: "A rule can be at most 2,000 characters." };
  if (kind === "exclude_exact" && !v.startsWith("/") && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v))
    return { error: "Give a page's path (/about) or its full URL." };
  return { rule: { kind, value: v } };
}

/** The value box's example for each rule. */
export const RULE_PLACEHOLDER: Record<Exclude<RuleKind, "sitemap">, string> = {
  starts_with: "/blog",
  ends_with: ".html",
  contains: "guide",
  exclude_starts_with: "/blog/drafts",
  exclude_ends_with: "/amp",
  exclude_contains: "preview",
  exclude_exact: "/blog/old-post",
};

// ---------------------------------------------------------------------------
// Sitemaps
// ---------------------------------------------------------------------------

/** Sitemap auto-update bounds in hours: 1 hour to 30 days, default 1 day (24 hours). */
export const MIN_SITEMAP_REFRESH_HOURS = 1;
export const DEFAULT_SITEMAP_REFRESH_HOURS = 24;
export const MAX_SITEMAP_REFRESH_HOURS = 720;

export const SITEMAP_REFRESH_PRESETS: readonly { hours: number; label: string }[] = [
  { hours: 1, label: "Every hour" },
  { hours: 6, label: "Every 6 hours" },
  { hours: 12, label: "Every 12 hours" },
  { hours: 24, label: "Every day" },
  { hours: 72, label: "Every 3 days" },
  { hours: 168, label: "Every week" },
];

/** Plain phrase for a sitemap's refresh interval: "every day", "every hour", "every 6 hours", "every week". */
export function refreshLabel(hours?: number | null): string {
  const h = hours ?? DEFAULT_SITEMAP_REFRESH_HOURS;
  if (h === 1) return "every hour";
  if (h === 24) return "every day";
  if (h === 168) return "every week";
  if (h % 24 === 0) return `every ${h / 24} days`;
  return `every ${h} hours`;
}

/** Splits an hour count into a number + unit for the custom interval fields. */
export function splitRefreshHours(hours?: number | null): {
  amount: number;
  unit: "hours" | "days";
} {
  const h = hours ?? DEFAULT_SITEMAP_REFRESH_HOURS;
  if (h >= 24 && h % 24 === 0) return { amount: h / 24, unit: "days" };
  return { amount: h, unit: "hours" };
}

/** Parses a custom interval number + unit into hours (1..720), or an error string. */
export function parseCustomRefresh(
  amountText: string,
  unit: "hours" | "days",
): { hours?: number; error?: string } {
  const t = amountText.trim();
  if (!/^\d+$/.test(t)) return { error: "Enter a whole number." };
  const n = Number(t);
  const hours = unit === "days" ? n * 24 : n;
  if (hours < MIN_SITEMAP_REFRESH_HOURS) return { error: "Minimum is 1 hour." };
  if (hours > MAX_SITEMAP_REFRESH_HOURS) return { error: "Maximum is 30 days (720 hours)." };
  return { hours };
}

/** Matches bareHost in @pragnatics/site-reader: lowercase, no scheme/path/port/www. */
const bareHost = (host: string) =>
  host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "")
    .replace(/^www\./, "");

/** Canonical comparison key for a sitemap value (path or full URL, any spelling). */
export function sitemapKey(value: string): string {
  const text = sitemapShown(value.trim()).replace(/#.*$/s, "");
  if (/^https?:\/\//i.test(text)) {
    try {
      const u = new URL(text);
      u.hash = "";
      return sitemapShown(u.toString());
    } catch {
      return text;
    }
  }
  return text.replace(/^\/+/, "");
}

/** A full URL's path without leading slash when it sits on the project's primary host. */
function primaryPathOf(value: string, primary: string | null): string | null {
  if (!primary || !/^https?:\/\//i.test(value.trim())) return null;
  try {
    const u = new URL(value.trim());
    if (bareHost(u.host) !== primary) return null;
    return sitemapShown(`${u.pathname}${u.search}`).replace(/^\/+/, "");
  } catch {
    return null;
  }
}

export interface TypedSitemap {
  /** Valid sitemap rule value ready for preview and saving (`/blog.xml` or `https://example.com/blog.xml`). */
  value?: string;
  /** Hostname of a full URL, or null for a site-relative path. */
  host?: string | null;
  /** True for a path, or a full URL on one of the project's domains; false for another domain. */
  sameDomain?: boolean;
  /** Validation message when the typed text isn't a usable sitemap URL or path. */
  error?: string;
}

/** Looks like `example.com/sitemap.xml` (a host with a TLD and a slash, missing `https://`). */
const HOST_PATH = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?\//i;

/**
 * Parses a manually entered sitemap URL or path.
 * Accepts full http(s) URLs (`https://example.com/sitemap.xml`), domain+path
 * without scheme (`example.com/sitemap.xml` → `https://example.com/sitemap.xml`),
 * or site-relative paths (`/sitemap.xml`, `sitemaps/blog.xml`).
 */
export function typedSitemap(raw: string, hostnames: readonly string[]): TypedSitemap {
  const trimmed = raw.trim().replace(/#.*$/s, "");
  if (!trimmed) return {};
  if (trimmed.length > 2000) return { error: "A sitemap URL can be at most 2,000 characters." };
  if (/\s/.test(trimmed)) return { error: "Enter a sitemap URL or path with no spaces." };
  if (trimmed.startsWith("//"))
    return { error: "Include https:// in a full URL, or start a path with /." };
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !/^https?:\/\//i.test(trimmed))
    return { error: "Use an http:// or https:// URL, or a path like /sitemap.xml." };

  const siteHosts = new Set(hostnames.map(bareHost));
  const isFull = /^https?:\/\//i.test(trimmed);
  const asUrl = isFull
    ? trimmed
    : !trimmed.startsWith("/") && HOST_PATH.test(trimmed)
      ? `https://${trimmed}`
      : null;

  if (asUrl) {
    let parsed: URL;
    try {
      parsed = new URL(asUrl);
    } catch {
      return { error: "Enter a valid sitemap URL (for example https://example.com/sitemap.xml)." };
    }
    if (!parsed.hostname.includes("."))
      return { error: "Enter a full domain (for example https://example.com/sitemap.xml)." };
    if (parsed.pathname === "/" && !parsed.search)
      return { error: "Include the sitemap file path (for example /sitemap.xml)." };
    parsed.hash = "";
    const host = parsed.hostname.toLowerCase();
    return {
      value: parsed.toString(),
      host,
      sameDomain: siteHosts.has(bareHost(host)),
    };
  }

  const cleanPath = trimmed.replace(/^\/+/, "");
  if (!cleanPath) return { error: "Include the sitemap file path (for example /sitemap.xml)." };
  return { value: `/${cleanPath}`, host: null, sameDomain: true };
}

export interface SitemapOption {
  /** What the rule takes: the file's path (`/blog.xml`), or full URL on another project domain. */
  path: string;
  /** URLs Google, Bing or the site reader counted in it; null when none did. */
  urls: number | null;
  /** An index of other sitemaps: a rule on it takes the pages of all its files. */
  isIndex: boolean;
}

/** What the picker says beside a file: `index · 80 URLs`, `40 URLs`, or `already added`. */
export function sitemapLabel(option: SitemapOption, used: boolean) {
  if (used) return "already added";
  const urls =
    option.urls !== null ? `${count(option.urls)} ${option.urls === 1 ? "URL" : "URLs"}` : "";
  return option.isIndex ? (urls ? `index · ${urls}` : "index") : urls;
}

/**
 * The sitemap files to pick from, index files last. Merges Search Console /
 * Bing sitemaps with any extra files the site reader found from robots.txt.
 */
export function sitemapOptions(
  answer: SitemapsAnswer | null | undefined,
  siteFiles?: readonly SiteSitemapFile[] | null,
  hostnames?: readonly string[],
): SitemapOption[] {
  const seen = new Set<string>();
  const out: SitemapOption[] = [];
  for (const s of answer?.sitemaps ?? []) {
    out.push({
      path: s.path,
      urls: s.google?.urls ?? s.bing?.urlCount ?? null,
      isIndex: s.google?.isIndex === true || s.bing?.isIndex === true,
    });
    seen.add(sitemapKey(s.path));
    if (s.google?.url) seen.add(sitemapKey(s.google.url));
    if (s.bing?.url) seen.add(sitemapKey(s.bing.url));
  }
  const primary = hostnames?.[0] ? bareHost(hostnames[0]) : null;
  for (const f of siteFiles ?? []) {
    let path = f.url;
    try {
      const u = new URL(f.url);
      if (!primary || bareHost(u.host) === primary) path = `${u.pathname}${u.search}`;
    } catch {
      continue;
    }
    const key = sitemapKey(path);
    const fullKey = sitemapKey(f.url);
    if (seen.has(key) || seen.has(fullKey)) continue;
    seen.add(key);
    seen.add(fullKey);
    out.push({ path, urls: f.pages, isIndex: false });
  }
  return out.sort((a, b) => Number(a.isIndex) - Number(b.isIndex) || a.path.localeCompare(b.path));
}

/**
 * Whether a sitemap rule's stored value (`blog.xml`, `caf%C3%A9.xml`, or a
 * full URL) names this file, in any spelling.
 */
export function sitemapTaken(
  rules: GroupRule[],
  path: string,
  hostnames?: readonly string[],
): boolean {
  const target = sitemapKey(path);
  const primary = hostnames?.[0] ? bareHost(hostnames[0]) : null;
  const targetPrimary = primaryPathOf(path, primary);
  return rules.some((r) => {
    if (r.kind !== "sitemap") return false;
    const key = sitemapKey(r.value);
    if (key === target) return true;
    const rulePrimary = primaryPathOf(r.value, primary);
    return (
      (targetPrimary !== null && key === targetPrimary) ||
      (rulePrimary !== null && rulePrimary === target)
    );
  });
}

// ---------------------------------------------------------------------------
// Long lists
// ---------------------------------------------------------------------------

/** At most this many pages in one call (the API's limit): longer lists go in several. */
export const MAX_PAGES = 10_000;

/** A long list in calls of at most `size`. */
export function inBatches<T>(list: T[], size = MAX_PAGES): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Groups by ID (the analytics page's chips and pickers)
// ---------------------------------------------------------------------------

/**
 * A group filter value as shown: the group's name for its ID, the name
 * itself for an old link by name, else the value as it is.
 */
export function groupName(groups: Pick<PageGroup, "id" | "name">[] | undefined, value: string) {
  const g = groups?.find((x) => x.id === value || x.name === value);
  if (g) return g.name;
  // No group has it (renamed or deleted since the link was made): say so.
  return groups ? `Unknown group "${value}"` : value;
}

/**
 * A note for group filter values no group has as its ID or name (an old
 * link to a group renamed or deleted since), or null. Names aren't kept
 * after a rename, so the filter matches no pages; the note says that.
 */
export function unknownGroupsNote(
  groups: Pick<PageGroup, "id" | "name">[] | undefined,
  values: string[],
): string | null {
  if (!groups) return null;
  const unknown = values.filter((v) => !groups.some((g) => g.id === v || g.name === v));
  if (!unknown.length) return null;
  const names = unknown.map((v) => `"${v}"`).join(", ");
  const one = unknown.length === 1;
  // Some values are groups: the filter still shows their pages.
  if (unknown.length < values.length)
    return `No page ${one ? "group" : "groups"} named ${names}, so ${one ? "that value matches" : "those values match"} no pages; the filter shows the pages of the other groups picked. ${one ? "It" : "They"} may have been renamed or deleted: take ${one ? "it" : "them"} off the filter and pick the group again.`;
  return `No page ${one ? "group" : "groups"} named ${names}, so the filter matches no pages. ${one ? "It" : "They"} may have been renamed or deleted: remove the filter and pick the group again.`;
}

/** A group filter value as an ID when a group has that ID or name (old links by name); else as it is. */
export function groupId(groups: Pick<PageGroup, "id" | "name">[] | undefined, value: string) {
  if (!groups || groups.some((g) => g.id === value)) return value;
  return groups.find((g) => g.name === value)?.id ?? value;
}

/** A new group's name: 1 to 200 characters, and not like a group ID (links take IDs and names). */
export function nameError(name: string): string | null {
  const t = name.trim();
  if (!t) return "Give the group a name.";
  if (t.length > 200) return "A group name can be at most 200 characters.";
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t))
    return "A group name can't look like a group ID. Pick another name.";
  return null;
}
