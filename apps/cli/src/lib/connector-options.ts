// Options shared by the connector add-* and set-* commands: limits, ad network keys, page rules, tag settings, and what is printed after adding.
import {
  AD_TYPES,
  type AdType,
  bingConfig,
  ga4Config,
  gscConfig,
  isAdType,
  type UmamiAuth,
} from "@pragnatics/connectors";
import { TAG_SALT_PERIODS, type TagSaltPeriod } from "@pragnatics/core";
import { connectorProjects } from "@pragnatics/db";
import type { AddResult, AdKey } from "@pragnatics/sync";
import { eq } from "drizzle-orm";
import { fromEnv, list, need, whole, yesNo } from "./args.ts";
import { type Conn, connectors } from "./db.ts";

/** Umami credentials from env variable names: an API key, or username and password. */
export function umamiAuth(values: Record<string, unknown>): UmamiAuth {
  if (typeof values["api-key-env"] === "string") return { apiKey: fromEnv(values["api-key-env"]) };
  if (typeof values["username-env"] === "string" && typeof values["password-env"] === "string")
    return {
      username: fromEnv(values["username-env"]),
      password: fromEnv(values["password-env"]),
    };
  throw new Error("Give --api-key-env NAME, or --username-env NAME and --password-env NAME");
}

/** Bing limits from --page-limit and --pair-limit, checked like stored settings. */
export function bingLimits(values: Record<string, unknown>) {
  const limits: { pageLimit?: number; pairLimit?: number } = {};
  const pages = whole(values, "page-limit");
  const pairs = whole(values, "pair-limit");
  if (pages !== undefined) limits.pageLimit = pages;
  if (pairs !== undefined) limits.pairLimit = pairs;
  bingConfig({ siteUrl: "https://example.com/", ...limits });
  return limits;
}

/** Search Console limits from --inspect-limit and --query-page-limit, checked like stored settings. */
export function gscLimits(values: Record<string, unknown>) {
  const limits: { inspectLimit?: number; queryPageLimit?: number } = {};
  const inspect = whole(values, "inspect-limit");
  const pairs = whole(values, "query-page-limit");
  if (inspect !== undefined) limits.inspectLimit = inspect;
  if (pairs !== undefined) limits.queryPageLimit = pairs;
  gscConfig({ siteUrl: "sc-domain:example.com", ...limits });
  return limits;
}

/** An ad network named with --network. */
export function adNetwork(values: Record<string, unknown>): AdType {
  const network = need(values, "network");
  if (!isAdType(network)) throw new Error(`--network must be one of ${AD_TYPES.join(", ")}`);
  return network;
}

/** The options each ad network's key is read from (environment variable names). */
export const AD_KEY_OPTIONS = {
  "refresh-token-env": { type: "string" },
  "token-env": { type: "string" },
  "api-key-env": { type: "string" },
  "client-id-env": { type: "string" },
  "client-secret-env": { type: "string" },
  "key-env": { type: "string" },
  "publisher-id": { type: "string" },
  "client-id": { type: "string" },
  currency: { type: "string" },
} as const;

/** An ad network's key from environment variables, or null when none is given. */
export function adKeyFrom(type: AdType, v: Record<string, unknown>): AdKey | null {
  const env = (name: string) => (typeof v[name] === "string" ? fromEnv(v[name] as string) : null);
  switch (type) {
    case "adsense": {
      const refreshToken = env("refresh-token-env");
      return refreshToken ? { type, refreshToken } : null;
    }
    case "mediavine": {
      const token = env("token-env");
      return token ? { type, token } : null;
    }
    case "ezoic": {
      const apiKey = env("api-key-env");
      return apiKey ? { type, apiKey } : null;
    }
    case "raptive": {
      const clientId = env("client-id-env");
      const clientSecret = env("client-secret-env");
      if (!clientId && !clientSecret) return null;
      if (!clientId || !clientSecret)
        throw new Error("Raptive needs both --client-id-env NAME and --client-secret-env NAME");
      return { type, clientId, clientSecret };
    }
    case "gam": {
      const key = env("key-env");
      return key ? { type, key } : null;
    }
    case "mgid": {
      const token = env("token-env");
      if (!token) return null;
      const clientId = typeof v["client-id"] === "string" ? v["client-id"].trim() : "";
      if (!clientId) throw new Error("MGID needs --client-id ID with --token-env NAME");
      return { type, clientId, token, ...currencyOption(v) };
    }
    case "sovrn": {
      const apiKey = env("api-key-env");
      if (!apiKey) return null;
      const publisherId = typeof v["publisher-id"] === "string" ? v["publisher-id"].trim() : "";
      if (!publisherId) throw new Error("Sovrn needs --publisher-id ID with --api-key-env NAME");
      return { type, publisherId, apiKey };
    }
    case "freestar": {
      const token = env("token-env");
      return token ? { type, token, ...currencyOption(v) } : null;
    }
  }
}

/** --currency CODE (MGID and Freestar: their APIs don't say their currency). Checked by setup. */
const currencyOption = (v: Record<string, unknown>) =>
  typeof v.currency === "string" && v.currency.trim() ? { currency: v.currency.trim() } : {};

export const AD_KEY_HELP: Record<AdType, string> = {
  adsense:
    "--refresh-token-env NAME (a refresh token from Sign in with Google in the app; the server needs PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID and _SECRET)",
  mediavine: "--token-env NAME (a Mediavine personal access token)",
  ezoic: "--api-key-env NAME (the Ezoic API key)",
  raptive: "--client-id-env NAME --client-secret-env NAME (a Raptive Creator API credential)",
  gam: "--key-env NAME (a Google service account key file's JSON; add its email as a user in Ad Manager)",
  mgid: "--client-id ID --token-env NAME --currency CODE (the MGID client ID and API token, and the ISO 4217 currency of the account's revenue, e.g. USD: MGID's API doesn't say it)",
  sovrn: "--publisher-id ID --api-key-env NAME (the Sovrn Publisher ID and an Ad Exchange API key)",
  freestar:
    "--token-env NAME --currency CODE (a Freestar API token: Site Configuration → API Tokens, and the ISO 4217 currency of the account's revenue, e.g. USD: Freestar's API doesn't say it)",
};

/** The GA4 limits from --split-limit and --bigquery-max-gb, checked like stored settings. */
export function ga4Limits(values: Record<string, unknown>) {
  const split = whole(values, "split-limit");
  const maxGb = whole(values, "bigquery-max-gb");
  const limits = {
    ...(split === undefined ? {} : { splitLimit: split }),
    ...(maxGb === undefined ? {} : { bigQueryMaxGb: maxGb }),
  };
  ga4Config({ propertyId: "1", ...limits });
  return limits;
}

/** What an add command did, in the lines the CLI has always printed. */
export function printAdded(result: AddResult, v: Record<string, unknown>) {
  const { connector } = result;
  if (result.linked) {
    console.log(
      `Linked the connector already in Pragnatics: ${connector.name} (${connector.id}). Its data is there at once; no new copy is made. It keeps its own settings.`,
    );
    const aligned = result.pageRulesAligned;
    if (aligned)
      console.log(
        `  Page rules: ${aligned.kept === "project" ? "the connector now keeps this project's" : "this project now keeps the connector's"} (${Object.keys(aligned.changed).join(", ")} changed); ${aligned.connectorIds.length} connector(s) count their stored pages again.`,
      );
  } else {
    console.log(
      connector.type === "pragnatics"
        ? `New connector: ${connector.name} (${connector.id}). Hits are counted as they arrive.`
        : `New connector: ${connector.name} (${connector.id}). The first copy starts with the next sync.`,
    );
    const given = ["hostnames", "query-allowlist", ...Object.keys(PAGE_RULE_FLAGS)]
      .filter((k) => k !== "page-rules")
      .some((k) => v[k] !== undefined);
    if (result.pageRulesFromPrimary)
      console.log(
        `  Page rules copied from the project's other website connectors${given ? "; the page rule flags are not used (change them with project page-rules)" : ""}.`,
      );
  }
  if (result.primary) console.log("  It is the project's primary analytics connector.");
}

/** Page rule flags of add-* commands, for the project's first website connector. */
export const PAGE_RULE_FLAGS = {
  /** A connector already in Pragnatics with other page rules: which set both keep. */
  "page-rules": { type: "string" },
  "case-sensitive": { type: "boolean" },
  "keep-slashes": { type: "boolean" },
  "merge-hostnames": { type: "boolean" },
} as const;

/**
 * --hostnames, --query-allowlist, --case-sensitive, --keep-slashes and
 * --merge-hostnames, for a project without a website connector yet (later
 * ones copy the project's rules). No --hostnames: the service's own.
 */
export const pageRules = (v: Record<string, unknown>) => ({
  hostnames: list(v.hostnames),
  queryAllowlist: list(v["query-allowlist"]),
  ...(v["case-sensitive"] ? { lowercasePaths: false } : {}),
  ...(v["keep-slashes"] ? { mergeSlashes: false } : {}),
  ...(v["merge-hostnames"] ? { mergeHostnames: true } : {}),
  ...(v["page-rules"] === undefined ? {} : { pageRules: linkRules(v["page-rules"]) }),
});

/** --page-rules: project or connector. */
function linkRules(value: unknown): "project" | "connector" {
  if (value === "project" || value === "connector") return value;
  throw new Error(
    "--page-rules takes project (keep this project's) or connector (use the connector's)",
  );
}

/** The tag's settings flags (add-pragnatics, set-pragnatics). */
export const TAG_FLAGS = {
  "salt-period": { type: "string" },
  "filter-bots": { type: "string" },
  "respect-dnt": { type: "string" },
  "respect-gpc": { type: "string" },
} as const;

export function tagFlags(v: Record<string, unknown>) {
  const out: {
    saltPeriod?: TagSaltPeriod;
    filterBots?: boolean;
    respectDnt?: boolean;
    respectGpc?: boolean;
  } = {};
  const period = v["salt-period"];
  if (period !== undefined) {
    if (!(TAG_SALT_PERIODS as readonly unknown[]).includes(period))
      throw new Error(`--salt-period takes ${TAG_SALT_PERIODS.join(", ")}`);
    out.saltPeriod = period as TagSaltPeriod;
  }
  const bots = yesNo(v["filter-bots"], "filter-bots");
  if (bots !== undefined) out.filterBots = bots;
  const dnt = yesNo(v["respect-dnt"], "respect-dnt");
  if (dnt !== undefined) out.respectDnt = dnt;
  const gpc = yesNo(v["respect-gpc"], "respect-gpc");
  if (gpc !== undefined) out.respectGpc = gpc;
  return out;
}

/** A connector of one type, or a clear error. */
export async function connectorOf(conn: Conn, id: string, type: string) {
  const [row] = await conn.db.select().from(connectors).where(eq(connectors.id, id));
  if (row?.type !== type) throw new Error(`No ${type} connector with ID ${id}`);
  return row;
}

/** The project whose key a set command changes: --project, or the only project using it. */
export async function keyProject(conn: Conn, connectorId: string, given: unknown) {
  const users = await connectorProjects(conn.db, connectorId);
  const names = users.map((u) => `"${u.name}" (${u.id})`).join(", ");
  if (typeof given === "string") {
    const match = users.find((u) => u.id === given);
    if (!match)
      throw new Error(`Project ${given} does not use this connector. Projects that do: ${names}`);
    return match;
  }
  const [only] = users;
  if (only && users.length === 1) return only;
  throw new Error(
    users.length
      ? `Each project that uses this connector has its own key: give --project ID (${names})`
      : "No project uses this connector. Add it to a project with connector add-umami, add-ga4, add-gsc, add-bing, add-ads or add-github.",
  );
}
