// site read and site status (the site reader).
import { parseArgs } from "node:util";
import { readSite, siteStatus } from "@pragnatics/site-reader";
import { rest } from "../lib/args.ts";
import { db } from "../lib/db.ts";
import { GITHUB_NO_SITE, isGithubProject } from "../lib/projects.ts";

export const siteCommands: Record<string, () => Promise<void>> = {
  /** Reads the site for page groups now (the worker also does this by itself), or shows progress. */
  async site() {
    const action = rest.shift() ?? "status";
    const v = parseArgs({
      args: rest,
      allowPositionals: false,
      // --origin (local testing only): read the site at this address, like http://127.0.0.1:8099.
      options: {
        project: { type: "string" },
        minutes: { type: "string" },
        origin: { type: "string" },
      },
    }).values;
    if (!v.project) throw new Error("Missing --project");
    const conn = db();
    try {
      if (await isGithubProject(conn, v.project)) {
        console.log(GITHUB_NO_SITE);
        if (action === "read") process.exitCode = 1;
        return;
      }
      if (action === "read") {
        const minutes = Number(v.minutes ?? 10);
        const result = await readSite(conn.db, v.project, {
          deadline: new Date(Date.now() + minutes * 60_000),
          origin: v.origin?.replace(/\/+$/, ""),
          log: (m) => console.log(m),
        });
        if (result.status === "skipped" || result.status === "stopped")
          console.log(`${result.status === "skipped" ? "Skipped" : "Paused"}: ${result.reason}`);
        else if (result.status === "more" && result.pausedUntil)
          console.log(
            `Read today's limit of sitemap files; the read goes on after ${result.pausedUntil} (the worker does it).`,
          );
        else if (result.status === "more")
          console.log("Out of time; run again or let the worker continue.");
        else console.log("Done.");
      } else if (action === "status") {
        const s = await siteStatus(conn.db, v.project);
        if (!s) throw new Error("No site data");
        console.log(
          [
            `Sitemap pages: ${s.in_sitemap} (${s.read} read, ${s.waiting} waiting), last sitemap read ${s.sitemaps_read_at ?? "never"}`,
            `Pages with breadcrumbs: ${s.with_breadcrumbs}`,
            `Old URLs checked: ${s.old_urls} (${s.redirects} redirect), blocked by robots.txt: ${s.blocked}`,
            `Last problem: ${s.last_error ?? "none"}`,
            `Wait between requests: ${s.crawl_delay ? `${s.crawl_delay} seconds (the site's Crawl-delay)` : "1 second"}`,
            ...(s.sitemaps_paused_until
              ? [
                  `Sitemap read paused until ${s.sitemaps_paused_until} (${s.sitemap_files_queued ?? 0} files still to read)`,
                ]
              : []),
            ...(s.note ? [`Note: ${s.note}`] : []),
          ].join("\n"),
        );
      } else throw new Error("Use site read or site status");
    } finally {
      await conn.close();
    }
  },
};
