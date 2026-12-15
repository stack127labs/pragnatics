// Calls to Pragnatics' API on the same address, with the sign-in session cookie.
// Not signed in (401): the browser goes to the app's sign-in screen, which
// comes back here after. Still on a starting password (403 with code
// "password_change_required"): it goes to the change-password screen first.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The API's `code`, on the few errors that have one. */
    readonly code?: string,
    /** The API's `plain`: the same refusal in one sentence for people, when it has one. */
    readonly plain?: string,
  ) {
    super(message);
  }
}

export const CHANGE_PASSWORD_PATH = "/change-password";

/** Sends the browser to the change-password screen, back to this screen after. */
export function changePassword() {
  const { pathname, search } = window.location;
  if (pathname === CHANGE_PASSWORD_PATH) return;
  window.location.assign(`${CHANGE_PASSWORD_PATH}?next=${encodeURIComponent(pathname + search)}`);
}

/** Sends the browser to the sign-in screen, back to this screen after. */
export function signIn() {
  const next = window.location.pathname;
  if (next === "/sign-in") return;
  window.location.assign(`/sign-in?next=${encodeURIComponent(next)}`);
}

/** GET or change something under /api. `path` starts after /api, e.g. "/projects". */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  const response = await fetch(`/api${path}`, { ...init, credentials: "same-origin", headers });
  if (response.status === 401) {
    signIn();
    throw new ApiError(401, "Not signed in");
  }
  const body = (await response.json().catch(() => null)) as {
    error?: string;
    code?: string;
    plain?: string;
  } | null;
  if (response.status === 403 && body?.code === "password_change_required") changePassword();
  if (!response.ok)
    throw new ApiError(
      response.status,
      body?.error ?? response.statusText,
      body?.code,
      typeof body?.plain === "string" ? body.plain : undefined,
    );
  return body as T;
}

/** The fields of GET /api/projects this app uses so far (docs/api.md). */
export interface Project {
  id: string;
  name: string;
  /** Its short name in the app's addresses (/p/SLUG/...); kept when it is renamed. */
  slug: string;
  type: "website" | "github";
  timeZone: string;
  /** The day weeks start on: 1 Monday, 0 Sunday, 6 Saturday. */
  weekStart?: 0 | 1 | 6;
  /** Months of raw rows kept; null keeps everything. */
  rawKeepMonths?: number | null;
  /** The site's hostnames, from the primary connector's page rules (website projects). */
  hostnames?: string[];
  /** The person's role in it: "admin" for admins, who see every project. */
  role?: "admin" | "manager" | "viewer";
  /** Each connector the project uses (GET /api/projects; the full ones come from …/connectors). */
  connectors?: ProjectConnector[];
}

/** A connector as GET /api/projects lists it with its project. */
export interface ProjectConnector {
  id: string;
  name: string;
  type: ConnectorType;
  status: Connector["status"];
  /** Answers the project's website numbers (umami and ga4 only). */
  primary: boolean;
}

/** GET /api/me: who is signed in. */
export interface Me {
  id: string;
  email: string;
  /** The account's name. Not sent by the API yet; the app falls back to the email. */
  name?: string;
  isAdmin: boolean;
  /** Signed in with a starting password: it must be changed before anything else. */
  mustChangePassword?: boolean;
}

/** GET /api/projects/ID/members: one person in a project (managers and admins only). */
export interface Member {
  userId: string;
  email: string;
  name: string;
  role: "manager" | "viewer";
  addedAt: string;
}

/** Numbers in stats answers; a number the source lacks is null. */
export interface Metrics {
  visitors: number | null;
  visits: number | null;
  pageviews: number | null;
}

export interface OverTime {
  step: "hour" | "day" | "week" | "month";
  points: { time: string; current: Metrics; previousTime?: string; previous?: Metrics }[];
}

// ---------------------------------------------------------------------------
// Connectors: /api/projects/ID/connectors
// ---------------------------------------------------------------------------

/** Where Pragnatics gets a project's numbers from. */
export type ConnectorType =
  | "umami"
  | "pragnatics"
  | "ga4"
  | "gsc"
  | "bing"
  | "github"
  | "adsense"
  | "mediavine"
  | "ezoic"
  | "raptive"
  | "gam"
  | "mgid"
  | "sovrn"
  | "freestar";

/** The ad network connectors. */
export type AdType =
  | "adsense"
  | "mediavine"
  | "ezoic"
  | "raptive"
  | "gam"
  | "mgid"
  | "sovrn"
  | "freestar";

/** One connector of a project (GET /api/projects/ID/connectors). */
export interface Connector {
  id: string;
  type: ConnectorType;
  name: string;
  /** What it reads: `sc-domain:x.com`, `owner/repo`, a GA4 property, a site or Umami address. */
  label: string;
  /** Answers the project's website numbers. Only for umami and ga4; false otherwise. */
  primary: boolean;
  status: "ok" | "syncing" | "failing" | "paused" | "waiting";
  lastSyncAt: string | null;
  lastError: string | null;
  /** The first copy of the history; null when not known or done. */
  firstSync: { done: boolean; detail: string } | null;
  /** This project's key for it. Never the key itself. */
  key: {
    has: boolean;
    lastWorkedAt: string | null;
    refusedAt: string | null;
    refusedReason: string | null;
    /** GitHub tokens only. */
    expiresAt: string | null;
  };
  github?: { traffic: boolean };
  /**
   * GA4: what the last check of the property's BigQuery export found
   * ("ready", "no_link", "daily_off", "no_access", "pending", "error") and
   * whether the streaming export is on; null before the first check.
   */
  bigQuery?: { status: string; streaming: boolean } | null;
  /**
   * How often it syncs ("15m", "1d") and when the next regular sync is due:
   * maybe in the past (due; the worker runs every few minutes), null while
   * paused or while a sync or history copy runs. Older answers lack it.
   */
  schedule?: { every: string; nextAt: string | null };
}

/** The key fields of each type: the same in check, add and change key. */
export type UmamiAuthBody = { apiKey: string } | { username: string; password: string };

/**
 * An ad network's key fields. AdSense's is `flow`: a finished "Sign in with
 * Google" (the API keeps the token; the app never sees it).
 */
export type AdKeyBody =
  | { type: "adsense"; flow: string }
  | { type: "mediavine"; token: string }
  | { type: "ezoic"; apiKey: string }
  | { type: "raptive"; clientId: string; clientSecret: string }
  /** Ad Manager: the service account key file's JSON, as for Search Console and GA4. */
  | { type: "gam"; key: string }
  | { type: "mgid"; clientId: string; token: string }
  | { type: "sovrn"; publisherId: string; apiKey: string }
  | { type: "freestar"; token: string };

/**
 * MGID and Freestar don't document their report currency: the check and add
 * bodies take the one the person picks (a 3-letter code).
 */
export type AdCurrencyType = "mgid" | "freestar";

/** POST /api/projects/ID/connectors/check (saves nothing). */
export type ConnectorCheckBody =
  | (AdKeyBody & { currency?: string })
  | { type: "github"; repo: string; token?: string }
  | { type: "gsc"; key: string }
  | { type: "ga4"; key: string }
  | { type: "bing"; apiKey: string }
  | ({ type: "umami"; url: string; websiteId: string } & UmamiAuthBody)
  /** Umami's address alone, before any key: Umami Cloud, or a self-hosted Umami new enough. */
  | { type: "umami"; url: string; addressOnly: true };

/** Page rules an add may send, for the project's first website connector (lib/page-rules.ts). */
export interface PageRulesBody {
  hostnames?: string[];
  queryAllowlist?: string[];
  lowercasePaths?: boolean;
  mergeSlashes?: boolean;
  mergeHostnames?: boolean;
  /**
   * A connector already in Pragnatics with other page rules than the
   * project's (409 page_rules_differ): which set both keep.
   */
  pageRules?: "project" | "connector";
}

/** POST /api/projects/ID/connectors: the check's body plus the choice. */
export type ConnectorAddBody =
  /**
   * The Pragnatics script: no key and no check. `hostnames` are the domains
   * allowed to send visits; the server makes the site ID. The settings left
   * out take their defaults (monthly, both opt-outs off).
   */
  | {
      type: "pragnatics";
      name?: string;
      hostnames: string[];
      saltPeriod?: "daily" | "weekly" | "monthly" | "never";
      respectDnt?: boolean;
      respectGpc?: boolean;
    }
  /** `site`: an id from the check's list (AdSense: `pub-…` for the whole account or `pub-…/SITE`). */
  | (AdKeyBody & { site: string; name?: string; currency?: string } & PageRulesBody)
  | { type: "github"; repo: string; token?: string; name?: string }
  | ({ type: "gsc"; key: string; siteUrl: string; name?: string } & PageRulesBody)
  | ({ type: "ga4"; key: string; propertyId: string; name?: string } & PageRulesBody)
  | ({ type: "bing"; apiKey: string; siteUrl: string; name?: string } & PageRulesBody)
  | ({
      type: "umami";
      url: string;
      websiteId: string;
      name?: string;
      /** Days of event properties to copy. Left out: 90; null: all history. */
      propertiesDays?: number | null;
    } & UmamiAuthBody &
      PageRulesBody);

/** PUT /api/projects/ID/connectors/CONNECTOR/key. */
export type ConnectorKeyBody =
  | { flow: string }
  | { clientId: string; clientSecret: string }
  | { clientId: string; token: string }
  | { publisherId: string; apiKey: string }
  | { token: string | null }
  | { key: string }
  | { apiKey: string }
  | { username: string; password: string };

export interface GitHubCheck {
  repo: { fullName: string; private: boolean };
  reads: { traffic: boolean; discussions: boolean };
  token: { expiresAt: string | null };
  notes: string[];
  alreadyInProject: boolean;
}

export interface GscCheck {
  /** The service account's email, to add in Search Console. */
  email: string;
  sites: { siteUrl: string; permission: string; alreadyInProject: boolean }[];
}

export interface Ga4Check {
  email: string;
  properties: { id: string; name: string; account: string; alreadyInProject: boolean }[];
}

export interface BingCheck {
  sites: { url: string; verified: boolean; alreadyInProject: boolean }[];
}

/** The check of an ad network's key: the sites it can read. */
export interface AdsCheck {
  sites: {
    id: string;
    name: string | null;
    domain: string | null;
    /** "example.com (9367)"; AdSense's whole account: "Name (pub-…, every site)". */
    label: string;
    alreadyInProject: boolean;
  }[];
  /** Ad Manager only: the service account's email, to add as a user in Ad Manager. */
  email?: string;
}

/** POST /api/projects/ID/ads/adsense/oauth/start. */
export interface AdsenseStart {
  flowId: string;
  /** Google's consent page: the browser goes there. */
  url: string;
  redirectUri: string;
  expiresInMinutes: number;
}

/** GET /api/projects/ID/ads/adsense/oauth/FLOW. */
export interface AdsenseFlow {
  flowId: string;
  status: "waiting" | "signed_in" | "failed";
  error: string | null;
  sites: {
    id: string;
    name: string | null;
    domain: string | null;
    timeZone: string | null;
    /** The whole AdSense account (`pub-…`), every site in it. */
    wholeAccount: boolean;
  }[];
}

export interface UmamiCheck {
  /** Umami may leave either out. */
  website: { name: string | null; domain: string | null };
  /** Umami Cloud rather than a self-hosted Umami. Older answers lack it. */
  cloud?: boolean;
  alreadyInProject?: boolean;
}

/** The check of Umami's address alone (`addressOnly`): as it will be stored. */
export interface UmamiAddressCheck {
  address: string;
  cloud: boolean;
}

/** DELETE /api/projects/ID/connectors/CONNECTOR. */
export interface ConnectorRemoved {
  /** Says whether it was the primary, and which one is now. */
  message?: string;
  /** The new primary's name, or null. */
  primary?: string | null;
}

/** 201 from POST /api/projects/ID/connectors. */
export interface ConnectorAdded {
  connector: Connector;
  /** It was already in Pragnatics; its data is there at once. */
  linked: boolean;
  message: string;
  /** A new Umami connector's whole history copy was asked for at once. Older answers lack it. */
  historyCopy?: boolean;
}
