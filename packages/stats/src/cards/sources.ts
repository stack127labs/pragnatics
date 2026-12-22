// The project's connectors behind the cards: which one the analytics numbers come from and how each source is labelled.

import { ConnectorNotFound, isAnalytics } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import type { CardSource, Db } from "./values.ts";

export interface ProjectConnector extends CardSource {
  primary: boolean;
  /** The project's time zone: when a card says a time ("Counted by GA4 at 14:00"). */
  projectTz?: string;
}

/** The project's connectors, oldest first. */
export async function projectConnectors(db: Db, projectId: string): Promise<ProjectConnector[]> {
  const rows = await db.execute<{
    id: string;
    type: string;
    name: string;
    primary: boolean;
    tz: string;
  }>(sql`
    select c.id::text as id, c.type, c.name, pc.is_primary as primary, p.time_zone as tz
    from project_connectors pc join connectors c on c.id = pc.connector_id
      join projects p on p.id = pc.project_id
    where pc.project_id = ${projectId} order by pc.created_at, c.created_at, c.id`);
  return rows.map((r) => ({
    connectorId: r.id,
    type: r.type,
    name: r.name,
    primary: r.primary,
    projectTz: r.tz,
  }));
}

/**
 * The website analytics connector a card's analytics numbers come from:
 * `wanted` (its ID, `connector:ID`, or its exact name) when given, else the
 * primary (else the oldest). Only that one: never another tool's numbers in
 * its place. Null when the project has none; an unknown `wanted` is an error.
 */
export function analyticsSourceOf<
  T extends { connectorId: string; type: string; name: string; primary: boolean },
>(all: T[], wanted?: string): T | null {
  const tools = all.filter((c) => isAnalytics(c.type));
  const asked = wanted
    ?.trim()
    .replace(/^connector:/, "")
    .trim()
    .toLowerCase();
  if (asked) {
    const match = tools.find((c) => c.connectorId === asked || c.name.toLowerCase() === asked);
    if (!match)
      throw new ConnectorNotFound(
        `No website analytics connector "${wanted}" in this project. ${
          tools.length
            ? `Connectors: ${tools.map((c) => `"${c.name}" (${c.connectorId})`).join(", ")}`
            : "It has none."
        }`,
      );
    return match;
  }
  return tools.find((c) => c.primary) ?? tools[0] ?? null;
}

export const source = (c: CardSource): CardSource => ({
  connectorId: c.connectorId,
  type: c.type,
  name: c.name,
});

const SERVICE: Record<string, string> = {
  umami: "Umami",
  ga4: "GA4",
  pragnatics: "Pragnatics tag",
  gsc: "Google",
  bing: "Bing",
  adsense: "AdSense",
  mediavine: "Mediavine",
  ezoic: "Ezoic",
  raptive: "Raptive",
  gam: "Ad Manager",
  mgid: "MGID",
  sovrn: "Sovrn",
  freestar: "Freestar",
};

/** The label of one source: the service's short name ("Umami", "GA4", "Pragnatics tag", "Mediavine"), as the web names services. */
export const serviceLabel = (c: { type: string; name: string }) => SERVICE[c.type] ?? c.name;
