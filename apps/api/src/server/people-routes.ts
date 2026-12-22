// Routes for people and access: project members, API keys, app approvals, users and the audit log.

import {
  AI_SIGN_IN_NEEDS_HTTPS,
  addMember,
  auditLog,
  createKey,
  deleteKey,
  deleteUser,
  listAdmins,
  listApprovals,
  listKeys,
  listMembers,
  listUsers,
  PasswordChangeRequired,
  removeApproval,
  removeMember,
  requireAdmin,
  requireSession,
  setAdmin,
  setMemberRole,
  setStartingPassword,
  updateApproval,
  updateKey,
} from "@pragnatics/auth";
import { APPROVAL_EXPIRED, ApprovalProblem } from "../approve.ts";
import { oauthContinuation, SCREENS, signedOAuthQuery } from "../sign-in.ts";
import { Answer } from "../web.ts";
import type { ApiContext } from "./context.ts";
import { BadRequest } from "./routes.ts";

export function addPeopleRoutes(apiCtx: ApiContext) {
  const { route, project, db, auth, text, list, onlyFields, aiSignIn, publicUrl, approval, num } =
    apiCtx;
  // People in a project (managers and admins, signed in), and Pragnatics' admins,
  // who see every project without being members.
  route("GET", "/api/projects/:project/members", async ({ caller, params }) => {
    const projectId = project(params);
    const [members, admins] = await Promise.all([
      listMembers(db, caller, projectId),
      listAdmins(db, caller, projectId),
    ]);
    return { members, admins };
  });
  route("POST", "/api/projects/:project/members", async ({ caller, params, body }) => {
    const b = await body();
    const optional = (name: string) => {
      const v = b[name];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== "string") throw new BadRequest(`Send "${name}" as text`);
      return v;
    };
    return addMember(db, auth, caller, project(params), {
      email: text(b, "email"),
      role: text(b, "role"),
      name: optional("name"),
      password: optional("password"),
    });
  });
  route("PATCH", "/api/projects/:project/members/:user", async ({ caller, params, body }) => {
    await setMemberRole(db, caller, project(params), params.user ?? "", text(await body(), "role"));
    return { ok: true };
  });
  route("DELETE", "/api/projects/:project/members/:user", async ({ caller, params }) => {
    await removeMember(db, caller, project(params), params.user ?? "");
    return { ok: true };
  });
  // The signed-in person's own keys and app approvals.
  route("GET", "/api/keys", async ({ caller }) => ({ keys: await listKeys(db, caller) }));
  route("POST", "/api/keys", async ({ caller, body }) => {
    const b = await body();
    const projects = b.projects === "all" ? "all" : list(b, "projects");
    const days = b.expiresInDays;
    if (days !== undefined && typeof days !== "number")
      throw new BadRequest('Send "expiresInDays" as a number');
    return createKey(db, auth, caller, {
      name: text(b, "name"),
      projects,
      access: (b.access ?? "read") as "read" | "write",
      purpose: (b.purpose ?? "api") as "api" | "mcp",
      expiresInDays: days as number | undefined,
    });
  });
  /** `"projects": "all" | [ids]` from a body, or undefined when it isn't sent. */
  const projectsOf = (b: Record<string, unknown>) =>
    b.projects === undefined ? undefined : b.projects === "all" ? "all" : list(b, "projects");
  route("PATCH", "/api/keys/:key", async ({ caller, params, body }) => {
    const b = await body();
    onlyFields(b, ["projects", "name"]);
    if (b.name !== undefined && typeof b.name !== "string")
      throw new BadRequest('Send "name" as text');
    return updateKey(db, auth, caller, params.key ?? "", {
      projects: projectsOf(b),
      name: b.name as string | undefined,
    });
  });
  route("DELETE", "/api/keys/:key", async ({ caller, params }) => {
    await deleteKey(db, caller, params.key ?? "");
    return { ok: true };
  });
  route("GET", "/api/approvals", async ({ caller }) => ({
    approvals: await listApprovals(db, caller),
    // false: AI apps can't sign in at this address (it isn't HTTPS); the app says why.
    aiSignIn,
    ...(aiSignIn ? {} : { aiSignInNote: AI_SIGN_IN_NEEDS_HTTPS }),
    // The MCP address apps use: the server's public one, not the browser's (a
    // dashboard opened at localhost or a LAN name is not where apps reach it).
    mcpUrl: `${publicUrl}/mcp`,
  }));
  route("PATCH", "/api/approvals/:client", async ({ caller, params, body }) => {
    const b = await body();
    onlyFields(b, ["projects"]);
    const projects = projectsOf(b);
    if (projects === undefined) throw new BadRequest('Send "projects": "all" or a list of IDs');
    return updateApproval(db, caller, decodeURIComponent(params.client ?? ""), projects);
  });
  route("DELETE", "/api/approvals/:client", async ({ caller, params }) => {
    await removeApproval(db, caller, decodeURIComponent(params.client ?? ""));
    return { ok: true };
  });
  // Approving an AI app, for the app's approve screen (approve.ts; the server
  // page /approve does the same). Only a signed-in person, never a key.
  const expired = () => new Answer(400, { error: APPROVAL_EXPIRED, code: "approval_expired" });
  route("GET", "/api/approve", async ({ caller, query }) => {
    requireSession(caller);
    const oauthQuery = signedOAuthQuery(query);
    if (!(await approval.valid(oauthQuery)) || !oauthQuery) return expired();
    if (caller.mustChangePassword) {
      const back = (await oauthContinuation(auth, oauthQuery)) ?? SCREENS.home;
      const refused = new PasswordChangeRequired();
      return new Answer(403, {
        error: refused.message,
        code: refused.code,
        redirect: `${SCREENS.changePassword}?next=${encodeURIComponent(back)}`,
      });
    }
    return { ...(await approval.info(caller, oauthQuery)), email: caller.email, oauthQuery };
  });
  route("POST", "/api/approve", async ({ caller, body, req }) => {
    requireSession(caller);
    const b = await body();
    const oauthQuery = typeof b.oauthQuery === "string" ? b.oauthQuery : "";
    if (!(await approval.valid(oauthQuery))) return expired();
    if (b.decision !== "approve" && b.decision !== "deny")
      throw new BadRequest('Send "decision": "approve" or "deny"');
    const accept = b.decision === "approve";
    const projects = accept ? (projectsOf(b) ?? []) : [];
    try {
      return { redirect: await approval.decide(req, caller, oauthQuery, { accept, projects }) };
    } catch (error) {
      if (error instanceof ApprovalProblem) throw new BadRequest(error.message);
      throw error;
    }
  });
  // Accounts and admins.
  route("GET", "/api/users", async ({ caller }) => {
    requireSession(caller);
    requireAdmin(caller);
    return { users: await listUsers(db) };
  });
  route("PUT", "/api/users/:user/admin", async ({ caller, params, body }) => {
    const admin = (await body()).admin;
    if (typeof admin !== "boolean") throw new BadRequest('Send "admin": true or false');
    await setAdmin(db, caller, params.user ?? "", admin);
    return { ok: true };
  });
  route("POST", "/api/users/:user/password", async ({ caller, params, body }) => {
    await setStartingPassword(db, auth, caller, params.user ?? "", text(await body(), "password"));
    return { ok: true };
  });
  route("DELETE", "/api/users/:user", async ({ caller, params }) => {
    await deleteUser(db, caller, params.user ?? "");
    return { ok: true };
  });
  route("GET", "/api/audit", async ({ caller, query }) => {
    requireSession(caller);
    requireAdmin(caller);
    return { entries: await auditLog(db, { limit: num(query, "limit") }) };
  });
}
