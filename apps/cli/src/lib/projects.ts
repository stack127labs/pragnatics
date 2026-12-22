// Project types, and the messages for commands a GitHub project cannot run.
import { schema } from "@pragnatics/db";
import { eq } from "drizzle-orm";
import { type db, projects } from "./db.ts";

/** --type website|github; website when left out. */
export function projectType(value: unknown): schema.ProjectType {
  if (value === undefined) return "website";
  if (!(schema.PROJECT_TYPES as readonly unknown[]).includes(value))
    throw new Error(`--type must be ${schema.PROJECT_TYPES.join(" or ")}`);
  return value as schema.ProjectType;
}

/** Whether the project is a GitHub one: page rules and the site reader are for websites. */
export async function isGithubProject(conn: ReturnType<typeof db>, projectId: string) {
  const [p] = await conn.db
    .select({ type: projects.type })
    .from(projects)
    .where(eq(projects.id, projectId));
  return p?.type === "github";
}
export const GITHUB_NO_PAGES =
  "This is a GitHub project: page rules are for website connectors, so they don't apply here.";
export const GITHUB_NO_SITE =
  "This is a GitHub project: the site reader reads websites, so it doesn't apply here.";
