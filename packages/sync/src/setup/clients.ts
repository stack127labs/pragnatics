// The service clients setup uses (tests point them at local servers), with setup's shorter timeout.
import {
  type AdClient,
  type AdType,
  BingClient,
  createAdClient,
  Ga4Client,
  GithubClient,
  GscClient,
  type ReportLock,
  type ServiceAccountKey,
  type UmamiAuth,
  UmamiClient,
} from "@pragnatics/connectors";
import { reportLock } from "../report-lock.ts";
import type { Db } from "./problems.ts";

/** The service clients setup uses. Tests point them at local servers. */
export interface SetupClients {
  github(token: string | null): GithubClient;
  gsc(key: ServiceAccountKey): GscClient;
  ga4(key: ServiceAccountKey): Ga4Client;
  bing(apiKey: string): BingClient;
  /**
   * `publicOnly`: connect only to a public address, checked when each
   * connection is made (an address given by someone who isn't an admin).
   */
  umami(baseUrl: string, auth: UmamiAuth, options?: { publicOnly?: boolean }): UmamiClient;
  /**
   * How the API looks up an address a manager gives (assertPublicUmami).
   * Left out: the system's DNS and the site reader's private-address list.
   */
  addressLookup?: AddressLookup;
  /**
   * An ad network's client from the key (as stored) and, for reports, the
   * connector's settings and (Ad Manager) its report: the connector's ID and
   * the lock its report is used under.
   */
  ads(
    type: AdType,
    secret: string,
    config: Record<string, unknown> | null,
    report?: AdReport,
  ): AdClient;
}

/** Ad Manager: which hidden report a connector uses, and its lock. */
export interface AdReport {
  reportKey: string;
  lockReport: ReportLock;
}

/** Setup waits less than a sync for an answer: a person is waiting. */
const SETUP_TIMEOUT_MS = 20_000;

export const serviceClients: SetupClients = {
  github: (token) => new GithubClient({ token, timeoutMs: SETUP_TIMEOUT_MS }),
  gsc: (key) => new GscClient({ key, timeoutMs: SETUP_TIMEOUT_MS }),
  ga4: (key) => new Ga4Client({ key, timeoutMs: SETUP_TIMEOUT_MS }),
  bing: (apiKey) => new BingClient({ apiKey, timeoutMs: SETUP_TIMEOUT_MS }),
  umami: (baseUrl, auth, options) =>
    new UmamiClient({
      baseUrl,
      auth,
      timeoutMs: SETUP_TIMEOUT_MS,
      publicOnly: options?.publicOnly === true,
    }),
  ads: (type, secret, config, report) =>
    createAdClient(type, config, secret, {
      timeoutMs: SETUP_TIMEOUT_MS,
      spacingMs: 200,
      ...report,
    }),
};

/** The connector's report for a setup check: a person is waiting, so the lock waits less. */
export const adReport = (db: Db, connectorId: string): AdReport => ({
  reportKey: connectorId,
  lockReport: reportLock(db, { waitMs: SETUP_TIMEOUT_MS }),
});

/** How setup looks up an address's IPs and tells a private one (the API: DNS and the site reader's list). */
export interface AddressLookup {
  resolve(hostname: string): Promise<string[]>;
  isPrivate(address: string): boolean;
}
