// A site's hostnames: asked from the service, read from the stored pages, and filled into connectors that have none.

import { parseServiceAccount } from "@pragnatics/connectors";
import { decryptSecret, normalizeHost } from "@pragnatics/core";
import { type Database, eq, lockPageRules } from "@pragnatics/db";
import { and, sql } from "drizzle-orm";
import { connectorKeys } from "../credentials.ts";
import { describeError } from "../errors.ts";
import { type SetupClients, serviceClients } from "../setup.ts";
import {
  addHosts,
  type Connector,
  connectors,
  hostnameOf,
  PAGE_RULE_LIST_MAX,
  projectConnectors,
  siteHost,
} from "./rules.ts";

// ---------------------------------------------------------------------------
// Hostnames from the service
// ---------------------------------------------------------------------------

/**
 * The site's hostnames as the service knows them: a Umami website's domain,
 * a GA4 property's web stream addresses, a Search Console or Bing site.
 * Umami and GA4 are asked live with `secret` (the connector's key as saved).
 */
export async function sourceHostnames(
  c: Pick<Connector, "type" | "config">,
  secret: string | null,
  clients: SetupClients = serviceClients,
): Promise<string[]> {
  const config = c.config;
  if (c.type === "gsc" || c.type === "bing")
    return addHosts([], [siteHost(String(config.siteUrl ?? ""))]);
  if (!secret) return [];
  if (c.type === "umami") {
    const website = await clients
      .umami(String(config.baseUrl), JSON.parse(secret), {
        publicOnly: config.publicOnly === true,
      })
      .website(String(config.websiteId));
    return website.domain ? addHosts([], [hostOfDomain(website.domain)]) : [];
  }
  if (c.type === "ga4") {
    const ga4 = clients.ga4(parseServiceAccount(secret));
    return addHosts([], await ga4.webStreamHosts(String(config.propertyId)));
  }
  return [];
}

/** A Umami website's domain as typed there (`example.com`, `https://example.com/`). */
const hostOfDomain = (domain: string) => {
  try {
    return hostnameOf(domain);
  } catch {
    return null;
  }
};

/** Waits between tries to ask a service for hostnames: 1 hour, doubling, at most a week. */
export const hostnameRetryWait = (tries: number) =>
  Math.min(7 * 24, 2 ** Math.max(0, tries - 1)) * 3_600_000;

/** Connector types whose hostnames are asked from the service with the connector's key. */
const KEYED_HOSTS = new Set(["umami", "ga4"]);

/**
 * The hostnames a connector's stored pages are on (pageviews, events, GA4
 * pages, Search Console, Bing and ad network URLs), as page keys write them
 * (normalizeHost: no www., port or case). `more`: there are more than
 * `limit`, and only some are given.
 */
export async function storedHosts(
  db: Pick<Database, "execute">,
  connectorId: string,
  limit = 100,
): Promise<{ hosts: string[]; more: boolean }> {
  const rows = await db.execute<{ h: string }>(sql`
    select distinct regexp_replace(regexp_replace(regexp_replace(regexp_replace(
      lower(trim(h)), '^.*@', ''), ':[0-9]+$', ''), '[.]+$', ''), '^www[.]', '') as h
    from (
      select hostname as h from pageviews where connector_id = ${connectorId}
      union select hostname from events where connector_id = ${connectorId}
      union select substring(path from '(?i)^https?://([^/?#]+)') from totals_breakdowns
        where connector_id = ${connectorId} and kind = 'page'
      union select substring(page from '(?i)^https?://([^/?#]+)') from gsc_pages where connector_id = ${connectorId}
      union select substring(page from '(?i)^https?://([^/?#]+)') from bing_pages where connector_id = ${connectorId}
      union select substring(page from '(?i)^(?:https?:)?//([^/?#]+)') from ad_pages where connector_id = ${connectorId}
    ) x where nullif(trim(h), '') is not null
    limit ${limit + 1}`);
  const hosts = new Set<string>();
  for (const r of rows.slice(0, limit)) {
    const host = normalizeHost(r.h);
    if (host) hosts.add(host);
  }
  return { hosts: [...hosts], more: rows.length > limit };
}

/** A stored hostname the service's own hostnames confirm: one of them, or a subdomain of one. */
const confirmedBy = (found: string[]) => (host: string) =>
  found.some((f) => {
    const site = normalizeHost(f);
    return host === site || host.endsWith(`.${site}`);
  });

/**
 * Fills a connector's empty hostnames once (connectors added before setup
 * saved them): from its own service, else from the other connectors of its
 * projects (their hostnames, or their Search Console or Bing site).
 *
 * Empty hostnames made every hostname one site, so no stored page may move:
 * the hostnames are filled only when the service confirms every hostname
 * the stored pages are on (each is a found hostname or a subdomain of one),
 * and then all of them are saved, as one site (merge_hostnames) when pages
 * are on any but the main one. Otherwise they stay empty (and merged, as
 * migration 0034 set it for pages on several hostnames); the owner can type
 * them in Page addresses.
 *
 * Answers the hostnames saved (none: left empty), and `failed` when the
 * service could not be asked (no key to ask with, or it could not be
 * reached) and nothing else knew them: asked again later.
 */
export async function fillHostnames(
  db: Database,
  c: Connector,
  secretKey: string | undefined,
  clients: SetupClients,
  log: (message: string) => void,
): Promise<{ hosts: string[]; failed: boolean }> {
  let hosts: string[] = [];
  let failed = false;
  try {
    const [key] = secretKey ? await connectorKeys(db, c.id) : [];
    const secret = key && secretKey ? decryptSecret(key.secretEncrypted, secretKey) : null;
    if (KEYED_HOSTS.has(c.type) && !secret) {
      failed = true;
      log(
        `${c.name}: could not read its hostnames from the service: ${
          secretKey ? "its key is not saved" : "PRAGNATICS_SECRET_KEY is not set"
        }`,
      );
    } else hosts = await sourceHostnames(c, secret, clients);
  } catch (error) {
    failed = true;
    log(`${c.name}: could not read its hostnames from the service: ${describeError(error)}`);
  }
  if (!hosts.length) {
    const others = await db.execute<{
      type: string;
      hostnames: string[];
      config: Record<string, unknown>;
    }>(sql`
      select o.type, o.hostnames, o.config from project_connectors l
      join project_connectors ol on ol.project_id = l.project_id and ol.connector_id <> l.connector_id
      join connectors o on o.id = ol.connector_id
      where l.connector_id = ${c.id} and o.type <> 'github'
      order by ol.is_primary desc, ol.created_at`);
    for (const o of others) {
      hosts = addHosts(hosts, o.hostnames);
      if (o.type === "gsc" || o.type === "bing")
        hosts = addHosts(hosts, [siteHost(String(o.config.siteUrl ?? ""))]);
    }
  }
  if (!hosts.length) return { hosts, failed };
  // Stored pages on a hostname other than the main one were paths too:
  // they stay one site with it (merge_hostnames).
  const { hosts: seen, more } = await storedHosts(db, c.id, PAGE_RULE_LIST_MAX);
  const main = normalizeHost(hosts[0] as string);
  const merge = seen.some((h) => h !== main);
  const unconfirmed = seen.filter((h) => !confirmedBy(hosts)(h));
  const all = addHosts(hosts, seen);
  if (unconfirmed.length || more || all.length > PAGE_RULE_LIST_MAX) {
    log(
      `${c.name}: hostnames left empty, so every hostname stays one site: ${
        unconfirmed.length
          ? `its stored pages are also on ${unconfirmed.slice(0, 5).join(", ")}${unconfirmed.length > 5 ? " and more" : ""}, which the service does not list`
          : `its stored pages are on more than ${PAGE_RULE_LIST_MAX} hostnames`
      }`,
    );
    if (seen.length > 1 || more)
      await db
        .update(connectors)
        .set({ mergeHostnames: true })
        .where(and(eq(connectors.id, c.id), sql`cardinality(${connectors.hostnames}) = 0`));
    return { hosts: [], failed: false };
  }
  hosts = all;
  await db.transaction(async (tx) => {
    // Hostnames are page rules: writers of the connector's projects wait.
    const projects = await tx
      .select({ id: projectConnectors.projectId })
      .from(projectConnectors)
      .where(eq(projectConnectors.connectorId, c.id));
    await lockPageRules(
      tx,
      projects.map((p) => p.id),
      "exclusive",
    );
    await tx
      .update(connectors)
      .set({
        hostnames: hosts,
        ...(merge ? { mergeHostnames: true } : {}),
      })
      .where(and(eq(connectors.id, c.id), sql`cardinality(${connectors.hostnames}) = 0`));
  });
  return { hosts, failed: false };
}
