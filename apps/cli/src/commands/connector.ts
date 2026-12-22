// connector unlink, delete and set-primary.
import { deleteConnector, pauseReason, setPrimary, unlinkConnector } from "@pragnatics/db";
import { args, need } from "../lib/args.ts";
import { db } from "../lib/db.ts";

export const connectorCommands: Record<string, () => Promise<void>> = {
  /** Removes a connector from a project, with that project's key. Its data stays. */
  async "connector:unlink"() {
    const v = args({ project: { type: "string" }, connector: { type: "string" } });
    const conn = db();
    try {
      const result = await conn.db.transaction((tx) =>
        unlinkConnector(tx, need(v, "project"), need(v, "connector")),
      );
      console.log(`Removed "${result.removed.name}" from the project. Its data stays.`);
      if (result.wasPrimary)
        console.log(
          result.primary
            ? `It was the primary. "${result.primary.name}" (${result.primary.id}) is the primary now.`
            : "It was the primary. The project has no website analytics connector left, so it has no primary.",
        );
      const reason = await pauseReason(conn.db, result.removed.id);
      if (reason) console.log(`The connector is paused: ${reason}.`);
    } finally {
      await conn.close();
    }
  },

  /** Deletes a connector that no project uses, and all its data. */
  async "connector:delete"() {
    const v = args({ connector: { type: "string" } });
    const conn = db();
    try {
      const gone = await conn.db.transaction((tx) => deleteConnector(tx, need(v, "connector")));
      console.log(`Deleted "${gone.name}" and all its data.`);
    } finally {
      await conn.close();
    }
  },

  /** Makes a linked website analytics connector the project's primary. */
  async "connector:set-primary"() {
    const v = args({ project: { type: "string" }, connector: { type: "string" } });
    const conn = db();
    try {
      const primary = await conn.db.transaction((tx) =>
        setPrimary(tx, need(v, "project"), need(v, "connector")),
      );
      console.log(
        `"${primary.name}" is the project's primary analytics connector now. Nothing was copied or deleted.`,
      );
    } finally {
      await conn.close();
    }
  },
};
