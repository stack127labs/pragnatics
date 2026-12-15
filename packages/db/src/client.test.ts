import { describe, expect, it } from "vitest";
import { checkDatabase, createDb } from "./client.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("checkDatabase", () => {
  it("connects and uses UTC for the session", async () => {
    const info = await checkDatabase(url as string);
    expect(info.timeZone).toBe("UTC");
    expect(Number.parseInt(info.serverVersion, 10)).toBeGreaterThanOrEqual(17);
  });
});

describe.skipIf(!url)("createDb readOnly", () => {
  it("starts every session read-only, a new connection too", async () => {
    const { sql, close } = createDb(url as string, { max: 1, readOnly: true });
    try {
      for (let i = 0; i < 2; i++) {
        const [row] = await sql<
          { ro: string }[]
        >`select current_setting('default_transaction_read_only') as ro`;
        expect(row?.ro).toBe("on");
        await expect(sql`create temporary table probe_write (x int)`).rejects.toThrow(
          /read-only transaction/,
        );
        // A new connection (as after a reconnect) is read-only too.
        await sql`select pg_terminate_backend(pg_backend_pid())`.catch(() => {});
      }
    } finally {
      await close();
    }
  });
});
