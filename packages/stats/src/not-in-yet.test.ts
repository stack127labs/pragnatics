// Numbers GA4 has not sent yet (not-in-yet.ts): a period or chart step after
// the last hour GA4 sent is unknown ("—"), never 0 with a −100% change.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dayStart } from "./hours.ts";
import { notInYetNote, periodIn, sentTime, stepInstant } from "./not-in-yet.ts";
import { detail, overTime, overview } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const KOLKATA = "Asia/Kolkata";
const NEW_YORK = "America/New_York";
const H = 3_600_000;

describe("how much of a period is in", () => {
  const day = { from: 0, to: 24 * H };
  it("is none when GA4 sent nothing of it, part when over a tenth is missing", () => {
    expect(periodIn(0, 2 * H, day)).toBe("none");
    expect(periodIn(-H, 2 * H, day)).toBe("none");
    // 3 of 24 hours missing (12.5%): no change.
    expect(periodIn(9 * H, 12 * H, day)).toBe("part");
    // 2 of 24 hours (8%): close enough to compare.
    expect(periodIn(10 * H, 12 * H, day)).toBeNull();
    // All in up to now, or a period that has not started.
    expect(periodIn(12 * H, 12 * H, day)).toBeNull();
    expect(periodIn(0, 0, { from: H, to: 2 * H })).toBeNull();
    // A week with 5 hours missing (3%).
    expect(periodIn(163 * H, 168 * H, { from: 0, to: 168 * H })).toBeNull();
  });

  it("judges a period by its own spans not in yet, not by the earliest one", () => {
    const now = 100 * H;
    // Day 0 not in, day 1 in whole, day 2 in up to 20:00.
    const gaps = [
      { from: 0, to: 24 * H },
      { from: 68 * H, to: 72 * H },
    ];
    expect(periodIn(gaps, now, day)).toBe("none");
    expect(periodIn(gaps, now, { from: 24 * H, to: 48 * H })).toBeNull();
    expect(periodIn(gaps, now, { from: 48 * H, to: 72 * H })).toBe("part");
    // Overlapping spans count once: 25 of 72 hours.
    expect(periodIn([...gaps, { from: 0, to: 12 * H }], now, { from: 0, to: 72 * H })).toBe("part");
    expect(
      periodIn(
        [
          { from: 0, to: 12 * H },
          { from: 6 * H, to: 24 * H },
        ],
        now,
        day,
      ),
    ).toBe("none");
  });

  it("says the time in the project's zone, with the day when not today", () => {
    const at = Date.parse("2026-11-26T12:00:00Z");
    expect(sentTime(at, KOLKATA, Date.parse("2026-11-26T13:00:00Z"))).toBe("17:30");
    expect(sentTime(at, KOLKATA, Date.parse("2026-11-26T19:00:00Z"))).toBe("26 Nov 17:30");
    expect(notInYetNote("today", at, KOLKATA, at)).toBe("GA4 hasn't sent today's numbers yet.");
    expect(notInYetNote("part", at, KOLKATA, Date.parse("2026-11-26T19:00:00Z"))).toBe(
      "GA4 has sent numbers up to 26 Nov 17:30 so far, so no change is shown.",
    );
  });

  it("reads chart times as instants", () => {
    expect(stepInstant("2026-11-27T00:00", KOLKATA)).toBe(Date.parse("2026-11-26T18:30:00Z"));
    expect(stepInstant("2026-11-27T05:00", KOLKATA)).toBe(Date.parse("2026-11-26T23:30:00Z"));
    expect(stepInstant("2026-11-27T05:00+05:30", "UTC")).toBe(Date.parse("2026-11-26T23:30:00Z"));
    expect(stepInstant("2026-11-26T18:30:00.000Z", NEW_YORK)).toBe(
      Date.parse("2026-11-26T18:30:00Z"),
    );
  });
});

const ZERO = {
  engagedVisits: 0,
  events: 0,
  visitSeconds: 0,
  engagementSeconds: 0,
  newVisitors: 0,
  keyEvents: 0,
  revenue: 0,
};
const addDay = (day: string, n = 1) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysFrom = (a: string, b: string) => {
  const out: string[] = [];
  for (let d = a; d <= b; d = addDay(d)) out.push(d);
  return out;
};

/**
 * A GA4 property's days: 48 visits and pageviews a day, final up to two
 * days before `last`; `last` has numbers only up to `sent` (hours, when
 * `hours`), and the days after it were read with no rows (0, as ga4.ts
 * stores them).
 */
function setup(
  name: string,
  zones: { project: string; connector: string },
  last: string,
  sent: number,
  hours: boolean,
  empty: string[] = [],
  lone: string[] = [],
) {
  const ctx = {
    conn: undefined as ReturnType<typeof createDb> | undefined,
    db: undefined as unknown as Database,
    dir: "",
    analytics: undefined as unknown as AnalyticsEngine,
    projectId: "",
  };
  beforeAll(async () => {
    ctx.conn = createDb(url as string, { max: 2 });
    ctx.db = ctx.conn.db;
    ctx.dir = await mkdtemp(join(tmpdir(), `pragnatics-not-in-yet-${name}-`));
    ctx.analytics = new AnalyticsEngine(ctx.dir);
    await resetDatabase(ctx.db);
    const [project] = await ctx.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: zones.project })
      .returning();
    ctx.projectId = project?.id as string;
    const tz = zones.connector;
    const list = daysFrom("2026-11-01", last);
    const connector = await addTestConnector(ctx.db, ctx.projectId, {
      type: "ga4",
      name: "GA4",
      config: { propertyId: "1", timeZone: tz, currency: "USD", splitLimit: 0, firstDay: list[0] },
      hostnames: ["site.com"],
    });
    const id = connector.id;
    // Each day's numbers: 1 a half hour, up to `sent` on the last day.
    const halves = (date: string) => {
      const end = date === last ? sent : dayStart(addDay(date), tz);
      const out: number[] = [];
      for (let at = dayStart(date, tz); at < end; at += 1_800_000) out.push(at);
      return out;
    };
    await ctx.db.insert(schema.totalsDays).values([
      ...list.map((date) => {
        const n = halves(date).length;
        return { connectorId: id, date, visitors: n, visits: n, pageviews: n, ...ZERO };
      }),
      ...[...empty, ...lone].map((date) => ({
        connectorId: id,
        date,
        visitors: lone.includes(date) ? 1 : 0,
        visits: 0,
        pageviews: 0,
        ...ZERO,
      })),
    ]);
    // One page with all the views, for a page's detail.
    await ctx.db.insert(schema.totalsBreakdowns).values(
      list.map((date) => {
        const n = halves(date).length;
        return {
          connectorId: id,
          date,
          kind: "page" as const,
          path: "/",
          pageKey: "/",
          visitors: n,
          visits: n,
          pageviews: n,
        };
      }),
    );
    const settled = addDay(last, -2);
    await ctx.db.insert(schema.totalsDayState).values(
      [...list, ...empty, ...lone].map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "site",
        final: start < settled,
      })),
    );
    if (hours) {
      for (const date of list)
        await ctx.db.insert(schema.totalsHours).values(
          halves(date).map((at) => ({
            connectorId: id,
            date,
            kind: "site" as const,
            startsAt: new Date(at),
            minutes: 30,
            visits: 1,
            pageviews: 1,
            ...ZERO,
          })),
        );
      await ctx.db.insert(schema.totalsDayState).values(
        [...list, ...empty].map((start) => ({
          connectorId: id,
          period: "day" as const,
          start,
          kind: "hours:site",
          complete: true,
        })),
      );
    }
    await markAllAnalytics(ctx.conn, id);
    await refreshAnalytics(ctx.conn, id, { dir: ctx.dir });
  });
  afterAll(async () => {
    await ctx.conn?.close();
    if (ctx.dir) await rm(ctx.dir, { recursive: true, force: true });
  });
  return ctx;
}

type Numbers = { pageviews: number | null; visits: number | null; visitors: number | null };
const previousOf = (a: unknown) => (a as { previous?: Numbers }).previous;
const changeOf = (a: unknown) => (a as { change?: Record<string, number | null> }).change;

// A project in India, its GA4 property in New York. At 00:33 in India (14:03
// in New York) GA4 has sent New York's 26th up to 07:00 New York (17:30 in
// India): India's whole 27th is not in yet.
describe.skipIf(!url)("GA4 right after the project's midnight", () => {
  const sent = Date.parse("2026-11-26T12:00:00Z");
  const now = new Date("2026-11-26T19:03:00Z");
  const ctx = setup(
    "midnight",
    { project: KOLKATA, connector: NEW_YORK },
    "2026-11-26",
    sent,
    true,
  );
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });

  it("shows today as not in yet: no numbers, no change, one note", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      range: "today",
      compare: "previous",
      now,
    });
    expect(a.current.pageviews).toBeNull();
    expect(a.current.visits).toBeNull();
    expect(a.current.visitors).toBeNull();
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(changeOf(a)?.visitors).toBeNull();
    // Yesterday is in (but its last 6.5 hours): its numbers stay.
    expect(previousOf(a)?.pageviews).toBeGreaterThan(0);
    expect(a.meta.notInYet).toBe("GA4 hasn't sent today's numbers yet.");
    expect(a.meta.notes?.[0]).toBe(a.meta.notInYet);
  });

  it("charts today without a 0: by hour and by day", async () => {
    for (const step of ["hour", "day"] as const) {
      const a = await overTime(s(), {
        projectId: ctx.projectId,
        range: "today",
        compare: "previous",
        now,
        step,
      });
      expect(a.points.filter((p) => p.current.pageviews === 0)).toEqual([]);
      expect(a.points.some((p) => p.previous?.pageviews)).toBe(true);
    }
  });

  it("gives no change for yesterday, whose last hours are not in yet", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      range: "yesterday",
      compare: "previous",
      now,
    });
    // India's 26th from 00:00 to 17:30: 35 half hours.
    expect(a.current.pageviews).toBe(35);
    expect(previousOf(a)?.pageviews).toBe(48);
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(a.meta.notInYet).toBe(
      "GA4 has sent numbers up to 26 Nov 17:30 so far, so no change is shown.",
    );
  });

  it("keeps the change of a week (a few hours missing), and leaves today's step out", async () => {
    const q = {
      projectId: ctx.projectId,
      range: "last_7_days" as const,
      compare: "previous" as const,
      now,
    };
    const a = await overview(s(), q);
    expect(a.current.pageviews).toBeGreaterThan(0);
    expect(changeOf(a)?.pageviews).not.toBeNull();
    expect(a.meta.notInYet).toBeUndefined();
    const chart = await overTime(s(), { ...q, step: "day" });
    const last = chart.points.at(-1);
    expect(last?.time.slice(0, 10)).toBe("2026-11-27");
    expect(last?.current.pageviews).toBeNull();
    expect(chart.points.filter((p) => p.current.pageviews === 0)).toEqual([]);
    expect(chart.meta.notInYet).toBe("GA4 has sent numbers up to 26 Nov 17:30 so far.");
    // The 26th is over in India, but GA4 has sent only part of it: still
    // incomplete. Today, not in yet (null), is not marked; earlier days are whole.
    expect(chart.points.at(-2)?.incomplete).toBe(true);
    expect(last?.incomplete).toBeUndefined();
    expect(chart.points.slice(0, -2).some((p) => p.incomplete)).toBe(false);
  });

  it("changes nothing once GA4 has sent the hours", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      range: { from: "2026-11-20", to: "2026-11-20" },
      compare: "previous",
      now,
    });
    expect(a.current.pageviews).toBe(48);
    expect(changeOf(a)?.pageviews).toBe(0);
    expect(a.meta.notInYet).toBeUndefined();
  });
});

// One time zone, no hours: New York's 26th was read with no rows at 01:00
// (GA4 had sent nothing of it), the 25th has numbers.
describe.skipIf(!url)("GA4 days without hours", () => {
  const now = new Date("2026-11-26T06:00:00Z");
  const ctx = setup(
    "days",
    { project: NEW_YORK, connector: NEW_YORK },
    "2026-11-25",
    dayStart("2026-11-26", NEW_YORK),
    false,
    ["2026-11-26"],
  );
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });

  it("shows a day read with no rows after the newest day with numbers as not in yet", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      range: "today",
      compare: "previous",
      now,
    });
    expect(a.current.pageviews).toBeNull();
    expect(previousOf(a)?.pageviews).toBe(48);
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(a.meta.notInYet).toBe("GA4 hasn't sent today's numbers yet.");
    const chart = await overTime(s(), {
      projectId: ctx.projectId,
      range: "last_7_days",
      now,
      step: "day",
    });
    expect(chart.points.at(-1)?.current.pageviews).toBeNull();
    expect(chart.points.at(-2)?.current.pageviews).toBe(48);
  });

  it("charts today by week without a 0: the week counts from the asked day", async () => {
    const chart = await overTime(s(), {
      projectId: ctx.projectId,
      range: "today",
      compare: "previous",
      now,
      step: "week",
    });
    expect(chart.points).toHaveLength(1);
    expect(chart.points[0]?.current.pageviews).toBeNull();
    expect(chart.points[0]?.previous?.pageviews).toBe(48);
  });

  it("gives a page's detail no 0 and no change for a day not in yet", async () => {
    const a = await detail(s(), {
      projectId: ctx.projectId,
      range: "today",
      compare: "previous",
      now,
      item: { field: "page", values: ["/"] },
    });
    expect(a.overview.current.pageviews).toBeNull();
    expect(a.overview.previous?.pageviews).toBe(48);
    expect(a.overview.change?.pageviews ?? null).toBeNull();
    expect(a.overTime.points.filter((p) => p.current.pageviews === 0)).toEqual([]);
    expect(a.meta.notInYet).toBe("GA4 hasn't sent today's numbers yet.");
    expect(a.meta.notes?.filter((n) => n.startsWith("GA4 ha"))).toEqual([a.meta.notInYet]);
  });
});

// A day with 1 visitor and no visits, pageviews or events (GA4 can count a
// visitor without a visit): GA4 has sent it, so it is in, not "not sent yet".
describe.skipIf(!url)("GA4 day with only a visitor", () => {
  const now = new Date("2026-11-26T18:00:00Z");
  const ctx = setup(
    "lone",
    { project: NEW_YORK, connector: NEW_YORK },
    "2026-11-25",
    dayStart("2026-11-26", NEW_YORK),
    false,
    [],
    ["2026-11-26"],
  );
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });

  it("counts the visitor as data that has arrived", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      range: "today",
      compare: "previous",
      now,
    });
    expect(a.current.visitors).toBe(1);
    expect(a.current.pageviews).toBe(0);
    expect(a.meta.notInYet).toBeUndefined();
  });
});
