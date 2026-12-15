import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import {
  analyticsConnector,
  assertConnectorFits,
  ConnectorNotAllowed,
  ConnectorNotFound,
  connectorsOfProject,
  deleteConnector,
  linkConnector,
  pauseReason,
  projectPageRules,
  propertiesOverlap,
  removeCredential,
  saveCredential,
  searchBehind,
  searchCommonNewest,
  searchCoverageNote,
  searchNewestRead,
  setPrimary,
  setTrafficAccess,
  sourceKey,
  unlinkConnector,
  updateConnectorStatus,
} from "./connectors.ts";
import { bingDaily, connectors, projectConnectors, projects } from "./schema.ts";
import { addTestConnector, resetDatabase } from "./testing.ts";

const url = process.env.TEST_DATABASE_URL;

describe("connector keys", () => {
  it("are the same for the same connector however it is typed", () => {
    expect(
      sourceKey("umami", { baseUrl: " https://Umami.Example.com// ", websiteId: "ABC-1" }),
    ).toBe("https://umami.example.com|abc-1");
    expect(sourceKey("bing", { siteUrl: "https://site.com/" })).toBe("https://site.com/");
    expect(sourceKey("gsc", { siteUrl: "sc-domain:site.com" })).toBe("sc-domain:site.com");
    expect(sourceKey("github", { repo: "labs/one", repoId: 42 })).toBe("42");
    expect(() => sourceKey("umami", { baseUrl: "https://u.com" })).toThrow(/needs websiteId/);
    expect(() => sourceKey("ftp", {})).toThrow(ConnectorNotAllowed);
  });
});

describe("search properties", () => {
  it("overlap when they can count the same searches", () => {
    const gsc = (a: string, b: string) => propertiesOverlap("gsc", a, b);
    // A domain property covers its host, its subdomains and every path.
    expect(gsc("sc-domain:example.com", "https://www.example.com/blog/")).toBe(true);
    expect(gsc("sc-domain:example.com", "sc-domain:shop.example.com")).toBe(true);
    expect(gsc("sc-domain:example.com", "sc-domain:example.de")).toBe(false);
    expect(gsc("sc-domain:example.com", "https://notexample.com/")).toBe(false);
    // URL prefixes: one path inside the other, on one host and scheme.
    expect(gsc("https://example.com/", "https://example.com/blog/")).toBe(true);
    expect(gsc("https://example.com/blog/", "https://example.com/shop/")).toBe(false);
    expect(gsc("http://example.com/", "https://example.com/")).toBe(false);
    expect(gsc("https://example.com/", "https://www.example.com/")).toBe(false);
    // Bing counts both schemes of a host as one site.
    expect(propertiesOverlap("bing", "http://example.com/", "https://example.com/")).toBe(true);
    expect(propertiesOverlap("bing", "https://example.com/", "https://example.de/")).toBe(false);
  });
});

describe("combined search days", () => {
  const read = (
    own: string | null,
    cursor: string | null,
    lent: string | null = null,
    lentAt: string | null = lent === null ? null : cursor,
  ) => ({ read: own, cursor, lent, lentAt });

  it("borrows only the newest day another connector's full daily read read", () => {
    // A and B finished full reads up to the 20th; C, quiet since the 15th,
    // finished its own read after theirs: it is read up to the 20th.
    expect(
      searchNewestRead([
        read("2026-11-20", "2026-11-22T08:00:00Z", "2026-11-20"),
        read("2026-11-20", "2026-11-22T08:30:00Z", "2026-11-20"),
        read("2026-11-15", "2026-11-22T09:00:00Z", "2026-11-15"),
      ]),
    ).toEqual(["2026-11-20", "2026-11-20", "2026-11-20"]);
    // Cut short: A's run of the 23rd stored the 21st (newest first) and ran
    // out of time, so its cursor and its saved day stay at the full run of
    // the 22nd. Its own stored 21st counts for A, but C does not borrow it.
    expect(
      searchNewestRead([
        read("2026-11-21", "2026-11-22T08:00:00Z", "2026-11-20"),
        read("2026-11-21", "2026-11-22T08:30:00Z", "2026-11-20"),
        read("2026-11-15", "2026-11-22T09:00:00Z", "2026-11-15"),
      ]),
    ).toEqual(["2026-11-21", "2026-11-21", "2026-11-20"]);
    // A full read that finished after C's lends nothing to C.
    expect(
      searchNewestRead([
        read("2026-11-21", "2026-11-23T08:00:00Z", "2026-11-21"),
        read("2026-11-15", "2026-11-22T09:00:00Z", "2026-11-15"),
      ]),
    ).toEqual(["2026-11-21", "2026-11-15"]);
    // No full read yet (no cursor): only its own days.
    expect(
      searchNewestRead([
        read("2026-11-20", "2026-11-22T08:00:00Z", "2026-11-20"),
        read("2026-11-15", null),
      ]),
    ).toEqual(["2026-11-20", "2026-11-15"]);
  });

  it("does not let a connector days behind hold the newest day back", () => {
    const cursors = [
      { cursor: "2026-11-22T08:00:00Z" },
      { cursor: "2026-11-22T08:30:00Z" },
      { cursor: "2026-11-18T09:00:00Z" },
    ];
    // More than 3 days before the newest other read: behind.
    expect(searchBehind(cursors)).toEqual([false, false, true]);
    expect(
      searchCommonNewest(["2026-11-20", "2026-11-20", "2026-11-15"], [false, false, true]),
    ).toBe("2026-11-20");
    // 3 days or less: not behind, it holds the day back.
    expect(
      searchBehind([{ cursor: "2026-11-22T08:00:00Z" }, { cursor: "2026-11-19T08:00:00Z" }]),
    ).toEqual([false, false]);
    // Never read in full while another was: behind. None read: none behind.
    expect(searchBehind([{ cursor: "2026-11-22T08:00:00Z" }, { cursor: null }])).toEqual([
      false,
      true,
    ]);
    expect(searchBehind([{ cursor: null }, { cursor: null }])).toEqual([false, false]);
    // Every connector with a day behind: the earliest of them all.
    expect(searchCommonNewest([null, "2026-11-15"], [false, true])).toBe("2026-11-15");
  });

  it("names a connector behind and the last day it covers", () => {
    const site = (name: string) => ({ id: name, name, site: `sc-domain:${name}.com` });
    const note = searchCoverageNote(
      "gsc",
      [
        { ...site("A"), firstDay: "2026-11-01", newestDay: "2026-11-20" },
        { ...site("C"), firstDay: "2026-11-01", newestDay: "2026-11-15", behind: true },
      ],
      "2026-11-20",
    );
    expect(note).toMatch(
      /"C" \(sc-domain:C\.com\) is behind: its last full daily read finished more than 3 days/,
    );
    expect(note).toMatch(/included only up to 2026-11-15, the last day it covers/);
    expect(note).toMatch(/ends at the newest day the other connectors have in common, 2026-11-20/);
  });
});

describe.skipIf(!url)("shared connectors", () => {
  let db: Database;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 3 });
    db = conn.db;
    close = conn.close;
    await resetDatabase(db);
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    await db.execute(sql`truncate projects, connectors cascade`);
  });

  const project = async (name: string, type?: "website" | "github") => {
    const [row] = await db
      .insert(projects)
      .values({ name, ...(type ? { type } : {}) })
      .returning();
    return row?.id as string;
  };
  const make = async (
    type: string,
    name: string,
    rules: { hostnames?: string[]; config?: Record<string, unknown> } = {},
  ) => {
    const [row] = await db
      .insert(connectors)
      .values({ type, name, sourceKey: name, ...rules })
      .returning();
    return row?.id as string;
  };
  const statusOf = async (id: string) =>
    (await db.select({ status: connectors.status }).from(connectors).where(sql`id = ${id}`))[0]
      ?.status;

  it("makes website projects by default and refuses unknown types", async () => {
    const id = await project("Site");
    const [row] = await db.select({ type: projects.type }).from(projects);
    expect(row?.type).toBe("website");
    await expect(
      db.execute(sql`update projects set type = 'app' where id = ${id}`),
    ).rejects.toThrow();
  });

  it("allows any number of analytics connectors, and Search Console and Bing properties that do not overlap", async () => {
    const site = await project("Site");
    await linkConnector(db, site, await make("umami", "Umami A"));
    await linkConnector(db, site, await make("umami", "Umami B"));
    await assertConnectorFits(db, site, "umami");
    const gsc = (name: string, siteUrl: string) => make("gsc", name, { config: { siteUrl } });
    const bing = (name: string, siteUrl: string) => make("bing", name, { config: { siteUrl } });
    // Two sites of one project (example.com and example.de) each have their own.
    await linkConnector(db, site, await gsc("GSC com", "sc-domain:example.com"));
    await linkConnector(db, site, await gsc("GSC de", "https://www.example.de/"));
    await linkConnector(db, site, await bing("Bing com", "https://www.example.com/"));
    await linkConnector(db, site, await bing("Bing de", "https://www.example.de/"));
    // A URL-prefix property inside a domain property counts the same searches: refused.
    await expect(
      linkConnector(db, site, await gsc("GSC blog", "https://blog.example.com/")),
    ).rejects.toThrow(
      'https://blog.example.com/ overlaps sc-domain:example.com ("GSC com"), which "Site" already has',
    );
    await expect(
      assertConnectorFits(db, site, "gsc", undefined, "https://www.example.de/shop/"),
    ).rejects.toThrow(/overlaps https:\/\/www.example.de\//);
    // Bing counts both schemes of a host as one site.
    await expect(
      assertConnectorFits(db, site, "bing", undefined, "http://www.example.com/"),
    ).rejects.toThrow(/overlaps/);
    await assertConnectorFits(db, site, "gsc", undefined, "https://example.fr/");
    await assertConnectorFits(db, site, "bing", undefined, "https://example.org/");
    await expect(assertConnectorFits(db, site, "github")).rejects.toThrow(
      /website project. GitHub repos go in a GitHub project/,
    );
  });

  it("allows only GitHub repos, as many as needed, in a GitHub project", async () => {
    const labs = await project("Labs", "github");
    await linkConnector(db, labs, await make("github", "one"));
    await assertConnectorFits(db, labs, "github");
    await expect(assertConnectorFits(db, labs, "umami")).rejects.toThrow(
      /GitHub project, which has only GitHub repos/,
    );
    await expect(assertConnectorFits(db, labs, "bing")).rejects.toThrow(ConnectorNotAllowed);
  });

  it("links one connector to several projects, but only once to each", async () => {
    const a = await project("A");
    const b = await project("B");
    const umami = await make("umami", "Shared Umami");
    expect(await linkConnector(db, a, umami)).toEqual({ primary: true });
    expect(await linkConnector(db, b, umami)).toEqual({ primary: true });
    await expect(linkConnector(db, a, umami)).rejects.toThrow('"A" already has "Shared Umami"');
  });

  it("keeps the first analytics connector primary until the owner changes it", async () => {
    const site = await project("Site");
    const first = await make("umami", "First");
    const second = await make("umami", "Second");
    const bing = await make("bing", "Bing");
    await linkConnector(db, site, bing);
    await linkConnector(db, site, first);
    await linkConnector(db, site, second);
    const primary = async () => (await connectorsOfProject(db, site)).find((s) => s.primary)?.name;
    expect(await primary()).toBe("First");
    expect((await analyticsConnector(db, site)).name).toBe("First");
    expect((await analyticsConnector(db, site, "second")).name).toBe("Second");
    expect((await analyticsConnector(db, site, second)).primary).toBe(false);
    await expect(analyticsConnector(db, site, "Bing")).rejects.toThrow(
      /No website analytics connector "Bing" in this project. Connectors: "First"/,
    );

    await setPrimary(db, site, second);
    expect(await primary()).toBe("Second");
    await expect(setPrimary(db, site, bing)).rejects.toThrow(/Only a website analytics connector/);
    await expect(setPrimary(db, site, await make("umami", "Elsewhere"))).rejects.toThrow(
      ConnectorNotFound,
    );
  });

  it("makes the oldest remaining analytics connector primary when the primary is removed", async () => {
    const site = await project("Site");
    const a = await make("umami", "A");
    const b = await make("umami", "B");
    const c = await make("umami", "C");
    for (const id of [a, b, c]) {
      await linkConnector(db, site, id);
      await saveCredential(db, id, site, "key");
    }
    await setPrimary(db, site, c);
    expect(await unlinkConnector(db, site, c)).toMatchObject({
      wasPrimary: true,
      primary: { id: a, name: "A" },
    });
    expect(await unlinkConnector(db, site, b)).toMatchObject({ wasPrimary: false, primary: null });
    expect(await unlinkConnector(db, site, a)).toMatchObject({ wasPrimary: true, primary: null });
    await expect(analyticsConnector(db, site)).rejects.toThrow(
      /No website analytics connector in this project/,
    );
  });

  it("removes a project's key with its link and pauses a connector that needs one", async () => {
    const a = await project("A");
    const b = await project("B");
    const umami = await make("umami", "Shared");
    await linkConnector(db, a, umami);
    await linkConnector(db, b, umami);
    await saveCredential(db, umami, a, "key-a");
    await updateConnectorStatus(db, [umami]);
    expect(await statusOf(umami)).toBe("active");

    await unlinkConnector(db, a, umami);
    expect(await statusOf(umami)).toBe("paused");
    expect(await pauseReason(db, umami)).toMatch(/it needs a key/);

    await saveCredential(db, umami, b, "key-b");
    await updateConnectorStatus(db, [umami]);
    expect(await statusOf(umami)).toBe("active");
    await removeCredential(db, umami, b);
    await updateConnectorStatus(db, [umami]);
    expect(await statusOf(umami)).toBe("paused");
  });

  it("syncs a GitHub repo without a key, and pauses a connector no project uses", async () => {
    const labs = await project("Labs", "github");
    const repo = await make("github", "labs/one");
    await linkConnector(db, labs, repo);
    await updateConnectorStatus(db, [repo]);
    expect(await statusOf(repo)).toBe("active");
    await unlinkConnector(db, labs, repo);
    expect(await statusOf(repo)).toBe("paused");
    expect(await pauseReason(db, repo)).toMatch(/no project uses it/);
  });

  it("deletes a connector and its data only when no project uses it", async () => {
    const site = await project("Site");
    const bing = await make("bing", "Bing");
    await linkConnector(db, site, bing);
    await db
      .insert(bingDaily)
      .values({ connectorId: bing, day: "2026-11-20", clicks: 1, impressions: 2 });
    await expect(deleteConnector(db, bing)).rejects.toThrow(/Still used by "Site"/);
    await unlinkConnector(db, site, bing);
    expect(await db.$count(bingDaily)).toBe(1);
    expect(await deleteConnector(db, bing)).toEqual({ name: "Bing" });
    expect(await db.$count(bingDaily)).toBe(0);
  });

  it("lets only one of two overlapping Bing links made at once into a project", async () => {
    const site = await project("Site");
    const [a, b] = [
      await make("bing", "Bing A", { config: { siteUrl: "https://www.example.com/" } }),
      await make("bing", "Bing B", { config: { siteUrl: "https://www.example.com/blog/" } }),
    ];
    let firstLinked = () => {};
    let finish = () => {};
    const linkedOnce = new Promise<void>((resolve) => {
      firstLinked = resolve;
    });
    const canFinish = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = db.transaction(async (tx) => {
      await linkConnector(tx, site, a);
      firstLinked();
      await canFinish;
    });
    await linkedOnce;
    const second = db.transaction((tx) => linkConnector(tx, site, b));
    second.catch(() => {});
    // The second waits on the project's lock, then sees the first link.
    for (let waited = 0; ; waited += 20) {
      const [row] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      if (row?.n) break;
      if (waited > 5000) throw new Error("The second link did not wait");
      await new Promise((r) => setTimeout(r, 20));
    }
    finish();
    await first;
    await expect(second).rejects.toThrow(
      'https://www.example.com/blog/ overlaps https://www.example.com/ ("Bing A")',
    );
  });

  it("never deletes a connector while a link to it is being made", async () => {
    const site = await project("Site");
    const bing = await make("bing", "Bing");
    let linked = () => {};
    let finish = () => {};
    const isLinked = new Promise<void>((resolve) => {
      linked = resolve;
    });
    const canFinish = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const linking = db.transaction(async (tx) => {
      await linkConnector(tx, site, bing);
      linked();
      await canFinish;
    });
    await isLinked;
    const deleting = db.transaction((tx) => deleteConnector(tx, bing));
    deleting.catch(() => {});
    // The delete waits for the link's transaction.
    for (let waited = 0; ; waited += 20) {
      const [row] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      if (row?.n) break;
      if (waited > 5000) throw new Error("The delete never waited for the link");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    finish();
    await linking;
    await expect(deleting).rejects.toThrow(/Still used by "Site"/);
    expect(await statusOf(bing)).toBe("active");
  });

  it("keeps traffic access per project link, only for GitHub, and drops it with the key", async () => {
    const a = await project("A", "github");
    const b = await project("B", "github");
    const repo = await make("github", "labs/one");
    await linkConnector(db, a, repo, { trafficAccess: true });
    await linkConnector(db, b, repo);
    const access = async () =>
      (
        await db
          .select({ project: projectConnectors.projectId, access: projectConnectors.trafficAccess })
          .from(projectConnectors)
          .orderBy(projectConnectors.createdAt)
      ).map((r) => r.access);
    expect(await access()).toEqual([true, false]);
    await saveCredential(db, repo, b, "key-b");
    // An answer for a key that was removed or replaced since must not grant access.
    await setTrafficAccess(db, repo, b, true, "key-b-old");
    expect(await access()).toEqual([true, false]);
    await setTrafficAccess(db, repo, b, true, "key-b");
    expect(await access()).toEqual([true, true]);
    await removeCredential(db, repo, b);
    expect(await access()).toEqual([true, false]);
    await setTrafficAccess(db, repo, b, true, "key-b");
    expect(await access()).toEqual([true, false]);

    const site = await project("Site");
    await linkConnector(db, site, await make("umami", "Umami"), { trafficAccess: true });
    const [umamiLink] = await db
      .select({ access: projectConnectors.trafficAccess })
      .from(projectConnectors)
      .where(sql`project_id = ${site}`);
    expect(umamiLink?.access).toBe(false);
  });

  it("uses the primary's page rules for the project, else its first website connector's", async () => {
    const site = await project("Site");
    expect(await projectPageRules(db, site)).toEqual({
      connectorId: null,
      hostnames: [],
      lowercasePaths: true,
      queryAllowlist: [],
      mergeSlashes: true,
      mergeHostnames: false,
    });
    await linkConnector(db, site, await make("bing", "Bing", { hostnames: ["bing.site.com"] }));
    expect((await projectPageRules(db, site)).hostnames).toEqual(["bing.site.com"]);
    const umami = await addTestConnector(db, site, {
      type: "umami",
      name: "Umami",
      hostnames: ["site.com"],
    });
    expect(await projectPageRules(db, site)).toMatchObject({
      connectorId: umami.id,
      hostnames: ["site.com"],
    });
  });
});
