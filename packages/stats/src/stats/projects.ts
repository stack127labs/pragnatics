// Lists projects with their connectors and hostnames.
import { pageRulesOf, schema } from "@pragnatics/db";
import { asc, eq, inArray } from "drizzle-orm";
import type { StatsStores } from "./question.ts";

/**
 * Projects, for clients choosing which one to ask about: each with its
 * connectors (which website analytics connector is primary) and the hostnames of
 * its page rules.
 */
export async function listProjects({ db }: Pick<StatsStores, "db">, ids?: Set<string>) {
  if (ids && ids.size === 0) return [];
  const visibleIds = ids ? [...ids] : null;
  const rows = await db
    .select({
      id: schema.projects.id,
      name: schema.projects.name,
      slug: schema.projects.slug,
      type: schema.projects.type,
      timeZone: schema.projects.timeZone,
      weekStart: schema.projects.weekStart,
      rawKeepMonths: schema.projects.rawKeepMonths,
    })
    .from(schema.projects)
    .where(visibleIds ? inArray(schema.projects.id, visibleIds) : undefined)
    .orderBy(schema.projects.name);
  if (!rows.length) return [];
  const projectIds = rows.map((p) => p.id);
  const linked = await db
    .select({
      projectId: schema.projectConnectors.projectId,
      id: schema.connectors.id,
      name: schema.connectors.name,
      type: schema.connectors.type,
      status: schema.connectors.status,
      primary: schema.projectConnectors.isPrimary,
      hostnames: schema.connectors.hostnames,
      lowercasePaths: schema.connectors.lowercasePaths,
      queryAllowlist: schema.connectors.queryAllowlist,
      mergeSlashes: schema.connectors.mergeSlashes,
      mergeHostnames: schema.connectors.mergeHostnames,
    })
    .from(schema.projectConnectors)
    .innerJoin(schema.connectors, eq(schema.connectors.id, schema.projectConnectors.connectorId))
    .where(inArray(schema.projectConnectors.projectId, projectIds))
    .orderBy(asc(schema.projectConnectors.createdAt), asc(schema.connectors.createdAt));
  const byProject = new Map<string, typeof linked>();
  for (const row of linked) {
    let list = byProject.get(row.projectId);
    if (!list) {
      list = [];
      byProject.set(row.projectId, list);
    }
    list.push(row);
  }
  const defaultRules = {
    hostnames: [] as string[],
    lowercasePaths: true,
    queryAllowlist: [] as string[],
    mergeSlashes: true,
    mergeHostnames: false,
  };
  return rows.map((p) => {
    const list = byProject.get(p.id) ?? [];
    const primary = list.find((r) => r.primary);
    const rules = primary ?? list.find((r) => r.type !== "github") ?? defaultRules;
    return {
      ...p,
      hostnames: pageRulesOf(rules).hostnames,
      connectors: list.map(({ id, name, type, status, primary: isPrimary }) => ({
        id,
        name,
        type,
        status,
        primary: isPrimary,
      })),
    };
  });
}
