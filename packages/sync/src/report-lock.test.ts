// One caller at a time per Ad Manager report (report-lock.ts): the sync and
// setup checks of one installation take turns with a connector's report.

import { createDb, type Database, resetDatabase } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ReportBusy, reportLock } from "./report-lock.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("report lock", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  it("runs one caller at a time per report; another report is free", async () => {
    const a = reportLock(db, { waitMs: 5000, stepMs: 10 });
    const b = reportLock(db, { waitMs: 5000, stepMs: 10 });
    const order: string[] = [];
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const first = a("report 1", async () => {
      order.push("first starts");
      await held;
      order.push("first ends");
    });
    // Let the first take the lock.
    await new Promise((r) => setTimeout(r, 50));
    const second = b("report 1", async () => {
      order.push("second runs");
    });
    // Another report is not held up.
    expect(await b("report 2", async () => "other report")).toBe("other report");
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(["first starts"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first starts", "first ends", "second runs"]);
  });

  it("gives up after its wait with a clear error, and frees the lock after a failure", async () => {
    const a = reportLock(db, { waitMs: 5000, stepMs: 10 });
    const impatient = reportLock(db, { waitMs: 30, stepMs: 10 });
    await a("report 3", async () => {
      await expect(impatient("report 3", async () => "never")).rejects.toThrow(ReportBusy);
      await expect(impatient("report 3", async () => "never")).rejects.toThrow(
        /try again in a few minutes/,
      );
    });
    await expect(
      a("report 3", async () => {
        throw new Error("the run failed");
      }),
    ).rejects.toThrow("the run failed");
    expect(await impatient("report 3", async () => "free again")).toBe("free again");
  });
});
