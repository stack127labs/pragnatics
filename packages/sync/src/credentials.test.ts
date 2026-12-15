// Key fallback through the real Umami client, against a local Umami that
// refuses one key with HTTP 401.

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createConnector } from "@pragnatics/connectors";
import { encryptSecret } from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  type Database,
  linkConnector,
  resetDatabase,
  saveCredential,
  schema,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NoKeyWorks, withKeys } from "./credentials.ts";

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const GOOD = "umami-key-good";
const REVOKED = "umami-key-revoked";

let server: Server;
let base = "";
const seen: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const key = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    seen.push(key);
    const ok = key === GOOD && req.url?.startsWith("/api/websites/site-1/stats");
    res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        ok
          ? { pageviews: 5, visitors: 2, visits: 3, bounces: 1, totaltime: 60 }
          : { error: "Unauthorized" },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe.skipIf(!url)("key fallback", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
  });

  afterAll(async () => {
    await conn?.close();
  });

  it("marks a key Umami refuses (401) and reads with the next one", async () => {
    await db.execute(sql`truncate projects, connectors cascade`);
    const [site, other] = await db
      .insert(schema.projects)
      .values([{ name: "Site" }, { name: "Other" }])
      .returning();
    const config = { baseUrl: base, websiteId: "site-1" };
    const connector = await addTestConnector(
      db,
      site?.id as string,
      { type: "umami", name: "Umami", config },
      encryptSecret(JSON.stringify({ apiKey: GOOD }), secretKey),
    );
    // The newest key is tried first while no key has worked yet: the revoked one.
    await linkConnector(db, other?.id as string, connector.id);
    await saveCredential(
      db,
      connector.id,
      other?.id as string,
      encryptSecret(JSON.stringify({ apiKey: REVOKED }), secretKey),
    );
    const read = (secret: string | null) =>
      createConnector("umami", config, secret).readTotals(
        new Date("2026-11-20T00:00:00Z"),
        new Date("2026-11-21T00:00:00Z"),
      );

    const totals = await withKeys(db, connector, secretKey, () => {}, read);
    expect(totals).toMatchObject({ pageviews: 5, visits: 3 });
    expect(seen).toEqual([REVOKED, GOOD]);
    const keys = await db.execute<{ name: string; ok: boolean; error: string | null }>(sql`
      select p.name, k.last_ok_at is not null as ok, k.last_error as error
      from connector_credentials k join projects p on p.id = k.project_id order by p.name`);
    expect(keys).toEqual([
      {
        name: "Other",
        ok: false,
        error:
          "Umami refused the credentials: HTTP 401, the service didn't accept the key. The key may be wrong, expired or revoked: save a working key for this connection.",
      },
      { name: "Site", ok: true, error: null },
    ]);

    // With no good key left, the run fails and names every refused key.
    await db.execute(sql`delete from connector_credentials where project_id = ${site?.id}`);
    await expect(withKeys(db, connector, secretKey, () => {}, read)).rejects.toThrow(NoKeyWorks);
  });
});
