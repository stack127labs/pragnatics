// Page and page group questions whose GA4 page report is not copied yet
// (not-in-yet.ts, pagesNotIn): the days' page rows are unknown ("—"), never
// 0 with a −100% change, while the site's numbers are in. A page that had no
// views on a day whose page report was copied whole stays 0.
import { mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { glance, groupCards } from "./cards.ts";
import { addRule, createGroup } from "./groups.ts";
import { dayStart } from "./hours.ts";
import type {
  RangeVisitors,
  RangeVisitorsAnswer,
  StepVisitorsAnswer,
  StepVisitorsAsk,
} from "./range-visitors.ts";
import { detail, overTime, overview } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const ZONE = "America/New_York";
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

// Thursday 3 December 2026, 09:00 in the property's (and project's) time zone.
const TODAY = "2026-12-03";
const NOW = new Date("2026-12-03T14:00:00Z");
// GA4 has sent the site's numbers up to 08:30 today.
const SENT = Date.parse("2026-12-03T13:30:00Z");

/**
 * A GA4 property with site numbers (one visit a half hour, hours too) up to
 * SENT, and two pages of the "Blog" group (10 and 5 views a day) and one of
 * the "Solo" group (4 views a day) on the days whose page report was copied
 * (`pages`, with its marks: whole, or up to an instant; marks from
 * `marksFrom`; a `stuck` day's report stopped: no rows, its mark not whole).
 * A "Quiet" group has no page at all. `project` is the project's time zone
 * (the property's by default); `pageHours` days have page hours copied.
 */
function setup(
  name: string,
  pages: {
    through: string;
    partial?: { day: string; until: number; views: number; path?: string };
    marksFrom?: string;
    stuck?: string | string[];
  },
  opts: { project?: string; pageHours?: string[] } = {},
) {
  const ctx = {
    conn: undefined as ReturnType<typeof createDb> | undefined,
    db: undefined as unknown as Database,
    dir: "",
    analytics: undefined as unknown as AnalyticsEngine,
    projectId: "",
    connectorId: "",
  };
  beforeAll(async () => {
    ctx.conn = createDb(url as string, { max: 2 });
    ctx.db = ctx.conn.db;
    ctx.dir = await mkdtemp(join(tmpdir(), `pragnatics-pages-in-${name}-`));
    ctx.analytics = new AnalyticsEngine(ctx.dir);
    await resetDatabase(ctx.db);
    const [project] = await ctx.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: opts.project ?? ZONE })
      .returning();
    ctx.projectId = project?.id as string;
    await createGroup(ctx.db, ctx.projectId, "Blog");
    await addRule(ctx.db, ctx.projectId, "Blog", "starts_with", "/blog");
    await createGroup(ctx.db, ctx.projectId, "Quiet");
    await addRule(ctx.db, ctx.projectId, "Quiet", "starts_with", "/quiet");
    await createGroup(ctx.db, ctx.projectId, "Solo");
    await addRule(ctx.db, ctx.projectId, "Solo", "starts_with", "/solo");
    const list = daysFrom("2026-11-01", TODAY);
    const connector = await addTestConnector(ctx.db, ctx.projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "1",
        timeZone: ZONE,
        currency: "USD",
        splitLimit: 0,
        firstDay: list[0],
      },
      hostnames: ["example.com"],
    });
    const id = connector.id;
    ctx.connectorId = id;
    const halves = (date: string) => {
      const end = date === TODAY ? SENT : dayStart(addDay(date), ZONE);
      const out: number[] = [];
      for (let at = dayStart(date, ZONE); at < end; at += 1_800_000) out.push(at);
      return out;
    };
    await ctx.db.insert(schema.totalsDays).values(
      list.map((date) => {
        const n = halves(date).length;
        return { connectorId: id, date, visitors: n, visits: n, pageviews: n, ...ZERO };
      }),
    );
    // Page hours: /blog/a, 2 views a half hour, on the days they are copied.
    for (const date of opts.pageHours ?? [])
      await ctx.db.insert(schema.totalsHours).values(
        halves(date).map((at) => ({
          connectorId: id,
          date,
          kind: "page" as const,
          startsAt: new Date(at),
          minutes: 30,
          path: "/blog/a",
          pageKey: "/blog/a",
          visits: 1,
          pageviews: 2,
          ...ZERO,
        })),
      );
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
    const settled = addDay(TODAY, -2);
    await ctx.db.insert(schema.totalsDayState).values([
      ...list.map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "site",
        final: start < settled,
      })),
      ...list.map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "hours:site",
        complete: true,
      })),
      ...(opts.pageHours ?? []).map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "hours:page",
        complete: true,
      })),
    ]);
    const stuck = [pages.stuck ?? []].flat();
    const copied = daysFrom("2026-11-01", pages.through).filter((d) => !stuck.includes(d));
    const row = (date: string, path: string, views: number) => ({
      connectorId: id,
      date,
      kind: "page" as const,
      path,
      pageKey: path,
      visitors: Math.ceil(views / 2),
      visits: Math.ceil(views / 2),
      pageviews: views,
    });
    const p = pages.partial;
    await ctx.db
      .insert(schema.totalsBreakdowns)
      .values([
        ...copied.flatMap((date) => [
          row(date, "/blog/a", 10),
          row(date, "/blog/b", 5),
          row(date, "/solo/x", 4),
        ]),
        ...(p ? [row(p.day, p.path ?? "/blog/a", p.views)] : []),
      ]);
    // The sync's marks (ga4.ts, markPageRead) from 20 November on: older
    // days were copied before marks existed.
    const marked = copied.filter((d) => d >= (pages.marksFrom ?? "2026-11-20"));
    await ctx.db.insert(schema.totalsDayState).values([
      ...marked.map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "read:page",
        final: start < settled,
        complete: true,
        inUntil: new Date(dayStart(addDay(start), ZONE)),
      })),
      ...(p
        ? [
            {
              connectorId: id,
              period: "day" as const,
              start: p.day,
              kind: "read:page",
              final: false,
              complete: false,
              inUntil: new Date(p.until),
            },
          ]
        : []),
      ...stuck.map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "read:page",
        final: true,
        complete: false,
        inUntil: null,
      })),
    ]);
    await markAllAnalytics(ctx.conn, id);
    await refreshAnalytics(ctx.conn, id, { dir: ctx.dir });
  });
  afterAll(async () => {
    await ctx.conn?.close();
    if (ctx.dir) await rm(ctx.dir, { recursive: true, force: true });
  });
  return ctx;
}

type Numbers = Record<string, number | null>;
const previousOf = (a: unknown) => (a as { previous?: Numbers }).previous;
const changeOf = (a: unknown) => (a as { change?: Numbers }).change;
const BLOG = [{ field: "group" as const, values: ["Blog"] }];

// The daily job copied the page report up to yesterday; nothing of today.
describe.skipIf(!url)("GA4 page report of today not copied yet", () => {
  const ctx = setup("today", { through: addDay(TODAY, -1) });
  const s = (rangeVisitors?: RangeVisitors) => ({
    db: ctx.db,
    analytics: ctx.analytics,
    ...(rangeVisitors ? { rangeVisitors } : {}),
  });
  const today = { range: "today" as const, compare: "previous" as const, now: NOW };

  it("gives a group's today no 0s and no −100%, with one note", async () => {
    const a = await overview(s(), { projectId: ctx.projectId, filters: BLOG, ...today });
    expect(a.current.pageviews).toBeNull();
    expect(a.current.visits).toBeNull();
    expect(a.current.visitors).toBeNull();
    expect(previousOf(a)?.pageviews).toBe(15);
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(changeOf(a)?.visitors).toBeNull();
    expect(a.meta.notInYet).toBe("Page numbers for today aren't copied from GA4 yet.");
    expect(a.meta.notes?.[0]).toBe(a.meta.notInYet);
  });

  it("gives one page the same", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      filters: [{ field: "page", values: ["/blog/a"] }],
      ...today,
    });
    expect(a.current.pageviews).toBeNull();
    expect(previousOf(a)?.pageviews).toBe(10);
    expect(a.meta.notInYet).toBe("Page numbers for today aren't copied from GA4 yet.");
  });

  it("charts today's step as unknown", async () => {
    const chart = await overTime(s(), {
      projectId: ctx.projectId,
      filters: BLOG,
      range: "last_7_days",
      now: NOW,
      step: "day",
    });
    expect(chart.points.at(-1)?.time.slice(0, 10)).toBe(TODAY);
    expect(chart.points.at(-1)?.current.pageviews).toBeNull();
    expect(chart.points.at(-2)?.current.pageviews).toBe(15);
    expect(chart.points.filter((p) => p.current.pageviews === 0)).toEqual([]);
  });

  it("says the same on the Quick glance and the groups list", async () => {
    const g = await glance(s(), { projectId: ctx.projectId, scope: { group: "Blog" }, ...today });
    expect(g.metrics.pageviews.value).toBeNull();
    expect(g.metrics.visitors.value).toBeNull();
    expect(JSON.stringify(g)).toContain("Page numbers for today aren't copied from GA4 yet.");
    const list = await groupCards(s(), { projectId: ctx.projectId, ...today });
    const blog = list.groups.find((x) => x.name === "Blog");
    expect(blog?.visitors?.value ?? null).toBeNull();
    expect(JSON.stringify(list)).not.toContain('"change":-100');
  });

  it("gives a one-page group's list card no 0 and no −100%", async () => {
    // One page: the list's visitors are exact, so no own answer was asked.
    const list = await groupCards(s(), { projectId: ctx.projectId, ...today });
    const solo = list.groups.find((x) => x.name === "Solo");
    expect(solo?.visitors?.value ?? null).toBeNull();
    expect(solo?.visitors?.change ?? null).toBeNull();
    expect(solo?.visitors?.reason).toBe("Page numbers for today aren't copied from GA4 yet.");
    // A group with no views on days copied whole is still 0.
    const quiet = (
      await groupCards(s(), { projectId: ctx.projectId, range: "yesterday", now: NOW })
    ).groups.find((x) => x.name === "Quiet");
    expect(quiet?.visitors?.value).toBe(0);
  });

  it("uses GA4's own number of the group's visitors for today when there is one", async () => {
    const asked: { start: string; end: string; visits?: boolean }[] = [];
    const kept: RangeVisitors = async (ask) => {
      asked.push({ start: ask.start, end: ask.end, ...(ask.visits ? { visits: true } : {}) });
      return { visitors: 7, visits: 8, saved: true };
    };
    const a = await overview(s(kept), { projectId: ctx.projectId, filters: BLOG, ...today });
    expect(asked).toContainEqual({ start: TODAY, end: addDay(TODAY), visits: true });
    expect(a.current.visitors).toBe(7);
    expect(a.current.visits).toBe(8);
    expect(a.current.pageviews).toBeNull();
    expect(changeOf(a)?.visitors).toBeNull();
    expect(a.meta.notInYet).toBe("Page numbers for today aren't copied from GA4 yet.");
  });

  it("leaves the site's numbers as they were", async () => {
    const a = await overview(s(), { projectId: ctx.projectId, ...today });
    // 00:00 to 08:30: 17 half hours. 30 minutes not in yet are too few to matter.
    expect(a.current.pageviews).toBe(17);
    expect(a.meta.notInYet).toBeUndefined();
  });

  it("keeps a real 0: a group with no views on days copied whole", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      filters: [{ field: "group", values: ["Quiet"] }],
      range: "yesterday",
      compare: "previous",
      now: NOW,
    });
    expect(a.current.pageviews).toBe(0);
    expect(a.current.visitors).toBe(0);
    expect(a.meta.notInYet).toBeUndefined();
  });
});

// The daily job last ran two days ago: yesterday's page report is missing too.
describe.skipIf(!url)("GA4 page report of yesterday not copied yet", () => {
  const ctx = setup("yesterday", { through: addDay(TODAY, -2) });
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });

  it("gives yesterday no 0s and no change", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      filters: BLOG,
      range: "yesterday",
      compare: "previous",
      now: NOW,
    });
    expect(a.current.pageviews).toBeNull();
    expect(a.current.visitors).toBeNull();
    expect(previousOf(a)?.pageviews).toBe(15);
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(a.meta.notInYet).toBe("Page numbers for these days aren't copied from GA4 yet.");
  });

  it("gives this week its copied days and no change against a whole week", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      filters: BLOG,
      range: "this_week",
      compare: "previous",
      now: NOW,
    });
    // Monday and Tuesday are copied; Wednesday and today are not. The
    // compared period is the same four days of last week.
    expect(a.current.pageviews).toBe(30);
    expect(previousOf(a)?.pageviews).toBe(60);
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(a.meta.notInYet).toBe(
      "Page numbers are copied from GA4 up to 2 Dec 00:00 so far, so no change is shown.",
    );
  });

  it("charts a page's detail with yesterday and today unknown, with the note", async () => {
    const a = await detail(s(), {
      projectId: ctx.projectId,
      item: { field: "page", values: ["/blog/a"] },
      range: "last_7_days",
      compare: "previous",
      now: NOW,
    });
    expect(a.overview.current.pageviews).toBe(50);
    const step = (day: string) => a.overTime.points.find((p) => p.time.slice(0, 10) === day);
    expect(step("2026-12-01")?.current.pageviews).toBe(10);
    expect(step("2026-12-02")?.current.pageviews).toBeNull();
    expect(step(TODAY)?.current.pageviews).toBeNull();
    expect(a.overTime.points.filter((p) => p.current.pageviews === 0)).toEqual([]);
    expect(a.overview.change?.pageviews ?? null).toBeNull();
    expect(a.meta.notInYet).toBe(
      "Page numbers are copied from GA4 up to 2 Dec 00:00 so far, so no change is shown.",
    );
  });
});

// A project in Bogotá time, the property in New York's: the same hours in
// December, so the days are counted whole from their daily page rows, though
// page hours of today are copied (with the site's, every 15 minutes).
describe.skipIf(!url)("GA4 page report of today not copied yet, page hours copied", () => {
  const ctx = setup(
    "zones",
    { through: addDay(TODAY, -1) },
    { project: "America/Bogota", pageHours: [TODAY] },
  );
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });

  it("gives a group's today no 0 and no −100%", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      filters: BLOG,
      range: "today",
      compare: "previous",
      now: NOW,
    });
    expect(a.meta.timeZone).toBe("America/Bogota");
    expect(a.current.pageviews).toBeNull();
    expect(previousOf(a)?.pageviews).toBe(15);
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(a.meta.notInYet).toBe("Page numbers for today aren't copied from GA4 yet.");
  });

  it("keeps the copied page hours of an hourly chart, its step asked or automatic", async () => {
    const q = { projectId: ctx.projectId, filters: BLOG, range: "today" as const, now: NOW };
    const asked = await overTime(s(), { ...q, step: "hour" });
    expect(asked.step).toBe("hour");
    // 00:00 to 01:00: two half hours of 2 views.
    expect(asked.points[0]?.current.pageviews).toBe(4);
    const auto = await overTime(s(), q);
    expect(auto.step).toBe("hour");
    expect(auto.points.map((p) => p.current.pageviews)).toEqual(
      asked.points.map((p) => p.current.pageviews),
    );
    const page = await detail(s(), {
      projectId: ctx.projectId,
      item: { field: "page", values: ["/blog/a"] },
      range: "today",
      now: NOW,
    });
    expect(page.overTime.step).toBe("hour");
    expect(page.overTime.points[0]?.current.pageviews).toBe(4);
  });
});

// The page report of 15 November stopped part way (its mark isn't whole) and
// was never copied again: still unknown more than 14 days later.
describe.skipIf(!url)("GA4 page report of an older day never copied", () => {
  const ctx = setup("old", {
    through: addDay(TODAY, -1),
    marksFrom: "2026-11-01",
    stuck: "2026-11-15",
  });
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });
  const day = (from: string) => ({
    projectId: ctx.projectId,
    filters: BLOG,
    range: { from, to: from },
    compare: "previous" as const,
    now: NOW,
  });

  it("gives that day no 0s and no −100%", async () => {
    const a = await overview(s(), day("2026-11-15"));
    expect(a.current.pageviews).toBeNull();
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(a.meta.notInYet).toBe("Page numbers for these days aren't copied from GA4 yet.");
  });

  it("judges each day by its own copy: a whole day after it keeps its numbers", async () => {
    const a = await overview(s(), day("2026-11-16"));
    expect(a.current.pageviews).toBe(15);
    expect(previousOf(a)?.pageviews ?? null).toBeNull();
    expect(changeOf(a)?.pageviews ?? null).toBeNull();
    expect(a.meta.notInYet).toBe(
      "Page numbers for the earlier period aren't copied from GA4 yet, so no change is shown.",
    );
    // At NOW the site's last half hour isn't in either; at SENT all of it is,
    // so 15 November is the only stretch missing: no "up to" time either way.
    for (const now of [NOW, new Date(SENT)]) {
      const chart = await overTime(s(), {
        projectId: ctx.projectId,
        filters: BLOG,
        range: { from: "2026-11-14", to: "2026-11-17" },
        step: "day",
        now,
      });
      expect(chart.points.map((p) => p.current.pageviews)).toEqual([15, null, 15, 15]);
      expect(chart.meta.notInYet).toBe(
        "Page numbers for some of these days aren't copied from GA4 yet.",
      );
    }
  });

  it("leaves older days copied whole as they were", async () => {
    const a = await overview(s(), day("2026-11-12"));
    expect(a.current.pageviews).toBe(15);
    expect(changeOf(a)?.pageviews).toBe(0);
    expect(a.meta.notInYet).toBeUndefined();
  });

  it("does not mark an older week incomplete for a middle gap", async () => {
    const chart = await overTime(s(), {
      projectId: ctx.projectId,
      filters: BLOG,
      range: { from: "2026-11-09", to: "2026-11-29" },
      step: "week",
      now: NOW,
    });
    expect(chart.points.map((p) => p.incomplete)).toEqual([undefined, undefined, undefined]);
  });
});

// Today's page report was copied at 02:30, when GA4 had sent up to 02:00.
describe.skipIf(!url)("GA4 page report of today copied in part", () => {
  const until = Date.parse("2026-12-03T07:00:00Z");
  const ctx = setup("part", {
    through: addDay(TODAY, -1),
    partial: { day: TODAY, until, views: 2 },
  });
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });
  const q = () => ({
    projectId: ctx.projectId,
    filters: BLOG,
    range: "today" as const,
    compare: "previous" as const,
    now: NOW,
  });

  it("keeps what is copied, with no change and the time it holds", async () => {
    const a = await overview(s(), q());
    expect(a.current.pageviews).toBe(2);
    expect(changeOf(a)?.pageviews).toBeNull();
    expect(a.meta.notInYet).toBe(
      "Page numbers are copied from GA4 up to 02:00 so far, so no change is shown.",
    );
  });

  it("doesn't change while only the site's day marks wait for the counting copy", async () => {
    // The today job writes the site's day totals and marks every 15 minutes.
    await ctx.db.execute(sql`insert into analytics_dirty (connector_id, kind, part)
      values (${ctx.connectorId}, 'totals_day_state', '2026-12')`);
    try {
      const a = await overview(s(), q());
      expect(a.current.pageviews).toBe(2);
      expect(a.meta.notInYet).toBe(
        "Page numbers are copied from GA4 up to 02:00 so far, so no change is shown.",
      );
    } finally {
      await ctx.db.execute(
        sql`delete from analytics_dirty where connector_id = ${ctx.connectorId}`,
      );
    }
  });

  it("keeps what the counting copy holds while its month of page rows waits", async () => {
    // Another write of the month's breakdowns: the copy's own mark (up to 02:00) holds.
    await ctx.db.execute(sql`insert into analytics_dirty (connector_id, kind, part)
      values (${ctx.connectorId}, 'totals_breakdowns', '2026-12')`);
    try {
      const a = await overview(s(), q());
      expect(a.current.pageviews).toBe(2);
      expect(changeOf(a)?.pageviews).toBeNull();
      expect(a.meta.notInYet).toBe(
        "Page numbers are copied from GA4 up to 02:00 so far, so no change is shown.",
      );
    } finally {
      await ctx.db.execute(
        sql`delete from analytics_dirty where connector_id = ${ctx.connectorId}`,
      );
    }
  });

  it("keeps what an older copy holds while its month waits, as before the marks", async () => {
    // A month of the copy written before it kept in_until (and its marks):
    // its 2 views are kept, read by the Postgres marks.
    const folder = join(ctx.dir, ctx.connectorId, "totals_day_state");
    const [file] = (await readdir(folder)).filter((f) => f.startsWith("2026-12"));
    const at = join(folder, file as string);
    const old = join(ctx.dir, "old.parquet");
    await ctx.analytics.query(
      ctx.connectorId,
      sql.raw(`copy (select * exclude (in_until, late_absent) from totals_day_state
        where kind <> 'read:page' and start >= date '2026-12-01')
        to '${old}' (format parquet)`),
    );
    await rename(old, at);
    await ctx.db.execute(sql`insert into analytics_dirty (connector_id, kind, part)
      values (${ctx.connectorId}, 'totals_breakdowns', '2026-12')`);
    try {
      const a = await overview(s(), q());
      expect(a.current.pageviews).toBe(2);
      expect(changeOf(a)?.pageviews).toBeNull();
      expect(a.meta.notInYet).toBe(
        "Page numbers are copied from GA4 up to 02:00 so far, so no change is shown.",
      );
    } finally {
      await ctx.db.execute(
        sql`delete from analytics_dirty where connector_id = ${ctx.connectorId}`,
      );
    }
  });
});

// Last week's daily page reports aren't copied yet, but GA4's own visitors of
// one page for that whole week are stored (a complete read to its last day).
describe.skipIf(!url)("GA4 page report of last week not copied, the week's visitors stored", () => {
  const ctx = setup("week", { through: "2026-11-22" });
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });
  beforeAll(async () => {
    await ctx.db.insert(schema.totalsPeriodVisitors).values({
      connectorId: ctx.connectorId,
      kind: "page",
      period: "week",
      start: "2026-11-23",
      value: "/blog/a",
      pageKey: "/blog/a",
      visitors: 70,
    });
    await ctx.db.insert(schema.totalsDayState).values({
      connectorId: ctx.connectorId,
      period: "week",
      start: "2026-11-23",
      kind: "page",
      through: "2026-11-29",
      complete: true,
    });
    await markAllAnalytics(ctx.conn as ReturnType<typeof createDb>, ctx.connectorId);
    await refreshAnalytics(ctx.conn as ReturnType<typeof createDb>, ctx.connectorId, {
      dir: ctx.dir,
    });
  });

  it("keeps the week's stored visitors exact, with the daily numbers unknown", async () => {
    const a = await overview(s(), {
      projectId: ctx.projectId,
      filters: [{ field: "page", values: ["/blog/a"] }],
      range: { from: "2026-11-23", to: "2026-11-29" },
      now: NOW,
    });
    expect(a.current.visitors).toBe(70);
    expect(a.current.pageviews).toBeNull();
    expect(a.meta.notInYet).toBe("Page numbers for these days aren't copied from GA4 yet.");
  });
});

// Last week's page rows are in the copy, but its page report is being read
// again (marks not whole): GA4's own visitors and visits of the week, asked
// live for the chart's step, are kept.
describe.skipIf(!url)("GA4 page report of last week read again, the week's step asked", () => {
  const ctx = setup("asked", { through: addDay(TODAY, -1) });
  beforeAll(async () => {
    await ctx.db.execute(sql`update totals_day_state set complete = false, in_until = null
      where connector_id = ${ctx.connectorId} and kind = 'read:page'
        and start between '2026-11-23' and '2026-11-29'`);
    await markAllAnalytics(ctx.conn as ReturnType<typeof createDb>, ctx.connectorId);
    await refreshAnalytics(ctx.conn as ReturnType<typeof createDb>, ctx.connectorId, {
      dir: ctx.dir,
    });
  });

  it("keeps the visitors and visits GA4 gives for a chart's step when asked", async () => {
    const asked: StepVisitorsAsk[] = [];
    const rangeVisitors: RangeVisitors = Object.assign(
      async (): Promise<RangeVisitorsAnswer> => ({ reason: "not asked", quiet: true }),
      {
        steps: async (x: StepVisitorsAsk): Promise<StepVisitorsAnswer> => {
          asked.push(x);
          return {
            visitors: Object.fromEntries(x.steps.map((d) => [d, 99])),
            visits: Object.fromEntries(x.steps.map((d) => [d, 150])),
            saved: false,
          };
        },
      },
    );
    const a = await overTime(
      { db: ctx.db, analytics: ctx.analytics, rangeVisitors },
      {
        projectId: ctx.projectId,
        filters: BLOG,
        range: { from: "2026-11-23", to: "2026-11-29" },
        step: "week",
        now: NOW,
      },
    );
    expect(asked.map((x) => x.steps)).toEqual([["2026-11-23"]]);
    expect(
      a.points.map((p) => [p.current.visitors, p.current.visits, p.current.pageviews]),
    ).toEqual([[99, 150, null]]);
    expect(a.meta.notInYet).toBe("Page numbers for these days aren't copied from GA4 yet.");
  });
});

// November's page reports stopped (no rows, marks not whole), but GA4's own
// visitors of one page for the month and two of its weeks are stored.
describe.skipIf(!url)("GA4 page reports of November stopped, its visitors stored", () => {
  const ctx = setup("stored", {
    through: addDay(TODAY, -1),
    marksFrom: "2026-11-01",
    stuck: daysFrom("2026-11-01", "2026-11-30"),
  });
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });
  beforeAll(async () => {
    const id = ctx.connectorId;
    const stored = [
      { period: "month" as const, start: "2026-11-01", through: "2026-11-30", visitors: 120 },
      { period: "week" as const, start: "2026-11-16", through: "2026-11-22", visitors: 60 },
      { period: "week" as const, start: "2026-11-23", through: "2026-11-29", visitors: 70 },
    ];
    await ctx.db.insert(schema.totalsPeriodVisitors).values(
      stored.map((x) => ({
        connectorId: id,
        kind: "page" as const,
        period: x.period,
        start: x.start,
        value: "/blog/a",
        pageKey: "/blog/a",
        visitors: x.visitors,
      })),
    );
    await ctx.db.insert(schema.totalsDayState).values(
      stored.map((x) => ({
        connectorId: id,
        period: x.period,
        start: x.start,
        kind: "page",
        through: x.through,
        complete: true,
      })),
    );
    await markAllAnalytics(ctx.conn as ReturnType<typeof createDb>, id);
    await refreshAnalytics(ctx.conn as ReturnType<typeof createDb>, id, { dir: ctx.dir });
  });
  const page = [{ field: "page" as const, values: ["/blog/a"] }];

  it("keeps a month step's stored visitors, its other numbers unknown", async () => {
    const a = await overTime(s(), {
      projectId: ctx.projectId,
      filters: page,
      range: { from: "2026-11-01", to: "2026-11-30" },
      step: "month",
      now: NOW,
    });
    expect(a.points.map((p) => [p.current.visitors, p.current.pageviews])).toEqual([[120, null]]);
  });

  it("keeps week steps' stored visitors, compared steps too", async () => {
    const a = await overTime(s(), {
      projectId: ctx.projectId,
      filters: page,
      range: { from: "2026-11-23", to: "2026-11-29" },
      compare: "previous",
      step: "week",
      now: NOW,
    });
    expect(a.points.map((p) => [p.current.visitors, p.current.pageviews])).toEqual([[70, null]]);
    expect(a.points.map((p) => [p.previous?.visitors, p.previous?.pageviews])).toEqual([
      [60, null],
    ]);
  });
});

// Today's page report was copied at 02:30 with one view of a one-page group.
describe.skipIf(!url)("GA4 page report of today copied in part, a one-page group", () => {
  const ctx = setup("solo", {
    through: addDay(TODAY, -1),
    partial: { day: TODAY, until: Date.parse("2026-12-03T07:00:00Z"), views: 2, path: "/solo/x" },
  });
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });

  it("gives its list card no change, as the group's own answer", async () => {
    const today = { range: "today" as const, compare: "previous" as const, now: NOW };
    const own = await overview(s(), {
      projectId: ctx.projectId,
      filters: [{ field: "group", values: ["Solo"] }],
      ...today,
    });
    expect(own.current.visitors).toBe(1);
    expect(changeOf(own)?.visitors ?? null).toBeNull();
    const list = await groupCards(s(), { projectId: ctx.projectId, ...today });
    const solo = list.groups.find((x) => x.name === "Solo");
    expect(solo?.visitors?.value).toBe(1);
    expect(solo?.visitors?.change ?? null).toBeNull();
  });
});

// Yesterday's page report is still partly copied when looking at a range that
// ended yesterday (before today): that trailing day is still marked incomplete.
describe.skipIf(!url)("GA4 page report of yesterday copied in part", () => {
  const yesterday = addDay(TODAY, -1);
  const ctx = setup("yesterday-part", {
    through: addDay(TODAY, -2),
    partial: { day: yesterday, until: Date.parse("2026-12-02T17:00:00Z"), views: 6 },
  });
  const s = () => ({ db: ctx.db, analytics: ctx.analytics });

  it("marks the last day incomplete even when the range ended before today", async () => {
    const chart = await overTime(s(), {
      projectId: ctx.projectId,
      filters: BLOG,
      range: { from: "2026-11-29", to: yesterday },
      step: "day",
      now: NOW,
    });
    expect(chart.points.map((p) => [p.time.slice(0, 10), p.incomplete])).toEqual([
      ["2026-11-29", undefined],
      ["2026-11-30", undefined],
      ["2026-12-01", undefined],
      ["2026-12-02", true],
    ]);
  });
});
