// project add, project page-rules, project recount and retention resume.
import { projectSlugBase, projectTimeZone, projectWeekStart } from "@pragnatics/core";
import {
  changeProjectPageRules,
  projectPageSettings,
  resumeRetention,
  runPageKeyRecounts,
} from "@pragnatics/sync";
import { args, list, need, yesNo } from "../lib/args.ts";
import { db, projects } from "../lib/db.ts";
import { GITHUB_NO_PAGES, isGithubProject, projectType } from "../lib/projects.ts";

export const projectCommands: Record<string, () => Promise<void>> = {
  async "project:add"() {
    const v = args({
      name: { type: "string" },
      type: { type: "string" },
      "time-zone": { type: "string" },
      "week-start": { type: "string" },
    });
    const conn = db();
    try {
      const name = need(v, "name");
      const [row] = await conn.db
        .insert(projects)
        .values({
          name,
          type: projectType(v.type),
          // Any IANA name, saved canonically (Asia/Calcutta → Asia/Kolkata).
          timeZone: v["time-zone"] ? await projectTimeZone(conn.db, v["time-zone"]) : "UTC",
          weekStart: v["week-start"] ? projectWeekStart(v["week-start"]) : 1,
          slug: projectSlugBase(name),
        })
        .returning();
      console.log(
        `Project created: ${row?.name} (${row?.id}), a ${row?.type} project at /p/${row?.slug}`,
      );
    } finally {
      await conn.close();
    }
  },

  /** A project. Its type (website or github) is chosen now and never changes. */
  /**
   * The project's page rules (how addresses become page keys), for all its
   * website connectors. With a flag, changes them: stored pages are then
   * re-counted by the worker (or by project recount).
   */
  async "project:page-rules"() {
    const v = args({
      project: { type: "string" },
      hostnames: { type: "string" },
      "query-allowlist": { type: "string" },
      "lowercase-paths": { type: "string" },
      "merge-slashes": { type: "string" },
      "merge-hostnames": { type: "string" },
    });
    const projectId = need(v, "project");
    const changes: Record<string, unknown> = {};
    if (v.hostnames !== undefined) changes.hostnames = list(v.hostnames);
    if (v["query-allowlist"] !== undefined) changes.queryAllowlist = list(v["query-allowlist"]);
    for (const [flag, key] of [
      ["lowercase-paths", "lowercasePaths"],
      ["merge-slashes", "mergeSlashes"],
      ["merge-hostnames", "mergeHostnames"],
    ] as const) {
      const value = yesNo(v[flag], flag);
      if (value !== undefined) changes[key] = value;
    }
    const conn = db();
    try {
      if (await isGithubProject(conn, projectId)) {
        console.log(GITHUB_NO_PAGES);
        if (Object.keys(changes).length) process.exitCode = 1;
        return;
      }
      if (Object.keys(changes).length) {
        const { changed, recount } = await changeProjectPageRules(conn.db, projectId, changes);
        if (!Object.keys(changed).length) console.log("No change: the page rules were already so.");
        for (const [key, c] of Object.entries(changed))
          console.log(`${key}: ${JSON.stringify(c.from)} → ${JSON.stringify(c.to)}`);
        if (recount.length)
          console.log(
            `Stored pages of ${recount.map((r) => r.name).join(", ")} are re-counted by the worker's next run (or now: pnpm cli project recount --project ${projectId}).`,
          );
      }
      const s = await projectPageSettings(conn.db, projectId);
      const r = s.rules;
      const yes = (b: boolean) => (b ? "yes" : "no");
      console.log(
        [
          `Hostnames: ${r.hostnames.join(", ") || "(any)"}`,
          `Query parameters kept: ${r.queryAllowlist.join(", ") || "(none)"}`,
          `Treat /About and /about as the same page: ${yes(r.lowercasePaths)}`,
          `Treat /page and /page/ as the same page: ${yes(r.mergeSlashes)}`,
          `Treat all hostnames as one site: ${yes(r.mergeHostnames)}`,
          ...s.connectors
            .filter((c) => c.recount)
            .map(
              (c) =>
                `${c.name}: re-count waiting since ${c.recount?.since}${c.recount?.error ? ` (last problem: ${c.recount.error})` : ""}`,
            ),
          ...s.notes,
        ].join("\n"),
      );
    } finally {
      await conn.close();
    }
  },

  /** Re-counts stored page keys now, for connectors whose page rules changed. */
  async "project:recount"() {
    const v = args({ project: { type: "string" }, minutes: { type: "string" } });
    const projectId = need(v, "project");
    const deadline = new Date(Date.now() + Number(v.minutes ?? 30) * 60_000);
    const conn = db();
    try {
      const s = await projectPageSettings(conn.db, projectId);
      // The worker's way: under the maintenance and sync locks, with empty
      // hostnames filled from the service first.
      const results = await runPageKeyRecounts(conn, {
        deadline,
        secretKey: process.env.PRAGNATICS_SECRET_KEY,
        connectorIds: s.connectors.map((c) => c.id),
        log: (m) => console.log(m),
      });
      if (!results.length) console.log("No re-count is waiting.");
      for (const r of results) {
        if (r.status === "stopped")
          console.log(`${r.name}: out of time; run again or let the worker continue.`);
        if (r.status === "busy") {
          console.log(
            `${r.name}: busy (a sync or database maintenance is running); run again later or let the worker continue.`,
          );
          process.exitCode = 1;
        }
        if (r.status === "failed") process.exitCode = 1;
      }
    } finally {
      await conn.close();
    }
  },

  /** Saving a connector's raw rows as totals goes on now after it paused itself. */
  async "retention:resume"() {
    const v = args({ connector: { type: "string" } });
    const connectorId = need(v, "connector");
    const conn = db();
    try {
      console.log(
        (await resumeRetention(conn.db, connectorId))
          ? "Raw data retention goes on from the worker's next run."
          : "Raw data retention was not paused for this connector.",
      );
    } finally {
      await conn.close();
    }
  },
};
