// Project slugs (migration 0023_project_slugs): made from the name when a
// project is made, unique, kept on rename, and given to existing projects
// when the migration runs.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";
import { projects } from "./schema.ts";
import { resetDatabase } from "./testing.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0022. */
function migrationsUpTo0022() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 22);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

describe.skipIf(!url)("project slugs", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;

  beforeAll(() => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
  });

  afterAll(async () => {
    await conn?.close();
  });

  describe("on new projects", () => {
    beforeAll(async () => {
      await resetDatabase(db);
    });
    beforeEach(async () => {
      await db.execute(sql`truncate projects cascade`);
    });

    const make = async (name: string) =>
      (await db.insert(projects).values({ name }).returning())[0]?.slug;

    it("are made from the name, unique, and kept on rename", async () => {
      expect(await make("Example")).toBe("example");
      expect(await make("Example")).toBe("example-2");
      expect(await make("  Example!! ")).toBe("example-3");
      expect(await make("My Site: Blog & Docs")).toBe("my-site-blog-docs");
      expect(await make("✨✨")).toBe("project");
      expect(await make("")).toBe("project-2");
      expect(await make(`${"a".repeat(47)} b`)).toBe("a".repeat(47));

      const [p] = await db.select().from(projects).where(eq(projects.slug, "example"));
      await db
        .update(projects)
        .set({ name: "Renamed" })
        .where(eq(projects.id, p?.id ?? ""));
      const [after] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, p?.id ?? ""));
      expect(after).toMatchObject({ name: "Renamed", slug: "example" });
    });

    it("take a slug given on insert as the wanted one, made unique (migration 0039)", async () => {
      const given = async (name: string, slug: string) =>
        (await db.insert(projects).values({ name, slug }).returning())[0]?.slug;
      expect(await given("Блог", "blog")).toBe("blog");
      expect(await given("Blog", "blog")).toBe("blog-2");
      expect(await make("Blog")).toBe("blog-3");
      expect(await given("新闻", "project-k3x9q2")).toBe("project-k3x9q2");
    });

    it("stay unique when several are made at once", async () => {
      const slugs = await Promise.all(
        Array.from({ length: 4 }, () =>
          db.transaction(async (tx) => {
            const [made] = await tx.insert(projects).values({ name: "Same" }).returning();
            // Keep the transaction open a moment, as the API does while it adds the maker.
            await tx.execute(sql`select pg_sleep(0.05)`);
            return made?.slug;
          }),
        ),
      );
      expect(slugs.sort()).toEqual(["same", "same-2", "same-3", "same-4"]);
    });
  });

  describe("on existing projects", () => {
    let oldMigrations: string;

    beforeAll(() => {
      oldMigrations = migrationsUpTo0022();
    });
    afterAll(() => {
      rmSync(oldMigrations, { recursive: true, force: true });
    });

    it("are given oldest first by the migration", async () => {
      await db.execute(sql`drop schema if exists drizzle cascade`);
      await db.execute(sql`drop schema public cascade`);
      await db.execute(sql`create schema public`);
      await migrate(db, { migrationsFolder: oldMigrations });
      await db.execute(sql`
        insert into projects (name, created_at) values
          ('Site', '2026-01-02'), ('Site', '2026-01-01'), ('Ünïcode Labs', '2026-01-03'),
          ('---', '2026-01-04')`);
      await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      const rows = await db.execute<{ name: string; slug: string }>(
        sql`select name, slug from projects order by created_at`,
      );
      expect(rows.map((r) => r.slug)).toEqual(["site", "site-2", "n-code-labs", "project"]);
    });
  });
});
