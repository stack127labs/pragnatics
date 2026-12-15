// Calls for the sign-in screens (routes/auth): the API's small JSON endpoints
// for sign in and first-account setup (apps/api/src/sign-in.ts). Unlike api(),
// a 401 here is an answer (wrong password), not a reason to go to sign-in.

import { ApiError } from "./api.ts";

/** Pragnatics' password rule (packages/auth, Better Auth's settings). */
export const PASSWORD = { min: 10, max: 200 } as const;

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    credentials: "same-origin",
    headers: {
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => null)) as { error?: string } | null;
  if (!response.ok)
    throw new ApiError(
      response.status,
      json?.error ??
        (response.status >= 500
          ? "The server could not answer. Try again in a minute."
          : response.statusText),
    );
  return json as T;
}

export const authGet = <T>(path: string) => call<T>("GET", path);
export const authPost = <T>(path: string, body: Record<string, string>) =>
  call<T>("POST", path, body);

/** Where to go after a sign-in screen is done. */
export interface Redirect {
  redirect: string;
}

/**
 * Goes to the next stop with a full page load: the session changed, and the
 * next stop may be a server page (the AI app approve page, the account page)
 * or another site (the AI app itself).
 */
export const go = (to: string) => window.location.assign(to);

// The query as the browser first loaded it. An AI app's sign-in comes with a
// signed query that must reach the server unchanged, so it is kept before the
// router tidies the address.
const first = { path: window.location.pathname, search: window.location.search };

/** The page's query, exactly as it arrived. */
export const rawSearch = () =>
  window.location.pathname === first.path ? first.search : window.location.search;

/** Sets the browser tab's title for a screen. */
export const screenTitle = (title: string) => `${title} · Pragnatics`;

/** The server's own addresses (apps/api); every other path is one of the app's screens. */
const SERVER_PATH = /^\/(api|mcp|sign-out|\.well-known)(\/|$)/;

/**
 * A next stop that is one of Pragnatics' own screens: the app (any path on this
 * site that is not the server's), the AI app approve page, or the OAuth
 * authorize address (an AI app's sign-in going on after a starting password
 * is changed). Anything else (another site, `//host`, other server paths)
 * gives the app's home.
 */
export function safeNext(next: string | undefined | null): string {
  if (
    !next?.startsWith("/") ||
    next.startsWith("//") ||
    next.includes("\\") ||
    next.includes("/..") ||
    // Browsers drop tabs and newlines from addresses, so "/\n/evil.example"
    // would become "//evil.example": refuse every control character.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point.
    /[\u0000-\u001f\u007f]/.test(next)
  )
    return "/";
  // Checked once more as the browser will read it: still this site.
  const url = new URL(next, window.location.origin);
  if (url.origin !== window.location.origin) return "/";
  const path = url.pathname;
  if (path === "/api/auth/oauth2/authorize") return next;
  if (SERVER_PATH.test(path)) return "/";
  return next;
}

/**
 * Signs out this browser (Better Auth's POST /api/auth/sign-out, which ends
 * the session and clears its cookie), then opens the sign-in screen with a
 * full page load, so nothing from the session stays in memory.
 */
export async function signOut(): Promise<void> {
  const response = await fetch("/api/auth/sign-out", {
    method: "POST",
    credentials: "same-origin",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: "{}",
  });
  // Already signed out (401) is fine: go to sign-in either way.
  if (!response.ok && response.status !== 401)
    throw new ApiError(response.status, "Could not sign out. Try again.");
  go("/sign-in");
}
