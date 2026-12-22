// Pragnatics' own tag: add, set, status and the live check.

import { tagConfig } from "@pragnatics/core";
import { checkTag } from "@pragnatics/site-reader";
import { addConnector, changeSettings } from "@pragnatics/sync";
import { args, need } from "../lib/args.ts";
import {
  connectorOf,
  PAGE_RULE_FLAGS,
  pageRules,
  printAdded,
  TAG_FLAGS,
  tagFlags,
} from "../lib/connector-options.ts";
import { db, secretKey } from "../lib/db.ts";
import { printTagStatus, tagAddresses } from "../lib/status-lines.ts";

export const tagCommands: Record<string, () => Promise<void>> = {
  /**
   * Pragnatics' own tag (docs/script-tracker.md): no key, no sync.
   * Prints the snippet to put on the site's pages.
   */
  async "connector:add-pragnatics"() {
    const v = args({
      project: { type: "string" },
      name: { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      ...PAGE_RULE_FLAGS,
      ...TAG_FLAGS,
    });
    const projectId = need(v, "project");
    const conn = db();
    try {
      const result = await addConnector(
        conn.db,
        projectId,
        { type: "pragnatics", ...tagFlags(v) },
        secretKey(),
        { name: v.name as string | undefined, ...pageRules(v) },
      );
      printAdded(result, v);
      await printTagStatus(conn, result.connector.id);
    } finally {
      await conn.close();
    }
  },

  /** A tag's settings: visitor ID reset, Do Not Track, Global Privacy Control. */
  async "connector:set-pragnatics"() {
    const v = args({ connector: { type: "string" }, ...TAG_FLAGS });
    const changes = tagFlags(v);
    if (!Object.keys(changes).length)
      throw new Error("Give --salt-period, --respect-dnt yes|no or --respect-gpc yes|no");
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "pragnatics");
      const { changed } = await changeSettings(conn.db, row.id, changes);
      for (const [key, c] of Object.entries(changed))
        console.log(`${key}: ${String(c.from)} → ${String(c.to)}`);
      console.log("The server uses the new settings within 30 seconds.");
    } finally {
      await conn.close();
    }
  },

  /** A tag's snippet, its recent hits and the location database. */
  async "connector:tag-status"() {
    const v = args({ connector: { type: "string" } });
    const conn = db();
    try {
      await printTagStatus(conn, (await connectorOf(conn, need(v, "connector"), "pragnatics")).id);
    } finally {
      await conn.close();
    }
  },

  /** Opens the tag's site and says why visits may not arrive (the app's "Check my site"). */
  async "connector:tag-check"() {
    const v = args({ connector: { type: "string" }, url: { type: "string" } });
    const conn = db();
    try {
      const row = await connectorOf(conn, need(v, "connector"), "pragnatics");
      const { publicUrl, scriptPath, collectPath } = tagAddresses();
      const r = await checkTag({
        siteId: tagConfig(row.config).siteId,
        hostnames: row.hostnames,
        scriptUrl: `${publicUrl}${scriptPath}`,
        collectUrl: `${publicUrl}${collectPath}`,
        publicUrl,
        url: typeof v.url === "string" ? v.url : undefined,
      });
      console.log(`${r.result}: ${r.url}`);
      console.log(`  ${r.message}`);
      if (r.result !== "ok") process.exitCode = 1;
    } finally {
      await conn.close();
    }
  },
};
