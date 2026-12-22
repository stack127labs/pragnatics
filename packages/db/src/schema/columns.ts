// Column and check helpers every table file shares: timestamps, UTC times, days, and the one-of check.

import { sql } from "drizzle-orm";
import { date, text, timestamp } from "drizzle-orm/pg-core";

export const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
export const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
export const utc = (name: string) => timestamp(name, { withTimezone: true });

/** SQL `col in ('a', 'b')` for check constraints. */
export const oneOf = (column: string, values: readonly string[]) =>
  sql.raw(`${column} in (${values.map((v) => `'${v}'`).join(", ")})`);

export const day = (name: string) => date(name, { mode: "string" });

export const valueColumn = (name: string) => text(name).notNull().default("");
