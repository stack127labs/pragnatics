// stats questions and the counting copy (analytics status, refresh, rebuild, unchunk).

import { parseArgs } from "node:util";
import {
  AnalyticsEngine,
  analyticsDir,
  analyticsWaiting,
  dropChunkedParts,
  markAllAnalytics,
  refreshAllAnalytics,
  refreshAnalytics,
} from "@pragnatics/analytics";
import {
  ANALYTICS_TYPES,
  analyticsConnector,
  assertDatabaseCurrent,
  type createDb,
  inArray,
} from "@pragnatics/db";
import {
  type Breakdown,
  type Compare,
  capabilities,
  detail,
  eventProperties as eventPropertyNames,
  keyEvents,
  overTime,
  overview,
  type Preset,
  parseFilter,
  parseMetricFilter,
  type StatsQuery,
  type Step,
  top,
} from "@pragnatics/stats";
import { ga4RangeVisitors } from "@pragnatics/sync";
import { args, need, rest } from "../lib/args.ts";
import { connectors, db } from "../lib/db.ts";

/**
 * Brings the counting copy of the connector a question reads (`connector`, else
 * the project's primary) up to date before answering (at most 5 minutes).
 */
export async function freshCounts(
  conn: ReturnType<typeof createDb>,
  projectId: string,
  connector?: string,
) {
  const { id } = await analyticsConnector(conn.db, projectId, connector);
  const result = await refreshAnalytics(conn, id, {
    deadline: new Date(Date.now() + 5 * 60_000),
  });
  if (result.parts)
    console.error(
      `Counting copy: updated ${result.parts} parts in ${(result.ms / 1000).toFixed(1)} s`,
    );
  if (result.waiting)
    console.error(
      `Counting copy: ${result.waiting} parts still waiting, so the newest data may be missing. Run pnpm cli analytics refresh.`,
    );
  // GA4's own visitors for any range, when the
  // key that decrypts connector keys is set.
  const key = process.env.PRAGNATICS_SECRET_KEY;
  return {
    db: conn.db,
    analytics: new AnalyticsEngine(),
    ...(key ? { rangeVisitors: ga4RangeVisitors({ db: conn.db, secretKey: key }) } : {}),
  };
}

export const statsCommands: Record<string, () => Promise<void>> = {
  /** Asks the stats layer a question and prints the answer as JSON. */
  async stats() {
    const question = rest.shift() ?? "";
    const v = parseArgs({
      args: rest,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        connector: { type: "string" },
        range: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        compare: { type: "string" },
        filter: { type: "string", multiple: true },
        "metric-filter": { type: "string", multiple: true },
        having: { type: "string", multiple: true },
        by: { type: "string" },
        key: { type: "string" },
        limit: { type: "string" },
        offset: { type: "string" },
        step: { type: "string" },
        item: { type: "string" },
        event: { type: "string" },
      },
    }).values;
    if (!v.project) throw new Error("Missing --project");
    const metricFilters = (v["metric-filter"] ?? []).map(parseMetricFilter);
    const q: StatsQuery = {
      projectId: v.project,
      connector: v.connector,
      range: v.from ? { from: v.from, to: v.to ?? v.from } : ((v.range as Preset) ?? undefined),
      compare: (v.compare as Compare) ?? "none",
      filters: (v.filter ?? []).map(parseFilter),
      ...(metricFilters.length ? { metricFilters } : {}),
    };
    const conn = db();
    try {
      const s = await freshCounts(conn, v.project, v.connector);
      const started = Date.now();
      let answer: unknown;
      if (question === "overview") answer = await overview(s, q);
      else if (question === "over-time")
        answer = await overTime(s, { ...q, step: v.step as Step | undefined });
      else if (question === "top") {
        if (!v.by) throw new Error("Missing --by, for example --by page");
        const having = (v.having ?? []).map(parseMetricFilter);
        answer = await top(s, {
          ...q,
          by: v.by as Breakdown,
          key: v.key,
          limit: v.limit ? Number(v.limit) : undefined,
          offset: v.offset ? Number(v.offset) : undefined,
          ...(having.length ? { having } : {}),
        });
      } else if (question === "detail") {
        if (!v.item) throw new Error("Missing --item, for example --item page^=/blog");
        answer = await detail(s, { ...q, item: parseFilter(v.item) });
      } else if (question === "event-properties") {
        if (!v.event) throw new Error("Missing --event NAME");
        answer = await eventPropertyNames(s, { ...q, event: v.event });
      } else if (question === "key-events")
        answer = await keyEvents(s, {
          ...q,
          limit: v.limit ? Number(v.limit) : undefined,
          offset: v.offset ? Number(v.offset) : undefined,
        });
      else if (question === "capabilities") answer = await capabilities(s, v.project);
      else
        throw new Error(
          "Ask one of: overview, over-time, top, detail, event-properties, key-events, capabilities",
        );
      console.log(JSON.stringify(answer, null, 2));
      console.error(`Answered in ${Date.now() - started} ms`);
    } finally {
      await conn.close();
    }
  },

  /** The counting copy that stats answers read (one per analytics connector): refresh, rebuild or show what is waiting. */
  async analytics() {
    const action = rest.shift() ?? "status";
    if (action === "unchunk") {
      // Files only, no database: run with the worker stopped, before an older
      // release starts (scripts/macos/install-pragnatics.sh does).
      const reset = await dropChunkedParts();
      console.log(
        reset.length
          ? `Removed chunked parts from ${reset.length} counting copies (${reset.join(", ")}); the worker builds them again.`
          : "No counting copy has chunked parts.",
      );
      return;
    }
    const v = args({ connector: { type: "string" }, minutes: { type: "string" } });
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      const deadline = new Date(Date.now() + Number(v.minutes ?? 30) * 60_000);
      const log = (m: string) => console.log(`  ${m}`);
      if (action === "rebuild") {
        const connectorId = need(v, "connector");
        await markAllAnalytics(conn, connectorId);
        console.log(await refreshAnalytics(conn, connectorId, { deadline, log }));
      } else if (action === "refresh") {
        const one = typeof v.connector === "string" ? v.connector : undefined;
        const results = one
          ? [{ connectorId: one, ...(await refreshAnalytics(conn, one, { deadline, log })) }]
          : await refreshAllAnalytics(conn, { deadline, log });
        for (const r of results)
          console.log(
            `${r.connectorId}: ${r.status}, ${r.parts} parts rewritten in ${(r.ms / 1000).toFixed(1)} s, ${r.waiting} waiting`,
          );
      } else if (action === "status") {
        console.log(`Folder: ${analyticsDir()}`);
        const rows = await conn.db
          .select()
          .from(connectors)
          .where(inArray(connectors.type, [...ANALYTICS_TYPES]))
          .orderBy(connectors.name);
        for (const c of rows)
          console.log(`${c.name} (${c.id}): ${await analyticsWaiting(conn, c.id)} parts waiting`);
      } else
        throw new Error(
          "Use analytics status, refresh [--connector ID], rebuild --connector ID or unchunk",
        );
    } finally {
      await conn.close();
    }
  },
};
