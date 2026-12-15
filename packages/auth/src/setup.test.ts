import { createDb, resetDatabase, schema, sql } from "@pragnatics/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Auth, createAuth } from "./auth.ts";
import { addMember, setupCode, setupFirstAdmin } from "./people.ts";

const url = process.env.TEST_DATABASE_URL;
const BASE = "http://127.0.0.1:3999";

describe.skipIf(!url)("first admin setup", () => {
  let conn: ReturnType<typeof createDb>;
  let auth: Auth;
  const users = () =>
    conn.db
      .select({ email: schema.users.email, isAdmin: schema.users.isAdmin })
      .from(schema.users)
      .orderBy(schema.users.email);

  beforeAll(async () => {
    conn = createDb(url as string);
    auth = createAuth({ db: conn.db, secret: "s".repeat(32), publicUrl: BASE });
  });
  beforeEach(async () => {
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  const fields = (code: string) => ({
    code,
    name: "Owner",
    email: "owner@example.com",
    password: "owner password 1",
  });

  it("makes the account and the admin together, or nothing", async () => {
    const code = (await setupCode(conn.db)) ?? "";
    // Something fails halfway (here, the audit row): no account is left behind
    // and the same code still works.
    await conn.db.execute(sql`
      create function refuse_audit() returns trigger language plpgsql as
        $$ begin raise exception 'disk full'; end $$`);
    await conn.db.execute(sql`
      create trigger refuse_audit before insert on audit_log
        for each row execute function refuse_audit()`);
    await expect(setupFirstAdmin(conn.db, auth, fields(code))).rejects.toThrow();
    expect(await users()).toEqual([]);
    expect(await setupCode(conn.db)).toBe(code);
    await conn.db.execute(sql`drop trigger refuse_audit on audit_log`);
    const made = await setupFirstAdmin(conn.db, auth, fields(code));
    expect(made.email).toBe("owner@example.com");
    expect(await users()).toEqual([{ email: "owner@example.com", isAdmin: true }]);
    expect(await setupCode(conn.db)).toBeNull();
    await expect(setupFirstAdmin(conn.db, auth, fields(code))).rejects.toThrow(
      "already has its first admin",
    );
    // The new admin signs in with that password.
    const signIn = await auth.handler(
      new Request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ email: "owner@example.com", password: "owner password 1" }),
      }),
    );
    expect(signIn.status).toBe(200);
  });

  it("a wrong code changes nothing and keeps the code", async () => {
    const code = (await setupCode(conn.db)) ?? "";
    await expect(setupFirstAdmin(conn.db, auth, fields("WRONG"))).rejects.toThrow(
      "That setup code is wrong",
    );
    expect(await users()).toEqual([]);
    expect(await setupCode(conn.db)).toBe(code);
  });

  it("an install with accounts but no admin can still be set up", async () => {
    // An older setup that stopped after the account, before the admin flag.
    await auth.api.signUpEmail({
      body: { email: "owner@example.com", password: "owner password 1", name: "Owner" },
    });
    const [project] = await conn.db.insert(schema.projects).values({ name: "Site" }).returning();
    await addMember(conn.db, auth, "cli", project?.id ?? "", {
      email: "viewer@example.com",
      role: "viewer",
      name: "Viewer",
      password: "viewer password 1",
    });
    const code = await setupCode(conn.db);
    expect(code).not.toBeNull();
    // Someone else's account needs its own password.
    await expect(
      setupFirstAdmin(conn.db, auth, {
        ...fields(code ?? ""),
        email: "viewer@example.com",
        password: "not the password",
      }),
    ).rejects.toThrow("viewer@example.com already has an account. Give its password");
    expect(await setupCode(conn.db)).toBe(code);
    // The owner finishes with the same email and password.
    await setupFirstAdmin(conn.db, auth, fields(code ?? ""));
    expect(await users()).toEqual([
      { email: "owner@example.com", isAdmin: true },
      { email: "viewer@example.com", isAdmin: false },
    ]);
    expect(await setupCode(conn.db)).toBeNull();
  });

  it("two setups at once make one admin", async () => {
    const code = (await setupCode(conn.db)) ?? "";
    const results = await Promise.allSettled([
      setupFirstAdmin(conn.db, auth, fields(code)),
      setupFirstAdmin(conn.db, auth, { ...fields(code), email: "other@example.com" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await users()).filter((u) => u.isAdmin)).toHaveLength(1);
  });
});
