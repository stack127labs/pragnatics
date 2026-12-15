// GA4's own visitors for an exact range of its days. Visitors cannot be added up across days, so for a range that
// is not one day, ISO week or month Pragnatics asks GA4 itself: one small
// report (no dimension, activeUsers, or totalUsers for events, as the daily
// breakdowns use) with the question's filters as GA4's dimension filter.
// The same report asks `sessions`: the visits that had a matching page (or
// event), each once, which the stored rows of several pages (or events)
// cannot add up either. With a page or page group filter both count only
// page_view events (PAGE_VIEWS), as raw days count visitors and visits from
// pageviews.
//
// - Answers are kept in totals_range_visitors, by connector, range and
//   question (a hash of the filter and metric sent).
// - Fresh: an answer whose every day was final when read (older than GA4's
//   48 hours of changes: the same rule as totals_day_state.final) is kept for
//   good; any other answer is used only while it was read after the daily
//   job (sync_state ga4_daily, every recent day) and after the latest write
//   of each of its days that could still change then (totals_days.read_at:
//   the daily job, and the today job's yesterday and today in the
//   property's time zone, every 15 minutes): freshAnswer.
// - The sync asks the presets the app and the MCP offer ahead, after each
//   daily job, and the presets that hold yesterday or today after each today
//   job (askRangeVisitorsAhead). Other ranges and filters are asked when
//   someone reads them, with a short timeout (ga4RangeVisitors).
// - Chart steps (ga4RangeVisitors().steps): every day, ISO week or month of a
//   chart in one report with GA4's time dimension (date, isoYearIsoWeek,
//   yearMonth), the edge steps cut to the range's days as GA4 cuts them. Each
//   step is kept as the answer for its days, so it is the same row a range
//   of those days would keep.
// - Quota: range asks stop while half or less of any GA4 token budget of the
//   property is left (daily, hourly, hourly per Google project), so they can
//   never use the half the sync needs; the sync's own client stops at 10%.
// - When GA4 cannot answer (timeout, no key, refused key, quota, a filter GA4
//   cannot express, a question GA4 does not accept: HTTP 400), the caller
//   gets the reason and keeps the range from the stored days. An answer kept
//   earlier that is no longer fresh never stands in: GA4 may have changed
//   those days since, so it is not exact any more. Nothing here throws.
// - Except a page group's long ranges (LONG_RANGE_DAYS or more) and its ISO
//   week and month chart steps: an answer counted within LONG_KEPT_MS stands
//   in, as GA4's count at that time (`countedAt`), when today's data has
//   moved on since: the same question (the group's rules, its key) and the
//   same days (a new project day is a new range, never this answer).
// - A read waits at most its time limit; its ask goes on in the background
//   (RANGE_BACKGROUND_MS) and keeps GA4's answer for the next read.
// - Exact hours: when the project's days are
//   not the property's, an ask carries the exact instants (`window`). GA4 is
//   asked for the property's whole days that hold them, with the hours and
//   minutes outside left out by a dimension filter: notExpression(orGroup of
//   inListFilter on dateHour, for whole hours, and on dateHourMinute, for the
//   minutes of an hour cut by the window). inListFilter, not betweenFilter:
//   GA4 documents betweenFilter for numbers only. The window is part of the
//   question's hash, so each window keeps its own answer. Chart steps with
//   windows are asked one question per step, 5 to a batchRunReports request,
//   at most STEP_WINDOWS_MAX steps a read (the rest keep their range).

import { createHash } from "node:crypto";
import { domainToUnicode } from "node:url";
import {
  Ga4Client,
  type Ga4Config,
  type Ga4Quota,
  ga4Budget,
  ga4Config,
  ga4Key,
  HttpError,
  nextHour,
  nextPacificMidnight,
  THRESHOLDING_NOTE,
} from "@pragnatics/connectors";
import { canonicalPath, decryptSecret, normalizeHost } from "@pragnatics/core";
import { compareRange, PRESETS, presetRange, today, type WeekStart } from "@pragnatics/core/range";
import { projectDaysAsk } from "@pragnatics/core/zone-ask";
import { type Database, resolveGroupRefs, ruleTest, schema } from "@pragnatics/db";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { connectorKeys } from "./credentials.ts";
import { describeError } from "./engine.ts";
import { knownCode } from "./errors.ts";
import { inSpans } from "./ga4-bigquery.ts";
import { GA4_CHANNEL_GROUPS, GA4_OTHER, PRAGNATICS_CHANNELS } from "./ga4-channels.ts";
import { ga4ZoneOn } from "./ga4-zones.ts";

const { totalsRangeVisitors, syncState, pageGroups, pageGroupPages, pageGroupRules } = schema;

/** A Pragnatics filter (packages/stats/src/filters.ts), as the stats layer passes it. */
export interface RangeFilter {
  field: string;
  op?: "is" | "starts_with" | "ends_with" | "contains";
  values: string[];
  not?: boolean;
  key?: string;
}

/** What the stats layer asks: the connector's own visitors of [start, end) (its days). */
export interface RangeVisitorsAsk {
  projectId: string;
  connector: {
    id: string;
    type: string;
    config: Record<string, unknown>;
    hostnames: string[];
    lowercasePaths: boolean;
    queryAllowlist: string[];
    /** Page rules set later: left out, the rules before they could be set (both on). */
    mergeSlashes?: boolean;
    mergeHostnames?: boolean;
  };
  start: string;
  /** The day after the last day. */
  end: string;
  filters: RangeFilter[];
  /**
   * The caller stops waiting for GA4 then (its time for a whole answer, such
   * as the groups list's): a kept answer is still given, and an ask already
   * started goes on and is kept for the next read.
   */
  signal?: AbortSignal;
  /**
   * The caller needs visits too (the stored rows give them only as a range).
   * Left out: true. Only then is an answer kept before visits were asked
   * (visits null) asked again; never for the whole site (`site`), whose
   * visits the stored days give exactly.
   */
  visits?: boolean;
  /**
   * The exact instants asked (ISO, [from, to)), inside the property's days
   * [start, end): only those hours and minutes count (hourFilter).
   */
  window?: { from: string; to: string };
}

/**
 * GA4's numbers (visitors and visits: its users and sessions), or why there
 * are none (`quiet`: not a failure, nothing to say).
 */
export type RangeVisitorsAnswer =
  | {
      visitors: number;
      visits?: number;
      saved: boolean;
      /**
       * A page group's long range: GA4 counted these numbers then (ISO), and
       * its newest hours have moved on since (LONG_KEPT_MS).
       */
      countedAt?: string;
    }
  | { reason: string; quiet?: boolean };

/** A chart's step: a day, an ISO week (Monday to Sunday) or a calendar month. */
export type StepKind = "day" | "week" | "month";

/** Why week steps that don't start on Monday have no GA4 visitors. */
export const NOT_ISO_WEEKS =
  "GA4 counts weekly visitors only for Monday-to-Sunday weeks, and this project's weeks start on another day";

/**
 * What the stats layer asks for a chart: the connector's own visitors of each
 * step in [start, end) (its days). A step at the range's edge counts only its
 * days inside the range.
 */
export interface StepVisitorsAsk extends RangeVisitorsAsk {
  step: StepKind | "hour";
  /** The steps wanted, by their first day (not cut to the range), or their key with `windows`. */
  steps: string[];
  /** Each step's exact instants (ISO, [from, to)): asked one by one with hourFilter. */
  windows?: Record<string, { from: string; to: string }>;
}

/** Steps with windows asked in one read at most (4 batchRunReports requests of 5). */
export const STEP_WINDOWS_MAX = 20;

/**
 * GA4's numbers for the steps asked (by their first day), or why there are
 * none. A step asked but not in `visitors` (nor `visits`) has no exact
 * number: `missing` says why (GA4 may have withheld it under thresholding).
 */
export type StepVisitorsAnswer =
  | {
      visitors: Record<string, number>;
      visits: Record<string, number>;
      saved: boolean;
      missing?: string;
      /** Week or month steps of a page group counted earlier (the oldest such count, ISO): LONG_KEPT_MS. */
      countedAt?: string;
    }
  | { reason: string; quiet?: boolean };

/**
 * A page group's ranges of this many days or more are long: GA4's count from
 * the last LONG_KEPT_MS stands in for them.
 */
export const LONG_RANGE_DAYS = 32;
/**
 * How long GA4's count of a page group's long range (or its ISO week and
 * month steps) stands in after today's data moved on. GA4's count comes
 * from the daily job's asks ahead and from people's reads (kept in the
 * background), so it costs no extra tokens.
 */
export const LONG_KEPT_MS = 150 * 60_000;

/**
 * Whether an ask is a page group's own question, as the sync asks it ahead
 * (one group, no other filter, no exact hours): only that one is counted
 * again on the long cycle.
 */
export function groupOnly(ask: Pick<RangeVisitorsAsk, "filters" | "window">) {
  const [f, ...rest] = ask.filters;
  return (
    !rest.length &&
    !ask.window &&
    f?.field === "group" &&
    !f.not &&
    (f.op ?? "is") === "is" &&
    f.values.length === 1
  );
}

/** Days from `start` to `lastDay`, both included. */
const daysIn = (start: string, lastDay: string) =>
  Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) +
  1;

/** Range asks stop while this share of a GA4 token budget or less is left. */
export const RANGE_BUDGET_SHARE = 0.5;
/** Default wait for a live ask, so a page never waits long. */
export const RANGE_TIMEOUT_MS = 4000;
/**
 * How long an ask goes on after its read stopped waiting: GA4's answer is
 * kept when it comes, so the next read of the same question is exact.
 */
export const RANGE_BACKGROUND_MS = 60_000;
/** How long a question of exact hours that GA4 answered incompletely is not asked again. */
export const LEFT_OUT_MS = 6 * 3_600_000;
/** At most this many asks ahead per sync run (presets and their compared periods). */
export const RANGE_AHEAD_MAX = 60;
/**
 * Pragnatics' limits on page path patterns in one question. Google documents
 * no limit on a filter's length or parts. Measured on 2026-12-07 on one
 * property (scripts/ga4-filter-probe.ts): one
 * FULL_REGEXP of 300,000 characters was accepted (5.1 s) and one of 1,000,000
 * refused (HTTP 400); an orGroup of 100 expressions of 10,000 characters
 * (1,000,000 in all) was accepted (9.3 s, 70 tokens); GA4 takes about 1 to
 * 1.5 s per 100,000 characters; a real 2,003-page group (94,874 characters in
 * 10 parts) took 1.9 s and 16 tokens. These limits keep a live ask under
 * about 3 s, inside RANGE_TIMEOUT_MS (4 s).
 * A pattern longer than one expression takes is split into several
 * FULL_REGEXP expressions in one `orGroup` of the same dimension filter, so
 * it stays one request and GA4 still counts each person once.
 */
/** The longest pattern in one FULL_REGEXP expression. */
export const GA4_REGEX_MAX_CHARS = 10_000;
/** At most this many FULL_REGEXP expressions in one question. */
export const GA4_REGEX_MAX_EXPRESSIONS = 20;
/** At most this many pattern characters in one question, all expressions together. */
export const GA4_REGEX_MAX_TOTAL_CHARS = 200_000;
/** The plain words for a page group whose filter is over these limits (about 45 characters a listed page). */
export const GROUP_TOO_LARGE =
  "GA4 can't count visitors for a group this large (over about 4,000 listed pages)";

const DAY_MS = 86_400_000;
const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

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

type Expr = Record<string, unknown>;
/** A filter expression, or one that is always (true) or never (false) met. */
type Node = Expr | boolean;

const and_ = (parts: Node[]): Node => {
  if (parts.includes(false)) return false;
  const kept = parts.filter((p): p is Expr => p !== true);
  if (!kept.length) return true;
  return kept.length === 1 ? (kept[0] as Expr) : { andGroup: { expressions: kept } };
};
const or_ = (parts: Node[]): Node => {
  if (parts.includes(true)) return true;
  const kept = parts.filter((p): p is Expr => p !== false);
  if (!kept.length) return false;
  return kept.length === 1 ? (kept[0] as Expr) : { orGroup: { expressions: kept } };
};
const not_ = (n: Node): Node => (typeof n === "boolean" ? !n : { notExpression: n });

const string_ = (fieldName: string, matchType: string, value: string, caseSensitive = true) => ({
  filter: { fieldName, stringFilter: { matchType, value, caseSensitive } },
});
const inList_ = (fieldName: string, values: string[], caseSensitive = true): Node =>
  values.length ? { filter: { fieldName, inListFilter: { values, caseSensitive } } } : false;

const MATCH: Record<string, string> = {
  is: "EXACT",
  starts_with: "BEGINS_WITH",
  ends_with: "ENDS_WITH",
  contains: "CONTAINS",
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** ASCII the page key builder always writes encoded (canonicalPath in packages/core). */
const MUST_ENCODE = (ch: string) => {
  const code = ch.charCodeAt(0);
  return code <= 0x20 || code === 0x7f || '"<>`{}'.includes(ch);
};
/** RFC 3986 unreserved characters: the same in a key whether GA4 gives them plainly or encoded. */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/**
 * A byte written as %XX in a GA4 path: either case of hex digit (with
 * `foldCase` the whole pattern ignores case, so one is enough).
 */
const encodedByte = (byte: number, foldCase: boolean) => {
  const digits = byte.toString(16).toUpperCase().padStart(2, "0");
  return `%${foldCase ? digits : digits.replace(/[A-F]/g, (d) => `[${d}${d.toLowerCase()}]`)}`;
};

/**
 * A piece of a page key as a pattern for every spelling of it in a GA4 path
 * that the page key builder writes as this piece (canonicalPath). ASCII is
 * written as itself only: letters, digits and `-._~` are never percent-encoded
 * by browsers or GA4 in a path (a link written `/%62` is the one spelling
 * left out: its key is `/b`), and other ASCII the key keeps as it came. Any
 * other character outside ASCII is itself or its encoded UTF-8 (`é` is `é`
 * or `%C3%A9`, either case of hex); a byte the key keeps encoded is it with
 * either case of hex (`%2F` is `%2F` or `%2f`; a space `%20` also as a
 * space). With `lowercase` (the rules lowercase paths, and GA4's match
 * ignores case, so `a` also takes `A`), the encoded spellings of a
 * character's capital outside ASCII too (`é` is also `%C3%89`).
 */
export function spellings(piece: string, lowercase = false): string {
  let out = "";
  for (let i = 0; i < piece.length; ) {
    if (piece[i] === "%" && /^[0-9a-fA-F]{2}$/.test(piece.slice(i + 1, i + 3))) {
      const byte = Number.parseInt(piece.slice(i + 1, i + 3), 16);
      const ch = String.fromCharCode(byte);
      const coded = encodedByte(byte, lowercase);
      out += byte < 0x80 && MUST_ENCODE(ch) ? `(?:${coded}|${escapeRe(ch)})` : coded;
      i += 3;
      continue;
    }
    const ch = String.fromCodePoint(piece.codePointAt(i) as number);
    i += ch.length;
    const plain = escapeRe(ch);
    if (ch.length === 1 && ch.charCodeAt(0) < 0x80) {
      out += plain;
      continue;
    }
    const forms = new Set([ch]);
    const upper = ch.toUpperCase();
    if (lowercase && [...upper].length === 1) forms.add(upper);
    const coded = [...forms].map((f) =>
      [...new TextEncoder().encode(f)].map((b) => encodedByte(b, lowercase)).join(""),
    );
    out += `(?:${[plain, ...coded].join("|")})`;
  }
  return out;
}

/**
 * Any run of whole characters of a GA4 path, never starting a match inside
 * an encoded byte (`/%62` holds no `2`): plain characters or %XX.
 */
const ANY = "(?:[^%]|%[0-9A-Fa-f]{2})*";
/** The end of a GA4 path that a page key drops as /index.html. */
const INDEX_TAIL = "/+(?i:index\\.html?)";

/**
 * The part of a GA4 page path a page key test reads, as a pattern (RE2, full
 * match), or null when no page key from a GA4 path passes the test.
 *
 * Page keys come from GA4's paths with the connector's page rules (packages/core
 * page-key.ts): runs of slashes become one, a trailing /index.html and trailing
 * slashes go, and the path is lowercased when the rule is on. So a GA4 path is
 * its core (what the key keeps: empty for /, else ending in a character that
 * is not a slash) and that tail. The pattern here is for the core; pageTest
 * adds the tail. Tests are on the key as the stats layer does them
 * (packages/stats filters.ts): `is` equal, `starts_with` whole path segments
 * (the key itself, or it followed by a slash), `ends_with`, `contains`, all
 * case-sensitive. GA4 paths have no query string or fragment, and no key of
 * one has a run of slashes or ends with a slash (except /), so a test that
 * needs one never passes. Keys that are not paths ((not set)) are kept as
 * they are.
 */
export function pageKeyPattern(op: string, key: string, lowercase = false): string | null {
  /** A page key's slashes match runs of slashes (page keys collapse them); each piece every spelling. */
  const slashes = (s: string) =>
    s
      .split("/")
      .map((p) => spellings(p, lowercase))
      .join("/+");
  if (/[?#]/.test(key)) return null;
  if (op === "is") {
    if (key === "/") return "";
    if (!key) return null;
    if (!key.startsWith("/")) return escapeRe(key);
    if (key.includes("//") || key.endsWith("/")) return null;
    return slashes(key);
  }
  if (op === "starts_with") {
    const base = key.replace(/\/+$/, "");
    if (!base) return "(?:/.*)?";
    const self = key === base ? pageKeyPattern("is", key, lowercase) : null;
    // Under it: the key followed by a slash and more.
    const under = base.includes("//") ? null : `${slashes(base)}/+.*[^/]`;
    const parts = [self, under].filter((p): p is string => p !== null);
    return parts.length ? `(?:${parts.join("|")})` : null;
  }
  if (!key) return ".*";
  // A test that may match anywhere in the key: after whole characters of the
  // path, or (since a key keeps some bytes encoded, `%2F`) starting inside
  // such an encoded byte, whose hex digits the key writes in capitals.
  const anywhere = () => {
    const HEX = "0123456789ABCDEF";
    const isHex = (ch: string) => ch.length === 1 && HEX.includes(ch);
    const digit = (ch: string) => (lowercase || /\d/.test(ch) ? ch : `[${ch}${ch.toLowerCase()}]`);
    const byteOf = (hi: string, lo: string) => Number.parseInt(hi + lo, 16);
    const kept = (byte: number) => byte < 0x80 && !UNRESERVED.test(String.fromCharCode(byte));
    /** A byte kept encoded as GA4 may write it: %XX, or the character itself (a space). */
    const forms = (byte: number) => {
      const ch = String.fromCharCode(byte);
      const hex = byte.toString(16).toUpperCase().padStart(2, "0");
      return [`%${hex[0]}${digit(hex[1] as string)}`, ...(MUST_ENCODE(ch) ? [escapeRe(ch)] : [])];
    };
    const one = (list: string[]) => (list.length === 1 ? list[0] : `(?:${list.join("|")})`);
    const parts = [`${ANY}${slashes(key)}`];
    const [a = "", b = ""] = key;
    // Only in paths (`(not set)` is kept as it is), never at their first
    // character. From the last digit of a byte kept encoded (`F` of `%2F`).
    if (isHex(a)) {
      const bytes = "01234567"
        .split("")
        .map((h) => byteOf(h, a))
        .filter(kept);
      if (bytes.length) parts.push(`/${ANY}${one(bytes.flatMap(forms))}${slashes(key.slice(1))}`);
    }
    // From its first digit (`2F`, or `2` and any second digit).
    if (isHex(a) && a < "8") {
      const bytes = (b ? (isHex(b) ? [b] : []) : HEX.split(""))
        .map((lo) => byteOf(a, lo))
        .filter(kept);
      if (bytes.length) parts.push(`/${ANY}${one(bytes.flatMap(forms))}${slashes(key.slice(2))}`);
    }
    return parts.length === 1 ? (parts[0] as string) : `(?:${parts.join("|")})`;
  };
  if (op === "ends_with") {
    if (key === "/") return "";
    if (key.endsWith("/") || key.includes("//")) return null;
    return anywhere();
  }
  // contains
  if (key === "/") return "(?:/.*)?";
  if (key.includes("//")) return null;
  return key.endsWith("/") ? `${anywhere()}.*[^/]` : `${anywhere()}(?:.*[^/])?`;
}

/** A page key that may end in what GA4 paths drop as an index end (INDEX_TAIL). */
const INDEX_END = /\/index\.html?$/i;
/** The end of a GA4 path after a page key that can't end in an index end. */
const ANY_TAIL = `(?:${INDEX_TAIL}|/*)`;

/**
 * Alternatives as few patterns as fit, each `(?:a|b|…)` with `tail` no longer
 * than GA4_REGEX_MAX_CHARS; a reason when one alone is too long.
 */
export function regexParts(alternatives: string[], tail: string): string[] | string {
  const room = GA4_REGEX_MAX_CHARS - tail.length - "(?:)".length;
  const out: string[] = [];
  let current: string[] = [];
  let length = 0;
  for (const a of alternatives) {
    if (a.length > room)
      return `one page test is too long to send to GA4 (${a.length + tail.length} characters; Pragnatics sends at most ${GA4_REGEX_MAX_CHARS.toLocaleString("en-US")} in one pattern)`;
    const more = current.length ? length + 1 + a.length : a.length;
    if (more > room) {
      out.push(current.length === 1 ? (current[0] as string) : `(?:${current.join("|")})`);
      current = [a];
      length = a.length;
      continue;
    }
    current.push(a);
    length = more;
  }
  if (current.length)
    out.push(current.length === 1 ? (current[0] as string) : `(?:${current.join("|")})`);
  return out;
}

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
interface GroupTests {
  pages: string[];
  rules: { test: string; value: string; exclude: boolean }[];
}
/** Each filter value's group (resolveGroupRefs: an ID, else an exact name). */
type Groups = Map<string, GroupTests>;

/** The connector's page rules that decide how page keys are built. */
interface PageRules {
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
function filterNode(f: RangeFilter, rules: PageRules, groups: Groups): Node | string {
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
function withPageViews(filter: Node): Node {
  if (typeof filter === "object" && filter.andGroup) {
    const { expressions } = filter.andGroup as { expressions: Expr[] };
    return { andGroup: { expressions: [...expressions, PAGE_VIEWS] } };
  }
  return and_([filter, PAGE_VIEWS]);
}

/** The question sent to GA4 for these filters: its metric and dimension filter. */
export interface RangeQuestion {
  metric: "activeUsers" | "totalUsers";
  /** null: the whole site. */
  filter: Expr | null;
  /** The key the answer is kept under: `site`, or a hash of metric and filter. */
  key: string;
  /** No user can match (a page group without pages): 0 without asking. */
  never: boolean;
}

export async function rangeQuestion(
  db: Pick<Database, "select">,
  ask: Pick<RangeVisitorsAsk, "projectId" | "connector" | "filters">,
): Promise<RangeQuestion | string> {
  const names = ask.filters.filter((f) => f.field === "group").flatMap((f) => f.values);
  const groups: Groups = new Map();
  if (names.length) {
    const rows = await db
      .select({ id: pageGroups.id, name: pageGroups.name })
      .from(pageGroups)
      .where(
        and(
          eq(pageGroups.projectId, ask.projectId),
          or(inArray(pageGroups.name, names), inArray(sql`${pageGroups.id}::text`, names)),
        ),
      );
    const ids = rows.map((r) => r.id);
    const [pages, rules] = ids.length
      ? await Promise.all([
          db
            .select({ id: pageGroupPages.groupId, key: pageGroupPages.pageKey })
            .from(pageGroupPages)
            .where(inArray(pageGroupPages.groupId, ids)),
          db
            .select({
              id: pageGroupRules.groupId,
              kind: pageGroupRules.kind,
              value: pageGroupRules.value,
            })
            .from(pageGroupRules)
            .where(inArray(pageGroupRules.groupId, ids)),
        ])
      : [[], []];
    const tests = new Map<string, GroupTests>();
    for (const r of rows) {
      const seen = new Set<string>();
      tests.set(r.id, {
        pages: pages
          .filter((p) => p.id === r.id)
          .map((p) => p.key)
          .sort(),
        rules: rules
          .filter((p) => p.id === r.id)
          // Two exclude_exact rules may store the same spelling: asked once.
          .filter((p) => {
            const key = `${p.kind}\0${p.value}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .flatMap((p) => {
            const t = ruleTest(p.kind);
            return t ? [{ test: t.test, value: p.value, exclude: t.exclude }] : [];
          })
          .sort((a, b) =>
            `${a.exclude}${a.test}${a.value}`.localeCompare(`${b.exclude}${b.test}${b.value}`),
          ),
      });
    }
    // Each value read once, the same way as the stats layer (@pragnatics/db page-groups.ts).
    for (const ref of new Set(names)) {
      const [g] = resolveGroupRefs(rows, [ref]);
      if (g) groups.set(ref, tests.get(g.id) as GroupTests);
    }
  }
  // Page keys are lowercased when the connector's rule is on: GA4 then
  // matches paths without regard to case.
  const c = ask.connector;
  const siteHosts = [...new Set((c.hostnames ?? []).map(normalizeHost).filter(Boolean))];
  const mainHosts =
    siteHosts.length === 0 ? null : c.mergeHostnames !== false ? siteHosts : siteHosts.slice(0, 1);
  const rules: PageRules = {
    caseSensitive: !c.lowercasePaths,
    queryAllowlist: c.queryAllowlist ?? [],
    mergeSlashes: c.mergeSlashes !== false,
    // Each hostname with and without www., and an international one in both
    // its forms (xn--bcher-kva.example and bücher.example).
    hosts:
      mainHosts?.flatMap((h) => {
        const forms = [...new Set([h, domainToUnicode(h) || h])];
        return forms.flatMap((f) => [f, `www.${f}`]);
      }) ?? null,
  };
  const nodes: Node[] = [];
  for (const f of ask.filters) {
    const n = filterNode(f, rules, groups);
    if (typeof n === "string") return n;
    nodes.push(n);
  }
  let filter = and_(nodes);
  // Raw days count a page's (or group's) visitors and visits from pageviews:
  // a visit counts when it viewed a matching page (groupReach in
  // packages/stats groups.ts). GA4's pagePath filter keeps every event on the
  // path (scroll, user_engagement, custom events), so its users and sessions
  // would also count visits with only such events there. Asking for
  // page_view events alone, in the same request, counts what raw days count.
  if (ask.filters.some((f) => GA4_FILTER_DIMENSIONS[f.field] === "pagePath")) {
    // One GA4 row is one event: a page_view can't also be a custom event, and
    // raw days read an event filter as "the visit had that event".
    if (ask.filters.some((f) => f.field === "event"))
      return "GA4 can't be asked for page and event filters together: it tests one event at a time, while a visit counts when it viewed a matching page and had a matching event";
    filter = withPageViews(filter);
  }
  // Too long for one question (GA4_REGEX_MAX_*): the range stays, and why.
  const size = regexSize(filter);
  if (size.expressions > GA4_REGEX_MAX_EXPRESSIONS || size.chars > GA4_REGEX_MAX_TOTAL_CHARS)
    return `${ask.filters.some((f) => f.field === "group") ? `${GROUP_TOO_LARGE}: ` : ""}the page filter is too long to send to GA4 in one question: it needs ${size.chars.toLocaleString("en-US")} characters of page patterns in ${size.expressions} parts, and Pragnatics sends at most ${GA4_REGEX_MAX_TOTAL_CHARS.toLocaleString("en-US")} characters in ${GA4_REGEX_MAX_EXPRESSIONS} parts (so GA4 answers within the time limit; GA4 documents no limit)`;
  const metric: RangeQuestion["metric"] = ask.filters.some((f) => f.field === "event")
    ? "totalUsers"
    : "activeUsers";
  if (filter === true && metric === "activeUsers")
    return { metric, filter: null, key: "site", never: false };
  const body = { metric, filter: typeof filter === "boolean" ? null : filter };
  return {
    ...body,
    key: createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 40),
    never: filter === false,
  };
}

// ---------------------------------------------------------------------------
// Exact hours
// ---------------------------------------------------------------------------

const MINUTE_MS = 60_000;
const zoneFormats = new Map<string, Intl.DateTimeFormat>();
/** A time zone's local time of an instant as YYYYMMDDHHmm. */
function localMinute(ms: number, tz: string) {
  let f = zoneFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    zoneFormats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}${p.hour}${p.minute}`;
}

/** The instant a day starts in a time zone (twice, so a day after a clock change is exact). */
function zoneDayStart(day: string, tz: string) {
  const local = Date.parse(`${day}T00:00:00Z`);
  return local - zoneOffsetAt(local - zoneOffsetAt(local, tz), tz);
}

/** A time zone's offset at an instant (local − UTC), in milliseconds, to the minute. */
function zoneOffsetAt(ms: number, tz: string) {
  const m = localMinute(ms, tz);
  return (
    Date.UTC(+m.slice(0, 4), +m.slice(4, 6) - 1, +m.slice(6, 8), +m.slice(8, 10), +m.slice(10)) -
    Math.floor(ms / MINUTE_MS) * MINUTE_MS
  );
}

/** Offsets change only on a quarter hour: one look-up per quarter hour, then plain arithmetic. */
const QUARTER_MS = 15 * MINUTE_MS;

/**
 * GA4's filter that leaves out the instants of the property's days [start,
 * end) outside `window` (ISO, [from, to)): whole local hours by dateHour,
 * the minutes of a cut hour by dateHourMinute, in the property's time zone
 * of each day (`zoneOn`). Null when the window is the whole days. A local
 * hour repeated when clocks go back is one dateHour: when the window cuts
 * one of its two copies, both are left out, as GA4 cannot tell them apart.
 */
export function hourFilter(
  start: string,
  end: string,
  window: { from: string; to: string },
  zoneOn: (day: string) => string,
): Expr | null {
  const first = zoneDayStart(start, zoneOn(start));
  const last = zoneDayStart(end, zoneOn(addDays(end, -1)));
  const from = Math.max(Date.parse(window.from), first);
  const to = Math.min(Date.parse(window.to), last);
  if (!(from < to)) throw new Error("the asked hours are not inside the asked days");
  const out = new Map<string, Set<string>>();
  const leave = (a: number, b: number) => {
    for (let q = Math.floor(a / QUARTER_MS) * QUARTER_MS; q < b; q += QUARTER_MS) {
      // The property's zone of the day the quarter hour is in (a day before a
      // zone change keeps the old one), and its offset then.
      const day = today(zoneOn(today(zoneOn(start), new Date(q))), new Date(q));
      const offset = zoneOffsetAt(q, zoneOn(day));
      const lo = Math.max(q, Math.ceil(a / MINUTE_MS) * MINUTE_MS);
      for (let at = lo; at < Math.min(q + QUARTER_MS, b); at += MINUTE_MS) {
        const local = new Date(at + offset).toISOString();
        const hour = local.slice(0, 13).replace(/[-T]/g, "");
        const set = out.get(hour) ?? new Set<string>();
        set.add(local.slice(14, 16));
        out.set(hour, set);
      }
    }
  };
  leave(first, from);
  leave(to, last);
  if (!out.size) return null;
  const hours: string[] = [];
  const minutes: string[] = [];
  for (const [hour, set] of [...out].sort(([a], [b]) => a.localeCompare(b)))
    if (set.size === 60) hours.push(hour);
    else minutes.push(...[...set].sort().map((m) => `${hour}${m}`));
  const parts: Node[] = [];
  if (hours.length) parts.push(inList_("dateHour", hours));
  if (minutes.length) parts.push(inList_("dateHourMinute", minutes));
  return not_(or_(parts)) as Expr;
}

/** A question for exact hours: the hour filter joined to its filter, and its own key. */
export function windowed(q: RangeQuestion, hours: Expr | null): RangeQuestion {
  if (!hours || q.never) return q;
  const filter = (q.filter ? and_([q.filter as Node, hours as Node]) : hours) as Expr;
  const body = { metric: q.metric, filter };
  return {
    ...body,
    key: createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 40),
    never: false,
  };
}

// ---------------------------------------------------------------------------
// Kept answers
// ---------------------------------------------------------------------------

type Db = Pick<Database, "select" | "insert">;

/** GA4 changes a day for 24 to 48 hours: older days are final (as totals_day_state.final). */
export const settledRange = (lastDay: string, timeZone: string, now: Date) =>
  lastDay < addDays(today(timeZone, now), -2);

/** A kept answer: visitors and visits (none in an answer kept before visits were asked). */
export type Kept = { visitors: number; visits?: number };

/**
 * Whether a kept row can answer: it has visits, or they are not needed. A
 * row kept before visits were asked (visits null) is asked again only when
 * the caller needs visits, and never for the whole site (`site`), whose
 * visits the stored days give exactly.
 */
const canAnswer = (visits: number | null, key: string, needVisits: boolean) =>
  visits !== null || !needVisits || key === "site";

/** A kept row as an answer: visits only when it has them. */
const kept = (visitors: number, visits: number | null): Kept =>
  visits === null ? { visitors } : { visitors, visits };

const asDate = (v: string | Date | null) => (v ? new Date(v) : null);

/**
 * Days that could still change when an answer was read: from this many days
 * before the read's UTC day (settledRange keeps two days of the property's,
 * and its day can be a day off UTC's). Older days were final then.
 */
export const OPEN_DAYS = 3;

/**
 * What a kept answer's freshness depends on: the daily job's cursor, and the
 * latest time any of its days that could still change when it was read was
 * written again (totals_days.read_at, set by every job that reads a day:
 * the daily job, the today job, a read again).
 */
const jobFields = (connectorId: string) => ({
  daily: sql<Date | null>`(select s.cursor from sync_state s
    where s.connector_id = ${connectorId} and s.stream = 'ga4_daily')`.mapWith(asDate),
  lastWrite: sql<Date | null>`(select max(d.read_at) from totals_days d
    where d.connector_id = ${connectorId}
      and d.date >= greatest(${totalsRangeVisitors.start},
        (${totalsRangeVisitors.readAt} at time zone 'UTC')::date - ${OPEN_DAYS}::int)
      and d.date <= ${totalsRangeVisitors.lastDay})`.mapWith(asDate),
});

/**
 * Whether a kept answer is still true: settled (its every day was final when
 * read), or read after the latest daily job (it reads every recent day
 * again) and after the latest write of each of its days that could still
 * change then (`lastWrite`). The today job rewrites yesterday and today
 * every GA4_TODAY_MS: a job planned before midnight can write a day after
 * the answer was read, whatever day the read was on, so each day's own
 * write time counts, not the read's day.
 */
export function freshAnswer(r: {
  settled: boolean;
  readAt: Date;
  daily: Date | null;
  lastWrite: Date | null;
}) {
  if (r.settled) return true;
  if (r.daily === null || r.readAt < r.daily) return false;
  return r.lastWrite === null || r.readAt >= r.lastWrite;
}

/** A kept answer still true (freshAnswer) that canAnswer. */
export async function keptAnswer(
  db: Db,
  connectorId: string,
  start: string,
  lastDay: string,
  key: string,
  needVisits: boolean,
) {
  const row = await keptRow(db, connectorId, start, lastDay, key, needVisits);
  return row?.fresh ? row.kept : null;
}

/**
 * A kept answer that canAnswer, and whether it is still true (`fresh`:
 * freshAnswer).
 */
async function keptRow(
  db: Db,
  connectorId: string,
  start: string,
  lastDay: string,
  key: string,
  needVisits: boolean,
): Promise<{ kept: Kept; fresh: boolean; readAt: Date } | null> {
  const [row] = await db
    .select({
      visitors: totalsRangeVisitors.visitors,
      visits: totalsRangeVisitors.visits,
      settled: totalsRangeVisitors.settled,
      readAt: totalsRangeVisitors.readAt,
      ...jobFields(connectorId),
    })
    .from(totalsRangeVisitors)
    .where(
      and(
        eq(totalsRangeVisitors.connectorId, connectorId),
        eq(totalsRangeVisitors.start, start),
        eq(totalsRangeVisitors.lastDay, lastDay),
        eq(totalsRangeVisitors.question, key),
      ),
    );
  if (!row || !canAnswer(row.visits, key, needVisits)) return null;
  return {
    kept: kept(row.visitors, row.visits),
    fresh: freshAnswer(row),
    readAt: row.readAt,
  };
}

export async function keep(
  db: Db,
  connectorId: string,
  start: string,
  lastDay: string,
  q: RangeQuestion,
  { visitors, visits }: Kept,
  settled: boolean,
  now: Date,
) {
  const values = {
    connectorId,
    start,
    lastDay,
    question: q.key,
    asked: { metric: q.metric, filter: q.filter },
    visitors,
    visits,
    settled,
    readAt: now,
  };
  await db
    .insert(totalsRangeVisitors)
    .values(values)
    .onConflictDoUpdate({
      target: [
        totalsRangeVisitors.connectorId,
        totalsRangeVisitors.start,
        totalsRangeVisitors.lastDay,
        totalsRangeVisitors.question,
      ],
      set: { visitors, visits, settled, readAt: now, asked: values.asked },
    });
}

// ---------------------------------------------------------------------------
// Chart steps
// ---------------------------------------------------------------------------

const nextMonth = (d: string) => {
  const [y = 0, m = 1] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};
const mondayOf = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));

/** GA4's time dimension for a chart step. */
export const STEP_DIMENSIONS = {
  day: "date",
  week: "isoYearIsoWeek",
  month: "yearMonth",
} as const satisfies Record<StepKind, string>;

/** A step's days in the range: [start, end), cut to the range; null when none. */
export function stepSpan(step: StepKind, first: string, range: { start: string; end: string }) {
  const end =
    step === "day" ? addDays(first, 1) : step === "week" ? addDays(first, 7) : nextMonth(first);
  // Days as text (YYYY-MM-DD sorts as dates).
  const [start = first] = [first, range.start].sort().slice(-1);
  const [stop = end] = [end, range.end].sort();
  const span = { start, end: stop };
  return span.start < span.end ? span : null;
}

/** GA4's key of a step (2025-11-15, 202547, 202511) as the step's first day, or null. */
export function stepStart(step: StepKind, key: string): string | null {
  if (step === "day") return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : null;
  if (step === "month")
    return /^\d{6}$/.test(key) ? `${key.slice(0, 4)}-${key.slice(4, 6)}-01` : null;
  const m = /^(\d{4})(\d{2})$/.exec(key);
  if (!m) return null;
  // ISO week 1 is the week with 4 January in it.
  return addDays(mondayOf(`${m[1]}-01-04`), (Number(m[2]) - 1) * 7);
}

export type Span = { first: string; start: string; lastDay: string };

/**
 * The kept answers still true (freshAnswer), by "start|lastDay"; with
 * `since`, also those read since then that are no longer fresh, with when
 * GA4 counted them (`countedAt`: LONG_KEPT_MS).
 */
export async function keptAnswers(
  db: Db,
  connectorId: string,
  key: string,
  spans: Span[],
  needVisits: boolean,
  since?: Date,
) {
  const out = new Map<string, Kept & { countedAt?: Date }>();
  for (const r of await spanRows(db, connectorId, key, spans)) {
    if (!canAnswer(r.visits, key, needVisits)) continue;
    if (freshAnswer(r)) out.set(`${r.start}|${r.lastDay}`, kept(r.visitors, r.visits));
    else if (since && r.readAt >= since)
      out.set(`${r.start}|${r.lastDay}`, { ...kept(r.visitors, r.visits), countedAt: r.readAt });
  }
  return out;
}

/**
 * Whether each span's kept answer is still true (freshAnswer) and when it was
 * read, by "start|lastDay" (a span with no answer that can answer is left out).
 */
export async function keptReads(
  db: Db,
  connectorId: string,
  key: string,
  spans: Pick<Span, "start" | "lastDay">[],
  needVisits: boolean,
) {
  const out = new Map<string, { fresh: boolean; readAt: Date }>();
  for (const r of await spanRows(db, connectorId, key, spans))
    if (canAnswer(r.visits, key, needVisits))
      out.set(`${r.start}|${r.lastDay}`, { fresh: freshAnswer(r), readAt: r.readAt });
  return out;
}

async function spanRows(
  db: Db,
  connectorId: string,
  key: string,
  spans: Pick<Span, "start" | "lastDay">[],
) {
  if (!spans.length) return [];
  return db
    .select({
      start: sql<string>`${totalsRangeVisitors.start}::varchar`,
      lastDay: sql<string>`${totalsRangeVisitors.lastDay}::varchar`,
      visitors: totalsRangeVisitors.visitors,
      visits: totalsRangeVisitors.visits,
      settled: totalsRangeVisitors.settled,
      readAt: totalsRangeVisitors.readAt,
      ...jobFields(connectorId),
    })
    .from(totalsRangeVisitors)
    .where(
      and(
        eq(totalsRangeVisitors.connectorId, connectorId),
        eq(totalsRangeVisitors.question, key),
        sql`(${totalsRangeVisitors.start}, ${totalsRangeVisitors.lastDay}) in (${sql.join(
          spans.map((s) => sql`(${s.start}::date, ${s.lastDay}::date)`),
          sql`, `,
        )})`,
      ),
    );
}

/** The property's zone on each day (a day before a zone change keeps the old one). */
const zoneOf = (raw: Record<string, unknown>, config: Ga4Config) => (day: string) =>
  ga4ZoneOn(raw, day, config.timeZone);

/** Kept answers still true of questions on their own days, by key + start + lastDay. */
async function keptWindows(
  db: Db,
  connectorId: string,
  list: { start: string; lastDay: string; q: RangeQuestion }[],
  needVisits: boolean,
) {
  const out = new Map<string, Kept>();
  if (!list.length) return out;
  const rows = await db
    .select({
      start: sql<string>`${totalsRangeVisitors.start}::varchar`,
      lastDay: sql<string>`${totalsRangeVisitors.lastDay}::varchar`,
      question: totalsRangeVisitors.question,
      visitors: totalsRangeVisitors.visitors,
      visits: totalsRangeVisitors.visits,
      settled: totalsRangeVisitors.settled,
      readAt: totalsRangeVisitors.readAt,
      ...jobFields(connectorId),
    })
    .from(totalsRangeVisitors)
    .where(
      and(
        eq(totalsRangeVisitors.connectorId, connectorId),
        sql`(${totalsRangeVisitors.start}, ${totalsRangeVisitors.lastDay}, ${totalsRangeVisitors.question}) in (${sql.join(
          list.map((x) => sql`(${x.start}::date, ${x.lastDay}::date, ${x.q.key})`),
          sql`, `,
        )})`,
      ),
    );
  for (const r of rows) {
    if (!canAnswer(r.visits, r.question, needVisits)) continue;
    if (freshAnswer(r)) out.set(r.question + r.start + r.lastDay, kept(r.visitors, r.visits));
  }
  return out;
}

/** Keeps each step's answer as the answer for its days (the same as a range's). */
export async function keepSteps(
  db: Db,
  connectorId: string,
  spans: Span[],
  answers: Map<string, Kept>,
  q: RangeQuestion,
  timeZone: string,
  now: Date,
) {
  const asked = { metric: q.metric, filter: q.filter };
  const values = spans.map((s) => ({
    connectorId,
    start: s.start,
    lastDay: s.lastDay,
    question: q.key,
    asked,
    visitors: answers.get(s.first)?.visitors ?? 0,
    visits: answers.get(s.first)?.visits ?? 0,
    settled: settledRange(s.lastDay, timeZone, now),
    readAt: now,
  }));
  for (let i = 0; i < values.length; i += 1000)
    await db
      .insert(totalsRangeVisitors)
      .values(values.slice(i, i + 1000))
      .onConflictDoUpdate({
        target: [
          totalsRangeVisitors.connectorId,
          totalsRangeVisitors.start,
          totalsRangeVisitors.lastDay,
          totalsRangeVisitors.question,
        ],
        set: {
          visitors: sql`excluded.visitors`,
          visits: sql`excluded.visits`,
          settled: sql`excluded.settled`,
          readAt: sql`excluded.read_at`,
          asked: sql`excluded.asked`,
        },
      });
}

/** When less than RANGE_BUDGET_SHARE of a budget is left: until it resets, else null. */
export function lowBudget(quota: Ga4Quota | null, serviceLevel: string, now: Date): Date | null {
  if (!quota) return null;
  const budget = ga4Budget(serviceLevel);
  const low = (part: { remaining: number } | null, limit: number) =>
    part !== null && part.remaining <= limit * RANGE_BUDGET_SHARE;
  if (low(quota.tokensPerDay, budget.day)) return nextPacificMidnight(now);
  if (
    low(quota.tokensPerHour, budget.hour) ||
    low(quota.tokensPerProjectPerHour, budget.projectHour)
  )
    return nextHour(now);
  return null;
}

// ---------------------------------------------------------------------------
// Asking when someone reads a range
// ---------------------------------------------------------------------------

/**
 * Chart steps when the missing ones could not be asked (a pause, a failure,
 * a late answer): the exact steps from fresh kept answers are still given,
 * and the others keep their range with the reason (`missing`). None kept: the
 * reason alone.
 */
function partly(
  visitors: Record<string, number>,
  visits: Record<string, number>,
  reason: string,
  counted: { countedAt?: string } = {},
): StepVisitorsAnswer {
  if (!Object.keys(visitors).length && !Object.keys(visits).length) return { reason };
  return { visitors, visits, saved: false, missing: reason, ...counted };
}

export interface RangeVisitorsOptions {
  db: Database;
  /** Decrypts the connector keys (PRAGNATICS_SECRET_KEY). */
  secretKey: string;
  /** Default 4 seconds. */
  timeoutMs?: number;
  /** How long an ask goes on after the read stopped waiting (default RANGE_BACKGROUND_MS). */
  backgroundMs?: number;
  now?: () => Date;
  /** Tests point the client at a local GA4. */
  createClient?: (key: ReturnType<typeof ga4Key>, config: Ga4Config) => Ga4Client;
}

/**
 * The function the stats layer calls (StatsStores.rangeVisitors): a kept
 * answer when fresh, else one live ask to GA4. Its `steps` answers a chart's
 * steps the same way, with one report for all of them. Never throws.
 *
 * A read waits for GA4 at most `timeoutMs`; the ask itself goes on in the
 * background for up to `backgroundMs` and keeps GA4's answer, so the next
 * read is exact. When the ask fails or is late, the caller keeps the range
 * from the stored days: an answer kept earlier that is no longer fresh (read
 * before the latest job that read its days again) is not exact any more, so
 * it never stands in.
 * `settle()` waits for the asks still going on (tests).
 */
export function ga4RangeVisitors(options: RangeVisitorsOptions) {
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? RANGE_TIMEOUT_MS;
  const backgroundMs = Math.max(options.backgroundMs ?? RANGE_BACKGROUND_MS, timeoutMs);
  /** Asks and writes still going on, read or not. */
  const running = new Set<Promise<unknown>>();
  /** Follows work nobody waits for, until it ends (never unhandled). */
  const track = (work: Promise<unknown>) => {
    const done = work.then(
      () => {},
      () => {},
    );
    running.add(done);
    void done.then(() => running.delete(done));
    return done;
  };
  /**
   * No live asks until then, with the reason: per connector (a refused key)
   * and per GA4 property (`property:<id>`: GA4's quota answer, tokens half used).
   */
  const paused = new Map<string, { until: Date; reason: string }>();
  /** One signed-in client per connector and key. */
  const clients = new Map<string, Ga4Client>();
  /** Identical questions asked at once share one ask. */
  const inflight = new Map<string, Promise<unknown>>();
  /**
   * Asks go to GA4 one at a time per property, each after the one before has
   * answered: so the pause a quota answer sets is seen by the next ask.
   */
  const lanes = new Map<string, Promise<void>>();
  /**
   * Questions of exact hours GA4 answered with data left out (a long range
   * whose hour filter GA4 groups into "(other)"): not asked again until then,
   * so each read does not spend its time limit on the same incomplete answer
   * (the stats layer asks the whole days instead).
   */
  const leftOut = new Map<string, { until: number; reason: string }>();
  const pause = (id: string, until: Date, reason: string) => paused.set(id, { until, reason });
  const pausedNow = (ids: string[], at: Date) =>
    ids.map((id) => paused.get(id)).find((p) => p && p.until > at);

  /** Waits for the property's earlier asks; false when the deadline came first. */
  async function turn(property: string, deadline: AbortSignal) {
    const before = lanes.get(property) ?? Promise.resolve();
    let release = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = before.then(() => mine);
    lanes.set(property, chain);
    // The lane is dropped only once every ask in it has finished: a waiter
    // that gave up early must not let the next ask skip a running one.
    const done = () => {
      release();
      void chain.then(() => {
        if (lanes.get(property) === chain) lanes.delete(property);
      });
    };
    const timedOut = await new Promise<boolean>((resolve) => {
      if (deadline.aborted) return resolve(true);
      const onAbort = () => resolve(true);
      deadline.addEventListener("abort", onAbort, { once: true });
      before.then(() => {
        deadline.removeEventListener("abort", onAbort);
        resolve(false);
      });
    });
    return { timedOut, done };
  }

  /**
   * One request to GA4 for the connector, in the property's lane: the pauses,
   * the sync's wait, the key and the client, GA4's answer (`send`), the low
   * budget pause, then `store` (kept for later reads; awaited within the
   * read's time, `reading`: a write still running then finishes on its own).
   * `deadline` and `within` bound the ask, which goes on after the read.
   */
  async function live<T>(
    c: RangeVisitorsAsk["connector"],
    config: Ga4Config,
    deadline: AbortSignal,
    within: Within,
    reading: Within,
    send: (
      client: Ga4Client,
    ) => Promise<{ value: T; quota: Ga4Quota | null; incomplete: string | null }>,
    store: (value: T, at: Date) => Promise<void>,
  ): Promise<{ value: T } | { reason: string; incomplete?: boolean }> {
    const { db } = options;
    const property = `property:${config.propertyId}`;
    const { timedOut, done } = await turn(property, deadline);
    try {
      if (timedOut) throw deadline.reason;
      // Checked right before sending: an earlier ask may have paused asks.
      const at = now();
      const stop = pausedNow([c.id, property], at);
      if (stop) return { reason: stop.reason };
      // The sync is waiting for GA4 (quota or server errors): so do live asks.
      const [wait] = await within(
        db
          .select({ cursor: syncState.cursor })
          .from(syncState)
          .where(and(eq(syncState.connectorId, c.id), eq(syncState.stream, "properties"))),
      );
      if (wait?.cursor && wait.cursor > at)
        return {
          reason: `GA4 asked Pragnatics to wait until ${wait.cursor.toISOString()} (token budget or server errors)`,
        };
      const [key] = await within(connectorKeys(db, c.id));
      if (!key) return { reason: "the connector has no saved key" };
      const secret = decryptSecret(key.secretEncrypted, options.secretKey);
      const id = `${c.id}|${createHash("sha256").update(key.secretEncrypted).digest("hex")}`;
      let client = clients.get(id);
      if (!client) {
        client = (
          options.createClient ??
          ((k, cfg) =>
            new Ga4Client({
              key: k,
              serviceLevel: cfg.serviceLevel,
              timeoutMs: backgroundMs,
              retryMs: 500,
            }))
        )(ga4Key(secret), config);
        clients.set(id, client);
      }
      let answer: { value: T; quota: Ga4Quota | null; incomplete: string | null };
      try {
        answer = await within(send(client));
      } catch (error) {
        // GA4 did not take this question (HTTP 400, such as INVALID_ARGUMENT
        // for a filter too long or one it can't read). The key is fine (a
        // refused key is 401 or 403; Google's token answers are 401 too), so
        // only this question fails: no pause, the client is kept.
        if (error instanceof HttpError && error.status === 400) {
          const code = knownCode(error.message);
          return {
            reason: `GA4 did not accept this question (HTTP 400${code ? ` ${code}` : ""}); the key works, and other questions are still asked`,
          };
        }
        clients.delete(id);
        if (error instanceof HttpError && (error.status === 429 || error.status === 503)) {
          const until = new Date(at.getTime() + Math.max(60_000, error.retryAfter ?? 3_600_000));
          const reason = `GA4 asked Pragnatics to wait (token budget or server errors) until ${until.toISOString()}`;
          pause(property, until, reason);
          return { reason };
        }
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
          const reason = "GA4 refused the connector's key";
          pause(c.id, new Date(at.getTime() + 15 * 60_000), reason);
          return { reason };
        }
        throw error;
      }
      const low = lowBudget(answer.quota, config.serviceLevel, at);
      // A client that saw a low budget refuses every later call with its old
      // wait: drop it, so the ask after the pause starts with a new one.
      if (low) clients.delete(id);
      if (low)
        pause(
          property,
          low,
          `half or less of the property's GA4 tokens are left, so Pragnatics keeps them for the sync until ${low.toISOString()}`,
        );
      // GA4 says it left data out (sampling, an "(other)" row, truncation,
      // an empty reason, rows past one page): not exact, so neither kept nor
      // given; the stats layer keeps its range and says why.
      if (answer.incomplete) return { reason: answer.incomplete, incomplete: true };
      // Kept for later reads, awaited only within the read's time (a write
      // still running then finishes on its own). Not kept (late or failed):
      // the next read asks again.
      const kept = within(store(answer.value, at));
      track(kept);
      try {
        await reading(kept);
      } catch {
        // Late: the answer is given now.
      }
      return { value: answer.value };
    } finally {
      done();
    }
  }

  /**
   * The deadline of one read, and how a failure reads; `background`: the
   * longer deadline of its ask to GA4, which goes on after the read stopped
   * waiting (`asking`, `failedAsk`). `stop` (the ask's `signal`): the
   * caller stops waiting for GA4 then (`waiting`), though not for kept
   * answers.
   */
  function read(stop?: AbortSignal) {
    // The time limit counts from here: reading the question and kept answers,
    // waiting for earlier asks and GA4's answer all fit in it.
    const deadline = AbortSignal.timeout(timeoutMs);
    const within = bound(deadline);
    const waitUntil = stop ? AbortSignal.any([deadline, stop]) : deadline;
    const background = AbortSignal.timeout(backgroundMs);
    const asking = bound(background);
    // Keeping GA4's answer is awaited only until a little before the
    // deadline, so an answer that came in time is given in time.
    const storing = bound(AbortSignal.timeout(timeoutMs - Math.min(250, timeoutMs / 4)));
    const failedIn = (signal: AbortSignal, ms: number) => (error: unknown) =>
      signal.aborted || isTimeout(error)
        ? { reason: `GA4 did not answer within ${ms / 1000} seconds` }
        : { reason: `GA4 could not be asked: ${describeError(error).slice(0, 200)}` };
    return {
      deadline,
      within,
      waiting: bound(waitUntil),
      failed: (error: unknown) =>
        stop?.aborted && !deadline.aborted
          ? { reason: "GA4 did not answer in time; Pragnatics goes on asking, for the next view" }
          : failedIn(deadline, timeoutMs)(error),
      background,
      asking,
      storing,
      failedAsk: failedIn(background, backgroundMs),
    };
  }

  /**
   * Identical questions asked at once share one ask, which goes on after
   * every read stopped waiting; each read waits within its own time limit.
   */
  function shared<T>(same: string, within: Within, ask: () => Promise<T>): Promise<T> {
    const there = inflight.get(same) as Promise<T> | undefined;
    if (there) return within(there);
    const mine = ask();
    inflight.set(same, mine);
    void track(mine).then(() => inflight.delete(same));
    return within(mine);
  }

  /** An ask nobody else shares, going on after the read stopped waiting. */
  const alone = <T>(within: Within, ask: () => Promise<T>) =>
    shared(`alone|${Math.random()}`, within, ask);

  const range = async (ask: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
    const { db } = options;
    const c = ask.connector;
    if (c.type !== "ga4")
      return { reason: "this connector cannot be asked for a range's visitors", quiet: true };
    const { within, waiting, failed, background, asking, storing, failedAsk } = read(ask.signal);
    try {
      const config = ga4Config(c.config);
      const base = await within(rangeQuestion(db, ask));
      if (typeof base === "string") return { reason: base };
      // Exact hours: the hours of the asked days outside the window left out.
      const q = ask.window
        ? windowed(base, hourFilter(ask.start, ask.end, ask.window, zoneOf(c.config, config)))
        : base;
      if (q.never) return { visitors: 0, visits: 0, saved: false };
      const lastDay = addDays(ask.end, -1);
      const saved = await within(
        keptRow(db, c.id, ask.start, lastDay, q.key, ask.visits !== false),
      );
      if (saved?.fresh) return { ...saved.kept, saved: true };
      // A page group's long range: GA4's count of the same question and days
      // within LONG_KEPT_MS stands in so a read doesn't ask GA4 again for it in between.
      if (
        saved &&
        groupOnly(ask) &&
        daysIn(ask.start, lastDay) >= LONG_RANGE_DAYS &&
        now().getTime() - saved.readAt.getTime() <= LONG_KEPT_MS
      )
        return { ...saved.kept, saved: true, countedAt: saved.readAt.toISOString() };
      const same = `${c.id}|${ask.start}|${lastDay}|${q.key}`;
      const known = ask.window ? leftOut.get(same) : undefined;
      if (known && known.until > now().getTime()) return { reason: known.reason };
      const stop = pausedNow([c.id, `property:${config.propertyId}`], now());
      if (stop) return { reason: stop.reason };
      // The read waits within its deadline; the ask (every wait in live())
      // within the longer background one, and keeps GA4's answer.
      const answer = await shared(same, waiting, async (): Promise<RangeVisitorsAnswer> => {
        const a = await live(
          c,
          config,
          background,
          asking,
          storing,
          async (client) => {
            const r = await client.rangeUsers(
              config.propertyId,
              ask.start,
              lastDay,
              q.metric,
              q.filter,
              background,
            );
            return {
              value: { visitors: Math.round(r.users), visits: Math.round(r.sessions) },
              quota: r.quota,
              incomplete: r.incomplete,
            };
          },
          (value, at) =>
            keep(
              db,
              c.id,
              ask.start,
              lastDay,
              q,
              value,
              settledRange(lastDay, config.timeZone, at),
              at,
            ),
        ).catch(failedAsk);
        if ("incomplete" in a && a.incomplete && ask.window)
          leftOut.set(same, { until: now().getTime() + LEFT_OUT_MS, reason: a.reason });
        return "value" in a ? { ...a.value, saved: false } : { reason: a.reason };
      }).catch(failed);
      return answer;
    } catch (error) {
      return failed(error);
    }
  };

  /**
   * Every chart step's visitors in one GA4 report with the step's time
   * dimension: kept answers when fresh (each step is kept as the answer for
   * its days, as a range's), else one ask for the steps from the first to the
   * last one missing.
   */
  /**
   * Chart steps with exact instants: one
   * question per step (hourFilter), kept like a range's, the missing ones
   * asked 5 to a batchRunReports request, at most STEP_WINDOWS_MAX a read.
   */
  const windowSteps = async (
    ask: StepVisitorsAsk,
    windows: NonNullable<StepVisitorsAsk["windows"]>,
  ): Promise<StepVisitorsAnswer> => {
    const { db } = options;
    const c = ask.connector;
    const { within, waiting, failed, background, asking, storing, failedAsk } = read(ask.signal);
    try {
      const config = ga4Config(c.config);
      const zoneOn = zoneOf(c.config, config);
      const base = await within(rangeQuestion(db, ask));
      if (typeof base === "string") return { reason: base };
      const dayOf = (ms: number) =>
        today(
          zoneOn(today(zoneOn(today(config.timeZone, new Date(ms))), new Date(ms))),
          new Date(ms),
        );
      const list = [...new Set(ask.steps)].flatMap((key) => {
        const w = windows[key];
        if (!w) return [];
        const start = dayOf(Date.parse(w.from));
        const lastDay = dayOf(Date.parse(w.to) - 1);
        const q = windowed(base, hourFilter(start, addDays(lastDay, 1), w, zoneOn));
        return [{ key, start, lastDay, q }];
      });
      const visitors: Record<string, number> = {};
      const visits: Record<string, number> = {};
      if (base.never) {
        for (const x of list) visitors[x.key] = visits[x.key] = 0;
        return { visitors, visits, saved: false };
      }
      const saved = await within(keptWindows(db, c.id, list, ask.visits !== false));
      const missing = list.filter((x) => {
        const v = saved.get(x.q.key + x.start + x.lastDay);
        if (v === undefined) return true;
        visitors[x.key] = v.visitors;
        if (v.visits !== undefined) visits[x.key] = v.visits;
        return false;
      });
      if (!missing.length) return { visitors, visits, saved: true };
      const stop = pausedNow([c.id, `property:${config.propertyId}`], now());
      if (stop) return partly(visitors, visits, stop.reason);
      const asked = missing.slice(0, STEP_WINDOWS_MAX);
      const a = await alone(waiting, () =>
        live(
          c,
          config,
          background,
          asking,
          storing,
          async (client) => {
            const batches: (typeof asked)[] = [];
            for (let i = 0; i < asked.length; i += 5) batches.push(asked.slice(i, i + 5));
            const answers = await Promise.all(
              batches.map((b) =>
                client.batchRangeUsers(
                  config.propertyId,
                  b.map((x) => ({
                    startDate: x.start,
                    endDate: x.lastDay,
                    metric: x.q.metric,
                    filter: x.q.filter,
                  })),
                  background,
                ),
              ),
            );
            const value = new Map<string, Required<Kept> | string>();
            let quota: Ga4Quota | null = null;
            batches.forEach((b, i) => {
              const r = answers[i];
              if (r?.quota) quota = r.quota;
              b.forEach((x, j) => {
                const n = r?.[j];
                if (!n) return;
                value.set(
                  x.key,
                  n.incomplete ?? { visitors: Math.round(n.users), visits: Math.round(n.sessions) },
                );
              });
            });
            return { value, quota, incomplete: null };
          },
          async (value, at) => {
            for (const x of asked) {
              const v = value.get(x.key);
              if (v && typeof v !== "string")
                await keep(
                  db,
                  c.id,
                  x.start,
                  x.lastDay,
                  x.q,
                  v,
                  settledRange(x.lastDay, config.timeZone, at),
                  at,
                );
            }
          },
        ).catch(failedAsk),
      ).catch(failed);
      if (!("value" in a)) return partly(visitors, visits, a.reason);
      const why: string[] = [];
      for (const x of asked) {
        const v = a.value.get(x.key);
        if (v === undefined) continue;
        if (typeof v === "string") why.push(v);
        else {
          visitors[x.key] = v.visitors;
          visits[x.key] = v.visits;
        }
      }
      if (missing.length > asked.length)
        why.push(
          `GA4 is asked for at most ${STEP_WINDOWS_MAX} chart steps of exact hours at a time; the others are asked when the chart is read again`,
        );
      return {
        visitors,
        visits,
        saved: false,
        ...(why.length ? { missing: [...new Set(why)].join("; ") } : {}),
      };
    } catch (error) {
      return failed(error);
    }
  };

  const steps = async (ask: StepVisitorsAsk): Promise<StepVisitorsAnswer> => {
    const { db } = options;
    const c = ask.connector;
    if (c.type !== "ga4")
      return { reason: "this connector cannot be asked for a range's visitors", quiet: true };
    if (ask.windows) return windowSteps(ask, ask.windows);
    if (ask.step === "hour") return { reason: "hour steps are asked only with their exact hours" };
    const step = ask.step;
    const { within, waiting, failed, background, asking, storing, failedAsk } = read(ask.signal);
    try {
      const config = ga4Config(c.config);
      // GA4's week dimension is the ISO week (Monday to Sunday): a project
      // whose weeks start on another day can't have its week steps from it.
      if (
        step === "week" &&
        ask.steps.some((first) => new Date(`${first}T00:00:00Z`).getUTCDay() !== 1)
      )
        return { reason: NOT_ISO_WEEKS };
      const spans: Span[] = [...new Set(ask.steps)].sort().flatMap((first) => {
        const s = stepSpan(step, first, ask);
        return s ? [{ first, start: s.start, lastDay: addDays(s.end, -1) }] : [];
      });
      const q = await within(rangeQuestion(db, ask));
      if (typeof q === "string") return { reason: q };
      if (q.never) {
        const zeros = () => Object.fromEntries(spans.map((s) => [s.first, 0]));
        return { visitors: zeros(), visits: zeros(), saved: false };
      }
      // A page group's weeks and months of a long chart (LONG_RANGE_DAYS or
      // more): GA4's count within LONG_KEPT_MS stands in.
      const since =
        step !== "day" &&
        groupOnly(ask) &&
        daysIn(ask.start, addDays(ask.end, -1)) >= LONG_RANGE_DAYS
          ? new Date(now().getTime() - LONG_KEPT_MS)
          : undefined;
      const saved = await within(keptAnswers(db, c.id, q.key, spans, ask.visits !== false, since));
      const visitors: Record<string, number> = {};
      const visits: Record<string, number> = {};
      const missing: Span[] = [];
      let countedAt: Date | undefined;
      for (const s of spans) {
        const v = saved.get(`${s.start}|${s.lastDay}`);
        if (v === undefined) missing.push(s);
        else {
          visitors[s.first] = v.visitors;
          if (v.visits !== undefined) visits[s.first] = v.visits;
          if (v.countedAt && (!countedAt || v.countedAt < countedAt)) countedAt = v.countedAt;
        }
      }
      const counted = countedAt ? { countedAt: countedAt.toISOString() } : {};
      const head = missing[0];
      const tail = missing.at(-1);
      if (!head || !tail) return { visitors, visits, saved: true, ...counted };
      const stop = pausedNow([c.id, `property:${config.propertyId}`], now());
      if (stop) return partly(visitors, visits, stop.reason, counted);
      // The steps from the first missing one to the last: GA4 cuts the edge
      // steps to the asked days, as the chart does.
      const asked = spans.filter((s) => s.first >= head.first && s.first <= tail.first);
      const same = `${c.id}|${step}|${head.start}|${tail.lastDay}|${q.key}`;
      const a = await shared(same, waiting, () =>
        live(
          c,
          config,
          background,
          asking,
          storing,
          async (client) => {
            const r = await client.stepUsers(
              config.propertyId,
              head.start,
              tail.lastDay,
              STEP_DIMENSIONS[step],
              q.metric,
              q.filter,
              background,
            );
            const users = new Map<string, Required<Kept>>();
            for (const [key, n] of r.users) {
              const first = stepStart(step, key);
              if (first === null)
                throw new Error(
                  `GA4 gave a ${STEP_DIMENSIONS[step]} Pragnatics cannot read: ${key}`,
                );
              users.set(first, {
                visitors: Math.round(n),
                visits: Math.round(r.sessions.get(key) ?? 0),
              });
            }
            return {
              value: { users, thresholded: r.thresholded },
              quota: r.quota,
              incomplete: r.incomplete,
            };
          },
          (value, at) =>
            keepSteps(
              db,
              c.id,
              // Thresholded: only the steps GA4 gave are exact.
              value.thresholded ? asked.filter((s) => value.users.has(s.first)) : asked,
              value.users,
              q,
              config.timeZone,
              at,
            ),
        ).catch(failedAsk),
      ).catch(failed);
      if (!("value" in a)) return partly(visitors, visits, a.reason, counted);
      // A step without a row had no users, unless the report is subject to
      // thresholding: then GA4 may have withheld it, so it keeps its range
      // (live() turns a report that left data out into a reason).
      for (const s of asked) {
        const n = a.value.users.get(s.first);
        if (n !== undefined) {
          visitors[s.first] = n.visitors;
          visits[s.first] = n.visits;
        } else if (!a.value.thresholded) {
          visitors[s.first] = 0;
          visits[s.first] = 0;
        }
      }
      const withheld = missing.some((s) => visitors[s.first] === undefined);
      return {
        visitors,
        visits,
        saved: false,
        ...(withheld ? { missing: THRESHOLDING_NOTE } : {}),
        ...counted,
      };
    } catch (error) {
      return failed(error);
    }
  };

  /** Waits for every ask still going on (each ends by its background deadline). */
  const settle = async () => {
    while (running.size) await Promise.all([...running]);
  };

  return Object.assign(range, { steps, settle });
}

/** Waits for a promise, or rejects once the deadline passes (the work goes on, unawaited). */
type Within = <T>(work: Promise<T>) => Promise<T>;

const isTimeout = (error: unknown) =>
  (error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError";

function bound(deadline: AbortSignal): Within {
  return <T>(work: Promise<T>) => {
    // A failure after the deadline is nobody's answer: never unhandled.
    work.catch(() => {});
    if (deadline.aborted) return Promise.reject(deadline.reason);
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(deadline.reason);
      deadline.addEventListener("abort", onAbort, { once: true });
      work.then(
        (v) => {
          deadline.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          deadline.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  };
}

// ---------------------------------------------------------------------------
// Asking ahead in the sync
// ---------------------------------------------------------------------------

/** A range that one stored day, ISO week or month already answers exactly. */
export function storedExactly(start: string, end: string) {
  if (end === addDays(start, 1)) return true;
  if (new Date(`${start}T00:00:00Z`).getUTCDay() === 1 && end === addDays(start, 7)) return true;
  if (!start.endsWith("-01")) return false;
  const [y = 0, m = 1] = start.split("-").map(Number);
  return end === new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

/** A preset range asked ahead; `plain`: the same dates as whole property days, asked when its exact hours come back incomplete. */
export interface AheadRange {
  start: string;
  end: string;
  window?: { from: string; to: string };
  plain?: { start: string; end: string };
}

/**
 * The whole-site ranges the app and the MCP offer: every preset, in the
 * connector's time zone (totals ranges) and in each project's (mixed ranges),
 * with their previous period and the same period a year before. Ranges a
 * stored day, week or month answers, ranges of raw days only (counted from
 * single visits) and ranges before the property's first day are left out.
 * With `periods` (after a today job), a stored week or month is asked too:
 * the today job writes its days again but not the week or month, so the
 * stats layer no longer uses the stored one (it asks the range instead).
 * As a function (after a daily job), only the stored ones it says are not
 * fresh (staleSitePeriods): a today job of the same run may have written one
 * of their days after the daily job read them.
 */
export function aheadRanges(
  timeZones: (string | { tz: string; weekStart: WeekStart })[],
  now: Date,
  firstDay: string | null,
  copied: [string, string][],
  /**
   * The property has hours of its days: a
   * project in another time zone asks its dates as the stats layer does
   * (projectDaysAsk in @pragnatics/core, shared with it): exact hours (`window`,
   * in the property's days that hold them), or the dates as the property's
   * whole days when a day at the edges the dates hold only part of has no
   * hours (`hasHours`; left out: every day has them).
   */
  exact?: {
    propertyTz: string;
    zoneOn: (day: string) => string;
    hasHours?: (day: string) => boolean;
  },
  periods: boolean | ((start: string, end: string) => boolean) = false,
): AheadRange[] {
  const out = new Map<string, AheadRange>();
  const zones = new Map(
    timeZones.map((z) => {
      const { tz, weekStart } = typeof z === "string" ? { tz: z, weekStart: 1 as const } : z;
      return [`${tz}|${weekStart}`, { tz, weekStart }];
    }),
  );
  /** A range the stored rows answer exactly: a day always; a week or month unless `periods`. */
  const stored = (r: { start: string; end: string }) =>
    storedExactly(r.start, r.end) &&
    !(
      r.end !== addDays(r.start, 1) &&
      (typeof periods === "function" ? periods(r.start, r.end) : periods)
    );
  for (const { tz, weekStart } of zones.values()) {
    const day = today(tz, now);
    for (const preset of PRESETS) {
      const range = presetRange(preset, day, firstDay ?? undefined, weekStart);
      const all = [range];
      for (const compare of ["previous", "year"] as const) {
        try {
          const prev = compareRange(range, compare, preset);
          if (prev) all.push(prev);
        } catch {
          // A year earlier needs a range of a year or less.
        }
      }
      for (const asked of all) {
        let r: AheadRange = asked;
        if (exact && tz !== exact.propertyTz) {
          const ask = projectDaysAsk(
            asked,
            tz,
            exact.zoneOn,
            exact.hasHours ?? (() => true),
            now.getTime(),
          );
          r = ask.window
            ? {
                ...ask,
                // GA4 may leave data out of a long range's exact hours: the
                // stats layer then asks the dates as the property's whole days.
                ...(storedExactly(asked.start, asked.end) || (firstDay && asked.end <= firstDay)
                  ? {}
                  : { plain: { start: asked.start, end: asked.end } }),
              }
            : { start: ask.start, end: ask.end };
          if (!ask.window && stored(r)) continue;
        } else if (stored(r)) continue;
        if (firstDay && r.end <= firstDay) continue;
        let totalsDay = false;
        for (let d = r.start; d < r.end && !totalsDay; d = addDays(d, 1))
          totalsDay = !inSpans(copied, d);
        if (totalsDay) out.set(`${r.start}|${r.end}|${r.window?.from ?? ""}`, r);
      }
    }
  }
  return [...out.values()];
}

/**
 * The site's stored weeks and months ("2026-11-30|2026-12-07") the stats layer
 * does not use: read (totals_day_state, kind site, read_at) before a later
 * write of one of their days that could still change then (totals_days.read_at,
 * from 3 days before the read's UTC day), as stalePeriods in packages/stats.
 */
export async function staleSitePeriods(db: Database, connectorId: string): Promise<Set<string>> {
  const rows = await db.execute<{ start: string; end: string }>(sql`
    select st.start::varchar as start, (case when st.period = 'week' then st.start + 7
        else (st.start + interval '1 month')::date end)::varchar as end
    from totals_day_state st
    where st.connector_id = ${connectorId} and st.kind = 'site' and st.period in ('week', 'month')
      and exists (select 1 from totals_days d where d.connector_id = st.connector_id
        and d.date >= greatest(st.start, (st.read_at at time zone 'UTC')::date - 3)
        and d.date < (case when st.period = 'week' then st.start + 7
          else (st.start + interval '1 month')::date end)
        and d.read_at > st.read_at)`);
  return new Set([...rows].map((r) => `${r.start}|${r.end}`));
}

/**
 * The property's days with hours as the stats layer counts them (the copy
 * profile, packages/analytics): `any` when some day has them; `lacking`, the
 * stored days that don't (no complete hours read, or traffic but no hour
 * rows: GA4 can answer an hourly read with no rows for an older day).
 */
export async function hourDays(db: Pick<Database, "execute">, connectorId: string) {
  // A day with hours: read complete, with hour rows or no traffic that day.
  const rows = await db.execute<{ day: string; hours: boolean }>(sql`
    with done as (
      select s.start from totals_day_state s
      where s.connector_id = ${connectorId} and s.period = 'day' and s.kind = 'hours:site'
        and s.complete
        and (exists (select 1 from totals_hours h
              where h.connector_id = s.connector_id and h.date = s.start and h.kind = 'site')
          or not exists (select 1 from totals_days d
            where d.connector_id = s.connector_id and d.date = s.start
              and (coalesce(d.visits, 0) > 0 or coalesce(d.pageviews, 0) > 0
                or coalesce(d.events, 0) > 0 or coalesce(d.key_events, 0) > 0))))
    select start::varchar as day, true as hours from done
    union all
    select d.date::varchar, false from totals_days d
    where d.connector_id = ${connectorId} and d.date not in (select start from done)`);
  const list = [...rows];
  return {
    any: list.some((r) => r.hours),
    lacking: new Set(list.filter((r) => !r.hours).map((r) => r.day)),
  };
}

/**
 * Asks GA4 ahead for the whole site's visitors of the preset ranges that have
 * no fresh answer: after a daily job, with the sync's client, and after a
 * today job only the ranges that hold its days (`from`). Stops at
 * RANGE_AHEAD_MAX asks, when half of a token budget is used, or at the run's
 * end. Never throws: a failure only leaves those ranges to be asked live.
 */
export async function askRangeVisitorsAhead(ctx: {
  db: Database;
  connectorId: string;
  config: Ga4Config;
  /** The property's time zone on a day (ga4ZoneOn); left out: its time zone now. */
  zoneOn?: (day: string) => string;
  client: Ga4Client;
  firstDay: string | null;
  copied: [string, string][];
  now: () => Date;
  timeLeft: () => boolean;
  log: (message: string) => void;
  signal?: AbortSignal;
  /** After a today job: only ranges whose last property day is this day or later. */
  from?: string;
}): Promise<{ asked: number; kept: number }> {
  const out = { asked: 0, kept: 0 };
  /** Checked before every request: the latest quota GA4 gave the sync's client. */
  const low = () => {
    if (!lowBudget(ctx.client.quota, ctx.config.serviceLevel, ctx.now())) return false;
    if (out.asked)
      ctx.log("GA4 range visitors: half of a token budget is used; the rest are asked later");
    return true;
  };
  try {
    if (low()) return out;
    const hours = await hourDays(ctx.db, ctx.connectorId);
    // After a daily job: a today job of the same run may have written days
    // of a stored week or month again since (Monday's run, Sunday).
    const stale = ctx.from ? null : await staleSitePeriods(ctx.db, ctx.connectorId);
    const zones = await ctx.db
      .select({ tz: schema.projects.timeZone, weekStart: schema.projects.weekStart })
      .from(schema.projectConnectors)
      .innerJoin(schema.projects, eq(schema.projects.id, schema.projectConnectors.projectId))
      .where(eq(schema.projectConnectors.connectorId, ctx.connectorId));
    const ranges = aheadRanges(
      [
        ctx.config.timeZone,
        ...zones.map((z) => ({ tz: z.tz, weekStart: z.weekStart as WeekStart })),
      ],
      ctx.now(),
      ctx.firstDay,
      ctx.copied,
      hours.any
        ? {
            propertyTz: ctx.config.timeZone,
            zoneOn: ctx.zoneOn ?? (() => ctx.config.timeZone),
            hasHours: (day) => !hours.lacking.has(day),
          }
        : undefined,
      stale ? (start, end) => stale.has(`${start}|${end}`) : true,
    );
    const site: RangeQuestion = { metric: "activeUsers", filter: null, key: "site", never: false };
    for (const r of ranges) {
      if (out.asked >= RANGE_AHEAD_MAX || !ctx.timeLeft()) break;
      const lastDay = addDays(r.end, -1);
      if (ctx.from && lastDay < ctx.from) continue;
      const q = r.window
        ? windowed(
            site,
            hourFilter(r.start, r.end, r.window, ctx.zoneOn ?? (() => ctx.config.timeZone)),
          )
        : site;
      if ((await keptAnswer(ctx.db, ctx.connectorId, r.start, lastDay, q.key, false)) !== null) {
        out.kept++;
        continue;
      }
      if (low()) break;
      const answer = await ctx.client.rangeUsers(
        ctx.config.propertyId,
        r.start,
        lastDay,
        q.metric,
        q.filter,
        ctx.signal,
      );
      out.asked++;
      const at = ctx.now();
      // GA4 held data back from the exact hours: the dates as whole property
      // days, the answer the stats layer falls back to.
      if (answer.incomplete && r.plain && out.asked < RANGE_AHEAD_MAX) {
        const p = r.plain;
        const pLast = addDays(p.end, -1);
        if (
          (await keptAnswer(ctx.db, ctx.connectorId, p.start, pLast, site.key, false)) === null &&
          !low()
        ) {
          const whole = await ctx.client.rangeUsers(
            ctx.config.propertyId,
            p.start,
            pLast,
            site.metric,
            site.filter,
            ctx.signal,
          );
          out.asked++;
          if (!whole.incomplete)
            await keep(
              ctx.db,
              ctx.connectorId,
              p.start,
              pLast,
              site,
              { visitors: Math.round(whole.users), visits: Math.round(whole.sessions) },
              settledRange(pLast, ctx.config.timeZone, at),
              at,
            );
        }
      }
      // GA4 held data back: not exact, not kept (a read asks again).
      if (!answer.incomplete)
        await keep(
          ctx.db,
          ctx.connectorId,
          r.start,
          lastDay,
          q,
          { visitors: Math.round(answer.users), visits: Math.round(answer.sessions) },
          settledRange(lastDay, ctx.config.timeZone, at),
          at,
        );
    }
  } catch (error) {
    ctx.log(`GA4 range visitors: stopped asking ahead (${describeError(error).slice(0, 200)})`);
  }
  if (out.asked) ctx.log(`GA4 range visitors: asked ${out.asked} preset ranges ahead`);
  return out;
}
