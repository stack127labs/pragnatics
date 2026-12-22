// A Umami address as given: its scheme, version and public-address checks, and a new connector's settings.
import {
  isUmamiCloud,
  UMAMI_CLOUD_API,
  type UmamiAuth,
  type UmamiClient,
} from "@pragnatics/connectors";
import { hostnameOf } from "../page-rules.ts";
import { type AddressLookup, type SetupClients, serviceClients } from "./clients.ts";
import { SetupProblem } from "./problems.ts";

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
export function umamiAuthFor(url: string, auth: UmamiAuth): UmamiAuth {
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

/** A Umami website's domain as a hostname list (Umami takes it as typed: `example.com`, `https://example.com/`). */
export function umamiHosts(domain: string | null): string[] {
  if (!domain) return [];
  try {
    return [hostnameOf(domain)];
  } catch {
    return [];
  }
}
