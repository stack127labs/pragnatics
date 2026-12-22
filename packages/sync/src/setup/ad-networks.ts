// Ad networks in setup: a key's fields and secret, its currency, its sites, and proof it reads reports.
import {
  AD_TYPES,
  type AdClient,
  type AdSite,
  type AdType,
  isoCurrency,
  serviceTitle,
} from "@pragnatics/connectors";
import { type AdKey, googleKey } from "./input.ts";
import { ask } from "./live-checks.ts";
import { SetupProblem } from "./problems.ts";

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
export function assertSameCurrency(config: Record<string, unknown>, currency: string | undefined) {
  const stored = typeof config.currency === "string" ? config.currency : undefined;
  if (currency && stored && currency !== stored)
    throw new SetupProblem(
      `This connector stores revenue in ${stored}, so "currency" must be ${stored}. A different currency needs a new connector.`,
    );
}

/** Where the key is made; Ad Manager's names the service account to add. */
export function adHelp(type: AdType, client: AdClient): string {
  const email = (client as { email?: unknown }).email;
  return type === "gam" && typeof email === "string"
    ? `${AD_HELP.gam} The service account is ${email}.`
    : AD_HELP[type];
}

/** The connector settings for a chosen site, before the network's own checks. */
export function adConfigFor(type: AdType, site: AdSite): Record<string, unknown> {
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
export const adLabel = (type: AdType, site: Pick<AdSite, "id" | "domain" | "name">) =>
  type === "adsense" && !site.id.includes("/")
    ? `${site.name ?? site.id} (${site.id}, every site)`
    : type === "gam"
      ? `${site.name ?? "Ad Manager network"} (${site.id}, every site)`
      : site.domain === site.id
        ? site.id
        : `${site.domain ?? site.name ?? site.id} (${site.id})`;

/** The sites an ad key can read. A refusal says where the key is made. */
export async function adSites(type: AdType, client: AdClient) {
  return ask(type, () => client.sites(), adHelp(type, client));
}

/** Proof that the key reads the chosen site's reports: yesterday's totals. */
export async function proveAdReports(type: AdType, client: AdClient) {
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  await ask(type, () => client.days(yesterday, yesterday), adHelp(type, client));
}
