// "Sign in with Google" for AdSense. AdSense
// takes no service accounts, so the owner signs in once with Google:
//
// 1. POST /api/projects/:project/ads/adsense/oauth/start → { url, flowId }.
//    Pragnatics saves a sign-in (ad_oauth_flows): the state only as a hash,
//    the PKCE verifier encrypted. The app sends the browser to `url`.
// 2. Google asks for consent (offline access, consent every time) and sends
//    the browser to GET /api/oauth/google/callback?code&state. Pragnatics
//    checks the state, that the same person is signed in, and that the
//    sign-in is not older than 15 minutes; exchanges the code with the
//    verifier; keeps the refresh token encrypted on the sign-in; and sends
//    the browser back to the app page it came from, with ?adsenseFlow=ID.
// 3. GET /api/projects/:project/ads/adsense/oauth/:flow lists the AdSense
//    accounts and sites the sign-in can read.
// 4. POST /api/projects/:project/connectors with {"type": "adsense", "flow":
//    ID, "site": "pub-…" or "pub-…/siteId"} adds the connector (the refresh
//    token becomes its key) and removes the sign-in. PUT …/connectors/:id/key
//    with {"flow": ID} replaces the key the same way.

import { createHash } from "node:crypto";
import { type Caller, Forbidden, requireWrite } from "@pragnatics/auth";
import {
  ADSENSE_SCOPES,
  consentUrl,
  exchangeCode,
  type GoogleOAuthClient,
  googleOAuthClient,
  NO_OAUTH_CLIENT,
  oauthState,
  pkce,
} from "@pragnatics/connectors";
import { decryptSecret, encryptSecret } from "@pragnatics/core";
import { and, type Database, eq, schema } from "@pragnatics/db";
import { type SetupClients, SetupProblem, serviceClients } from "@pragnatics/sync";
import { lt } from "drizzle-orm";
import { Answer, Redirect } from "./web.ts";

const { adOauthFlows } = schema;
const FLOW_MINUTES = 15;
export const GOOGLE_CALLBACK_PATH = "/api/oauth/google/callback";

type Body = Record<string, unknown>;
type Handler = (ctx: {
  caller: Caller;
  params: Record<string, string>;
  query: URLSearchParams;
  body: () => Promise<Body>;
}) => Promise<unknown>;
type Route = (method: string, path: string, handler: Handler) => void;

export interface AdsOAuthOptions {
  db: Database;
  publicUrl: string;
  secretKey: () => string;
  /** The self-hoster's Google OAuth client. Default: PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID and _SECRET. */
  oauth?: GoogleOAuthClient | null;
  /** Google's token address. Only tests change it. */
  tokenUrl?: string;
  clients?: SetupClients;
}

const hash = (state: string) => createHash("sha256").update(state).digest("hex");

/**
 * A path on Pragnatics' own address, as a browser reads it: the path, query
 * and hash after URL normalization. Null when the result is not a same-origin
 * path ("/.//evil.example" normalizes to "//evil.example", another site).
 */
function samePath(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value, "http://pragnatics.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "http://pragnatics.invalid") return null;
  const path = `${url.pathname}${url.search}${url.hash}`;
  // A browser reads "//host" and "/\host" as another site.
  return /^\/(?![/\\])/.test(path) ? path : null;
}

/** A path on Pragnatics' own address to come back to: "/…", never "//…" or another site. */
export function returnPath(value: unknown): string {
  if (value === undefined || value === null || value === "") return "/";
  if (typeof value !== "string" || value.length > 500)
    throw new SetupProblem('Send "returnTo" as a path on Pragnatics, like /p/my-site/settings');
  // Only a plain path: a leading slash, no second slash or backslash right after it, no
  // scheme, and still a path on Pragnatics after the browser normalizes it.
  const path = /^\/(?![/\\])[^\s]*$/.test(value) ? samePath(value) : null;
  if (!path)
    throw new SetupProblem('"returnTo" must be a path on Pragnatics, like /p/my-site/settings');
  return path;
}

/** The path with the query added; "/" when it would not stay on Pragnatics. */
export const withQuery = (path: string, params: Record<string, string>) => {
  const url = new URL(samePath(path) ?? "/", "http://pragnatics.invalid");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return samePath(`${url.pathname}${url.search}${url.hash}`) ?? "/";
};

export function adsOAuthRoutes(
  { route, write }: { route: Route; write: Route },
  options: AdsOAuthOptions,
) {
  const { db } = options;
  const clients = options.clients ?? serviceClients;
  const redirectUri = `${options.publicUrl.replace(/\/$/, "")}${GOOGLE_CALLBACK_PATH}`;
  const oauth = () => {
    const client = options.oauth === undefined ? googleOAuthClient() : options.oauth;
    if (!client) throw new SetupProblem(NO_OAUTH_CLIENT);
    return client;
  };

  write(
    "POST",
    "/api/projects/:project/ads/adsense/oauth/start",
    async ({ caller, params, body }) => {
      const b = await body();
      const other = Object.keys(b).filter((k) => k !== "returnTo");
      if (other.length)
        throw new SetupProblem(`Only "returnTo" can be sent, not ${other.join(", ")}`);
      const returnTo = returnPath(b.returnTo);
      const client = oauth();
      const key = options.secretKey();
      const state = oauthState();
      const { verifier, challenge } = pkce();
      // Old sign-ins are removed as new ones start.
      await db.delete(adOauthFlows).where(lt(adOauthFlows.expiresAt, new Date()));
      const [flow] = await db
        .insert(adOauthFlows)
        .values({
          stateHash: hash(state),
          projectId: params.project ?? "",
          userId: caller.userId,
          verifierEncrypted: encryptSecret(verifier, key),
          returnTo,
          expiresAt: new Date(Date.now() + FLOW_MINUTES * 60_000),
        })
        .returning({ id: adOauthFlows.id });
      if (!flow) throw new Error("Could not start the sign-in");
      return new Answer(201, {
        flowId: flow.id,
        url: consentUrl({
          clientId: client.clientId,
          redirectUri,
          scopes: ADSENSE_SCOPES,
          state,
          challenge,
        }),
        redirectUri,
        expiresInMinutes: FLOW_MINUTES,
      });
    },
  );

  // Google sends the browser here. Answers with a redirect back to the app,
  // also on failure (with adsenseError), so the person never lands on JSON.
  route("GET", GOOGLE_CALLBACK_PATH, async ({ caller, query }) => {
    const state = query.get("state") ?? "";
    const [flow] = state
      ? await db
          .select()
          .from(adOauthFlows)
          .where(eq(adOauthFlows.stateHash, hash(state)))
      : [];
    if (!flow || flow.expiresAt < new Date())
      throw new SetupProblem(
        "This Google sign-in is unknown or older than 15 minutes. Start Sign in with Google again.",
      );
    if (flow.userId !== caller.userId)
      throw new Forbidden("This Google sign-in was started by another Pragnatics account.");
    await requireWrite(db, caller, flow.projectId);
    const back = (params: Record<string, string>) =>
      new Redirect(withQuery(flow.returnTo, { adsenseFlow: flow.id, ...params }));
    const fail = async (message: string) => {
      await db.update(adOauthFlows).set({ error: message }).where(eq(adOauthFlows.id, flow.id));
      return back({ adsenseError: "1" });
    };
    // A sign-in is used once.
    if (flow.refreshEncrypted || flow.error) return back({});
    const denied = query.get("error");
    if (denied)
      return fail(
        denied === "access_denied"
          ? "Google sign-in was cancelled, or the account did not allow access to AdSense."
          : "Google refused the sign-in.",
      );
    const code = query.get("code");
    if (!code) return fail("Google sent no sign-in code.");
    const key = options.secretKey();
    try {
      const got = await exchangeCode(
        oauth(),
        { code, verifier: decryptSecret(flow.verifierEncrypted, key), redirectUri },
        { tokenUrl: options.tokenUrl },
      );
      if (!got.scopes.includes(ADSENSE_SCOPES[0]) && got.scopes.length)
        return fail("The sign-in did not allow reading AdSense. Sign in again and allow it.");
      await db
        .update(adOauthFlows)
        .set({
          refreshEncrypted: encryptSecret(JSON.stringify({ refreshToken: got.refreshToken }), key),
        })
        .where(eq(adOauthFlows.id, flow.id));
      return back({});
    } catch (error) {
      return fail(
        error instanceof SetupProblem
          ? error.message
          : "Google refused the sign-in code. Sign in again.",
      );
    }
  });

  // The sign-in's state and, once signed in, what it can read.
  write("GET", "/api/projects/:project/ads/adsense/oauth/:flow", async ({ caller, params }) => {
    const flow = await flowOf(caller, params.project ?? "", params.flow ?? "", false);
    if (flow.error) return { flowId: flow.id, status: "failed", error: flow.error, sites: [] };
    if (!flow.refreshEncrypted)
      return { flowId: flow.id, status: "waiting", error: null, sites: [] };
    const secret = decryptSecret(flow.refreshEncrypted, options.secretKey());
    const sites = await clients
      .ads("adsense", secret, null)
      .sites()
      .catch((error: unknown) => {
        throw new SetupProblem(
          `Google AdSense refused this sign-in: ${(error as Error).message}. Sign in with Google again.`,
        );
      });
    return {
      flowId: flow.id,
      status: "signed_in",
      error: null,
      sites: sites.map((s) => ({
        id: s.id,
        name: s.name,
        domain: s.domain,
        timeZone: s.timeZone ?? null,
        wholeAccount: !s.id.includes("/"),
      })),
    };
  });

  /** A sign-in of this person for this project, not expired. */
  async function flowOf(caller: Caller, projectId: string, flowId: string, signedIn: boolean) {
    if (!/^[0-9a-f-]{36}$/i.test(flowId))
      throw new SetupProblem('Send "flow", the flowId from Sign in with Google');
    const [flow] = await db
      .select()
      .from(adOauthFlows)
      .where(and(eq(adOauthFlows.id, flowId), eq(adOauthFlows.projectId, projectId)));
    if (!flow || flow.expiresAt < new Date() || flow.userId !== caller.userId)
      throw new SetupProblem(
        "This Google sign-in is unknown, older than 15 minutes, or someone else's. Sign in with Google again.",
      );
    if (signedIn && !flow.refreshEncrypted)
      throw new SetupProblem(
        flow.error ??
          "The Google sign-in is not finished yet. Finish it in the Google window first.",
      );
    return flow;
  }

  return {
    /** The refresh token of a finished sign-in, for an add or key change. */
    async refreshToken(caller: Caller, projectId: string, flowId: unknown): Promise<string> {
      if (typeof flowId !== "string")
        throw new SetupProblem('Send "flow", the flowId from Sign in with Google');
      const flow = await flowOf(caller, projectId, flowId, true);
      const plain = decryptSecret(flow.refreshEncrypted as string, options.secretKey());
      return (JSON.parse(plain) as { refreshToken: string }).refreshToken;
    },
    /** The sign-in is used: removed. */
    async finish(flowId: string) {
      await db.delete(adOauthFlows).where(eq(adOauthFlows.id, flowId));
    },
  };
}
