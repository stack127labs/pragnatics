// GitHub connectors: add and set.
import { addConnector, setConnectorKey } from "@pragnatics/sync";
import { args, fromEnv, need } from "../lib/args.ts";
import { connectorOf, keyProject, printAdded } from "../lib/connector-options.ts";
import { db, secretKey } from "../lib/db.ts";

export const githubCommands: Record<string, () => Promise<void>> = {
  /**
   * A GitHub repo in a GitHub project. The token is optional for public repos
   * (60 calls an hour without one); it is read from an environment variable.
   */
  async "connector:add-github"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      repo: { type: "string" },
      "token-env": { type: "string" },
    });
    const projectId = need(v, "project");
    const tokenEnv = v["token-env"] as string | undefined;
    const token = tokenEnv ? fromEnv(tokenEnv) : null;
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "github", repo: need(v, "repo"), token },
        secretKey(),
        { name: v.name as string | undefined },
      );
      printAdded(result, v);
      for (const line of result.notes) console.log(`  ${line}`);
    } finally {
      await conn.close();
    }
  },

  /** A project's new token for a GitHub repo, or --no-token to remove that project's token. */
  async "connector:set-github"() {
    const v = args({
      connector: { type: "string" },
      project: { type: "string" },
      "token-env": { type: "string" },
      "no-token": { type: "boolean" },
    });
    const tokenEnv = v["token-env"] as string | undefined;
    if (!tokenEnv && !v["no-token"]) throw new Error("Give --token-env NAME or --no-token");
    const token = tokenEnv ? fromEnv(tokenEnv) : null;
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "github");
      const keyFor = await keyProject(conn, row.id, v.project);
      const { notes } = await setConnectorKey(
        conn.db,
        keyFor.id,
        row.id,
        { type: "github", token },
        secretKey(),
      );
      console.log(
        `Updated: ${token ? "new token" : "no token"} from "${keyFor.name}" for ${String(row.config.repo)}.`,
      );
      for (const line of notes) console.log(`  ${line}`);
    } finally {
      await conn.close();
    }
  },
};
