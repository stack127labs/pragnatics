// Ad network connectors: add and set.

import { isAdType } from "@pragnatics/connectors";
import {
  adCurrency,
  addConnector,
  adSecret,
  changeSettings,
  serviceClients,
  setConnectorKey,
} from "@pragnatics/sync";
import { eq } from "drizzle-orm";
import { args, need, whole } from "../lib/args.ts";
import {
  AD_KEY_HELP,
  AD_KEY_OPTIONS,
  adKeyFrom,
  adNetwork,
  keyProject,
  PAGE_RULE_FLAGS,
  pageRules,
  printAdded,
} from "../lib/connector-options.ts";
import { connectors, db, secretKey } from "../lib/db.ts";

export const adsCommands: Record<string, () => Promise<void>> = {
  /**
   * An ad network's site or account (AdSense, Mediavine, Ezoic, Raptive, Ad
   * Manager, MGID, Sovrn, Freestar). The
   * key is read from environment variables. Without --site, lists the sites
   * the key can read (or takes the only one).
   */
  async "connector:add-ads"() {
    const v = args({
      project: { type: "string" },
      network: { type: "string" },
      name: { type: "string" },
      site: { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "page-limit": { type: "string" },
      ...AD_KEY_OPTIONS,
    });
    const projectId = need(v, "project");
    const type = adNetwork(v);
    const key = adKeyFrom(type, v);
    if (!key) throw new Error(`Give the key: ${AD_KEY_HELP[type]}`);
    // MGID and Freestar: the currency is checked before any call.
    adCurrency(key);
    const pageLimit = whole(v, "page-limit");
    let site = v.site as string | undefined;
    if (!site) {
      const sites = await serviceClients.ads(type, adSecret(key), null).sites();
      const list = sites
        .map((s) => `${s.id}${(s.domain ?? s.name) ? ` (${s.domain ?? s.name})` : ""}`)
        .join(", ");
      if (sites.length !== 1 || type === "adsense")
        throw new Error(
          sites.length
            ? `Give --site. The key can read: ${list}${type === "adsense" ? ". pub-… alone is the whole account" : ""}`
            : "The key can read no site.",
        );
      site = sites[0]?.id ?? "";
    }
    const conn = db();
    try {
      const result = await addConnector(conn.db, projectId, { ...key, site }, secretKey(), {
        name: v.name as string | undefined,
        ...pageRules(v),
        config: pageLimit === undefined ? {} : { pageLimit },
      });
      printAdded(result, v);
      if (!result.linked)
        console.log(
          "  The first sync copies up to 3 years of revenue, newest first, then reads the last 3 days again every day, and older days' totals until they are final. pnpm cli status shows how far it is.",
        );
    } finally {
      await conn.close();
    }
  },

  /** A project's new key for an ad connector, or a new page limit. The site cannot change. */
  async "connector:set-ads"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "page-limit": { type: "string" },
      ...AD_KEY_OPTIONS,
    });
    const conn = db();
    try {
      const id = need(v, "connector");
      const [row] = await conn.db.select().from(connectors).where(eq(connectors.id, id));
      if (!row || !isAdType(row.type)) throw new Error(`No ad network connector with ID ${id}`);
      const type = row.type;
      const key = adKeyFrom(type, v);
      const pageLimit = whole(v, "page-limit");
      if (!key && pageLimit === undefined)
        throw new Error(`Give ${AD_KEY_HELP[type]}, or --page-limit N`);
      const keyFor = key ? await keyProject(conn, row.id, v.project) : null;
      // The key first: a refused key changes nothing.
      if (key && keyFor) await setConnectorKey(conn.db, keyFor.id, row.id, key, secretKey());
      if (pageLimit !== undefined) await changeSettings(conn.db, row.id, { pageLimit });
      console.log(
        `Updated: ${keyFor ? `the key of "${keyFor.name}"` : ""}${keyFor && pageLimit !== undefined ? ", " : ""}${pageLimit !== undefined ? `${pageLimit} pages a day` : ""}.`,
      );
    } finally {
      await conn.close();
    }
  },
};
