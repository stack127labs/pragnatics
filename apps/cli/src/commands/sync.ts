// sync, history-copy, checks, reimport, backfill-visits and rejects.

import { refreshAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { serviceName } from "@pragnatics/connectors";
import { backfillVisitSummaries } from "@pragnatics/core";
import { assertDatabaseCurrent, requireEnv } from "@pragnatics/db";
import {
  adsSummary,
  bingSummary,
  copyHistory,
  estimateHistory,
  ga4Summary,
  githubSummary,
  gscSummary,
  type HistoryEstimate,
  historyCopyStatus,
  recentTurns,
  runDueConnectors,
  syncConnector,
  workLeft,
} from "@pragnatics/sync";
import { desc, eq } from "drizzle-orm";
import { args, need, rest } from "../lib/args.ts";
import { connectors, db, syncChecks, syncRejects } from "../lib/db.ts";
import { describeEstimate, duration, n } from "../lib/status-lines.ts";

export const syncCommands: Record<string, () => Promise<void>> = {
  async sync() {
    const v = args({
      connector: { type: "string" },
      minutes: { type: "string" },
      "until-done": { type: "boolean" },
    });
    const minutes = Number(v.minutes ?? 10);
    const conn = db();
    try {
      for (;;) {
        const results = await runDueConnectors(conn, {
          trigger: "manual",
          force: true,
          connectorId: v.connector as string | undefined,
          deadline: new Date(Date.now() + minutes * 60_000),
          secretKey: requireEnv("PRAGNATICS_SECRET_KEY"),
          log: (m) => console.log(`  ${m}`),
        });
        let more = false;
        for (const r of results) {
          const o = r.outcome;
          if (o.status === "failed") {
            console.log(`${r.name}: failed — ${o.error}`);
            process.exitCode = 1;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.bing) {
            console.log(`${r.name}: ${o.status} — ${bingSummary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.gsc) {
            console.log(`${r.name}: ${o.status} — ${gscSummary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.ga4) {
            console.log(`${r.name}: ${o.status} — ${ga4Summary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.ads) {
            console.log(`${r.name}: ${o.status} — ${adsSummary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if ((o.status === "success" || o.status === "partial") && o.stats.github) {
            console.log(`${r.name}: ${o.status} — ${githubSummary(o.stats)}`);
            more ||= o.status === "partial" && !o.stats.propertiesRetryAt;
          } else if (o.status === "success" || o.status === "partial") {
            const s = o.stats;
            console.log(
              `${r.name}: ${o.status} — ${s.pageviews} pageviews, ${s.events} events, ${s.properties} properties, ${s.checkedDays} days checked (${s.mismatchedDays} not matching, ${s.repairedDays ?? 0} re-imported), ${s.rejected ?? 0} rows set aside, ${s.requests} requests`,
            );
            if (s.propertiesRetryAt)
              console.log(`  Umami requests resume after ${s.propertiesRetryAt}`);
            more ||= o.status === "partial" && !s.propertiesRetryAt;
          } else {
            console.log(`${r.name}: ${o.status}${o.status === "skipped" ? ` — ${o.reason}` : ""}`);
          }
        }
        if (!v["until-done"] || !more || process.exitCode) break;
      }
      for (const r of await refreshAllAnalytics(conn, {
        deadline: new Date(Date.now() + 10 * 60_000),
      }))
        if (r.parts) console.log(`Counting copy: updated ${r.parts} parts for ${r.connectorId}`);
    } finally {
      await conn.close();
    }
  },

  /** Copies the whole history: a short test run, an estimate, then turns until done. */
  async "history-copy"() {
    if (rest[0] === "status") {
      rest.shift();
      const v = args({ connector: { type: "string" } });
      const connectorId = need(v, "connector");
      const conn = db();
      try {
        await assertDatabaseCurrent(conn.db);
        const [row] = await conn.db
          .select({ type: connectors.type })
          .from(connectors)
          .where(eq(connectors.id, connectorId));
        // A copy asked for from the app or the API, which the worker runs.
        const { copy } = await historyCopyStatus(conn, { id: connectorId, type: row?.type ?? "" });
        if (copy)
          console.log(
            `Background copy (${copy.mode}, asked ${copy.requestedAt}): ${copy.status}${copy.stopRequestedAt && copy.status === "running" ? ", stopping after this turn" : ""}${copy.message ? ` — ${copy.message}` : ""}`,
          );
        const turns = await recentTurns(conn, connectorId);
        if (turns.length === 0) {
          console.log("No sync has run for this connector yet.");
          return;
        }
        const estimate = estimateHistory(turns, await workLeft(conn, connectorId, new Date()));
        const service = serviceName(row?.type ?? "");
        if (estimate?.properties === 0) console.log("History copy is complete.");
        else for (const line of describeEstimate(estimate, service)) console.log(line);
      } finally {
        await conn.close();
      }
      return;
    }
    const v = args({
      connector: { type: "string" },
      "estimate-only": { type: "boolean" },
      all: { type: "boolean" },
      "test-minutes": { type: "string" },
      minutes: { type: "string" },
    });
    const connectorId = need(v, "connector");
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      const [found] = await conn.db
        .select({ id: connectors.id, type: connectors.type })
        .from(connectors)
        .where(eq(connectors.id, connectorId));
      if (!found) throw new Error(`No connector with ID ${connectorId}`);
      const service = serviceName(found.type);
      const start = Date.now();
      // The estimate after the test run, and when each stage was actually ready.
      let first: { at: number; estimate: HistoryEstimate } | undefined;
      const reached: Partial<Record<"mainData" | "checks" | "properties", number>> = {};
      const stages = ["mainData", "checks", "properties"] as const;
      const reach = (upTo: number) => {
        for (const stage of stages.slice(0, upTo)) reached[stage] ??= Date.now();
      };
      console.log(`Test run: measuring ${service}'s speed...`);
      const result = await copyHistory(conn, connectorId, {
        secretKey: requireEnv("PRAGNATICS_SECRET_KEY"),
        testMinutes: Number(v["test-minutes"] ?? 2),
        turnMinutes: Number(v.minutes ?? 10),
        estimateOnly: v["estimate-only"] === true,
        all: v.all === true,
        log: (m) => console.log(`  ${m}`),
        // Stats answers can show what is copied so far while the copy goes on.
        async afterTurn() {
          const counted = await refreshAnalytics(conn, connectorId, {
            deadline: new Date(Date.now() + 5 * 60_000),
          });
          if (counted.parts)
            console.log(
              `  Counting copy: updated ${counted.parts} parts in ${(counted.ms / 1000).toFixed(1)} s`,
            );
        },
        onTurn(turn, outcome, estimate) {
          const label = turn === 1 ? "Test run" : `Turn ${turn}`;
          if (outcome.status === "failed") {
            console.log(`${label}: failed — ${outcome.error}`);
            return;
          }
          if (outcome.status === "skipped") return;
          const s = outcome.stats;
          console.log(
            `${label} (${duration((Date.now() - start) / 1000)} so far): ${n(s.pageviews ?? 0)} pageviews, ${n(s.events ?? 0)} events, ${n(s.propertyEventsProcessed ?? 0)} event properties, ${n(s.checkedDays ?? 0)} days checked. Copied up to ${s.dataCursor ?? "not started"}.`,
          );
          if (!estimate || outcome.status !== "partial") return;
          for (const line of describeEstimate(estimate, service)) console.log(`  ${line}`);
          if (turn === 1) first = { at: Date.now(), estimate };
          if (estimate.mainData === 0) reach(1);
          if (estimate.checks === 0) reach(2);
        },
      });
      const accuracy = () => {
        if (!first) return;
        const names = { mainData: "Main data", checks: "Checks", properties: "Event properties" };
        for (const stage of stages) {
          const estimated = first.estimate[stage];
          const at = reached[stage];
          // Stages already done at the test run have nothing to compare.
          if (!estimated || at === undefined) continue;
          const actual = (at - first.at) / 1000;
          const off = actual > 0 ? ((estimated - actual) / actual) * 100 : 0;
          console.log(
            `  ${names[stage]}: estimated after the test run ${duration(estimated)}, took ${duration(actual)} (${off >= 0 ? "+" : ""}${off.toFixed(1)}%)`,
          );
        }
      };
      const unresolved = (days: number) => {
        if (days > 0)
          console.log(
            `  ${n(days)} days could not be fully checked or still differ from ${service}. See: pnpm cli checks --connector ${connectorId}`,
          );
      };
      if (result.status === "done") {
        reach(3);
        console.log(
          `History copy is complete after ${result.turns} turns and ${duration(result.ms / 1000)}.`,
        );
        accuracy();
        unresolved(result.unresolvedDays);
      } else if (result.status === "main-ready") {
        reach(2);
        console.log(
          `Main data is copied and checked after ${duration(result.ms / 1000)}. Event properties continue in the background with the regular sync worker.`,
        );
        unresolved(result.unresolvedDays);
        const e = result.estimate;
        if (e?.propertyEventsLeft)
          console.log(
            `  ${n(e.propertyEventsLeft)} events left, ${e.properties === null ? "time not measured yet" : `about ${duration(e.properties)}`}. See: pnpm cli history-copy status --connector ${connectorId}`,
          );
        accuracy();
      } else if (result.status === "estimated")
        console.log(
          "Estimate only. Run the same command without --estimate-only to copy everything; it continues from here.",
        );
      else {
        // "continues" only comes with a deadline, which the CLI never gives.
        console.log(
          `History copy stopped: ${result.status === "stopped" ? result.reason : "it ran out of time"}`,
        );
        process.exitCode = 1;
      }
    } finally {
      await conn.close();
    }
  },

  async checks() {
    const v = args({ connector: { type: "string" }, all: { type: "boolean" } });
    const conn = db();
    try {
      const connectorId = need(v, "connector");
      const [row] = await conn.db
        .select({ type: connectors.type })
        .from(connectors)
        .where(eq(connectors.id, connectorId));
      const service = serviceName(row?.type ?? "");
      const rows = await conn.db
        .select()
        .from(syncChecks)
        .where(eq(syncChecks.connectorId, connectorId))
        .orderBy(syncChecks.day);
      for (const r of rows) {
        if (
          !v.all &&
          r.status === "match" &&
          r.details !== null &&
          !r.comparison &&
          !r.repairCursor
        )
          continue;
        // Bing checks hold clicks and impressions; Umami checks pageviews, visits and visitors.
        const totals = (t: typeof r.pragnatics) =>
          "clicks" in t
            ? `${t.clicks}/${t.impressions}`
            : `${t.pageviews}/${t.visits}/${t.visitors}`;
        const names = "clicks" in r.pragnatics ? "clicks/impressions" : "pageviews/visits/visitors";
        console.log(
          `${r.day} ${(r.details === null ? "legacy" : r.status).padEnd(12)} ${r.repairs > 0 ? `repair attempts ${r.repairs}  ` : ""}pragnatics ${totals(r.pragnatics)}  ${service} ${totals(r.source)}  (${names})`,
        );
        if (r.reason) console.log(`  ${r.reason}`);
        if (r.comparison && r.reason !== "Day check in progress.")
          console.log("  Comparison in progress.");
        if (r.differenceCount !== null && r.differenceCount > (r.details?.length ?? 0))
          console.log(
            `  Showing the ${r.details?.length ?? 0} largest of ${r.differenceCount} differences.`,
          );
        for (const diff of r.details ?? [])
          console.log(
            `  ${diff.metric}${diff.value === undefined ? "" : ` ${JSON.stringify(diff.value)}`}: Pragnatics ${diff.pragnatics}, ${service} ${diff.source}`,
          );
      }
      for (const row of rows)
        if (row.repairCursor)
          console.log(
            row.recoverCampaigns
              ? `  ${row.day} campaign recovery resumes at ${row.repairCursor.toISOString()} with pnpm cli reimport --connector ${row.connectorId} --from ${row.day} --recover-campaigns`
              : `  ${row.day} repair resumes at ${row.repairCursor.toISOString()}`,
          );
      const matched = rows.filter((r) => r.status === "match" && r.details !== null).length;
      console.log(`${matched} of ${rows.length} days match.`);
    } finally {
      await conn.close();
    }
  },

  /** Re-imports whole UTC days and checks them again. */
  async reimport() {
    const v = args({
      connector: { type: "string" },
      from: { type: "string" },
      to: { type: "string" },
      minutes: { type: "string" },
      "recover-campaigns": { type: "boolean" },
    });
    const day = (text: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text))
        throw new Error(`Use YYYY-MM-DD dates (got "${text}")`);
      return new Date(`${text}T00:00:00Z`);
    };
    const from = day(need(v, "from"));
    const last = day((v.to as string | undefined) ?? need(v, "from"));
    if (last < from) throw new Error("--to is before --from");
    const minutes = Number(v.minutes ?? 10);
    const connectorId = need(v, "connector");
    const conn = db();
    try {
      for (let d = from; d <= last; d = new Date(d.getTime() + 86_400_000)) {
        const next = new Date(d.getTime() + 86_400_000);
        const outcome = await syncConnector(conn, connectorId, {
          trigger: "reimport",
          reimport: { from: d, to: next, recoverCampaigns: v["recover-campaigns"] === true },
          deadline: new Date(Date.now() + minutes * 60_000),
          secretKey: requireEnv("PRAGNATICS_SECRET_KEY"),
          log: (m) => console.log(`  ${m}`),
        });
        const label = d.toISOString().slice(0, 10);
        if (outcome.status === "failed") throw new Error(`${label}: ${outcome.error}`);
        if (outcome.status === "skipped") throw new Error(`${label}: skipped — ${outcome.reason}`);
        if (outcome.status === "partial") {
          const nextStep =
            next > new Date()
              ? "run again with more --minutes or wait until the UTC day ends"
              : "rerun the same date to continue";
          throw new Error(`${label}: ran out of time; ${nextStep}`);
        }
        console.log(
          `${label}: re-imported ${outcome.stats.pageviews} pageviews, ${outcome.stats.events} events`,
        );
      }
    } finally {
      await conn.close();
    }
  },

  async "backfill-visits"() {
    args({});
    const conn = db();
    try {
      await assertDatabaseCurrent(conn.db);
      const updated = await backfillVisitSummaries(conn.db, (n) => {
        if (n % 10_000 === 0) console.log(`Summarized ${n} visits`);
      });
      console.log(`Summarized ${updated} visits.`);
    } finally {
      await conn.close();
    }
  },

  /** Rows from the service that could not be read and were set aside. */
  async rejects() {
    const v = args({ connector: { type: "string" } });
    const conn = db();
    try {
      const rows = await conn.db
        .select()
        .from(syncRejects)
        .where(eq(syncRejects.connectorId, need(v, "connector")))
        .orderBy(desc(syncRejects.lastSeenAt))
        .limit(50);
      for (const r of rows)
        console.log(`${r.lastSeenAt.toISOString()} ${r.kind} ${r.sourceId}: ${r.reason}`);
      console.log(`${rows.length === 50 ? "Latest 50" : rows.length} rows set aside.`);
    } finally {
      await conn.close();
    }
  },
};
