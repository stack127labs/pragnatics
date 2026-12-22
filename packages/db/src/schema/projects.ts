// Projects, connectors, the links between them, connector keys, and the connector columns every data table starts with.

import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, oneOf, updatedAt, utc } from "./columns.ts";

/** What a project is about. Chosen when it is made and never changed. */
export const PROJECT_TYPES = ["website", "github"] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];
export const CONNECTOR_STATUSES = ["active", "paused", "error"] as const;
export const VISIT_DEFINITIONS = ["source", "inactivity_30m"] as const;
export const SALT_PERIODS = ["day", "week", "month", "fixed"] as const;
export const PROPERTY_VALUE_TYPES = ["text", "number", "boolean", "date", "list"] as const;

// ---------------------------------------------------------------------------
// Projects and connectors
// ---------------------------------------------------------------------------

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /**
     * The project's short name in the app's addresses (/p/SLUG/...). Made from
     * the name when the project is made, by the projects_slug trigger (migration
     * 0023), and kept when it is renamed. Left out of an insert, the trigger
     * fills it in.
     */
    slug: text("slug")
      .notNull()
      .unique("projects_slug_unique")
      .$defaultFn(() => sql`default`),
    type: text("type", { enum: PROJECT_TYPES }).notNull().default("website"),
    /** Canonical IANA name (packages/core/src/time-zone.ts); owners and managers can change it. */
    timeZone: text("time_zone").notNull().default("UTC"),
    /** The day weeks start on: 1 Monday (default), 0 Sunday, 6 Saturday (migration 0039). */
    weekStart: smallint("week_start").notNull().default(1),
    /**
     * Months of raw rows (pageviews, events, event properties) the project's
     * website analytics connectors keep; null keeps everything (migration 0039).
     */
    rawKeepMonths: integer("raw_keep_months"),
    /** Breadcrumb levels the site reader turns into page groups (for example {2, 3}). Empty: off. */
    breadcrumbLevels: integer("breadcrumb_levels").array().notNull().default(sql`'{}'::integer[]`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("projects_type_check", oneOf(t.type.name, PROJECT_TYPES)),
    check("projects_week_start_check", sql`${t.weekStart} in (0, 1, 6)`),
    check(
      "projects_raw_keep_months_check",
      sql`${t.rawKeepMonths} is null or ${t.rawKeepMonths} between 3 and 120`,
    ),
  ],
);

/** A re-count of a connector's stored page keys (connectors.page_keys_recount). */
export interface PageKeysRecount {
  /** When the page rules changed: a newer change starts the re-count again. */
  requestedAt: string;
  /** The last step done (`table:month`), so a stopped re-count continues. */
  done?: string;
  /**
   * Within the step after `done`: the last source done (a month is done in
   * batches of distinct sources, in order), so a big month continues too.
   */
  cursor?: { step: string; after: string[] };
  /** Also fill empty hostnames from the service first (once, for connectors made before setup did). */
  fillHostnames?: boolean;
  /**
   * The service could not be asked for the hostnames: tried this many times,
   * and tried again from this time (later each time). The re-count itself
   * goes on meanwhile.
   */
  hostnameTries?: number;
  hostnamesRetryAt?: string;
  /** Every stored key is re-counted; only the hostnames are still to be asked. */
  counted?: boolean;
  /** The last problem, shown until the re-count finishes. */
  error?: string;
  /** A batch ran out of time: the next run starts with batches this big. */
  batchSize?: number;
}

/**
 * One exact place whose data Pragnatics copies: one Umami website, one Bing site,
 * one GitHub repo. Projects use it through project_connectors, so a connector is
 * copied once however many projects use it.
 */
export const connectors = pgTable(
  "connectors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type").notNull(),
    /** What makes the connector unique for its type (see packages/db/src/connectors.ts). */
    sourceKey: text("source_key").notNull(),
    name: text("name").notNull(),
    status: text("status", { enum: CONNECTOR_STATUSES }).notNull().default("active"),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    // Page rules: how the connector's URLs become page keys when rows are saved.
    hostnames: text("hostnames").array().notNull().default(sql`'{}'::text[]`),
    lowercasePaths: boolean("lowercase_paths").notNull().default(true),
    queryAllowlist: text("query_allowlist").array().notNull().default(sql`'{}'::text[]`),
    /** Page rule: /page and /page/ (and /index.html) are one page. */
    mergeSlashes: boolean("merge_slashes").notNull().default(true),
    /**
     * Page rule: every hostname in `hostnames` is one site (keys are paths
     * only). Off: pages on a hostname after the first keep it in their key
     * (`docs.example.com/help`). `www.` is always the same site.
     */
    mergeHostnames: boolean("merge_hostnames").notNull().default(false),
    /**
     * A re-count of the stored page keys with the current page rules, waiting
     * or under way (packages/sync/src/page-rules.ts). Null: none.
     */
    pageKeysRecount: jsonb("page_keys_recount").$type<PageKeysRecount>(),
    visitDefinition: text("visit_definition", { enum: VISIT_DEFINITIONS }),
    saltPeriod: text("salt_period", { enum: SALT_PERIODS }),
    /**
     * Website analytics: the first of the connector's days (in its time zone)
     * still kept as raw rows. Raw retention saved the days before it as
     * totals (totals_days, totals_breakdowns, totals_period_visitors) and
     * removed their raw rows; no import brings rows before it back
     * (packages/sync/src/retention.ts). Null: nothing removed.
     */
    rawKeptFrom: date("raw_kept_from", { mode: "string" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("connectors_source_unique").on(t.type, t.sourceKey),
    check("connectors_status_check", oneOf(t.status.name, CONNECTOR_STATUSES)),
    check(
      "connectors_visit_definition_check",
      sql`${sql.raw(t.visitDefinition.name)} is null or ${oneOf(t.visitDefinition.name, VISIT_DEFINITIONS)}`,
    ),
    check(
      "connectors_salt_period_check",
      sql`${sql.raw(t.saltPeriod.name)} is null or ${oneOf(t.saltPeriod.name, SALT_PERIODS)}`,
    ),
  ],
);

/**
 * Which projects use which connectors. A website project has exactly one
 * primary analytics connector while it has any: the default connector of its
 * website analytics answers.
 */
export const projectConnectors = pgTable(
  "project_connectors",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    isPrimary: boolean("is_primary").notNull().default(false),
    /**
     * GitHub: this project's own token can read the repo's traffic (views,
     * clones, referrers, pages), which needs write access. Checked when the
     * repo is linked and in each daily sync. Traffic answers show only repos
     * whose link has it, so another project's token never opens traffic to
     * this project. Unused for other connector types.
     */
    trafficAccess: boolean("traffic_access").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "project_connectors_pkey", columns: [t.projectId, t.connectorId] }),
    index("project_connectors_connector_idx").on(t.connectorId),
    uniqueIndex("project_connectors_one_primary").on(t.projectId).where(sql`is_primary`),
  ],
);

/**
 * Keys for a connector, one per project that added it. Removing the
 * project's link removes its key. The sync uses the newest key that last
 * worked and tries the next one when a key is refused.
 */
export const connectorCredentials = pgTable(
  "connector_credentials",
  {
    connectorId: uuid("connector_id").notNull(),
    projectId: uuid("project_id").notNull(),
    secretEncrypted: text("secret_encrypted").notNull(),
    lastOkAt: utc("last_ok_at"),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ name: "connector_credentials_pkey", columns: [t.connectorId, t.projectId] }),
    foreignKey({
      name: "connector_credentials_link_fk",
      columns: [t.projectId, t.connectorId],
      foreignColumns: [projectConnectors.projectId, projectConnectors.connectorId],
    }).onDelete("cascade"),
  ],
);

/** Shared column: which connector a row came from. */
export const connectorColumns = () => ({
  connectorId: uuid("connector_id")
    .notNull()
    .references(() => connectors.id, { onDelete: "cascade" }),
});
