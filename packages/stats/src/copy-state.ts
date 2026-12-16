// How complete a website analytics connector's copied data is, so every answer
// can say "still copying" instead of showing missing days as low traffic.
// Read from what the sync worker records: its data cursor (a connector copied
// oldest first: everything before it is complete), the first complete day (a
// connector copied newest first: everything from it on is complete), whether a
// run has caught up with the connector, events still waiting for properties (as
// the latest run counted them), and the time-left estimate the worker saves
// after each run.

import type { Database, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";

type Db = Pick<Database, "execute">;

export interface CopyState {
  /** Pageviews, visits, visitors and event counts. */
  mainData: {
    ready: boolean;
    /** Everything before this time is copied. */
    completeUntil: string | null;
    /** Seconds until ready, when measured. */
    secondsLeft: number | null;
  };
  /** Event properties (details such as `plan: pro`). */
  properties: { ready: boolean; waiting: number; secondsLeft: number | null };
  /**
   * A connector copied newest first: every day from this one (YYYY-MM-DD, the
   * connector's days) is copied, older days are still copying. Null otherwise.
   */
  completeFrom: string | null;
  /** The asked range has no days still waiting for main data. */
  rangeComplete: boolean;
  /** When the latest sync run finished. */
  lastCopiedAt: string | null;
}

type Row = {
  type: string;
  latest: string | null;
  cursor: string | null;
  complete_from: string | null;
  caught_up: boolean;
  waiting: number;
  estimate: schema.SyncRunStats["estimate"] | null;
  last_copied: string | null;
};

/**
 * Copy state of one website analytics connector, for a question
 * that ends at `to` and (for a connector copied newest first) starts on `fromDay`.
 */
export async function copyState(
  db: Db,
  connectorId: string,
  to: Date,
  now = new Date(),
  fromDay?: string,
): Promise<CopyState> {
  const [row] = await db.execute<Row>(sql`
    select c.type,
      -- Pragnatics' tag: its newest stored hit (it has no sync runs).
      case when c.type = 'pragnatics' then greatest(
        (select max(viewed_at) from pageviews p where p.connector_id = c.id
          and (c.config ->> 'filterBots' = 'false' or not p.is_bot)),
        (select max(occurred_at) from events e where e.connector_id = c.id
          and (c.config ->> 'filterBots' = 'false' or not e.is_bot))) end as latest,
      case when c.type <> 'pragnatics' then (
        select cursor from sync_state s where s.connector_id = c.id and s.stream = 'data'
      ) end as cursor,
      case when c.type <> 'pragnatics' then (
        select r.stats ->> 'completeFrom' from sync_runs r where r.connector_id = c.id
          and r.stats ? 'completeFrom' order by r.started_at desc limit 1
      ) end as complete_from,
      case when c.type <> 'pragnatics' then exists (
        select 1 from sync_runs r where r.connector_id = c.id and r.trigger <> 'reimport'
          and (r.stats ->> 'dataCaughtUp')::boolean
      ) else true end as caught_up,
      -- As the latest run counted it: counting the queue live took 0.2 s at
      -- 10x the size of our largest test site, on every answer. Runs without the count fall back.
      case when c.type <> 'pragnatics' then coalesce(
        (select (r.stats ->> 'pendingProperties')::float8 from sync_runs r
          where r.connector_id = c.id and r.trigger <> 'reimport' and r.finished_at is not null
            and r.stats ? 'pendingProperties'
          order by r.started_at desc limit 1),
        (select count(*)::float8 from events e where e.connector_id = c.id
          and e.has_properties and e.properties_fetched_at is null)
      ) else 0::float8 end as waiting,
      case when c.type <> 'pragnatics' then (
        select r.stats -> 'estimate' from sync_runs r where r.connector_id = c.id
          and r.trigger <> 'reimport' and r.finished_at is not null
          order by r.started_at desc limit 1
      ) end as estimate,
      case when c.type <> 'pragnatics' then (
        select max(r.finished_at) from sync_runs r where r.connector_id = c.id
          and r.status in ('success', 'partial')
      ) end as last_copied
    from connectors c where c.id = ${connectorId}
  `);
  if (!row) throw new Error(`No connector with ID ${connectorId}`);
  // Pragnatics' own tag copies nothing: its hits are stored as they arrive,
  // so its data is always ready (a new tag simply has no days yet).
  if (row.type === "pragnatics")
    return {
      mainData: { ready: true, completeUntil: null, secondsLeft: 0 },
      properties: { ready: true, waiting: 0, secondsLeft: 0 },
      completeFrom: null,
      rangeComplete: true,
      lastCopiedAt: row.latest ? new Date(row.latest).toISOString() : null,
    };
  const completeUntil = row.cursor ? new Date(row.cursor) : null;
  const mainReady = row.caught_up;
  const completeFrom = mainReady ? null : row.complete_from;
  const propertiesReady = row.waiting === 0 && mainReady;
  return {
    mainData: {
      ready: mainReady,
      completeUntil: completeUntil?.toISOString() ?? null,
      secondsLeft: mainReady ? 0 : (row.estimate?.mainData ?? null),
    },
    properties: {
      ready: propertiesReady,
      waiting: row.waiting,
      secondsLeft: propertiesReady ? 0 : (row.estimate?.properties ?? null),
    },
    completeFrom,
    rangeComplete:
      mainReady ||
      (completeUntil !== null &&
        Math.min(to.getTime(), now.getTime()) <= completeUntil.getTime()) ||
      (completeFrom !== null && fromDay !== undefined && fromDay >= completeFrom),
    lastCopiedAt: row.last_copied ? new Date(row.last_copied).toISOString() : null,
  };
}
