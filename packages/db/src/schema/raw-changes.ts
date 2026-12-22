// Marks left when raw rows change: parts of the counting copy to rewrite, and raw retention's change counter.
import { bigint, date, integer, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { utc } from "./columns.ts";
import { connectors } from "./projects.ts";

/**
 * Parts of the counting copy (packages/analytics) that need rewriting because
 * their rows changed in Postgres: a UTC day of pageviews, events or event
 * properties, or a block of visit or visitor IDs. Written in the same
 * transaction as the change; removed once the part is rewritten.
 */
export const analyticsDirty = pgTable(
  "analytics_dirty",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    /** pageviews, events, event_properties, visits or visitors. */
    kind: text("kind").notNull(),
    /** `YYYY-MM-DD` for days, the block number for visits and visitors, `*` for all. */
    part: text("part").notNull(),
    markedAt: utc("marked_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "analytics_dirty_pkey", columns: [t.connectorId, t.kind, t.part] })],
);

/**
 * Raw data retention's change counter (migration 0040): one row per
 * (connector, month) being saved as totals, with the window of raw rows its
 * totals read. Triggers on pageviews, events, visits and visitors add one to
 * `changes` for every statement that changes a value retention saves in the
 * window, in the same transaction. `seen`: `changes` when the month's
 * current try started; the month's raw rows go only while both are equal.
 */
export const rawChanges = pgTable(
  "raw_changes",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    month: date("month", { mode: "string" }).notNull(),
    timeZone: text("time_zone").notNull(),
    fromAt: utc("from_at").notNull(),
    toAt: utc("to_at").notNull(),
    changes: bigint("changes", { mode: "number" }).notNull().default(0),
    seen: bigint("seen", { mode: "number" }).notNull().default(0),
    tries: integer("tries").notNull().default(0),
  },
  (t) => [primaryKey({ name: "raw_changes_pkey", columns: [t.connectorId, t.month] })],
);
