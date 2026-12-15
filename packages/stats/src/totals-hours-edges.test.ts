// Where hours of totals days meet raw days, and where an edge day has no
// hours yet. The rule: no number is ever
// worse than before hours existed ("main": the connector's whole days on
// their own dates, raw days cut at the project's midnight).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { groupDays } from "./group-days.ts";
import { groupHealth, groupPages, groupReach } from "./groups.ts";
import { dayStart } from "./hours.ts";
import type {
  RangeVisitorsAnswer,
  RangeVisitorsAsk,
  StepVisitorsAnswer,
  StepVisitorsAsk,
} from "./range-visitors.ts";
import { overTime, overview, top } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-11-26T12:00:00Z");
const KOLKATA = "Asia/Kolkata";
const NEW_YORK = "America/New_York";

/** Pageviews (and visits) per half hour on each totals day: day 20 has 1, 21 2, 22 3, 23 4. */
const PER: Record<string, number> = {
  "2026-11-20": 1,
  "2026-11-21": 2,
  "2026-11-22": 3,
  "2026-11-23": 4,
};
/** A page's visitors per day (its daily row). */
const PAGE_VISITORS: Record<string, number> = {
  "2026-11-20": 20,
  "2026-11-21": 25,
  "2026-11-22": 30,
  "2026-11-23": 35,
};
/** A page's visits per day (daily row): fewer than its hours add up to, so cut parts are capped. */
const PAGE_VISITS = 10;

const next = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Half hours of a connector day (no clock change in these days). */
function halves(day: string, tz: string) {
  const out: number[] = [];
  for (let h = dayStart(day, tz); h < dayStart(next(day), tz); h += 1_800_000) out.push(h);
  return out;
}

const ZERO = {
  engagedVisits: 0,
  events: 0,
  visitSeconds: 0,
  engagementSeconds: 0,
  newVisitors: 0,
  keyEvents: 0,
  revenue: 0,
};

async function totalsDays(db: Database, connectorId: string) {
  for (const [date, n] of Object.entries(PER)) {
    await db.insert(schema.totalsDays).values({
      connectorId,
      date,
      visitors: 40,
      visits: 48 * n,
      pageviews: 48 * n,
      ...ZERO,
    });
    await db.insert(schema.totalsBreakdowns).values({
      connectorId,
      date,
      kind: "page",
      path: "/a",
      pageKey: "/a",
      title: "A",
      visitors: PAGE_VISITORS[date] as number,
      visits: PAGE_VISITS,
      pageviews: 48 * n,
      ...ZERO,
    });
    await db.insert(schema.totalsDayState).values([
      { connectorId, period: "day", start: date, kind: "site", final: true },
      { connectorId, period: "day", start: date, kind: "page", final: true },
    ]);
  }
}

/** Hours of the site and of the page for a day (cut at 30 minutes, as the sync reads them for India). */
async function addHours(db: Database, connectorId: string, date: string, tz: string) {
  const n = PER[date] as number;
  const rows = halves(date, tz).flatMap((at) => [
    {
      connectorId,
      date,
      kind: "site" as const,
      startsAt: new Date(at),
      minutes: 30,
      visits: n,
      pageviews: n,
      ...ZERO,
    },
    {
      connectorId,
      date,
      kind: "page" as const,
      path: "/a",
      pageKey: "/a",
      startsAt: new Date(at),
      minutes: 30,
      visits: n,
      pageviews: n,
      ...ZERO,
    },
  ]);
  await db.insert(schema.totalsHours).values(rows);
  await db.insert(schema.totalsDayState).values(
    ["hours:site", "hours:page"].map((kind) => ({
      connectorId,
      period: "day" as const,
      start: date,
      kind,
      final: true,
      complete: true,
    })),
  );
}

async function raw(db: Database, connectorId: string, times: string[]) {
  const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
  for (const iso of times) {
    const at = new Date(iso);
    const id = `v${iso}`;
    batch.visitors.push({ sourceVisitorId: id, firstSeenAt: at, lastSeenAt: at });
    batch.visits.push({ sourceVisitId: id, sourceVisitorId: id, startedAt: at, endedAt: at });
    batch.pageviews.push({
      sourcePageviewId: id,
      sourceVisitId: id,
      sourceVisitorId: id,
      viewedAt: at,
      hostname: "site.com",
      urlPath: "/a",
    });
  }
  await db.transaction((tx) =>
    ingestBatch(
      tx,
      {
        connectorId,
        pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
      },
      batch,
    ),
  );
}

const notesOf = (a: { meta: { notes?: string[] } }) => a.meta.notes?.join(" ") ?? "";

// A project in India (UTC+05:30) whose GA4 property is in New York (UTC-05:00
// in November): the project is 10:30 ahead, so India's day D is New York's
// D-1 from 13:30 to D 13:30. Totals days 20 to 23 November, raw (BigQuery)
// days from 24 November.
describe.skipIf(!url)("hours where totals days meet raw days: the project ahead", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const s = () => ({ db, analytics });
  const q = (from: string, to: string) => ({ projectId, range: { from, to }, now: NOW });
  const refresh = async () => {
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
  };

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-hours-edges-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: KOLKATA })
      .returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "1",
        timeZone: NEW_YORK,
        currency: "USD",
        splitLimit: 0,
        bigQuery: { status: "ready", rawDays: [["2026-11-24", "2026-11-25"]] },
      },
      hostnames: ["site.com"],
    });
    connectorId = connector.id;
    await totalsDays(db, connectorId);
    // Raw pageviews: New York's 24th at 01:00 and 12:00 (India's 24th), and
    // 14:00 (India's 25th, 00:30).
    await raw(db, connectorId, [
      "2026-11-24T06:00:00Z",
      "2026-11-24T17:00:00Z",
      "2026-11-24T19:00:00Z",
    ]);
    // Hours of the 22nd only, at first.
    await addHours(db, connectorId, "2026-11-22", NEW_YORK);
    await refresh();
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("answers a range starting on the first raw day as before while its edge day has no hours", async () => {
    // India's 24th starts in New York's 23rd (13:30), which has no hours yet:
    // as before hours, those hours are left out, with the same note.
    const a = await overview(s(), q("2026-11-24", "2026-11-24"));
    expect(a.current.pageviews).toBe(2);
    expect(notesOf(a)).toMatch(/left out/);
  });

  it("cuts at the seam when a range ends on the first raw day", async () => {
    // India's 23rd and 24th: New York's 22nd from 13:30 (21 half hours of 3),
    // its whole 23rd (192), then the raw 24th to 13:30 (2).
    const a = await overview(s(), q("2026-11-23", "2026-11-24"));
    expect(a.meta.days).toBe("mixed");
    expect(a.current.pageviews).toBe(21 * 3 + 192 + 2);
    expect(notesOf(a)).not.toMatch(/left out|not copied|aren't copied/);
  });

  it("counts the seam's day once its hours are there (off-by-one: the day before the range)", async () => {
    await addHours(db, connectorId, "2026-11-23", NEW_YORK);
    await refresh();
    // India's 24th: New York's 23rd from 13:30 (21 half hours of 4) and the raw 24th to 13:30.
    const a = await overview(s(), q("2026-11-24", "2026-11-24"));
    expect(a.meta.days).toBe("mixed");
    expect(a.current.pageviews).toBe(21 * 4 + 2);
    expect(a.meta.parts?.map((p) => [p.days, p.from, p.to])).toEqual([
      ["totals", "2026-11-23T18:30:00.000Z", "2026-11-24T05:00:00.000Z"],
      ["raw", "2026-11-24T05:00:00.000Z", "2026-11-24T18:30:00.000Z"],
    ]);
    const notes = notesOf(a);
    expect(notes).not.toMatch(/left out/);
    // The raw day is not called a day without hours (it is raw).
    expect(notes).not.toMatch(/2026-11-24\)|24 Nov.*not copied|aren't copied/);
    expect(a.meta.unavailable ?? []).toEqual([]);
  });

  it("never gives fewer pageviews than before while an edge day's hours are missing", async () => {
    // India's 22nd and 23rd need New York's 21st (no hours): the range counts
    // New York's whole 22nd and 23rd on their own dates, as before (144 + 192).
    const a = await overview(s(), q("2026-11-22", "2026-11-23"));
    const before = 48 * 3 + 48 * 4;
    expect(a.current.pageviews).toBe(before);
    expect(notesOf(a)).toMatch(
      /Hours for 21 Nov \(the connector's time zone, America\/New_York\) aren't copied yet, so this range counts the connector's whole days 22 Nov to 23 Nov \(America\/New_York\) on their own dates, as before hours were copied\./,
    );
    expect(notesOf(a)).not.toMatch(/left out/);
    expect(a.meta.timeZone).toBe(NEW_YORK);
  });

  it("promises no hours of a kind the connector does not read", async () => {
    // Every linked project was in the property's zone at the last sync: only
    // the site's hours are read, so a page answer's note promises none.
    const setKinds = (kinds: string | null) =>
      db.execute(
        sql`update connectors set config = ${kinds ? sql`config || ${JSON.stringify({ hourKinds: kinds })}::jsonb` : sql`config - 'hourKinds'`} where id = ${connectorId}`,
      );
    await setKinds("site");
    try {
      const t = await top(s(), { ...q("2026-11-22", "2026-11-23"), by: "page" });
      expect(notesOf(t)).toMatch(
        /GA4's days are counted whole for this answer, so this range counts the connector's whole days 22 Nov to 23 Nov \(America\/New_York\) on their own dates\./,
      );
      expect(notesOf(t)).not.toMatch(/aren't copied|not copied yet/);
    } finally {
      await setKinds(null);
    }
    const t = await top(s(), { ...q("2026-11-22", "2026-11-23"), by: "page" });
    expect(notesOf(t)).toMatch(/Hours for 21 Nov .* aren't copied yet/);
  });

  it("keeps a top list's visitors at least as before and caps a cut day's visits", async () => {
    // India's 23rd: New York's 22nd from 13:30 and its 23rd to 13:30, both with hours.
    const t = await top(s(), { ...q("2026-11-23", "2026-11-23"), by: "page" });
    const row = t.rows[0] as unknown as Record<string, unknown>;
    expect(row.pageviews).toBe(21 * 3 + 27 * 4);
    // Before hours: New York's own 23rd, one row: exactly 35. Now at least
    // that, and at most both whole days the hours are in (30 + 35).
    expect(row.visitors).toBeNull();
    expect(row.visitorsAtLeast).toBe(35);
    expect(row.visitorsAtMost).toBe(30 + 35);
    expect(notesOf(t)).toMatch(
      /Visitors of the listed values: a part of a day cut by hours has no visitors of its own, so they are at least the connector's own numbers for its day 23 Nov \(America\/New_York\), as before hours were copied, and at most the connector's whole days the counted hours are in \(days 22 Nov to 23 Nov, America\/New_York\), added up\./,
    );
    // Each cut part's visits are at most its whole day's (10 each).
    expect(row.visits).toBe(PAGE_VISITS * 2);
    // The headline with a page filter: visitors at most both whole days' (no GA4 to ask here).
    const a = await overview(s(), {
      ...q("2026-11-23", "2026-11-23"),
      filters: [{ field: "page", values: ["/a"] }],
    });
    // The same bounds as the list: at least as before (New York's own 23rd).
    expect(a.current.visitors).toBeNull();
    expect(a.current.visitorsAtLeast).toBe(35);
    expect(a.current.visitorsAtMost).toBe(30 + 35);
  });

  it("says when a cut day's hours grouped rare values into (other)", async () => {
    await db.execute(
      sql`update totals_day_state set other_rows = true where kind = 'hours:page' and start = '2026-11-22'`,
    );
    await refresh();
    const t = await top(s(), { ...q("2026-11-23", "2026-11-23"), by: "page" });
    expect(notesOf(t)).toMatch(
      /On 1 day\(s\) cut by hours the connector grouped its rarest values of some hours into one \(other\) row \(2026-11-22\)/,
    );
  });

  it("reads one connector day for a one-day group question, and none of the raw seam", async () => {
    await addHours(db, connectorId, "2026-11-21", NEW_YORK);
    await refresh();
    const [connector] = await db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    const c = { ...(connector as NonNullable<typeof connector>), primary: true };
    const one = await groupDays(s(), projectId, c, { from: "2026-11-22", to: "2026-11-22" }, NOW);
    expect(one.totals).toEqual([{ from: "2026-11-22", to: "2026-11-22" }]);
    const seam = await groupDays(s(), projectId, c, { from: "2026-11-23", to: "2026-11-24" }, NOW);
    expect(seam.totals).toEqual([{ from: "2026-11-23", to: "2026-11-23" }]);
    expect(seam.raw.map((r) => [r.start.toISOString(), r.end.toISOString()])).toEqual([
      ["2026-11-24T05:00:00.000Z", "2026-11-24T18:30:00.000Z"],
    ]);
  });

  it("cuts both edges once every edge day has hours", async () => {
    // India's 22nd and 23rd: New York's 21st from 13:30 (21 × 2), its whole
    // 22nd (144) and its 23rd to 13:30 (27 × 4).
    const a = await overview(s(), q("2026-11-22", "2026-11-23"));
    expect(a.current.pageviews).toBe(21 * 2 + 144 + 27 * 4);
    expect(a.meta.timeZone).toBe(KOLKATA);
    expect(notesOf(a)).not.toMatch(/aren't copied|left out/);
  });
  it("lists page groups sorted, with and without days cut by hours", async () => {
    const [g] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "A pages" })
      .returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/a" });
    // Cut by hours (India's 23rd): sorted by visitors, which read the days before hours.
    for (const sort of ["visitors", "pageviews"]) {
      const cut = await top(s(), { ...q("2026-11-23", "2026-11-23"), by: "group", sort });
      const row = cut.rows[0] as unknown as Record<string, unknown>;
      expect(row.value).toBe(g?.id);
      expect(row.pageviews).toBe(21 * 3 + 27 * 4);
      expect([row.visitorsAtLeast, row.visitorsAtMost]).toEqual([35, 30 + 35]);
    }
    // Not cut (India's 21st needs New York's 20th, without hours): as before.
    const whole = await top(s(), {
      ...q("2026-11-21", "2026-11-21"),
      by: "group",
      sort: "pageviews",
      dir: "asc",
    });
    expect((whole.rows[0] as unknown as Record<string, unknown>).pageviews).toBe(48 * 2);
  });

  it("keeps a mixed top list's visitors as a range holding the hours' whole day", async () => {
    // India's 24th: New York's 23rd from 13:30 (hours, 21 × 4) and the raw
    // 24th to 13:30 (2 pageviews, 2 visitors). Before hours: the raw part
    // alone, 2 visitors. Now at least that, and at most that plus New York's
    // whole 23rd (35).
    const t = await top(s(), { ...q("2026-11-24", "2026-11-24"), by: "page" });
    const row = t.rows[0] as unknown as Record<string, unknown>;
    expect(row.pageviews).toBe(21 * 4 + 2);
    expect(row.visitors).toBeNull();
    expect([row.visitorsAtLeast, row.visitorsAtMost]).toEqual([2, 2 + 35]);
    // New York's 24th is a raw day: the note never calls it the connector's own numbers.
    expect(notesOf(t)).not.toMatch(/its day 24 Nov/);
    expect(notesOf(t)).toMatch(
      /at most the connector's whole days the counted hours are in \(day 23 Nov, America\/New_York\), added up/,
    );
    // The headline with the page: the same range (no GA4 to ask here).
    const a = await overview(s(), {
      ...q("2026-11-24", "2026-11-24"),
      filters: [{ field: "page", values: ["/a"] }],
    });
    expect(a.current.pageviews).toBe(21 * 4 + 2);
    expect([a.current.visitorsAtLeast, a.current.visitorsAtMost]).toEqual([2, 2 + 35]);
  });

  it("says which hours group answers leave out once hours exist, and never calls them exact", async () => {
    const range = { from: "2026-11-24", to: "2026-11-24" };
    const reach = await groupReach(s(), projectId, "A pages", { range, now: NOW });
    // New York's 23rd from 13:30 is India's 24th to 10:30: read whole only on
    // its own date (23), so left out here, as before hours were copied.
    expect(reach.exact).toBe(false);
    expect(reach.visits).toBe(2);
    expect(reach.meta.notes.join(" ")).toMatch(
      /2026-11-24: the hours from 24 Nov 00:00 to 24 Nov 10:30 \(Asia\/Kolkata\) are left out\. They belong to the connector's day 2026-11-23/,
    );
    const health = await groupHealth(s(), projectId, "A pages", { range, now: NOW });
    expect(health.meta.notes.join(" ")).toMatch(/24 Nov 00:00 to 24 Nov 10:30 .* left out/);
    // Pages without views on India's 23rd count New York's whole 23rd: the range says so.
    const pages = await groupPages(s(), projectId, "A pages", {
      noViews: true,
      range: { from: "2026-11-23", to: "2026-11-23" },
      now: NOW,
    });
    expect([pages.meta.range?.from, pages.meta.range?.to]).toEqual([
      "2026-11-23T05:00:00.000Z",
      "2026-11-24T05:00:00.000Z",
    ]);
    expect(pages.meta.notes.join(" ")).toMatch(
      /2026-11-23: the hours from 23 Nov 00:00 to 23 Nov 10:30 \(Asia\/Kolkata\) are left out\. They belong to the connector's day 2026-11-22/,
    );
  });

  it("asks GA4 for a page group's visitors as GA4's whole days, with one short note", async () => {
    const [g] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Group days" })
      .returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/a" });
    const filters = [{ field: "group" as const, values: [g?.id as string] }];
    const ranges: RangeVisitorsAsk[] = [];
    const steps: StepVisitorsAsk[] = [];
    const rangeVisitors = Object.assign(
      async (x: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        ranges.push(x);
        return { visitors: 50, visits: 60, saved: true };
      },
      {
        steps: async (x: StepVisitorsAsk): Promise<StepVisitorsAnswer> => {
          steps.push(x);
          return {
            visitors: Object.fromEntries(x.steps.map((k) => [k, 9])),
            visits: Object.fromEntries(x.steps.map((k) => [k, 11])),
            saved: true,
          };
        },
      },
    );
    const note = "GA4 page-group visitors are counted per GA4 day (New York time).";
    // India's 22nd and 23rd are cut by hours, but a group is asked as GA4's own 22nd and 23rd.
    const a = await overview(
      { db, analytics, rangeVisitors },
      { ...q("2026-11-22", "2026-11-23"), filters },
    );
    expect(ranges.map((x) => [x.start, x.end, x.window ?? null])).toEqual([
      ["2026-11-22", "2026-11-24", null],
    ]);
    expect(a.current.visitors).toBe(50);
    expect(a.current).not.toHaveProperty("visitorsAtLeast");
    expect(a.meta.notes?.filter((n) => n === note)).toHaveLength(1);
    expect(notesOf(a)).not.toMatch(/couldn't count your exact hours/);
    // Day steps: one ask without windows, each step exact, the same one note.
    const t = await overTime(
      { db, analytics, rangeVisitors },
      { ...q("2026-11-22", "2026-11-23"), filters, step: "day" },
    );
    expect(steps.map((x) => [x.steps, x.windows ?? null])).toEqual([
      [["2026-11-22", "2026-11-23"], null],
    ]);
    expect(t.points.map((p) => p.current.visitors)).toEqual([9, 9]);
    expect(t.meta.notes?.filter((n) => n === note)).toHaveLength(1);
  });

  it("asks a page group's one day (today, yesterday) as the project's exact hours, as its pageviews", async () => {
    const [g] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "One day" })
      .returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/a" });
    const filters = [{ field: "group" as const, values: [g?.id as string] }];
    const ranges: RangeVisitorsAsk[] = [];
    let hoursFail = false;
    const rangeVisitors = async (x: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
      ranges.push(x);
      if (x.window && hoursFail) return { reason: "GA4 did not answer within 4 seconds" };
      return x.window
        ? { visitors: 70, visits: 80, saved: false }
        : { visitors: 50, visits: 60, saved: true };
    };
    // India's 23rd (and the 22nd compared) are New York's 22nd from 13:30 to
    // the 23rd at 13:30 (and a day earlier): GA4 is asked those hours, never
    // New York's own 23rd, which would be half a day off the pageviews.
    const a = await overview(
      { db, analytics, rangeVisitors },
      { ...q("2026-11-23", "2026-11-23"), filters, compare: "previous" },
    );
    expect(ranges.map((x) => [x.start, x.end, x.window ?? null])).toEqual([
      [
        "2026-11-22",
        "2026-11-24",
        { from: "2026-11-22T18:30:00.000Z", to: "2026-11-23T18:30:00.000Z" },
      ],
      [
        "2026-11-21",
        "2026-11-23",
        { from: "2026-11-21T18:30:00.000Z", to: "2026-11-22T18:30:00.000Z" },
      ],
    ]);
    expect(a.current.pageviews).toBe(3 * 21 + 4 * 27);
    expect([a.current.visitors, a.previous?.visitors]).toEqual([70, 70]);
    expect(notesOf(a)).not.toMatch(/per GA4 day|GA4's whole days/);
    // GA4 can't count the hours: its whole day, said once, as for the site.
    ranges.length = 0;
    hoursFail = true;
    const b = await overview(
      { db, analytics, rangeVisitors },
      { ...q("2026-11-23", "2026-11-23"), filters },
    );
    expect(ranges.map((x) => Boolean(x.window))).toEqual([true, false]);
    expect(b.current.visitors).toBe(50);
    expect(notesOf(b)).toMatch(
      /Visitors cover GA4's whole days \(New York time\), as GA4 couldn't count your exact hours just now\./,
    );
  });

  it("asks a page group's weeks step by step when they don't start on Monday", async () => {
    const [g] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "Sunday weeks" })
      .returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/a" });
    const filters = [{ field: "group" as const, values: [g?.id as string] }];
    const steps: StepVisitorsAsk[] = [];
    const rangeVisitors = Object.assign(
      async (): Promise<RangeVisitorsAnswer> => ({ visitors: 50, visits: 60, saved: true }),
      {
        // As the sync: GA4's week dimension is ISO weeks only; windows work for any week.
        steps: async (x: StepVisitorsAsk): Promise<StepVisitorsAnswer> => {
          steps.push(x);
          if (!x.windows && x.steps.some((d) => new Date(`${d}T00:00:00Z`).getUTCDay() !== 1))
            return { reason: "GA4's weeks start on Monday" };
          return {
            visitors: Object.fromEntries(x.steps.map((k) => [k, 9])),
            visits: Object.fromEntries(x.steps.map((k) => [k, 11])),
            saved: false,
          };
        },
      },
    );
    await db.update(schema.projects).set({ weekStart: 0 }).where(eq(schema.projects.id, projectId));
    try {
      // India's Sunday 22nd and Monday 23rd: one week step, from Sunday the 22nd.
      const t = await overTime(
        { db, analytics, rangeVisitors },
        { ...q("2026-11-22", "2026-11-23"), filters, step: "week" },
      );
      expect(t.points.map((p) => p.time)).toEqual(["2026-11-22T00:00"]);
      expect(t.points.map((p) => p.current.visitors)).toEqual([9]);
      expect(steps.at(-1)?.windows).toBeDefined();
    } finally {
      await db
        .update(schema.projects)
        .set({ weekStart: 1 })
        .where(eq(schema.projects.id, projectId));
    }
  });

  it("never gives 0 stored visitors beside page views when GA4 can't be asked", async () => {
    // A page with hours on New York's 22nd and 23rd but no daily rows yet (a
    // day whose page report isn't copied): its stored visitors read 0.
    const rows = [...halves("2026-11-22", NEW_YORK), ...halves("2026-11-23", NEW_YORK)].map(
      (at) => ({
        connectorId,
        date: new Date(at - 5 * 3_600_000).toISOString().slice(0, 10),
        kind: "page" as const,
        path: "/new",
        pageKey: "/new",
        startsAt: new Date(at),
        minutes: 30,
        visits: 1,
        pageviews: 1,
        ...ZERO,
      }),
    );
    await db.insert(schema.totalsHours).values(rows);
    await refresh();
    try {
      const rangeVisitors = async (): Promise<RangeVisitorsAnswer> => ({
        reason: "GA4 did not answer",
      });
      const a = await overview(
        { db, analytics, rangeVisitors },
        { ...q("2026-11-23", "2026-11-23"), filters: [{ field: "page", values: ["/new"] }] },
      );
      expect(a.current.pageviews).toBe(48);
      expect(a.current.visitors).toBeNull();
      expect(a.current).not.toHaveProperty("visitorsAtLeast");
      expect(notesOf(a)).not.toMatch(/GA4's whole days/);
    } finally {
      await db.delete(schema.totalsHours).where(sql`${schema.totalsHours.pageKey} = '/new'`);
      await refresh();
    }
  });

  it("gives the stored whole-day visitors, never a range, when GA4 can't be asked either way", async () => {
    const asked: RangeVisitorsAsk[] = [];
    const rangeVisitors = Object.assign(
      async (x: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        asked.push(x);
        return { reason: "GA4 did not answer" };
      },
      {
        steps: async (_: StepVisitorsAsk): Promise<StepVisitorsAnswer> => ({
          reason: "GA4 did not answer",
        }),
      },
    );
    const note =
      "Visitors cover GA4's whole days (New York time), as GA4 couldn't count your exact hours just now.";
    // India's 23rd is cut by hours (New York's 22nd and 23rd): asked as its
    // hours, then as New York's 23rd; both fail, so New York's own stored
    // 23rd (40 visitors), as before hours.
    const a = await overview({ db, analytics, rangeVisitors }, q("2026-11-23", "2026-11-23"));
    expect(asked.map((x) => Boolean(x.window))).toEqual([true, false]);
    expect(a.current.visitors).toBe(40);
    expect(a.current).not.toHaveProperty("visitorsAtLeast");
    expect(a.meta.notes?.filter((n) => n === note)).toHaveLength(1);
    expect(notesOf(a)).not.toMatch(/could not give its own number/);
    // Day steps the same, with the time zone of the property.
    const t = await overTime(
      { db, analytics, rangeVisitors },
      { ...q("2026-11-23", "2026-11-23"), step: "day" },
    );
    expect(t.points.map((p) => p.current.visitors)).toEqual([40]);
    expect(notesOf(t)).toMatch(
      /Visitors of 1 chart step covers GA4's whole days \(New York time\), as GA4 couldn't count your exact hours just now\./,
    );
  });
});

// A project in New York whose GA4 property is in India: the project is 10:30
// behind, so New York's day D is India's D from 10:30 to D+1 10:30. Totals
// days 20 to 23 November (India's), with hours of 21 to 23; raw days from 24.
describe.skipIf(!url)("hours where totals days meet raw days: the project behind", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const s = () => ({ db, analytics });
  const q = (from: string, to: string) => ({ projectId, range: { from, to }, now: NOW });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-hours-behind-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: NEW_YORK })
      .returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "2",
        timeZone: KOLKATA,
        currency: "USD",
        splitLimit: 0,
        bigQuery: { status: "ready", rawDays: [["2026-11-24", "2026-11-25"]] },
      },
      hostnames: ["site.com"],
    });
    connectorId = connector.id;
    await totalsDays(db, connectorId);
    for (const d of ["2026-11-21", "2026-11-22", "2026-11-23"])
      await addHours(db, connectorId, d, KOLKATA);
    // Raw pageviews: India's 24th at 05:00 (New York's 23rd) and 12:00 (New York's 24th).
    await raw(db, connectorId, ["2026-11-23T23:30:00Z", "2026-11-24T06:30:00Z"]);
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("cuts at the seam when the first raw day starts inside the range", async () => {
    // New York's 23rd: India's 23rd from 10:30 (27 half hours of 4), then
    // the raw 24th to 10:30 (1).
    const a = await overview(s(), q("2026-11-23", "2026-11-23"));
    expect(a.meta.days).toBe("mixed");
    expect(a.current.pageviews).toBe(27 * 4 + 1);
    expect(notesOf(a)).not.toMatch(/left out|aren't copied/);
  });

  it("cuts a longer range: the day before the seam whole", async () => {
    // New York's 22nd and 23rd: India's 22nd from 10:30 (27 × 3), its whole 23rd, the raw 24th to 10:30.
    const a = await overview(s(), q("2026-11-22", "2026-11-23"));
    expect(a.current.pageviews).toBe(27 * 3 + 192 + 1);
  });

  it("answers a range starting on the first raw day from raw days only", async () => {
    const a = await overview(s(), q("2026-11-24", "2026-11-24"));
    expect(a.meta.days).toBe("raw");
    expect(a.current.pageviews).toBe(1);
  });

  it("counts as before when a range's first day has no hours", async () => {
    // New York's 20th starts in India's 20th (10:30), which has no hours:
    // India's whole 20th to 23rd on their own dates, as before (48 × 10).
    const a = await overview(s(), q("2026-11-20", "2026-11-23"));
    expect(a.current.pageviews).toBe(48 * (1 + 2 + 3 + 4));
    // India's 24th is raw: it needs no hours, and the note does not name it.
    expect(notesOf(a)).toMatch(
      /Hours for 20 Nov \(the connector's time zone, Asia\/Kolkata\) aren't copied yet, so this range counts the connector's whole days 20 Nov to 23 Nov/,
    );
  });
});

/** Totals days with `n` pageviews and visits per half hour (and the page's rows), and their hours when asked. */
async function plainDays(
  db: Database,
  connectorId: string,
  days: string[],
  hours: string[],
  tz: string,
) {
  for (const date of days) {
    await db.insert(schema.totalsDays).values({
      connectorId,
      date,
      visitors: 40,
      visits: 48,
      pageviews: 48,
      ...ZERO,
    });
    await db.insert(schema.totalsDayState).values({
      connectorId,
      period: "day",
      start: date,
      kind: "site",
      final: true,
    });
  }
  for (const date of hours) {
    await db.insert(schema.totalsHours).values(
      halves(date, tz).map((at) => ({
        connectorId,
        date,
        kind: "site" as const,
        startsAt: new Date(at),
        minutes: 30,
        visits: 1,
        pageviews: 1,
        ...ZERO,
      })),
    );
    await db.insert(schema.totalsDayState).values({
      connectorId,
      period: "day",
      start: date,
      kind: "hours:site",
      final: true,
      complete: true,
    });
  }
}

const daysFrom = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d <= to; d = next(d)) out.push(d);
  return out;
};

// A project in New York whose GA4 property is in India; raw (BigQuery) days
// 20 to 24 November (India's), totals days before and after, the site's hours
// from 10 November. A range whose first edge day has no hours falls back to
// the old rule (rawEdges): every totals part then counts the connector's
// whole days, as before hours, so nothing is lost where it meets a raw part.
describe.skipIf(!url)("a mixed range that falls back to the old rule", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const s = () => ({ db, analytics });
  const refresh = async () => {
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
  };

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-hours-fallback-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: NEW_YORK })
      .returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "3",
        timeZone: KOLKATA,
        currency: "USD",
        splitLimit: 0,
        bigQuery: { status: "ready", rawDays: [["2026-11-20", "2026-11-24"]] },
      },
      hostnames: ["site.com"],
    });
    connectorId = connector.id;
    const totals = [...daysFrom("2026-11-05", "2026-11-19"), "2026-11-25", "2026-11-26"];
    await plainDays(
      db,
      connectorId,
      totals,
      totals.filter((d) => d >= "2026-11-10"),
      KOLKATA,
    );
    // Raw pageviews: India's 20th at 05:00 and its 24th at 12:00.
    await raw(db, connectorId, ["2026-11-19T23:30:00Z", "2026-11-24T06:30:00Z"]);
    await refresh();
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("counts every totals part's whole days as before, losing no hour at a raw seam", async () => {
    // New York's 5th to 26th: India's 5th starts at 10:30 and has no hours,
    // so the old rule: India's whole 5th to 19th (15 × 48), the raw 20th to
    // 24th (2) and India's whole 25th and 26th (2 × 48). Not the 25th cut at
    // 10:30 (10.5 hours counted by neither part).
    const a = await overview(s(), {
      projectId,
      range: { from: "2026-11-05", to: "2026-11-26" },
      now: new Date("2026-11-27T12:00:00Z"),
    });
    expect(a.meta.days).toBe("mixed");
    expect(a.current.pageviews).toBe(17 * 48 + 2);
    expect(a.meta.parts?.map((p) => [p.days, p.start, p.end])).toEqual([
      ["totals", "2026-11-05", "2026-11-19"],
      // From India's 20th, 00:00 (New York's 19th, 13:30), as before hours.
      ["raw", "2026-11-19", "2026-11-24"],
      ["totals", "2026-11-25", "2026-11-26"],
    ]);
    // The chart's days add up to the same, but for the two steps where the
    // parts meet in two time zones: New York's 19th (India's whole 19th and
    // India's 20th up to 10:30, with its pageview: 34.5 hours) and New
    // York's 24th up to 13:30 (its pageview): blank, never a longer or
    // shorter day.
    const chart = await overTime(s(), {
      projectId,
      range: { from: "2026-11-05", to: "2026-11-26" },
      now: new Date("2026-11-27T12:00:00Z"),
      step: "day",
    });
    expect(chart.points.filter((p) => p.current.pageviews === null).map((p) => p.time)).toEqual([
      "2026-11-19T00:00",
      "2026-11-24T00:00",
    ]);
    expect(chart.points.reduce((n, p) => n + (p.current.pageviews ?? 0), 0)).toBe(
      17 * 48 + 2 - (48 + 1) - 1,
    );
  });

  it("counts as before after the connector's midnight, while today has no hours yet", async () => {
    // India's 27th has started (01:30 there, New York's 26th 15:00) with day
    // totals but no hours: the range's end needs them, so the old rule:
    // the raw days from New York's 20th (India's 20th 10:30: its pageview
    // at 05:00 is New York's 19th) and India's whole 25th and 26th.
    await plainDays(db, connectorId, ["2026-11-27"], [], KOLKATA);
    await refresh();
    const now = new Date("2026-11-26T20:00:00Z");
    const a = await overview(s(), {
      projectId,
      range: { from: "2026-11-20", to: "2026-11-26" },
      now,
    });
    expect(a.current.pageviews).toBe(1 + 2 * 48);
    // Today's question: New York's 26th, the connector's 26th and 27th (no hours): as before.
    const today = await overview(s(), { projectId, range: "today", now });
    expect(today.current.pageviews).toBe(48);
  });
});
