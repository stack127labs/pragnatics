// Connector names: checking one as given, keeping it unique per project, and the default name.

import { serviceName } from "@pragnatics/connectors";
import { and, eq } from "@pragnatics/db";
import { inArray, sql } from "drizzle-orm";
import {
  connectors,
  type Db,
  NameTaken,
  projectConnectors,
  projects,
  SetupProblem,
} from "./problems.ts";

/** Longest connector name people can give. */
export const CONNECTOR_NAME_MAX = 80;

/**
 * A connector name as given: text, trimmed, 1 to 80 characters, no control
 * characters. Names pick a connector in API and MCP questions, so they must
 * be plain and, per project, unique (`assertNameFree`).
 */
export function connectorName(value: unknown): string {
  if (typeof value !== "string") throw new SetupProblem('Send "name" as text');
  const name = value.trim();
  if (!name) throw new SetupProblem("The name can't be empty");
  if (name.length > CONNECTOR_NAME_MAX)
    throw new SetupProblem(`The name can be at most ${CONNECTOR_NAME_MAX} characters`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name))
    throw new SetupProblem("The name can't have control characters such as line breaks or tabs");
  return name;
}

/**
 * The first project among `projectIds` that has a connector other than
 * `except` called `name` (case-insensitive), or null.
 */
export async function nameTakenIn(
  db: Pick<Db, "select">,
  projectIds: string[],
  name: string,
  except: string | null,
): Promise<string | null> {
  if (!projectIds.length) return null;
  const [row] = await db
    .select({ project: projects.name })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .innerJoin(projects, eq(projects.id, projectConnectors.projectId))
    .where(
      and(
        inArray(projectConnectors.projectId, projectIds),
        sql`lower(${connectors.name}) = lower(${name})`,
        except ? sql`${connectors.id} <> ${except}` : undefined,
      ),
    )
    .orderBy(projects.name)
    .limit(1);
  return row?.project ?? null;
}

/** Refuses a name another connector in any of these projects already has (409 name_taken). */
/**
 * Connector names are unique per project, and a shared connector's name must be
 * free in every project using it: one add, link or rename at a time checks and
 * changes names. Taken first in each of those transactions, before any row
 * lock, so the lock order is always the same (no deadlock).
 */
export async function lockConnectorNames(tx: Pick<Db, "execute">): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('pragnatics:connector-names', 0))`,
  );
}

export async function assertNameFree(
  db: Pick<Db, "select">,
  projectIds: string[],
  name: string,
  except: string | null,
): Promise<void> {
  const project = await nameTakenIn(db, projectIds, name, except);
  if (project) throw new NameTaken(`Another connector in ${project} is already called ${name}`);
}

/** A name as given, or the type's default. */
export const nameOr = (given: string | undefined, fallback: string) => given || fallback;

/** `name` with " 2", " 3"… cut to fit 80 characters (the app's `suggestedName` does the same). */
export const numbered = (name: string, n: number) => {
  const suffix = n === 1 ? "" : ` ${n}`;
  return name.slice(0, CONNECTOR_NAME_MAX - suffix.length).trimEnd() + suffix;
};

/**
 * A new connector's name when none is given: the project's name and the
 * service's ("Example Umami", "Example Search Console"), as the app's add
 * forms suggest. GitHub connectors are named after the repo instead.
 */
export const defaultName = (projectName: string, type: string) =>
  numbered(`${projectName.trim()} ${serviceName(type)}`.trim(), 1);
