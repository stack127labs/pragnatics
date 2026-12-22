// What every MCP request shares: the stores, the sign-in settings, the server's icons, the lookup of a caller's projects, and the runner that turns a report's mistakes into answers.

import type { AnalyticsEngine } from "@pragnatics/analytics";
import {
  type Auth,
  aiSignInAllowed,
  type Caller,
  mcpResource,
  visibleProjects,
} from "@pragnatics/auth";
import { type Database, eq, inArray, schema } from "@pragnatics/db";
import type { RangeVisitors } from "@pragnatics/stats";
import { mcpServerIcons } from "../brand.ts";
import { answer, expected, failure } from "./answers.ts";

/** A project the caller can see, with its connectors. */
export interface Seen {
  id: string;
  name: string;
  type: string;
  connectors: { name: string; type: string; primary: boolean }[];
}

export function mcpContext(
  stores: { db: Database; analytics: AnalyticsEngine; rangeVisitors?: RangeVisitors },
  options: { auth: Auth; publicUrl: string; jwksUrl?: string; log: (m: string) => void },
) {
  const { db } = stores;
  const { auth, publicUrl } = options;
  const resource = mcpResource(publicUrl);
  const signInOn = aiSignInAllowed(publicUrl);
  const icons = mcpServerIcons(publicUrl);
  /** The caller's projects with their connectors, once per request. */
  const lookup = async (caller: Caller) => {
    const roles = await visibleProjects(db, caller);
    const ids = [...roles.keys()];
    const found = ids.length
      ? await db
          .select({
            id: schema.projects.id,
            name: schema.projects.name,
            type: schema.projects.type,
            connectorName: schema.connectors.name,
            connectorType: schema.connectors.type,
            primary: schema.projectConnectors.isPrimary,
          })
          .from(schema.projects)
          .leftJoin(
            schema.projectConnectors,
            eq(schema.projectConnectors.projectId, schema.projects.id),
          )
          .leftJoin(
            schema.connectors,
            eq(schema.connectors.id, schema.projectConnectors.connectorId),
          )
          .where(inArray(schema.projects.id, ids))
          .orderBy(
            schema.projects.name,
            schema.projects.id,
            schema.projectConnectors.createdAt,
            schema.connectors.createdAt,
          )
      : [];
    const projects = new Map<string, Seen>();
    for (const r of found) {
      const p = projects.get(r.id) ?? { id: r.id, name: r.name, type: r.type, connectors: [] };
      projects.set(r.id, p);
      if (r.connectorType)
        p.connectors.push({
          name: r.connectorName ?? "",
          type: r.connectorType,
          primary: r.primary ?? false,
        });
    }
    return { roles, projects: [...projects.values()] };
  };
  /** Runs a report, turning mistakes into answers the AI can read. */
  const run = async (fn: () => Promise<unknown>, note?: string, cap?: boolean) => {
    try {
      return answer(await fn(), note, cap);
    } catch (error) {
      const message = (error as Error).message;
      const said = expected(error);
      if (said !== null) return failure(said);
      options.log(`MCP tool error: ${message}`);
      return failure("Pragnatics could not answer. The server log has the details.");
    }
  };

  return {
    stores,
    options,
    db,
    auth,
    publicUrl,
    resource,
    signInOn,
    icons,
    lookup,
    run,
  };
}

export type McpContext = ReturnType<typeof mcpContext>;
