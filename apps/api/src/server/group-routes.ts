// Page group routes: the list, previews, rules and pages of a group, breadcrumb levels and the site reader's status.

import { siteStatus } from "@pragnatics/site-reader";
import {
  addPages,
  addRule,
  createGroup,
  deleteGroup,
  type GroupRange,
  groupHealth,
  groupIdOf,
  groupNumbers,
  groupPages,
  groupReach,
  listGroups,
  type Preset,
  previewGroup,
  type RuleKind,
  removeListed,
  removePages,
  removeRule,
  renameGroup,
  setBreadcrumbLevels,
  validateSitemapRule,
} from "@pragnatics/stats";
import type { ApiContext } from "./context.ts";
import { BadRequest } from "./routes.ts";

export function addGroupRoutes(apiCtx: ApiContext) {
  const { read, project, db, stores, list, sitemapReads, write, text, name, log, num } = apiCtx;
  // Page groups. :group is a group's ID or exact name.
  read("GET", "/api/projects/:project/groups", async ({ params, query }) => {
    const projectId = project(params);
    if (query.get("numbers") === "false") return { groups: await listGroups(db, projectId) };
    // Each group's pages and pageviews in the last 30 days, counted for all
    // groups at once in parallel with the group list.
    const [groups, counted] = await Promise.all([
      listGroups(db, projectId),
      groupNumbers(stores, projectId, query.get("connector") ?? undefined).catch(
        (error: Error) => ({
          numbers: null,
          meta: { connector: null, range: null, copy: null, notes: [error.message] },
        }),
      ),
    ]);
    return {
      groups: groups.map((g) => ({ ...g, numbers: counted.numbers?.get(g.id) ?? null })),
      meta: counted.meta,
    };
  });
  // Which pages a group would take, before saving it. Read only.
  read("POST", "/api/projects/:project/groups/preview", async ({ params, body }) => {
    const b = await body();
    if (!Array.isArray(b.rules)) throw new BadRequest('Send "rules" as a list of {kind, value}');
    if (b.connector !== undefined && typeof b.connector !== "string")
      throw new BadRequest('Send "connector" as text');
    if (b.group !== undefined && typeof b.group !== "string")
      throw new BadRequest('Send "group" as a group\'s ID or name');
    if (b.unlist !== undefined && !Array.isArray(b.unlist))
      throw new BadRequest('Send "unlist" as a list of {"source", "pages"}');
    return previewGroup(stores, project(params), {
      rules: b.rules as { kind: string; value: string }[],
      pages: b.pages === undefined ? undefined : list(b, "pages"),
      group: b.group as string | undefined,
      unlist: b.unlist as { source: string; pages?: string[] }[] | undefined,
      connector: b.connector as string | undefined,
      // A sitemap file not read lately is read now (waiting up to 15 seconds).
      readSitemaps: (files) => sitemapReads.files(project(params), files, { wait: true }),
    });
  });
  write("POST", "/api/projects/:project/groups/sitemaps/reload", async ({ params, body }) => {
    const b = await body();
    const clean = await validateSitemapRule(db, project(params), text(b, "file"));
    const files = await sitemapReads.files(project(params), [clean], { wait: true, force: true });
    return { sitemaps: files };
  });
  write("POST", "/api/projects/:project/groups", async ({ params, body }) =>
    createGroup(db, project(params), text(await body(), "name")),
  );
  write("PATCH", "/api/projects/:project/groups/:group", async ({ params, body }) => {
    await renameGroup(db, project(params), name(params), text(await body(), "name"));
    return { ok: true };
  });
  write("DELETE", "/api/projects/:project/groups/:group", async ({ params }) => {
    await deleteGroup(db, project(params), name(params));
    return { ok: true };
  });
  write("POST", "/api/projects/:project/groups/:group/rules", async ({ params, body }) => {
    const b = await body();
    if (
      b.refreshHours !== undefined &&
      b.refreshHours !== null &&
      typeof b.refreshHours !== "number"
    )
      throw new BadRequest('Send "refreshHours" as a whole number of hours (1 to 720)');
    const rule = await addRule(
      db,
      project(params),
      name(params),
      text(b, "kind") as RuleKind,
      text(b, "value"),
      b.refreshHours as number | null | undefined,
    );
    // A new sitemap rule: the group takes the pages already known from its
    // file at once, and the file is read now (in the background) unless it
    // was read lately, so the group doesn't wait for the daily read.
    if (rule.kind === "sitemap")
      await sitemapReads
        .ruleSaved(project(params), rule.value, await groupIdOf(db, project(params), name(params)))
        .catch((error) => {
          log(`Sitemap pages for a new rule: ${(error as Error).message}`);
        });
    return rule;
  });
  write("DELETE", "/api/projects/:project/groups/:group/rules", async ({ params, query }) => {
    const kind = query.get("kind");
    const value = query.get("value");
    if (!kind || !value) throw new BadRequest("Send kind and value");
    await removeRule(db, project(params), name(params), kind, value);
    return { ok: true };
  });
  /** A group question's days: `from` and `to` (the project's days), else `range`. */
  const groupRange = (q: URLSearchParams): GroupRange | undefined => {
    const from = q.get("from");
    return from
      ? { from, to: q.get("to") ?? from }
      : ((q.get("range") as Preset | null) ?? undefined);
  };
  const flag = (q: URLSearchParams, name: string) => {
    const v = q.get(name);
    if (v === null || v === "0" || v === "false") return false;
    if (v === "" || v === "1" || v === "true") return true;
    throw new BadRequest(`${name} must be 1 or 0`);
  };
  read("GET", "/api/projects/:project/groups/:group/pages", async ({ params, query }) =>
    groupPages(stores, project(params), name(params), {
      limit: num(query, "limit"),
      offset: num(query, "offset"),
      connector: query.get("connector") ?? undefined,
      source: query.get("source") ?? undefined,
      search: query.get("search") ?? undefined,
      noViews: flag(query, "noViews"),
      range: groupRange(query),
    }),
  );
  // The group dashboard: its pages' health, and how visits reach it.
  read("GET", "/api/projects/:project/groups/:group/health", async ({ params, query }) =>
    groupHealth(stores, project(params), name(params), {
      range: groupRange(query),
      connector: query.get("connector") ?? undefined,
    }),
  );
  read("GET", "/api/projects/:project/groups/:group/reach", async ({ params, query }) =>
    groupReach(stores, project(params), name(params), {
      range: groupRange(query),
      connector: query.get("connector") ?? undefined,
    }),
  );
  // Pages sent through the API count as sent by the site's own scripts
  // (import), unless sent as added by hand (source: "manual").
  write("POST", "/api/projects/:project/groups/:group/pages", async ({ params, body }) => {
    const b = await body();
    const source = b.source ?? "import";
    if (source !== "manual" && source !== "import")
      throw new BadRequest('Send "source" as "manual" or "import"');
    return addPages(db, project(params), name(params), list(b, "pages"), source);
  });
  // Pages, however they got in; with "source" only that way; "source" alone:
  // every page listed that way.
  write("DELETE", "/api/projects/:project/groups/:group/pages", async ({ params, body }) => {
    const b = await body();
    if (b.source !== undefined && typeof b.source !== "string")
      throw new BadRequest('Send "source" as text, like "manual"');
    const source = b.source as string | undefined;
    if (b.pages === undefined && source !== undefined)
      return removeListed(db, project(params), name(params), source);
    return removePages(db, project(params), name(params), list(b, "pages"), source);
  });
  write("PUT", "/api/projects/:project/breadcrumb-levels", async ({ params, body }) => {
    const levels = (await body()).levels;
    if (!Array.isArray(levels) || levels.some((l) => typeof l !== "number"))
      throw new BadRequest('Send "levels" as a list of numbers, for example [2, 3]');
    return { levels: await setBreadcrumbLevels(db, project(params), levels as number[]) };
  });
  read("GET", "/api/projects/:project/site", async ({ params }) => siteStatus(db, project(params)));
}
