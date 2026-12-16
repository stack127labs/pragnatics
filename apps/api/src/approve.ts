// Approving an AI app (OAuth consent): what the approve screen shows, and
// the decision. Served as GET and POST /api/approve (server.ts) for the
// app's approve screen, apps/web/src/routes/auth/Approve.tsx.

import type { IncomingMessage } from "node:http";
import {
  type Auth,
  type Caller,
  saveGrant,
  verifyOAuthQueryParams,
  visibleProjects,
} from "@pragnatics/auth";
import { type Database, eq, schema } from "@pragnatics/db";
import { authCaller } from "./sign-in.ts";

export const APPROVAL_EXPIRED = "This approval link has expired. Start again from the app.";
export const CHOOSE_A_PROJECT = "Choose at least one project.";

/** A decision that can't be saved: answered with 400 and its message. */
export class ApprovalProblem extends Error {}

export interface ApprovalInfo {
  app: { clientId: string; name: string; uri: string | null };
  /** Where the app sends the person back (from its redirect_uri): an app chooses its own name, so show this too. */
  returnHost: string;
  /** The projects the person may let it read, by name. */
  projects: { id: string; name: string; slug: string }[];
}

export function createApproval(options: { db: Database; auth: Auth; publicUrl: string }) {
  const { db, auth, publicUrl } = options;
  const callAuth = authCaller(auth, publicUrl);

  /** True when the signed OAuth query is Better Auth's and has not expired. */
  const valid = async (oauthQuery: string | undefined) =>
    !!oauthQuery && (await verifyOAuthQueryParams(oauthQuery, (await auth.$context).secret));

  /** What the approve screen shows for a checked query. */
  const info = async (caller: Caller, oauthQuery: string): Promise<ApprovalInfo> => {
    const params = new URLSearchParams(oauthQuery);
    const clientId = params.get("client_id") ?? "";
    const [[client], roles, allProjects] = await Promise.all([
      db
        .select({ name: schema.oauthClient.name, uri: schema.oauthClient.uri })
        .from(schema.oauthClient)
        .where(eq(schema.oauthClient.clientId, clientId)),
      visibleProjects(db, caller),
      db
        .select({ id: schema.projects.id, name: schema.projects.name, slug: schema.projects.slug })
        .from(schema.projects),
    ]);
    const returnHost = (() => {
      try {
        return new URL(params.get("redirect_uri") ?? "").host || "this app";
      } catch {
        return "this app";
      }
    })();
    const projects = allProjects
      .filter((p) => roles.has(p.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      app: { clientId, name: client?.name || clientId, uri: client?.uri || null },
      returnHost,
      projects,
    };
  };

  /**
   * Saves the decision for a checked query and answers where the browser
   * goes next (back to the app, with a code or a refusal). Approving needs
   * "all" or at least one project the person can see.
   */
  const decide = async (
    req: IncomingMessage,
    caller: Caller,
    oauthQuery: string,
    decision: { accept: boolean; projects: "all" | string[] },
  ): Promise<string> => {
    const clientId = new URLSearchParams(oauthQuery).get("client_id") ?? "";
    if (decision.accept) {
      if (decision.projects !== "all" && !decision.projects.length)
        throw new ApprovalProblem(CHOOSE_A_PROJECT);
      // Saved before Better Auth records the consent, so no token exists without it.
      await saveGrant(db, caller, clientId, decision.projects);
    }
    const result = await callAuth(req, "/oauth2/consent", {
      accept: decision.accept,
      oauth_query: oauthQuery,
    });
    if (!result.ok || typeof result.json.url !== "string") throw new ApprovalProblem(result.error);
    return result.json.url;
  };

  return { valid, info, decide };
}
