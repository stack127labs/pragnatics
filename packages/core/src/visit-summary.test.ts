import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareDayMetrics } from "./day-metrics.ts";
import { ingestBatch } from "./ingest.ts";
import type { PageviewRecord, RawBatch } from "./records.ts";
import { backfillVisitSummaries, visitAcquisition } from "./visit-summary.ts";

describe("visit acquisition", () => {
  it("decodes original URL parameters and keeps only the click ID type on the visit", () => {
    expect(
      visitAcquisition(
        "utm_medium=paid_social&utm_campaign=Launch+Week&utm_source=Meta&fbclid=secret",
        null,
      ),
    ).toEqual({
      utmSource: "Meta",
      utmMedium: "paid_social",
      utmCampaign: "Launch Week",
      utmContent: null,
      utmTerm: null,
      clickIdType: "fbclid",
      channel: "Paid",
      campaign_query_at_source_limit: false,
    });
  });

  it("gives paid click IDs priority over fbclid and stores the first paid type in rule order", () => {
    expect(visitAcquisition("fbclid=social&ttclid=paid", null)).toMatchObject({
      clickIdType: "ttclid",
      channel: "Paid",
    });
    expect(visitAcquisition("ttclid=paid&gclid=paid&fbclid=social", null).clickIdType).toBe(
      "gclid",
    );
  });

  it("flags a potentially truncated query without treating a partial tag as complete", () => {
    const query = "utm_medium=email&utm_campaign=".padEnd(500, "x");
    expect(visitAcquisition(query, null)).toMatchObject({
      utmMedium: "email",
      utmCampaign: null,
      channel: "Email",
      campaign_query_at_source_limit: true,
    });
  });

  it("keeps a click ID type when only the value is clipped", () => {
    const query = `unrelated=${"x".repeat(480)}&gclid=${"y".repeat(4)}`;
    expect(query).toHaveLength(501);
    expect(visitAcquisition(query.slice(0, 500), null).clickIdType).toBe("gclid");
  });

  it.each([
    ["utm_medium=email", "google.com", "Email"],
    ["utm_source=google&utm_medium=cpc", null, "Paid"],
    ["utm_source=google", null, "Organic search"],
    ["utm_source=Bing", null, "Organic search"],
    ["utm_source=facebook&utm_medium=organic", null, "Social"],
    ["utm_source=weekly_newsletter", null, "Email"],
    ["gclid=123", "google.com", "Paid"],
    ["fbclid=123", null, "Social"],
    [null, "www.google.co.in", "Organic search"],
    [null, "chatgpt.com", "AI assistants"],
    [null, "notgoogle.com", "Referral"],
    [null, null, "Direct"],
  ])("classifies query %s and referrer %s as %s", (query, referrer, channel) => {
    expect(visitAcquisition(query, referrer).channel).toBe(channel);
  });

  it("classifies self-referrals to the connector's hostnames as direct", () => {
    expect(visitAcquisition(null, "www.Site.com", ["site.com"]).channel).toBe("Direct");
    expect(visitAcquisition(null, "other.com", ["site.com"]).channel).toBe("Referral");
    expect(visitAcquisition("utm_medium=email", "m.site.com", ["m.site.com"]).channel).toBe(
      "Email",
    );
  });
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("visit summaries and date range metrics", () => {
  let conn: ReturnType<typeof createDb>;
  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  it("merges out-of-order windows, counts sessions inside a visit, and clips each day", async () => {
    const { db } = conn;
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    if (!project) throw new Error("No project");
    const connector = await addTestConnector(db, project.id, { name: "Umami", type: "umami" });
    const target = {
      connectorId: connector.id,
      pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
    };
    const day1 = new Date("2026-11-17T00:00:00Z");
    const day2 = new Date("2026-11-18T00:00:00Z");
    const day3 = new Date("2026-11-19T00:00:00Z");
    const page = (
      id: string,
      visitor: string,
      when: Date,
      path: string,
      extra?: Partial<PageviewRecord>,
    ): PageviewRecord => ({
      sourcePageviewId: id,
      sourceVisitorId: visitor,
      sourceVisitId: "one",
      viewedAt: when,
      hostname: "site.com",
      urlPath: path,
      ...extra,
    });
    const later: RawBatch = {
      visitors: [
        { sourceVisitorId: "b", firstSeenAt: day2, lastSeenAt: day2, country: "GB", os: "Mac OS" },
      ],
      visits: [{ sourceVisitId: "one", sourceVisitorId: "b", startedAt: day2, endedAt: day2 }],
      pageviews: [page("p4", "b", day2, "/exit")],
      events: [
        {
          sourceEventId: "marker",
          sourceVisitId: "one",
          sourceVisitorId: "b",
          occurredAt: day2,
          name: "",
          hasProperties: false,
          engagementOnly: true,
        },
      ],
    };
    const a = new Date("2026-11-17T23:59:43.100Z");
    const b = new Date("2026-11-17T23:59:58.999Z");
    const earlier: RawBatch = {
      visitors: [
        {
          sourceVisitorId: "a",
          firstSeenAt: a,
          lastSeenAt: b,
          country: "IN",
          browser: "chrome",
          os: "Android OS",
        },
        { sourceVisitorId: "b", firstSeenAt: b, lastSeenAt: b, country: "GB" },
      ],
      visits: [{ sourceVisitId: "one", sourceVisitorId: "a", startedAt: a, endedAt: b }],
      pageviews: [
        page("p3", "b", b, "/landing", { referrerDomain: "site.com" }),
        page("p2", "a", b, "/landing", { referrerDomain: "bing.com" }),
        page("p1", "a", a, "/landing", {
          urlQuery: "utm_source=weekly&utm_medium=email",
          referrerDomain: "bing.com",
        }),
      ],
      events: [
        {
          sourceEventId: "a1",
          sourceVisitId: "one",
          sourceVisitorId: "a",
          occurredAt: b,
          name: "signup",
          hasProperties: false,
        },
        {
          sourceEventId: "a2",
          sourceVisitId: "one",
          sourceVisitorId: "a",
          occurredAt: b,
          name: "signup",
          hasProperties: false,
        },
      ],
    };

    await db.transaction((tx) => ingestBatch(tx, target, later));
    await db.transaction((tx) => ingestBatch(tx, target, earlier));
    const [summary] = await db.select().from(schema.visits);
    const people = await db.select().from(schema.visitors);
    expect(summary).toMatchObject({
      visitorId: people.find((person) => person.sourceVisitorId === "a")?.id,
      pageviewCount: 4,
      eventCount: 2,
      durationSeconds: 16,
      engaged: true,
      entryPageKey: "/landing",
      exitPageKey: "/exit",
      channel: "Email",
      utmSource: "weekly",
      utmMedium: "email",
      referrerDomain: "bing.com",
    });

    const firstDayTotals = { pageviews: 3, visits: 1, visitors: 2, bounces: 1, totaltime: 15 };
    const firstDay = await compareDayMetrics(
      db,
      connector.id,
      day1,
      day2,
      ["country", "path", "referrer", "os", "event"],
      firstDayTotals,
    );
    // With no staged rows from the service, these differences show exactly what Pragnatics counted by value.
    expect(firstDay.pragnatics).toEqual(firstDayTotals);
    expect(firstDay.details).toEqual([
      { metric: "event", value: "signup", pragnatics: 2, source: 0 },
      { metric: "path", value: "/landing", pragnatics: 2, source: 0 },
      { metric: "country", value: "GB", pragnatics: 1, source: 0 },
      { metric: "country", value: "IN", pragnatics: 1, source: 0 },
      { metric: "os", value: "Android OS", pragnatics: 1, source: 0 },
      { metric: "os", value: "Mac OS", pragnatics: 1, source: 0 },
      { metric: "referrer", value: "bing.com", pragnatics: 1, source: 0 },
    ]);
    const secondDayTotals = { pageviews: 1, visits: 1, visitors: 1, bounces: 0, totaltime: 0 };
    const secondDay = await compareDayMetrics(
      db,
      connector.id,
      day2,
      day3,
      ["event"],
      secondDayTotals,
    );
    expect(secondDay.pragnatics).toEqual(secondDayTotals);
    expect(secondDay.details).toEqual([]);

    await db.execute(sql`update visits set summary_updated_at = null, entry_page_key = null`);
    expect(await backfillVisitSummaries(db)).toBe(1);
    expect(await backfillVisitSummaries(db)).toBe(0);
    expect((await db.select().from(schema.visits))[0]?.entryPageKey).toBe("/landing");
  });

  it("times a visit from its first to its last activity, events included", async () => {
    const { db } = conn;
    await resetDatabase(db);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    if (!project) throw new Error("No project");
    const connector = await addTestConnector(db, project.id, { name: "Umami", type: "umami" });
    const target = {
      connectorId: connector.id,
      pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
    };
    const start = new Date("2026-11-17T10:00:00Z");
    const later = new Date("2026-11-17T10:00:20Z");
    const visit = (id: string, end: Date) => ({
      sourceVisitId: id,
      sourceVisitorId: id,
      startedAt: start,
      endedAt: end,
    });
    await db.transaction((tx) =>
      ingestBatch(tx, target, {
        visitors: ["clicked", "left"].map((id) => ({
          sourceVisitorId: id,
          firstSeenAt: start,
          lastSeenAt: start,
        })),
        visits: [visit("clicked", later), visit("left", start)],
        pageviews: ["clicked", "left"].map((id) => ({
          sourcePageviewId: `${id}-view`,
          sourceVisitorId: id,
          sourceVisitId: id,
          viewedAt: start,
          hostname: "site.com",
          urlPath: "/",
        })),
        events: [
          {
            sourceEventId: "click",
            sourceVisitId: "clicked",
            sourceVisitorId: "clicked",
            occurredAt: later,
            name: "copy_code",
            hasProperties: false,
          },
        ],
      }),
    );
    const rows = await db.execute<{ id: string; duration_seconds: number; engaged: boolean }>(sql`
      select vr.source_visitor_id as id, v.duration_seconds, v.engaged
      from visits v join visitors vr on vr.id = v.visitor_id order by 1`);
    expect([...rows]).toEqual([
      { id: "clicked", duration_seconds: 20, engaged: true },
      { id: "left", duration_seconds: 0, engaged: false },
    ]);
  });
});
