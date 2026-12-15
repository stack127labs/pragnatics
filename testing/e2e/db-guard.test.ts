import { describe, expect, it } from "vitest";
import {
  assertSafeConnectedDatabase,
  assertSafeTestDatabaseUrl,
  isSafeTestDbName,
} from "./db-guard.ts";

describe("E2E test database safety guard", () => {
  it("accepts disposable test and e2e database URLs", () => {
    expect(assertSafeTestDatabaseUrl("postgres:///pragnatics_test")).toBe("pragnatics_test");
    expect(
      assertSafeTestDatabaseUrl("postgres://pragnatics:pw@127.0.0.1:5432/pragnatics_e2e_123"),
    ).toBe("pragnatics_e2e_123");
    expect(assertSafeTestDatabaseUrl("postgresql:///site-test")).toBe("site-test");
    expect(isSafeTestDbName("test")).toBe(true);
    expect(isSafeTestDbName("e2e")).toBe(true);
  });

  it("refuses non-test database names, invalid URLs, and non-postgres protocols", () => {
    expect(() => assertSafeTestDatabaseUrl("not-a-url")).toThrow(/valid postgres:\/\/ URL/);
    expect(() => assertSafeTestDatabaseUrl("http://127.0.0.1/pragnatics_test")).toThrow(
      /must use postgres/,
    );
    for (const bad of [
      "postgres:///",
      "postgres:///pragnatics",
      "postgres:///pragnatics_dev",
      "postgres:///site_dev",
      "postgres:///fake_prod_db",
      "postgres:///latest",
    ]) {
      expect(() => assertSafeTestDatabaseUrl(bad), bad).toThrow(/Refusing to reset database/);
    }
  });

  it("rejects ?database= and ?dbname= query overrides that bypass the URL path", () => {
    for (const bypass of [
      "postgres:///placeholder_test?database=site_dev",
      "postgres:///placeholder_test?DATABASE=pragnatics_dev",
      "postgres:///placeholder_test?dbname=site_dev",
      "postgresql://127.0.0.1:5432/pragnatics_e2e?DbName=prod",
    ]) {
      expect(() => assertSafeTestDatabaseUrl(bypass), bypass).toThrow(/query parameter/);
    }
  });

  it("verifies current_database() matches the expected disposable test database", async () => {
    const fakeDb = (name: string) => ({
      execute: async () => [{ name }] as never,
    });

    await expect(
      assertSafeConnectedDatabase(fakeDb("pragnatics_test"), "pragnatics_test"),
    ).resolves.toBeUndefined();

    await expect(
      assertSafeConnectedDatabase(fakeDb("site_dev"), "pragnatics_test"),
    ).rejects.toThrow(/Refusing to reset connected database "site_dev"/);

    await expect(
      assertSafeConnectedDatabase(fakeDb("other_test"), "pragnatics_test"),
    ).rejects.toThrow(/Refusing to reset connected database "other_test"/);
  });
});
