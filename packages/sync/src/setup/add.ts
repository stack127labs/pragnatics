// Adds a connector to a project after a live check with the given key (addConnector).

import { randomUUID } from "node:crypto";
import { adSettings, bingConfig, ga4Config, gscConfig } from "@pragnatics/connectors";
import { checkTagSettings, newSiteId, SALT_COLUMN } from "@pragnatics/core";
import { assertProjectType, findConnector, projectPageRules, sourceKey } from "@pragnatics/db";
import { addHosts, checkPageRules, hostnameOf, siteHost } from "../page-rules.ts";
import {
  adConfigFor,
  adCurrency,
  adHelp,
  adLabel,
  adSecret,
  adSites,
  assertSameCurrency,
  isAdKey,
  proveAdReports,
} from "./ad-networks.ts";
import { adReport, type SetupClients, serviceClients } from "./clients.ts";
import {
  type AddInput,
  type AddOptions,
  ga4PropertyId,
  googleKey,
  repoName,
  umamiWebsiteId,
} from "./input.ts";
import {
  ask,
  canReadTraffic,
  checkBingSite,
  checkGa4Property,
  checkGscSite,
  checkUmami,
  githubAccess,
  githubRepo,
} from "./live-checks.ts";
import { connectorName, nameOr } from "./names.ts";
import { type AddResult, place } from "./place.ts";
import { type Db, SetupProblem } from "./problems.ts";
import { umamiAuthFor, umamiHosts, umamiPropertiesDays, umamiUrl } from "./umami.ts";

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
