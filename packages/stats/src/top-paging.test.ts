// Top lists and group page lists are searched, sorted and paged in the
// counting copy (DuckDB). Each page must be exactly what the JavaScript
// search and sort (matcher, orderRows: the code that did it before) give on
// the whole list: same rows, same order, ties included.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnalyticsEngine,
  markAllAnalytics,
  refreshAllAnalytics,
  refreshAnalytics,
} from "@pragnatics/analytics";
import { ingestBatch, type PageviewRecord, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { and, eq, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addPages, addRule, createGroup, groupPages } from "./groups.ts";
import { top } from "./stats.ts";
import { compareText, matcher, orderRows, topOrder } from "./top-order.ts";

const url = process.env.TEST_DATABASE_URL;

let seed = 5;
const rnd = () => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return seed / 4294967296;
};
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)] as T;

// Pages whose order differs by case, accents, other scripts, and characters
// past U+FFFF (JavaScript's `<` sorts them before U+E000–U+FFFF).
const PAGES = [
  "/Café",
  "/café",
  "/caf%C3%A9",
  "/ΟΔΟΣ",
  "/οδος",
  "/İstanbul",
  "/istanbul",
  "/😀",
  "/ﬁle",
  "/Ｆull",
  "/a-b",
  "/a/b",
  "/A",
  "/a_b",
  "/",
  "/Blog",
  "/blog",
  "/blog/x",
  "/docs/setup",
  "/pricing",
  "/10",
  "/9",
  "/ä",
  "/ae",
  ...Array.from({ length: 220 }, (_, i) => `/p/${["a", "B", "é", "x"][i % 4]}${i}`),
];

type Row = Record<string, unknown> & { value: string | null };
type List = { rows: Row[]; more: boolean };

describe.skipIf(!url)("top lists and group pages, paged in the counting copy", () => {
  let conn: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let totalsProject = "";
  let totalsId = "";
  const now = new Date("2026-11-21T12:00:00Z");
  const s = () => ({ db: conn.db, analytics });

  beforeAll(async () => {
    conn = createDb(url as string);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-paging-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(conn.db);
    const { db } = conn;
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC" })
      .returning();
    projectId = project?.id as string;
    const connectorId = (
      await addTestConnector(db, projectId, {
        name: "Analytics",
        type: "umami",
        hostnames: ["example.com"],
      })
    ).id;
    const visitors = Array.from({ length: 150 }, (_, i) => ({
      sourceVisitorId: `u${i}`,
      firstSeenAt: new Date("2026-11-01T01:00:00Z"),
      lastSeenAt: new Date("2026-11-20T23:00:00Z"),
      country: pick(["IN", "US", "GB", null, "fr"]),
      device: "desktop",
    }));
    const visits: RawBatch["visits"] = [];
    const pageviews: PageviewRecord[] = [];
    for (let i = 0; i < 500; i++) {
      const who = pick(visitors).sourceVisitorId;
      const at = Date.parse(
        `2026-11-${String(2 + Math.floor(rnd() * 18)).padStart(2, "0")}T10:00:00Z`,
      );
      const n = 1 + Math.floor(rnd() * rnd() * 3);
      visits.push({
        sourceVisitId: `v${i}`,
        sourceVisitorId: who,
        startedAt: new Date(at),
        endedAt: new Date(at + (n - 1) * 30_000),
      });
      for (let k = 0; k < n; k++)
        pageviews.push({
          sourcePageviewId: `p${i}-${k}`,
          sourceVisitId: `v${i}`,
          sourceVisitorId: who,
          viewedAt: new Date(at + k * 30_000),
          hostname: "example.com",
          urlPath: rnd() < 0.3 ? (PAGES[Math.floor(rnd() * 24)] as string) : pick(PAGES),
        });
    }
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["example.com"], lowercasePaths: false, queryAllowlist: [] },
        },
        { visitors, visits, pageviews, events: [] },
      ),
    );
    await createGroup(db, projectId, "Blog");
    await addRule(db, projectId, "Blog", "starts_with", "/p");
    await addRule(db, projectId, "Blog", "exclude_ends_with", "7");
    await addPages(db, projectId, "Blog", ["/listed-only", "/Café", "/😀", "/Ｆull", "/ﬁle"]);
    await addPages(db, projectId, "Blog", ["/listed-only", "/imported", "/p/a0"], "import");
    await refreshAllAnalytics(conn, { dir });

    // Totals days: pages with tied numbers and some unknown visits.
    const [tp] = await db.insert(schema.projects).values({ name: "Totals site" }).returning();
    totalsProject = tp?.id as string;
    totalsId = (
      await addTestConnector(db, totalsProject, {
        type: "ga4",
        name: "Totals",
        config: { propertyId: "1", timeZone: "UTC", currency: "USD" },
      })
    ).id;
    const days = Array.from({ length: 5 }, (_, i) => `2026-11-0${i + 1}`);
    await db.insert(schema.totalsDays).values(
      days.map((date) => ({
        connectorId: totalsId,
        date,
        visitors: 100,
        visits: 120,
        pageviews: 200,
      })),
    );
    for (const date of days)
      await db.insert(schema.totalsBreakdowns).values(
        PAGES.slice(0, 150)
          .filter(() => rnd() < 0.7)
          .map((path) => ({
            connectorId: totalsId,
            date,
            kind: "page" as const,
            path,
            pageKey: path,
            title: "t",
            pageviews: Math.floor(rnd() * 3),
            visitors: 1 + Math.floor(rnd() * 2),
            visits: rnd() < 0.05 ? null : Math.floor(rnd() * 3),
            engagementSeconds: 1,
            keyEvents: Math.floor(rnd() * 2),
          })),
      );
    await markAllAnalytics(conn, totalsId);
    await refreshAnalytics(conn, totalsId, { dir });
  }, 60_000);

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const WINDOWS = [
    [10, 0],
    [10, 7],
    [25, 100],
    [1000, 0],
    [5, 5000],
  ] as const;

  /**
   * Every page of the list against matcher and orderRows on the whole list,
   * with the list's own order (`rank`) breaking ties.
   */
  async function compare(
    ask: (q: Record<string, unknown>) => Promise<List>,
    sorts: string[],
    rank: (a: Row, b: Row) => number,
  ) {
    const all = (await ask({ limit: 1000 })).rows;
    expect(all.length).toBeGreaterThan(100);
    let checked = 0;
    for (const sort of [undefined, ...sorts])
      for (const dir of sort ? [undefined, "asc", "desc"] : [undefined])
        for (const search of [undefined, "a", "é", "ΟΔΟΣ", "İ", "😀", "/P/"])
          for (const [limit, offset] of WINDOWS) {
            const order = topOrder({ by: "page", sort, dir, search });
            const keep = matcher("page", order.search);
            const want = orderRows(
              all.filter((r) => keep(r.value)),
              order,
              rank,
            );
            const got = await ask({ sort, dir, search, limit, offset });
            const where = JSON.stringify({ sort, dir, search, limit, offset });
            expect(got.rows, where).toEqual(want.slice(offset, offset + limit));
            expect(got.more, where).toBe(want.length > offset + limit);
            checked++;
          }
    return checked;
  }

  it("raw days: every page of every order and search is the JavaScript order's", async () => {
    const ask = async (q: Record<string, unknown>) =>
      (await top(s(), {
        projectId,
        now,
        range: { from: "2026-11-01", to: "2026-11-20" },
        by: "page",
        ...q,
      })) as unknown as List;
    // The raw list's own order: visitors, pageviews, then the page by compareText.
    const rank = (a: Row, b: Row) =>
      ((b.visitors as number) ?? 0) - ((a.visitors as number) ?? 0) ||
      ((b.pageviews as number) ?? 0) - ((a.pageviews as number) ?? 0) ||
      compareText(String(a.value), String(b.value));
    const sorts = ["value", "visitors", "pageviews", "visits", "bounceRate", "entries", "exits"];
    // Every sort with every direction, search and window.
    expect(await compare(ask, sorts, rank)).toBe((1 + sorts.length * 3) * 7 * WINDOWS.length);
  }, 120_000);

  it("totals days: every page of every order and search is the JavaScript order's", async () => {
    const ask = async (q: Record<string, unknown>) =>
      (await top(s(), {
        projectId: totalsProject,
        now,
        range: { from: "2026-11-01", to: "2026-11-05" },
        by: "page",
        ...q,
      })) as unknown as List;
    // The totals list's own order: pageviews (else visits, else events), then the page.
    const rank = (a: Row, b: Row) => {
      const n = (r: Row) =>
        (r.pageviews as number | null) ?? (r.visits as number | null) ?? (r.events as number) ?? 0;
      return n(b) - n(a) || compareText(String(a.value), String(b.value));
    };
    await compare(ask, ["value", "visitors", "pageviews", "visits", "keyEvents"], rank);
  }, 120_000);

  it("group pages: every page, source and search is the JavaScript sort's", async () => {
    const ask = (q: Record<string, unknown>) => groupPages(s(), projectId, "Blog", { now, ...q });
    const all = await ask({ limit: 1000 });
    const keys = all.pages.map((p) => p.page);
    // Sorted as JavaScript sorts strings: by UTF-16 code units.
    expect(keys).toEqual([...keys].sort());
    expect(keys).toContain("/😀");
    expect(keys).toContain("/listed-only");
    expect(all.total).toBe(keys.length);
    for (const source of [undefined, "manual", "import"])
      for (const search of [undefined, "a", "é", "P/", "😀"])
        for (const [limit, offset] of WINDOWS) {
          const want = all.pages.filter(
            (p) =>
              (!source || p.how.includes(source)) &&
              (!search || p.page.toLowerCase().includes(search.toLowerCase())),
          );
          const got = await ask({ source, search, limit, offset });
          const where = JSON.stringify({ source, search, limit, offset });
          expect(got.pages, where).toEqual(want.slice(offset, offset + limit));
          expect(got.total, where).toBe(want.length);
          expect(got.more, where).toBe(want.length > offset + limit);
          expect(got.excluded, where).toEqual(all.excluded);
        }
    expect(all.excluded.count).toBeGreaterThan(0);
  }, 120_000);

  it("totals days: a refresh between the ranking and the numbers never fails the list", async () => {
    const ask = async () =>
      (await top(s(), {
        projectId: totalsProject,
        now,
        range: { from: "2026-11-01", to: "2026-11-05" },
        by: "page",
        limit: 5,
      })) as unknown as List;
    const before = await ask();
    const first = before.rows[0]?.value as string;
    const { totalsBreakdowns } = schema;
    const ofFirst = and(
      eq(totalsBreakdowns.connectorId, totalsId),
      eq(totalsBreakdowns.pageKey, first),
    );
    const removed = await conn.db.select().from(totalsBreakdowns).where(ofFirst);
    expect(removed.length).toBeGreaterThan(0);
    // Right after the ranking query, a sync removes the top page and swaps in
    // the new Parquet files (the writer's real atomic replacement).
    const query = analytics.query.bind(analytics);
    let refreshed = 0;
    analytics.query = (async (id: string, q: SQL, o?: object) => {
      const got = await query(id, q, o);
      if (!refreshed && new PgDialect().sqlToQuery(q).sql.includes("select x.key from")) {
        refreshed++;
        await conn.db.delete(totalsBreakdowns).where(ofFirst);
        await markAllAnalytics(conn, totalsId);
        await refreshAnalytics(conn, totalsId, { dir });
      }
      return got;
    }) as typeof analytics.query;
    try {
      const during = await ask();
      expect(refreshed).toBe(1);
      // Ranked again on the new copy: the same list as asked after the refresh.
      expect(during.rows.map((r) => r.value)).not.toContain(first);
      analytics.query = query;
      expect(during).toEqual(await ask());
    } finally {
      analytics.query = query;
      await conn.db.insert(totalsBreakdowns).values(removed);
      await markAllAnalytics(conn, totalsId);
      await refreshAnalytics(conn, totalsId, { dir });
    }
    expect(await ask()).toEqual(before);
  }, 60_000);
});
