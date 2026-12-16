// Who may do what. Every API and MCP
// request is made by a Caller: a signed-in person, or a key or AI app acting
// for one. A caller's rights are always the person's live rights, narrowed by
// the key's or app's own limits, so a removed member loses access at once.

import { and, type Database, eq, schema } from "@pragnatics/db";

export type Access = "read" | "write";
export type Role = "admin" | schema.MemberRole;

export interface Caller {
  userId: string;
  email: string;
  name?: string;
  isAdmin: boolean;
  /**
   * The account has a starting password it must change first. Until then it
   * may only see who it is, sign out and change its password.
   */
  mustChangePassword?: boolean;
  /** How the request was made. Some things need a signed-in person ("session"). */
  via: "session" | "key" | "oauth";
  /** The most this caller may do. Keys can be limited to read; AI apps always read. */
  access: Access;
  /** Projects a key or app is limited to. "all": whatever the person can see, now and later. */
  projects: "all" | string[];
  /** The session's ID, the key's ID or the app's client ID. */
  credentialId?: string;
  /** Keys only: "mcp" keys work on the MCP and nowhere else. */
  keyPurpose?: "api" | "mcp";
}

/** The caller may not do this: answered with 403. */
export class Forbidden extends Error {
  /** A short, stable reason for apps, sent as `code` next to the message. */
  readonly code?: string;
}

/** The account must change its starting password first: answered with 403. */
export class PasswordChangeRequired extends Forbidden {
  override readonly code = "password_change_required";
  constructor() {
    super("Change your password first");
  }
}

/** Refuses a caller whose account still has its starting password. */
export function requirePasswordChanged(caller: Pick<Caller, "mustChangePassword">) {
  if (caller.mustChangePassword) throw new PasswordChangeRequired();
}

/** A project this caller can't see is answered as if it didn't exist. */
export class ProjectNotFound extends Error {
  constructor(projectId: string) {
    super(`No project with ID ${projectId}`);
  }
}

const inLimits = (caller: Caller, projectId: string) =>
  caller.projects === "all" || caller.projects.includes(projectId);

/** The person's role in a project, or null. Ignores the caller's key or app limits. */
export async function personRole(
  db: Database,
  user: { userId: string; isAdmin: boolean },
  projectId: string,
): Promise<Role | null> {
  if (user.isAdmin) {
    const [project] = await db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId));
    return project ? "admin" : null;
  }
  // project_members.project_id has a foreign key to projects.id, so a matching
  // row proves the project exists in one query instead of two.
  const [member] = await db
    .select({ role: schema.projectMembers.role })
    .from(schema.projectMembers)
    .where(
      and(
        eq(schema.projectMembers.projectId, projectId),
        eq(schema.projectMembers.userId, user.userId),
      ),
    );
  return member?.role ?? null;
}

/** The caller's role in a project, within its limits; throws ProjectNotFound if none. */
export async function roleIn(db: Database, caller: Caller, projectId: string): Promise<Role> {
  const role = inLimits(caller, projectId) ? await personRole(db, caller, projectId) : null;
  if (!role) throw new ProjectNotFound(projectId);
  return role;
}

/** Checks the caller may read a project's stats and settings. */
export async function requireRead(db: Database, caller: Caller, projectId: string) {
  return roleIn(db, caller, projectId);
}

/** Checks the caller may change a project: a manager or admin, with write access. */
export async function requireWrite(db: Database, caller: Caller, projectId: string) {
  const role = await roleIn(db, caller, projectId);
  if (role === "viewer") throw new Forbidden("Viewers can only read this project");
  if (caller.access !== "write")
    throw new Forbidden(
      caller.via === "oauth"
        ? "AI apps can only read"
        : "This key can only read. Make a key with write access",
    );
  return role;
}

/** Keys and AI apps can never manage people, keys, admins or delete projects. */
export function requireSession(caller: Caller) {
  if (caller.via !== "session")
    throw new Forbidden("Only a signed-in person can do this, not a key or an app");
}

export function requireAdmin(caller: Caller) {
  if (!caller.isAdmin) throw new Forbidden("Only an admin can do this");
}

/** IDs of the projects the caller can see, within its limits. */
export async function visibleProjectIds(db: Database, caller: Caller): Promise<string[]> {
  const rows = caller.isAdmin
    ? await db.select({ id: schema.projects.id }).from(schema.projects)
    : await db
        .select({ id: schema.projectMembers.projectId })
        .from(schema.projectMembers)
        .where(eq(schema.projectMembers.userId, caller.userId));
  return rows.map((r) => r.id).filter((id) => inLimits(caller, id));
}

/** Each visible project with the caller's role in it. */
export async function visibleProjects(db: Database, caller: Caller) {
  if (caller.isAdmin) {
    const rows = await db.select({ id: schema.projects.id }).from(schema.projects);
    const out = new Map<string, Role>();
    for (const r of rows) if (inLimits(caller, r.id)) out.set(r.id, "admin");
    return out;
  }
  const rows = await db
    .select({ id: schema.projectMembers.projectId, role: schema.projectMembers.role })
    .from(schema.projectMembers)
    .where(eq(schema.projectMembers.userId, caller.userId));
  const out = new Map<string, Role>();
  for (const r of rows) if (inLimits(caller, r.id)) out.set(r.id, r.role as Role);
  return out;
}
