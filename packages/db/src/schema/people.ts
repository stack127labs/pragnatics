// People and access (Pragnatics' own tables beside Better Auth's), and the tag's salts and hit counts.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { oauthClient, users } from "../auth-schema.ts";
import { createdAt, oneOf, updatedAt, utc } from "./columns.ts";
import { connectors, projects } from "./projects.ts";

// ---------------------------------------------------------------------------
// People and access. Better Auth's own tables are in
// auth-schema.ts; these are Pragnatics'.
// ---------------------------------------------------------------------------

/** Roles per project. Admin is not one of them: it is `users.is_admin`, for the whole Pragnatics. */
export const MEMBER_ROLES = ["manager", "viewer"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const projectMembers = pgTable(
  "project_members",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: MEMBER_ROLES }).notNull(),
    addedBy: uuid("added_by").references(() => users.id, { onDelete: "set null" }),
    addedAt: utc("added_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "project_members_pkey", columns: [t.projectId, t.userId] }),
    index("project_members_user_idx").on(t.userId),
    check("project_members_role_check", oneOf(t.role.name, MEMBER_ROLES)),
  ],
);

/**
 * Each person's own order of the projects they can see (PUT
 * /api/projects/order). Its own table, not project_members, because admins see
 * projects they are not members of. A row never gives access: projects the
 * person can no longer see are left out of their list.
 */
export const projectOrder = pgTable(
  "project_order",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
  },
  (t) => [primaryKey({ name: "project_order_pkey", columns: [t.userId, t.projectId] })],
);

/**
 * Which projects an AI app may read for a person, chosen on the OAuth approve
 * page. Checked on every MCP request together with the person's live access.
 */
export const oauthGrants = pgTable(
  "oauth_grants",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    clientId: text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    /** Every project the person can see, now and later. */
    allProjects: boolean("all_projects").notNull().default(false),
    projectIds: uuid("project_ids").array().notNull().default(sql`'{}'::uuid[]`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ name: "oauth_grants_pkey", columns: [t.userId, t.clientId] })],
);

/** Who did what to people, roles, passwords, keys, approvals and projects. Kept when people are deleted. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: utc("at").notNull().defaultNow(),
    actorId: uuid("actor_id"),
    /** The actor's email at the time, or "cli" for commands run on the server. */
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    projectId: uuid("project_id"),
    targetUserId: uuid("target_user_id"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [index("audit_log_at_idx").on(t.at)],
);

/**
 * The one-time code that the first account must give. Made when a Pragnatics has
 * no accounts, shown in the API log and by `pnpm cli setup-code`, and removed
 * once the first account exists.
 */
export const setupCode = pgTable(
  "setup_code",
  {
    id: integer("id").primaryKey().default(1),
    code: text("code").notNull(),
    createdAt: createdAt(),
  },
  () => [check("setup_code_one_row", sql`id = 1`)],
);

/**
 * Pragnatics' own tag (connector type `pragnatics`, docs/script-tracker.md):
 * the secret salt of each connector's current salt period. A visitor ID is a
 * one-way hash of the connector, the visitor's IP address and user agent, and
 * this salt. `period` names the period (`day:2026-12-07`, `week:2026-11-30`,
 * `month:2026-12-01`, or `never`, in UTC). Salts of other periods are deleted
 * as soon as a new one is used (and by the worker), so IDs of an old period
 * can never be made again or linked to new ones.
 */
export const tagSalts = pgTable(
  "tag_salts",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    period: text("period").notNull(),
    salt: text("salt").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ name: "tag_salts_pkey", columns: [t.connectorId, t.period] })],
);

/**
 * Pragnatics' own tag: hits per connector and UTC hour, kept and dropped by
 * reason, for the tag's status (GET …/tag-status). Only counts: no address,
 * page or visitor. Rows older than 8 days are deleted.
 */
export const tagHitCounts = pgTable(
  "tag_hit_counts",
  {
    connectorId: uuid("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    hour: utc("hour").notNull(),
    kept: integer("kept").notNull().default(0),
    bots: integer("bots").notNull().default(0),
    domains: integer("domains").notNull().default(0),
    optOut: integer("opt_out").notNull().default(0),
    rateLimited: integer("rate_limited").notNull().default(0),
    /** Rows the database refused for their data (dropped alone; the rest of the batch was written). */
    invalid: integer("invalid").notNull().default(0),
    /** Hits that could not be kept: the database was down when they needed it, or too much was waiting. */
    lost: integer("lost").notNull().default(0),
  },
  (t) => [primaryKey({ name: "tag_hit_counts_pkey", columns: [t.connectorId, t.hour] })],
);
