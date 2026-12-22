// Google Analytics 4 connectors: add, set, and the BigQuery export check.
import {
  BigQueryClient,
  Ga4Client,
  ga4Config,
  ga4Key,
  parseServiceAccount,
} from "@pragnatics/connectors";
import { requireEnv } from "@pragnatics/db";
import {
  addConnector,
  changeSettings,
  copiedSpans,
  ga4Help,
  ga4PropertyId,
  inSpans,
  saveBigQueryCheck,
  setConnectorKey,
  withKeys,
} from "@pragnatics/sync";
import { args, fromEnv, need } from "../lib/args.ts";
import {
  connectorOf,
  ga4Limits,
  keyProject,
  PAGE_RULE_FLAGS,
  pageRules,
  printAdded,
} from "../lib/connector-options.ts";
import { db, secretKey } from "../lib/db.ts";
import { printBigQuery, tellBigQuery } from "../lib/status-lines.ts";

export const ga4Commands: Record<string, () => Promise<void>> = {
  /**
   * A Google Analytics 4 property, with the same kind of service account key
   * as Search Console (read from an environment variable). Without
   * --property, it lists the properties the key can read (Admin API). A
   * property already in Pragnatics is linked after the same live check.
   */
  async "connector:add-ga4"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      property: { type: "string" },
      "key-env": { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "split-limit": { type: "string" },
    });
    const projectId = need(v, "project");
    const plain = fromEnv(need(v, "key-env"));
    const key = parseServiceAccount(plain);
    const limits = ga4Limits(v);
    if (typeof v.property !== "string" || !v.property) {
      const ga4 = new Ga4Client({ key });
      let list: Awaited<ReturnType<Ga4Client["properties"]>>;
      try {
        list = await ga4.properties();
      } catch (error) {
        throw new Error(
          `Give --property ID (the numeric property ID, Admin → Property details). Pragnatics could not list the properties this key can read: ${(error as Error).message}. Listing needs the Google Analytics Admin API turned on; it is optional.`,
        );
      }
      if (!list.length)
        throw new Error(`This key can read no GA4 property yet. ${ga4Help(ga4.email)}`);
      throw new Error(
        `Give --property ID. This key can read:\n${list.map((p) => `  ${p.propertyId}  ${p.displayName}${p.account ? ` (account "${p.account}")` : ""}`).join("\n")}`,
      );
    }
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "ga4", key: plain, propertyId: v.property },
        secretKey(),
        { name: v.name as string | undefined, ...pageRules(v), config: limits },
      );
      printAdded(result, v);
      if (!result.linked) {
        for (const line of result.notes) console.log(`  ${line}`);
        console.log(
          "  The first sync copies from the property's first day, one month per table, newest month first. pnpm cli status shows how far it is.",
        );
        await tellBigQuery(key, ga4PropertyId(v.property));
      }
    } finally {
      await conn.close();
    }
  },

  /**
   * Checks the property's BigQuery export now (link, daily export, the key's
   * access, the dataset and its day tables) with the connector's saved keys,
   * and keeps the answer. The sync copies the day tables by itself.
   */
  async "connector:check-ga4"() {
    const v = args({ connector: { type: "string" } });
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "ga4");
      const config = ga4Config(row.config);
      const { state, days } = await withKeys(
        conn.db,
        row,
        requireEnv("PRAGNATICS_SECRET_KEY"),
        (m) => console.log(m),
        async (secret) => {
          const key = ga4Key(secret);
          return saveBigQueryCheck(
            conn.db,
            row.id,
            new Ga4Client({ key, serviceLevel: config.serviceLevel }),
            new BigQueryClient({ key }),
            config.propertyId,
            new Date(),
            (m) => console.log(m),
          );
        },
      );
      console.log(`${row.name} (property ${config.propertyId})`);
      printBigQuery(state);
      if (state.status === "ready") {
        const waiting = days.filter((d) => !inSpans(copiedSpans(state), d));
        console.log(
          waiting.length
            ? `  ${waiting.length} day table(s) not copied yet: the next sync copies them (pnpm cli sync --connector ${row.id}).`
            : "  Every day table is copied.",
        );
      }
    } finally {
      await conn.close();
    }
  },

  /** A project's new service account key, or a new page split limit. The property cannot change. */
  async "connector:set-ga4"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "key-env": { type: "string" },
      "split-limit": { type: "string" },
      "bigquery-max-gb": { type: "string" },
    });
    const limits = ga4Limits(v);
    const keyEnv = v["key-env"] as string | undefined;
    if (!keyEnv && Object.keys(limits).length === 0)
      throw new Error("Give --key-env NAME, --split-limit N or --bigquery-max-gb N");
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "ga4");
      const config = ga4Config({ ...row.config, ...limits });
      const keyFor = keyEnv ? await keyProject(conn, row.id, v.project) : null;
      // The key first: a refused key changes nothing.
      if (keyEnv && keyFor) {
        const plain = fromEnv(keyEnv);
        await setConnectorKey(conn.db, keyFor.id, row.id, { type: "ga4", key: plain }, secretKey());
        await tellBigQuery(parseServiceAccount(plain), config.propertyId);
      }
      if (Object.keys(limits).length) await changeSettings(conn.db, row.id, limits);
      console.log(
        `Updated: ${keyFor ? `the service account key of "${keyFor.name}", ` : ""}page split of up to ${config.splitLimit} rows a request; a day with more is asked in pieces (for days read from now on). BigQuery: up to ${config.bigQueryMaxGb} GB billed per day table; bigger days keep GA4's daily totals.`,
      );
    } finally {
      await conn.close();
    }
  },
};
