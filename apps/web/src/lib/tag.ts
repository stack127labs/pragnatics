// The Pragnatics script (connector type `pragnatics`, docs/script-tracker.md):
// Pragnatics' own tag. Site owners paste one <script> into their pages and
// visits come straight in, with no key and no sync. The words, checks and
// queries the add form, the install screen and the connector page share, kept
// here so they can be tested without React.
//
//   POST  …/connectors  { type: "pragnatics", name, hostnames }              → ConnectorAdded
//   GET   …/connectors/CONNECTOR/tag-status                             → TagStatus
//   POST  …/connectors/CONNECTOR/tag-check  {}                          → TagCheck
//   GET   …/connectors/CONNECTOR/settings                               → ConnectorSettings
//   PATCH …/connectors/CONNECTOR/settings  { saltPeriod?, filterBots?, respectDnt?, respectGpc? }
//
// The allowed domains are the project's hostnames (its page rules): a new
// website connector copies them and its settings never change them, so they
// are only changed in Project settings.

import { type Query, type QueryClient, queryOptions } from "@tanstack/react-query";
import { ApiError, api, type ConnectorAddBody } from "./api.ts";
import type { ConnectorSetting } from "./connector-detail.ts";
import { connectorPath } from "./connector-detail.ts";
import { parseList } from "./page-rules.ts";

// ---------------------------------------------------------------------------
// Status: GET …/connectors/CONNECTOR/tag-status
// ---------------------------------------------------------------------------

export type GeoSource = "dbip" | "maxmind" | "none";

export interface TagStatus {
  siteId: string;
  /** Where the script file is served: `https://PRAGNATICS-HOST/p.js`. */
  scriptUrl: string;
  /** Where the script sends hits. */
  collectUrl: string;
  /** The whole <script> tag to paste, built by the server. */
  snippet: string;
  /** The newest hit kept; null before the first. */
  lastHitAt: string | null;
  /** Page views and events kept in the last 24 hours. */
  hitsLast24h: number;
  /**
   * Hits dropped in the last 24 hours, by reason. `invalid`: the database
   * refused them for their data; `lost`: not kept while the database was down
   * or too much was waiting.
   */
  dropped24h: DroppedCounts;
  geo: { source: GeoSource; updatedAt: string | null; credit: GeoCredit | null };
  /**
   * Set when hits come through a proxy the server doesn't trust, so every
   * visitor looks like the same person. Shown as the server words it.
   */
  proxyWarning: string | null;
  /** A softer note: hits come from a local or private address without forwarding headers. */
  proxyNote: string | null;
}

export type DropReason = "bots" | "domains" | "optOut" | "rateLimited" | "invalid" | "lost";
export type DroppedCounts = Record<DropReason, number>;

/** The credit a location database's licence asks for, shown as a link. */
export interface GeoCredit {
  text: string;
  url: string;
}

/**
 * The line after Create. The server's message names the tag by its site ID
 * ("Added Pragnatics for EYLkAQRWmpmIjM-d"), which means nothing to a site
 * owner, so the screen says it in its own words.
 */
export const tagAddedLine = (connector: { primary: boolean }) =>
  `Added. Visits are counted as soon as the snippet below is on your site's pages.${
    connector.primary ? " It is the project's primary website analytics connector." : ""
  }`;

export const tagStatusPath = (projectId: string, connectorId: string) =>
  `${connectorPath(projectId, connectorId)}/tag-status`;

/** How often the install screen and the connector page ask while they are open. */
export const TAG_POLL_MS = 5_000;

/** A 404: the connector was removed (here or elsewhere), so asking again can't help. */
export const isGone = (error: unknown) => error instanceof ApiError && error.status === 404;

/** Every 5 seconds, until the connector is gone. */
export const tagPollInterval = (query: Pick<Query, "state">) =>
  isGone(query.state.error) ? false : TAG_POLL_MS;

/**
 * Asked every 5 seconds while a screen that uses it is open (and the tab is
 * visible). Closing the screen removes its observer, which stops the asking;
 * so does a 404 (the connector was removed), which is not asked again.
 */
export const tagStatusQuery = (projectId: string, connectorId: string) =>
  queryOptions({
    queryKey: ["tag-status", projectId, connectorId],
    queryFn: () => api<TagStatus>(tagStatusPath(projectId, connectorId)),
    refetchInterval: tagPollInterval,
    refetchIntervalInBackground: false,
    retry: (failures, error) => !isGone(error) && failures < 3,
  });

/** "14:03": hours and minutes on a 24-hour clock, in the browser's time zone (the check's time). */
export const hhmm = (date: Date) =>
  `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

const DAY = 86_400_000;

/** Format options in the project's time zone; the browser's when it has none or it is unknown. */
function inZone(timeZone: string | undefined): { timeZone?: string } {
  if (!timeZone) return {};
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
    return { timeZone };
  } catch {
    return {};
  }
}

/**
 * The last hit's time in the project's time zone, as the sync history writes
 * times: "2:03 PM" within the last day, else "5 Dec, 2:03 PM" (in the
 * reader's locale).
 */
export function lastHitTime(
  iso: string,
  now = Date.now(),
  locale?: string,
  timeZone?: string,
): string {
  const date = new Date(iso);
  const zone = inZone(timeZone);
  const time = date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit", ...zone });
  if (now - date.getTime() < DAY) return time;
  const day = date.toLocaleDateString(locale, { day: "numeric", month: "short", ...zone });
  return `${day}, ${time}`;
}

const count = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export const WAITING_LINE = "Waiting for the first visit…";

/** Said to screen readers only when the state changes, never on each answer. */
export const STATE_WAITING = "Waiting for the first visit";
export const STATE_RECEIVING = "Receiving data";
export const STATE_QUIET = "No data in the last 24 hours";

/**
 * Quiet: the last hit is 24 hours old or more, by its own time (never by the
 * hourly count, which starts at a whole hour and so goes quiet up to an hour early).
 */
export function quietSince(lastHitAt: string, now = Date.now()): boolean {
  const t = new Date(lastHitAt).getTime();
  return Number.isFinite(t) && now - t >= DAY;
}

/**
 * The live status line: waiting until the first hit, then receiving while
 * hits came in the last 24 hours, else quiet (the script may be gone from
 * the site: `receiving` is false, so the site check shows again). Hits are
 * pageviews and events, so the count says so (not "visits").
 */
export function tagStatusLine(
  status: Pick<TagStatus, "lastHitAt" | "hitsLast24h">,
  now = Date.now(),
  locale?: string,
  timeZone?: string,
): { receiving: boolean; quiet?: true; text: string } {
  if (!status.lastHitAt) return { receiving: false, text: WAITING_LINE };
  const last = lastHitTime(status.lastHitAt, now, locale, timeZone);
  if (quietSince(status.lastHitAt, now))
    return {
      receiving: false,
      quiet: true,
      text: `${STATE_QUIET} (last hit ${last}). Check that the script is still on your site.`,
    };
  // The count is by whole hours, so it can miss a hit from just under 24 hours ago: then no count.
  const hits =
    status.hitsLast24h > 0
      ? `, ${count(status.hitsLast24h, "pageview or event", "pageviews and events")} in 24 hours`
      : "";
  return { receiving: true, text: `${STATE_RECEIVING}: last hit ${last}${hits}` };
}

/**
 * The script's card in the connectors list: the live state in a word or two,
 * with the list's dot colours. Undefined status (not answered yet): null,
 * and the card keeps its own line.
 */
export function tagCardStatus(
  status: Pick<TagStatus, "lastHitAt" | "hitsLast24h"> | undefined,
  now = Date.now(),
): { tone: "ok" | "idle"; short: string } | null {
  if (!status) return null;
  if (!status.lastHitAt) return { tone: "idle", short: "Waiting for the first visit" };
  if (quietSince(status.lastHitAt, now)) return { tone: "idle", short: "No data in 24 hours" };
  return { tone: "ok", short: "Receiving data" };
}

/** Each reason in plain words, in the order the line says them. */
const DROPPED_WORDS: { reason: DropReason; words: (n: number) => string }[] = [
  { reason: "bots", words: (n) => count(n, "bot", "bots") },
  { reason: "domains", words: (n) => `${n.toLocaleString("en-US")} from other domains` },
  { reason: "optOut", words: (n) => `${n.toLocaleString("en-US")} opted out` },
  { reason: "rateLimited", words: (n) => `${n.toLocaleString("en-US")} too many at once` },
  { reason: "invalid", words: (n) => `${n.toLocaleString("en-US")} with unreadable data` },
  { reason: "lost", words: (n) => `${n.toLocaleString("en-US")} lost while the server was busy` },
];

/**
 * The quiet line under the status: what was left out in the last 24 hours,
 * only the reasons that happened; null while nothing was. A reason missing
 * from the answer (an older server) counts as none.
 */
export function droppedLine(dropped: Partial<DroppedCounts>): string | null {
  const parts = DROPPED_WORDS.filter(({ reason }) => (dropped[reason] ?? 0) > 0).map(
    ({ reason, words }) => words(dropped[reason] ?? 0),
  );
  return parts.length ? `Ignored in 24 hours: ${parts.join(" · ")}` : null;
}

/** The warning, in two parts round its link to Project settings. */
export const DOMAIN_WARNING = {
  before: "Visits from other domains are being ignored. Add the domain in ",
  link: "Project settings",
  after: " if it's yours.",
} as const;

/** Said when hits from other domains were dropped in the last 24 hours. */
export const domainWarning = (dropped: TagStatus["dropped24h"]) =>
  dropped.domains > 0 ? DOMAIN_WARNING : null;

/** Where countries come from, and the credit DB-IP's licence (CC BY 4.0) asks for. */
export function geoLine(
  geo: TagStatus["geo"],
  formatDate: (iso: string) => string,
): { text: string; credit: GeoCredit | null } {
  if (geo.source === "none")
    return {
      text: "No location database yet. Visits are counted without a country.",
      credit: null,
    };
  const name = geo.source === "dbip" ? "DB-IP Lite" : "MaxMind GeoLite2";
  const updated = geo.updatedAt ? `, updated ${formatDate(geo.updatedAt)}` : "";
  return { text: `Locations from ${name}${updated}`, credit: creditOf(geo.credit) };
}

/** The credit as a link, when it has words and a web address to link to. */
function creditOf(credit: unknown): GeoCredit | null {
  if (!credit || typeof credit !== "object") return null;
  const { text, url } = credit as Partial<GeoCredit>;
  if (typeof text !== "string" || !text.trim() || typeof url !== "string") return null;
  return /^https?:\/\//.test(url) ? { text, url } : null;
}

// ---------------------------------------------------------------------------
// Checking the site: POST …/connectors/CONNECTOR/tag-check
// ---------------------------------------------------------------------------

export type TagCheckResult =
  | "not_found"
  | "wont_run"
  | "wrong_site_id"
  | "domain_not_allowed"
  | "csp_blocks"
  | "ok"
  | "unreachable";

/** WontRunReason in @pragnatics/site-reader. */
export type WontRunReason = "consent" | "type" | "module" | "nomodule";

/** The server's look at the site's page for the script (it may answer from a recent look). */
export interface TagCheck {
  checkedAt: string;
  url: string;
  domain: string;
  /** The same result as a check a moment ago; shown no differently. */
  cached: boolean;
  result: TagCheckResult;
  /** Plain words for site owners, written by the server: shown as they are. */
  message: string;
  detail: {
    status?: number;
    foundSiteId?: string;
    /**
     * For wont_run, why browsers don't run the snippet: type="text/plain" (a consent
     * tool holds it back), another type, type="module", or nomodule.
     */
    reason?: WontRunReason;
    blocked?: ("script" | "send")[];
    directive?: string;
  };
}

export const tagCheckPath = (projectId: string, connectorId: string) =>
  `${connectorPath(projectId, connectorId)}/tag-check`;

/** Said when the check itself failed (not a 400 or 404, which say their own words). */
export const CHECK_FAILED = "Could not check your site just now.";

/** The reload button's name, for screen readers and as its tooltip. */
export const CHECK_LABEL = "Check your site again";

/**
 * The check under the waiting line's reload button: nothing yet, running,
 * the server's answer, or the request failed. `domain` is the site the
 * screen named while it ran; the answer's own domain is the page's after
 * redirects, which may be another site.
 */
export type CheckState =
  | { state: "idle" }
  | { state: "checking"; domain: string | null }
  | { state: "done"; domain: string | null; check: TagCheck }
  | { state: "failed"; domain: string | null; message: string };

/**
 * The site the screen names for a check: the project's first domain, the one
 * whose home page the server opens (the last check's while none is known).
 */
export function checkDomain(previous: CheckState, hostnames: string[] | undefined): string | null {
  return hostnames?.[0] ?? (previous.state === "idle" ? null : previous.domain);
}

/**
 * One press of reload: asks tag-status again at once (a hit that just came
 * shows straight away; the 5-second polling goes on as before) and asks the
 * server to check the site. Never throws: a failure is a state.
 */
export async function runTagCheck(
  client: QueryClient,
  projectId: string,
  connectorId: string,
  domain: string | null,
): Promise<CheckState> {
  void client.refetchQueries({ queryKey: tagStatusQuery(projectId, connectorId).queryKey });
  try {
    const check = await api<TagCheck>(tagCheckPath(projectId, connectorId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!check || typeof check.message !== "string" || typeof check.result !== "string")
      return { state: "failed", domain, message: CHECK_FAILED };
    return { state: "done", domain, check };
  } catch (e) {
    // The server's own words for a refused address, a missing tag, or a busy check (429).
    const own =
      e instanceof ApiError &&
      (e.status === 400 || e.status === 404 || e.status === 429) &&
      e.message.trim();
    return { state: "failed", domain, message: own || CHECK_FAILED };
  }
}

/** ok: neutral with a check; unreachable and a failed request: a quiet warning; the rest: amber. */
export type CheckTone = "ok" | "muted" | "warn";

export interface CheckView {
  tone: CheckTone;
  /** The short headline, in parts round the domain (shown bold). */
  headline: { before: string; domain: string | null; after: string };
  /** "checked 14:03"; null when the request failed. */
  time: string | null;
  /** The server's words; null when the request failed. */
  message: string | null;
  /** What screen readers hear once per press: "Checked: script not found on example.com". */
  announce: string;
}

const HEADLINES: Record<TagCheckResult, (d: string) => [string, string, string]> = {
  ok: (d) => ["Script found on ", d, ""],
  not_found: (d) => ["Script not found on ", d, ""],
  wont_run: (d) => ["Script won't run on ", d, ""],
  wrong_site_id: (d) => ["Wrong site ID on ", d, ""],
  // Two causes (a redirect to another host, or data-domains leaving it out): the server's
  // message says which, so the headline only says what happens.
  domain_not_allowed: (d) => ["Visits from ", d, " won't be counted"],
  csp_blocks: (d) => ["Security policy blocks the script on ", d, ""],
  unreachable: (d) => ["Could not check ", d, ""],
};

const TONES: Record<TagCheckResult, CheckTone> = {
  ok: "ok",
  unreachable: "muted",
  not_found: "warn",
  wont_run: "warn",
  wrong_site_id: "warn",
  domain_not_allowed: "warn",
  csp_blocks: "warn",
};

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** What the result area shows for a finished check; null while idle or checking. */
export function checkView(check: CheckState): CheckView | null {
  if (check.state === "failed")
    return {
      tone: "muted",
      headline: { before: check.message, domain: null, after: "" },
      time: null,
      message: null,
      announce: check.message.replace(/\.$/, ""),
    };
  if (check.state !== "done") return null;
  const { result, message, checkedAt } = check.check;
  // A page that couldn't be checked is named as asked: after a redirect, the
  // answer's domain is another site's.
  const domain =
    result === "unreachable" ? (check.domain ?? check.check.domain) : check.check.domain;
  const words = HEADLINES[result] as ((d: string) => [string, string, string]) | undefined;
  // A result this screen doesn't know yet (a newer server): its own words, amber.
  const [before, name, after] = words ? words(domain) : ["Checked ", domain, ""];
  const date = new Date(checkedAt);
  return {
    tone: TONES[result] ?? "warn",
    headline: { before, domain: name, after },
    time: Number.isNaN(date.getTime()) ? null : `checked ${hhmm(date)}`,
    message: message.trim() || null,
    announce: !words
      ? `Checked ${domain}`
      : result === "unreachable"
        ? `${before}${name}${after}`
        : `Checked: ${lowerFirst(`${before}${name}${after}`)}`,
  };
}

/** "Checking example.com…" while the check runs. */
export const checkingLine = (domain: string | null) => `Checking ${domain ?? "your site"}…`;

/** In the result's place before the first press: what the reload button beside it does. */
export const checkHint = (domain: string | null) =>
  `Press reload to check ${domain ?? "your site"} for the Pragnatics script.`;

// ---------------------------------------------------------------------------
// The proxy: a warning or a note from the server, about PRAGNATICS_TRUST_PROXY
// ---------------------------------------------------------------------------

/** Shown on the tag install block so site owners know visitor counts are cookieless estimates before comparing tools. */
export const VISITOR_ESTIMATE_NOTE =
  "Visitor counts are cookieless estimates: people sharing a network and browser can count as one, and switching networks or periodic resets can count one person twice. Behind a reverse proxy or tunnel, set PRAGNATICS_TRUST_PROXY so real visitor addresses reach Pragnatics.";

/** The warning when there is one, else the note, else nothing. */
export function proxyNotice(
  status: Partial<Pick<TagStatus, "proxyWarning" | "proxyNote">> | undefined,
): { tone: "warning" | "note"; text: string } | null {
  const warning = status?.proxyWarning?.trim();
  if (warning) return { tone: "warning", text: warning };
  const note = status?.proxyNote?.trim();
  return note ? { tone: "note", text: note } : null;
}

/**
 * Puts the snippet on the clipboard; false when the browser has no clipboard
 * (a plain http address) or refused (a denied permission), so the screen can
 * try selecting the code instead.
 */
export async function copyText(
  text: string,
  clipboard: Pick<Clipboard, "writeText"> | undefined = globalThis.navigator?.clipboard,
): Promise<boolean> {
  if (!clipboard) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** The parts of `document` the copy fallback uses. */
export interface SelectionDocument {
  createRange(): Pick<Range, "selectNodeContents">;
  getSelection(): Pick<Selection, "removeAllRanges" | "addRange"> | null;
  execCommand(command: "copy"): boolean;
}

/**
 * Without the clipboard API (plain http): selects the code and asks the
 * browser to copy the selection. True when it did; on false the code stays
 * selected, so Ctrl+C or Cmd+C copies it.
 */
export function selectAndCopy(
  node: Node | null,
  doc: SelectionDocument | undefined = globalThis.document as SelectionDocument | undefined,
): boolean {
  const selection = doc?.getSelection();
  if (!doc || !node || !selection) return false;
  const range = doc.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range as Range);
  let ok = false;
  try {
    ok = doc.execCommand("copy");
  } catch {
    ok = false;
  }
  if (ok) selection.removeAllRanges();
  return ok;
}

export const COPIED = "Copied";
export const COPY_FAILED = "The code is selected. Press Ctrl+C or Cmd+C to copy.";

/**
 * An example tag with options, built from the real snippet: the options go
 * before its closing `></script>`. Without the snippet yet, the same shape
 * with placeholders.
 */
export const EXAMPLE_OPTIONS = 'data-domains="example.com,www.example.com"';
export function exampleSnippet(snippet: string | undefined): string {
  const tag = snippet?.trim();
  if (tag && /><\/script>$/.test(tag))
    return tag.replace(/\s*><\/script>$/, ` ${EXAMPLE_OPTIONS}></script>`);
  return `<script defer referrerpolicy="no-referrer" src="…/p.js" data-site="…" ${EXAMPLE_OPTIONS}></script>`;
}

// ---------------------------------------------------------------------------
// Domains: the hostnames allowed to send hits
// ---------------------------------------------------------------------------

/** At most this many, as for the project's page rules. */
export const MAX_DOMAINS = 50;

/** A hostname: letters, digits and hyphens in dot-separated labels, or localhost. */
const HOSTNAME =
  /^(?=.{1,253}$)(?:localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/;

/** A typed domain as a hostname: `https://www.example.com/blog` is `www.example.com`. */
export function domainOf(text: string): string {
  let value = text.trim().toLowerCase();
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  value = value.split(/[/?#]/)[0] ?? "";
  value = value.replace(/:\d+$/, "").replace(/\.$/, "");
  return value;
}

/**
 * The typed domains (split by commas, spaces or lines) as hostnames, each
 * once, or the message under the field.
 */
export function parseDomains(text: string): { domains: string[] } | { error: string } {
  const domains: string[] = [];
  for (const part of parseList(text)) {
    const domain = domainOf(part);
    if (!HOSTNAME.test(domain))
      return { error: `"${part}" is not a domain. Enter domains like example.com` };
    if (!domains.includes(domain)) domains.push(domain);
  }
  if (!domains.length) return { error: "Enter at least one domain, like example.com" };
  if (domains.length > MAX_DOMAINS) return { error: `Enter ${MAX_DOMAINS} domains or fewer` };
  return { domains };
}

/**
 * The add body from the form, or the domain field's message. A project that
 * has hostnames already gives them (the server copies the project's page
 * rules, so typed domains would be ignored); only a project without any
 * takes the typed ones.
 */
export function pragnaticsAddBody(
  projectHostnames: string[] | undefined,
  domainsText: string,
  name: string,
): { body: Extract<ConnectorAddBody, { type: "pragnatics" }> } | { error: string } {
  if (projectHostnames?.length)
    return { body: { type: "pragnatics", name, hostnames: projectHostnames } };
  const parsed = parseDomains(domainsText);
  if ("error" in parsed) return parsed;
  return { body: { type: "pragnatics", name, hostnames: parsed.domains } };
}

/** The domains as one line: "example.com, www.example.com". */
export const domainList = (hostnames: string[] | undefined) => (hostnames ?? []).join(", ");

/** Said under the read-only domains, before its link to Project settings. */
export const PROJECT_DOMAINS = "These are the project's domains. Change them in";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type SaltPeriod = "daily" | "weekly" | "monthly" | "never";

export const SALT_PERIODS: { value: SaltPeriod; label: string; line: string }[] = [
  { value: "daily", label: "Daily", line: "Most private. The same person counts as new each day." },
  { value: "weekly", label: "Weekly", line: "The same person counts as new each week." },
  {
    value: "monthly",
    label: "Monthly",
    line: "The default. The same person counts as new each month.",
  },
  {
    value: "never",
    label: "Never",
    line: "Most accurate across months, less private. Your privacy policy may need to mention it.",
  },
];

export const isSaltPeriod = (value: unknown): value is SaltPeriod =>
  SALT_PERIODS.some((p) => p.value === value);

/** What the settings form changes. The domains are shown, never sent (see the top). */
export interface TagSettings {
  saltPeriod: SaltPeriod;
  filterBots: boolean;
  respectDnt: boolean;
  respectGpc: boolean;
}

export const DEFAULT_TAG_SETTINGS: TagSettings = {
  saltPeriod: "monthly",
  filterBots: true,
  respectDnt: false,
  respectGpc: false,
};

const find = (settings: ConnectorSetting[], key: string) => settings.find((s) => s.key === key);

/** The allowed domains from the settings answer, as one line. */
export function tagDomainsOf(settings: ConnectorSetting[]): string {
  const hostnames = find(settings, "hostnames")?.value;
  return Array.isArray(hostnames) ? domainList(hostnames.map(String)) : "";
}

/** The form's start from the settings answer; a missing value is the default. */
export function tagSettingsOf(settings: ConnectorSetting[]): TagSettings {
  const salt = find(settings, "saltPeriod")?.value;
  const bots = find(settings, "filterBots")?.value;
  const dnt = find(settings, "respectDnt")?.value;
  const gpc = find(settings, "respectGpc")?.value;
  return {
    saltPeriod: isSaltPeriod(salt) ? salt : DEFAULT_TAG_SETTINGS.saltPeriod,
    filterBots: typeof bots === "boolean" ? bots : DEFAULT_TAG_SETTINGS.filterBots,
    respectDnt: typeof dnt === "boolean" ? dnt : DEFAULT_TAG_SETTINGS.respectDnt,
    respectGpc: typeof gpc === "boolean" ? gpc : DEFAULT_TAG_SETTINGS.respectGpc,
  };
}

export type TagChanges = Partial<TagSettings>;

/** What to send with PATCH: only what changed. */
export function tagChanges(start: TagSettings, draft: TagSettings): TagChanges {
  const changes: TagChanges = {};
  if (draft.saltPeriod !== start.saltPeriod) changes.saltPeriod = draft.saltPeriod;
  if (draft.filterBots !== start.filterBots) changes.filterBots = draft.filterBots;
  if (draft.respectDnt !== start.respectDnt) changes.respectDnt = draft.respectDnt;
  if (draft.respectGpc !== start.respectGpc) changes.respectGpc = draft.respectGpc;
  return changes;
}

/** Any field differs from its start: Save turns on. */
export const tagEdited = (start: TagSettings, draft: TagSettings) =>
  start.saltPeriod !== draft.saltPeriod ||
  start.filterBots !== draft.filterBots ||
  start.respectDnt !== draft.respectDnt ||
  start.respectGpc !== draft.respectGpc;

// ---------------------------------------------------------------------------
// Advanced: the script's options, explained here (its guide is not public)
// ---------------------------------------------------------------------------

/** Attributes on the <script> tag. */
export const SCRIPT_ATTRIBUTES: { name: string; line: string }[] = [
  {
    name: "data-domains",
    line: "Count only on these domains, comma separated. Other pages send nothing.",
  },
  {
    name: "data-keep-params",
    line: "Query parameters (after ?) to send, comma separated. Others never leave the browser, except UTM tags and the kind of ad click.",
  },
  {
    name: "data-exclude-search",
    line: "Leave the whole query string out of page addresses, UTM tags too.",
  },
  {
    name: "data-auto-track",
    line: 'Set to "false" to stop counting page views by itself; send them from your own code.',
  },
  { name: "data-api", line: "Send visits to another address, such as a proxy on your own domain." },
];

/** More the script can do: tag attributes, page attributes, its JS API and the opt-out. */
export const SCRIPT_EXTRAS: { code: string; line: string }[] = [
  {
    code: 'data-hash="true"',
    line: "Count a change of the #part of the page address as a new page view (the #part itself is never sent).",
  },
  {
    code: 'data-before-send="myFunction"',
    line: "Your function can change or drop hits. Until it loads, the script drops hits.",
  },
  {
    code: 'data-pragnatics-event="signup"',
    line: "On a button or link: sends an event with that name when it is clicked.",
  },
  {
    code: 'pragnatics.track("signup", { plan: "pro" })',
    line: "Sends an event from your own code, with optional details.",
  },
  {
    code: 'localStorage.setItem("pragnatics.disabled", "1")',
    line: "Run by a visitor in their browser's console: their visits stop being counted.",
  },
];
