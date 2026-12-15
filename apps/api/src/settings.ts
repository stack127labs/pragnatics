// The server's own settings, read once at start (apps/api/src/index.ts).
// Every one is documented in .env.example and docs/self-host.md.

import { isIP } from "node:net";
import { parseTrustProxy, type TrustProxy } from "./client-ip.ts";

export interface ServerSettings {
  /** PRAGNATICS_API_PORT, default 3100. */
  port: number;
  /** PRAGNATICS_API_HOST, default 127.0.0.1 (this machine only). */
  host: string;
  /** PRAGNATICS_PUBLIC_URL without a trailing slash, default http://127.0.0.1:PORT. */
  publicUrl: string;
  /** False when PRAGNATICS_PUBLIC_URL is not set, so the default is used. */
  publicUrlSet: boolean;
  /** PRAGNATICS_TRUST_PROXY, default none. */
  trustProxy: TrustProxy;
  /** Where this server reaches itself, for the MCP's token signing keys. */
  localUrl: string;
  /** PRAGNATICS_SCRIPT_PATH, default /p.js: where the tag's script is served. */
  scriptPath: string;
  /** PRAGNATICS_COLLECT_PATH, default /api/p: where the tag sends hits. */
  collectPath: string;
}

/** The tag's addresses when not set. Neutral names, so they say little about what they are. */
export const DEFAULT_SCRIPT_PATH = "/p.js";
export const DEFAULT_COLLECT_PATH = "/api/p";

/** Addresses the server answers itself: the tag's can't be one of them (or under one). */
const RESERVED = [
  "/mcp",
  "/.well-known",
  "/api/auth",
  "/api/health",
  "/api/sign-in",
  "/api/setup",
  "/assets",
  "/sign-out",
  "/sign-in",
  "/setup",
  "/change-password",
  // The dashboard's own pages (apps/web/src/router.tsx): a tag address there would hide them.
  "/p",
  "/new",
  "/account",
  "/components",
  "/approve",
];

/**
 * A tag address (PRAGNATICS_SCRIPT_PATH or PRAGNATICS_COLLECT_PATH): a path starting
 * with /, of letters, digits and - . _ ~ /, at most 100 characters, not one
 * of the server's own addresses. A wrong value stops the server with a clear message.
 */
export function tagPath(name: string, value: string | undefined, fallback: string): string {
  const path = (value ?? "").trim() || fallback;
  const problem = !/^\/[A-Za-z0-9._~\-/]{1,99}$/.test(path)
    ? "a path like /p.js: / then letters, digits, - . _ ~ or /, at most 100 characters"
    : path.split("/").some((part, i) => i > 0 && (part === "" || part === "." || part === ".."))
      ? "a path without empty, . or .. parts (no // and no / at the end)"
      : RESERVED.some((r) => path === r || path.startsWith(`${r}/`))
        ? `not one of the server's own addresses (${RESERVED.join(", ")})`
        : null;
  if (problem) throw new Error(`${name} must be ${problem}, not "${path}".`);
  return path;
}

/**
 * Where the server reaches itself: the address it listens on, or this
 * machine's loopback when it listens on every address (0.0.0.0 or ::).
 * Calling 127.0.0.1 when the server listens only on a LAN or Tailscale
 * address would fail.
 */
export function localUrl(host: string, port: number) {
  const h = host.trim().replace(/^\[(.*)\]$/, "$1");
  const target = h === "" || h === "0.0.0.0" ? "127.0.0.1" : h === "::" ? "::1" : h;
  return `http://${isIP(target) === 6 ? `[${target}]` : target}:${port}`;
}

export function readServerSettings(env: Record<string, string | undefined>): ServerSettings {
  const portText = (env.PRAGNATICS_API_PORT ?? "").trim() || "3100";
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535)
    throw new Error(
      `PRAGNATICS_API_PORT must be a port number from 1 to 65535, not "${portText}".`,
    );
  const host = (env.PRAGNATICS_API_HOST ?? "").trim() || "127.0.0.1";
  const given = (env.PRAGNATICS_PUBLIC_URL ?? "").trim();
  const publicUrl = (given || `http://127.0.0.1:${port}`).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(publicUrl);
  } catch {
    throw new Error(
      `PRAGNATICS_PUBLIC_URL must be the full address people open, like https://analytics.example.com or http://192.168.1.20:${port}, not "${given}".`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    throw new Error(`PRAGNATICS_PUBLIC_URL must start with http:// or https://, not "${given}".`);
  if (parsed.pathname !== "/" || parsed.search || parsed.hash)
    throw new Error(
      `PRAGNATICS_PUBLIC_URL must be an address without a path, like ${parsed.origin}, not "${given}". Pragnatics can't run under a sub-path.`,
    );
  const scriptPath = tagPath(
    "PRAGNATICS_SCRIPT_PATH",
    env.PRAGNATICS_SCRIPT_PATH,
    DEFAULT_SCRIPT_PATH,
  );
  const collectPath = tagPath(
    "PRAGNATICS_COLLECT_PATH",
    env.PRAGNATICS_COLLECT_PATH,
    DEFAULT_COLLECT_PATH,
  );
  if (scriptPath === collectPath)
    throw new Error(
      `PRAGNATICS_SCRIPT_PATH and PRAGNATICS_COLLECT_PATH must differ (both are "${scriptPath}").`,
    );
  return {
    port,
    host,
    scriptPath,
    collectPath,
    publicUrl: parsed.origin,
    publicUrlSet: given !== "",
    trustProxy: parseTrustProxy(env.PRAGNATICS_TRUST_PROXY),
    localUrl: localUrl(host, port),
  };
}
