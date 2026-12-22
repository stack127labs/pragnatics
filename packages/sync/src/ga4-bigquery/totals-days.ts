// Days that stay or become totals days again: too big, behind GA4's daily totals, or still filling with no daily table.

import type { BigQueryTooBig } from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import { type BigQueryCtx, lockState, readState, saveState } from "./context.ts";
import { dataCursor, dayEnd, dayRange, noSureHours } from "./day-range.ts";
import { dropRawDay } from "./raw-rows.ts";
import {
  asGb,
  type BigQueryState,
  bigQueryState,
  connectors,
  copiedSpans,
  HOUR_MS,
  INTRADAY_GIVE_UP_MS,
  INTRADAY_SETTLE_MS,
  inSpans,
  intradayDays,
  readsWith,
  streamed,
  syncState,
  type TooBigDay,
  type Tx,
  withoutSpanDay,
} from "./state.ts";

/**
 * Makes a day a totals day, in the caller's transaction (with the connector
 * row locked and `state` read under that lock): its raw rows go when `drop`
 * (dropRawDay), it leaves `intradayDays` and `intradayReads`, and when it was
 * raw it leaves `rawDays`, the `data` cursor follows the newest copied day
 * left, and the Data API reads its totals (onUncopied). Returns how many raw
 * rows went.
 */
export async function toTotals(
  tx: Tx,
  ctx: BigQueryCtx,
  state: BigQueryState | null,
  day: string,
  drop: boolean,
  zoneOn: (day: string) => string,
  zonesOn: (day: string) => string[],
  sessionNames: string[],
): Promise<number> {
  let dropped = 0;
  if (drop) {
    const range = await dayRange(tx, day, zonesOn);
    if (!range) ctx.log(noSureHours(day));
    dropped = await dropRawDay(tx, ctx, day, range, sessionNames);
  }
  const intraday = streamed(state)
    ? {
        intradayDays: intradayDays(state).filter((d) => d !== day),
        intradayReads: readsWith(state, day),
      }
    : {};
  if (!inSpans(copiedSpans(state), day)) {
    if (streamed(state)) await saveState(tx, ctx.connectorId, intraday);
    return dropped;
  }
  const rawDays = withoutSpanDay(copiedSpans(state), day);
  await saveState(tx, ctx.connectorId, { rawDays, ...intraday });
  const newest = rawDays.at(-1)?.[1];
  if (newest)
    await setCursor(
      tx,
      ctx.connectorId,
      "data",
      await dataCursor(tx, { ...state, ...intraday } as BigQueryState, newest, zoneOn(newest)),
      true,
    );
  else
    await tx
      .delete(syncState)
      .where(and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "data")));
  await ctx.onUncopied?.(tx, [day]);
  ctx.onCopied(rawDays);
  return dropped;
}

/**
 * Step 10: days still filling, and days whose intraday read was kept as
 * totals (pageview check), that will not get their daily table read: the
 * link check is not ready, or `readable` has no daily table for the day
 * INTRADAY_GIVE_UP_MS after it ended. A day still filling whose last read
 * started before the day settled (INTRADAY_SETTLE_MS) becomes a totals day
 * again (toTotals, as for a day too big); a day kept as totals loses its
 * uncounted rows. A day still filling whose last read settled keeps its rows
 * (they are everything Google streamed) and stops being "still filling" at
 * the give-up time. Returns the state as stored after.
 */
export async function endFilling(
  ctx: BigQueryCtx,
  state: BigQueryState,
  /** Whether the day's daily table is listed and will be read. */
  readable: (day: string) => boolean,
  zoneOn: (day: string) => string,
  zonesOn: (day: string) => string[],
): Promise<BigQueryState> {
  const days = [
    ...new Set([...intradayDays(state), ...(state.intradayReads ?? []).map((r) => r.day)]),
  ].sort();
  if (!days.length) return state;
  const ready = state.status === "ready";
  const now = ctx.now().getTime();
  const sessionNames = (state.keyEvents ?? [])
    .filter((k) => k.once === "session")
    .map((k) => k.name);
  let changed = false;
  const bq = ctx.stats.ga4.bigQuery;
  for (const day of days) {
    if (readable(day)) continue;
    const end = (await dayEnd(ctx.db, day, zoneOn(day))).getTime();
    const late = now >= end + INTRADAY_GIVE_UP_MS;
    if (ready && !late) continue;
    const why = ready
      ? `no daily table ${INTRADAY_GIVE_UP_MS / HOUR_MS} hours after it ended`
      : `a BigQuery link that is not ready (${state.status})`;
    const done = await ctx.db.transaction(async (tx) => {
      const current = await lockState(tx, ctx);
      const read = current?.intradayReads?.find((r) => r.day === day);
      const at = Date.parse(read?.at ?? "");
      const settled = Number.isFinite(at) && at >= end + INTRADAY_SETTLE_MS;
      const filling = intradayDays(current).includes(day);
      if (filling && settled) {
        // Waits for the link to come back, until the give-up time.
        if (!late) return null;
        await saveState(tx, ctx.connectorId, {
          intradayDays: intradayDays(current).filter((d) => d !== day),
          intradayReads: readsWith(current, day),
        });
        return { outcome: "final" as const, dropped: 0 };
      }
      if (!filling && !read) return null;
      const dropped = await toTotals(tx, ctx, current, day, true, zoneOn, zonesOn, sessionNames);
      return { outcome: filling ? ("totals" as const) : ("held" as const), dropped };
    });
    if (!done) continue;
    changed = true;
    if (done.dropped && bq) bq.removed = (bq.removed ?? 0) + done.dropped;
    ctx.log(
      done.outcome === "totals"
        ? `GA4 BigQuery: ${day} was still filling from its intraday table and has ${why}: it is a totals day again (its ${done.dropped} raw rows removed; GA4's daily totals are read for it)`
        : done.outcome === "final"
          ? `GA4 BigQuery: ${day} has ${why}: its last intraday read (started after the day settled) stays as the day's raw rows`
          : `GA4 BigQuery: ${day} stays a totals day and its ${done.dropped} uncounted intraday rows are removed (${why})`,
    );
  }
  return changed ? ((await readState(ctx)) ?? state) : state;
}

/** A day table too big for the limit: kept as such, the day stays totals. */
export async function markTooBig(tx: Tx, ctx: BigQueryCtx, day: string, error: BigQueryTooBig) {
  const [row] = await tx
    .select({ config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, ctx.connectorId))
    .for("update");
  const state = bigQueryState(row?.config ?? {});
  const entry: TooBigDay = {
    day,
    limitGb: ctx.maxGb,
    ...(error.neededBytes ? { neededGb: asGb(error.neededBytes) } : {}),
  };
  const tooBig = [...(state?.tooBig ?? []).filter((d) => d.day !== day), entry].sort((a, b) =>
    a.day.localeCompare(b.day),
  );
  await saveState(tx, ctx.connectorId, { tooBig });
  return state;
}

/**
 * Whether an intraday read is behind GA4's daily totals of the day: the
 * totals' pageviews and the read's, when the totals have more; else null.
 * The read's page views include those it had to skip (`cookieless`: no
 * visitor or visit ID, consent mode's cookieless pings), which GA4's
 * screenPageViews counts: without them such a day would stay totals forever.
 */
export async function streamBehind(
  tx: Tx,
  ctx: BigQueryCtx,
  day: string,
  read: string,
  cookieless: number,
) {
  const [row] = await tx.execute<{ read: number; totals: number | null }>(sql`
    select (select count(*)::int from ga4_export_rows where connector_id = ${ctx.connectorId}
        and day = ${day} and read = ${read} and kind = 'pageview') as read,
      (select pageviews from totals_days where connector_id = ${ctx.connectorId}
        and date = ${day}) as totals`);
  const totals = row?.totals ?? null;
  const got = Number(row?.read ?? 0) + cookieless;
  return totals !== null && totals > got ? { read: got, totals } : null;
}
