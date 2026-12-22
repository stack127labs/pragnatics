// Writes one report page of an item into the totals tables in one transaction (writePage).

import { randomUUID } from "node:crypto";
import {
  type Ga4Period,
  type Ga4PeriodKind,
  type Ga4Report,
  ga4PeriodReport,
} from "@pragnatics/connectors";
import type { schema } from "@pragnatics/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { upsert } from "../bing.ts";
import { inSpans } from "../ga4-bigquery.ts";
import {
  channelOf,
  clean,
  ga4Page,
  insertAll,
  insertMerging,
  pageKey,
  rowPage,
  saveRejects,
  tableRows,
  whole,
} from "./breakdown-rows.ts";
import { type Ctx, type Item, reloadCopied, type Tx } from "./context.ts";
import { dayFlags, markPageRead, markTotals, PAGE_READ, rangeWhere } from "./day-state.ts";
import {
  addDays,
  dayIn,
  earliest,
  isoWeekMonday,
  latest,
  monthStart,
  periodEnd,
  periodStarts,
  weekStart,
  yearMonthStart,
} from "./days.ts";
import { SPLIT_NO_QUERY, splitDropsQuery } from "./split-pieces.ts";
import {
  BREAKDOWN_KIND,
  type BreakdownTable,
  notEvent,
  type PartName,
  PERIOD_KIND,
  totalsBreakdowns,
  totalsDayState,
  totalsDays,
  totalsPeriodVisitors,
} from "./tables.ts";

/** The days a report reads: users per week and month need whole weeks and months. */
export function reportRange(item: Item, name: PartName): [string, string] {
  if (item.redo?.days[0]) return [item.redo.days[0], item.redo.days[0]];
  if (name === "usersWeek") return [weekStart(item.from), item.weekTo ?? item.to];
  if (name === "usersMonth") return [monthStart(item.from), item.to];
  return [item.from, item.to];
}

/**
 * Writes one report page of an item in one transaction, with `after` (the
 * plan's next place). The first page of a table's first report replaces what
 * Pragnatics had for those days.
 */
export async function writePage(
  ctx: Ctx,
  item: Item,
  name: PartName,
  report: Ga4Report,
  /** The last page of this report for the item. */
  last: boolean,
  after: (tx: Tx) => Promise<void>,
) {
  let rows = 0;
  const next: Partial<Item> = {};
  const [readFrom, readTo] = reportRange(item, name);
  // Copied (raw) days get no totals. Their ISO weeks and months keep GA4's
  // own users: visitors cannot be added up, so a week or month of raw days (or
  // of both kinds) is exact only from GA4's own number.
  const totalsDay = (day: string) => !inSpans(ctx.copied, day);
  await ctx.db.transaction(async (tx) => {
    // The copied days as committed now, read in the write's transaction.
    await reloadCopied(ctx, tx);
    // A day asked again in pieces adds to what its earlier pieces wrote.
    const first = !item.redo && item.part === 0 && item.offset === 0;
    if (name === "daily") {
      // Day totals are replaced row by row. The first page sets every stored
      // day of the read to zero first, so a day GA4 no longer gives keeps no
      // old numbers; days of later pages are written over it.
      if (first)
        await tx
          .update(totalsDays)
          .set({
            visitors: 0,
            visits: 0,
            engagedVisits: 0,
            pageviews: 0,
            visitSeconds: null,
            engagementSeconds: 0,
            newVisitors: 0,
            keyEvents: 0,
            revenue: 0,
            readAt: ctx.now(),
          })
          .where(rangeWhere(ctx, item.from, item.to));
      const values = report.rows
        .filter((r) => totalsDay(r.keys[0] as string))
        .map(({ keys, values: v }) => ({
          connectorId: ctx.connectorId,
          date: keys[0] as string,
          visitors: whole(v[0]),
          newVisitors: whole(v[1]),
          visits: whole(v[3]),
          engagedVisits: whole(v[4]),
          pageviews: whole(v[5]),
          // Not GA4's eventCount (automatic events included): the events report
          // sets the day's events from its custom event names (below).
          engagementSeconds: v[7] ?? 0,
          keyEvents: v[8] ?? 0,
          revenue: v[9] ?? 0,
          readAt: ctx.now(),
        }));
      rows += await upsert(tx, totalsDays, [totalsDays.connectorId, totalsDays.date], values);
      // Days GA4 left out had no data: after the last page the days not stored
      // yet are stored as zero, so every day from the first day is there.
      const firstDay = ctx.firstDay;
      if (last && firstDay) {
        const zero: Record<string, unknown>[] = [];
        const state: Record<string, unknown>[] = [];
        // GA4 changes a day for 24 to 48 hours: older days are final.
        const settled = addDays(dayIn(ctx.config.timeZone, ctx.now()), -2);
        for (let d = latest(item.from, firstDay); d <= item.to; d = addDays(d, 1)) {
          if (!totalsDay(d)) continue;
          zero.push({
            connectorId: ctx.connectorId,
            date: d,
            visitors: 0,
            visits: 0,
            engagedVisits: 0,
            pageviews: 0,
            events: 0,
            engagementSeconds: 0,
            newVisitors: 0,
            keyEvents: 0,
            revenue: 0,
            // When the day was written: kept range answers of it read before are not fresh.
            readAt: ctx.now(),
          });
          state.push({
            connectorId: ctx.connectorId,
            period: "day",
            start: d,
            kind: "site",
            final: d < settled,
            readAt: ctx.now(),
          });
        }
        await insertAll(tx, totalsDays, zero);
        await upsert(
          tx,
          totalsDayState,
          [
            totalsDayState.connectorId,
            totalsDayState.period,
            totalsDayState.start,
            totalsDayState.kind,
          ],
          state as (typeof totalsDayState.$inferInsert)[],
        );
      }
      await markTotals(tx, ctx, ["totals_days", "totals_day_state"], readFrom, readTo);
    } else if (name === "dailyRates") {
      // GA4's average session length × sessions: the day's total visit seconds.
      const rateRows = report.rows
        .filter((x) => totalsDay(x.keys[0] as string))
        .map((r) => ({
          date: r.keys[0] as string,
          rate: r.values[0] === undefined || r.values[0] === null ? null : r.values[0],
        }));
      if (rateRows.length > 0) {
        await tx.execute(sql`
          update ${totalsDays} t
          set visit_seconds = case when u.rate is null then null else u.rate * t.visits end
          from jsonb_to_recordset(${JSON.stringify(rateRows)}::jsonb) as u(date date, rate float8)
          where t.connector_id = ${ctx.connectorId} and t.date = u.date`);
      }
      await markTotals(tx, ctx, ["totals_days"], readFrom, readTo);
    } else if (name === "usersWeek" || name === "usersMonth") {
      const period = name === "usersWeek" ? "week" : "month";
      // Each week or month of the read is read through `through`. A read
      // never replaces one stored from a longer read (totals_day_state, kind
      // site): a month read to its last day reads its last week only part way.
      const reads = periodStarts(period, readFrom, readTo).map((start) => ({
        start,
        through: earliest(periodEnd(period, start), readTo),
      }));
      const stored = new Map(
        (
          await tx
            .select({ start: totalsDayState.start, through: totalsDayState.through })
            .from(totalsDayState)
            .where(
              and(
                eq(totalsDayState.connectorId, ctx.connectorId),
                eq(totalsDayState.kind, "site"),
                eq(totalsDayState.period, period),
                inArray(
                  totalsDayState.start,
                  reads.map((r) => r.start),
                ),
              ),
            )
        ).map((r) => [r.start, r.through]),
      );
      const owned = reads.filter((r) => (stored.get(r.start) ?? "") <= r.through);
      const mine = new Set(owned.map((r) => r.start));
      // The first page replaces the weeks or months of the read it owns.
      if (item.offset === 0 && owned.length) {
        await tx
          .delete(totalsPeriodVisitors)
          .where(
            and(
              eq(totalsPeriodVisitors.connectorId, ctx.connectorId),
              eq(totalsPeriodVisitors.kind, "site"),
              eq(totalsPeriodVisitors.period, period),
              inArray(totalsPeriodVisitors.start, [...mine]),
            ),
          );
        await upsert(
          tx,
          totalsDayState,
          [
            totalsDayState.connectorId,
            totalsDayState.period,
            totalsDayState.start,
            totalsDayState.kind,
          ],
          owned.map((r) => ({
            connectorId: ctx.connectorId,
            kind: "site",
            period,
            start: r.start,
            through: r.through,
            complete: true,
            readAt: ctx.now(),
          })),
        );
      }
      const values = report.rows.flatMap((r) => {
        const start =
          period === "week" ? isoWeekMonday(r.keys[0] ?? "") : yearMonthStart(r.keys[0] ?? "");
        return start && mine.has(start)
          ? [
              {
                connectorId: ctx.connectorId,
                kind: "site" as const,
                period: period as schema.TotalsPeriod,
                start,
                value: "",
                value2: "",
                visitors: whole(r.values[0]),
              },
            ]
          : [];
      });
      rows += await upsert(
        tx,
        totalsPeriodVisitors,
        [
          totalsPeriodVisitors.connectorId,
          totalsPeriodVisitors.kind,
          totalsPeriodVisitors.period,
          totalsPeriodVisitors.start,
          totalsPeriodVisitors.value,
          totalsPeriodVisitors.value2,
        ],
        values,
      );
      await markTotals(tx, ctx, ["totals_period_visitors", "totals_day_state"], readFrom, readTo);
    } else if (name === "period") {
      const ga4Kind = item.kind as Ga4PeriodKind;
      const kind = PERIOD_KIND[ga4Kind];
      const period = item.period as Ga4Period;
      const lane = and(
        eq(totalsDayState.connectorId, ctx.connectorId),
        eq(totalsDayState.kind, kind),
        eq(totalsDayState.period, period),
      );
      // The first page starts a read: it owns each week or month of the read
      // not already read further (a read never replaces a later one), deletes
      // their rows and marks them not complete until its last page.
      if (item.offset === 0) {
        next.readId = randomUUID();
        const reads = periodStarts(period, item.from, item.to).map((start) => ({
          start,
          through: earliest(periodEnd(period, start), item.to),
        }));
        const stored = new Map(
          (
            await tx
              .select({ start: totalsDayState.start, through: totalsDayState.through })
              .from(totalsDayState)
              .where(
                and(
                  lane,
                  inArray(
                    totalsDayState.start,
                    reads.map((r) => r.start),
                  ),
                ),
              )
          ).map((r) => [r.start, r.through]),
        );
        const owned = reads.filter((r) => (stored.get(r.start) ?? "") <= r.through);
        if (owned.length < reads.length)
          ctx.log(
            `GA4 ${ga4Kind} ${period} ${item.from}..${item.to}: kept ${reads.length - owned.length} read further already`,
          );
        if (owned.length) {
          await tx.delete(totalsPeriodVisitors).where(
            and(
              eq(totalsPeriodVisitors.connectorId, ctx.connectorId),
              eq(totalsPeriodVisitors.kind, kind),
              eq(totalsPeriodVisitors.period, period),
              inArray(
                totalsPeriodVisitors.start,
                owned.map((r) => r.start),
              ),
            ),
          );
          await upsert(
            tx,
            totalsDayState,
            [
              totalsDayState.connectorId,
              totalsDayState.period,
              totalsDayState.start,
              totalsDayState.kind,
            ],
            owned.map((r) => ({
              connectorId: ctx.connectorId,
              kind,
              period,
              start: r.start,
              through: r.through,
              complete: false,
              readId: next.readId as string,
              readAt: ctx.now(),
            })),
          );
        }
      }
      // Rows are written only for the periods this read still owns (another
      // read may have replaced some since its last page).
      const readId = next.readId ?? item.readId ?? "";
      const mine = and(lane, eq(totalsDayState.readId, readId));
      const owned = new Set(
        (await tx.select({ start: totalsDayState.start }).from(totalsDayState).where(mine)).map(
          (r) => r.start,
        ),
      );
      const paths = ga4Kind === "page" || ga4Kind === "landing";
      // A page's hostname comes after the report's own dimensions (ga4Dimensions).
      const hostAt = ga4PeriodReport(ga4Kind, period).dimensions.length;
      const values = report.rows.flatMap((r) => {
        const k = r.keys.map(clean);
        const start = period === "week" ? isoWeekMonday(k[0] ?? "") : yearMonthStart(k[0] ?? "");
        if (!start || !owned.has(start)) return [];
        const value =
          ga4Kind === "channel"
            ? channelOf(ctx, k[1] ?? "")
            : paths
              ? ga4Page(k[1] ?? "", k[hostAt])
              : (k[1] ?? "");
        if (ga4Kind === "event" && notEvent(value)) return [];
        return [
          {
            connectorId: ctx.connectorId,
            kind,
            period,
            start,
            value,
            value2: ga4Kind === "source_medium" ? (k[2] ?? "") : "",
            pageKey: paths ? pageKey(ctx, value) : null,
            visitors: whole(r.values[0]) as number | null,
          },
        ];
      });
      if (ga4Kind === "channel" || paths) {
        // Several GA4 groups of one Pragnatics channel (Paid Search and Paid
        // Social): their users cannot be added, so the channel's users are
        // unknown (null) and answers give the range from the days. A channel
        // of one group keeps GA4's exact users. Also across pages of the read.
        // The same for a value that isn't a path, such as (not set), on two
        // hostnames: it is stored once, without its hostname.
        const merged = new Map<string, (typeof values)[number]>();
        for (const v of values) {
          const seen = merged.get(`${v.start}|${v.value}`);
          if (seen) seen.visitors = null;
          else merged.set(`${v.start}|${v.value}`, v);
        }
        rows += values.length;
        // In parts: a big site's report page has more rows than one
        // statement can hold (Postgres takes at most 65,535 values).
        const list = [...merged.values()];
        for (let i = 0; i < list.length; i += 1000)
          await tx
            .insert(totalsPeriodVisitors)
            .values(list.slice(i, i + 1000))
            .onConflictDoUpdate({
              target: [
                totalsPeriodVisitors.connectorId,
                totalsPeriodVisitors.kind,
                totalsPeriodVisitors.period,
                totalsPeriodVisitors.start,
                totalsPeriodVisitors.value,
                totalsPeriodVisitors.value2,
              ],
              set: { visitors: sql`null` },
            });
      } else rows += await insertAll(tx, totalsPeriodVisitors, values);
      if (last) await tx.update(totalsDayState).set({ complete: true }).where(mine);
      await markTotals(
        tx,
        ctx,
        ["totals_period_visitors", "totals_day_state"],
        period === "week" ? weekStart(item.from) : monthStart(item.from),
        item.to,
      );
    } else if (name === "titles") {
      // Rows come most viewed first within each page: the first title of a page wins.
      const best: { date: string; path: string; title: string }[] = [];
      let last = item.lastTitle;
      for (const r of report.rows) {
        const k = r.keys.map(clean);
        const path = rowPage("titles", k, 1);
        const id = `${k[0]}|${path}`;
        if (id === last) continue;
        last = id;
        best.push({ date: k[0] as string, path, title: k[2] ?? "" });
      }
      next.lastTitle = last;
      for (let i = 0; i < best.length; i += 1000)
        await tx.execute(sql`
          update totals_breakdowns p set title = v.title
          from (values ${sql.join(
            best.slice(i, i + 1000).map((b) => sql`(${b.date}::date, ${b.path}, ${b.title})`),
            sql`, `,
          )}) as v(date, path, title)
          where p.connector_id = ${ctx.connectorId} and p.kind = 'page' and p.date = v.date
            and p.path = v.path`);
      await markTotals(tx, ctx, ["totals_breakdowns"], readFrom, readTo);
    } else {
      const table = (name === "splitQuery" ? "split" : name) as BreakdownTable;
      const kind = BREAKDOWN_KIND[table];
      const lane = and(rangeWhere(ctx, item.from, item.to), eq(totalsBreakdowns.kind, kind));
      if (first) {
        await tx.delete(totalsBreakdowns).where(lane);
        // These days' page rows are gone until the report's last page: no
        // longer copied (markPageRead marks them again then).
        if (table === "pages")
          await tx
            .update(totalsDayState)
            .set({ complete: false, inUntil: null })
            .where(
              and(
                rangeWhere(ctx, item.from, item.to, "start"),
                eq(totalsDayState.period, "day"),
                eq(totalsDayState.kind, PAGE_READ),
              ),
            );
        if (table === "split")
          await tx
            .delete(totalsDayState)
            .where(
              and(
                rangeWhere(ctx, item.from, item.to, "start"),
                eq(totalsDayState.period, "day"),
                eq(totalsDayState.kind, SPLIT_NO_QUERY),
              ),
            );
        // The read replaces what Pragnatics knew about these days' rows.
        await tx
          .update(totalsDayState)
          .set({ rowLimit: false, otherRows: false })
          .where(
            and(
              rangeWhere(ctx, item.from, item.to, "start"),
              eq(totalsDayState.period, "day"),
              eq(totalsDayState.kind, kind),
            ),
          );
      }
      let kept = report.rows.filter((r) => totalsDay(r.keys[0] as string));
      if (table === "events") kept = kept.filter((r) => !notEvent(r.keys[1]));
      // splitQuery's rows are page views the split itself left out: every
      // one is kept, also one whose key keeps no parameter after all (an
      // encoded name that isn't kept), as a row of its own path.
      if (table === "split") {
        // Most viewed first within each day: keep the connector's limit per day.
        const cut = new Set<string>();
        let carry = item.carry ?? { date: "", rows: 0 };
        kept = kept.filter((r) => {
          const date = r.keys[0] as string;
          if (date !== carry.date) carry = { date, rows: 0 };
          if (carry.rows >= ctx.config.splitLimit) {
            cut.add(date);
            return false;
          }
          carry.rows++;
          return true;
        });
        next.carry = carry;
        await dayFlags(tx, ctx, kind, "rowLimit", cut);
        // Read without the kept query parameters: these days say so.
        if (splitDropsQuery(ctx))
          await dayFlags(
            tx,
            ctx,
            SPLIT_NO_QUERY,
            null,
            kept.map((r) => r.keys[0] as string),
          );
      }
      // GA4 grouped the rarest values of these days into an (other) row.
      await dayFlags(
        tx,
        ctx,
        kind,
        "otherRows",
        kept.filter((r) => r.keys.slice(1).includes("(other)")).map((r) => r.keys[0] as string),
      );
      const values = tableRows(ctx, table, kept);
      // GA4's channel groups as Pragnatics' channels can make two rows one.
      rows +=
        // A value that isn't a path, such as (not set), on two hostnames is one row too.
        table === "sources" || table === "split" || table === "pages" || table === "landing"
          ? await insertMerging(tx, values)
          : await insertAll(tx, totalsBreakdowns, values);
      // The page report of these days is copied: up to when (markPageRead).
      if (table === "pages" && last) await markPageRead(tx, ctx, readFrom, readTo);
      await markTotals(tx, ctx, ["totals_breakdowns", "totals_day_state"], readFrom, readTo);
      if (table === "events" && last) {
        // Every name of these days is stored: a day's events are its custom
        // events (0 when it had none).
        await tx.execute(sql`
          update totals_days d set events = coalesce((
            select sum(b.events) from totals_breakdowns b
            where b.connector_id = d.connector_id and b.kind = 'event' and b.date = d.date), 0)
          where ${rangeWhere(ctx, item.from, item.to)}`);
        await markTotals(tx, ctx, ["totals_days"], readFrom, readTo);
      }
    }
    await saveRejects(tx, ctx, report.rejected);
    Object.assign(item, next);
    await after(tx);
  });
  ctx.stats.ga4.rows = (ctx.stats.ga4.rows ?? 0) + rows;
  if (report.otherRow) {
    const days = [
      ...new Set(report.rows.filter((r) => r.keys.includes("(other)")).map((r) => r.keys[0])),
    ];
    ctx.log(
      `GA4 ${name} ${item.from}..${item.to}: GA4 grouped rare values into (other)${days.length ? ` on ${days.join(", ")}` : ""}`,
    );
  }
}
