// What a project's website analytics connectors can show: per connector, which numbers, breakdowns and filter combinations
// it can answer, and which days are raw (one row per pageview) and which are
// totals (one row per day). Worked out from each connector's counting copy, never
// from its type, so the dashboard can grey out what a connector cannot fill.

import { CountingCopyNotReady, type TotalsNumber } from "@pragnatics/analytics";
import { ANALYTICS_TYPES, schema } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { FILTER_FIELDS } from "./filters.ts";
import { type MetricName, BREAKDOWNS as RAW_BREAKDOWNS, type StatsStores } from "./stats.ts";
import { connectorTimeZone, storedBreakdowns } from "./totals.ts";

/** The answer numbers each stored number gives. */
const METRICS: Record<TotalsNumber, MetricName[]> = {
  visitors: ["visitors"],
  visits: ["visits"],
  pageviews: ["pageviews"],
  engaged_visits: ["bounceRate", "engagedVisits", "engagementRate"],
  visit_seconds: ["avgVisitDuration"],
  engagement_seconds: [],
  events: ["events"],
  new_visitors: ["newVisitors"],
  key_events: ["keyEvents"],
  revenue: ["revenue"],
};

function metricsOf(numbers: TotalsNumber[]): MetricName[] {
  const out = new Set<MetricName>(numbers.flatMap((n) => METRICS[n]));
  if (numbers.includes("visits") && numbers.includes("pageviews")) out.add("pagesPerVisit");
  const order: MetricName[] = [
    "visitors",
    "visits",
    "pageviews",
    "pagesPerVisit",
    "bounceRate",
    "avgVisitDuration",
    "events",
    "engagedVisits",
    "engagementRate",
    "newVisitors",
    "keyEvents",
    "revenue",
  ];
  return order.filter((m) => out.has(m));
}

/**
 * How a connector's raw days are copied from an export, when it has one (GA4's
 * BigQuery export): the last link check and how far the copy is. Null for
 * other connectors.
 */
function rawCopy(config: Record<string, unknown>) {
  const b = config.bigQuery as Record<string, unknown> | undefined;
  if (!b || typeof b !== "object") return null;
  return {
    via: "BigQuery export",
    status: b.status ?? null,
    message: b.message ?? null,
    checkedAt: b.checkedAt ?? null,
    project: b.project ?? null,
    dataset: b.dataset ?? null,
    tables: b.tables ?? null,
    /** Days copied whole (the connector's days, runs [first, last]): these are raw, every other day totals. */
    rawDays: b.rawDays ?? [],
  };
}

export async function capabilities(s: StatsStores, projectId: string) {
  // The caller can ask a connector for its own visitors of any range (range-visitors.ts).
  const asksRanges = Boolean(s.rangeVisitors);
  const [[project], connectors] = await Promise.all([
    s.db
      .select({ id: schema.projects.id, tz: schema.projects.timeZone })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId)),
    s.db.execute<{
      id: string;
      name: string;
      primary: boolean;
      salt_period: string | null;
      config: Record<string, unknown>;
    }>(sql`
      select c.id, c.name, pc.is_primary as "primary", c.salt_period, c.config
      from project_connectors pc join connectors c on c.id = pc.connector_id
      where pc.project_id = ${projectId}
        and c.type in (${sql.join(
          ANALYTICS_TYPES.map((t) => sql`${t}`),
          sql`, `,
        )})
      order by pc.created_at, c.created_at`),
  ]);
  if (!project) throw new Error(`No project with ID ${projectId}`);
  return {
    projectId,
    connectors: await Promise.all(
      connectors.map(async (connector) => {
        const head = {
          connectorId: connector.id,
          name: connector.name,
          primary: connector.primary,
        };
        let profile: Awaited<ReturnType<StatsStores["analytics"]["profile"]>>;
        try {
          profile = await s.analytics.profile(connector.id);
        } catch (error) {
          if (error instanceof CountingCopyNotReady)
            return { ...head, ready: false, message: error.message, raw: null, totals: null };
          throw error;
        }
        const config = connector.config ?? {};
        const keeps = connector.salt_period === null || connector.salt_period === "fixed";
        const raw = profile.raw.from
          ? {
              /** UTC days of the first and last pageview. */
              from: profile.raw.from,
              to: profile.raw.to,
              timeZone: project.tz,
              numbers: [
                "visitors",
                "visits",
                "pageviews",
                "pagesPerVisit",
                "bounceRate",
                "avgVisitDuration",
                "events",
                "engagedVisits",
                "engagementRate",
                ...(keeps ? ["newVisitors"] : []),
                ...(profile.raw.keyEvents ? ["keyEvents"] : []),
                ...(profile.raw.revenue ? ["revenue"] : []),
              ],
              /** The currencies of the raw rows' revenue (two or more: revenue is null). */
              currencies: profile.raw.currencies ?? [],
              breakdowns: [...RAW_BREAKDOWNS],
              filters: [...FILTER_FIELDS],
              combine: "Any filters and breakdowns together.",
              steps: ["hour", "day", "week", "month"],
              exactVisitors: "Any range, any filters.",
              eventProperties: true,
              /**
               * Raw retention saved the days before this as totals days and
               * removed their raw rows (null: nothing removed). The connector's days.
               */
              keptFrom: config.bigQuery ? null : (profile.raw.days?.[0]?.[0] ?? null),
            }
          : null;
        const t = profile.totals;
        const stored = t ? storedBreakdowns(t) : [];
        const totals = t
          ? {
              /** The connector's own days. */
              from: t.from,
              to: t.to,
              /** The stored totals days as runs [first, last]. */
              spans: t.spans ?? [[t.from, t.to]],
              timeZone: connectorTimeZone({ config } as Parameters<typeof connectorTimeZone>[0]),
              numbers: metricsOf(t.numbers),
              breakdowns: stored
                .filter((b) => b.kind !== null)
                .map((b) => ({
                  name: b.label,
                  fields: Object.keys(b.fields),
                  numbers: metricsOf(t.kinds[b.kind as string] ?? []),
                })),
              filters: [...new Set(stored.flatMap((b) => Object.keys(b.fields)))],
              combine:
                "Filters and a breakdown combine only when one stored breakdown has all their fields (see breakdowns).",
              steps: ["day", "week", "month"],
              exactVisitors: `Stored: one day, one ISO week or one calendar month, for the whole site and for one value of ${t.periodKinds.filter((k) => k !== "site").join(", ") || "no field"}${raw?.keptFrom ? ` (days raw retention saved, before ${raw.keptFrom}: weeks of the week start the project used then, and one value's visitors of a day)` : ""}. ${asksRanges ? "Any other range, and any filters, in overview, detail and chart steps: visitors is the connector's own number asked for exactly those days (a chart's steps all in one question; kept, and asked again after the connector's recent days change); only when it cannot answer, and in top list rows, visitorsAtLeast and visitorsAtMost. Visits of several pages (or events) together, only a range in the stored rows, are asked in the same question: exact there too, else visitsAtLeast and visitsAtMost." : "Other ranges give visitorsAtLeast and visitorsAtMost."}`,
              eventProperties: false,
            }
          : null;
        return {
          ...head,
          ready: true,
          raw,
          totals,
          ...(t && raw
            ? {
                mixed:
                  "Each day is raw or totals: a day copied whole from the export (rawCopy.rawDays), or a day from raw.keptFrom on (raw retention saved the older days as totals), is raw, every other day totals. A range with both kinds is answered in parts (meta.parts) and adds visits, pageviews and events across them; the headline visitors are the connector's own number for the whole range (a stored ISO week or month, or asked from the connector), else at least and at most (as in top list rows), and revenue in two currencies is null. A filter the totals days cannot answer leaves those days out, and meta.unavailable says which.",
              }
            : {}),
          rawCopy: rawCopy(config),
        };
      }),
    ),
  };
}
