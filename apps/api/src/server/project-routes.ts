// Routes for the signed-in person and their projects: /api/me, the password, the project list, and making, changing and deleting a project.

import {
  audit,
  type Caller,
  Forbidden,
  orderProjects,
  ProjectNotFound,
  requireAdmin,
  requireSession,
  saveProjectOrder,
  visibleProjects,
} from "@pragnatics/auth";
import {
  projectRawKeepMonths,
  projectSlugBase,
  projectTimeZone,
  projectWeekStart,
} from "@pragnatics/core";
import { eq, schema, updateConnectorStatus } from "@pragnatics/db";
import { listProjects } from "@pragnatics/stats";
import { projectRetentionEstimate, storageStatus } from "@pragnatics/sync";
import type { ApiContext } from "./context.ts";
import {
  checkProjectName,
  projectOut,
  rawKeepNote,
  TIME_ZONE_NOTE,
  WEEK_START_NOTE,
} from "./project-settings.ts";
import { BadRequest } from "./routes.ts";

export function addProjectRoutes(apiCtx: ApiContext) {
  const { route, db, changePassword, text, stores, onlyFields, list, write, project } = apiCtx;
  // Who is asking, and their projects.
  route("GET", "/api/me", async ({ caller }) => ({
    id: caller.userId,
    email: caller.email,
    name:
      caller.name !== undefined
        ? caller.name
        : ((
            await db
              .select({ name: schema.users.name })
              .from(schema.users)
              .where(eq(schema.users.id, caller.userId))
          )[0]?.name ?? ""),
    isAdmin: caller.isAdmin,
    mustChangePassword: caller.mustChangePassword === true,
    via: caller.via,
    access: caller.access,
    projects: caller.projects,
  }));
  // Your own password. Ends every other session; this browser stays signed in.
  // {"keep": true} instead keeps the current password (a starting one included)
  // and only clears the must-change flag; no password is asked.
  route("POST", "/api/account/password", async ({ caller, body }) => {
    requireSession(caller);
    const b = await body();
    await changePassword(caller, {
      currentPassword: b.keep === true ? "" : text(b, "currentPassword"),
      newPassword: b.keep === true ? null : text(b, "newPassword"),
    });
    return { ok: true };
  });
  /** The caller's projects, in the person's own order (PUT /api/projects/order). */
  const projectList = async (caller: Caller) => {
    const roles = await visibleProjects(db, caller);
    const projects = await listProjects(stores, new Set(roles.keys()));
    return {
      projects: (await orderProjects(db, caller.userId, projects)).map((p) => ({
        ...p,
        role: roles.get(p.id),
      })),
    };
  };
  route("GET", "/api/projects", async ({ caller }) => projectList(caller));
  // Your own order of your projects. Any role; only a signed-in person.
  route("PUT", "/api/projects/order", async ({ caller, body }) => {
    const b = await body();
    onlyFields(b, ["projects"]);
    await saveProjectOrder(db, caller, list(b, "projects"));
    return projectList(caller);
  });
  route("POST", "/api/projects", async ({ caller, body }) => {
    const b = await body();
    if (caller.access !== "write" || caller.projects !== "all")
      throw new Forbidden("Making projects needs write access to all your projects");
    if (!caller.isAdmin && ![...(await visibleProjects(db, caller)).values()].includes("manager"))
      throw new Forbidden("Only admins and managers can make projects");
    const name = text(b, "name").trim();
    checkProjectName(name);
    // The type is chosen once and never changes.
    const type = b.type === undefined ? "website" : text(b, "type");
    if (!(schema.PROJECT_TYPES as readonly string[]).includes(type))
      throw new BadRequest(`Send "type" as ${schema.PROJECT_TYPES.join(" or ")}`);
    // Any IANA name, saved canonically (Asia/Calcutta → Asia/Kolkata).
    const timeZone = b.timeZone === undefined ? "UTC" : await projectTimeZone(db, b.timeZone);
    const weekStart = b.weekStart === undefined ? 1 : projectWeekStart(b.weekStart);
    return db.transaction(async (tx) => {
      const [made] = await tx
        .insert(schema.projects)
        .values({
          name,
          type: type as schema.ProjectType,
          timeZone,
          weekStart,
          // Any script: romanised, else a short ID; the database makes it unique.
          slug: projectSlugBase(name),
        })
        .returning();
      if (!made) throw new Error("Could not make the project");
      if (!caller.isAdmin)
        await tx.insert(schema.projectMembers).values({
          projectId: made.id,
          userId: caller.userId,
          role: "manager",
          addedBy: caller.userId,
        });
      await audit(tx, { userId: caller.userId, email: caller.email }, "project.create", {
        projectId: made.id,
        details: { name: made.name, type: made.type, timeZone: made.timeZone },
      });
      return projectOut(made);
    });
  });
  /**
   * A project's settings: its name, time zone, week start and how long raw
   * rows are kept. Managers and admins. The type never changes. Each change
   * is in the audit log; `notes` says what a change does to the numbers.
   */
  write("PATCH", "/api/projects/:project", async ({ caller, params, body }) => {
    const b = await body();
    const fields = ["name", "timeZone", "weekStart", "rawKeepMonths"];
    const other = Object.keys(b).filter((k) => !fields.includes(k));
    if (other.length)
      throw new BadRequest(
        `Only ${fields.map((f) => `"${f}"`).join(", ")} can change, not ${other.join(", ")}`,
      );
    const set: Partial<typeof schema.projects.$inferInsert> = {};
    if (b.name !== undefined) {
      if (typeof b.name !== "string") throw new BadRequest('Send "name" as text');
      set.name = b.name.trim();
      checkProjectName(set.name);
    }
    if (b.timeZone !== undefined) set.timeZone = await projectTimeZone(db, b.timeZone);
    if (b.weekStart !== undefined) set.weekStart = projectWeekStart(b.weekStart);
    if (b.rawKeepMonths !== undefined) set.rawKeepMonths = projectRawKeepMonths(b.rawKeepMonths);
    if (!Object.keys(set).length) throw new BadRequest(`Send at least one of ${fields.join(", ")}`);
    return db.transaction(async (tx) => {
      const [before] = await tx
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, project(params)))
        // Lock the row so two changes at once record the right "from".
        .for("update");
      if (!before) throw new ProjectNotFound(project(params));
      const [after] = await tx
        .update(schema.projects)
        .set(set)
        .where(eq(schema.projects.id, project(params)))
        .returning();
      if (!after) throw new ProjectNotFound(project(params));
      const who = { userId: caller.userId, email: caller.email };
      const notes: string[] = [];
      if (before.name !== after.name)
        await audit(tx, who, "project.rename", {
          projectId: after.id,
          details: { from: before.name, to: after.name },
        });
      if (before.timeZone !== after.timeZone) {
        await audit(tx, who, "project.time_zone", {
          projectId: after.id,
          details: { from: before.timeZone, to: after.timeZone },
        });
        notes.push(TIME_ZONE_NOTE);
      }
      if (before.weekStart !== after.weekStart) {
        await audit(tx, who, "project.week_start", {
          projectId: after.id,
          details: { from: before.weekStart, to: after.weekStart },
        });
        notes.push(WEEK_START_NOTE);
      }
      if (before.rawKeepMonths !== after.rawKeepMonths) {
        await audit(tx, who, "project.raw_keep_months", {
          projectId: after.id,
          details: { from: before.rawKeepMonths, to: after.rawKeepMonths },
        });
        notes.push(rawKeepNote(after.rawKeepMonths));
      }
      return { ...projectOut(after), notes };
    });
  });
  // What keeping less raw data would do to disk space, per month (managers
  // and admins): the raw rows removed against the totals saved instead, from
  // each website connector's newest whole month (packages/sync/src/retention.ts).
  write("GET", "/api/projects/:project/raw-data/estimate", async ({ params }) =>
    projectRetentionEstimate(db, project(params)),
  );
  // Free disk space where the counting copy lives and the database's size,
  // with a warning when space is low (admins: it's the server's).
  route("GET", "/api/storage", async ({ caller }) => {
    requireAdmin(caller);
    return storageStatus(db, stores.analytics.dir);
  });
  // Deleting a project removes its links and keys, never a shared connector's
  // data. A connector no project uses any more is paused.
  route("DELETE", "/api/projects/:project", async ({ caller, params }) => {
    requireSession(caller);
    requireAdmin(caller);
    return db.transaction(async (tx) => {
      const linked = await tx
        .select({ id: schema.projectConnectors.connectorId })
        .from(schema.projectConnectors)
        .where(eq(schema.projectConnectors.projectId, project(params)));
      const [gone] = await tx
        .delete(schema.projects)
        .where(eq(schema.projects.id, project(params)))
        .returning();
      if (!gone) throw new ProjectNotFound(project(params));
      await updateConnectorStatus(
        tx,
        linked.map((c) => c.id),
      );
      await audit(tx, { userId: caller.userId, email: caller.email }, "project.delete", {
        projectId: gone.id,
        details: { name: gone.name },
      });
      return { ok: true };
    });
  });
}
