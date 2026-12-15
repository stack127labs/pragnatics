import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { runMigrations } from "./migrate.ts";
import { ensurePartitions, PARTITIONED_TABLES, partitionName } from "./partitions.ts";
import {
  bingDaily,
  bingPages,
  bingSiteIssues,
  connectors,
  eventProperties,
  events,
  pageGroupRules,
  pageGroups,
  pageviews,
  projectConnectors,
  projects,
  visitors,
  visits,
} from "./schema.ts";
import { addTestConnector, resetDatabase } from "./testing.ts";

const url = process.env.TEST_DATABASE_URL;

/** First row of a query result; fails the test if there is none. */
function first<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("Expected at least one row");
  return row;
}

/** Postgres error code of a failed query (drizzle wraps the driver error in `cause`). */
async function pgErrorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code;
  }
}

describe.skipIf(!url)("database schema", () => {
  let db: Database;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    // Start from an empty database every run.
    await resetDatabase(db);
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    await db.execute(sql`truncate projects, connectors cascade`);
  });

  /** Creates a project, connector, visitor and visit to attach rows to. */
  async function fixture() {
    const project = first(await db.insert(projects).values({ name: "Test site" }).returning());
    const connector = await addTestConnector(db, project.id, {
      type: "umami",
      name: "Test Umami",
      saltPeriod: "month",
    });
    const at = new Date("2026-11-20T10:00:00Z");
    const base = { connectorId: connector.id };
    const visitor = first(
      await db
        .insert(visitors)
        .values({ ...base, sourceVisitorId: "v-1", firstSeenAt: at, lastSeenAt: at })
        .returning(),
    );
    const visit = first(
      await db
        .insert(visits)
        .values({
          ...base,
          visitorId: visitor.id,
          sourceVisitId: "visit-1",
          startedAt: at,
          endedAt: at,
        })
        .returning(),
    );
    return { project, connector, ref: { ...base, visitId: visit.id, visitorId: visitor.id } };
  }

  type Ref = Awaited<ReturnType<typeof fixture>>["ref"];

  const pageview = (ref: Ref, id: string, viewedAt: Date) => ({
    ...ref,
    sourcePageviewId: id,
    viewedAt,
    urlPath: "/blog/post",
    pageKey: "/blog/post",
  });

  const event = (ref: Ref, id: string, occurredAt: Date, name = "signup") => ({
    ...ref,
    sourceEventId: id,
    occurredAt,
    name,
  });

  async function partitionOf(table: string, column: string, value: string) {
    const rows = await db.execute<{ part: string }>(
      sql`select tableoid::regclass::text as part from ${sql.identifier(table)} where ${sql.identifier(column)} = ${value}`,
    );
    return rows[0]?.part;
  }

  it("creates every table, with pageviews, events and event_properties partitioned", async () => {
    const tables = await db.execute<{ name: string }>(
      sql`select tablename as name from pg_tables where schemaname = 'public' and tablename !~ '_y[0-9]{4}m[0-9]{2}$' order by 1`,
    );
    expect(tables.map((t) => t.name)).toEqual([
      "accounts",
      "ad_daily",
      "ad_day_state",
      "ad_metric_groups",
      "ad_oauth_flows",
      "ad_pages",
      "ad_pages_next",
      "analytics_dirty",
      "apikey",
      "audit_log",
      "bing_backlinks",
      "bing_crawl_daily",
      "bing_daily",
      "bing_page_terms",
      "bing_pages",
      "bing_positions",
      "bing_site_issues",
      "bing_sitemaps",
      "bing_term_daily",
      "bing_terms",
      "bing_url_info",
      "connector_credentials",
      "connectors",
      "event_properties",
      "events",
      "ga4_export_rows",
      "github_code_frequency",
      "github_commits",
      "github_contributors",
      "github_discussions",
      "github_forks",
      "github_issues",
      "github_languages",
      "github_popular",
      "github_release_assets",
      "github_releases",
      "github_repo_daily",
      "github_runs",
      "github_stars",
      "github_traffic",
      "gsc_appearance",
      "gsc_branded",
      "gsc_countries",
      "gsc_daily",
      "gsc_day_state",
      "gsc_devices",
      "gsc_hourly",
      "gsc_pages",
      "gsc_queries",
      "gsc_query_pages",
      "gsc_sitemaps",
      "gsc_url_inspection",
      "history_copies",
      "jwks",
      "oauth_access_token",
      "oauth_client",
      "oauth_client_assertion",
      "oauth_client_resource",
      "oauth_consent",
      "oauth_grants",
      "oauth_refresh_token",
      "oauth_resource",
      "page_group_pages",
      "page_group_rules",
      "page_groups",
      "pageviews",
      "project_connectors",
      "project_members",
      "project_order",
      "projects",
      "rate_limit",
      "raw_changes",
      "sessions",
      "setup_code",
      "site_links",
      "site_pages",
      "site_reader_state",
      "site_sitemap_files",
      "sync_check_values",
      "sync_checks",
      "sync_rejects",
      "sync_runs",
      "sync_state",
      "sync_window_work",
      "tag_hit_counts",
      "tag_salts",
      "totals_breakdowns",
      "totals_day_state",
      "totals_days",
      "totals_hours",
      "totals_hours_stage",
      "totals_period_visitors",
      "totals_range_visitors",
      "users",
      "verifications",
      "visitors",
      "visits",
    ]);

    const partitioned = await db.execute<{ name: string }>(
      sql`select c.relname as name from pg_partitioned_table p join pg_class c on c.oid = p.partrelid order by 1`,
    );
    expect(partitioned.map((p) => p.name)).toEqual(["event_properties", "events", "pageviews"]);
  });

  it("creates partitions for the current and next month during migration", async () => {
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const rows = await db.execute<{ name: string }>(
      sql`select tablename as name from pg_tables where tablename ~ '_y[0-9]{4}m[0-9]{2}$'`,
    );
    const names = rows.map((r) => r.name);
    for (const table of PARTITIONED_TABLES) {
      expect(names).toContain(partitionName(table, now));
      expect(names).toContain(partitionName(table, next));
    }
  });

  it("running migrations again changes nothing", async () => {
    await expect(runMigrations(db)).resolves.toBeUndefined();
  });

  it("removes a service's text from stored errors, and a second run changes nothing", async () => {
    const [project] = await db.insert(projects).values({ name: "Site" }).returning();
    const connector = await addTestConnector(
      db,
      project?.id as string,
      {
        type: "ga4",
        name: "GA4",
        config: {
          bigQuery: {
            status: "no_access",
            message:
              "The key (k) cannot read p.d: BigQuery jobs.query failed: HTTP 403 Access Denied: user private-1. Give it roles.",
          },
        },
      },
      "v1.x.y.z",
    );
    const errors = [
      'GET /api/x failed: HTTP 401 {"error":"private-1"}',
      'GET host/api/x could not connect: Unexpected token, "private-1" is not valid JSON',
      "BigQuery query failed: Unrecognized name private-1",
      "Google's answer to events has 20 of 30 rows Pragnatics cannot read (first: bad eventCount: private-1). Check for a Pragnatics update.",
      // Already in Pragnatics' words: kept.
      "GET host/api/x could not connect: ECONNREFUSED",
      "Run time limit reached",
    ];
    for (const error of errors)
      await db.execute(
        sql`insert into sync_runs (connector_id, trigger, status, error) values (${connector.id}, 'manual', 'failed', ${error})`,
      );
    await db.execute(
      sql`update connector_credentials set last_error = ${errors[0]} where connector_id = ${connector.id}`,
    );
    for (const [id, reason] of [
      ["r1", "bad eventCount: private-1"],
      ["r2", "keys.0: bad date: private-1"],
      ["r3", "eventCount is not a number"],
    ])
      await db.execute(
        sql`insert into sync_rejects (connector_id, kind, source_id, reason) values (${connector.id}, 'event', ${id}, ${reason})`,
      );
    const trim = readFileSync(new URL("../sql/trim-stored-errors.sql", import.meta.url), "utf8");
    const stored = async () => ({
      runs: (await db.execute<{ error: string }>(sql`select error from sync_runs order by id`)).map(
        (r) => r.error,
      ),
      key: first(
        await db.execute<{ e: string }>(sql`select last_error as e from connector_credentials`),
      ).e,
      bigQuery: first(
        await db.execute<{ m: string }>(
          sql`select config->'bigQuery'->>'message' as m from connectors`,
        ),
      ).m,
      rejects: (
        await db.execute<{ reason: string }>(
          sql`select reason from sync_rejects order by source_id`,
        )
      ).map((r) => r.reason),
    });
    await db.execute(sql.raw(trim));
    const once = await stored();
    expect(once).toEqual({
      runs: [
        "GET /api/x failed: HTTP 401 (details removed)",
        "GET host/api/x could not connect (details removed)",
        "BigQuery query failed (details removed)",
        "Google's answer to events has 20 of 30 rows Pragnatics cannot read (first: bad eventCount (details removed)). Check for a Pragnatics update.",
        "GET host/api/x could not connect: ECONNREFUSED",
        "Run time limit reached",
      ],
      key: "GET /api/x failed: HTTP 401 (details removed)",
      bigQuery:
        "The key (k) cannot read p.d: BigQuery jobs.query failed: HTTP 403 (details removed)",
      rejects: [
        "bad eventCount (details removed)",
        "keys.0: bad date (details removed)",
        "eventCount is not a number",
      ],
    });
    // The migration runs the same statements.
    const migration = readFileSync(
      new URL("../migrations/0024_history_copies.sql", import.meta.url),
      "utf8",
    ).replaceAll("--> statement-breakpoint", "");
    for (const line of trim.split("\n").filter((l) => l.startsWith("UPDATE")))
      expect(migration).toContain(line);
    // Running it again changes nothing, and a message in Pragnatics' words stays.
    const setMessage = (m: string) =>
      db.execute(
        sql`update connectors set config = jsonb_set(config, '{bigQuery,message}', to_jsonb(${m}::text))`,
      );
    for (const kept of [
      "x: HTTP 403 PERMISSION_DENIED accessDenied. Give it roles.",
      "Pragnatics could not read the property's BigQuery links (GA4 Admin API v1alpha): HTTP 403 PERMISSION_DENIED. Turn on the Admin API.",
      "Pragnatics could not read the property's BigQuery links (GA4 Admin API v1alpha): HTTP 403. Turn on the Admin API.",
    ]) {
      await setMessage(kept);
      await db.execute(sql.raw(trim));
      expect(await stored()).toEqual({ ...once, bigQuery: kept });
    }
    // Google's own words before such an ending are still removed.
    await setMessage("x: HTTP 403 Request had private-1 denied. Turn on the Admin API.");
    await db.execute(sql.raw(trim));
    expect((await stored()).bigQuery).toBe("x: HTTP 403 (details removed)");
    await setMessage("x: HTTP 403 Permission denied. Give it roles.");
    await db.execute(sql.raw(trim));
    expect((await stored()).bigQuery).toBe("x: HTTP 403 (details removed)");
  });

  it("creates history partitions on demand for all three tables, and only once", async () => {
    const from = new Date("2026-07-11T00:00:00Z");
    const to = new Date("2026-09-30T00:00:00Z");
    expect(await ensurePartitions(db, from, to)).toBe(9); // 3 months x 3 tables
    expect(await ensurePartitions(db, from, to)).toBe(0);
  });

  it("stores rows in their UTC month's partition", async () => {
    const { ref } = await fixture();
    await ensurePartitions(db, new Date("2026-07-01T00:00:00Z"), new Date("2026-08-01T00:00:00Z"));
    // Last second of July in UTC, and the very start of August.
    const endOfJuly = new Date("2026-07-31T23:59:59Z");
    const startOfAugust = new Date("2026-08-01T00:00:00Z");

    await db.insert(pageviews).values(pageview(ref, "p-july", endOfJuly));
    await db.insert(pageviews).values(pageview(ref, "p-aug", startOfAugust));
    expect(await partitionOf("pageviews", "source_pageview_id", "p-july")).toBe(
      "pageviews_y2026m07",
    );
    expect(await partitionOf("pageviews", "source_pageview_id", "p-aug")).toBe(
      "pageviews_y2026m08",
    );

    const e = first(
      await db
        .insert(events)
        .values(event(ref, "e-july", endOfJuly))
        .returning(),
    );
    await db.insert(eventProperties).values({
      eventId: e.id,
      occurredAt: e.occurredAt,
      key: "plan",
      valueType: "text",
      textValue: "pro",
    });
    expect(await partitionOf("events", "source_event_id", "e-july")).toBe("events_y2026m07");
    expect(await partitionOf("event_properties", "key", "plan")).toBe("event_properties_y2026m07");
  });

  it("refuses rows for a month that has no partition yet", async () => {
    const { ref } = await fixture();
    const old = new Date("2020-01-15T00:00:00Z");
    // 23514: no partition of the table found for the row
    expect(await pgErrorCode(db.insert(pageviews).values(pageview(ref, "p-old", old)))).toBe(
      "23514",
    );
    expect(await pgErrorCode(db.insert(events).values(event(ref, "e-old", old)))).toBe("23514");
  });

  it("never duplicates rows when the same data is imported twice", async () => {
    const { ref } = await fixture();
    const at = new Date("2026-11-20T10:00:00Z");
    await ensurePartitions(db, at, at);
    for (let i = 0; i < 2; i++) {
      await db
        .insert(pageviews)
        .values({ ...pageview(ref, "p-1", at), pageTitle: `Title ${i}` })
        .onConflictDoUpdate({
          target: [pageviews.connectorId, pageviews.sourcePageviewId, pageviews.viewedAt],
          set: { pageTitle: sql`excluded.page_title` },
        });
      await db
        .insert(events)
        .values(event(ref, "e-1", at))
        .onConflictDoNothing({
          target: [events.connectorId, events.sourceEventId, events.occurredAt],
        });
    }
    const rows = await db.select().from(pageviews);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.pageTitle).toBe("Title 1");
    expect(await db.$count(events)).toBe(1);
  });

  it("keeps the same service ID from different connectors apart", async () => {
    const { project } = await fixture();
    const other = await addTestConnector(db, project.id, { type: "umami", name: "Second Umami" });
    const at = new Date("2026-11-20T10:00:00Z");
    await db.insert(visitors).values({
      connectorId: other.id,
      sourceVisitorId: "v-1", // same service ID as the fixture's visitor
      firstSeenAt: at,
      lastSeenAt: at,
    });
    expect(await db.$count(visitors)).toBe(2);
  });

  it("stores event properties only with a value matching their type", async () => {
    const { ref } = await fixture();
    const e = first(
      await db
        .insert(events)
        .values(event(ref, "e-1", new Date("2026-11-20T10:00:00Z"), "engaged_visit"))
        .returning(),
    );
    const base = { eventId: e.id, occurredAt: e.occurredAt };

    await db.insert(eventProperties).values([
      { ...base, key: "seconds", valueType: "number", numberValue: "30" },
      { ...base, key: "content_type", valueType: "text", textValue: "article" },
    ]);
    expect(await db.$count(eventProperties)).toBe(2);

    // Wrong value column for the type.
    expect(
      await pgErrorCode(
        db
          .insert(eventProperties)
          .values({ ...base, key: "bad", valueType: "number", textValue: "30" }),
      ),
    ).toBe("23514");
    // Same key twice on one event.
    expect(
      await pgErrorCode(
        db
          .insert(eventProperties)
          .values({ ...base, key: "seconds", valueType: "number", numberValue: "45" }),
      ),
    ).toBe("23505");
    // A property must point at a real event (same id and time).
    expect(
      await pgErrorCode(
        db.insert(eventProperties).values({
          ...base,
          occurredAt: new Date("2026-11-21T10:00:00Z"),
          key: "orphan",
          valueType: "text",
          textValue: "x",
        }),
      ),
    ).toBe("23503");
  });

  it("rejects values outside the allowed lists", async () => {
    expect(
      await pgErrorCode(
        db.insert(projects).values({ name: "Bad", type: "spaceship" as "website" }),
      ),
    ).toBe("23514");
    const { connector } = await fixture();
    expect(
      await pgErrorCode(
        db.insert(bingSiteIssues).values({
          connectorId: connector.id,
          kind: "weather" as "crawl_issue",
          item: "x",
          day: "2026-11-20",
        }),
      ),
    ).toBe("23514");
  });

  it("keeps one Bing row per connector and day or week, and deletes them with the connector", async () => {
    const { connector } = await fixture();
    const ref = { connectorId: connector.id };
    await db.insert(bingDaily).values({ ...ref, day: "2026-11-20", clicks: 1, impressions: 2 });
    expect(
      await pgErrorCode(
        db.insert(bingDaily).values({ ...ref, day: "2026-11-20", clicks: 3, impressions: 4 }),
      ),
    ).toBe("23505");
    await db.insert(bingPages).values({
      ...ref,
      week: "2026-11-20",
      page: "https://site.com/a",
      pageKey: "/a",
      clicks: 1,
      impressions: 2,
      position: 3.5,
    });
    const [row] = await db.select().from(bingPages);
    expect(row).toMatchObject({ week: "2026-11-20", position: 3.5 });
    await db.delete(connectors).where(eq(connectors.id, connector.id));
    expect(await db.$count(bingDaily)).toBe(0);
    expect(await db.$count(bingPages)).toBe(0);
  });

  it("deleting an event deletes its properties", async () => {
    const { ref } = await fixture();
    const e = first(
      await db
        .insert(events)
        .values(event(ref, "e-1", new Date("2026-11-20T10:00:00Z")))
        .returning(),
    );
    await db.insert(eventProperties).values({
      eventId: e.id,
      occurredAt: e.occurredAt,
      key: "plan",
      valueType: "text",
      textValue: "pro",
    });
    await db.delete(events).where(eq(events.id, e.id));
    expect(await db.$count(eventProperties)).toBe(0);
  });

  it("deleting a project keeps its connectors' data; deleting the connector deletes it", async () => {
    const { project, connector, ref } = await fixture();
    const at = new Date("2026-11-20T10:00:00Z");
    await db.insert(pageviews).values(pageview(ref, "p-1", at));
    const e = first(
      await db
        .insert(events)
        .values(event(ref, "e-1", at))
        .returning(),
    );
    await db.insert(eventProperties).values({
      eventId: e.id,
      occurredAt: e.occurredAt,
      key: "plan",
      valueType: "text",
      textValue: "pro",
    });

    await db.delete(projects).where(eq(projects.id, project.id));
    for (const table of [connectors, visitors, visits, pageviews, events, eventProperties])
      expect(await db.$count(table)).toBe(1);
    expect(await db.$count(projectConnectors)).toBe(0);

    await db.delete(connectors).where(eq(connectors.id, connector.id));
    for (const table of [connectors, visitors, visits, pageviews, events, eventProperties])
      expect(await db.$count(table)).toBe(0);
  });

  it("enforces refresh_hours bounds and sitemap-only constraint on page_group_rules", async () => {
    const { project } = await fixture();
    const g = first(
      await db.insert(pageGroups).values({ projectId: project.id, name: "Blog" }).returning(),
    );
    await db
      .insert(pageGroupRules)
      .values({ groupId: g.id, kind: "sitemap", value: "blog.xml", refreshHours: 6 });
    expect(
      await pgErrorCode(
        db
          .insert(pageGroupRules)
          .values({ groupId: g.id, kind: "sitemap", value: "zero.xml", refreshHours: 0 }),
      ),
    ).toBe("23514");
    expect(
      await pgErrorCode(
        db
          .insert(pageGroupRules)
          .values({ groupId: g.id, kind: "sitemap", value: "big.xml", refreshHours: 721 }),
      ),
    ).toBe("23514");
    expect(
      await pgErrorCode(
        db
          .insert(pageGroupRules)
          .values({ groupId: g.id, kind: "starts_with", value: "/blog", refreshHours: 6 }),
      ),
    ).toBe("23514");
  });
});
