// Pragnatics filters as GA4's dimension filter: pages, channels, groups, text matches and page views only.
import { canonicalPath } from "@pragnatics/core";
import { GA4_CHANNEL_GROUPS, GA4_OTHER, PRAGNATICS_CHANNELS } from "../ga4-channels.ts";
import type { RangeFilter } from "./ask.ts";
import { ANY_TAIL, INDEX_END, INDEX_TAIL, pageKeyPattern, regexParts } from "./page-pattern.ts";

// ---------------------------------------------------------------------------
// Pragnatics filters as GA4's dimension filter
// ---------------------------------------------------------------------------

/** The GA4 dimension of each filter field the totals days store. */
export const GA4_FILTER_DIMENSIONS: Record<string, string> = {
  page: "pagePath",
  group: "pagePath",
  entry_page: "landingPage",
  channel: "sessionDefaultChannelGroup",
  utm_source: "sessionSource",
  utm_medium: "sessionMedium",
  utm_campaign: "sessionCampaignName",
  country: "countryId",
  region: "region",
  city: "city",
  device: "deviceCategory",
  browser: "browser",
  os: "operatingSystem",
  event: "eventName",
};

/** GA4's automatic events: not Pragnatics events (as the sync leaves them out). */
const AUTOMATIC_EVENTS = ["page_view", "session_start", "first_visit", "user_engagement"];

export type Expr = Record<string, unknown>;
/** A filter expression, or one that is always (true) or never (false) met. */
export type Node = Expr | boolean;

export const and_ = (parts: Node[]): Node => {
  if (parts.includes(false)) return false;
  const kept = parts.filter((p): p is Expr => p !== true);
  if (!kept.length) return true;
  return kept.length === 1 ? (kept[0] as Expr) : { andGroup: { expressions: kept } };
};
export const or_ = (parts: Node[]): Node => {
  if (parts.includes(true)) return true;
  const kept = parts.filter((p): p is Expr => p !== false);
  if (!kept.length) return false;
  return kept.length === 1 ? (kept[0] as Expr) : { orGroup: { expressions: kept } };
};
export const not_ = (n: Node): Node => (typeof n === "boolean" ? !n : { notExpression: n });

const string_ = (fieldName: string, matchType: string, value: string, caseSensitive = true) => ({
  filter: { fieldName, stringFilter: { matchType, value, caseSensitive } },
});
export const inList_ = (fieldName: string, values: string[], caseSensitive = true): Node =>
  values.length ? { filter: { fieldName, inListFilter: { values, caseSensitive } } } : false;

const MATCH: Record<string, string> = {
  is: "EXACT",
  starts_with: "BEGINS_WITH",
  ends_with: "ENDS_WITH",
  contains: "CONTAINS",
};

/** Page key tests ([op, key], any of them) as one GA4 page path filter. */
function pageTest(dimension: string, tests: [string, string][], rules: PageRules): Node | string {
  const { caseSensitive } = rules;
  // A page on another hostname (`docs.example.com/help`) can't be matched with
  // GA4's page path.
  for (const [, k] of tests)
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?\//i.test(k))
      return "page keys with a hostname (a site with several hostnames) can't be asked of GA4 yet";
  // Page keys write a path one way (/café), while GA4 may give it in any
  // spelling (/caf%C3%A9, /caf%c3%a9): each pattern takes every one.
  // A path ending in /index.html is its core and that end; any other path is
  // its core and trailing slashes. A page listed exactly whose key can't end
  // in an index end (`whole`: most pages of a group) is one pattern for both;
  // other tests (`parts`) need the two apart.
  const whole: string[] = [];
  const parts: string[] = [];
  for (const [op, k] of tests) {
    // Keys are lowercase when the connector lowercases paths: a value with
    // capitals matches none.
    if (!caseSensitive && canonicalPath(k, true) !== canonicalPath(k)) continue;
    const p = pageKeyPattern(op, k, !caseSensitive);
    if (p === null) continue;
    (op === "is" && !INDEX_END.test(k) ? whole : parts).push(p);
  }
  if (!whole.length && !parts.length) return false;
  const re = (value: string) => string_(dimension, "FULL_REGEXP", value, caseSensitive);
  const any: Node[] = [];
  const wholeParts = regexParts(whole, ANY_TAIL);
  if (typeof wholeParts === "string") return wholeParts;
  for (const p of wholeParts) any.push(re(`${p}${ANY_TAIL}`));
  if (parts.length) {
    const split = regexParts(parts, INDEX_TAIL);
    if (typeof split === "string") return split;
    any.push(
      or_(split.map((p) => re(`${p}${INDEX_TAIL}`))),
      and_([not_(re(`.*${INDEX_TAIL}`)), or_(split.map((p) => re(`${p}/*`)))]),
    );
  }
  const path = or_(any);
  // Page keys that are paths are pages on the site's main hostnames (both
  // with and without www.); other hostnames' pages have keys of their own.
  return rules.hosts ? and_([path, inList_("hostName", rules.hosts, false)]) : path;
}

/** The FULL_REGEXP expressions of a filter: how many, and their characters together. */
export function regexSize(expr: unknown): { expressions: number; chars: number } {
  const out = { expressions: 0, chars: 0 };
  const walk = (e: unknown) => {
    if (!e || typeof e !== "object") return;
    const x = e as Record<string, unknown>;
    const string = (x.filter as { stringFilter?: { matchType: string; value: string } })
      ?.stringFilter;
    if (string?.matchType === "FULL_REGEXP") {
      out.expressions++;
      out.chars += string.value.length;
    }
    for (const v of Object.values(x)) {
      if (Array.isArray(v)) v.forEach(walk);
      else walk(v);
    }
  };
  walk(expr);
  return out;
}

/** GA4 channel groups of each Pragnatics channel. */
const GROUPS_OF = new Map<string, string[]>(
  PRAGNATICS_CHANNELS.map((c) => [
    c,
    Object.entries(GA4_CHANNEL_GROUPS)
      .filter(([, to]) => to === c)
      .map(([g]) => g),
  ]),
);

/** A Pragnatics channel (not Referral) as GA4 channel groups. */
function channelTest(channel: string): Node {
  const dim = GA4_FILTER_DIMENSIONS.channel as string;
  const groups = GROUPS_OF.get(channel);
  return groups ? inList_(dim, groups, false) : inList_(dim, [channel]);
}

const textMatch = (op: string, value: string, wanted: string) =>
  op === "is"
    ? value === wanted
    : op === "starts_with"
      ? value.startsWith(wanted)
      : op === "ends_with"
        ? value.endsWith(wanted)
        : value.includes(wanted);

/** A group's listed page keys and rules as page key tests. */
export interface GroupTests {
  pages: string[];
  rules: { test: string; value: string; exclude: boolean }[];
}
/** Each filter value's group (resolveGroupRefs: an ID, else an exact name). */
export type Groups = Map<string, GroupTests>;

/** The connector's page rules that decide how page keys are built. */
export interface PageRules {
  caseSensitive: boolean;
  queryAllowlist: string[];
  /** /page and /page/ are one page (the patterns here assume it). */
  mergeSlashes: boolean;
  /** GA4 hostnames whose pages have plain path keys; null: every hostname. */
  hosts: string[] | null;
}

/** Page keys keep a trailing slash: GA4's filter can't tell /page from /page/ the same way. */
const SLASH_KEYS =
  "page keys keep trailing slashes (the site's page rules), so GA4 can't be asked about pages exactly";

/**
 * Page keys keep the allowlisted query parameters on raw (BigQuery) days
 * (`/product?id=1`), while GA4's page path never has a query string: so with
 * an allowlist, which pages a page test takes depends on query parameters GA4
 * cannot be asked about.
 */
const QUERY_KEYS =
  "page keys keep query parameters (the connector's query allowlist), and GA4's page path has none";

/** One Pragnatics filter as a GA4 filter expression, or why it cannot be one. */
export function filterNode(f: RangeFilter, rules: PageRules, groups: Groups): Node | string {
  const dim = GA4_FILTER_DIMENSIONS[f.field];
  if (!dim) return `GA4 cannot be asked with a ${f.field} filter`;
  // The empty value (no value, a list's "(none)" or "Unknown" row): the
  // stored rows are what GA4 gave as empty text, and GA4's filter has no
  // test that is sure to take exactly those, so it is not asked.
  if (f.values.includes(""))
    return `GA4 cannot be asked for rows with no ${f.field.replaceAll("_", " ")}`;
  const op = f.op ?? "is";
  let test: Node | string;
  if (
    (f.field === "page" || f.field === "entry_page" || f.field === "group") &&
    !rules.mergeSlashes
  )
    return SLASH_KEYS;
  if (f.field === "page" || f.field === "entry_page") {
    if (rules.queryAllowlist.length) return QUERY_KEYS;
    // A value is also read as page keys write paths, as the stats layer reads
    // it (matchValue): `is /99 nights` is the key `/99%20nights`.
    test = pageTest(
      dim,
      [...new Set(f.values.flatMap((v) => [v, canonicalPath(v)]))].map((v): [string, string] => [
        op,
        v,
      ]),
      rules,
    );
  } else if (f.field === "group") {
    // Each group's listed pages and include rules, less the pages its exclude
    // rules match (@pragnatics/db page-groups.ts). Groups without exclude rules
    // are one test together.
    const asked = [...new Set(f.values.map((ref) => groups.get(ref)).filter((g) => !!g))];
    const includes = (g: GroupTests) => [
      ...g.pages.map((k): [string, string] => ["is", k]),
      ...g.rules.filter((r) => !r.exclude).map((r): [string, string] => [r.test, r.value]),
    ];
    // A group without pages or rules takes no page, query string or not.
    if (asked.some((g) => includes(g).length) && rules.queryAllowlist.length) return QUERY_KEYS;
    const plain = asked.filter((g) => !g.rules.some((r) => r.exclude));
    const parts: (Node | string)[] = [pageTest(dim, plain.flatMap(includes), rules)];
    for (const g of asked.filter((x) => !plain.includes(x))) {
      const take = pageTest(dim, includes(g), rules);
      const drop = pageTest(
        dim,
        g.rules.filter((r) => r.exclude).map((r): [string, string] => [r.test, r.value]),
        rules,
      );
      if (typeof take === "string") return take;
      if (typeof drop === "string") return drop;
      parts.push(and_([take, not_(drop)]));
    }
    const failed = parts.find((p): p is string => typeof p === "string");
    if (failed) return failed;
    test = or_(parts as Node[]);
  } else if (f.field === "channel") {
    // The values the sync stores (ga4-channels.ts): Pragnatics' channels, and
    // GA4's empty and (other) rows as they are. The test runs on them as the
    // stats layer runs it; GA4 is then asked for the GA4 groups of the
    // channels that pass. Empty and (other) are not groups a user is in, so
    // a test they pass cannot be asked. Referral is every GA4 group that is
    // not another channel, but not GA4's empty value (stored apart): GA4's
    // filter has no way to leave out only the empty value, so it is not asked.
    const stored = [...PRAGNATICS_CHANNELS, "", GA4_OTHER];
    const pass = stored.filter((c) => f.values.some((v) => textMatch(op, c, v)));
    if (pass.includes("") || pass.includes(GA4_OTHER))
      return "GA4 cannot be asked for its empty or (other) channel rows";
    if (pass.includes("Referral"))
      return "GA4 cannot be asked for Referral: it is every other GA4 channel group except GA4's empty value, which GA4's filter cannot leave out on its own";
    test = or_(pass.map(channelTest));
  } else if (op === "is") test = inList_(dim, f.values);
  else test = or_(f.values.map((v) => string_(dim, MATCH[op] as string, v)));
  if (typeof test === "string") return test;
  // Raw days read `not event X` as visits with no X event at all; GA4's
  // filter can only keep the other events, which is a different count.
  if (f.field === "event" && f.not)
    return "GA4 cannot be asked for visits without an event: its filter can only keep other events";
  const out = f.not ? not_(test) : test;
  // Events are custom actions only: automatic events never count.
  return f.field === "event" ? and_([out, not_(inList_(dim, AUTOMATIC_EVENTS))]) : out;
}

/** GA4's page_view events: what raw days count a page's visitors and visits from. */
export const PAGE_VIEWS: Expr = string_("eventName", "EXACT", "page_view");

/** A filter for page_view events only: added to a top-level andGroup, else ANDed. */
export function withPageViews(filter: Node): Node {
  if (typeof filter === "object" && filter.andGroup) {
    const { expressions } = filter.andGroup as { expressions: Expr[] };
    return { andGroup: { expressions: [...expressions, PAGE_VIEWS] } };
  }
  return and_([filter, PAGE_VIEWS]);
}
