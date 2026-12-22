// What a route handler is, the request errors answered as 400, 404 and 401, and the addresses allowed from outside and before a password change.

import type { IncomingMessage } from "node:http";
import type { Caller } from "@pragnatics/auth";

/** A mistake in the request: answered with 400 and its message. */
export class BadRequest extends Error {}
export class NotFound extends Error {}
export class Unauthorized extends Error {}

export type Handler = (ctx: {
  caller: Caller;
  params: Record<string, string>;
  query: URLSearchParams;
  body: () => Promise<Record<string, unknown>>;
  req: IncomingMessage;
}) => Promise<unknown>;

/** Routes an account with a starting password may use before changing it. */
export const BEFORE_PASSWORD_CHANGE = new Set([
  "GET /api/me",
  "POST /api/account/password",
  // Answers where to change the password first, so the app's sign-in goes on after.
  "GET /api/approve",
]);

/**
 * Better Auth addresses that are reachable from outside. Everything else it
 * offers stays internal: open sign-up, email sign-in (the app's screens use
 * POST /api/sign-in, which checks for a starting password first), its own
 * key and client admin routes, and password changes (Pragnatics' own, under the
 * account's lock: changeOwnPassword in packages/auth).
 */
export const AUTH_ROUTES = new Set([
  "/sign-out",
  "/get-session",
  "/list-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/jwks",
  "/oauth2/authorize",
  "/oauth2/token",
  "/oauth2/register",
  "/oauth2/consent",
  "/oauth2/continue",
  "/oauth2/revoke",
  "/.well-known/oauth-authorization-server",
]);

/**
 * Of those, the ones a session with a starting password may use: signing
 * out, who is signed in, and the ones that don't act for the signed-in
 * person (keys for checking tokens, an app's own registration, token and
 * revoke calls). Approving an app (authorize, consent, continue) and the
 * session lists wait until the password is changed.
 */
export const AUTH_ROUTES_BEFORE_PASSWORD_CHANGE = new Set([
  "/sign-out",
  "/get-session",
  "/jwks",
  "/oauth2/token",
  "/oauth2/register",
  "/oauth2/revoke",
]);
