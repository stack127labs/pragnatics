// Adding connectors to a project and changing a project's key, shared by the
// CLI (connector add-* and set-*) and the API (POST /api/projects/:project/
// connectors, …/check and …/:connector/key). Every add and key change checks
// the key live with the service first; a connector already in Pragnatics is linked
// only after that check with this project's own key. Keys are stored encrypted in connector_credentials and never
// appear in a message, an answer or the audit log.

import { randomUUID } from "node:crypto";
import {
  AD_TYPES,
  type AdClient,
  type AdSite,
  type AdType,
  adSettings,
  adSiteId,
  BingClient,
  bingConfig,
  createAdClient,
  Ga4Client,
  GithubClient,
  GSC_SITE_HINT,
  GscClient,
  ga4Config,
  githubRepoName,
  gscConfig,
  HttpError,
  isoCurrency,
  isUmamiCloud,
  parseServiceAccount,
  type ReportLock,
  type ServiceAccountKey,
  serviceName,
  serviceTitle,
  UMAMI_CLOUD_API,
  type UmamiAuth,
  UmamiClient,
} from "@pragnatics/connectors";
import {
  caseVariants,
  checkTagSettings,
  DEFAULT_PAGE_KEY_SETTINGS,
  encryptSecret,
  newSiteId,
  type PageKeySettings,
  PragnaticsError,
  SALT_COLUMN,
  type TagSaltPeriod,
} from "@pragnatics/core";
import {
  and,
  assertConnectorFits,
  assertProjectType,
  ConnectorNotFound,
  type Database,
  eq,
  findConnector,
  linkConnector,
  lockPageRules,
  type PageRules,
  pageRulesOf,
  projectPageRules,
  removeCredential,
  saveCredential,
  schema,
  setTrafficAccess,
  sourceKey,
  updateConnectorStatus,
} from "@pragnatics/db";
import { inArray, ne, sql } from "drizzle-orm";
import { keyRefused } from "./credentials.ts";
import { nextSyncAt, syncEvery } from "./due.ts";
import { plainReason } from "./errors.ts";
import { pacificDay } from "./gsc.ts";
import {
  addHosts,
  checkPageRules,
  describePageRule,
  hostnameOf,
  linkedRuleConnectors,
  type PageRuleKey,
  pageRuleDifferences,
  sameRules,
  siteHost,
} from "./page-rules.ts";
import { ReportBusy, reportLock } from "./report-lock.ts";

const { connectors, projectConnectors, projects } = schema;
type Db = Database;
type Connector = typeof connectors.$inferSelect;

/** Connector types that can be added this way. */
export const SETUP_TYPES = [
  "umami",
  "ga4",
  "gsc",
  "bing",
  "github",
  "pragnatics",
  ...AD_TYPES,
] as const;
export type SetupType = (typeof SETUP_TYPES)[number];

/** A mistake in what was given, or a key the service refused: the message says what to fix. */
export class SetupProblem extends PragnaticsError {
  constructor(message: string) {
    super(message);
    this.name = "SetupProblem";
  }
}

/** The connector is already in this project. */
export class AlreadyInProject extends PragnaticsError {
  readonly code = "already_in_project";
  constructor(message: string) {
    super(message);
    this.name = "AlreadyInProject";
  }
}

/**
 * A connector already in Pragnatics, linked into a project whose website
 * connectors keep other page rules: one set must apply to both, and the
 * caller hasn't said which (AddOptions.pageRules).
 */
export class PageRulesDiffer extends PragnaticsError {
  readonly code = "page_rules_differ";
  constructor(
    /** What differs: each rule as the project keeps it and as the connector does. */
    readonly differences: { rule: PageRuleKey; project: string; connector: string }[],
  ) {
    const value = (text: string) => text.replace(/^[^:]*: /, "");
    const list = differences
      .map(
        (d) => `${d.rule}: this project ${value(d.project)}, the connector ${value(d.connector)}`,
      )
      .join("; ");
    super(
      `This connector is already in Pragnatics with other page rules than this project's (${list}). One set must apply to both, so their pages match. Choose to keep this project's rules or to use the connector's (in the app; --page-rules project or connector on the command line). Pages already stored are counted again with the rules chosen.`,
    );
    this.name = "PageRulesDiffer";
  }
}

/** Another connector in a project that would use this one already has the name. */
export class NameTaken extends PragnaticsError {
  readonly code = "name_taken";
  constructor(message: string) {
    super(message);
    this.name = "NameTaken";
  }
}

/** Longest connector name people can give. */
export const CONNECTOR_NAME_MAX = 80;

/**
 * A connector name as given: text, trimmed, 1 to 80 characters, no control
 * characters. Names pick a connector in API and MCP questions, so they must
 * be plain and, per project, unique (`assertNameFree`).
 */
export function connectorName(value: unknown): string {
  if (typeof value !== "string") throw new SetupProblem('Send "name" as text');
  const name = value.trim();
  if (!name) throw new SetupProblem("The name can't be empty");
  if (name.length > CONNECTOR_NAME_MAX)
    throw new SetupProblem(`The name can be at most ${CONNECTOR_NAME_MAX} characters`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name))
    throw new SetupProblem("The name can't have control characters such as line breaks or tabs");
  return name;
}

/**
 * The first project among `projectIds` that has a connector other than
 * `except` called `name` (case-insensitive), or null.
 */
async function nameTakenIn(
  db: Pick<Db, "select">,
  projectIds: string[],
  name: string,
  except: string | null,
): Promise<string | null> {
  if (!projectIds.length) return null;
  const [row] = await db
    .select({ project: projects.name })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .innerJoin(projects, eq(projects.id, projectConnectors.projectId))
    .where(
      and(
        inArray(projectConnectors.projectId, projectIds),
        sql`lower(${connectors.name}) = lower(${name})`,
        except ? sql`${connectors.id} <> ${except}` : undefined,
      ),
    )
    .orderBy(projects.name)
    .limit(1);
  return row?.project ?? null;
}

/** Refuses a name another connector in any of these projects already has (409 name_taken). */
/**
 * Connector names are unique per project, and a shared connector's name must be
 * free in every project using it: one add, link or rename at a time checks and
 * changes names. Taken first in each of those transactions, before any row
 * lock, so the lock order is always the same (no deadlock).
 */
export async function lockConnectorNames(tx: Pick<Db, "execute">): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('pragnatics:connector-names', 0))`,
  );
}

export async function assertNameFree(
  db: Pick<Db, "select">,
  projectIds: string[],
  name: string,
  except: string | null,
): Promise<void> {
  const project = await nameTakenIn(db, projectIds, name, except);
  if (project) throw new NameTaken(`Another connector in ${project} is already called ${name}`);
}

/** The service clients setup uses. Tests point them at local servers. */
export interface SetupClients {
  github(token: string | null): GithubClient;
  gsc(key: ServiceAccountKey): GscClient;
  ga4(key: ServiceAccountKey): Ga4Client;
  bing(apiKey: string): BingClient;
  /**
   * `publicOnly`: connect only to a public address, checked when each
   * connection is made (an address given by someone who isn't an admin).
   */
  umami(baseUrl: string, auth: UmamiAuth, options?: { publicOnly?: boolean }): UmamiClient;
  /**
   * How the API looks up an address a manager gives (assertPublicUmami).
   * Left out: the system's DNS and the site reader's private-address list.
   */
  addressLookup?: AddressLookup;
  /**
   * An ad network's client from the key (as stored) and, for reports, the
   * connector's settings and (Ad Manager) its report: the connector's ID and
   * the lock its report is used under.
   */
  ads(
    type: AdType,
    secret: string,
    config: Record<string, unknown> | null,
    report?: AdReport,
  ): AdClient;
}

/** Ad Manager: which hidden report a connector uses, and its lock. */
export interface AdReport {
  reportKey: string;
  lockReport: ReportLock;
}

/** Setup waits less than a sync for an answer: a person is waiting. */
const SETUP_TIMEOUT_MS = 20_000;

export const serviceClients: SetupClients = {
  github: (token) => new GithubClient({ token, timeoutMs: SETUP_TIMEOUT_MS }),
  gsc: (key) => new GscClient({ key, timeoutMs: SETUP_TIMEOUT_MS }),
  ga4: (key) => new Ga4Client({ key, timeoutMs: SETUP_TIMEOUT_MS }),
  bing: (apiKey) => new BingClient({ apiKey, timeoutMs: SETUP_TIMEOUT_MS }),
  umami: (baseUrl, auth, options) =>
    new UmamiClient({
      baseUrl,
      auth,
      timeoutMs: SETUP_TIMEOUT_MS,
      publicOnly: options?.publicOnly === true,
    }),
  ads: (type, secret, config, report) =>
    createAdClient(type, config, secret, {
      timeoutMs: SETUP_TIMEOUT_MS,
      spacingMs: 200,
      ...report,
    }),
};

/** The connector's report for a setup check: a person is waiting, so the lock waits less. */
const adReport = (db: Db, connectorId: string): AdReport => ({
  reportKey: connectorId,
  lockReport: reportLock(db, { waitMs: SETUP_TIMEOUT_MS }),
});

// ---------------------------------------------------------------------------
// What a person gives
// ---------------------------------------------------------------------------

/**
 * An ad network's key, as the owner gives it. AdSense: the refresh token from
 * "Sign in with Google" (the API takes it from the sign-in, never from a
 * person). Raptive: the Creator API client ID and secret. Ad Manager: a
 * Google service account key (the JSON file's text). MGID: the client ID and
 * token. Sovrn: the Publisher ID and API key. Freestar: an API token.
 * MGID and Freestar also take `currency`: their APIs do not say which
 * currency revenue is in, so the owner gives it (stored in the connector's
 * settings, never in the secret).
 */
export type AdKey =
  | { type: "adsense"; refreshToken: string }
  | { type: "mediavine"; token: string }
  | { type: "ezoic"; apiKey: string }
  | { type: "raptive"; clientId: string; clientSecret: string }
  | { type: "gam"; key: string }
  | { type: "mgid"; clientId: string; token: string; currency?: string }
  | { type: "sovrn"; publisherId: string; apiKey: string }
  | { type: "freestar"; token: string; currency?: string };

export type KeyInput =
  | AdKey
  | { type: "github"; token: string | null }
  | { type: "gsc" | "ga4"; key: string }
  | { type: "bing"; apiKey: string }
  | { type: "umami"; auth: UmamiAuth };

export type CheckInput =
  | AdKey
  | { type: "github"; repo: string; token: string | null }
  | { type: "gsc" | "ga4"; key: string }
  | { type: "bing"; apiKey: string }
  | { type: "umami"; url: string; websiteId: string; auth: UmamiAuth };

export type AddInput =
  /** `site`: an ID from the check's list (AdSense `pub-…` or `pub-…/siteId`). */
  | (AdKey & { site: string })
  | { type: "github"; repo: string; token: string | null }
  | { type: "gsc"; key: string; siteUrl: string }
  | { type: "ga4"; key: string; propertyId: string }
  | { type: "bing"; apiKey: string; siteUrl: string }
  | { type: "umami"; url: string; websiteId: string; auth: UmamiAuth }
  /**
   * Pragnatics' own tag: no key and no service. Its site ID is made here;
   * its allowed domains are the project's hostnames (or `hostnames` given
   * with the add, for a project without them).
   */
  | {
      type: "pragnatics";
      saltPeriod?: TagSaltPeriod;
      filterBots?: boolean;
      respectDnt?: boolean;
      respectGpc?: boolean;
    };

/** Settings the CLI and the add-site form give; each has a default. */
export interface AddOptions {
  /** The connector's name; each type has a default. */
  name?: string;
  /**
   * Page rules for a project without a website connector yet (later ones
   * copy the project's). Hostnames left out or empty: the service's own
   * (suggestPageRules). The rest left out: DEFAULT_PAGE_KEY_SETTINGS.
   */
  hostnames?: string[];
  queryAllowlist?: string[];
  lowercasePaths?: boolean;
  mergeSlashes?: boolean;
  mergeHostnames?: boolean;
  /**
   * Extra stored settings checked by the type's config (limits, Umami's
   * importEvents). Umami's `propertiesDays`: left out, DEFAULT_PROPERTIES_DAYS;
   * null, all history (umamiPropertiesDays).
   */
  config?: Record<string, unknown>;
  /**
   * Umami: who may point Pragnatics at the address. `publicOnly` (given by
   * someone who isn't an admin): the sync connects only to a public address,
   * checked on every connection, so a DNS answer changed after setup can't
   * reach the server's own network. `privateAllowedBy`: an admin (any
   * address) or the CLI gave it: no check, stored with who and when. Left
   * out: neither is stored, and the connector is listed for an admin to
   * review (umami-address.ts).
   */
  umamiAddress?: { publicOnly: true } | { privateAllowedBy: string };
  /** Umami: how often it resets visitor IDs. Default month. */
  saltPeriod?: (typeof schema.SALT_PERIODS)[number];
  /**
   * When the project's connectors have no hostnames yet, the new one's fill
   * them. A connector another project uses too (and the connectors that
   * must keep its rules) is filled only when this answers true for them
   * (the caller may change it in every project); otherwise none is.
   * Left out: only connectors no other project uses.
   */
  mayChangeShared?: (tx: Pick<Db, "select">, connectorIds: string[]) => Promise<boolean>;
  /**
   * A connector already in Pragnatics whose page rules differ from the
   * project's: `project` keeps the project's rules (the connector, and the
   * connectors that must keep its rules, change), `connector` uses the
   * connector's (the project's connectors change). Every connector that
   * changes is counted again; one another project uses too changes only
   * when mayChangeShared allows it. Left out: refused (PageRulesDiffer),
   * unless only hostnames differ and one side has none (the other's apply).
   */
  pageRules?: "project" | "connector";
}

/**
 * A Umami address as given: http(s) (when none is given, https://, or http://
 * for a local address such as localhost:3000), without a trailing slash.
 * Umami Cloud's addresses (cloud.umami.is, api.umami.is) become its API's.
 */
export function umamiUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(withScheme(value));
  } catch {
    throw new SetupProblem(
      `"${value}" is not a web address. Give your Umami address, for example https://umami.example.com, or cloud.umami.is for Umami Cloud`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new SetupProblem("The Umami address must start with https:// or http://");
  if (url.username || url.password)
    throw new SetupProblem(
      "Put the Umami username and password in their own fields, not in the address",
    );
  if (isUmamiCloud(url.href)) return UMAMI_CLOUD_API;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/**
 * A host on this machine or the local network: localhost, a name without a
 * dot ("umami", "nas"), a local name (.local, .lan, .internal, .home.arpa) or
 * a private IP address. Such an address gets http:// when no scheme is given:
 * a local Umami rarely has a certificate.
 */
export function localHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (h.startsWith("[")) {
    const v6 = h.slice(1, -1);
    return v6 === "::1" || v6 === "::" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168)
    );
  }
  return !h.includes(".") || /\.(localhost|local|lan|internal|home\.arpa)$/.test(h);
}

/**
 * An address without a scheme gets one: https://, or http:// for a local
 * host ("localhost:3000", "192.168.1.5:3000", "umami:3000").
 */
export const withScheme = (value: string) => {
  const text = value.trim();
  // Anything that starts like a scheme ("http:/x", "ftp:x") is left as typed,
  // so URL reads it and the checks below refuse it; only a bare host, with or
  // without a port ("localhost:3000"), gets a scheme.
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return text;
  const authority = text.split(/[/?#]/)[0] ?? "";
  const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
  const host = hostPort.startsWith("[")
    ? hostPort.slice(0, hostPort.indexOf("]") + 1)
    : (hostPort.split(":")[0] ?? "");
  return `${host && localHost(host) ? "http" : "https"}://${text}`;
};

/** Umami Cloud signs in with an API key only. */
function umamiAuthFor(url: string, auth: UmamiAuth): UmamiAuth {
  if (isUmamiCloud(url) && !("apiKey" in auth))
    throw new SetupProblem(
      "Umami Cloud signs in with an API key only. Make one in Umami Cloud (Settings → API keys) and send it as the API key.",
    );
  return auth;
}

/**
 * Before any key is tried: a self-hosted Umami older than 3.5.0 still
 * answers its public settings address (/api/config), which 3.5.0 removed.
 * Such a version is refused with what to do, instead of a key error.
 */
export async function assertUmamiVersion(umami: UmamiClient) {
  // Any other answer (a proxy that hides /api/config, a network problem)
  // proves nothing: the key checks that follow say what is wrong.
  let legacy = false;
  try {
    legacy = await umami.hasLegacyConfig();
  } catch {
    legacy = false;
  }
  if (legacy)
    throw new SetupProblem(
      "This Umami is older than 3.5.0, which Pragnatics needs (older versions leave visit IDs out of their raw events). Upgrade Umami to 3.5.0 or newer, then add it again.",
    );
}

/**
 * The Umami address alone, before any key is asked for: Umami Cloud (nothing
 * is sent to it), or a self-hosted Umami that is new enough
 * (assertUmamiVersion). Answers the address as it will be stored.
 */
export async function checkUmamiAddress(
  address: string,
  clients: Pick<SetupClients, "umami"> = serviceClients,
): Promise<{ address: string; cloud: boolean }> {
  const url = umamiUrl(address);
  if (isUmamiCloud(url)) return { address: url, cloud: true };
  // The public settings address needs no key.
  await assertUmamiVersion(clients.umami(url, { apiKey: "" }));
  return { address: url, cloud: false };
}

/** How setup looks up an address's IPs and tells a private one (the API: DNS and the site reader's list). */
export interface AddressLookup {
  resolve(hostname: string): Promise<string[]>;
  isPrivate(address: string): boolean;
}

/**
 * For a person who isn't an admin: the Umami address must be public. Pragnatics
 * calls it from the server, so a private address (localhost, the local
 * network, a cloud's internal addresses) would let any manager make the
 * server read machines only it can reach. Admins may connect a local Umami.
 * This check, when the address is given, answers early with what to do; the
 * guard that counts is made on every connection (`publicOnly`, checkedFetch),
 * so a DNS answer that changes later can't get round it.
 */
export async function assertPublicUmami(address: string, lookup: AddressLookup) {
  const url = new URL(umamiUrl(address));
  if (isUmamiCloud(url.href)) return;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const refuse = () =>
    new SetupProblem(
      `${url.hostname} is a private or local address. Only an admin can connect a Umami there; give the Umami's public address, or ask an admin to add it.`,
    );
  if (localHost(url.hostname) && !/^[\d.]+$|:/.test(host)) throw refuse();
  let addresses: string[];
  if (/^[\d.]+$/.test(host) || host.includes(":")) addresses = [host];
  else {
    try {
      addresses = await lookup.resolve(host);
    } catch {
      throw new SetupProblem(`Pragnatics could not find ${host}. Check the Umami address.`);
    }
    if (!addresses.length)
      throw new SetupProblem(`Pragnatics could not find ${host}. Check the Umami address.`);
  }
  if (addresses.some((a) => lookup.isPrivate(a))) throw refuse();
}

/**
 * Days of event properties a new Umami connector copies when none is given.
 * Umami gives event properties one event per request (it has no bulk
 * endpoint with event IDs), so a busy site's whole history can take days; 90
 * days keep the copy short and cover recent questions. `null`: all history.
 */
export const DEFAULT_PROPERTIES_DAYS = 90;

/**
 * A new Umami connector's settings with its `propertiesDays`: as given (a
 * whole number of days), the default when left out, or none (all history)
 * when given as null.
 */
export function umamiPropertiesDays(config: Record<string, unknown> = {}) {
  const { propertiesDays, ...rest } = config;
  if (propertiesDays === null) return rest;
  if (propertiesDays === undefined) return { ...rest, propertiesDays: DEFAULT_PROPERTIES_DAYS };
  if (
    typeof propertiesDays !== "number" ||
    !Number.isSafeInteger(propertiesDays) ||
    propertiesDays < 1 ||
    propertiesDays > 100_000
  )
    throw new SetupProblem(
      'Send "propertiesDays" as a whole number of days from 1 to 100000, or null for all history',
    );
  return { ...rest, propertiesDays };
}

/** A Umami website ID as Umami shows it (a UUID), checked so it cannot change the address. */
export function umamiWebsiteId(value: string): string {
  const id = value.trim();
  if (!/^[A-Za-z0-9-]{1,100}$/.test(id))
    throw new SetupProblem(
      "The Umami website ID is the UUID in the website's settings (Settings → Websites → Edit)",
    );
  return id;
}

/** A GA4 property ID: digits only (Admin → Property details). */
export function ga4PropertyId(value: string): string {
  const id = value.trim().replace(/^properties\//, "");
  if (!/^\d{1,20}$/.test(id))
    throw new SetupProblem(
      "The GA4 property ID is a number (Admin → Property details), for example 412345678",
    );
  return id;
}

/** owner/name from what was typed, with a clear message. */
export function repoName(value: string): string {
  try {
    return githubRepoName(value);
  } catch {
    throw new SetupProblem(
      `Give the GitHub repo as owner/name or its github.com address (got "${value}")`,
    );
  }
}

/** A service account key, read and stored as compact JSON (without an env file's single quotes). */
function googleKey(text: string): { key: ServiceAccountKey; plain: string } {
  let key: ServiceAccountKey;
  try {
    key = parseServiceAccount(text);
  } catch (error) {
    throw new SetupProblem((error as Error).message);
  }
  return { key, plain: JSON.stringify(JSON.parse(text.trim().replace(/^'([\s\S]*)'$/, "$1"))) };
}

// ---------------------------------------------------------------------------
// Live calls
// ---------------------------------------------------------------------------

/**
 * The reason a setup call failed, without anything the service wrote
 * (errors.ts): a service may echo the key or a login token in its answer, so
 * its text never reaches a message, an answer, the audit log or a log.
 */
const reason = plainReason;

/**
 * One call to a service during setup. A refusal becomes "X didn't accept this
 * key (HTTP 401)." or "X refused this key: the key doesn't have access to this
 * (HTTP 403).", a 404 "X couldn't find it (HTTP 404)." and anything else
 * "Pragnatics couldn't check this with X: …", all answered as a mistake to
 * fix (400), never with the key or the service's own text in them.
 */
async function ask<T>(type: string, call: () => Promise<T>, help = ""): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof SetupProblem || error instanceof AlreadyInProject) throw error;
    if (error instanceof ReportBusy) throw new SetupProblem(error.message);
    const title = serviceTitle(type);
    const status = error instanceof HttpError ? error.status : 0;
    // The status (and a known code) alone, when the sentence already says the cause.
    const code = (reason(error).match(/\(HTTP [^)]*\)$/) ?? [""])[0];
    const what =
      status === 404
        ? `${title} couldn't find it ${code}`
        : status === 401 || status === 400
          ? `${title} didn't accept ${status === 400 && !keyRefused(error) ? "the request or this key" : "this key"} ${code}`
          : keyRefused(error)
            ? `${title} refused this key: ${reason(error)}`
            : `Pragnatics couldn't check this with ${title}: ${reason(error)}`;
    throw new SetupProblem(`${what}.${help ? ` ${help}` : ""}`);
  }
}

const gscHelp = (email: string) =>
  `Add ${email} as a user of the property in Search Console (Settings → Users and permissions; Restricted is enough). ${GSC_SITE_HINT}`;

/** The help every "no access" message about GA4 carries. */
export const ga4Help = (email: string) =>
  `Add ${email} as a Viewer of the property in GA4 (Admin → Property access management), and turn on the Google Analytics Data API in the key's Google Cloud project.`;

/**
 * Whether the service account key can read the Search Console property: it
 * must be in the key's site list, and one query must work. Otherwise a clear
 * error with the email to add and how properties are written.
 */
export async function checkGscSite(gsc: GscClient, site: string) {
  const help = gscHelp(gsc.email);
  const sites = await ask("gsc", () => gsc.sites());
  if (!sites.some((s) => s.siteUrl === site))
    throw new SetupProblem(
      `This key can't read ${site}. ${sites.length ? `It can read: ${sites.map((s) => s.siteUrl).join(", ")}. ` : "It can't read any property yet. "}${help}`,
    );
  const today = pacificDay(new Date());
  await ask("gsc", () => gsc.dateTotals(site, "web", today, today), help);
}

/**
 * Proof that the key reads the GA4 property: one small report (two days of
 * totals, about 1 token). Its answer also gives the property's time zone and
 * currency. The Admin API, when it is on, adds the property's name and
 * service level (Analytics 360 has ten times the tokens).
 */
export async function checkGa4Property(ga4: Ga4Client, propertyId: string) {
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const report = await ask(
    "ga4",
    () => ga4.report(propertyId, "dailyRates", yesterday, today),
    ga4Help(ga4.email),
  );
  const details = await ga4.property(propertyId).catch(() => null);
  return {
    name: details?.displayName ?? null,
    timeZone: details?.timeZone ?? report.timeZone ?? "UTC",
    currency: details?.currency ?? report.currency ?? "USD",
    serviceLevel: details?.serviceLevel ?? "GOOGLE_ANALYTICS_STANDARD",
    tokensUsed: ga4.tokensUsed,
    tokensLeftToday: ga4.tokensLeftToday,
  };
}

/** The site, as Bing lists it, when it is verified in this Bing account. */
export async function checkBingSite(bing: BingClient, wanted: string) {
  const sites = (await ask("bing", () => bing.userSites())).filter((s) => s.verified);
  if (sites.length === 0)
    throw new SetupProblem(
      "This Bing Webmaster Tools account has no verified sites. Verify the site in Bing first.",
    );
  const site = sites.find((s) => s.url.replace(/\/$/, "") === wanted.trim().replace(/\/$/, ""));
  if (!site)
    throw new SetupProblem(
      `${wanted} is not a verified site in this Bing Webmaster Tools account. Verified sites: ${sites.map((s) => s.url).join(", ")}`,
    );
  return site;
}

/** Proof of access to a Umami website: its name and domain, and its stats for the last day. */
export async function checkUmami(
  umami: UmamiClient,
  websiteId: string,
): Promise<{ name: string | null; domain: string | null }> {
  await assertUmamiVersion(umami);
  const website = await ask("umami", () => umami.website(websiteId));
  await ask("umami", () => umami.stats(websiteId, new Date(Date.now() - 86_400_000), new Date()));
  return website;
}

/** The repo, read with this token (or, without one, its public page). */
async function githubRepo(github: GithubClient, name: string, token: string | null) {
  try {
    return await github.repoByName(name);
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 403))
      throw new SetupProblem(
        `${name}: GitHub ${error.status === 404 ? "couldn't find this repo" : "refused access to this repo"} (HTTP ${error.status}). ` +
          (token
            ? "Check that the token may read this repo. An organization may have to allow fine-grained tokens and approve this one first."
            : "A private repo needs a token that may read it."),
      );
    return ask("github", () => Promise.reject(error));
  }
}

/**
 * Whether this token can read the repo's traffic (GitHub asks for write
 * access): one live call. The answer is kept on the project's link, and
 * traffic is shown only to projects whose own token can read it.
 */
export async function canReadTraffic(github: GithubClient, repoId: number) {
  if (!github.hasToken) return false;
  try {
    await github.traffic(repoId, "views");
    return true;
  } catch (error) {
    if (error instanceof HttpError && [401, 403, 404].includes(error.status)) return false;
    throw error;
  }
}

/** What the token can read, in plain lines, after the setup calls. */
export function githubAccess(
  token: string | null,
  traffic: boolean,
  github: GithubClient,
): string[] {
  const lines: string[] = [];
  if (!token)
    lines.push(
      "No token: 60 calls an hour for this server, no traffic and no discussions. Fine for small public repos.",
    );
  else if (!traffic)
    lines.push(
      "Traffic needs write access to this repo (GitHub's rule): this token cannot read it, so this project sees no traffic. Everything else works.",
    );
  else
    lines.push(
      "The token can read traffic. Its permissions should be read-only: Metadata, Contents, Issues, Pull requests, Actions, Administration (only for traffic) and Discussions.",
    );
  const left = github.remaining();
  if (left !== null) lines.push(`${left} calls left this hour${token ? " for this token" : ""}.`);
  if (github.tokenExpiresAt)
    lines.push(`The token expires on ${github.tokenExpiresAt.toISOString().slice(0, 10)}.`);
  return lines;
}

// ---------------------------------------------------------------------------
// Ad networks
// ---------------------------------------------------------------------------

export const isAdKey = (input: { type: string }): input is AdKey =>
  (AD_TYPES as readonly string[]).includes(input.type);

/** The fields of each network's key, as the API and the CLI take them. */
export const AD_KEY_FIELDS: Record<AdType, readonly string[]> = {
  adsense: ["refreshToken"],
  mediavine: ["token"],
  ezoic: ["apiKey"],
  raptive: ["clientId", "clientSecret"],
  gam: ["key"],
  mgid: ["clientId", "token"],
  sovrn: ["publisherId", "apiKey"],
  freestar: ["token"],
};

/** The secret stored for an ad key: its fields as JSON, trimmed. */
export function adSecret(input: AdKey): string {
  const fields: Record<string, string> = {};
  for (const name of AD_KEY_FIELDS[input.type]) {
    const value = (input as unknown as Record<string, unknown>)[name];
    if (typeof value !== "string" || !value.trim())
      throw new SetupProblem(`Send "${name}" as text`);
    // Ad Manager's key is a service account key file: checked and kept as compact JSON.
    fields[name] = input.type === "gam" ? googleKey(value).plain : value.trim();
  }
  return JSON.stringify(fields);
}

/** Networks whose API does not say which currency revenue is in: the owner gives it. */
export const OWNER_CURRENCY_TYPES: readonly AdType[] = ["mgid", "freestar"];

/**
 * The currency the owner gave for MGID or Freestar: a 3-letter ISO 4217
 * code, upper-cased. Missing or not a code: a clear 400. Undefined for every
 * other network (they say their currency, or it is documented).
 */
export function adCurrency(input: AdKey, required = true): string | undefined {
  if (!OWNER_CURRENCY_TYPES.includes(input.type)) return undefined;
  const given = (input as { currency?: unknown }).currency;
  const title = serviceTitle(input.type);
  if (given === undefined || given === null || given === "") {
    if (!required) return undefined;
    throw new SetupProblem(
      `${title}'s API does not say which currency its revenue is in: send "currency", the 3-letter ISO 4217 code of the account's revenue (for example USD or EUR)`,
    );
  }
  const code = isoCurrency(given);
  if (!code)
    throw new SetupProblem(
      `"currency" must be a 3-letter ISO 4217 currency code, for example USD or EUR`,
    );
  return code;
}

/** Where each network's key is made, for "refused" messages. */
const AD_HELP: Record<AdType, string> = {
  adsense: "Sign in with Google again with an account that can read this AdSense account.",
  mediavine:
    "Make a personal access token in the Mediavine dashboard (User Profile → Personal Access Tokens) with a user who can see the site.",
  ezoic:
    "Copy the API key from the Ezoic dashboard (Settings → API) and turn on Big Data Analytics there.",
  raptive:
    "Make a Creator API credential in the Raptive dashboard (Account Settings → Raptive Creator API) and send its Client ID and Client Secret.",
  gam: "In Ad Manager (Admin → Global settings → Network settings), turn on API access and add the service account's email as a service account user with a role that can run reports.",
  mgid: "Send the MGID API token and the account's client ID, as MGID gives them.",
  sovrn:
    "Make an API key in the Sovrn Platform (Account → API Keys; only the account owner can) and send it with the account's Publisher ID.",
  freestar: "Make an API token in the Freestar dashboard (Site Configuration → API Tokens).",
};

/**
 * A currency given for a connector already in Pragnatics must be the one it
 * stores revenue in: its stored days keep their currency, so a different one
 * needs a new connector.
 */
function assertSameCurrency(config: Record<string, unknown>, currency: string | undefined) {
  const stored = typeof config.currency === "string" ? config.currency : undefined;
  if (currency && stored && currency !== stored)
    throw new SetupProblem(
      `This connector stores revenue in ${stored}, so "currency" must be ${stored}. A different currency needs a new connector.`,
    );
}

/** Where the key is made; Ad Manager's names the service account to add. */
function adHelp(type: AdType, client: AdClient): string {
  const email = (client as { email?: unknown }).email;
  return type === "gam" && typeof email === "string"
    ? `${AD_HELP.gam} The service account is ${email}.`
    : AD_HELP[type];
}

/** The connector settings for a chosen site, before the network's own checks. */
function adConfigFor(type: AdType, site: AdSite): Record<string, unknown> {
  switch (type) {
    case "adsense": {
      const [accountId, siteId] = site.id.split("/");
      return {
        accountId,
        siteId: siteId ?? null,
        domain: site.domain,
        timeZone: site.timeZone ?? "UTC",
      };
    }
    case "ezoic":
      return { domainId: site.id, domain: site.domain };
    case "gam":
      return { networkCode: site.id, domain: site.name, timeZone: site.timeZone ?? "UTC" };
    default:
      return { siteId: site.id, domain: site.domain };
  }
}

/** A site's label: its domain, or its name, with the network's ID. */
const adLabel = (type: AdType, site: Pick<AdSite, "id" | "domain" | "name">) =>
  type === "adsense" && !site.id.includes("/")
    ? `${site.name ?? site.id} (${site.id}, every site)`
    : type === "gam"
      ? `${site.name ?? "Ad Manager network"} (${site.id}, every site)`
      : site.domain === site.id
        ? site.id
        : `${site.domain ?? site.name ?? site.id} (${site.id})`;

/** The sites an ad key can read. A refusal says where the key is made. */
async function adSites(type: AdType, client: AdClient) {
  return ask(type, () => client.sites(), adHelp(type, client));
}

/** Proof that the key reads the chosen site's reports: yesterday's totals. */
async function proveAdReports(type: AdType, client: AdClient) {
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  await ask(type, () => client.days(yesterday, yesterday), adHelp(type, client));
}

// ---------------------------------------------------------------------------
// Check: what a key can read, nothing saved
// ---------------------------------------------------------------------------

/** The source keys of the project's connectors of one type. */
async function keysInProject(db: Pick<Db, "select">, projectId: string, type: string) {
  const rows = await db
    .select({ key: connectors.sourceKey })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(and(eq(projectConnectors.projectId, projectId), eq(connectors.type, type)));
  return new Set(rows.map((r) => r.key));
}

/** What this key (or repo, or website) gives, for the person to choose from. Saves nothing. */
export async function checkSetup(
  db: Db,
  projectId: string,
  input: CheckInput,
  clients: SetupClients = serviceClients,
) {
  await assertProjectType(db, projectId, input.type);
  const inProject = await keysInProject(db, projectId, input.type);
  if (isAdKey(input)) {
    adCurrency(input);
    const lister = clients.ads(input.type, adSecret(input), null);
    const sites = await adSites(input.type, lister);
    // Ad Manager: the service account's email, to add as a user in Ad Manager.
    const email = (lister as { email?: unknown }).email;
    return {
      ...(typeof email === "string" ? { email } : {}),
      sites: sites.map((site) => ({
        id: site.id,
        name: site.name,
        domain: site.domain,
        label: adLabel(input.type, site),
        alreadyInProject: inProject.has(sourceKey(input.type, adConfigFor(input.type, site))),
      })),
    };
  }
  switch (input.type) {
    case "github": {
      const name = repoName(input.repo);
      const github = clients.github(input.token);
      const repo = await githubRepo(github, name, input.token);
      const traffic = await ask("github", () => canReadTraffic(github, repo.id));
      return {
        repo: { fullName: repo.fullName, private: repo.private },
        reads: { traffic, discussions: input.token !== null && repo.hasDiscussions },
        token: { expiresAt: github.tokenExpiresAt?.toISOString() ?? null },
        notes: githubAccess(input.token, traffic, github),
        alreadyInProject: inProject.has(sourceKey("github", { repoId: repo.id })),
      };
    }
    case "gsc": {
      const { key } = googleKey(input.key);
      const gsc = clients.gsc(key);
      const sites = await ask("gsc", () => gsc.sites());
      return {
        email: gsc.email,
        sites: sites.map((s) => ({
          siteUrl: s.siteUrl,
          permission: s.permissionLevel,
          alreadyInProject: inProject.has(s.siteUrl),
        })),
      };
    }
    case "ga4": {
      const { key } = googleKey(input.key);
      const ga4 = clients.ga4(key);
      const list = await ask(
        "ga4",
        () => ga4.properties(),
        "Listing the properties needs the Google Analytics Admin API turned on in the key's Google Cloud project.",
      );
      return {
        email: ga4.email,
        properties: list.map((p) => ({
          id: p.propertyId,
          name: p.displayName,
          account: p.account,
          alreadyInProject: inProject.has(p.propertyId),
        })),
      };
    }
    case "bing": {
      const bing = clients.bing(input.apiKey);
      const sites = await ask("bing", () => bing.userSites());
      return {
        sites: sites.map((s) => ({
          url: s.url,
          verified: s.verified,
          alreadyInProject: inProject.has(s.url),
        })),
      };
    }
    case "umami": {
      const url = umamiUrl(input.url);
      const websiteId = umamiWebsiteId(input.websiteId);
      const website = await checkUmami(
        clients.umami(url, umamiAuthFor(url, input.auth)),
        websiteId,
      );
      return {
        website,
        cloud: isUmamiCloud(url),
        alreadyInProject: inProject.has(sourceKey("umami", { baseUrl: url, websiteId })),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Add: a new connector, or one already in Pragnatics linked to the project
// ---------------------------------------------------------------------------

export interface AddResult {
  connector: { id: string; name: string; type: string };
  /** It was already in Pragnatics: its data is there at once. */
  linked: boolean;
  /** It became the project's primary analytics connector. */
  primary: boolean;
  /** A new connector's page rules came from the project's primary analytics connector. */
  pageRulesFromPrimary: boolean;
  /** What it reads, for messages (sc-domain:x.com, owner/repo, …). */
  label: string;
  /** One plain sentence about what was done. */
  message: string;
  /** Plain lines with more detail (GitHub access, GA4 property settings). */
  notes: string[];
  /**
   * Hostnames the new connector's service filled in on the project's other
   * connectors (they had none), each asked for a re-count, and the projects
   * whose page rules that changed: for the audit log.
   */
  hostnamesFilled?: { hostnames: string[]; connectorIds: string[]; projectIds: string[] };
  /**
   * A linked connector's page rules differed from the project's: the set
   * kept (AddOptions.pageRules), what changed, the connectors changed (each
   * asked for a re-count) and the projects whose page rules that changed:
   * for the audit log.
   */
  pageRulesAligned?: {
    kept: "project" | "connector";
    changed: Record<string, { from: unknown; to: unknown }>;
    connectorIds: string[];
    projectIds: string[];
  };
}

const FIRST_SYNC: Record<string, string> = {
  umami: "The first sync copies its whole history.",
  ga4: "The first sync copies from the property's first day, newest month first.",
  gsc: "The first sync copies the last 16 months, newest first.",
  bing: "The first sync copies what Bing Webmaster Tools keeps.",
  github: "The first sync copies the repo's whole history.",
  pragnatics: "Add its snippet to the site's pages: hits are counted as they arrive.",
  ...Object.fromEntries(
    AD_TYPES.map((type) => [
      type,
      "The first sync copies up to 3 years of revenue, newest first, and then reads the last 3 days again every day, and older days' totals until the network's revenue is final.",
    ]),
  ),
};

const secretFor = (plain: string, secretKey: string) => encryptSecret(plain, secretKey);

/**
 * The page rules a connector already in Pragnatics and the project must both
 * keep once linked, or null when they keep the same ones already (or the
 * project has no website connector yet: it takes the connector's). Throws
 * PageRulesDiffer when they differ and the caller hasn't chosen. Run with
 * the projects' page rules locked.
 */
async function rulesToKeep(
  tx: Pick<Db, "select">,
  projectId: string,
  existing: Connector,
  options: AddOptions,
): Promise<{ kept: "project" | "connector"; rules: PageRules; other: PageRules } | null> {
  if (!(await hasWebsiteConnector(tx, projectId))) return null;
  const [current] = await tx.select().from(connectors).where(eq(connectors.id, existing.id));
  const project = pageRulesOf(await projectPageRules(tx, projectId));
  const connector = pageRulesOf(current ?? existing);
  const differ = pageRuleDifferences(project, connector);
  if (!differ.length) return null;
  // Only hostnames differ and one side has none: the other side's apply.
  const fill =
    differ.length === 1 && differ[0] === "hostnames"
      ? !project.hostnames.length
        ? "connector"
        : !connector.hostnames.length
          ? "project"
          : undefined
      : undefined;
  const kept = options.pageRules ?? fill;
  if (!kept)
    throw new PageRulesDiffer(
      differ.map((rule) => ({
        rule,
        project: describePageRule(rule, project),
        connector: describePageRule(rule, connector),
      })),
    );
  return kept === "project"
    ? { kept, rules: project, other: connector }
    : { kept, rules: connector, other: project };
}

/**
 * Gives every connector that must keep the project's page rules (now with
 * the linked one) the rules chosen (rulesToKeep), each asked for a re-count.
 * A connector another project uses too changes only when the caller may
 * change it in every project (AddOptions.mayChangeShared).
 */
async function keepRules(
  tx: Pick<Db, "select" | "selectDistinct" | "update" | "execute">,
  projectId: string,
  align: NonNullable<Awaited<ReturnType<typeof rulesToKeep>>>,
  options: AddOptions,
): Promise<NonNullable<AddResult["pageRulesAligned"]>> {
  const linked = await linkedRuleConnectors(tx, projectId);
  const rows = linked.connectorIds.length
    ? await tx
        .select({ id: connectors.id, connector: connectors })
        .from(connectors)
        .where(inArray(connectors.id, linked.connectorIds))
        .orderBy(connectors.id)
        .for("update")
    : [];
  const change = rows.filter((r) => !sameRules(r.connector, align.rules)).map((r) => r.id);
  if (change.length) {
    const [elsewhere] = await tx
      .select({ id: projectConnectors.projectId })
      .from(projectConnectors)
      .where(
        and(
          inArray(projectConnectors.connectorId, change),
          ne(projectConnectors.projectId, projectId),
        ),
      )
      .limit(1);
    if (elsewhere && (await options.mayChangeShared?.(tx, change)) !== true)
      throw new SetupProblem(
        `Keeping ${align.kept === "project" ? "this project's" : "the connector's"} page rules changes connectors that other projects use too, and you can't change page rules in all of them. Ask someone who manages those projects, or choose the other set.`,
      );
    await tx
      .update(connectors)
      .set({
        ...align.rules,
        pageKeysRecount: { requestedAt: new Date().toISOString() },
        updatedAt: new Date(),
      })
      .where(inArray(connectors.id, change));
  }
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of pageRuleDifferences(align.other, align.rules))
    changed[key] = { from: align.other[key], to: align.rules[key] };
  // The projects whose page rules changed: those using a connector that
  // changed (this one's stay when its rules are kept).
  const users = change.length
    ? await tx
        .selectDistinct({ id: projectConnectors.projectId })
        .from(projectConnectors)
        .where(inArray(projectConnectors.connectorId, change))
    : [];
  const projectIds = users
    .map((u) => u.id)
    .filter((id) => align.kept === "connector" || id !== projectId)
    .sort();
  return { kept: align.kept, changed, connectorIds: change, projectIds };
}

/**
 * Places a connector in the project: links the one already in Pragnatics (after
 * `proveAccess`, with this project's key), or makes a new one. Refuses one
 * already in this project and one the project has no room for.
 */
async function place(
  db: Db,
  projectId: string,
  secretKey: string,
  what: {
    type: SetupType;
    config: Record<string, unknown>;
    label: string;
    plain: string | null;
    trafficAccess?: boolean;
    /** The site's hostnames as the service knows them, for a project's first website connector. */
    hostnames?: () => Promise<string[]>;
    /**
     * The live check for a connector already in Pragnatics, against its stored
     * settings (never the caller's spelling of them): the sync reads it with
     * those, so the key must work with those. Every type has one.
     */
    proveAccess: (existing: Connector) => Promise<void>;
    /** The values of a new connector. No name: "<project> <service>" (`defaultName`). */
    make: () => Promise<
      Pick<typeof connectors.$inferInsert, "visitDefinition" | "saltPeriod"> & {
        /** The new connector's ID, when it had to be known before (Ad Manager's report). */
        id?: string;
        name?: string;
        config?: Record<string, unknown>;
      }
    >;
  },
  options: AddOptions,
): Promise<Omit<AddResult, "notes">> {
  const key = sourceKey(what.type, what.config);
  const existing = await findConnector(db, what.type, key);
  if (existing) {
    const [here] = await db
      .select({ project: projects.name })
      .from(projectConnectors)
      .innerJoin(projects, eq(projects.id, projectConnectors.projectId))
      .where(
        and(
          eq(projectConnectors.projectId, projectId),
          eq(projectConnectors.connectorId, existing.id),
        ),
      );
    if (here)
      throw new AlreadyInProject(
        `"${here.project}" already has ${serviceTitle(what.type)} for ${what.label} ("${existing.name}")`,
      );
  }
  // Before any call to the service: a Search Console or Bing property that
  // overlaps one the project has is refused here (and again when linked).
  await assertConnectorFits(
    db,
    projectId,
    what.type,
    existing?.id,
    typeof what.config.siteUrl === "string" ? what.config.siteUrl : undefined,
  );
  const title = serviceTitle(what.type);
  const linkOptions = { trafficAccess: what.trafficAccess };
  if (existing) {
    await what.proveAccess(existing);
    const { primary, aligned } = await db.transaction(async (tx) => {
      // The page rules of every project concerned (this one's, and the
      // connector's), before any other lock (as changeProjectPageRules).
      const website = existing.type !== "github";
      if (website) {
        const [theirs] = await tx
          .select({ id: projectConnectors.projectId })
          .from(projectConnectors)
          .where(eq(projectConnectors.connectorId, existing.id))
          .limit(1);
        const mine = await linkedRuleConnectors(tx, projectId);
        const other = theirs ? await linkedRuleConnectors(tx, theirs.id) : null;
        const held = [...mine.projectIds, ...(other?.projectIds ?? [])];
        await lockPageRules(tx, held, "exclusive");
        // Who keeps them, read again under the locks: a project linked
        // meanwhile counts (keepRules re-reads this set and may change it).
        const lockedMine = await linkedRuleConnectors(tx, projectId);
        const [theirsNow] = await tx
          .select({ id: projectConnectors.projectId })
          .from(projectConnectors)
          .where(eq(projectConnectors.connectorId, existing.id))
          .limit(1);
        const lockedOther = theirsNow ? await linkedRuleConnectors(tx, theirsNow.id) : null;
        if (
          [...lockedMine.projectIds, ...(lockedOther?.projectIds ?? [])].some(
            (id) => !held.includes(id),
          )
        )
          throw new SetupProblem("The project's connectors changed meanwhile. Try again.");
      }
      const align = website ? await rulesToKeep(tx, projectId, existing, options) : null;
      await lockConnectorNames(tx);
      // Its name stays: refused when another connector here already has it.
      const [current] = await tx
        .select({ name: connectors.name })
        .from(connectors)
        .where(eq(connectors.id, existing.id));
      const name = current?.name ?? existing.name;
      if (await nameTakenIn(tx, [projectId], name, existing.id))
        throw new NameTaken(
          `Another connector in this project is already called ${name}. Rename one of them first.`,
        );
      const linked = await linkConnector(tx, projectId, existing.id, linkOptions);
      if (what.plain)
        await saveCredential(tx, existing.id, projectId, secretFor(what.plain, secretKey));
      await updateConnectorStatus(tx, [existing.id]);
      const aligned = align ? await keepRules(tx, projectId, align, options) : undefined;
      return { ...linked, aligned };
    });
    const ruled = aligned
      ? aligned.kept === "project"
        ? " It now keeps this project's page rules; its stored pages are counted again."
        : " This project now keeps the connector's page rules; its stored pages are counted again."
      : "";
    return {
      connector: { id: existing.id, name: existing.name, type: existing.type },
      linked: true,
      primary,
      pageRulesFromPrimary: false,
      label: what.label,
      message: `Added ${title} for ${what.label}. It was already in Pragnatics, so its data is here at once.${primary ? " It is the project's primary website analytics connector." : ""}${ruled}`,
      ...(aligned ? { pageRulesAligned: aligned } : {}),
    };
  }
  const values = await what.make();
  // A project's website connectors share one set of page rules, so their
  // pages match: a new one copies them. The first one takes the given rules,
  // with the service's hostnames when none are given. The rules are read
  // under the lock below (a change or another add may come meanwhile); this
  // early look only says whether the service's hostnames will be needed,
  // asked here so no lock waits on the service.
  const website = what.type !== "github";
  const early = website && (await hasWebsiteConnector(db, projectId));
  const serviceHostnames =
    website &&
    (early ? !(await projectPageRules(db, projectId)).hostnames.length : !options.hostnames?.length)
      ? await (what.hostnames?.() ?? Promise.resolve([])).catch(() => [])
      : [];
  const config = values.config ?? what.config;
  const { made, primary, filled, fromPrimary } = await db.transaction(async (tx) => {
    // The project's page rules (and those linked to them) may change: a
    // first website connector sets them, hostnames may be filled.
    if (website) {
      const { projectIds } = await linkedRuleConnectors(tx, projectId);
      await lockPageRules(tx, projectIds, "exclusive");
      // Who keeps them, read again under the locks: a project linked meanwhile counts.
      const locked = await linkedRuleConnectors(tx, projectId);
      if (locked.projectIds.some((id) => !projectIds.includes(id)))
        throw new SetupProblem("The project's connectors changed meanwhile. Try again.");
    }
    const fromPrimary = await hasWebsiteConnector(tx, projectId);
    const pageRules = fromPrimary
      ? pageRulesOf(await projectPageRules(tx, projectId))
      : {
          ...DEFAULT_PAGE_KEY_SETTINGS,
          ...checkPageRules(
            Object.fromEntries(
              (["queryAllowlist", "lowercasePaths", "mergeSlashes", "mergeHostnames"] as const)
                .filter((k) => options[k] !== undefined)
                .map((k) => [k, options[k]]),
            ),
          ),
          hostnames: options.hostnames?.length
            ? addHosts([], options.hostnames.map(hostnameOf))
            : serviceHostnames,
        };
    // The project's connectors have no hostnames yet (an ad network came
    // first): this service's fill them, for the project's other connectors
    // too, whose stored pages are then counted again.
    const serviceFill =
      fromPrimary && website && !pageRules.hostnames.length ? serviceHostnames : [];
    await lockConnectorNames(tx);
    // The project's row lock (linkConnector takes it too): two adds to one
    // project take turns, so both can't take the same name.
    const [project] = await tx
      .select({ name: projects.name })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("update");
    // Every connector that keeps the project's rules (and those of projects
    // sharing one of them), locked; only the empty ones are filled, and a
    // shared one only when the caller may change it everywhere.
    let fillOthers: string[] = [];
    let filled: AddResult["hostnamesFilled"];
    if (serviceFill.length) {
      const linked = await linkedRuleConnectors(tx, projectId);
      const empty = linked.connectorIds.length
        ? await tx
            .select({ id: connectors.id })
            .from(connectors)
            .where(
              and(
                inArray(connectors.id, linked.connectorIds),
                sql`cardinality(${connectors.hostnames}) = 0`,
              ),
            )
            .orderBy(connectors.id)
            .for("update")
        : [];
      const shared = linked.projectIds.length > 1;
      if (
        empty.length &&
        (!shared || (await options.mayChangeShared?.(tx, linked.connectorIds)) === true)
      ) {
        fillOthers = serviceFill;
        filled = {
          hostnames: serviceFill,
          connectorIds: empty.map((e) => e.id),
          projectIds: linked.projectIds,
        };
      }
    }
    if (fillOthers.length) pageRules.hostnames = fillOthers;
    const base = values.name ?? defaultName(project?.name ?? "", what.type);
    let name = base;
    if (options.name) await assertNameFree(tx, [projectId], name, null);
    else
      for (let n = 2; await nameTakenIn(tx, [projectId], name, null); n++) name = numbered(base, n);
    const [made] = await tx
      .insert(connectors)
      .values({
        ...(values.id ? { id: values.id } : {}),
        type: what.type,
        name,
        config,
        visitDefinition: values.visitDefinition,
        saltPeriod: values.saltPeriod,
        sourceKey: key,
        ...pageRules,
      })
      .returning();
    if (!made) throw new PragnaticsError("Could not make the connector");
    if (fillOthers.length)
      await tx
        .update(connectors)
        .set({
          hostnames: fillOthers,
          pageKeysRecount: { requestedAt: new Date().toISOString() },
          updatedAt: new Date(),
        })
        .where(
          and(
            inArray(connectors.id, filled?.connectorIds ?? []),
            sql`cardinality(${connectors.hostnames}) = 0`,
          ),
        );
    const { primary } = await linkConnector(tx, projectId, made.id, linkOptions);
    if (what.plain) await saveCredential(tx, made.id, projectId, secretFor(what.plain, secretKey));
    return { made, primary, filled, fromPrimary };
  });
  return {
    connector: { id: made.id, name: made.name, type: made.type },
    linked: false,
    primary,
    pageRulesFromPrimary: fromPrimary && what.type !== "github",
    label: what.label,
    message: `Added ${title} for ${what.label}. ${FIRST_SYNC[what.type]}${primary ? " It is the project's primary website analytics connector." : ""}`,
    ...(filled ? { hostnamesFilled: filled } : {}),
  };
}

/** A Umami website's domain as a hostname list (Umami takes it as typed: `example.com`, `https://example.com/`). */
function umamiHosts(domain: string | null): string[] {
  if (!domain) return [];
  try {
    return [hostnameOf(domain)];
  } catch {
    return [];
  }
}

/** Page rules suggested when a site is added (suggestPageRules). */
export interface PageRulesSuggestion {
  /** The project already has website connectors: a new one copies their rules, nothing to ask. */
  fromProject: boolean;
  rules: Required<PageKeySettings> & { hostnames: string[]; queryAllowlist: string[] };
  /**
   * The same path in two spellings that differ only in case, found in the
   * site's own recent data: so lowercasePaths is suggested off.
   */
  sameCase: [string, string] | null;
}

/** Days of the site's own data read to suggest page rules. */
const SUGGEST_DAYS = 90;

/**
 * The page rules to suggest for a site being added, from the service: its
 * hostnames, and whether its paths are case-sensitive (the same path seen in
 * two spellings, such as /Guide and /guide, among its most viewed recent
 * paths: then lowercasing is suggested off). A project that already has
 * website connectors answers their rules (`fromProject`). Saves nothing;
 * when the service can't say, the defaults stay.
 */
export async function suggestPageRules(
  db: Db,
  projectId: string,
  input: AddInput,
  clients: SetupClients = serviceClients,
): Promise<PageRulesSuggestion> {
  await assertProjectType(db, projectId, input.type);
  if (await hasWebsiteConnector(db, projectId))
    return {
      fromProject: true,
      rules: { ...pageRulesOf(await projectPageRules(db, projectId)) },
      sameCase: null,
    };
  let hostnames: string[] = [];
  let paths: string[] = [];
  const quietly = async <T>(read: () => Promise<T>, fallback: T) => {
    try {
      return await read();
    } catch {
      return fallback;
    }
  };
  const to = new Date();
  const from = new Date(to.getTime() - SUGGEST_DAYS * 86_400_000);
  if (input.type === "umami") {
    const url = umamiUrl(input.url);
    const umami = clients.umami(url, umamiAuthFor(url, input.auth));
    const websiteId = umamiWebsiteId(input.websiteId);
    const website = await quietly(() => umami.website(websiteId), null);
    hostnames = umamiHosts(website?.domain ?? null);
    paths = await quietly(
      async () =>
        (await umami.metricValues(websiteId, "path", from, to, undefined, undefined, false, 1000))
          .map((r) => r.x ?? "")
          .filter(Boolean),
      [] as string[],
    );
  } else if (input.type === "ga4") {
    const ga4 = clients.ga4(googleKey(input.key).key);
    const propertyId = ga4PropertyId(input.propertyId);
    hostnames = await quietly(() => ga4.webStreamHosts(propertyId), [] as string[]);
    paths = await quietly(
      () =>
        ga4.pagePaths(propertyId, from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)),
      [] as string[],
    );
  } else if (input.type === "gsc" || input.type === "bing") {
    hostnames = addHosts([], [siteHost(input.siteUrl)]);
  }
  const sameCase = caseVariants(paths);
  return {
    fromProject: false,
    rules: {
      ...DEFAULT_PAGE_KEY_SETTINGS,
      hostnames: addHosts([], hostnames),
      lowercasePaths: sameCase === null,
    },
    sameCase,
  };
}

/** Whether the project has a website connector (anything but GitHub): its page rules are set. */
async function hasWebsiteConnector(db: Pick<Db, "select">, projectId: string) {
  const [row] = await db
    .select({ id: connectors.id })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(and(eq(projectConnectors.projectId, projectId), ne(connectors.type, "github")))
    .limit(1);
  return row !== undefined;
}

/** A name as given, or the type's default. */
const nameOr = (given: string | undefined, fallback: string) => given || fallback;

/** `name` with " 2", " 3"… cut to fit 80 characters (the app's `suggestedName` does the same). */
const numbered = (name: string, n: number) => {
  const suffix = n === 1 ? "" : ` ${n}`;
  return name.slice(0, CONNECTOR_NAME_MAX - suffix.length).trimEnd() + suffix;
};

/**
 * A new connector's name when none is given: the project's name and the
 * service's ("Example Umami", "Example Search Console"), as the app's add
 * forms suggest. GitHub connectors are named after the repo instead.
 */
export const defaultName = (projectName: string, type: string) =>
  numbered(`${projectName.trim()} ${serviceName(type)}`.trim(), 1);

/**
 * Adds a connector to the project after a live check with the given key: a
 * new one, or the one already in Pragnatics (its data is there at once). The
 * first website analytics connector becomes the project's primary.
 */
export async function addConnector(
  db: Db,
  projectId: string,
  input: AddInput,
  secretKey: string,
  options: AddOptions = {},
  clients: SetupClients = serviceClients,
): Promise<AddResult> {
  await assertProjectType(db, projectId, input.type);
  // A given name is checked now, before the live check; a connector already in
  // Pragnatics keeps its own name, so it is ignored there.
  if (options.name !== undefined && options.name !== "")
    options = { ...options, name: connectorName(options.name) };
  else options = { ...options, name: undefined };
  // Page rules are checked before any live call (they are used only for a
  // project's first website connector).
  for (const host of options.hostnames ?? []) hostnameOf(host);
  checkPageRules(
    Object.fromEntries(
      (["queryAllowlist", "lowercasePaths", "mergeSlashes", "mergeHostnames"] as const)
        .filter((k) => options[k] !== undefined)
        .map((k) => [k, options[k]]),
    ),
  );
  if (isAdKey(input)) {
    const type = input.type;
    const plain = adSecret(input);
    const lister = clients.ads(type, plain, null);
    const sites = await adSites(type, lister);
    const wanted = input.site.trim();
    const site = sites.find((s) => s.id === wanted);
    if (!site)
      throw new SetupProblem(
        `This key can't read ${wanted}. ${sites.length ? `It can read: ${sites.map((s) => s.id).join(", ")}.` : "It can't read any site."} ${adHelp(type, lister)}`,
      );
    const currency = adCurrency(input);
    let config: Record<string, unknown>;
    try {
      config = { ...adConfigFor(type, site), ...(currency ? { currency } : {}), ...options.config };
      adSettings(type, config);
    } catch (error) {
      throw new SetupProblem((error as Error).message);
    }
    const existing = await findConnector(db, type, sourceKey(type, config));
    if (existing) assertSameCurrency(existing.config, currency);
    // The connector's ID before it is made: an Ad Manager connector's hidden
    // report is named after it, and the proof below already uses that report.
    const connectorId = existing?.id ?? randomUUID();
    // Proof of access to the reports, for a new site and for one already in Pragnatics.
    await proveAdReports(type, clients.ads(type, plain, config, adReport(db, connectorId)));
    const result = await place(
      db,
      projectId,
      secretKey,
      {
        type,
        config,
        label: adLabel(type, site),
        plain,
        proveAccess: async () => {},
        make: async () => ({ id: connectorId, name: options.name }),
      },
      options,
    );
    return { ...result, notes: [] };
  }
  switch (input.type) {
    case "github": {
      const name = repoName(input.repo);
      const github = clients.github(input.token);
      const repo = await githubRepo(github, name, input.token);
      // Traffic is checked with this project's own token, never borrowed from
      // another project that links the same repo.
      const trafficAccess = await ask("github", () => canReadTraffic(github, repo.id));
      const result = await place(
        db,
        projectId,
        secretKey,
        {
          type: "github",
          config: { repo: repo.fullName, repoId: repo.id },
          label: repo.fullName,
          plain: input.token ? JSON.stringify({ token: input.token }) : null,
          trafficAccess,
          // The connector's key is the repo ID GitHub gave above with this
          // token, so the checks above were already with the stored repo.
          proveAccess: async () => {},
          make: async () => ({ name: nameOr(options.name, repo.fullName) }),
        },
        options,
      );
      return { ...result, notes: githubAccess(input.token, trafficAccess, github) };
    }
    case "gsc": {
      const { key, plain } = googleKey(input.key);
      const siteUrl = input.siteUrl.trim();
      let config: Record<string, unknown>;
      try {
        config = { ...gscConfig({ ...options.config, siteUrl }) };
      } catch (error) {
        throw new SetupProblem((error as Error).message);
      }
      // Proof of access, for a new property and for one already in Pragnatics.
      const gsc = clients.gsc(key);
      await checkGscSite(gsc, siteUrl);
      const result = await place(
        db,
        projectId,
        secretKey,
        {
          type: "gsc",
          config,
          label: siteUrl,
          plain,
          hostnames: async () => addHosts([], [siteHost(siteUrl)]),
          proveAccess: async (existing) => {
            const stored = String(existing.config.siteUrl);
            if (stored !== siteUrl) await checkGscSite(gsc, stored);
          },
          make: async () => ({ name: options.name }),
        },
        options,
      );
      return { ...result, notes: [] };
    }
    case "ga4": {
      const { key, plain } = googleKey(input.key);
      const propertyId = ga4PropertyId(input.propertyId);
      try {
        ga4Config({ ...options.config, propertyId });
      } catch (error) {
        throw new SetupProblem((error as Error).message);
      }
      const ga4 = clients.ga4(key);
      // Proof of access, for a new property and for one already in Pragnatics.
      const found = await checkGa4Property(ga4, propertyId);
      const config = {
        ...ga4Config({
          propertyId,
          timeZone: found.timeZone,
          currency: found.currency,
          serviceLevel: found.serviceLevel,
          ...options.config,
        }),
        // GA4's own name for the property, for the connector's label (its name can change).
        ...(found.name ? { propertyName: found.name } : {}),
      };
      const result = await place(
        db,
        projectId,
        secretKey,
        {
          type: "ga4",
          config: { propertyId },
          label: found.name ? `${found.name} (${propertyId})` : propertyId,
          plain,
          hostnames: async () => addHosts([], await ga4.webStreamHosts(propertyId)),
          proveAccess: async (existing) => {
            const stored = String(existing.config.propertyId);
            if (stored !== propertyId) await checkGa4Property(ga4, stored);
          },
          make: async () => ({
            name: options.name,
            config,
          }),
        },
        options,
      );
      return {
        ...result,
        notes: result.linked
          ? []
          : [
              `Property ${propertyId}: time zone ${config.timeZone}, currency ${config.currency}. The access check used ${found.tokensUsed} GA4 token(s)${found.tokensLeftToday !== null ? `; ${found.tokensLeftToday} left today` : ""}.`,
            ],
      };
    }
    case "bing": {
      let limits: Record<string, unknown>;
      try {
        limits = { ...bingConfig({ ...options.config, siteUrl: "https://example.com/" }) };
      } catch (error) {
        throw new SetupProblem((error as Error).message);
      }
      const bing = clients.bing(input.apiKey);
      const site = await checkBingSite(bing, input.siteUrl);
      const config = { ...limits, siteUrl: site.url };
      const result = await place(
        db,
        projectId,
        secretKey,
        {
          type: "bing",
          config,
          label: site.url,
          plain: JSON.stringify({ apiKey: input.apiKey }),
          hostnames: async () => addHosts([], [siteHost(site.url)]),
          // Proof of access to a site already in Pragnatics: its totals, with this key.
          proveAccess: async (existing) => {
            const stored = String(existing.config.siteUrl);
            await ask("bing", () => bing.siteDays(stored));
          },
          make: async () => ({ name: options.name }),
        },
        options,
      );
      return { ...result, notes: [] };
    }
    case "pragnatics": {
      let settings: ReturnType<typeof checkTagSettings>;
      try {
        settings = checkTagSettings(input as Record<string, unknown>);
      } catch (error) {
        throw new SetupProblem((error as Error).message);
      }
      // The tag counts only its site's domains: the project's hostnames, or
      // the ones given with the add (they fill a project that has none).
      const given = addHosts([], (options.hostnames ?? []).map(hostnameOf));
      if (!given.length && !(await projectPageRules(db, projectId)).hostnames.length)
        throw new SetupProblem(
          'A Pragnatics tag counts only its own site: send "hostnames", the domains it may count (for example ["example.com"]). In a project without domains they become the domains of the project, so in its other connectors pages from any other domain show with the domain in front.',
        );
      const config = {
        siteId: newSiteId(),
        saltPeriod: settings.saltPeriod ?? "monthly",
        filterBots: settings.filterBots ?? true,
        respectDnt: settings.respectDnt ?? false,
        respectGpc: settings.respectGpc ?? false,
      };
      const result = await place(
        db,
        projectId,
        secretKey,
        {
          type: "pragnatics",
          config,
          label: config.siteId,
          plain: null,
          hostnames: async () => given,
          // A new site ID every time: never one already in Pragnatics.
          proveAccess: async () => {},
          make: async () => ({
            name: options.name,
            visitDefinition: "inactivity_30m",
            saltPeriod: SALT_COLUMN[config.saltPeriod],
          }),
        },
        options,
      );
      return { ...result, notes: [] };
    }
    case "umami": {
      const url = umamiUrl(input.url);
      const websiteId = umamiWebsiteId(input.websiteId);
      // Proof of access, for a new website and for one already in Pragnatics.
      const website = await checkUmami(
        clients.umami(url, umamiAuthFor(url, input.auth)),
        websiteId,
      );
      const access = options.umamiAddress;
      const config = {
        importEvents: true,
        ...umamiPropertiesDays(options.config),
        ...(access && "publicOnly" in access ? { publicOnly: true } : {}),
        ...(access && "privateAllowedBy" in access
          ? { privateAllowed: { by: access.privateAllowedBy, at: new Date().toISOString() } }
          : {}),
        baseUrl: url,
        websiteId,
      };
      const label = website.domain ?? `${url}/websites/${websiteId}`;
      const result = await place(
        db,
        projectId,
        secretKey,
        {
          type: "umami",
          config,
          label,
          plain: JSON.stringify(input.auth),
          hostnames: async () => umamiHosts(website.domain),
          // The connector's key lowercases the address and ID, so the one in
          // Pragnatics may be written differently: check this key with its own.
          proveAccess: async (existing) => {
            const storedUrl = String(existing.config.baseUrl);
            const storedId = String(existing.config.websiteId);
            if (storedUrl !== url || storedId !== websiteId)
              await checkUmami(clients.umami(storedUrl, input.auth), storedId);
          },
          make: async () => ({
            name: options.name,
            visitDefinition: "source",
            saltPeriod: options.saltPeriod ?? "month",
          }),
        },
        options,
      );
      return { ...result, notes: [] };
    }
  }
}

// ---------------------------------------------------------------------------
// A project's new key
// ---------------------------------------------------------------------------

/** The connector, when the project uses it. */
export async function projectConnector(
  db: Pick<Db, "select">,
  projectId: string,
  connectorId: string,
) {
  const [row] = await db
    .select({ connector: connectors })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(
      and(
        eq(projectConnectors.projectId, projectId),
        eq(projectConnectors.connectorId, connectorId),
      ),
    );
  if (!row) throw new ConnectorNotFound(`No connector ${connectorId} in this project`);
  return row.connector;
}

/**
 * Replaces the project's key for a connector after a live check with the new
 * key. A GitHub repo also takes no token (`token: null`): the project's
 * token is removed, and with it its traffic.
 */
export async function setConnectorKey(
  db: Db,
  projectId: string,
  connectorId: string,
  input: KeyInput,
  secretKey: string,
  clients: SetupClients = serviceClients,
): Promise<{ connector: Connector; notes: string[] }> {
  const row = await projectConnector(db, projectId, connectorId);
  if (row.type !== input.type)
    throw new SetupProblem(
      `"${row.name}" is a ${serviceTitle(row.type)} connector: send its kind of key`,
    );
  const save = (plain: string) =>
    db.transaction(async (tx) => {
      await saveCredential(tx, row.id, projectId, secretFor(plain, secretKey));
      await updateConnectorStatus(tx, [row.id]);
    });
  if (isAdKey(input)) {
    const plain = adSecret(input);
    const type = input.type;
    const wanted = adSiteId(type, row.config);
    // MGID and Freestar: a currency is optional here, and must be the connector's.
    assertSameCurrency(row.config, adCurrency(input, false));
    const lister = clients.ads(type, plain, null);
    const sites = await adSites(type, lister);
    if (!sites.some((s) => s.id === wanted))
      throw new SetupProblem(`This key can't read ${wanted}. ${adHelp(type, lister)}`);
    await proveAdReports(type, clients.ads(type, plain, row.config, adReport(db, row.id)));
    await save(plain);
    return { connector: row, notes: [] };
  }
  switch (input.type) {
    case "github": {
      const github = clients.github(input.token);
      const { repo } = await ask("github", () => github.repo(Number(row.config.repoId)));
      if (!repo) throw new SetupProblem("GitHub did not answer with the repo");
      const trafficAccess = await ask("github", () => canReadTraffic(github, repo.id));
      await db.transaction(async (tx) => {
        if (input.token)
          await saveCredential(
            tx,
            row.id,
            projectId,
            secretFor(JSON.stringify({ token: input.token }), secretKey),
          );
        else await removeCredential(tx, row.id, projectId);
        await setTrafficAccess(tx, row.id, projectId, trafficAccess);
        await updateConnectorStatus(tx, [row.id]);
      });
      return { connector: row, notes: githubAccess(input.token, trafficAccess, github) };
    }
    case "gsc": {
      const { key, plain } = googleKey(input.key);
      await checkGscSite(clients.gsc(key), String(row.config.siteUrl));
      await save(plain);
      return { connector: row, notes: [] };
    }
    case "ga4": {
      const { key, plain } = googleKey(input.key);
      await checkGa4Property(clients.ga4(key), ga4Config(row.config).propertyId);
      await save(plain);
      return { connector: row, notes: [] };
    }
    case "bing": {
      await checkBingSite(clients.bing(input.apiKey), String(row.config.siteUrl));
      await save(JSON.stringify({ apiKey: input.apiKey }));
      return { connector: row, notes: [] };
    }
    case "umami": {
      const url = String(row.config.baseUrl);
      // Checked as the sync will connect: a public address only when so stored.
      await checkUmami(
        clients.umami(url, umamiAuthFor(url, input.auth), {
          publicOnly: row.config.publicOnly === true,
        }),
        String(row.config.websiteId),
      );
      await save(JSON.stringify(input.auth));
      return { connector: row, notes: [] };
    }
  }
}

// ---------------------------------------------------------------------------
// A project's connectors, for the app
// ---------------------------------------------------------------------------

export interface ConnectorItem {
  id: string;
  type: string;
  name: string;
  /** What it reads: sc-domain:x.com, owner/repo, GA4 property name (id), a site, a Umami website. */
  label: string;
  /** Only website analytics connectors are ever primary. */
  primary: boolean;
  status: "ok" | "syncing" | "failing" | "paused" | "waiting";
  lastSyncAt: string | null;
  lastError: string | null;
  /** While the first copy runs; null when it is done (or not known). */
  firstSync: { done: false; detail: string } | null;
  /** This project's key. */
  key: {
    has: boolean;
    lastWorkedAt: string | null;
    refusedAt: string | null;
    refusedReason: string | null;
    /** GitHub: when the token expires, as GitHub said in the latest sync that used it. */
    expiresAt: string | null;
  };
  github?: { traffic: boolean };
  /**
   * GA4: what the last check of the property's BigQuery export found
   * (packages/connectors/src/ga4/bigquery.ts, BigQueryLink): `status`, and
   * whether the streaming export is on. Null before the first check.
   */
  bigQuery?: { status: string; streaming: boolean } | null;
  /**
   * When it syncs: `every` is the regular sync (Umami every 15 minutes, the
   * others once a day); `nextAt` when the next one is due (may be past: due
   * now), null while paused or while a sync or history copy runs, and
   * always for Pragnatics' tag (`pragnatics`), which has no sync.
   */
  schedule: { every: "15m" | "1d"; nextAt: string | null };
}

type ItemRow = {
  id: string;
  type: string;
  name: string;
  status: string;
  config: Record<string, unknown>;
  is_primary: boolean;
  traffic: boolean;
  has_key: boolean;
  last_ok: string | null;
  key_error: string | null;
  key_since: string | null;
  newest_key: boolean;
  last_sync: string | null;
  run_status: string | null;
  run_error: string | null;
  running: boolean;
  runs: number;
  run_since_key: string | null;
  token_expires: string | null;
  history_done: boolean;
  data_cursor: string | null;
  days: number;
  cooldown: string | null;
  daily_cursor: string | null;
  prev_status: string | null;
  prev_finished: string | null;
  copying: boolean;
  added: string;
};

/** The daily job's stream, per type (the *Due functions' cursor). */
const DAILY_STREAM: Record<string, string> = {
  gsc: "gsc_daily",
  ga4: "ga4_daily",
  github: "github_daily",
  bing: "bing_daily",
  ...Object.fromEntries(AD_TYPES.map((t) => [t, "ads_daily"])),
};

const date = (value: string | null) => (value ? new Date(value) : null);

/** The stream whose cursor says the first copy is done, per type. */
const HISTORY_STREAM: Record<string, string> = {
  gsc: "gsc_history",
  ga4: "ga4_history",
  github: "github_history",
  bing: "bing_daily",
  ...Object.fromEntries(AD_TYPES.map((t) => [t, "ads_history"])),
};

const iso = (value: string | null) => (value ? new Date(value).toISOString() : null);

function label(row: Pick<ItemRow, "type" | "name" | "config">): string {
  const c = row.config;
  if (row.type === "gsc" || row.type === "bing") return String(c.siteUrl ?? row.name);
  if (row.type === "github") return String(c.repo ?? row.name);
  if (row.type === "ga4") {
    const id = String(c.propertyId ?? "");
    if (typeof c.propertyName === "string" && c.propertyName) return `${c.propertyName} (${id})`;
    return row.name.includes(id) ? row.name : `${row.name} (${id})`;
  }
  if (row.type === "umami")
    return `${String(c.baseUrl ?? "")}/websites/${String(c.websiteId ?? "")}`;
  if (row.type === "pragnatics") return `Site ID ${String(c.siteId ?? "")}`;
  if ((AD_TYPES as readonly string[]).includes(row.type)) {
    const id = adSiteId(row.type, c);
    return typeof c.domain === "string" && c.domain ? `${c.domain} (${id})` : id;
  }
  return row.name;
}

function firstSync(row: ItemRow): ConnectorItem["firstSync"] {
  if (row.history_done) return null;
  if (!row.runs) return { done: false, detail: "Waiting for the first sync" };
  switch (row.type) {
    case "gsc":
      return {
        done: false,
        detail: `Copying 16 months, newest first: ${Math.min(16, Math.floor(row.days / 30.44))} of 16 months`,
      };
    case "ga4":
      return {
        done: false,
        detail: `Copying from the property's first day, newest month first: ${row.days} days so far`,
      };
    case "github":
      return { done: false, detail: "Copying the repo's whole history" };
    case "bing":
      return { done: false, detail: "Copying what Bing Webmaster Tools keeps" };
    default:
      if ((AD_TYPES as readonly string[]).includes(row.type))
        return {
          done: false,
          detail: `Copying up to 3 years of revenue, newest first: ${row.days} days so far`,
        };
      return {
        done: false,
        detail: row.data_cursor
          ? `Copying the whole history, oldest first: copied up to ${row.data_cursor.slice(0, 10)}`
          : "Copying the whole history, oldest first",
      };
  }
}

function status(row: ItemRow): ConnectorItem["status"] {
  if (row.status === "paused") return "paused";
  // Pragnatics' tag has no sync: hits arrive as they happen.
  if (row.type === "pragnatics") return "ok";
  if (row.running) return "syncing";
  if (row.status === "error" || row.run_status === "failed") return "failing";
  if (!row.last_sync) return "waiting";
  return "ok";
}

/** A project's connectors (or one of them), oldest link first, with this project's key state. */
export async function listConnectors(
  db: Pick<Db, "execute">,
  projectId: string,
  connectorIds?: string[],
): Promise<ConnectorItem[]> {
  const only = connectorIds?.length
    ? sql`and c.id in (${sql.join(
        connectorIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`
    : sql``;
  const history = sql.join(
    Object.entries(HISTORY_STREAM).map(
      ([type, stream]) =>
        sql`when ${type} then exists (select 1 from sync_state s where s.connector_id = c.id and s.stream = ${stream} and s.cursor is not null)`,
    ),
    sql` `,
  );
  const daily = sql.join(
    Object.entries(DAILY_STREAM).map(
      ([type, stream]) =>
        sql`when ${type} then (select s.cursor::text from sync_state s where s.connector_id = c.id and s.stream = ${stream})`,
    ),
    sql` `,
  );
  // Ad connectors: the days read so far.
  const adDays = sql.join(
    AD_TYPES.map(
      (type) =>
        sql`when ${type} then (select count(*)::int from ad_day_state d where d.connector_id = c.id)`,
    ),
    sql` `,
  );
  const rows = await db.execute<ItemRow>(sql`
    select c.id, c.type, c.name, c.status, c.config, l.is_primary, c.created_at::text as added,
      l.traffic_access as traffic,
      k.connector_id is not null as has_key, k.last_ok_at::text as last_ok,
      k.last_error as key_error, k.created_at::text as key_since,
      coalesce(k.last_ok_at is not null and k.last_ok_at >= all (select o.last_ok_at
        from connector_credentials o where o.connector_id = c.id and o.last_ok_at is not null),
        false) as newest_key,
      (select max(r.finished_at)::text from sync_runs r where r.connector_id = c.id
        and r.status in ('success', 'partial')) as last_sync,
      lr.status as run_status, lr.error as run_error,
      exists (select 1 from sync_runs r where r.connector_id = c.id and r.finished_at is null
        and r.started_at > now() - interval '6 hours') as running,
      (select count(*)::int from sync_runs r where r.connector_id = c.id) as runs,
      (select max(r.started_at)::text from sync_runs r where r.connector_id = c.id
        and r.started_at >= k.created_at) as run_since_key,
      (select r.stats -> 'github' ->> 'tokenExpiresAt' from sync_runs r
        where r.connector_id = c.id and r.stats -> 'github' ? 'tokenExpiresAt'
        order by r.started_at desc limit 1) as token_expires,
      case c.type ${history}
        when 'pragnatics' then true
        else exists (select 1 from sync_runs r where r.connector_id = c.id
          and r.trigger <> 'reimport' and (r.stats ->> 'dataCaughtUp')::boolean) end as history_done,
      (select s.cursor::text from sync_state s where s.connector_id = c.id and s.stream = 'data') as data_cursor,
      case c.type
        when 'gsc' then (select count(distinct d.date)::int from gsc_day_state d where d.connector_id = c.id)
        when 'ga4' then (select count(*)::int from totals_days d where d.connector_id = c.id)
        ${adDays}
        else 0 end as days,
      (select s.cursor::text from sync_state s where s.connector_id = c.id
        and s.stream = 'properties') as cooldown,
      case c.type ${daily} else null end as daily_cursor,
      pr.status as prev_status, pr.finished_at::text as prev_finished,
      exists (select 1 from history_copies h where h.connector_id = c.id
        and h.status in ('queued', 'running')) as copying
    from project_connectors l
    join connectors c on c.id = l.connector_id
    left join connector_credentials k on k.connector_id = c.id and k.project_id = l.project_id
    left join lateral (select r.status, r.error from sync_runs r where r.connector_id = c.id
      and r.finished_at is not null order by r.started_at desc limit 1) lr on true
    -- The run the worker's due check reads (schedule.ts, the *Due functions):
    -- Umami leaves out re-imports of chosen days.
    left join lateral (select r.status, r.finished_at from sync_runs r where r.connector_id = c.id
      and r.status <> 'running' and (c.type <> 'umami' or r.trigger <> 'reimport')
      order by r.started_at desc limit 1) pr on true
    where l.project_id = ${projectId} ${only}
    order by l.created_at, c.created_at`);
  return rows.map((row) => {
    const nextAt = nextSyncAt({
      type: row.type,
      // Pragnatics' tag never syncs: no next time.
      paused: row.status !== "active" || row.type === "pragnatics",
      running: row.running || row.copying,
      cooldownUntil: date(row.cooldown),
      last: row.prev_status
        ? { status: row.prev_status, finishedAt: date(row.prev_finished) }
        : undefined,
      dailyCursor: date(row.daily_cursor),
      addedAt: new Date(row.added),
    });
    const item: ConnectorItem = {
      id: row.id,
      type: row.type,
      name: row.name,
      label: label(row),
      primary: row.is_primary,
      status: status(row),
      lastSyncAt: iso(row.last_sync),
      lastError: row.run_status === "failed" ? row.run_error : null,
      firstSync: firstSync(row),
      key: {
        has: row.has_key,
        lastWorkedAt: iso(row.last_ok),
        refusedReason: row.key_error,
        // Not stored: the start of the newest run since the key was saved,
        // the run that refused it at the latest.
        refusedAt: row.key_error ? iso(row.run_since_key) : null,
        expiresAt:
          row.type === "github" && row.has_key && row.newest_key ? iso(row.token_expires) : null,
      },
      schedule: { every: syncEvery(row.type), nextAt: nextAt?.toISOString() ?? null },
    };
    if (row.type === "github") item.github = { traffic: row.traffic };
    if (row.type === "ga4") {
      const link = row.config.bigQuery as { status?: unknown; streaming?: unknown } | undefined;
      item.bigQuery =
        link && typeof link.status === "string"
          ? { status: link.status, streaming: link.streaming === true }
          : null;
    }
    return item;
  });
}
