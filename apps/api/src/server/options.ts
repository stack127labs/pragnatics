// The options createApi takes, including the ones for Pragnatics' own tag.

import type { Auth } from "@pragnatics/auth";
import type { GoogleOAuthClient } from "@pragnatics/connectors";
import type { GeoStatus, TagCollector } from "@pragnatics/core";
import type { SitemapReadsOptions } from "@pragnatics/site-reader";
import type { SetupClients } from "@pragnatics/sync";
import type { TrustProxy } from "../client-ip.ts";
import type { PageCheckerOptions } from "../page-check.ts";
import type { TagScript } from "../tag.ts";
import type { TagCheckerOptions } from "../tag-check.ts";

/** Pragnatics' own tag: where its script and hits go, and what serves them (tag.ts). */
export interface TagOptions {
  /** Writes kept hits. Default: one made and started here. */
  collector?: TagCollector;
  /** PRAGNATICS_SCRIPT_PATH. Default /p.js. */
  scriptPath?: string;
  /** PRAGNATICS_COLLECT_PATH. Default /api/p. */
  collectPath?: string;
  /** The script file. Default: loadTagScript (tag-script.ts). */
  script?: () => TagScript | null | Promise<TagScript | null>;
  /** The location database's status. Default: none. */
  geo?: () => GeoStatus;
  /** Hits per address per window. Default TAG_RATE. */
  rate?: { max: number; windowMs: number };
  /** The tag check (tag-check.ts). Tests route its pages to local servers. */
  check?: TagCheckerOptions;
}

export interface ApiOptions {
  auth: Auth;
  /** Where people and apps reach Pragnatics, for example https://analytics.example.com. */
  publicUrl: string;
  /** Where the MCP fetches the token signing keys. Default: this server's public address. */
  jwksUrl?: string;
  /**
   * Which proxy's forwarded header names the visitor (PRAGNATICS_TRUST_PROXY,
   * client-ip.ts). Default: none, the connection's own address.
   */
  trustProxy?: TrustProxy;
  log?: (message: string) => void;
  /** The built dashboard app (apps/web/dist), served under /app. Default: that folder. */
  webDist?: string;
  /** Encrypts the connector keys people add. Default: PRAGNATICS_SECRET_KEY. */
  secretKey?: string;
  /** The services connector setup calls. Tests point them at local servers. */
  setupClients?: SetupClients;
  /** The running build (GET /api/version). Default: buildVersion() in @pragnatics/core. */
  version?: string;
  /**
   * The self-hoster's Google OAuth client, for AdSense's "Sign in with Google".
   * Default: PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID and PRAGNATICS_GOOGLE_OAUTH_CLIENT_SECRET.
   */
  googleOAuth?: GoogleOAuthClient | null;
  /** Google's token address. Only tests change it. */
  googleTokenUrl?: string;
  /**
   * Reading sitemap rules' files on demand (previews, rules just saved).
   * Tests (and local testing, PRAGNATICS_SITE_READER_ORIGIN) point it at a local site.
   */
  siteReader?: SitemapReadsOptions;
  /** Pragnatics' own tag (tag.ts). */
  tag?: TagOptions;
  /** The page report's live check (page-check.ts). Tests route its pages to local servers. */
  pageCheck?: PageCheckerOptions;
}
