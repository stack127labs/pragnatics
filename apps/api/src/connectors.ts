// Setting up connectors from the app: list a project's connectors, check what
// a key can read, add a connector and change the project's key, change its
// settings and copy its history (docs/api.md). The work itself is
// shared with the CLI (packages/sync/src/setup.ts, settings.ts and
// history-copy.ts). Keys come in the JSON body; they are stored encrypted and
// never answered, logged or put in the audit log.

import { lookup as dnsLookup } from "node:dns/promises";
import { audit, type Caller, Forbidden, visibleProjects } from "@pragnatics/auth";
import { connectorProjects, type Database, schema } from "@pragnatics/db";
import { privateAddress } from "@pragnatics/site-reader";
import {
  type AddInput,
  type AddressLookup,
  type AdKey,
  addConnector,
  assertPublicUmami,
  type CheckInput,
  changeProjectPageRules,
  changeSettings,
  checkPageRules,
  checkSetup,
  checkUmamiAddress,
  connectorName,
  connectorNotes,
  connectorSettings,
  HistoryCopyBusy,
  HistoryCopyUnavailable,
  historyCopyStatus,
  type KeyInput,
  linkedRuleConnectors,
  listConnectors,
  listSyncRuns,
  projectConnector,
  projectPageSettings,
  renameConnector,
  requestHistoryCopy,
  SETUP_TYPES,
  type SetupClients,
  SetupProblem,
  type SetupType,
  serviceClients,
  setConnectorKey,
  stopHistoryCopy,
  suggestPageRules,
  syncRunFilters,
  umamiPropertiesDays,
} from "@pragnatics/sync";
import { Answer } from "./web.ts";

type Body = Record<string, unknown>;
type Route = (
  method: string,
  path: string,
  handler: (ctx: {
    caller: Caller;
    params: Record<string, string>;
    query: URLSearchParams;
    body: () => Promise<Body>;
  }) => Promise<unknown>,
) => void;

/** The server has no PRAGNATICS_SECRET_KEY: Pragnatics' problem, answered with 500 and logged. */
class NoSecretKey extends Error {}

/** Longest value each field takes. A service account key file is about 2.4 KB. */
const MAX: Record<string, number> = {
  type: 20,
  repo: 300,
  token: 1000,
  key: 20_000,
  siteUrl: 500,
  propertyId: 40,
  apiKey: 1000,
  url: 500,
  websiteId: 100,
  username: 200,
  password: 1000,
  clientId: 300,
  clientSecret: 1000,
  site: 300,
  currency: 10,
};

/** A text field: trimmed of nothing (keys are kept as sent), checked for type and length. */
function text(b: Body, name: string): string;
function text(b: Body, name: string, optional: true): string | undefined;
function text(b: Body, name: string, optional = false): string | undefined {
  const v = b[name];
  if ((v === undefined || v === null || v === "") && optional) return undefined;
  if (typeof v !== "string" || !v.trim()) throw new SetupProblem(`Send "${name}" as text`);
  const max = MAX[name] ?? 500;
  if (v.length > max) throw new SetupProblem(`"${name}" can be at most ${max} characters`);
  return v;
}

function setupType(b: Body): SetupType {
  const type = b.type;
  if (typeof type !== "string" || !(SETUP_TYPES as readonly string[]).includes(type))
    throw new SetupProblem(`Send "type" as one of ${SETUP_TYPES.join(", ")}`);
  return type as SetupType;
}

/** Umami: an API key, or the username and password of a self-hosted Umami. */
function umamiAuth(b: Body) {
  const apiKey = text(b, "apiKey", true);
  if (apiKey) return { apiKey: apiKey.trim() };
  const username = text(b, "username", true);
  const password = text(b, "password", true);
  if (username && password) return { username: username.trim(), password };
  throw new SetupProblem('Send "apiKey", or "username" and "password" (self-hosted Umami)');
}

/** The system's DNS and the site reader's list of private addresses. */
const systemLookup: AddressLookup = {
  resolve: async (hostname) =>
    (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => a.address),
  isPrivate: privateAddress,
};

/**
 * Pragnatics calls a Umami address from the server. Only an admin may give a
 * private or local one (a Umami on this machine or its network); anyone else
 * must give a public address (setup.ts, assertPublicUmami).
 */
async function guardUmamiAddress(caller: Caller, b: Body, lookup: AddressLookup) {
  if (caller.isAdmin || b.type !== "umami" || typeof b.url !== "string") return;
  await assertPublicUmami(b.url, lookup);
}

/**
 * Who may point Pragnatics at a new Umami's address, stored on the connector
 * (setup.ts, AddOptions.umamiAddress): someone who isn't an admin, a public
 * address only, checked on every connection the sync makes; an admin, any
 * address (as before), stored with who allowed it.
 */
function umamiAddressAccess(caller: Caller, b: Body) {
  if (b.type !== "umami" || typeof b.url !== "string") return undefined;
  if (!caller.isAdmin) return { publicOnly: true as const };
  return { privateAllowedBy: `admin ${caller.userId}` };
}

/** A GitHub token, or none (`null`, "" or left out) for a public repo. */
const githubToken = (b: Body) => text(b, "token", true)?.trim() ?? null;

/** AdSense's key comes from a finished "Sign in with Google" (`flow`), never from the body. */
type AdsenseToken = (b: Body) => Promise<string>;

/** An ad network's key from the body, or AdSense's from its sign-in. */
async function adKey(type: SetupType, b: Body, adsense: AdsenseToken): Promise<AdKey | null> {
  switch (type) {
    case "adsense":
      return { type, refreshToken: await adsense(b) };
    case "mediavine":
      return { type, token: text(b, "token").trim() };
    case "ezoic":
      return { type, apiKey: text(b, "apiKey").trim() };
    case "raptive":
      return {
        type,
        clientId: text(b, "clientId").trim(),
        clientSecret: text(b, "clientSecret").trim(),
      };
    case "gam":
      // The service account key file's JSON, as for Search Console and GA4.
      return { type, key: text(b, "key") };
    // MGID and Freestar don't say their currency: the owner's `currency` (checked in setup).
    case "mgid":
      return {
        type,
        clientId: text(b, "clientId").trim(),
        token: text(b, "token").trim(),
        currency: text(b, "currency", true)?.trim(),
      };
    case "sovrn":
      return { type, publisherId: text(b, "publisherId").trim(), apiKey: text(b, "apiKey").trim() };
    case "freestar":
      return { type, token: text(b, "token").trim(), currency: text(b, "currency", true)?.trim() };
    default:
      return null;
  }
}

function keyInput(type: Exclude<SetupType, AdKey["type"]>, b: Body): KeyInput {
  switch (type) {
    case "pragnatics":
      throw new SetupProblem("A Pragnatics tag takes no key");
    case "github":
      if (!("token" in b)) throw new SetupProblem('Send "token", or "token": null for no token');
      return { type, token: githubToken(b) };
    case "gsc":
    case "ga4":
      return { type, key: text(b, "key") };
    case "bing":
      return { type, apiKey: text(b, "apiKey").trim() };
    case "umami":
      return { type, auth: umamiAuth(b) };
  }
}

async function checkInput(b: Body, adsense: AdsenseToken): Promise<CheckInput> {
  const type = setupType(b);
  if (type === "pragnatics")
    throw new SetupProblem(
      "Nothing to check: a Pragnatics tag needs no key. Add it with POST /api/projects/:project/connectors",
    );
  const ad = await adKey(type, b, adsense);
  if (ad) return ad;
  switch (type) {
    case "github":
      return { type, repo: text(b, "repo"), token: githubToken(b) };
    case "umami":
      return { type, url: text(b, "url"), websiteId: text(b, "websiteId"), auth: umamiAuth(b) };
    default:
      return keyInput(type as Exclude<SetupType, AdKey["type"]>, b) as CheckInput;
  }
}

async function addInput(b: Body, adsense: AdsenseToken): Promise<AddInput> {
  const type = setupType(b);
  const ad = await adKey(type, b, adsense);
  // An ad site: an ID from the check's list (AdSense: pub-… or pub-…/siteId).
  if (ad) return { ...ad, site: text(b, "site").trim() };
  switch (type) {
    case "github":
    case "umami":
      return (await checkInput(b, adsense)) as AddInput;
    case "gsc":
      return { type, key: text(b, "key"), siteUrl: text(b, "siteUrl") };
    case "ga4":
      return { type, key: text(b, "key"), propertyId: text(b, "propertyId") };
    case "bing":
      return { type, apiKey: text(b, "apiKey").trim(), siteUrl: text(b, "siteUrl") };
    // Pragnatics' own tag: its settings, checked by addConnector (its hostnames are page rules).
    case "pragnatics":
      return {
        type,
        ...(b.saltPeriod !== undefined ? { saltPeriod: b.saltPeriod } : {}),
        ...(b.respectDnt !== undefined ? { respectDnt: b.respectDnt } : {}),
        ...(b.respectGpc !== undefined ? { respectGpc: b.respectGpc } : {}),
      } as AddInput;
    default:
      throw new SetupProblem(`Send "type" as one of ${SETUP_TYPES.join(", ")}`);
  }
}

/** Page rules an add can send, for the project's first website connector. */
const PAGE_RULE_FIELDS = [
  "hostnames",
  "queryAllowlist",
  "lowercasePaths",
  "mergeSlashes",
  "mergeHostnames",
] as const;

/** The page rules in an add's body, checked (left out or null: the default). */
const pageRuleOptions = (b: Body) =>
  checkPageRules(
    Object.fromEntries(
      PAGE_RULE_FIELDS.filter((k) => b[k] !== undefined && b[k] !== null).map((k) => [k, b[k]]),
    ),
  );

/** `pageRules` of an add: which page rules a linked connector and the project both keep. */
function linkRulesChoice(value: unknown): "project" | "connector" {
  if (value === "project" || value === "connector") return value;
  throw new SetupProblem('Send "pageRules" as "project" or "connector"');
}

/** A shared connector's settings, changed by someone who can't change every project using it. */
export class SharedConnector extends Forbidden {
  override readonly code = "shared_connector";
}

/**
 * Who may change a connector's settings, which apply to every project that
 * uses it: a manager or admin of
 * each of those projects, with this key's or app's limits. The caller has
 * write rights in this project already. Projects the caller can't see are
 * counted, never named.
 */
async function settingsBlocker(
  db: Database,
  caller: Caller,
  users: { id: string; name: string }[],
  what: "settings" | "name" | "page rules" = "settings",
  knownRoles?: Map<string, string>,
): Promise<string | null> {
  const roles = knownRoles ?? (await visibleProjects(db, caller));
  const blocked = users.filter((u) => {
    const role = roles.get(u.id);
    return role !== "manager" && role !== "admin";
  });
  if (!blocked.length) return null;
  // Used by this project alone: the usual rule, no sharing to explain.
  if (users.length <= 1)
    return what === "page rules"
      ? "Only admins and managers can change the page addresses."
      : what === "name"
        ? "Only admins and managers can rename this connector."
        : "Only admins and managers can change settings.";
  const named = blocked.filter((u) => roles.has(u.id)).map((u) => `"${u.name}"`);
  const hidden = blocked.length - named.length;
  const others = [
    ...named,
    ...(hidden ? [`${hidden} other ${hidden === 1 ? "project" : "projects"} you can't see`] : []),
  ].join(", ");
  const change =
    what === "name"
      ? "its name is the same in all of them. Changing it needs"
      : "its settings apply to all of them. Changing them needs";
  const keyNote = caller.via === "key" && caller.projects !== "all" ? " with this key" : "";
  if (what === "page rules")
    return `This project's connectors are shared with other projects, and page addresses apply to all of them. Changing them needs manager rights in every project that uses them, or an admin. You are not a manager of ${others}${keyNote}.`;
  return `This connector is shared with other projects, and ${change} manager rights in every project that uses it, or an admin. You are not a manager of ${others}${keyNote}.`;
}

/** Every project that uses any of these connectors, once each. */
async function rulesUsers(db: Pick<Database, "select">, connectorIds: string[]) {
  const lists = await Promise.all(connectorIds.map((id) => connectorProjects(db, id)));
  const users = new Map<string, { id: string; name: string }>();
  for (const list of lists) for (const u of list) users.set(u.id, u);
  return [...users.values()];
}

export function connectorRoutes(
  { read, write }: { read: Route; write: Route },
  options: {
    db: Database;
    clients?: SetupClients;
    secretKey?: string;
    /** AdSense: the refresh token of a finished Google sign-in, and removing it once used (ads.ts). */
    adsense?: {
      refreshToken(caller: Caller, projectId: string, flowId: unknown): Promise<string>;
      finish(flowId: string): Promise<void>;
    };
  },
) {
  const { db } = options;
  const clients = options.clients ?? serviceClients;
  const lookup = clients.addressLookup ?? systemLookup;
  /**
   * The clients for a caller: for someone who isn't an admin, Umami connects
   * only to a public address, checked on every connection (the check before
   * it, guardUmamiAddress, can't see a DNS answer that changes in between).
   */
  const clientsFor = (caller: Caller): typeof clients =>
    caller.isAdmin
      ? clients
      : { ...clients, umami: (url, auth) => clients.umami(url, auth, { publicOnly: true }) };
  const secretKey = () => {
    const key = options.secretKey ?? process.env.PRAGNATICS_SECRET_KEY;
    if (!key)
      throw new NoSecretKey("PRAGNATICS_SECRET_KEY is not set, so Pragnatics cannot save keys");
    return key;
  };
  const actor = (caller: Caller) => ({ userId: caller.userId, email: caller.email });
  const item = async (projectId: string, connectorId: string) => {
    const [found] = await listConnectors(db, projectId, [connectorId]);
    if (!found) throw new Error("Could not read the connector back");
    return found;
  };

  read("GET", "/api/projects/:project/connectors", async ({ params }) => ({
    connectors: await listConnectors(db, params.project ?? ""),
  }));

  const adsenseToken =
    (caller: Caller, projectId: string): AdsenseToken =>
    async (b) => {
      if (!options.adsense) throw new SetupProblem("Sign in with Google is not available here");
      return options.adsense.refreshToken(caller, projectId, b.flow);
    };

  // The page rules to suggest for the site being added: its hostnames and
  // whether its paths are case-sensitive, read from the service. Saves nothing.
  write(
    "POST",
    "/api/projects/:project/connectors/page-rules",
    async ({ caller, params, body }) => {
      const b = await body();
      await guardUmamiAddress(caller, b, lookup);
      const input = await addInput(b, adsenseToken(caller, params.project ?? ""));
      return suggestPageRules(db, params.project ?? "", input, clientsFor(caller));
    },
  );

  // Page rules: the project's, for all its website connectors at once
  // (packages/sync/src/page-rules.ts). Changing them re-counts stored pages.
  const pageRulesAnswer = async (caller: Caller, projectId: string) => {
    const settings = await projectPageSettings(db, projectId);
    // Every project whose connectors keep the same rules (linkedRuleConnectors).
    const { connectorIds } = await linkedRuleConnectors(db, projectId);
    const users = await rulesUsers(db, connectorIds);
    const blocker = await settingsBlocker(db, caller, users, "page rules");
    return { ...settings, canChange: blocker === null, reason: blocker };
  };
  read("GET", "/api/projects/:project/page-rules", async ({ caller, params }) =>
    pageRulesAnswer(caller, params.project ?? ""),
  );
  write("PATCH", "/api/projects/:project/page-rules", async ({ caller, params, body }) => {
    const projectId = params.project ?? "";
    const { changed, recount } = await changeProjectPageRules(db, projectId, await body(), {
      // Under the connectors' locks, as for connector settings.
      check: async (tx, ids) => {
        const blocker = await settingsBlocker(db, caller, await rulesUsers(tx, ids), "page rules");
        if (blocker) throw new SharedConnector(blocker);
      },
    });
    if (Object.keys(changed).length)
      await audit(db, actor(caller), "project.page_rules", {
        projectId,
        details: { changed, recount: recount.map((r) => r.id) },
      });
    return pageRulesAnswer(caller, projectId);
  });

  // What a key can read. Saves nothing.
  write("POST", "/api/projects/:project/connectors/check", async ({ caller, params, body }) => {
    const b = await body();
    await guardUmamiAddress(caller, b, lookup);
    // Umami's address alone, before the person gives a key: Cloud, or a
    // self-hosted Umami new enough for Pragnatics.
    if (b.type === "umami" && b.addressOnly === true)
      return checkUmamiAddress(text(b, "url"), clientsFor(caller));
    const input = await checkInput(b, adsenseToken(caller, params.project ?? ""));
    return checkSetup(db, params.project ?? "", input, clientsFor(caller));
  });

  write("POST", "/api/projects/:project/connectors", async ({ caller, params, body }) => {
    const b = await body();
    await guardUmamiAddress(caller, b, lookup);
    if (b.type === "umami") umamiPropertiesDays({ propertiesDays: b.propertiesDays });
    const input = await addInput(b, adsenseToken(caller, params.project ?? ""));
    // A connector already in Pragnatics keeps its own name: a given one is checked, then ignored.
    const name = b.name === undefined || b.name === null ? undefined : connectorName(b.name);
    const projectId = params.project ?? "";
    const added = await addConnector(
      db,
      projectId,
      input,
      secretKey(),
      {
        name,
        umamiAddress: umamiAddressAccess(caller, b),
        ...pageRuleOptions(b),
        // Umami: days of event properties to copy (left out: 90; null: all
        // history), as given: setup applies the default (umamiPropertiesDays).
        ...(input.type === "umami" && b.propertiesDays !== undefined
          ? { config: { propertiesDays: b.propertiesDays } }
          : {}),
        // A connector already in Pragnatics with other page rules: which set both keep.
        ...(b.pageRules === undefined || b.pageRules === null
          ? {}
          : { pageRules: linkRulesChoice(b.pageRules) }),
        // Hostnames filled on connectors other projects use too: only with
        // the rights to change their page rules in every one of them.
        mayChangeShared: async (tx, ids) =>
          (await settingsBlocker(db, caller, await rulesUsers(tx, ids), "page rules")) === null,
      },
      clientsFor(caller),
    );
    if (input.type === "adsense") await options.adsense?.finish(String(b.flow));
    await audit(db, actor(caller), added.linked ? "connector.link" : "connector.add", {
      projectId,
      details: {
        connectorId: added.connector.id,
        type: added.connector.type,
        name: added.connector.name,
      },
    });
    // A linked connector's page rules were aligned with the project's: a
    // page rules change of each project whose rules changed.
    const aligned = added.pageRulesAligned;
    if (aligned)
      for (const id of aligned.projectIds)
        await audit(db, actor(caller), "project.page_rules", {
          projectId: id,
          details: {
            changed: aligned.changed,
            recount: aligned.connectorIds,
            by: {
              action: "connector.link",
              projectId,
              connectorId: added.connector.id,
              kept: aligned.kept,
            },
          },
        });
    // The new connector's service filled empty hostnames: a page rules change
    // of each project concerned, as if made in its settings.
    const filled = added.hostnamesFilled;
    if (filled)
      for (const id of filled.projectIds)
        await audit(db, actor(caller), "project.page_rules", {
          projectId: id,
          details: {
            changed: { hostnames: { from: [], to: filled.hostnames } },
            recount: filled.connectorIds,
            by: { action: "connector.add", projectId, connectorId: added.connector.id },
          },
        });
    // A new Umami connector starts its whole history copy at once (event
    // properties too), the same as Copy history on its page: the worker's next
    // run picks it up, within a few minutes. Other types copy their history
    // in their first sync, and a linked connector is already copied.
    let historyCopy = false;
    let copyFailed = false;
    if (!added.linked && added.connector.type === "umami") {
      const row = await projectConnector(db, projectId, added.connector.id);
      try {
        await requestHistoryCopy(db, row, "all", caller.userId);
        historyCopy = true;
        await audit(db, actor(caller), "connector.history_copy", {
          projectId,
          details: { connectorId: row.id, type: row.type, name: row.name, mode: "all" },
        });
      } catch (error) {
        // Paused (no key) or already queued: nothing to start, the page shows
        // the state. Anything else is a real failure: the connector is saved,
        // so the add still succeeds, but the answer and the log say so.
        if (!(error instanceof HistoryCopyUnavailable || error instanceof HistoryCopyBusy)) {
          copyFailed = true;
          console.error(
            `History copy for new connector ${added.connector.id} did not start: ${(error as Error).message}`,
          );
        }
      }
    }
    return new Answer(201, {
      connector: await item(projectId, added.connector.id),
      linked: added.linked,
      // The shared message says the first sync copies the history (true for
      // the CLI, which starts no copy); here the copy is already asked for.
      message: historyCopy
        ? added.message.replace(
            "The first sync copies its whole history.",
            "Its whole history copy starts within 5 minutes.",
          )
        : copyFailed
          ? added.message.replace(
              "The first sync copies its whole history.",
              "Its history copy could not be started: use Copy history on its page.",
            )
          : added.message,
      historyCopy,
    });
  });

  write(
    "PUT",
    "/api/projects/:project/connectors/:connector/key",
    async ({ caller, params, body }) => {
      const projectId = params.project ?? "";
      const row = await projectConnector(db, projectId, params.connector ?? "");
      if (row.type === "pragnatics" || !(SETUP_TYPES as readonly string[]).includes(row.type))
        throw new SetupProblem(`"${row.name}" takes no key`);
      const b = await body();
      const input =
        (await adKey(row.type as SetupType, b, adsenseToken(caller, projectId))) ??
        keyInput(row.type as Exclude<SetupType, AdKey["type"]>, b);
      await setConnectorKey(db, projectId, row.id, input, secretKey(), clients);
      if (input.type === "adsense") await options.adsense?.finish(String(b.flow));
      await audit(db, actor(caller), "connector.key", {
        projectId,
        details: {
          connectorId: row.id,
          type: row.type,
          name: row.name,
          ...(input.type === "github" ? { token: input.token ? "saved" : "removed" } : {}),
        },
      });
      return { connector: await item(projectId, row.id) };
    },
  );

  // The name, one for every project that uses the connector: the same rule as settings.
  write(
    "PATCH",
    "/api/projects/:project/connectors/:connector",
    async ({ caller, params, body }) => {
      const projectId = params.project ?? "";
      const row = await projectConnector(db, projectId, params.connector ?? "");
      const b = await body();
      const other = Object.keys(b).filter((k) => k !== "name");
      if (other.length) throw new SetupProblem(`Only "name" can be sent, not ${other.join(", ")}`);
      if (!("name" in b)) throw new SetupProblem('Send "name"');
      const { from, to } = await renameConnector(db, row.id, b.name, {
        check: async (tx) => {
          const users = await connectorProjects(tx, row.id);
          const blocker = await settingsBlocker(db, caller, users, "name");
          if (blocker) throw new SharedConnector(blocker);
        },
      });
      if (from !== null)
        await audit(db, actor(caller), "connector.rename", {
          projectId,
          details: { connectorId: row.id, type: row.type, name: to, from },
        });
      return { connector: await item(projectId, row.id) };
    },
  );

  // Settings: limits that can change, and the ones fixed when it was added.
  const settingsAnswer = async (caller: Caller, projectId: string, connectorId: string) => {
    const row = await projectConnector(db, projectId, connectorId);
    const [users, roles] = await Promise.all([
      connectorProjects(db, row.id),
      visibleProjects(db, caller),
    ]);
    const blocker = await settingsBlocker(db, caller, users, "settings", roles);
    return {
      connector: { id: row.id, type: row.type, name: row.name },
      usedBy: {
        projects: users
          .filter((u) => roles.has(u.id))
          .map((u) => ({ id: u.id, name: u.name, primary: u.primary })),
        others: users.filter((u) => !roles.has(u.id)).length,
      },
      canChange: blocker === null,
      reason: blocker,
      settings: connectorSettings(row),
      /** What people should know about the connector's data, in plain words. */
      notes: connectorNotes(row),
    };
  };
  read("GET", "/api/projects/:project/connectors/:connector/settings", async ({ caller, params }) =>
    settingsAnswer(caller, params.project ?? "", params.connector ?? ""),
  );
  write(
    "PATCH",
    "/api/projects/:project/connectors/:connector/settings",
    async ({ caller, params, body }) => {
      const projectId = params.project ?? "";
      const row = await projectConnector(db, projectId, params.connector ?? "");
      const changes = await body();
      const { changed } = await changeSettings(db, row.id, changes, {
        // Checked under the connector's lock: a project linked at the same
        // time is either seen here or waits until the change is saved.
        check: async (tx) => {
          const blocker = await settingsBlocker(db, caller, await connectorProjects(tx, row.id));
          if (blocker) throw new SharedConnector(blocker);
        },
      });
      await audit(db, actor(caller), "connector.settings", {
        projectId,
        details: { connectorId: row.id, type: row.type, name: row.name, changed },
      });
      return settingsAnswer(caller, projectId, row.id);
    },
  );

  // Sync history: every run, newest first, with filters and a cursor.
  read("GET", "/api/projects/:project/connectors/:connector/syncs", async ({ params, query }) => {
    const row = await projectConnector(db, params.project ?? "", params.connector ?? "");
    return listSyncRuns(db, row, syncRunFilters(row.type, query));
  });

  // History copy: the worker runs it in the background.
  read("GET", "/api/projects/:project/connectors/:connector/history-copy", async ({ params }) => {
    const row = await projectConnector(db, params.project ?? "", params.connector ?? "");
    return historyCopyStatus({ db }, row);
  });
  write(
    "POST",
    "/api/projects/:project/connectors/:connector/history-copy",
    async ({ caller, params, body }) => {
      const projectId = params.project ?? "";
      const row = await projectConnector(db, projectId, params.connector ?? "");
      const b = await body();
      const mode = b.mode ?? "copy";
      if (
        typeof mode !== "string" ||
        !(schema.HISTORY_COPY_MODES as readonly string[]).includes(mode)
      )
        throw new SetupProblem(
          `Send "mode" as ${schema.HISTORY_COPY_MODES.join(", ")} (default copy)`,
        );
      const other = Object.keys(b).filter((k) => k !== "mode");
      if (other.length) throw new SetupProblem(`Only "mode" can be sent, not ${other.join(", ")}`);
      await requestHistoryCopy(db, row, mode as schema.HistoryCopyMode, caller.userId);
      await audit(db, actor(caller), "connector.history_copy", {
        projectId,
        details: { connectorId: row.id, type: row.type, name: row.name, mode },
      });
      return new Answer(202, await historyCopyStatus({ db }, row));
    },
  );
  write(
    "POST",
    "/api/projects/:project/connectors/:connector/history-copy/stop",
    async ({ caller, params }) => {
      const projectId = params.project ?? "";
      const row = await projectConnector(db, projectId, params.connector ?? "");
      const stopped = await stopHistoryCopy(db, row.id);
      if (!stopped) throw new SetupProblem(`No history copy of ${row.name} is queued or running`);
      await audit(db, actor(caller), "connector.history_copy_stop", {
        projectId,
        details: { connectorId: row.id, type: row.type, name: row.name },
      });
      return historyCopyStatus({ db }, row);
    },
  );
}
