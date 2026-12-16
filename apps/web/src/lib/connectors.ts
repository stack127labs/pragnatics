// Connectors: where a project gets its numbers from (docs/brand-and-design.md,
// "Words"). The service names match `serviceName` in packages/connectors.

import { queryOptions } from "@tanstack/react-query";
import {
  type AdType,
  ApiError,
  api,
  type Connector,
  type ConnectorType,
  type Project,
  type ProjectConnector,
} from "./api.ts";

export interface Service {
  type: ConnectorType;
  name: string;
  /** One line on the add screen's cards. */
  line: string;
  /** Still settling: shown with a Beta badge in Connectors screens. */
  beta?: true;
}

export const SERVICES: Record<ConnectorType, Service> = {
  umami: { type: "umami", name: "Umami", line: "Visitors, pages and events from your Umami." },
  pragnatics: {
    type: "pragnatics",
    name: "Pragnatics script",
    line: "Count visits with Pragnatics' own script.",
  },
  ga4: {
    type: "ga4",
    name: "Google Analytics 4",
    line: "Visitors, pages and key events from a GA4 property.",
    beta: true,
  },
  gsc: {
    type: "gsc",
    name: "Google Search Console",
    line: "Google searches, clicks and positions.",
  },
  bing: {
    type: "bing",
    name: "Bing Webmaster Tools",
    line: "Bing searches, clicks and crawl problems.",
  },
  github: { type: "github", name: "GitHub", line: "Stars, traffic, issues and releases." },
  adsense: {
    type: "adsense",
    name: "Google AdSense",
    line: "Ad revenue per day and per page, with RPM.",
  },
  mediavine: {
    type: "mediavine",
    name: "Mediavine",
    line: "Ad revenue per day and per page, with RPM.",
  },
  ezoic: { type: "ezoic", name: "Ezoic", line: "Ad revenue per day and per page, with RPM." },
  raptive: {
    type: "raptive",
    name: "Raptive",
    line: "Ad revenue per day and per page, with RPM.",
  },
  gam: {
    type: "gam",
    name: "Google Ad Manager",
    line: "Ad revenue per day for your whole Ad Manager network.",
  },
  mgid: { type: "mgid", name: "MGID", line: "Ad revenue and pageviews per day, with RPM." },
  sovrn: { type: "sovrn", name: "Sovrn", line: "Ad revenue and impressions per day." },
  freestar: {
    type: "freestar",
    name: "Freestar",
    line: "Ad revenue per day and per page, with RPM.",
  },
};

export const serviceName = (type: ConnectorType) => SERVICES[type].name;

/** The add screen's groups for a website project. */
export const WEBSITE_GROUPS: { title: string; types: ConnectorType[] }[] = [
  { title: "Website analytics", types: ["pragnatics", "umami", "ga4"] },
  { title: "Search", types: ["gsc", "bing"] },
  {
    title: "Ad revenue",
    types: ["adsense", "mediavine", "ezoic", "raptive", "gam", "mgid", "sovrn", "freestar"],
  },
];

/** The ad network connectors. A project can have any number. */
export const AD_TYPES: readonly AdType[] = [
  "adsense",
  "mediavine",
  "ezoic",
  "raptive",
  "gam",
  "mgid",
  "sovrn",
  "freestar",
];

export const isAd = (type: ConnectorType): type is AdType =>
  (AD_TYPES as readonly string[]).includes(type);

/**
 * Search Console and Bing: at most this many of each per website project (the
 * API's rule; it also refuses two whose properties overlap).
 */
export const MAX_PER_PROJECT: Partial<Record<ConnectorType, number>> = { gsc: 20, bing: 20 };

/** Whether the project already has as many of this type as it may. */
export const isFull = (type: ConnectorType, present: readonly { type: ConnectorType }[]) => {
  const max = MAX_PER_PROJECT[type];
  return max !== undefined && present.filter((c) => c.type === type).length >= max;
};

/** The types a project of this kind accepts (the API's `assertConnectorFits`). */
export const typesFor = (projectType: Project["type"]): ConnectorType[] =>
  projectType === "github"
    ? ["github"]
    : ["pragnatics", "umami", "ga4", "gsc", "bing", ...AD_TYPES];

/** Website analytics connectors: one of them is the project's primary. */
export const isAnalytics = (type: ConnectorType) =>
  type === "pragnatics" || type === "umami" || type === "ga4";

/**
 * The Pragnatics script has no key and never syncs: visits arrive as they
 * happen. Everything else reads a service with a key.
 */
export const usesKey = (type: ConnectorType) => type !== "pragnatics";

/** Website analytics connectors that store raw pageviews and events (no day totals). */
export const isRawOnly = (type: ConnectorType) => type === "umami" || type === "pragnatics";

export const asConnectorType = (value: unknown): ConnectorType | undefined =>
  typeof value === "string" && value in SERVICES ? (value as ConnectorType) : undefined;

export const connectorsQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["connectors", projectId],
    queryFn: (ctx) =>
      api<{ connectors: Connector[] }>(`/projects/${encodeURIComponent(projectId)}/connectors`, {
        signal: ctx?.signal,
      }),
  });

/**
 * Sidebar order: Pragnatics tag connector(s) first when present, then the
 * remaining connectors in their API order.
 */
export function sidebarConnectors<T extends Pick<ProjectConnector, "type">>(
  list: readonly T[],
): T[] {
  const first: T[] = [];
  const rest: T[] = [];
  for (const c of list) {
    if (c.type === "pragnatics") first.push(c);
    else rest.push(c);
  }
  return first.length ? [...first, ...rest] : [...list];
}

export const connectorsPath = (projectId: string) =>
  `/projects/${encodeURIComponent(projectId)}/connectors`;

export const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? undefined : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export type Tone = "ok" | "busy" | "warn" | "bad" | "idle";

export interface StatusLine {
  tone: Tone;
  /** The card's footer: "Synced 4 min ago", "First sync: 3 of 16 months", "Sync failed. Key doesn't have access.". */
  short: string;
  /** The service's own words for a failure, behind an ⓘ beside `short`, when they say more. */
  problemDetail?: string;
  /** Shown in the middle when it says more than `short` (a first sync's own detail). */
  detail?: string;
  /** The first sync's progress, 0 to 1, when its detail says "N of M". */
  progress?: number;
  /** The fix is a new key: the card offers "Change key". */
  needsKey?: boolean;
}

/** "just now", "4 min ago", "3 hours ago", "2 days ago", then the date. */
export function timeAgo(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} ${days === 1 ? "day" : "days"} ago`;
  return `on ${formatDate(iso)}`;
}

export const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

const DAY = 86_400_000;

// ---------------------------------------------------------------------------
// Errors in plain words
// ---------------------------------------------------------------------------

/** What kind of error a service's words describe, with its one plain sentence. */
const ERROR_KINDS: { test: RegExp; short: string }[] = [
  // Before "access": Google says some rate and daily limits with a 403.
  {
    test: /daily[ _-]?limit|dailyLimitExceeded|daily[ _-]?quota|(?:quota|limit|tokens?|exhausted|exceeded).*\bper day\b/i,
    short: "Usage limit reached. Retrying later.",
  },
  {
    test: /(?:^|\b(?:HTTP|status|code|API|error)\s*)429\b|RESOURCE_EXHAUSTED|rate[ _-]?limit|\bquota\b|too many requests/i,
    short: "Too many requests. Retrying soon.",
  },
  {
    test: /(?:^|\b(?:HTTP|status|code|API|error)\s*)401\b|UNAUTHENTICATED|unauthori[sz]ed|invalid[ _-]?(?:api[ _-]?)?(?:key|token|credentials?|grant)/i,
    short: "Key refused.",
  },
  {
    test: /(?:^|\b(?:HTTP|status|code|API|error)\s*)403\b|PERMISSION_DENIED|(?:doesn't|does not|don't|do not) have access|forbidden/i,
    short: "Key doesn't have access.",
  },
  // Before "connect": a timed-out fetch says "fetch failed" too.
  { test: /time[ -]?out|timed out|ETIMEDOUT|AbortError/i, short: "Timed out." },
  // Before "Service error": a host's name can hold "internal" or
  // "unavailable" ("fetch failed: getaddrinfo ENOTFOUND umami.internal").
  {
    test: /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network error|socket/i,
    short: "Couldn't connect.",
  },
  {
    test: /(?:^|\b(?:HTTP|status|code|API|error)\s*)50[0234]\b|\bINTERNAL\b|\bUNAVAILABLE\b|bad gateway|service unavailable/i,
    short: "Service error. Retrying soon.",
  },
];

/** Longer than this, an unknown error is cut to its first sentence. */
const SHORT_MAX = 90;

/** The first sentence when it is short enough, otherwise the words up to ~85 characters and "…". */
function firstWords(text: string): string {
  const sentence = /^(.{10,85}?[.!?])(?:\s|$)/s.exec(text);
  if (sentence?.[1]) return sentence[1];
  const cut = text.slice(0, 85);
  const space = cut.lastIndexOf(" ");
  return `${(space > 40 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—(]+$/, "")}…`;
}

/** A known kind of error's sentence, or null for anything else. */
const errorKind = (text: string) => ERROR_KINDS.find((k) => k.test.test(text))?.short ?? null;

/**
 * A service's error as one plain sentence (`short`), with its full words
 * (`detail`) only when they say more: "HTTP 403: PERMISSION_DENIED …" is
 * "Key doesn't have access."; a short plain error is said as it came.
 */
export function shortConnectorError(raw: string): { short: string; detail: string | null } {
  const text = raw.trim();
  const kind = errorKind(text);
  const short = kind ?? (text.length > SHORT_MAX ? firstWords(text) : text);
  return { short, detail: text !== short ? text : null };
}

/**
 * A page address note, short: the long one about GA4 days copied before
 * Pragnatics kept hostnames and query strings becomes one line, its full
 * words in `detail`. Any other note longer than 110 characters keeps its
 * first sentence.
 */
export function shortConnectorNote(note: string): { short: string; detail: string | null } {
  const old =
    /^(.+?): (?:days (.+?) were|(.+?) was) copied before Pragnatics kept GA4's hostnames/s.exec(
      note,
    );
  if (old) {
    const span = old[2] ?? `on ${old[3]}`;
    return {
      short: `${old[1]}: older days (${span}) can't be split by hostname or query.`,
      detail: note,
    };
  }
  if (note.length <= 110) return { short: note, detail: null };
  const short = firstWords(note);
  return { short, detail: short !== note ? note : null };
}

/** A connector's status on its card in the list. */
export function connectorStatus(c: Connector, now = Date.now()): StatusLine {
  if (c.key.refusedAt) {
    const refused: StatusLine = {
      tone: "bad",
      short: "Key refused",
      needsKey: true,
    };
    const reason = c.key.refusedReason?.trim();
    if (!reason) return refused;
    const { short, detail } = shortConnectorError(reason);
    const kind = errorKind(reason);
    // Avoid saying "Key" twice ("Key refused. Key refused." or "Key refused. Key doesn't have access.").
    if (kind === "Key doesn't have access.") {
      refused.short = short;
    } else if (kind !== "Key refused.") {
      refused.short = kind
        ? `Key refused. ${short}`
        : /^key refused\b/i.test(short)
          ? short
          : `Key refused: ${short}`;
    }
    if (detail) refused.problemDetail = detail;
    return refused;
  }
  if (c.key.expiresAt && new Date(c.key.expiresAt).getTime() <= now) {
    return {
      tone: "bad",
      short: `Token expired on ${formatDate(c.key.expiresAt)}`,
      needsKey: true,
    };
  }
  // The Pragnatics script: no sync, so no sync words. Its page has the live status.
  if (c.type === "pragnatics") {
    if (c.status === "paused") return { tone: "idle", short: "Paused" };
    if (c.status === "failing") return failing("Not counting", c.lastError);
    return { tone: "idle", short: "Script" };
  }
  if (c.status === "failing") return failing("Sync failed", c.lastError);
  // Paused and waiting come before first-sync progress: a connector that is
  // paused, or whose first run hasn't started, isn't running.
  if (c.status === "paused")
    return c.key.has
      ? { tone: "idle", short: "Paused" }
      : { tone: "idle", short: "Paused", detail: "This project has no key for it." };
  if (c.status === "waiting") return { tone: "idle", short: "Waiting for first sync" };
  if (c.firstSync && !c.firstSync.done) {
    const match = /(\d+) of (\d+)( [a-z]+)?/.exec(c.firstSync.detail);
    if (!match) return { tone: "busy", short: "First sync running", detail: c.firstSync.detail };
    const progress = Number(match[1]) / Math.max(1, Number(match[2]));
    return { tone: "busy", short: `First sync: ${match[0]}`, progress };
  }
  if (c.status === "syncing") return { tone: "busy", short: "Syncing now" };
  if (!c.lastSyncAt) return { tone: "idle", short: "Waiting for first sync" };
  return { tone: "ok", short: `Synced ${timeAgo(c.lastSyncAt, now)}` };
}

/** A failing connector: one plain status line, with the full error behind an ⓘ. */
function failing(headline: string, lastError: string | null | undefined): StatusLine {
  const raw = lastError?.trim();
  if (!raw) return { tone: "bad", short: headline };
  const said = shortConnectorError(raw);
  return {
    tone: "bad",
    short: `${headline}. ${said.short}`,
    ...(said.detail ? { problemDetail: said.detail } : {}),
  };
}

/** A GitHub token that expires within a week (the worker's warning). An expired one is
 *  `connectorStatus`'s problem. */
export function tokenWarning(c: Connector, now = Date.now()): string | null {
  if (!c.key.expiresAt) return null;
  const left = new Date(c.key.expiresAt).getTime() - now;
  if (left <= 0 || left > 7 * DAY) return null;
  const days = Math.ceil(left / DAY);
  return `The token expires in ${days} ${days === 1 ? "day" : "days"} (${formatDate(c.key.expiresAt)}).`;
}

// ---------------------------------------------------------------------------
// AdSense: back from "Sign in with Google"
// ---------------------------------------------------------------------------

/**
 * What the address says after Google sends the browser back: the sign-in's id (`adsenseFlow`), `adsenseError` when it
 * failed, and, for a key change, which connector (`adsenseKey`, the app's own).
 */
export interface AdsenseReturn {
  adsenseFlow?: string;
  adsenseError?: 1;
  adsenseKey?: string;
}

const FLOW_ID = /^[0-9a-f-]{36}$/i;

/** The routes' validateSearch part: only a sign-in id that looks like one. */
export function parseAdsenseReturn(raw: Record<string, unknown>): AdsenseReturn {
  const out: AdsenseReturn = {};
  if (typeof raw.adsenseFlow === "string" && FLOW_ID.test(raw.adsenseFlow))
    out.adsenseFlow = raw.adsenseFlow;
  if (out.adsenseFlow && (raw.adsenseError === "1" || raw.adsenseError === 1)) out.adsenseError = 1;
  if (typeof raw.adsenseKey === "string" && FLOW_ID.test(raw.adsenseKey))
    out.adsenseKey = raw.adsenseKey;
  return out;
}

/**
 * The address to come back to after Google: this page as it is, without an
 * earlier sign-in's keys, plus `extra` (a key change's `adsenseKey`).
 */
export function adsenseReturnTo(
  location: { pathname: string; search: string },
  extra: Record<string, string> = {},
): string {
  const q = new URLSearchParams(location.search);
  for (const k of ["adsenseFlow", "adsenseError", "adsenseKey"]) q.delete(k);
  for (const [k, v] of Object.entries(extra)) q.set(k, v);
  const text = q.toString();
  return `${location.pathname}${text ? `?${text}` : ""}`;
}

/** Said when the server has no Google OAuth client, so "Sign in with Google" can't start. */
export const ADSENSE_NOT_SET_UP =
  'Sign in with Google isn\'t set up on this Pragnatics server yet. Whoever runs the server sets it up once; the steps are in the self-hosting guide (docs/self-host.md, "AdSense: Sign in with Google").';

/**
 * The words for a failed start of "Sign in with Google": the server's
 * missing-client answer (a 400 naming its settings) becomes a plain
 * sentence a site owner can pass on; anything else is said as it came.
 */
export function adsenseStartError(error: unknown): string {
  if (error instanceof ApiError && error.status === 400 && /OAuth client/i.test(error.message))
    return ADSENSE_NOT_SET_UP;
  return error instanceof Error ? error.message : String(error);
}

/** POST …/ads/adsense/oauth/start, then the browser goes to Google. */
export const adsenseStartPath = (projectId: string) =>
  `/projects/${encodeURIComponent(projectId)}/ads/adsense/oauth/start`;

/** GET …/ads/adsense/oauth/FLOW: the sign-in's state and what it can read. */
export const adsenseFlowPath = (projectId: string, flow: string) =>
  `/projects/${encodeURIComponent(projectId)}/ads/adsense/oauth/${encodeURIComponent(flow)}`;
