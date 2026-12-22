// Replaces a project's key for a connector after a live check with the new key.

import { adSiteId, ga4Config, serviceTitle } from "@pragnatics/connectors";
import {
  and,
  ConnectorNotFound,
  eq,
  removeCredential,
  saveCredential,
  setTrafficAccess,
  updateConnectorStatus,
} from "@pragnatics/db";
import {
  adCurrency,
  adHelp,
  adSecret,
  adSites,
  assertSameCurrency,
  isAdKey,
  proveAdReports,
} from "./ad-networks.ts";
import { adReport, type SetupClients, serviceClients } from "./clients.ts";
import { googleKey, type KeyInput } from "./input.ts";
import {
  ask,
  canReadTraffic,
  checkBingSite,
  checkGa4Property,
  checkGscSite,
  checkUmami,
  githubAccess,
} from "./live-checks.ts";
import { secretFor } from "./place.ts";
import {
  type Connector,
  connectors,
  type Db,
  projectConnectors,
  SetupProblem,
} from "./problems.ts";
import { umamiAuthFor } from "./umami.ts";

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
