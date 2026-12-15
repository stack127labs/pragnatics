// Writers of page keys and the page rules re-count, at the same time:
// the site reader and
// group pages added by hand never save a key built with rules that changed
// meanwhile, so no old key is left behind with no re-count to fix it.
// Here, as the API and worker use them together.

import {
  addTestConnector,
  createDb,
  type Database,
  eq,
  linkConnector,
  resetDatabase,
  schema,
  sql,
} from "@pragnatics/db";
import type { Fetcher } from "@pragnatics/site-reader";
import { readSite } from "@pragnatics/site-reader";
import { addPages, addRule } from "@pragnatics/stats";
import {
  addConnector,
  changeProjectPageRules,
  recountPageKeys,
  type SetupClients,
} from "@pragnatics/sync";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const url = process.env.TEST_DATABASE_URL;

/** A promise to wait on, and the function that ends the wait. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe.skipIf(!url)("page keys written while the page rules change", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId: string;
  let connectorId: string;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 6 });
    db = conn.db;
    await resetDatabase(db);
  });
  afterAll(async () => {
    await conn?.close();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Docs" }).returning();
    projectId = project?.id as string;
    // A case-sensitive site: /Guide is its own page.
    const c = await addTestConnector(db, projectId, {
      name: "Docs Umami",
      type: "umami",
      hostnames: ["example.com"],
      lowercasePaths: false,
    });
    connectorId = c.id;
  });

  /** Makes paths case-insensitive and runs the re-count to its end. */
  const lowercase = async () => {
    await changeProjectPageRules(db, projectId, { lowercasePaths: true });
    expect((await recountPageKeys(db, connectorId)).status).toBe("done");
  };
  const sitePageKeys = async () =>
    (
      await db
        .select({ key: schema.sitePages.pageKey })
        .from(schema.sitePages)
        .where(eq(schema.sitePages.projectId, projectId))
    )
      .map((r) => r.key)
      .sort();
  const groupKeys = async (groupId: string) =>
    (
      await db
        .select({ key: schema.pageGroupPages.pageKey })
        .from(schema.pageGroupPages)
        .where(eq(schema.pageGroupPages.groupId, groupId))
    )
      .map((r) => r.key)
      .sort();

  /** A site whose sitemap lists /Guide; the sitemap answer waits for `wait` when given. */
  const site = (wait?: { reached: () => void; opened: Promise<void> }): Fetcher => ({
    setGap() {},
    async get(address) {
      if (address.endsWith("/robots.txt"))
        return {
          status: 200,
          location: null,
          finalUrl: address,
          body: "User-agent: *\nSitemap: https://example.com/sitemap.xml",
        };
      if (address.endsWith("/sitemap.xml")) {
        if (wait) {
          wait.reached();
          await wait.opened;
        }
        return {
          status: 200,
          location: null,
          finalUrl: address,
          body: "<urlset><url><loc>https://example.com/Guide</loc></url></urlset>",
        };
      }
      return { status: 200, location: null, finalUrl: address, body: "<html></html>" };
    },
  });

  it("a site read under way when the rules change saves nothing with the old ones, and leaves the re-read asked for", async () => {
    const [group] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Sitemap" })
      .returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: group?.id as string, kind: "sitemap", value: "sitemap.xml" });
    const reached = gate();
    const release = gate();
    const reading = readSite(db, projectId, {
      deadline: new Date(Date.now() + 60_000),
      fetcher: site({ reached: reached.open, opened: release.opened }),
    });
    // The reader has its rules (case kept) and is reading the sitemap.
    await reached.opened;
    await lowercase();
    release.open();
    const result = await reading;
    expect(result.status).toBe("stopped");
    expect(result.reason).toMatch(/page rules changed/);
    // No /Guide, and the read the re-count asked for still happens.
    expect(await sitePageKeys()).toEqual([]);
    const [state] = await db
      .select()
      .from(schema.siteReaderState)
      .where(eq(schema.siteReaderState.projectId, projectId));
    expect(state?.sitemapsReadAt ?? null).toBeNull();
    // The next read uses the new rules.
    const again = await readSite(db, projectId, {
      deadline: new Date(Date.now() + 60_000),
      fetcher: site(),
    });
    expect(again.status).toBe("done");
    expect(await sitePageKeys()).toEqual(["/guide"]);
    expect(await groupKeys(group?.id as string)).toEqual(["/guide"]);
  });

  /**
   * `db` whose transactions hold their insert (until `release`), once it is
   * reached: a writer that has built its keys and not saved them yet.
   */
  const holding = (reached: () => void, release: Promise<void>): Database => {
    const hold = <T extends object>(tx: T): T =>
      new Proxy(tx, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (prop !== "insert") return typeof value === "function" ? value.bind(target) : value;
          return (...args: unknown[]) => {
            const insert = (
              value as (...a: unknown[]) => { values: (...v: unknown[]) => object }
            ).apply(target, args);
            return {
              values: (...v: unknown[]) => {
                const query = insert.values(...v) as {
                  onConflictDoNothing: () => Promise<unknown>;
                };
                return {
                  onConflictDoNothing: () => {
                    reached();
                    return release.then(() => query.onConflictDoNothing());
                  },
                };
              },
            };
          };
        },
      });
    return new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction")
          return (run: (tx: unknown) => Promise<unknown>) =>
            target.transaction((tx) => run(hold(tx)));
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Database;
  };

  it("pages added by hand while the rules change are saved before the change, and the re-count moves them", async () => {
    const [group] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Guides" })
      .returning();
    const reached = gate();
    const release = gate();
    const adding = addPages(holding(reached.open, release.opened), projectId, "Guides", [
      "/FreshGuide",
    ]);
    await reached.opened;
    // The change waits for the add (it holds the project's page rules).
    let changed = false;
    const change = changeProjectPageRules(db, projectId, { lowercasePaths: true }).then(() => {
      changed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(changed).toBe(false);
    release.open();
    expect((await adding).added).toBe(1);
    await change;
    expect((await recountPageKeys(db, connectorId)).status).toBe("done");
    expect(await groupKeys(group?.id as string)).toEqual(["/freshguide"]);
  });

  it("a rule added while the rules change gets the new spelling from the re-count", async () => {
    const [group] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Blog" })
      .returning();
    const reached = gate();
    const release = gate();
    const adding = addRule(
      holding(reached.open, release.opened),
      projectId,
      "Blog",
      "starts_with",
      "/Blog",
    );
    await reached.opened;
    const change = changeProjectPageRules(db, projectId, { lowercasePaths: true });
    release.open();
    await adding;
    await change;
    expect((await recountPageKeys(db, connectorId)).status).toBe("done");
    const rules = await db
      .select({ value: schema.pageGroupRules.value })
      .from(schema.pageGroupRules)
      .where(eq(schema.pageGroupRules.groupId, group?.id as string));
    expect(rules.map((r) => r.value)).toEqual(["/blog"]);
  });

  it("a connector added while the rules change is saved with the new rules", async () => {
    const reached = gate();
    const release = gate();
    // The add waits at its transaction, after it has asked the service.
    const paused = new Proxy(db, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== "transaction") return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          reached.open();
          await release.opened;
          return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        };
      },
    });
    const clients = {
      umami: () => ({
        website: async () => ({ name: "Docs", domain: "example.com" }),
        stats: async () => ({ pageviews: 1, visitors: 1, visits: 1, bounces: 0, totaltime: 1 }),
      }),
    } as unknown as SetupClients;
    const adding = addConnector(
      paused,
      projectId,
      {
        type: "umami",
        url: "https://umami.example.com",
        websiteId: "6f0c5a1e-2b7d-4c3a-9e8f-1a2b3c4d5e6f",
        auth: { apiKey: "test-key" },
      },
      Buffer.alloc(32, 7).toString("base64"),
      {},
      clients,
    );
    await reached.opened;
    await lowercase();
    release.open();
    const added = await adding;
    expect(added.pageRulesFromPrimary).toBe(true);
    const rows = await db
      .select({
        id: schema.connectors.id,
        lowercasePaths: schema.connectors.lowercasePaths,
        recount: schema.connectors.pageKeysRecount,
      })
      .from(schema.connectors);
    expect(rows).toHaveLength(2);
    // Both keep the rules as changed; nothing waits to be counted again.
    expect(rows.map((r) => r.lowercasePaths)).toEqual([true, true]);
    expect(rows.map((r) => r.recount)).toEqual([null, null]);
  });
  it("linking a connector already in Pragnatics stops when a project joins the rules meanwhile", async () => {
    // A connector in another project, with other page rules.
    const [theirs] = await db.insert(schema.projects).values({ name: "Shop" }).returning();
    const websiteId = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
    const shared = await addTestConnector(db, theirs?.id as string, {
      name: "Shop Umami",
      type: "umami",
      sourceKey: `https://umami.example.com|${websiteId}`,
      config: { baseUrl: "https://umami.example.com", websiteId },
      hostnames: ["example.com"],
      lowercasePaths: true,
    });
    const [joiner] = await db.insert(schema.projects).values({ name: "Joiner" }).returning();
    const reached = gate();
    const release = gate();
    // The add waits inside its transaction after it has read who shares the
    // page rules (two reads), before its first lock (the third statement run).
    let runs = 0;
    const pauseThird = <T extends object>(tx: T): T =>
      new Proxy(tx, {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (prop !== "execute") return typeof value === "function" ? value.bind(target) : value;
          return async (...args: unknown[]) => {
            runs += 1;
            if (runs === 3) {
              reached.open();
              await release.opened;
            }
            return (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        },
      });
    const paused = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction")
          return (run: (tx: unknown) => Promise<unknown>) =>
            target.transaction((tx) => run(pauseThird(tx)));
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof db;
    const clients = {
      umami: () => ({
        website: async () => ({ name: "Shop", domain: "example.com" }),
        stats: async () => ({ pageviews: 1, visitors: 1, visits: 1, bounces: 0, totaltime: 1 }),
      }),
    } as unknown as SetupClients;
    const adding = addConnector(
      paused,
      projectId,
      {
        type: "umami",
        url: "https://umami.example.com",
        websiteId,
        auth: { apiKey: "test-key" },
      },
      Buffer.alloc(32, 7).toString("base64"),
      { pageRules: "project" },
      clients,
    );
    await reached.opened;
    // Meanwhile this project's connector is linked to a third project, whose
    // page rules the add has not locked.
    await linkConnector(db, joiner?.id as string, connectorId);
    release.open();
    await expect(adding).rejects.toThrow(/changed meanwhile/);
    // Nothing changed: no link, and the shared connector keeps its rules.
    const links = await db
      .select()
      .from(schema.projectConnectors)
      .where(eq(schema.projectConnectors.connectorId, shared.id));
    expect(links).toHaveLength(1);
    const [row] = await db
      .select({ lowercasePaths: schema.connectors.lowercasePaths })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, shared.id));
    expect(row?.lowercasePaths).toBe(true);
  });
});
