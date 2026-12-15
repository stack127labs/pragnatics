import { addTestConnector, createDb, eq, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setUmamiAddressAccess, umamiAddressReview } from "./umami-address.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("Umami connectors added before address checks", () => {
  let conn: ReturnType<typeof createDb>;
  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  it("lists only unmarked Umami connectors, and each mark takes it off the list", async () => {
    const [p] = await conn.db.insert(schema.projects).values({ name: "Site" }).returning();
    const add = (name: string, config: Record<string, unknown>, type = "umami") =>
      addTestConnector(conn.db, p?.id ?? "", { type, name, config });
    const legacy = await add("legacy", { baseUrl: "https://u.example.com", websiteId: "w1" });
    const legacyFalse = await add("legacy-false", {
      baseUrl: "https://v.example.com",
      publicOnly: false,
    });
    await add("guarded", { baseUrl: "https://w.example.com", publicOnly: true });
    await add("admin", { baseUrl: "http://10.0.0.5", privateAllowed: { by: "admin x", at: "t" } });
    await add("gsc", { siteUrl: "sc-domain:example.com" }, "gsc");
    const listed = await umamiAddressReview(conn.db);
    expect(listed.map((r) => r.name)).toEqual(["legacy", "legacy-false"]);
    expect(listed[0]).toMatchObject({ id: legacy.id, baseUrl: "https://u.example.com" });

    await setUmamiAddressAccess(conn.db, legacy.id, "public-only", "cli");
    await setUmamiAddressAccess(conn.db, legacyFalse.id, "allow-private", "admin y");
    expect(await umamiAddressReview(conn.db)).toEqual([]);
    const configs = await conn.db
      .select({ id: schema.connectors.id, config: schema.connectors.config })
      .from(schema.connectors);
    const of = (id: string) => configs.find((c) => c.id === id)?.config;
    expect(of(legacy.id)).toEqual({
      baseUrl: "https://u.example.com",
      websiteId: "w1",
      publicOnly: true,
    });
    expect(of(legacyFalse.id)).toEqual({
      baseUrl: "https://v.example.com",
      privateAllowed: { by: "admin y", at: expect.any(String) },
    });
    // Marked again the other way: one mark only.
    await setUmamiAddressAccess(conn.db, legacy.id, "allow-private", "cli");
    const [again] = await conn.db
      .select({ config: schema.connectors.config })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, legacy.id));
    expect(again?.config.publicOnly).toBeUndefined();
    expect(again?.config.privateAllowed).toMatchObject({ by: "cli" });
    await expect(
      setUmamiAddressAccess(conn.db, "00000000-0000-4000-8000-000000000000", "public-only", "cli"),
    ).rejects.toThrow(/No Umami connector/);
  });
});
