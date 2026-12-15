// The JSON endpoints behind the dashboard app's sign-in screens (apps/web,
// src/routes/auth): sign in and first-account setup. They answer without a
// signed-in person, so each one makes its own checks: changes only from
// Pragnatics' own pages (Origin), as JSON, setup only while no account exists,
// and Better Auth's own sign-in rate limits and password rules. There is no
// sign-up: admins and managers make accounts (POST /api/projects/ID/members).
// Also here: changing your own password, for POST /api/account/password.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AUTH_PATH,
  type Auth,
  type Caller,
  changeOwnPassword,
  confirmSignIn,
  Forbidden,
  setupCode,
  setupFirstAdmin,
  verifyOAuthQueryParams,
} from "@pragnatics/auth";
import type { Database } from "@pragnatics/db";
import { setClientIpHeader } from "./client-ip.ts";
import { RateLimiter } from "./rate-limit.ts";
import { readRaw, TooLarge } from "./web.ts";

/** The sign-in screens in the dashboard app, which is at the root of the address. */
export const SCREENS = {
  home: "/",
  signIn: "/sign-in",
  setup: "/setup",
  /** Where an account with a starting password goes after signing in. */
  changePassword: "/change-password",
} as const;

/** The signed part of an OAuth query, as Better Auth's own client sends it. */
export function signedOAuthQuery(search: URLSearchParams) {
  if (!search.has("sig")) return undefined;
  const names = new Set(search.getAll("ba_param"));
  if (!names.size) return undefined;
  const out = new URLSearchParams();
  for (const [k, v] of search)
    if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

/** The server's own addresses: never a next stop. Every other path is the app's. */
const SERVER_PATH = /^\/(api|mcp|approve|sign-out)(\/|$)/;

/**
 * Only the dashboard app's screens can be the next stop after signing in: a
 * plain path on this site (letters, digits, "-" and "_" between slashes, no
 * query), never another site, `//host` or one of the server's addresses.
 */
export const safeNext = (next: unknown) =>
  typeof next === "string" &&
  next.length <= 512 &&
  /^\/(?:[\w-]+\/)*[\w-]*$/.test(next) &&
  !SERVER_PATH.test(next)
    ? next
    : SCREENS.home;

/** Calls one Better Auth address as the browser would, with its cookies. */
export function authCaller(auth: Auth, publicUrl: string) {
  const origin = new URL(publicUrl).origin;
  return async (req: IncomingMessage, path: string, body: Record<string, unknown>) => {
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json",
      origin,
    });
    if (req.headers.cookie) headers.set("cookie", req.headers.cookie);
    const agent = req.headers["user-agent"];
    if (typeof agent === "string") headers.set("user-agent", agent);
    // Better Auth's sign-in limits count per visitor address (client-ip.ts).
    setClientIpHeader(headers, req);
    const response = await auth.handler(
      new Request(`${publicUrl}${AUTH_PATH}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      ok: response.ok,
      status: response.status,
      json,
      cookies: response.headers.getSetCookie(),
      error: String(json.message ?? json.error_description ?? json.error ?? "That didn't work"),
    };
  };
}

/**
 * Why a change from another address is refused, with the address this server
 * expects and the setting that names it: opening Pragnatics at any address
 * other than PRAGNATICS_PUBLIC_URL (another host name, port, http or https) fails
 * here first.
 */
export function wrongAddress(req: IncomingMessage, expected: string) {
  const seen = req.headers.origin;
  if (typeof seen !== "string" || !seen || seen === "null")
    return `Send this from Pragnatics' own sign-in page at ${expected}.`;
  return `This Pragnatics server expects to be opened at ${expected}, but this page is at ${seen.slice(0, 200)}. Open ${expected} instead, or set PRAGNATICS_PUBLIC_URL to the address people use (with http:// or https:// and the port) and restart the server.`;
}

/** Too many password tries: answered with 429. */
export class TooManyTries extends Error {
  constructor() {
    super("Too many tries. Wait a minute and try again.");
  }
}

/**
 * Changes the signed-in person's own password (changeOwnPassword in
 * packages/auth): the current one is checked, every other session ends and
 * this browser stays signed in, and a starting password is cleared, all
 * under the account's lock. At most 5 tries a minute per account, as Better
 * Auth's own /change-password allowed.
 */
export function passwordChanger(db: Database, auth: Auth) {
  const tries = new RateLimiter(5, 60_000);
  return async (caller: Caller, input: { currentPassword: string; newPassword: string | null }) => {
    if (caller.via !== "session" || !caller.credentialId)
      throw new Forbidden("Sign in to change your password");
    if (!tries.allow(caller.userId)) throw new TooManyTries();
    await changeOwnPassword(db, auth, caller, { ...input, sessionId: caller.credentialId });
  };
}

/**
 * Where an AI app's OAuth sign-in goes on once the person has signed in (and
 * changed a starting password): the app's authorize address again, from the
 * signed query (without its signature parts). Better Auth then shows the
 * approve page, or sends the person back to the app with a code if it is
 * already approved. The sign-in that just happened answers the app's
 * `prompt=login` and `max_age`, so they are left out, as Better Auth's own
 * sign-in does; otherwise authorize would ask to sign in again. Null if the
 * query is not Better Auth's, or has expired.
 */
export async function oauthContinuation(auth: Auth, oauthQuery: string | undefined) {
  if (!oauthQuery || !(await verifyOAuthQueryParams(oauthQuery, (await auth.$context).secret)))
    return null;
  const params = new URLSearchParams(oauthQuery);
  for (const k of ["sig", "exp", "ba_param", "ba_iat", "ba_pl", "max_age"]) params.delete(k);
  const prompt = (params.get("prompt") ?? "").split(" ").filter((p) => p && p !== "login");
  if (prompt.length) params.set("prompt", prompt.join(" "));
  else params.delete("prompt");
  return `${AUTHORIZE_PATH}?${params}`;
}

/** The OAuth authorize address. The app screens may send people on to it (apps/web lib/auth.ts). */
export const AUTHORIZE_PATH = `${AUTH_PATH}/oauth2/authorize`;

/** A refused request, answered with its status and message. */
class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** An answer: status, JSON value, and the session cookies to set. */
type Answer = { status: number; value: unknown; cookies?: string[] };

/** True for the addresses this handler answers. */
export const isSignInApiPath = (path: string) => path === "/api/sign-in" || path === "/api/setup";

export function createSignInApi(options: { db: Database; auth: Auth; publicUrl: string }) {
  const { db, auth, publicUrl } = options;
  const origin = new URL(publicUrl).origin;
  const callAuth = authCaller(auth, publicUrl);

  /** The body of a change: from Pragnatics' own pages, as a JSON object of text fields. */
  const body = async (req: IncomingMessage) => {
    if (req.headers.origin !== origin) throw new Refused(403, wrongAddress(req, origin));
    if (!(req.headers["content-type"] ?? "").startsWith("application/json"))
      throw new Refused(415, "Send JSON.");
    let parsed: unknown;
    try {
      parsed = JSON.parse((await readRaw(req)).toString("utf8") || "{}");
    } catch {
      throw new Refused(400, "Send a JSON object.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Refused(400, "Send a JSON object.");
    const b = parsed as Record<string, unknown>;
    return (name: string) => (typeof b[name] === "string" ? (b[name] as string) : "");
  };

  /** GET: whether Pragnatics still needs its first account. POST: makes it. */
  const setup = async (req: IncomingMessage): Promise<Answer> => {
    const needed = (await setupCode(db)) !== null;
    if (req.method === "GET") return { status: 200, value: { needed } };
    const field = await body(req);
    if (!needed) throw new Refused(409, "This Pragnatics server already has its first admin.");
    const email = field("email");
    const password = field("password");
    try {
      await setupFirstAdmin(db, auth, {
        code: field("code"),
        name: field("name"),
        email,
        password,
      });
    } catch (error) {
      throw new Refused(400, (error as Error).message);
    }
    const signedIn = await callAuth(req, "/sign-in/email", { email, password });
    return { status: 200, value: { redirect: SCREENS.home }, cookies: signedIn.cookies };
  };

  /**
   * Email and password; in an AI app's OAuth sign-in, with the signed query
   * it came with. Better Auth always signs in without that query, so it never
   * goes on to the app's approval or code in the same call: the sign-in is
   * first checked under the account's lock (confirmSignIn), and only then is
   * the browser sent on to the app's authorize address, which issues the code
   * for a session that passed the check.
   */
  const signIn = async (req: IncomingMessage): Promise<Answer> => {
    const field = await body(req);
    const email = field("email").trim();
    const password = field("password");
    const oauthQuery = signedOAuthQuery(new URLSearchParams(field("oauthQuery")));
    const result = await callAuth(req, "/sign-in/email", { email, password });
    if (!result.ok)
      throw result.status === 429
        ? new Refused(429, "Too many tries. Wait a minute and try again.")
        : new Refused(401, "Wrong email or password.");
    const user = result.json.user as { id?: unknown } | undefined;
    const confirmed =
      typeof user?.id === "string" && typeof result.json.token === "string"
        ? await confirmSignIn(db, auth, {
            userId: user.id,
            sessionToken: result.json.token,
            password,
          })
        : null;
    // The password changed while Better Auth signed in: its session is gone,
    // and its cookie is never sent.
    if (!confirmed) throw new Refused(401, "Wrong email or password.");
    // The AI app's sign-in goes on at its authorize address, or the next stop.
    const then = (await oauthContinuation(auth, oauthQuery)) ?? safeNext(field("next"));
    // A starting password is changed first.
    const redirect = confirmed.mustChangePassword
      ? `${SCREENS.changePassword}?next=${encodeURIComponent(then)}`
      : then;
    return { status: 200, value: { redirect }, cookies: result.cookies };
  };

  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const path = url.pathname;
    const send = (status: number, value: unknown, cookies: string[] = []) => {
      if (cookies.length) res.setHeader("set-cookie", cookies);
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(value));
    };
    const methods = path === "/api/setup" ? ["GET", "POST"] : ["POST"];
    if (!methods.includes(req.method ?? "")) {
      res.setHeader("allow", methods.join(", "));
      return send(405, { error: `Use ${methods.join(" or ")} for ${path}` });
    }
    try {
      const answer = path === "/api/setup" ? await setup(req) : await signIn(req);
      return send(answer.status, answer.value, answer.cookies);
    } catch (error) {
      if (error instanceof Refused) return send(error.status, { error: error.message });
      if (error instanceof Forbidden) return send(403, { error: error.message });
      if (error instanceof TooLarge) return send(413, { error: error.message });
      throw error;
    }
  };
}
