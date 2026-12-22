// Sparkline series for many page groups in one counting query on raw days.

import { inGroupSql } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { addDays, today, weekShiftDays } from "../range.ts";
import type { Metrics, OverTime } from "./answer.ts";
import { firstDataMarks } from "./first-data.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { pageScopeSql } from "./raw-counts.ts";
import { counted, inRanges, notBot } from "./raw-rows.ts";
import { meta, resolve } from "./resolve.ts";
import { pick, route } from "./route.ts";
import { label, markIncomplete, nextMonthStart, stepAfter, stepBefore } from "./steps.ts";

/**
 * Page groups: a pageview counts in every group its page is in. Membership is
 * worked out once per distinct page, not per pageview.
 */
/**
 * Batched sparkline series for multiple page groups in ONE counting-copy query
 * on pure raw ranges (cards.ts groupCards). Returns null when the range is not
 * purely raw, letting groupCards fall back to per-group overTime().
 */
export async function batchRawGroupSeries(
  s: StatsStores,
  q: StatsQuery & { step: "day" | "week" | "month"; groupIds: string[] },
): Promise<Map<
  string,
  { time: string; visitors: number | null; pageviews: number | null; incomplete?: true }[]
> | null> {
  if (!q.groupIds.length) return new Map();
  const picked = await pick(s, q);
  const way = route(q, picked);
  if (way.days !== "raw") return null;
  const r = await resolve(s, q, picked);
  const step = q.step;
  const unit = sql.raw(`'${step}'`);
  const shift = step === "week" ? weekShiftDays(r.weekStart) : 0;
  const shiftDays = sql.raw(`interval '${shift} days'`);
  const trunc = (local: SQL) =>
    shift
      ? sql`(date_trunc('week', ${local} + ${shiftDays}) - ${shiftDays})`
      : sql`date_trunc(${unit}, ${local})`;
  const bucket = trunc(sql`p.viewed_at at time zone ${r.tz}`);
  const idList = sql.join(
    q.groupIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const [rows, m] = await Promise.all([
    counted<{ gid: string; key: string; visitors: number; pageviews: number }>(
      s,
      r,
      sql`
        with v as materialized (
          select p.visitor_id, p.page_key, ${bucket} as b
          from pageviews p
          where ${inRanges("p.viewed_at", r)} and ${notBot(r, "p")} and ${pageScopeSql(r, "p")}
        ),
        keys as (select distinct page_key from v),
        member as (
          select k.page_key, g.id as gid from keys k
          join page_groups g on g.project_id = ${r.projectId} and g.id in (${idList})
          where ${inGroupSql(sql.raw("k.page_key"), sql.raw("g.id"))}
        )
        select m.gid, strftime(v.b, '%Y-%m-%dT%H:%M') as key,
          count(distinct v.visitor_id)::float8 as visitors,
          count(*)::float8 as pageviews
        from v join member m using (page_key)
        group by m.gid, v.b`,
      true,
    ),
    meta(s, r),
  ]);
  const times: string[] = [];
  if (step === "day") {
    for (let d = r.range.start; d < r.range.end; d = addDays(d, 1)) times.push(`${d}T00:00`);
  } else if (step === "week") {
    const dow = new Date(Date.parse(`${r.range.start}T00:00:00Z`)).getUTCDay();
    const back = (dow - r.weekStart + 7) % 7;
    for (let d = addDays(r.range.start, -back); d < r.range.end; d = addDays(d, 7))
      times.push(`${d}T00:00`);
  } else {
    for (let d = `${r.range.start.slice(0, 7)}-01`; d < r.range.end; d = nextMonthStart(d))
      times.push(`${d}T00:00`);
  }
  const byGid = new Map<string, Map<string, { visitors: number; pageviews: number }>>();
  for (const row of rows) {
    let inner = byGid.get(row.gid);
    if (!inner) {
      inner = new Map();
      byGid.set(row.gid, inner);
    }
    inner.set(row.key, { visitors: Number(row.visitors), pageviews: Number(row.pageviews) });
  }
  const now = q.now ?? new Date();
  const local = today(m.timeZone, now);
  const first = await firstDataMarks(s, q, m);
  const labeled = times.map((t) => label(t));
  const ends = labeled.map((_, i) => labeled[i + 1] ?? m.range.to);
  const out = new Map<
    string,
    { time: string; visitors: number | null; pageviews: number | null; incomplete?: true }[]
  >();
  for (const gid of q.groupIds) {
    const inner = byGid.get(gid);
    const points: OverTime["points"] = labeled.map((time, i) => {
      const hit = inner?.get(times[i] as string);
      const unknown =
        stepAfter(time, now.getTime(), local) ||
        (first.at !== undefined && stepBefore(ends[i], first));
      return {
        time,
        current: {
          visitors: unknown ? null : (hit?.visitors ?? 0),
          pageviews: unknown ? null : (hit?.pageviews ?? 0),
        } as Metrics,
      };
    });
    const marked = markIncomplete({ meta: m, step, points }, now);
    out.set(
      gid,
      marked.points.map((p) => ({
        time: p.time,
        visitors: p.current.visitors,
        pageviews: p.current.pageviews,
        ...(p.incomplete ? { incomplete: true as const } : {}),
      })),
    );
  }
  return out;
}
