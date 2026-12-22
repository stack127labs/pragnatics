// Bing Webmaster Tools and Google Search Console connectors: add and set.
import { BingClient, bingConfig, gscConfig } from "@pragnatics/connectors";
import { addConnector, changeSettings, setConnectorKey } from "@pragnatics/sync";
import { args, fromEnv, need } from "../lib/args.ts";
import {
  bingLimits,
  connectorOf,
  gscLimits,
  keyProject,
  PAGE_RULE_FLAGS,
  pageRules,
  printAdded,
} from "../lib/connector-options.ts";
import { db, secretKey } from "../lib/db.ts";

export const searchCommands: Record<string, () => Promise<void>> = {
  /** A Bing Webmaster Tools site. The site must be verified in that Bing account. */
  async "connector:add-bing"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      "api-key-env": { type: "string" },
      "site-url": { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "page-limit": { type: "string" },
      "pair-limit": { type: "string" },
    });
    const projectId = need(v, "project");
    const apiKey = fromEnv(need(v, "api-key-env"));
    const limits = bingLimits(v);
    const conn = db();
    try {
      let siteUrl = v["site-url"] as string | undefined;
      if (!siteUrl) {
        // Without --site-url, the account's only verified site.
        const sites = (await new BingClient({ apiKey }).userSites()).filter((s) => s.verified);
        if (sites.length !== 1)
          throw new Error(
            sites.length
              ? `Give --site-url. Verified sites: ${sites.map((s) => s.url).join(", ")}`
              : "This Bing account has no verified sites. Verify the site in Bing first.",
          );
        siteUrl = sites[0]?.url ?? "";
      }
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "bing", apiKey, siteUrl },
        secretKey(),
        { name: v.name as string | undefined, ...pageRules(v), config: limits },
      );
      printAdded(result, v);
    } finally {
      await conn.close();
    }
  },

  /** A project's new Bing API key, or new page and pair limits. The site cannot change. */
  async "connector:set-bing"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "api-key-env": { type: "string" },
      "page-limit": { type: "string" },
      "pair-limit": { type: "string" },
    });
    const limits = bingLimits(v);
    const keyEnv = v["api-key-env"] as string | undefined;
    if (!keyEnv && Object.keys(limits).length === 0)
      throw new Error("Give --api-key-env NAME, --page-limit N or --pair-limit N");
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "bing");
      const config = bingConfig({ ...row.config, ...limits });
      const keyFor = keyEnv ? await keyProject(conn, row.id, v.project) : null;
      // The key first: a refused key changes nothing.
      if (keyEnv && keyFor)
        await setConnectorKey(
          conn.db,
          keyFor.id,
          row.id,
          { type: "bing", apiKey: fromEnv(keyEnv) },
          secretKey(),
        );
      if (Object.keys(limits).length) await changeSettings(conn.db, row.id, limits);
      console.log(
        `Updated: ${keyFor ? `the API key of "${keyFor.name}", ` : ""}${config.pageLimit} pages and ${config.pairLimit} pairs a week.`,
      );
    } finally {
      await conn.close();
    }
  },

  /**
   * A Google Search Console property. The service account key (its JSON file's
   * text) is read from an environment variable. A property already in Pragnatics
   * is linked after the same live check with this key.
   */
  async "connector:add-gsc"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      site: { type: "string" },
      "key-env": { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "inspect-limit": { type: "string" },
      "query-page-limit": { type: "string" },
    });
    const projectId = need(v, "project");
    const siteUrl = need(v, "site");
    const key = fromEnv(need(v, "key-env"));
    const limits = gscLimits(v);
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "gsc", key, siteUrl },
        secretKey(),
        { name: v.name as string | undefined, ...pageRules(v), config: limits },
      );
      printAdded(result, v);
      if (!result.linked)
        console.log(
          "  The first sync copies the last 16 months, one day at a time, newest first. pnpm cli status shows how far it is.",
        );
    } finally {
      await conn.close();
    }
  },

  /** A project's new service account key, or new limits. The property cannot change. */
  async "connector:set-gsc"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "key-env": { type: "string" },
      "inspect-limit": { type: "string" },
      "query-page-limit": { type: "string" },
    });
    const limits = gscLimits(v);
    const keyEnv = v["key-env"] as string | undefined;
    if (!keyEnv && Object.keys(limits).length === 0)
      throw new Error("Give --key-env NAME, --inspect-limit N or --query-page-limit N");
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "gsc");
      const config = gscConfig({ ...row.config, ...limits });
      const keyFor = keyEnv ? await keyProject(conn, row.id, v.project) : null;
      // The key first: a refused key changes nothing.
      if (keyEnv && keyFor)
        await setConnectorKey(
          conn.db,
          keyFor.id,
          row.id,
          { type: "gsc", key: fromEnv(keyEnv) },
          secretKey(),
        );
      if (Object.keys(limits).length) await changeSettings(conn.db, row.id, limits);
      console.log(
        `Updated: ${keyFor ? `the service account key of "${keyFor.name}", ` : ""}URL inspection of ${config.inspectLimit} pages a week, ${config.queryPageLimit} query pages a day.`,
      );
    } finally {
      await conn.close();
    }
  },
};
