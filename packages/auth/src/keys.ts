// API keys and AI app approvals,
// and how a request becomes a Caller.

import { createHash } from "node:crypto";
import { and, asc, type Database, eq, schema, sql } from "@pragnatics/db";
import {
  type Access,
  type Caller,
  Forbidden,
  requirePasswordChanged,
  requireSession,
  visibleProjectIds,
} from "./access.ts";
import type { Auth } from "./auth.ts";
import { audit } from "./people.ts";

/** What a key is for: the API (and the MCP), or only the MCP. */
export type KeyPurpose = "api" | "mcp";

interface KeyLimits {
  projects: "all" | string[];
  access: Access;
  /** Missing on keys made before MCP keys existed: those are "api". */
  purpose?: KeyPurpose;
}

/** An MCP key used on the API: answered with 403 and `code: "mcp_only"`. */
export class McpOnlyKey extends Forbidden {
  override readonly code = "mcp_only";
  constructor() {
    super("This key is for MCP only");
  }
}

/** The person has no key or approval with that ID: answered with 404. */
export class CredentialNotFound extends Error {}

const MCP_READ_ONLY = "MCP connections are read only for now";
const NAME_MAX = 100;

const callerFor = async (
  db: Database,
  userId: string,
  limits: Omit<Caller, "userId" | "email" | "name" | "isAdmin" | "mustChangePassword">,
): Promise<Caller | null> => {
  const [user] = await db
    .select({
      id: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
      isAdmin: schema.users.isAdmin,
      mustChangePassword: schema.users.mustChangePassword,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  if (!user) return null;
  return {
    userId: user.id,
    email: user.email,
    name: user.name,
    isAdmin: user.isAdmin,
    mustChangePassword: user.mustChangePassword,
    ...limits,
  };
};

// In-flight single-flight deduplication for concurrent requests from the same
// browser session or API key (e.g. 14 parallel dashboard calls). Entries are
// cleared immediately upon settlement, so revocation is always live.
const inflightSessions = new Map<string, Promise<Caller | null>>();
const inflightKeys = new Map<string, Promise<Caller | null>>();
// Debounce non-critical `apikey.last_request` updates to once per 60s per key
// to avoid synchronous row-locking UPDATEs on every API call.
const keyLastTouched = new Map<string, number>();
const KEY_TOUCH_INTERVAL_MS = 60_000;
const keyRateWindows = new Map<string, { count: number; resetAt: number }>();

function allowKeyRate(keyId: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  let state = keyRateWindows.get(keyId);
  if (!state || now >= state.resetAt) {
    if (keyRateWindows.size > 10_000) keyRateWindows.clear();
    state = { count: 0, resetAt: now + windowMs };
    keyRateWindows.set(keyId, state);
  }
  if (state.count >= maxRequests) return false;
  state.count++;
  return true;
}

/** The signed-in person for a request's cookies, or null. */
export async function callerFromSession(_db: Database, auth: Auth, headers: Headers) {
  const cookie = headers.get("cookie");
  if (!cookie) return null;
  const existing = inflightSessions.get(cookie);
  if (existing) return existing;
  const load = (async (): Promise<Caller | null> => {
    const session = await auth.api.getSession({ headers });
    if (!session) return null;
    const u = session.user as {
      id: string;
      email: string;
      name?: string | null;
      isAdmin?: boolean;
      mustChangePassword?: boolean;
    };
    return {
      userId: u.id,
      email: u.email,
      name: u.name ?? "",
      isAdmin: u.isAdmin === true,
      mustChangePassword: u.mustChangePassword === true,
      via: "session",
      access: "write",
      projects: "all",
      credentialId: session.session.id,
    };
  })();
  inflightSessions.set(cookie, load);
  try {
    return await load;
  } finally {
    if (inflightSessions.get(cookie) === load) inflightSessions.delete(cookie);
  }
}

/** The person and limits of an API key, or null if the key is wrong, expired or deleted. */
export async function callerFromKey(db: Database, _auth: Auth, key: string) {
  if (!key) return null;
  const hashed = createHash("sha256").update(key).digest("base64url");
  const existing = inflightKeys.get(hashed);
  if (existing) return existing;
  const load = (async (): Promise<Caller | null> => {
    const rows = await db.execute<{
      id: string;
      enabled: boolean | null;
      expires_at: string | Date | null;
      remaining: number | null;
      metadata: unknown;
      last_request: string | Date | null;
      rate_limit_enabled: boolean | null;
      rate_limit_max: number | null;
      rate_limit_time_window: number | null;
      user_id: string;
      email: string;
      name: string | null;
      is_admin: boolean;
      must_change_password: boolean;
    }>(sql`
      select k.id, k.enabled, k.expires_at, k.remaining, k.metadata, k.last_request,
        k.rate_limit_enabled, k.rate_limit_max, k.rate_limit_time_window,
        u.id as user_id, u.email, u.name, u.is_admin, u.must_change_password
      from apikey k
      join users u on u.id::text = k.reference_id
      where k.key = ${hashed}
      limit 1`);
    const row = rows[0];
    if (!row) return null;
    if (row.enabled === false) return null;
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return null;
    if (row.remaining !== null && row.remaining <= 0) return null;
    if (row.rate_limit_enabled !== false) {
      const max = row.rate_limit_max ?? 600;
      const win = row.rate_limit_time_window ?? 60_000;
      if (!allowKeyRate(row.id, max, win)) return null;
    }
    const now = Date.now();
    const lastTouch = keyLastTouched.get(row.id) ?? 0;
    if (row.last_request === null) {
      // First-ever use: record last_request synchronously so listKeys shows lastUsedAt immediately.
      keyLastTouched.set(row.id, now);
      await db.execute(sql`update apikey set last_request = now() where id = ${row.id}`);
    } else if (now - lastTouch >= KEY_TOUCH_INTERVAL_MS) {
      keyLastTouched.set(row.id, now);
      if (keyLastTouched.size > 10_000) keyLastTouched.clear();
      void db
        .execute(sql`update apikey set last_request = now() where id = ${row.id}`)
        .catch(() => {});
    }
    const limits = readLimits(row.metadata);
    return {
      userId: row.user_id,
      email: row.email,
      name: row.name ?? "",
      isAdmin: row.is_admin === true,
      mustChangePassword: row.must_change_password === true,
      via: "key",
      access: limits.access,
      projects: limits.projects,
      credentialId: row.id,
      keyPurpose: limits.purpose,
    };
  })();
  inflightKeys.set(hashed, load);
  try {
    return await load;
  } finally {
    if (inflightKeys.get(hashed) === load) inflightKeys.delete(hashed);
  }
}

/**
 * Never more than read, and nothing at all if the stored limits look wrong.
 * MCP keys are always read only.
 */
function readLimits(metadata: unknown): Required<KeyLimits> {
  const m = (
    typeof metadata === "string" ? JSON.parse(metadata) : metadata
  ) as Partial<KeyLimits> | null;
  const projects =
    m?.projects === "all"
      ? "all"
      : Array.isArray(m?.projects)
        ? m.projects.filter((p): p is string => typeof p === "string")
        : [];
  const purpose: KeyPurpose = m?.purpose === "mcp" ? "mcp" : "api";
  return {
    projects,
    access: purpose === "api" && m?.access === "write" ? "write" : "read",
    purpose,
  };
}

/** The person and approved projects behind an OAuth access token's checked claims. */
export async function callerFromOAuth(
  db: Database,
  claims: { sub?: string; azp?: unknown },
): Promise<Caller | null> {
  if (!claims.sub || typeof claims.azp !== "string") return null;
  const [[grant], caller] = await Promise.all([
    db
      .select()
      .from(schema.oauthGrants)
      .where(
        and(eq(schema.oauthGrants.userId, claims.sub), eq(schema.oauthGrants.clientId, claims.azp)),
      ),
    callerFor(db, claims.sub, {
      via: "oauth",
      // AI apps only ever read.
      access: "read",
      projects: [],
      credentialId: claims.azp,
    }),
  ]);
  if (!caller) return null;
  return {
    ...caller,
    projects: grant ? (grant.allProjects ? "all" : grant.projectIds) : [],
  };
}

/** Checks that a project list only names projects the person can see. */
async function checkProjects(db: Database, caller: Caller, projects: "all" | string[]) {
  if (projects === "all") return projects;
  if (!projects.length) throw new Error("Choose at least one project, or all");
  const visible = new Set(await visibleProjectIds(db, { ...caller, projects: "all" }));
  const unknown = projects.filter((p) => !visible.has(p));
  if (unknown.length) throw new Forbidden(`You can't see project ${unknown[0]}`);
  return [...new Set(projects)];
}

export async function createKey(
  db: Database,
  auth: Auth,
  caller: Caller,
  input: {
    name: string;
    projects: "all" | string[];
    access: Access;
    purpose?: KeyPurpose;
    expiresInDays?: number;
  },
) {
  requireSession(caller);
  requirePasswordChanged(caller);
  const name = checkName(input.name);
  if (input.access !== "read" && input.access !== "write")
    throw new Error("access must be read or write");
  const purpose = input.purpose ?? "api";
  if (purpose !== "api" && purpose !== "mcp") throw new Error("purpose must be api or mcp");
  if (purpose === "mcp" && input.access === "write") throw new Error(MCP_READ_ONLY);
  const projects = await checkProjects(db, caller, input.projects);
  const days = input.expiresInDays;
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650))
    throw new Error("expiresInDays must be a whole number from 1 to 3650");
  const made = await auth.api.createApiKey({
    body: {
      userId: caller.userId,
      name,
      expiresIn: days ? days * 86_400 : null,
      metadata: { projects, access: input.access, purpose } satisfies KeyLimits,
    },
  });
  await audit(db, { userId: caller.userId, email: caller.email }, "key.create", {
    details: {
      keyId: made.id,
      name,
      projects,
      access: input.access,
      purpose,
      expiresAt: made.expiresAt,
    },
  });
  return {
    id: made.id,
    /** Shown once. Pragnatics keeps only a hash. */
    key: made.key,
    name,
    projects,
    access: input.access,
    purpose,
    expiresAt: made.expiresAt,
  };
}

function checkName(raw: unknown) {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) throw new Error("Give the key a name, so you know which script uses it");
  if (name.length > NAME_MAX) throw new Error(`A key name can be at most ${NAME_MAX} characters`);
  return name;
}

const keyItem = (k: typeof schema.apikey.$inferSelect) => ({
  id: k.id,
  name: k.name,
  start: k.start,
  ...readLimits(k.metadata),
  createdAt: k.createdAt,
  expiresAt: k.expiresAt,
  lastUsedAt: k.lastRequest,
});

const ownKey = async (db: Database, caller: Caller, id: string) => {
  const [row] = await db
    .select()
    .from(schema.apikey)
    .where(and(eq(schema.apikey.id, id), eq(schema.apikey.referenceId, caller.userId)));
  if (!row) throw new CredentialNotFound("You have no key with that ID");
  return row;
};

export async function listKeys(db: Database, caller: Caller) {
  requireSession(caller);
  const rows = await db
    .select()
    .from(schema.apikey)
    .where(eq(schema.apikey.referenceId, caller.userId))
    .orderBy(asc(schema.apikey.createdAt));
  return rows.map(keyItem);
}

/**
 * Changes a key's projects and name. Its access and purpose stay. Keys are
 * checked on every request, so the next one uses the new projects.
 */
export async function updateKey(
  db: Database,
  auth: Auth,
  caller: Caller,
  id: string,
  input: { projects?: "all" | string[]; name?: string },
) {
  requireSession(caller);
  requirePasswordChanged(caller);
  if (input.projects === undefined && input.name === undefined)
    throw new Error('Send "projects", "name" or both');
  const row = await ownKey(db, caller, id);
  const limits = readLimits(row.metadata);
  const name = input.name === undefined ? undefined : checkName(input.name);
  const projects =
    input.projects === undefined ? undefined : await checkProjects(db, caller, input.projects);
  // A rename alone leaves the metadata alone: writing back what was read
  // could undo a projects change made by another request meanwhile.
  await auth.api.updateApiKey({
    body: {
      keyId: id,
      userId: caller.userId,
      ...(name === undefined ? {} : { name }),
      ...(projects === undefined
        ? {}
        : {
            metadata: {
              projects,
              access: limits.access,
              purpose: limits.purpose,
            } satisfies KeyLimits,
          }),
    },
  });
  await audit(db, { userId: caller.userId, email: caller.email }, "key.update", {
    details: { keyId: id, name: name ?? row.name, projects: projects ?? limits.projects },
  });
  return keyItem(await ownKey(db, caller, id));
}

export async function deleteKey(db: Database, caller: Caller, id: string) {
  requireSession(caller);
  const [row] = await db
    .delete(schema.apikey)
    .where(and(eq(schema.apikey.id, id), eq(schema.apikey.referenceId, caller.userId)))
    .returning();
  if (!row) throw new Error("You have no key with that ID");
  await audit(db, { userId: caller.userId, email: caller.email }, "key.delete", {
    details: { keyId: id, name: row.name },
  });
}

// ---------------------------------------------------------------------------
// AI app approvals
// ---------------------------------------------------------------------------

/** Records which projects an app may read, before Better Auth records the consent. */
export async function saveGrant(
  db: Database,
  caller: Caller,
  clientId: string,
  projects: "all" | string[],
) {
  requireSession(caller);
  requirePasswordChanged(caller);
  const checked = await checkProjects(db, caller, projects);
  const values = {
    userId: caller.userId,
    clientId,
    allProjects: checked === "all",
    projectIds: checked === "all" ? [] : checked,
  };
  await db
    .insert(schema.oauthGrants)
    .values(values)
    .onConflictDoUpdate({
      target: [schema.oauthGrants.userId, schema.oauthGrants.clientId],
      set: {
        allProjects: values.allProjects,
        projectIds: values.projectIds,
        updatedAt: new Date(),
      },
    });
  await audit(db, { userId: caller.userId, email: caller.email }, "oauth.approve", {
    details: { clientId, projects: checked },
  });
}

/**
 * When Pragnatics last gave each of the person's apps a token (at sign-in or a
 * refresh). Pragnatics doesn't store each MCP call, so this is the closest it has.
 */
async function lastTokens(db: Database, userId: string) {
  const newest = new Map<string, Date>();
  for (const t of [schema.oauthAccessToken, schema.oauthRefreshToken]) {
    const rows = await db
      .select({
        clientId: t.clientId,
        at: sql<Date | null>`max(${t.createdAt})`.mapWith(t.createdAt),
      })
      .from(t)
      .where(eq(t.userId, userId))
      .groupBy(t.clientId);
    for (const r of rows) {
      const seen = newest.get(r.clientId);
      if (r.at && (!seen || r.at > seen)) newest.set(r.clientId, r.at);
    }
  }
  return newest;
}

export async function listApprovals(db: Database, caller: Caller, clientId?: string) {
  requireSession(caller);
  const [rows, tokens] = await Promise.all([
    approvalRows(db, caller.userId, clientId),
    lastTokens(db, caller.userId),
  ]);
  return rows.map((a) => ({ ...a, lastUsedAt: tokens.get(a.clientId) ?? null }));
}

const approvalRows = (db: Database, userId: string, clientId?: string) =>
  db
    .select({
      clientId: schema.oauthGrants.clientId,
      name: schema.oauthClient.name,
      uri: schema.oauthClient.uri,
      allProjects: schema.oauthGrants.allProjects,
      projectIds: schema.oauthGrants.projectIds,
      approvedAt: schema.oauthGrants.updatedAt,
    })
    .from(schema.oauthGrants)
    .innerJoin(schema.oauthClient, eq(schema.oauthClient.clientId, schema.oauthGrants.clientId))
    .where(
      and(
        eq(schema.oauthGrants.userId, userId),
        clientId === undefined ? undefined : eq(schema.oauthGrants.clientId, clientId),
      ),
    )
    .orderBy(asc(schema.oauthGrants.createdAt));

/**
 * Changes which projects an approved app may read. The MCP reads the grant
 * on every request, so the app's next call uses the new list.
 */
export async function updateApproval(
  db: Database,
  caller: Caller,
  clientId: string,
  projects: "all" | string[],
) {
  requireSession(caller);
  requirePasswordChanged(caller);
  const mine = and(
    eq(schema.oauthGrants.userId, caller.userId),
    eq(schema.oauthGrants.clientId, clientId),
  );
  const notFound = () => new CredentialNotFound("No approval for that app");
  const [found] = await db.select().from(schema.oauthGrants).where(mine);
  if (!found) throw notFound();
  const checked = await checkProjects(db, caller, projects);
  // updatedAt stays: it is when the app was approved (approvedAt).
  const [grant] = await db
    .update(schema.oauthGrants)
    .set({ allProjects: checked === "all", projectIds: checked === "all" ? [] : checked })
    .where(mine)
    .returning();
  if (!grant) throw notFound();
  await audit(db, { userId: caller.userId, email: caller.email }, "approval.update", {
    details: { clientId, projects: checked },
  });
  const [item] = await listApprovals(db, caller, clientId);
  return item;
}

/**
 * Removes an app's approval: its grant, consent and tokens. Access tokens
 * already given stop working at once too, because the MCP checks the grant
 * on every request.
 */
export async function removeApproval(db: Database, caller: Caller, clientId: string) {
  requireSession(caller);
  await db.transaction(async (tx) => {
    const where = (t: { userId: Parameters<typeof eq>[0]; clientId: Parameters<typeof eq>[0] }) =>
      and(eq(t.userId, caller.userId), eq(t.clientId, clientId));
    const [grant] = await tx
      .delete(schema.oauthGrants)
      .where(where(schema.oauthGrants))
      .returning();
    await tx.delete(schema.oauthConsent).where(where(schema.oauthConsent));
    await tx.delete(schema.oauthAccessToken).where(where(schema.oauthAccessToken));
    await tx.delete(schema.oauthRefreshToken).where(where(schema.oauthRefreshToken));
    if (!grant) throw new Error("No approval for that app");
    await audit(tx, { userId: caller.userId, email: caller.email }, "oauth.remove", {
      details: { clientId },
    });
  });
}
