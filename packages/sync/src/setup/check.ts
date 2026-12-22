// What a key can read and the page rules to suggest for a new site; nothing is saved.

import { isUmamiCloud } from "@pragnatics/connectors";
import { caseVariants, DEFAULT_PAGE_KEY_SETTINGS, type PageKeySettings } from "@pragnatics/core";
import {
  and,
  assertProjectType,
  eq,
  pageRulesOf,
  projectPageRules,
  sourceKey,
} from "@pragnatics/db";
import { addHosts, siteHost } from "../page-rules.ts";
import { adConfigFor, adCurrency, adLabel, adSecret, adSites, isAdKey } from "./ad-networks.ts";
import { type SetupClients, serviceClients } from "./clients.ts";
import {
  type AddInput,
  type CheckInput,
  ga4PropertyId,
  googleKey,
  repoName,
  umamiWebsiteId,
} from "./input.ts";
import { ask, canReadTraffic, checkUmami, githubAccess, githubRepo } from "./live-checks.ts";
import { hasWebsiteConnector } from "./place.ts";
import { connectors, type Db, projectConnectors } from "./problems.ts";
import { umamiAuthFor, umamiHosts, umamiUrl } from "./umami.ts";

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
