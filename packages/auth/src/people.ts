// Accounts, the first-account setup code, project members, admins, starting
// passwords and the audit log.
// There is no sign-up: an admin or manager makes an account with a starting
// password, which the person must change when they first sign in.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { type Database, schema } from "@pragnatics/db";

type MemberRole = schema.MemberRole;
const { MEMBER_ROLES } = schema;

import { and, asc, desc, eq, ne, sql } from "@pragnatics/db";
import { z } from "zod";
import {
  type Caller,
  Forbidden,
  ProjectNotFound,
  requireAdmin,
  requireSession,
  roleIn,
} from "./access.ts";
import { type Auth, PASSWORD_MAX, PASSWORD_MIN } from "./auth.ts";

/** Longest name an account can have. */
const NAME_MAX = 100;

/** No account has this email, and no starting password was given to make one: answered with 409. */
export class AccountNeeded extends Error {
  readonly code = "account_needed";
  constructor() {
    super("No account with this email yet. Add a name and a starting password to create one.");
  }
}

/** Who did something, for the audit log. */
export type Actor = { userId: string; email: string } | "cli";

const actorOf = (c: Caller | "cli"): Actor =>
  c === "cli" ? "cli" : { userId: c.userId, email: c.email };

export async function audit(
  db: Pick<Database, "insert">,
  actor: Actor,
  action: string,
  what: { projectId?: string; targetUserId?: string; details?: Record<string, unknown> } = {},
) {
  await db.insert(schema.auditLog).values({
    actorId: actor === "cli" || !actor.userId ? null : actor.userId,
    actor: actor === "cli" ? "cli" : actor.email,
    action,
    projectId: what.projectId ?? null,
    targetUserId: what.targetUserId ?? null,
    details: what.details ?? {},
  });
}

export async function auditLog(db: Database, options: { limit?: number } = {}) {
  return db
    .select()
    .from(schema.auditLog)
    .orderBy(desc(schema.auditLog.id))
    .limit(Math.min(options.limit ?? 100, 1000));
}

const checkRole = (role: string): MemberRole => {
  if (!(MEMBER_ROLES as readonly string[]).includes(role))
    throw new Error(`Role must be manager or viewer, not ${role}`);
  return role as MemberRole;
};
/**
 * Trims and lowercases an email, and checks it with the rule Better Auth's
 * sign-in uses (zod's z.email()): an account made with any other email could
 * never sign in. The app's form checks the same (apps/web, auth/parts.tsx).
 */
const normalEmail = (email: string) => {
  const e = email.trim().toLowerCase();
  if (!z.email().safeParse(e).success)
    throw new Error(`${email.trim() || "That"} is not an email address people can sign in with`);
  return e;
};
const checkPassword = (password: string) => {
  if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX)
    throw new Error(`The password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`);
  return password;
};

// ---------------------------------------------------------------------------
// First account
// ---------------------------------------------------------------------------

export async function accountCount(db: Database) {
  const [row] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.users);
  return row?.n ?? 0;
}

/**
 * The one-time code the first admin must give. Made while there is no admin
 * yet; null once there is. Safe to call often. An install with accounts but
 * no admin (a setup that stopped halfway in an older version, or accounts
 * made from the CLI first) keeps it, so it can still be set up.
 */
export async function setupCode(db: Database): Promise<string | null> {
  if ((await adminCount(db)) > 0) return null;
  const code = randomBytes(9)
    .toString("base64url")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "7");
  await db.insert(schema.setupCode).values({ id: 1, code }).onConflictDoNothing();
  const [row] = await db.select().from(schema.setupCode);
  return row?.code ?? null;
}

/**
 * Makes the first admin, if the setup code is right: the account, its
 * password and the admin flag in one transaction, so a setup that stops
 * halfway leaves nothing behind and can simply be tried again. When an
 * account with this email already exists (an older setup that stopped
 * halfway, or one made from the CLI), its own password makes it the admin.
 */
export async function setupFirstAdmin(
  db: Database,
  auth: Auth,
  input: { code: string; name: string; email: string; password: string },
) {
  const name = input.name.trim();
  if (!name) throw new Error("Add your name");
  if (name.length > NAME_MAX) throw new Error(`The name can be at most ${NAME_MAX} characters`);
  const email = normalEmail(input.email);
  const password = checkPassword(input.password);
  const ctx = await auth.$context;
  const hashed = await ctx.password.hash(password);
  try {
    return await db.transaction(async (tx) => {
      const t = tx as unknown as Database;
      // One change to admins at a time (setAdmin and deleteUser take it too).
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('pragnatics-admins', 0))`);
      // Claimed in the transaction: a wrong code or a failure puts it back.
      const [claimed] = await tx.delete(schema.setupCode).returning();
      if ((await adminCount(t)) > 0)
        throw new Forbidden("This Pragnatics server already has its first admin");
      const given = Buffer.from(input.code.trim().toUpperCase());
      const expected = Buffer.from(claimed?.code ?? "");
      if (!claimed || given.length !== expected.length || !timingSafeEqual(given, expected))
        throw new Forbidden("That setup code is wrong");
      const [existing] = await tx.select().from(schema.users).where(eq(schema.users.email, email));
      if (existing) {
        const [account] = await tx
          .select({ password: schema.accounts.password })
          .from(schema.accounts)
          .where(
            and(
              eq(schema.accounts.userId, existing.id),
              eq(schema.accounts.providerId, "credential"),
            ),
          );
        if (
          !account?.password ||
          !(await ctx.password.verify({ hash: account.password, password }))
        )
          throw new Forbidden(
            `${email} already has an account. Give its password to make it the admin, or use another email.`,
          );
        await tx
          .update(schema.users)
          .set({ isAdmin: true, updatedAt: new Date() })
          .where(eq(schema.users.id, existing.id));
        await audit(tx, { userId: existing.id, email }, "setup.first_admin", {
          targetUserId: existing.id,
          details: { existingAccount: true },
        });
        return { id: existing.id, email: existing.email, name: existing.name };
      }
      const now = new Date();
      const [made] = await tx
        .insert(schema.users)
        .values({
          name,
          email,
          emailVerified: false,
          isAdmin: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: schema.users.id, email: schema.users.email, name: schema.users.name });
      if (!made) throw new Error("The account could not be made");
      await tx.insert(schema.accounts).values({
        userId: made.id,
        accountId: made.id,
        providerId: "credential",
        password: hashed,
        createdAt: now,
        updatedAt: now,
      });
      await audit(tx, { userId: made.id, email }, "setup.first_admin", { targetUserId: made.id });
      return made;
    });
  } catch (error) {
    if (isUniqueViolation(error))
      throw new Error(`${email} got an account at the same moment. Try again.`);
    throw error;
  }
}

async function requireManage(db: Database, caller: Caller, projectId: string) {
  requireSession(caller);
  const role = await roleIn(db, caller, projectId);
  if (role === "viewer") throw new Forbidden("Only managers and admins can manage people");
  return role;
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

export async function listMembers(db: Database, caller: Caller, projectId: string) {
  await requireManage(db, caller, projectId);
  return db
    .select({
      userId: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
      role: schema.projectMembers.role,
      addedAt: schema.projectMembers.addedAt,
    })
    .from(schema.projectMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.projectMembers.userId))
    .where(eq(schema.projectMembers.projectId, projectId))
    .orderBy(asc(schema.users.email));
}

/**
 * Pragnatics' admins, who see every project without being members of it. Shown
 * beside a project's members (same rights as listMembers).
 */
export async function listAdmins(db: Database, caller: Caller, projectId: string) {
  await requireManage(db, caller, projectId);
  return db
    .select({ userId: schema.users.id, email: schema.users.email, name: schema.users.name })
    .from(schema.users)
    .where(eq(schema.users.isAdmin, true))
    .orderBy(asc(schema.users.email));
}

/**
 * Adds a person to a project (admins and managers; "cli" can do anything).
 * An existing account is added as it is: its name and password never change.
 * Without one, a name and a starting password make a new account, which must
 * change that password when it first signs in. Never makes an admin.
 */
export async function addMember(
  db: Database,
  auth: Auth,
  caller: Caller | "cli",
  projectId: string,
  input: { email: string; role: string; name?: string; password?: string },
) {
  if (caller !== "cli") await requireManage(db, caller, projectId);
  else await requireProject(db, projectId);
  const role = checkRole(input.role);
  const email = normalEmail(input.email);
  const actor = actorOf(caller);
  const addedBy = caller === "cli" ? null : caller.userId;
  const [existing] = await db.select().from(schema.users).where(eq(schema.users.email, email));
  if (existing) {
    const [member] = await db
      .select()
      .from(schema.projectMembers)
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, existing.id),
        ),
      );
    if (member) throw new Error(`${existing.email} is already in this project as ${member.role}`);
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: existing.id, role, addedBy });
    await audit(db, actor, "member.add", {
      projectId,
      targetUserId: existing.id,
      details: { role },
    });
    return {
      created: false,
      member: { userId: existing.id, email: existing.email, name: existing.name, role },
    };
  }

  if (!input.password) throw new AccountNeeded();
  const name = (input.name ?? "").trim();
  if (!name) throw new Error("Add a name for the new account");
  if (name.length > NAME_MAX) throw new Error(`The name can be at most ${NAME_MAX} characters`);
  const password = checkPassword(input.password);
  const hashed = await (await auth.$context).password.hash(password);
  // One transaction makes the account exactly as Better Auth's sign-up would
  // (a user row, a "credential" account row with the hashed password), but
  // already flagged and with no session: it never exists, even for a moment,
  // as an account that could sign in and make keys without changing the
  // starting password. Without the project, nothing is made.
  let user: { id: string; email: string; name: string };
  try {
    user = await db.transaction(async (tx) => {
      const now = new Date();
      const [made] = await tx
        .insert(schema.users)
        .values({
          name,
          email,
          emailVerified: false,
          mustChangePassword: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: schema.users.id, email: schema.users.email, name: schema.users.name });
      if (!made) throw new Error("The account could not be made");
      await tx.insert(schema.accounts).values({
        userId: made.id,
        accountId: made.id,
        providerId: "credential",
        password: hashed,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(schema.projectMembers).values({ projectId, userId: made.id, role, addedBy });
      await audit(tx, actor, "user.create", {
        projectId,
        targetUserId: made.id,
        details: { email: made.email },
      });
      await audit(tx, actor, "member.add", { projectId, targetUserId: made.id, details: { role } });
      return made;
    });
  } catch (error) {
    // Someone made an account with this email at the same moment.
    if (isUniqueViolation(error))
      throw new Error(`${email} got an account at the same moment. Try again to add it.`);
    throw error;
  }
  return { created: true, member: { userId: user.id, email: user.email, name: user.name, role } };
}

/** A Postgres unique-constraint error, as postgres-js or Drizzle (as its cause) reports it. */
const isUniqueViolation = (error: unknown): boolean => {
  const e = error as { code?: string; cause?: unknown } | null;
  return e?.code === "23505" || (!!e?.cause && isUniqueViolation(e.cause));
};

async function requireProject(db: Database, projectId: string) {
  const [p] = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  if (!p) throw new ProjectNotFound(projectId);
}

/**
 * Managers may change and remove viewers, and themselves. Only admins (and
 * the CLI) change or remove another manager.
 */
async function requireChange(
  db: Database,
  caller: Caller | "cli",
  projectId: string,
  userId: string,
) {
  if (caller === "cli") return requireProject(db, projectId);
  const role = await requireManage(db, caller, projectId);
  if (role === "admin" || userId === caller.userId) return;
  const [target] = await db
    .select({ role: schema.projectMembers.role })
    .from(schema.projectMembers)
    .where(
      and(eq(schema.projectMembers.projectId, projectId), eq(schema.projectMembers.userId, userId)),
    );
  if (target?.role === "manager")
    throw new Forbidden("Only an admin can change or remove another manager");
}

export async function setMemberRole(
  db: Database,
  caller: Caller | "cli",
  projectId: string,
  userId: string,
  role: string,
) {
  const r = checkRole(role);
  await requireChange(db, caller, projectId, userId);
  const [row] = await db
    .update(schema.projectMembers)
    .set({ role: r })
    .where(
      and(eq(schema.projectMembers.projectId, projectId), eq(schema.projectMembers.userId, userId)),
    )
    .returning();
  if (!row) throw new Error("That person is not in this project");
  await audit(db, actorOf(caller), "member.role", {
    projectId,
    targetUserId: userId,
    details: { role: r },
  });
}

export async function removeMember(
  db: Database,
  caller: Caller | "cli",
  projectId: string,
  userId: string,
) {
  await requireChange(db, caller, projectId, userId);
  const [row] = await db
    .delete(schema.projectMembers)
    .where(
      and(eq(schema.projectMembers.projectId, projectId), eq(schema.projectMembers.userId, userId)),
    )
    .returning();
  if (!row) throw new Error("That person is not in this project");
  await audit(db, actorOf(caller), "member.remove", {
    projectId,
    targetUserId: userId,
    details: { role: row.role },
  });
}

// ---------------------------------------------------------------------------
// Accounts and admins
// ---------------------------------------------------------------------------

export async function listUsers(db: Database) {
  return db
    .select({
      id: schema.users.id,
      email: schema.users.email,
      name: schema.users.name,
      isAdmin: schema.users.isAdmin,
      mustChangePassword: schema.users.mustChangePassword,
      createdAt: schema.users.createdAt,
    })
    .from(schema.users)
    .orderBy(asc(schema.users.email));
}

async function adminCount(db: Database) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.users)
    .where(eq(schema.users.isAdmin, true));
  return row?.n ?? 0;
}

export async function findUser(db: Database, emailOrId: string) {
  const [user] = await db
    .select()
    .from(schema.users)
    .where(
      /^[0-9a-f-]{36}$/i.test(emailOrId)
        ? eq(schema.users.id, emailOrId)
        : eq(schema.users.email, emailOrId.trim().toLowerCase()),
    );
  if (!user) throw new Error(`No account ${emailOrId}`);
  return user;
}

/** Makes someone an admin, or not. There is always at least one admin. */
export async function setAdmin(
  db: Database,
  caller: Caller | "cli",
  userId: string,
  admin: boolean,
) {
  if (caller !== "cli") {
    requireSession(caller);
    requireAdmin(caller);
  }
  return db.transaction(async (tx) => {
    // One change to admins at a time, so two can't remove the last two admins together.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('pragnatics-admins', 0))`);
    const t = tx as unknown as Database;
    if (!admin && (await adminCount(t)) <= 1) {
      const [u] = await tx
        .select({ isAdmin: schema.users.isAdmin })
        .from(schema.users)
        .where(eq(schema.users.id, userId));
      if (u?.isAdmin) throw new Forbidden("Pragnatics needs at least one admin");
    }
    const [row] = await tx
      .update(schema.users)
      .set({ isAdmin: admin })
      .where(eq(schema.users.id, userId))
      .returning();
    if (!row) throw new Error("No such account");
    await audit(tx, actorOf(caller), admin ? "admin.add" : "admin.remove", {
      targetUserId: userId,
    });
  });
}

/** Deletes an account with its sessions, keys and app approvals. People may delete themselves. */
export async function deleteUser(db: Database, caller: Caller | "cli", userId: string) {
  if (caller !== "cli") {
    requireSession(caller);
    if (caller.userId !== userId) requireAdmin(caller);
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('pragnatics-admins', 0))`);
    const [u] = await tx.select().from(schema.users).where(eq(schema.users.id, userId));
    if (!u) throw new Error("No such account");
    if (u.isAdmin && (await adminCount(tx as unknown as Database)) <= 1)
      throw new Forbidden("This is the last admin. Make someone else an admin first");
    // Keys point at their owner without a foreign key; the rest cascades.
    await tx.delete(schema.apikey).where(eq(schema.apikey.referenceId, userId));
    await tx.delete(schema.users).where(eq(schema.users.id, userId));
    await audit(tx, actorOf(caller), "user.delete", {
      targetUserId: userId,
      details: { email: u.email },
    });
  });
}

/**
 * An admin sets a new starting password for someone who forgot theirs (admins
 * only, signed in; "cli" can too). Ends all their sessions, and they must
 * change it when they next sign in. Admins change their own password instead.
 */
export async function setStartingPassword(
  db: Database,
  auth: Auth,
  caller: Caller | "cli",
  userId: string,
  password: string,
) {
  if (caller !== "cli") {
    requireSession(caller);
    requireAdmin(caller);
    if (caller.userId === userId)
      throw new Forbidden("Change your own password with your current one, not here");
  }
  checkPassword(password);
  const hashed = await (await auth.$context).password.hash(password);
  await db.transaction(async (tx) => {
    // The account's row lock, as in changeOwnPassword: one password change at a time.
    const [user] = await tx
      .select({ email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for("update");
    if (!user) throw new Error("No such account");
    const [account] = await tx
      .update(schema.accounts)
      .set({ password: hashed })
      .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.providerId, "credential")))
      .returning();
    if (!account) throw new Error("This account has no password to set");
    await tx
      .update(schema.users)
      .set({ mustChangePassword: true })
      .where(eq(schema.users.id, userId));
    await tx.delete(schema.sessions).where(eq(schema.sessions.userId, userId));
    await audit(tx, actorOf(caller), "user.password_reset", {
      targetUserId: userId,
      details: { email: user.email },
    });
  });
}

/**
 * Changes the signed-in person's own password: the current one must be right
 * and the new one different. Every other session ends; the one making the
 * change stays signed in. A starting password is gone after this.
 *
 * It all happens in one transaction holding the account's row lock, which an
 * admin's new starting password (setStartingPassword) takes too. So the two
 * never mix: a reset that comes after the change wins (its password and the
 * must-change flag stay), and a change that comes after a reset is checked
 * against the reset's password, so it fails.
 */
export async function changeOwnPassword(
  db: Database,
  auth: Auth,
  caller: Pick<Caller, "userId" | "email">,
  input: { sessionId: string; currentPassword: string; newPassword: string | null },
) {
  const { currentPassword, newPassword } = input;
  if (newPassword === null) return keepOwnPassword(db, caller, input.sessionId);
  if (!currentPassword) throw new Error("Give your current password");
  if (newPassword.length < PASSWORD_MIN || newPassword.length > PASSWORD_MAX)
    throw new Error(`The new password must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`);
  if (currentPassword.length > PASSWORD_MAX) throw new Error("The current password is wrong");
  if (newPassword === currentPassword)
    throw new Error("The new password must be different from the current one");
  const ctx = await auth.$context;
  // Hashed before the lock, so the lock is held only for the check and the writes.
  const hashed = await ctx.password.hash(newPassword);
  await db.transaction(async (tx) => {
    const [user] = await tx
      .select({ must: schema.users.mustChangePassword })
      .from(schema.users)
      .where(eq(schema.users.id, caller.userId))
      .for("update");
    if (!user) throw new Error("No such account");
    // A reset just before this ended every session, this one too.
    const [session] = await tx
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(
        and(eq(schema.sessions.id, input.sessionId), eq(schema.sessions.userId, caller.userId)),
      );
    if (!session) throw new SessionEnded();
    const [account] = await tx
      .select()
      .from(schema.accounts)
      .where(
        and(
          eq(schema.accounts.userId, caller.userId),
          eq(schema.accounts.providerId, "credential"),
        ),
      );
    if (!account?.password) throw new Error("This account has no password to change");
    if (!(await ctx.password.verify({ hash: account.password, password: currentPassword })))
      throw new Error("The current password is wrong");
    await tx
      .update(schema.accounts)
      .set({ password: hashed })
      .where(eq(schema.accounts.id, account.id));
    await tx
      .update(schema.users)
      .set({ mustChangePassword: false })
      .where(eq(schema.users.id, caller.userId));
    await tx
      .delete(schema.sessions)
      .where(
        and(eq(schema.sessions.userId, caller.userId), ne(schema.sessions.id, input.sessionId)),
      );
    await audit(tx, { userId: caller.userId, email: caller.email }, "user.password_change", {
      targetUserId: caller.userId,
      details: { startingPassword: user.must },
    });
  });
}

/**
 * Keeps the password the person signed in with (a starting password
 * included) and clears the must-change flag; nothing else changes. No
 * password is asked: the session itself was made with it, and a sign-in is
 * re-checked under the same lock (confirmSignIn). Under the account's lock,
 * so an admin's new starting password at the same moment ends this session
 * first and the flag stays.
 */
async function keepOwnPassword(
  db: Database,
  caller: Pick<Caller, "userId" | "email">,
  sessionId: string,
) {
  await db.transaction(async (tx) => {
    const [user] = await tx
      .select({ must: schema.users.mustChangePassword })
      .from(schema.users)
      .where(eq(schema.users.id, caller.userId))
      .for("update");
    if (!user) throw new Error("No such account");
    const [session] = await tx
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, caller.userId)));
    if (!session) throw new SessionEnded();
    if (!user.must) return;
    await tx
      .update(schema.users)
      .set({ mustChangePassword: false })
      .where(eq(schema.users.id, caller.userId));
    await audit(tx, { userId: caller.userId, email: caller.email }, "user.password_keep", {
      targetUserId: caller.userId,
    });
  });
}

/** The session making a request ended while it ran (an admin set a new password): answered with 401. */
export class SessionEnded extends Error {
  constructor() {
    super("Your session ended. Sign in again.");
  }
}

/**
 * Checks a sign-in Better Auth has just made, under the account's row lock:
 * the session still exists and the password given is still the account's
 * password. Better Auth checks the password before it makes the session,
 * without this lock, so a password change (changeOwnPassword) or a new
 * starting password (setStartingPassword) can commit in between: it ends the
 * other sessions before this one exists, and this one would survive with the
 * old password. Both take this lock. A change that committed before this
 * check fails the password check here; one that commits after it still ends
 * this session, which exists by then. A failed check deletes the session.
 *
 * Gives whether the account must still change its starting password, read
 * under the same lock, or null if the sign-in must be refused.
 */
export async function confirmSignIn(
  db: Database,
  auth: Auth,
  input: { userId: string; sessionToken: string; password: string },
): Promise<{ mustChangePassword: boolean } | null> {
  const ctx = await auth.$context;
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ must: schema.users.mustChangePassword })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId))
      .for("update");
    const [session] = await tx
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.token, input.sessionToken),
          eq(schema.sessions.userId, input.userId),
        ),
      );
    const [account] = await tx
      .select({ password: schema.accounts.password })
      .from(schema.accounts)
      .where(
        and(eq(schema.accounts.userId, input.userId), eq(schema.accounts.providerId, "credential")),
      );
    const right =
      !!user &&
      !!session &&
      !!account?.password &&
      (await ctx.password.verify({ hash: account.password, password: input.password }));
    if (!right) {
      await tx.delete(schema.sessions).where(eq(schema.sessions.token, input.sessionToken));
      return null;
    }
    return { mustChangePassword: user.must };
  });
}
