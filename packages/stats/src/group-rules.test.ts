// Page group path rules are written like page keys (pathRuleValue in
// @pragnatics/core), so a rule typed with an encoded path matches the pages it
// names: `/caf%C3%A9/` is `/café`, as pageviews store it.

import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addRule, createGroup, listGroups, removeRule } from "./groups.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("page group path rules", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Menu" }).returning();
    projectId = project?.id as string;
    await addTestConnector(db, projectId, {
      name: "Menu Umami",
      type: "umami",
      hostnames: ["example.com"],
      lowercasePaths: true,
    });
  });
  afterAll(async () => {
    await conn?.close();
  });

  it("stores an encoded path rule in the spelling page keys use", async () => {
    await createGroup(db, projectId, "Café");
    expect(await addRule(db, projectId, "Café", "starts_with", "/caf%C3%A9/")).toEqual({
      kind: "starts_with",
      value: "/café",
    });
    expect(await addRule(db, projectId, "Café", "exclude_starts_with", "/CAF%C3%A9/Old/")).toEqual({
      kind: "exclude_starts_with",
      value: "/café/old",
    });
    // A byte kept encoded keeps its capital hex (page keys write %2F, never %2f).
    expect(await addRule(db, projectId, "Café", "contains", "a%2fb")).toEqual({
      kind: "contains",
      value: "a%2Fb",
    });
    const [g] = await listGroups(db, projectId);
    expect(g?.rules).toEqual([
      { kind: "contains", value: "a%2Fb" },
      { kind: "exclude_starts_with", value: "/café/old" },
      { kind: "starts_with", value: "/café" },
    ]);
    // Removed as typed, or as shown.
    await removeRule(db, projectId, "Café", "starts_with", "/caf%C3%A9/");
    await removeRule(db, projectId, "Café", "contains", "a%2Fb");
    expect((await listGroups(db, projectId))[0]?.rules).toEqual([
      { kind: "exclude_starts_with", value: "/café/old" },
    ]);
  });
});
