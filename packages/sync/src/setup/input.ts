// What a person gives to check, add or re-key a connector, and the IDs and keys read from it.
import {
  githubRepoName,
  parseServiceAccount,
  type ServiceAccountKey,
  type UmamiAuth,
} from "@pragnatics/connectors";
import type { TagSaltPeriod } from "@pragnatics/core";
import type { schema } from "@pragnatics/db";
import { type Db, SetupProblem } from "./problems.ts";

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
export function googleKey(text: string): { key: ServiceAccountKey; plain: string } {
  let key: ServiceAccountKey;
  try {
    key = parseServiceAccount(text);
  } catch (error) {
    throw new SetupProblem((error as Error).message);
  }
  return { key, plain: JSON.stringify(JSON.parse(text.trim().replace(/^'([\s\S]*)'$/, "$1"))) };
}
