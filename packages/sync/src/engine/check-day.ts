// Compares one day's totals with the service and repairs it by re-importing when they differ (checkDay).

import {
  MAX_DAY_METRIC_REQUESTS,
  MAX_METRIC_REQUESTS,
  METRIC_PAGE_SIZE,
  ServiceFormatError,
  scopeContains,
  splitMetricScope,
} from "@pragnatics/connectors";
import {
  compareDayMetrics,
  deferredCampaigns,
  PragnaticsError,
  type Totals,
} from "@pragnatics/core";
import type { schema } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { causeChain } from "../credentials.ts";
import { setCursor } from "./bookkeeping.ts";
import {
  add,
  DAY,
  type RunCtx,
  SyncStepError,
  syncChecks,
  syncCheckValues,
  syncWindowWork,
} from "./context.ts";
import { importRange } from "./import-range.ts";

function checkStatus(
  pragnatics: Totals,
  source: Totals,
  differenceCount: number,
  serviceHigher: boolean,
  serviceActivityHigher: boolean,
): schema.SyncCheckStatus {
  if (differenceCount === 0) return "match";
  if (source.pageviews === 0 && pragnatics.pageviews > 0 && !serviceHigher) return "source_empty";
  if (pragnatics.pageviews > source.pageviews && !serviceActivityHigher) return "source_less";
  return "mismatch";
}

export function compareTotals(pragnatics: Totals, source: Totals): schema.SyncCheckStatus {
  const metrics = ["pageviews", "visits", "visitors", "bounces", "totaltime"] as const;
  const differences = metrics.filter((metric) => {
    const a = pragnatics[metric];
    const b = source[metric];
    return a !== undefined && b !== undefined && a !== b;
  });
  const higher = differences.filter((metric) => (source[metric] ?? 0) > (pragnatics[metric] ?? 0));
  return checkStatus(
    pragnatics,
    source,
    differences.length,
    higher.length > 0,
    higher.some((metric) => metric !== "bounces" && metric !== "totaltime"),
  );
}

/** Most automatic re-imports of one day. After that it stays a mismatch for a person to look at. */
export const MAX_AUTO_REPAIRS = 2;

const MAX_COMPARISON_INTERRUPTION_STREAK = 3;
const EMPTY_TOTALS: Totals = { pageviews: 0, visits: 0, visitors: 0 };

/** Compare one day, optionally re-importing it before a second, independent comparison. */
export async function checkDay(
  ctx: RunCtx,
  day: Date,
  options: {
    advance?: boolean;
    manual?: boolean;
    recoverCampaigns?: boolean;
    repairing?: boolean;
  } = {},
) {
  const { conn, connector, stats } = ctx;
  const { db } = conn;
  const { connectorId } = ctx.target;
  const end = new Date(day.getTime() + DAY);
  const dayText = day.toISOString().slice(0, 10);
  const key = and(eq(syncChecks.connectorId, connectorId), eq(syncChecks.day, dayText));
  const staged = and(
    eq(syncCheckValues.connectorId, connectorId),
    eq(syncCheckValues.day, dayText),
  );
  const [check] = await db.select().from(syncChecks).where(key);
  let repairs = check?.details ? check.repairs : 0;
  let cursor = check?.repairCursor ?? null;
  if (
    !options.manual &&
    (check?.recoverCampaigns || (cursor && options.advance && !options.repairing))
  ) {
    if (options.advance) await setCursor(db, connectorId, "checks", end);
    return true;
  }

  const finish = async (
    result: {
      pragnatics: Totals;
      source: Totals;
      status: schema.SyncCheckStatus;
      details: schema.CheckDifference[];
      differenceCount: number | null;
      reason: string | null;
    },
    repairCursor: Date | null = null,
  ) => {
    await db.transaction(async (tx) => {
      await tx.delete(syncCheckValues).where(staged);
      await tx
        .update(syncChecks)
        .set({
          ...result,
          repairs,
          repairCursor,
          comparison: null,
          recoverCampaigns: false,
          checkedAt: sql`now()`,
        })
        .where(key);
      if (options.advance) await setCursor(tx, connectorId, "checks", end);
    });
    if (!repairCursor) {
      add(stats, "checkedDays", 1);
      if (result.status !== "match") {
        add(stats, "mismatchedDays", 1);
        ctx.log(
          `Check ${dayText}: ${result.reason ?? `${result.status} (${result.differenceCount} differences)`}`,
        );
      }
    }
  };

  if (
    check?.status === "incomplete" &&
    check.differenceCount !== 0 &&
    !check.comparison &&
    !cursor &&
    !options.manual
  ) {
    if (options.advance) await setCursor(db, connectorId, "checks", end);
    return true;
  }

  const incomplete = async (reason: string, totals?: Totals, campaignReason?: string | null) => {
    await finish({
      // An Umami connector's checks always hold Umami totals.
      pragnatics: (check?.pragnatics as Totals | undefined) ?? EMPTY_TOTALS,
      source: totals ?? (check?.source as Totals | undefined) ?? EMPTY_TOTALS,
      status: "incomplete",
      details: [],
      differenceCount: null,
      reason: `${reason} ${campaignReason ?? `Use pnpm cli reimport --connector ${connectorId} --from ${dayText} to retry.`}`,
    });
  };

  const compare = async (saved: typeof syncChecks.$inferSelect.comparison) => {
    const progress = saved ?? {
      metric: 0,
      scopes: [[]],
      pages: 0,
      totalPages: 0,
      interruptions: 0,
    };
    const types = connector.checkBreakdowns ?? [];
    const campaigns = await deferredCampaigns(db, connectorId, day, end);
    const reason = campaigns?.visits
      ? `${campaigns.visits} visits have clipped queries with unverified campaign tags. ${campaigns.reason}. Run pnpm cli reimport --connector ${connectorId} --from ${dayText} --recover-campaigns.`
      : null;
    const comparedTypes = reason ? types.filter((type) => !type.startsWith("utm")) : types;

    const checkpoint = () => db.update(syncChecks).set({ comparison: progress }).where(key);
    try {
      while (ctx.timeLeft()) {
        if (progress.interruptions >= MAX_COMPARISON_INTERRUPTION_STREAK) {
          await incomplete(
            "Day check stopped after three attempts without another completed comparison step.",
            progress.totals,
            reason,
          );
          return "finished";
        }
        progress.interruptions++;
        await checkpoint();

        if (!progress.totals) {
          add(stats, "requests", 1);
          progress.totals = await connector.readTotals(day, end, ctx);
        } else {
          const metric = comparedTypes[progress.metric];
          if (!metric) {
            const local = await db.transaction(async (tx) => {
              const ms = Math.max(1, ctx.deadline.getTime() - ctx.now().getTime());
              await tx.execute(sql`select set_config('statement_timeout', ${String(ms)}, true)`);
              return compareDayMetrics(
                tx,
                connectorId,
                day,
                end,
                comparedTypes,
                progress.totals as Totals,
              );
            });
            const { pragnatics, differenceCount, serviceHigher, serviceActivityHigher, details } =
              local;
            const status = checkStatus(
              pragnatics,
              progress.totals,
              differenceCount,
              serviceHigher,
              serviceActivityHigher,
            );
            return {
              pragnatics,
              source: progress.totals,
              status: reason && status === "match" ? ("incomplete" as const) : status,
              details,
              differenceCount,
              reason,
            };
          }
          const totalPages = progress.totalPages ?? progress.pages;
          if (progress.pages >= MAX_METRIC_REQUESTS || totalPages >= MAX_DAY_METRIC_REQUESTS) {
            await incomplete(
              `Day check reached the ${ctx.service} request limit while reading ${metric} (${MAX_METRIC_REQUESTS} per breakdown, ${MAX_DAY_METRIC_REQUESTS} breakdown requests per comparison).`,
              progress.totals,
              reason,
            );
            return "finished";
          }
          if (!connector.readBreakdown)
            throw new ServiceFormatError("Connector has no breakdown reader");
          const scope = progress.scopes.at(-1);
          if (!scope) throw new PragnaticsError(`Missing comparison scope for ${metric}`);
          add(stats, "requests", 1);
          const rows = await connector.readBreakdown(metric, day, end, scope, ctx);
          const values = rows.filter(({ value }) => value !== "");
          const keys = values.map(({ value }) => value);
          if (
            rows.length > METRIC_PAGE_SIZE + 1 ||
            keys.some((value) => value.includes("\u0000")) ||
            !scopeContains(scope, keys)
          ) {
            await incomplete(
              `Day check received an invalid ${metric} partition from ${ctx.service}.`,
              progress.totals,
              reason,
            );
            return "finished";
          }
          if (new Set(keys).size !== keys.length) throw new RepeatedMetricValue(metric);
          progress.pages++;
          progress.totalPages = totalPages + 1;
          progress.interruptions = 0;
          progress.scopes.pop();
          if (rows.length > METRIC_PAGE_SIZE) {
            const split = splitMetricScope(scope, keys);
            if (!split) {
              await incomplete(
                `Pragnatics could not split the ${metric} breakdown into smaller ${ctx.service} requests.`,
                progress.totals,
                reason,
              );
              return "finished";
            }
            progress.scopes.push(split[1], split[0]);
            await checkpoint();
            continue;
          }
          if (!progress.scopes.length) {
            progress.metric++;
            progress.pages = 0;
            progress.scopes = [[]];
          }
          await db.transaction(async (tx) => {
            if (values.length) {
              const added = await tx
                .insert(syncCheckValues)
                .values(values.map((row) => ({ connectorId, day: dayText, metric, ...row })))
                .onConflictDoNothing()
                .returning({ value: syncCheckValues.value });
              if (added.length !== values.length) throw new RepeatedMetricValue(metric);
            }
            await tx.update(syncChecks).set({ comparison: progress }).where(key);
          });
          continue;
        }

        progress.interruptions = 0;
        await checkpoint();
      }
      stats.more = true;
      return "pending";
    } catch (error) {
      if (error instanceof RepeatedMetricValue) {
        await incomplete(error.message, progress.totals, reason);
        return "finished";
      }
      if (ctx.signal.aborted) throw error;
      if (causeChain(error).some((cause) => (cause as { code?: string }).code === "57014")) {
        stats.more = true;
        return "pending";
      }
      throw new SyncStepError(`Checking ${dayText}`, error);
    }
  };

  if (!check) {
    await db.insert(syncChecks).values({
      connectorId,
      day: dayText,
      pragnatics: EMPTY_TOTALS,
      source: EMPTY_TOTALS,
      status: "incomplete",
      details: [],
      reason: "Day check in progress.",
      comparison: { metric: 0, scopes: [[]], pages: 0, interruptions: 0 },
    });
  }
  const startManual =
    options.manual && (!cursor || (options.recoverCampaigns && !check?.recoverCampaigns));
  if (startManual) {
    repairs++;
    cursor = day;
    await db.transaction(async (tx) => {
      await tx.delete(syncCheckValues).where(staged);
      await tx
        .update(syncChecks)
        .set({
          repairs,
          repairCursor: day,
          comparison: null,
          recoverCampaigns: !!options.recoverCampaigns,
        })
        .where(key);
      // A deliberate recovery must read the whole day with the override.
      if (options.recoverCampaigns)
        await tx
          .delete(syncWindowWork)
          .where(
            and(
              eq(syncWindowWork.connectorId, connectorId),
              eq(syncWindowWork.scope, `repair:${dayText}`),
            ),
          );
    });
  }
  if (!cursor) {
    const result = await compare(check?.comparison ?? null);
    if (result === "finished") return true;
    if (result === "pending") return false;
    if (result.status === "mismatch" && repairs < MAX_AUTO_REPAIRS) {
      repairs++;
      await finish(result, day);
    } else {
      await finish(result);
    }
    return true;
  }
  const recoverCampaigns = options.recoverCampaigns || check?.recoverCampaigns;
  if (recoverCampaigns && !options.recoverCampaigns) {
    throw new PragnaticsError(
      `Campaign recovery is already in progress. Run pnpm cli reimport --connector ${connectorId} --from ${dayText} --recover-campaigns.`,
    );
  }
  if (cursor < end) {
    ctx.log(`Check ${dayText}: re-importing from ${cursor.toISOString()}.`);
    if (!(await importRange({ ...ctx, recoverCampaigns }, cursor, end, false, dayText)))
      return false;
  }
  // Fresh repair comparisons start independently of the pre-repair snapshot.
  const result = await compare(startManual ? null : (check?.comparison ?? null));
  if (result === "finished") return true;
  if (result === "pending") return false;
  await finish(result);
  add(stats, "repairedDays", 1);
  return true;
}

class RepeatedMetricValue extends PragnaticsError {
  constructor(metric: string) {
    super(`Umami repeated a ${metric} value in a partitioned breakdown.`);
  }
}
