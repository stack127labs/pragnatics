// The ad networks Pragnatics reads, in one place: each network's facts, its
// settings and its client. A new network adds one client
// and one entry here; the sync, the answers, the API and the MCP need no change.

import { PragnaticsError } from "@pragnatics/core";
import {
  ADSENSE_INFO,
  AdsenseClient,
  adsenseConfig,
  adsenseRefreshToken,
} from "../adsense/client.ts";
import { EZOIC_INFO, EzoicClient, ezoicApiKey, ezoicConfig } from "../ezoic/client.ts";
import {
  FREESTAR_INFO,
  FreestarClient,
  freestarConfig,
  freestarToken,
} from "../freestar/client.ts";
import { GAM_INFO, GamClient, gamConfig, gamKey } from "../gam/client.ts";
import { type GoogleOAuthClient, googleOAuthClient, NO_OAUTH_CLIENT } from "../google/oauth.ts";
import {
  MEDIAVINE_INFO,
  MediavineClient,
  mediavineConfig,
  mediavineToken,
} from "../mediavine/client.ts";
import { MGID_INFO, MgidClient, mgidConfig, mgidCredentials } from "../mgid/client.ts";
import {
  RAPTIVE_INFO,
  RaptiveClient,
  raptiveConfig,
  raptiveCredentials,
} from "../raptive/client.ts";
import { SOVRN_INFO, SovrnClient, sovrnConfig, sovrnCredentials } from "../sovrn/client.ts";
import {
  AD_TYPES,
  type AdClient,
  type AdNetworkInfo,
  type AdType,
  type ReportLock,
} from "./types.ts";

export const AD_NETWORKS: Record<AdType, AdNetworkInfo> = {
  adsense: ADSENSE_INFO,
  mediavine: MEDIAVINE_INFO,
  ezoic: EZOIC_INFO,
  raptive: RAPTIVE_INFO,
  gam: GAM_INFO,
  mgid: MGID_INFO,
  sovrn: SOVRN_INFO,
  freestar: FREESTAR_INFO,
};

/**
 * When a day's revenue stops changing, so the sync stops reading it again
 * (packages/sync/src/ads.ts). Every network's last 3 days are read again in
 * full (totals and pages) every day. After that, a day's totals are read
 * again each day until:
 * - `flag`: the network marks the day final in its rows (Mediavine's
 *   `finalized`), or the month-close margin passes, whichever comes first;
 * - `monthClose`: `marginDays` days after the end of the day's month. For
 *   networks that adjust revenue when the month closes (invalid traffic,
 *   ad-server reconciliation) and don't say when a day is final.
 * Not verified against live accounts (tested with fakes only): the margins
 * follow each network's payment docs, where the month's earnings are fixed
 * before payment (AdSense around the 3rd to 7th of the next month, Ad Manager
 * and the others within the next month).
 */
export type AdFinal = { by: "flag" | "monthClose"; marginDays: number };

export const AD_FINAL: Record<AdType, AdFinal> = {
  adsense: { by: "monthClose", marginDays: 45 },
  mediavine: { by: "flag", marginDays: 45 },
  ezoic: { by: "monthClose", marginDays: 45 },
  raptive: { by: "monthClose", marginDays: 45 },
  gam: { by: "monthClose", marginDays: 45 },
  mgid: { by: "monthClose", marginDays: 45 },
  sovrn: { by: "monthClose", marginDays: 45 },
  freestar: { by: "monthClose", marginDays: 45 },
};

export const isAdType = (type: string): type is AdType =>
  (AD_TYPES as readonly string[]).includes(type);

/** The settings every ad connector has, read and checked for its network. */
export interface AdSettings {
  /** The network's ID of what is read (AdSense: pub-…, else the site or domain ID). */
  id: string;
  /** The site's domain, for labels. */
  domain: string | null;
  /** The zone of the network's days, or null when the network does not say. */
  timeZone: string | null;
  pageLimit: number;
}

/** Checks a stored config for its network. Throws a clear error. */
export function adSettings(type: AdType, config: Record<string, unknown>): AdSettings {
  switch (type) {
    case "adsense": {
      const c = adsenseConfig(config);
      return { id: c.accountId, domain: c.domain, timeZone: c.timeZone, pageLimit: c.pageLimit };
    }
    case "mediavine": {
      const c = mediavineConfig(config);
      return {
        id: c.siteId,
        domain: c.domain,
        timeZone: AD_NETWORKS.mediavine.timeZone,
        pageLimit: c.pageLimit,
      };
    }
    case "ezoic": {
      const c = ezoicConfig(config);
      return {
        id: c.domainId,
        domain: c.domain,
        timeZone: AD_NETWORKS.ezoic.timeZone,
        pageLimit: c.pageLimit,
      };
    }
    case "raptive": {
      const c = raptiveConfig(config);
      return { id: c.siteId, domain: c.domain, timeZone: null, pageLimit: c.pageLimit };
    }
    case "gam": {
      const c = gamConfig(config);
      return { id: c.networkCode, domain: c.domain, timeZone: c.timeZone, pageLimit: c.pageLimit };
    }
    case "mgid": {
      const c = mgidConfig(config);
      return {
        id: c.siteId,
        domain: c.domain,
        timeZone: MGID_INFO.timeZone,
        pageLimit: c.pageLimit,
      };
    }
    case "sovrn": {
      const c = sovrnConfig(config);
      return {
        id: c.siteId,
        domain: c.domain,
        timeZone: SOVRN_INFO.timeZone,
        pageLimit: c.pageLimit,
      };
    }
    case "freestar": {
      const c = freestarConfig(config);
      return {
        id: c.siteId,
        domain: c.domain,
        timeZone: FREESTAR_INFO.timeZone,
        pageLimit: c.pageLimit,
      };
    }
  }
}

/**
 * The ID of what a stored config reads, as the network's site list gives it
 * (AdSense `pub-…` or `pub-…/siteId`, Ad Manager the network code, else the
 * site or domain ID). Never throws: for labels and key checks.
 */
export function adSiteId(type: string, config: Record<string, unknown>): string {
  if (type === "adsense") return [config.accountId, config.siteId].filter(Boolean).join("/");
  if (type === "gam") return String(config.networkCode ?? "");
  return String(config.siteId ?? config.domainId ?? "");
}

/** Where clients call; tests point them at local servers. */
export interface AdClientOptions {
  baseUrl?: string;
  /** Google's token address (AdSense, Ad Manager). */
  tokenUrl?: string;
  /** The self-hoster's Google OAuth client (AdSense). Default: the environment. */
  oauth?: GoogleOAuthClient | null;
  spacingMs?: number;
  timeoutMs?: number;
  /** Wait while a report runs (Ad Manager) or a query is still running (Freestar). Tests set it low. */
  pollMs?: number;
  /** Ad Manager: the connector's ID, which names its hidden report (needed to read days). */
  reportKey?: string;
  /** Ad Manager: lets one caller at a time change and run the connector's report. */
  lockReport?: ReportLock;
  /**
   * Optional metric groups the network refused for this connector
   * (`AdClient.metricGroups` names): not asked (the sync keeps them per
   * connector, until the catalog version changes).
   */
  skipMetricGroups?: readonly string[];
}

/**
 * A network's client from the connector's stored config and decrypted secret.
 * `config` may be null for setup calls that only list sites.
 */
export function createAdClient(
  type: AdType,
  config: Record<string, unknown> | null,
  secret: string | null,
  options: AdClientOptions = {},
): AdClient {
  const common = {
    baseUrl: options.baseUrl,
    spacingMs: options.spacingMs,
    timeoutMs: options.timeoutMs,
    skipMetricGroups: options.skipMetricGroups,
  };
  switch (type) {
    case "adsense": {
      const oauth = options.oauth === undefined ? googleOAuthClient() : options.oauth;
      if (!oauth) throw new PragnaticsError(NO_OAUTH_CLIENT);
      return new AdsenseClient({
        ...common,
        oauth,
        refreshToken: adsenseRefreshToken(secret),
        tokenUrl: options.tokenUrl,
        config: config ? adsenseConfig(config) : undefined,
      });
    }
    case "mediavine":
      return new MediavineClient({
        ...common,
        token: mediavineToken(secret),
        siteId: config ? mediavineConfig(config).siteId : undefined,
      });
    case "ezoic":
      return new EzoicClient({
        ...common,
        apiKey: ezoicApiKey(secret),
        domainId: config ? ezoicConfig(config).domainId : undefined,
      });
    case "raptive":
      return new RaptiveClient({
        ...common,
        ...raptiveCredentials(secret),
        siteId: config ? raptiveConfig(config).siteId : undefined,
      });
    case "gam":
      return new GamClient({
        ...common,
        key: gamKey(secret),
        tokenUrl: options.tokenUrl,
        networkCode: config ? gamConfig(config).networkCode : undefined,
        pollMs: options.pollMs,
        reportKey: options.reportKey,
        lockReport: options.lockReport,
      });
    case "mgid":
      return new MgidClient({
        ...common,
        ...mgidCredentials(secret),
        ...(config
          ? { siteId: mgidConfig(config).siteId, currency: mgidConfig(config).currency }
          : {}),
      });
    case "sovrn":
      return new SovrnClient({
        ...common,
        ...sovrnCredentials(secret),
        siteId: config ? sovrnConfig(config).siteId : undefined,
      });
    case "freestar":
      return new FreestarClient({
        ...common,
        token: freestarToken(secret),
        ...(config
          ? { siteId: freestarConfig(config).siteId, currency: freestarConfig(config).currency }
          : {}),
        continueWaitMs: options.pollMs,
      });
  }
}
