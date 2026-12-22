// How visits reach a group: visits that started in it and visits that came from elsewhere.

import { CountingCopyNotReady } from "@pragnatics/analytics";
import { filtersBots } from "@pragnatics/core";
import { inGroupSql } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { notOtherRow } from "../filters.ts";
import {
  type GroupDays,
  type GroupRange,
  groupDays,
  groupEntryVisits,
  inRawDays,
} from "../group-days.ts";
import { groupTables } from "../group-tables.ts";
import type { StatsStores } from "../stats.ts";
import { askedDays, countedConnector, NO_ANALYTICS } from "./counted.ts";
import { group } from "./lookup.ts";

/**
 * How visits reach a group in a range: visits with a pageview of one of its
 * pages (`visits`, as stats/overview with the group filter counts them),
 * those whose entry page is in the group (`startedInGroup`) and those that
 * entered elsewhere (`cameFromOther`). Exact on raw days. Totals days keep
 * no visit paths: `visits` and `cameFromOther` are null for a range with
 * them, and `startedInGroup` adds their entry page rows (each visit has one
 * entry page) when the connector stores them, else it is null too.
 */
export async function groupReach(
  s: StatsStores,
  projectId: string,
  name: string,
  options: { range?: GroupRange; connector?: string; now?: Date } = {},
) {
  const { db } = s;
  const g = await group(db, projectId, name);
  const asked = await countedConnector(db, projectId, options.connector);
  const empty = (range: { start: string; end: string }, note: string, notReady = false) => ({
    group: { id: g.id, name: g.name },
    range,
    visits: null,
    startedInGroup: null,
    cameFromOther: null,
    exact: false,
    // The counting copy is still being built: nothing is known yet (not "no visits").
    ...(notReady ? { notReady: true } : {}),
    meta: { connector: null, range: null, counted: null, copy: null, notes: [note] },
  });
  if (!asked)
    return empty(await askedDays(db, projectId, options.range, options.now), NO_ANALYTICS);
  let days: GroupDays;
  try {
    days = await groupDays(s, projectId, asked, options.range, options.now);
  } catch (error) {
    if (!(error instanceof CountingCopyNotReady)) throw error;
    return empty(await askedDays(db, projectId, options.range, options.now), error.message, true);
  }
  const notes = [...days.notes];
  let startedAtLeast = false;
  const tables = await groupTables(db, projectId, undefined, [g.id]);
  // An (other) row is in no group (filters.ts, OTHER_PAGE_KEY).
  const inGroup = (col: string) =>
    sql`(${notOtherRow(sql.raw(col))} and ${inGroupSql(sql.raw(col), sql`${g.id}`)})`;
  let visits = 0;
  let started: number | null = 0;
  if (days.raw.length) {
    const hideBots = filtersBots(asked);
    const [row] = await s.analytics.query<{ visits: number; started: number }>(
      asked.id,
      sql`
      with v as (select distinct p.visit_id from pageviews p
        where ${inRawDays(days, sql`p.viewed_at`)}${hideBots ? sql` and not coalesce(p.is_bot, false)` : sql``} and ${inGroup("p.page_key")})
      select count(*)::int as visits,
        (count(*) filter (where vi.entry_page_key is not null and ${inGroup("vi.entry_page_key")}))::int as started
      from v left join visits vi on vi.id = v.visit_id`,
      { tables, ranges: days.raw.map((r) => [r.start, r.end] as [Date, Date]) },
    );
    visits = Number(row?.visits ?? 0);
    started = Number(row?.started ?? 0);
  }
  if (days.totals.length) {
    const profile = await s.analytics.profile(asked.id);
    const entries = profile.totals?.kinds.entry_page?.includes("visits") ?? false;
    const list = days.totals.map((t) => `${t.from} to ${t.to}`).join(", ");
    if (entries && started !== null) {
      const atLeast: string[] = [];
      for (const t of days.totals) {
        const part = await groupEntryVisits(s, asked.id, t, inGroup, { tables });
        started += part.visits;
        atLeast.push(...part.atLeastDays);
      }
      notes.push(
        `${list} are totals days (no visit paths are kept): visits and cameFromOther are null; startedInGroup adds those days' entry page rows of the group's pages.`,
      );
      startedAtLeast = atLeast.length > 0;
      if (atLeast.length)
        notes.push(
          `On ${atLeast.length} day(s) (${atLeast.slice(0, 5).join(", ")}${atLeast.length > 5 ? ", …" : ""}) only the most visited entry pages were kept one by one and the rest in one (other) row, which is in no group: startedInGroup is at least.`,
        );
    } else {
      started = null;
      notes.push(
        `${list} are totals days (no visit paths are kept) and the connector stores no entry pages with visits for them: visits, startedInGroup and cameFromOther are null.`,
      );
    }
  }
  // Raw days only: visit paths are known. Hours left out (groupDays' notes)
  // keep the numbers of the rest, but they are not the whole range's.
  const paths = days.totals.length === 0;
  const exact = paths && !days.partial;
  return {
    group: { id: g.id, name: g.name },
    range: days.range,
    visits: paths ? visits : null,
    startedInGroup: started,
    cameFromOther: paths && started !== null ? visits - started : null,
    exact,
    // Some entry pages were pooled in an (other) row: startedInGroup is at least.
    ...(startedAtLeast ? { startedAtLeast: true } : {}),
    meta: {
      connector: { connectorId: asked.id, name: asked.name },
      range: { start: days.range.start, end: days.range.end },
      // The instants the numbers read, first to last (ISO, [from, to)): a
      // totals day is read whole, so they can start or end at another hour
      // than the range's days.
      counted: days.counted
        ? { from: days.counted.from.toISOString(), to: days.counted.to.toISOString() }
        : null,
      copy: null,
      notes: [
        "visits: visits with a pageview of one of the group's pages in the range; startedInGroup: those whose entry page (the visit's first page) is in the group; cameFromOther: those that entered on another page.",
        ...notes,
      ],
    },
  };
}
