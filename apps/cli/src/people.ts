// CLI commands for accounts, project members, starting passwords and the
// audit log. Whoever runs the CLI on the server can already read the
// database, so these act with full rights, like an admin ("cli" in the audit
// log). Passwords are never command-line arguments: they come from an
// environment variable or a prompt.

import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import {
  AccountNeeded,
  addMember,
  auditLog,
  type Caller,
  createAuth,
  deleteUser,
  findUser,
  listMembers,
  listUsers,
  removeMember,
  setAdmin,
  setMemberRole,
  setStartingPassword,
  setupCode,
} from "@pragnatics/auth";
import { type createDb, requireEnv } from "@pragnatics/db";

type Conn = ReturnType<typeof createDb>;
type Values = Record<string, string | boolean | undefined>;

const need = (v: Values, name: string) => {
  const value = v[name];
  if (typeof value !== "string" || !value) throw new Error(`Missing --${name}`);
  return value;
};

const publicUrl = () =>
  (
    process.env.PRAGNATICS_PUBLIC_URL ||
    `http://127.0.0.1:${process.env.PRAGNATICS_API_PORT ?? 3100}`
  ).replace(/\/$/, "");

const authFor = (conn: Conn) =>
  createAuth({ db: conn.db, secret: requireEnv("BETTER_AUTH_SECRET"), publicUrl: publicUrl() });

/** A password from the environment variable named by --password-env, never from the command line. */
const passwordFromEnv = (v: Values) => {
  const name = v["password-env"];
  if (name === undefined) return undefined;
  if (typeof name !== "string" || !name) throw new Error("Missing --password-env VARIABLE_NAME");
  const value = process.env[name];
  if (!value) throw new Error(`The environment variable ${name} is empty or not set`);
  return value;
};

/** Asks for a password without showing what is typed (or reads one line from a pipe). */
async function promptPassword(question: string) {
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  try {
    return await new Promise<string>((resolve) => {
      rl.question(question, (answer) => resolve(answer));
      muted = true;
    });
  } finally {
    rl.close();
    if (process.stdin.isTTY) process.stdout.write("\n");
  }
}

export async function showSetupCode(conn: Conn) {
  const code = await setupCode(conn.db);
  console.log(
    code
      ? `Setup code: ${code}\nOpen ${publicUrl()}/setup to make the first account (the admin).`
      : "This Pragnatics server already has an admin, so there is no setup code. Sign in, or ask an admin or a manager to make you an account.",
  );
}

export async function user(conn: Conn, action: string, v: Values) {
  if (action === "list") {
    for (const u of await listUsers(conn.db))
      console.log(`${u.email}  ${u.name}${u.isAdmin ? "  (admin)" : ""}  ${u.id}`);
    return;
  }
  const target = await findUser(conn.db, need(v, "email"));
  if (action === "set-password") {
    const password =
      passwordFromEnv(v) ?? (await promptPassword(`New starting password for ${target.email}: `));
    await setStartingPassword(conn.db, authFor(conn), "cli", target.id, password);
    console.log(
      `Set a new starting password for ${target.email} and signed them out everywhere. Give it to them yourself: they must change it when they sign in.`,
    );
  } else if (action === "admin") {
    await setAdmin(conn.db, "cli", target.id, v.off !== true);
    console.log(`${target.email} is ${v.off === true ? "no longer an admin" : "now an admin"}.`);
  } else if (action === "delete") {
    await deleteUser(conn.db, "cli", target.id);
    console.log(`Deleted ${target.email} with their sessions, keys and app approvals.`);
  } else throw new Error("Use user list, set-password, admin [--off] or delete");
}

export async function member(conn: Conn, action: string, v: Values) {
  const projectId = need(v, "project");
  if (action === "list") {
    const admin: Caller = {
      userId: "",
      email: "cli",
      isAdmin: true,
      via: "session",
      access: "write",
      projects: "all",
    };
    for (const m of await listMembers(conn.db, admin, projectId))
      console.log(`${m.email}  ${m.role}`);
    return;
  }
  if (action === "add") {
    let added: Awaited<ReturnType<typeof addMember>>;
    try {
      added = await addMember(conn.db, authFor(conn), "cli", projectId, {
        email: need(v, "email"),
        role: need(v, "role"),
        name: typeof v.name === "string" ? v.name : undefined,
        password: passwordFromEnv(v),
      });
    } catch (error) {
      if (error instanceof AccountNeeded)
        throw new Error(
          "No account with this email yet. Add --name NAME and --password-env VARIABLE_NAME to create one.",
        );
      throw error;
    }
    const { member: m } = added;
    console.log(
      added.created
        ? `Made an account for ${m.email} and added it as ${m.role}. Give them the starting password yourself: they must change it when they sign in.`
        : `Added ${m.email} as ${m.role}.`,
    );
    return;
  }
  const target = await findUser(conn.db, need(v, "email"));
  if (action === "role") {
    await setMemberRole(conn.db, "cli", projectId, target.id, need(v, "role"));
    console.log(`${target.email} is now ${need(v, "role")}.`);
  } else if (action === "remove") {
    await removeMember(conn.db, "cli", projectId, target.id);
    console.log(`Removed ${target.email}. Their keys and apps lose this project at once.`);
  } else throw new Error("Use member list, add, role or remove");
}

export async function audit(conn: Conn, v: Values) {
  const rows = await auditLog(conn.db, { limit: Number(v.limit ?? 50) });
  for (const r of rows.reverse())
    console.log(
      `${r.at.toISOString()}  ${r.actor}  ${r.action}${r.projectId ? `  project ${r.projectId}` : ""}${r.targetUserId ? `  user ${r.targetUserId}` : ""}  ${JSON.stringify(r.details)}`,
    );
}
