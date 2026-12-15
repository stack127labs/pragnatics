// Better Auth, set up for Pragnatics: email and password accounts, sessions, API
// keys, and the OAuth 2.1 provider that AI apps use to reach the MCP. Its
// tables live in Pragnatics' own Postgres (packages/db/src/auth-schema.ts).

import { apiKey } from "@better-auth/api-key";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { type Database, schema } from "@pragnatics/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt } from "better-auth/plugins";

export interface AuthOptions {
  db: Database;
  /** Signs sessions and tokens. Random, at least 32 characters. */
  secret: string;
  /** Where people and apps reach Pragnatics, for example https://analytics.example.com. */
  publicUrl: string;
}

/** API keys start with this, so they are easy to spot (and to tell from OAuth tokens). */
export const KEY_PREFIX = "prg_";
/** The only OAuth scope Pragnatics gives: reading stats through the MCP. */
export const READ_SCOPE = "pragnatics:read";
export const AUTH_PATH = "/api/auth";
/**
 * Better Auth's OAuth login and consent pages: the dashboard app's sign-in
 * screen (at the root of the address) and the server's approve page.
 */
export const PAGES = {
  signIn: "/sign-in",
  approve: "/approve",
} as const;

/** Password length, as Better Auth checks it on sign-up and password changes. */
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;

/**
 * The visitor's address, on every request the server passes to Better Auth.
 * The server sets it from the connection and the trusted proxy setting
 * (apps/api/src/client-ip.ts) and drops any value a visitor sent.
 */
export const CLIENT_IP_HEADER = "x-pragnatics-client-ip";

/** The MCP address, which OAuth tokens are bound to (RFC 8707). */
export const mcpResource = (publicUrl: string) => `${publicUrl.replace(/\/$/, "")}/mcp`;

const isLoopback = (hostname: string) =>
  hostname === "localhost" ||
  hostname === "[::1]" ||
  /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);

/**
 * Can AI apps sign in (OAuth) at this address? OAuth for MCP needs HTTPS,
 * except on this machine (localhost, 127.x, ::1) for local testing. On a plain
 * http address like http://192.168.1.5:3100 the rest of Pragnatics works, and
 * AI apps connect with an MCP key instead.
 */
export function aiSignInAllowed(publicUrl: string) {
  try {
    const url = new URL(publicUrl);
    return url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname));
  } catch {
    return false;
  }
}

/** Why AI app sign-in is off, for the server log, the MCP's answer and the app. */
export const AI_SIGN_IN_NEEDS_HTTPS =
  "AI app sign-in needs HTTPS. Put Pragnatics behind HTTPS (docs/self-host.md) to use it, or connect the app with an MCP key.";

export function createAuth(options: AuthOptions) {
  if (!options.secret || options.secret.length < 32)
    throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
  const publicUrl = options.publicUrl.replace(/\/$/, "");
  const secure = publicUrl.startsWith("https://");
  // Without HTTPS, no OAuth for AI apps (aiSignInAllowed): MCP keys still work.
  const oauthPlugins = aiSignInAllowed(publicUrl)
    ? [
        mcp({
          loginPage: PAGES.signIn,
          consentPage: PAGES.approve,
          resource: mcpResource(publicUrl),
          scopes: [READ_SCOPE, "offline_access"],
          clientRegistrationDefaultScopes: [READ_SCOPE, "offline_access"],
          // Some apps still register themselves (RFC 7591); rate limited above.
          allowDynamicClientRegistration: true,
          allowUnauthenticatedClientRegistration: true,
          // Tools like Claude Code register a localhost callback without saying they are native apps.
          clientRegistrationDefaultApplicationType: "infer",
          grantTypes: ["authorization_code", "refresh_token"],
          accessTokenExpiresIn: 60 * 60,
          refreshTokenExpiresIn: 60 * 60 * 24 * 30,
        }),
        cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
      ]
    : [];
  return betterAuth({
    appName: "Pragnatics",
    baseURL: publicUrl,
    basePath: AUTH_PATH,
    secret: options.secret,
    trustedOrigins: [publicUrl],
    database: drizzleAdapter(options.db, { provider: "pg", schema }),
    user: {
      modelName: "users",
      additionalFields: {
        isAdmin: { type: "boolean", defaultValue: false, input: false, required: false },
        mustChangePassword: {
          type: "boolean",
          defaultValue: false,
          input: false,
          required: false,
        },
      },
    },
    session: { modelName: "sessions", expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    account: { modelName: "accounts" },
    verification: { modelName: "verifications" },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: PASSWORD_MIN,
      maxPasswordLength: PASSWORD_MAX,
      autoSignIn: true,
      // No reset links: an admin sets a new starting password (people.ts).
    },
    advanced: {
      database: { generateId: "uuid" },
      useSecureCookies: secure,
      cookiePrefix: "pragnatics",
      defaultCookieAttributes: { sameSite: "lax", httpOnly: true, secure },
      // The server works out the visitor's address (PRAGNATICS_TRUST_PROXY) and
      // passes it in this header only; forwarded headers are never read here.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/oauth2/register": { window: 3600, max: 10 },
        "/oauth2/token": { window: 60, max: 30 },
      },
    },
    plugins: [
      jwt(),
      apiKey({
        defaultPrefix: KEY_PREFIX,
        enableMetadata: true,
        requireName: true,
        maximumNameLength: 100,
        // Per key: 600 requests a minute.
        rateLimit: { enabled: true, timeWindow: 60_000, maxRequests: 600 },
        keyExpiration: { defaultExpiresIn: null, minExpiresIn: 1, maxExpiresIn: 3650 },
      }),
      ...oauthPlugins,
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
