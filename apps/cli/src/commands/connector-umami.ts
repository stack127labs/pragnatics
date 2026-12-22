// Umami connectors: add, set credentials, and address checks.
import { schema } from "@pragnatics/db";
import {
  addConnector,
  setConnectorKey,
  setUmamiAddressAccess,
  umamiAddressReview,
} from "@pragnatics/sync";
import { args, need } from "../lib/args.ts";
import {
  connectorOf,
  keyProject,
  PAGE_RULE_FLAGS,
  pageRules,
  printAdded,
  umamiAuth,
} from "../lib/connector-options.ts";
import { db, secretKey } from "../lib/db.ts";

export const umamiCommands: Record<string, () => Promise<void>> = {
  /**
   * An Umami website. A website already in Pragnatics is linked after a live
   * check with the given key; otherwise a new connector is made.
   */
  async "connector:add-umami"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      url: { type: "string" },
      "website-id": { type: "string" },
      "api-key-env": { type: "string" },
      "username-env": { type: "string" },
      "password-env": { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      "no-events": { type: "boolean" },
      "properties-days": { type: "string" },
      "salt-period": { type: "string" },
    });
    const projectId = need(v, "project");
    // Left out: the default (90 days); "all": all history.
    const given = v["properties-days"] as string | undefined;
    const propertiesDays = given === undefined ? undefined : given === "all" ? null : Number(given);
    if (
      typeof propertiesDays === "number" &&
      (!Number.isSafeInteger(propertiesDays) || propertiesDays < 1 || propertiesDays > 100_000)
    )
      throw new Error('--properties-days must be a whole number of days (1 to 100000) or "all"');
    const saltPeriod = (v["salt-period"] as string | undefined) ?? "month";
    if (!(schema.SALT_PERIODS as readonly string[]).includes(saltPeriod))
      throw new Error(`--salt-period must be ${schema.SALT_PERIODS.join(", ")}`);
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        {
          type: "umami",
          url: need(v, "url"),
          websiteId: need(v, "website-id"),
          auth: umamiAuth(v),
        },
        secretKey(),
        {
          name: v.name as string | undefined,
          ...pageRules(v),
          config: {
            importEvents: !v["no-events"],
            ...(propertiesDays === undefined ? {} : { propertiesDays }),
          },
          saltPeriod: saltPeriod as (typeof schema.SALT_PERIODS)[number],
          // Whoever runs the CLI runs the server: any address, as before.
          umamiAddress: { privateAllowedBy: "cli" },
        },
      );
      printAdded(result, v);
    } finally {
      await conn.close();
    }
  },

  /** A project's new Umami key (or username and password). */
  async "connector:set-umami-credentials"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "api-key-env": { type: "string" },
      "username-env": { type: "string" },
      "password-env": { type: "string" },
    });
    const auth = umamiAuth(v);
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "umami");
      const keyFor = await keyProject(conn, row.id, v.project);
      await setConnectorKey(conn.db, keyFor.id, row.id, { type: "umami", auth }, secretKey());
      console.log(`Credentials of "${keyFor.name}" updated.`);
    } finally {
      await conn.close();
    }
  },

  /**
   * Umami connectors added before Pragnatics stored who may point it at an
   * address: their sync isn't checked for a public address. Review each once.
   */
  async "connector:umami-addresses"() {
    const conn = db();
    try {
      const rows = await umamiAddressReview(conn.db);
      if (!rows.length) {
        console.log("Every Umami connector is marked public only or private allowed.");
        return;
      }
      console.log(
        `${rows.length} Umami connectors were added before address checks; their sync may reach any address:`,
      );
      for (const r of rows)
        console.log(`  ${r.name}  ${r.baseUrl}  ${r.id}  added ${r.createdAt.toISOString()}`);
      console.log(
        "Mark each: pnpm cli connector set-umami-address --connector ID --public-only (checked on every connection)\n" +
          "       or: pnpm cli connector set-umami-address --connector ID --allow-private (a Umami on this machine or its network)",
      );
    } finally {
      await conn.close();
    }
  },

  /** Marks a Umami connector public only or private allowed (connector umami-addresses). */
  async "connector:set-umami-address"() {
    const v = args({
      connector: { type: "string" },
      "public-only": { type: "boolean" },
      "allow-private": { type: "boolean" },
    });
    if (Boolean(v["public-only"]) === Boolean(v["allow-private"]))
      throw new Error("Give one of --public-only or --allow-private");
    const conn = db();
    try {
      const row = await setUmamiAddressAccess(
        conn.db,
        need(v, "connector"),
        v["public-only"] ? "public-only" : "allow-private",
        "cli",
      );
      console.log(
        v["public-only"]
          ? `"${row.name}" connects only to a public address from its next sync.`
          : `"${row.name}" may connect to a private or local address.`,
      );
    } finally {
      await conn.close();
    }
  },
};
