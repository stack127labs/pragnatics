// Page groups: list, add, rename, delete, rules, breadcrumbs and pages.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  addPages,
  addRule,
  createGroup,
  deleteGroup,
  groupPages,
  listGroups,
  type RuleKind,
  removePages,
  removeRule,
  renameGroup,
  setBreadcrumbLevels,
} from "@pragnatics/stats";
import { rest } from "../lib/args.ts";
import { db } from "../lib/db.ts";
import { freshCounts } from "./stats.ts";

export const groupCommands: Record<string, () => Promise<void>> = {
  /** Page groups: list, add, delete, rename, rules and pages. */
  async group() {
    const action = rest.shift() ?? "list";
    const sub = action === "rule" ? (rest.shift() ?? "") : "";
    const v = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        connector: { type: "string" },
        name: { type: "string" },
        to: { type: "string" },
        "starts-with": { type: "string" },
        "ends-with": { type: "string" },
        contains: { type: "string" },
        sitemap: { type: "string" },
        "exclude-starts-with": { type: "string" },
        "exclude-ends-with": { type: "string" },
        "exclude-contains": { type: "string" },
        "exclude-page": { type: "string" },
        levels: { type: "string" },
        page: { type: "string", multiple: true },
        file: { type: "string" },
        limit: { type: "string" },
        offset: { type: "string" },
      },
    }).values;
    if (!v.project) throw new Error("Missing --project");
    const projectId = v.project;
    const name = () => {
      if (!v.name) throw new Error("Missing --name");
      return v.name;
    };
    const rule = (): [RuleKind, string] => {
      const flags = {
        "starts-with": "starts_with",
        "ends-with": "ends_with",
        contains: "contains",
        sitemap: "sitemap",
        "exclude-starts-with": "exclude_starts_with",
        "exclude-ends-with": "exclude_ends_with",
        "exclude-contains": "exclude_contains",
        "exclude-page": "exclude_exact",
      } as const satisfies Record<string, RuleKind>;
      const given = (Object.keys(flags) as (keyof typeof flags)[]).filter(
        (k) => v[k] !== undefined,
      );
      if (given.length !== 1)
        throw new Error(
          "Give one of --starts-with TEXT, --ends-with TEXT, --contains TEXT, --sitemap FILE, --exclude-starts-with TEXT, --exclude-ends-with TEXT, --exclude-contains TEXT or --exclude-page URL",
        );
      const flag = given[0] as keyof typeof flags;
      return [flags[flag], v[flag] as string];
    };
    // Pages from --page (by hand) or from a file with one URL or path per line
    // (--file -, standard input), which counts as sent by the site's own script.
    const pages = (): { list: string[]; how: "manual" | "import" } => {
      if (v.file) {
        const text = readFileSync(v.file === "-" ? 0 : v.file, "utf8");
        return {
          list: text
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean),
          how: "import",
        };
      }
      if (v.page?.length) return { list: v.page, how: "manual" };
      throw new Error(
        "Give --page URL (repeatable) or --file PATH (one URL per line, - for stdin)",
      );
    };
    const conn = db();
    try {
      const d = conn.db;
      if (action === "list") {
        for (const g of await listGroups(d, projectId)) {
          const rules = g.rules.map((r) => `${r.kind} ${r.value}`).join(", ") || "none";
          const listed =
            Object.entries(g.pages)
              .map(([how, count]) => `${count} ${how}`)
              .join(", ") || "none";
          console.log(`${g.name} (${g.id}): rules ${rules}; listed pages ${listed}`);
        }
      } else if (action === "add")
        console.log(`Created page group "${(await createGroup(d, projectId, name())).name}"`);
      else if (action === "delete") {
        await deleteGroup(d, projectId, name());
        console.log(`Deleted page group "${name()}"`);
      } else if (action === "rename") {
        if (!v.to) throw new Error("Missing --to NEW_NAME");
        await renameGroup(d, projectId, name(), v.to);
        console.log(`Renamed "${name()}" to "${v.to}"`);
      } else if (action === "rule" && sub === "add") {
        const added = await addRule(d, projectId, name(), ...rule());
        console.log(`Added rule: ${added.kind} ${added.value}`);
      } else if (action === "rule" && sub === "remove") {
        await removeRule(d, projectId, name(), ...rule());
        console.log("Removed the rule");
      } else if (action === "breadcrumbs") {
        if (v.levels === undefined)
          throw new Error("Missing --levels, for example --levels 2,3 (or --levels none)");
        const levels = v.levels === "none" ? [] : v.levels.split(",").map((l) => Number(l.trim()));
        const set = await setBreadcrumbLevels(d, projectId, levels);
        console.log(
          set.length
            ? `The site reader will make page groups from breadcrumb levels ${set.join(", ")}`
            : "Breadcrumb groups are off",
        );
      } else if (action === "add-pages") {
        const { list, how } = pages();
        const result = await addPages(d, projectId, name(), list, how);
        console.log(`${result.added} pages added (${result.alreadyThere} were already listed)`);
        if (result.invalid.count)
          console.log(
            `${result.invalid.count} lines are not page URLs or paths and were skipped, for example: ${result.invalid.examples.slice(0, 5).join(", ")}`,
          );
      } else if (action === "remove-pages") {
        console.log(
          `${(await removePages(d, projectId, name(), pages().list)).removed} pages removed`,
        );
      } else if (action === "pages") {
        const result = await groupPages(
          await freshCounts(conn, projectId, v.connector),
          projectId,
          name(),
          {
            limit: v.limit ? Number(v.limit) : undefined,
            offset: v.offset ? Number(v.offset) : undefined,
            connector: v.connector,
          },
        );
        for (const p of result.pages)
          console.log(
            `${p.page}  (${p.how.join(", ")})${p.pageviews === null ? "" : `  ${p.pageviews} pageviews in 30 days`}`,
          );
        if (result.more) console.log("More pages: use --offset");
        if (result.excluded.count)
          console.log(
            `${result.excluded.count} pages left out by exclude rules, for example: ${result.excluded.sample
              .slice(0, 5)
              .map((x) => x.page)
              .join(", ")}`,
          );
      } else
        throw new Error(
          "Use group list, add, delete, rename, rule add, rule remove, add-pages, remove-pages or pages",
        );
    } finally {
      await conn.close();
    }
  },
};
