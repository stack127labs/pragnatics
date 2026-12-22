// Which connector and days a group's pages are counted in, and what the answers say about them.
import { type AnalyticsConnectorRow, analyticsConnector, ConnectorNotFound } from "@pragnatics/db";
import type { GroupDays, GroupRange } from "../group-days.ts";
import { askedRange } from "../mixed.ts";
import { projectWeekStartOf } from "../range.ts";
import { type Meta, type StatsStores, top } from "../stats.ts";
import { project, type ReadDb } from "./lookup.ts";

/** The connector pages are counted in: the asked one, else the primary; null with no analytics connector. */
export async function countedConnector(db: ReadDb, projectId: string, connector?: string) {
  try {
    return await analyticsConnector(db, projectId, connector);
  } catch (error) {
    if (error instanceof ConnectorNotFound && !connector) return null;
    throw error;
  }
}

export const NO_ANALYTICS =
  "This project has no website traffic source (the Pragnatics tag, Umami or Google Analytics), so pageviews and the pages the rules match aren't known.";

/** Pageviews in the last 30 days of exactly these page keys. */
export async function pagePageviews(
  s: StatsStores,
  projectId: string,
  connector: AnalyticsConnectorRow,
  keys: string[],
  now?: Date,
) {
  if (!keys.length) return new Map<string, number | null>();
  const list = await top(s, {
    projectId,
    now,
    connector: connector.id,
    range: "last_30_days",
    by: "page",
    values: keys,
    limit: keys.length,
  });
  return new Map(list.rows.map((r) => [r.value as string, r.pageviews]));
}

/** What the answers about a group's pages say about the counted days. */
export function pagesMeta(
  connector: AnalyticsConnectorRow | null,
  m: Meta | null,
  notes: string[],
  /** Pages without views: the instants are the days these read (groupDays). */
  days?: GroupDays | null,
) {
  const counted = days?.counted;
  return {
    connector: connector ? { connectorId: connector.id, name: connector.name } : null,
    range:
      m?.range && counted
        ? { ...m.range, from: counted.from.toISOString(), to: counted.to.toISOString() }
        : (m?.range ?? null),
    copy: m?.copy ?? null,
    notes: [...(m?.notes ?? []), ...notes],
  };
}

/** The stores the page numbers are counted with: never a live ask to the connector. */
export const counting = (s: StatsStores): StatsStores => ({ db: s.db, analytics: s.analytics });

/** The asked days in the project's time zone, without a counting copy. */
export async function askedDays(
  db: ReadDb,
  projectId: string,
  range: GroupRange | undefined,
  now?: Date,
) {
  const { timeZone } = await project(db, projectId);
  return askedRange(
    { projectId, range: range ?? "last_30_days", now },
    timeZone,
    undefined,
    await projectWeekStartOf(db, projectId),
  ).range;
}
