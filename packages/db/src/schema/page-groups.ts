// Page groups: the groups, their rules and the pages in them.

import { sql } from "drizzle-orm";
import {
  check,
  integer,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAt, oneOf, utc } from "./columns.ts";
import { projects } from "./projects.ts";

// ---------------------------------------------------------------------------
// Page groups
// ---------------------------------------------------------------------------

/**
 * Rules that match pages when counting (path rules), that the site reader
 * fills (sitemap), or that remove pages from the group (exclude_*, which win
 * over everything; exclude_exact is one page key). Matching: page-groups.ts.
 */
export const PAGE_GROUP_RULE_KINDS = [
  "starts_with",
  "ends_with",
  "contains",
  "sitemap",
  "exclude_starts_with",
  "exclude_ends_with",
  "exclude_contains",
  "exclude_exact",
] as const;
/** How a page got into a group. */
export const PAGE_GROUP_SOURCES = [
  "manual",
  "import",
  "sitemap",
  "breadcrumb",
  "redirect",
] as const;

/** A named set of pages, like "Blog". One page can be in several groups. */
export const pageGroups = pgTable(
  "page_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Made by the site reader from breadcrumbs at this level (for example 2 for "Home > Docs"). */
    breadcrumbLevel: integer("breadcrumb_level"),
    createdAt: createdAt(),
  },
  (t) => [unique("page_groups_project_name_unique").on(t.projectId, t.name)],
);

export const pageGroupRules = pgTable(
  "page_group_rules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    groupId: uuid("group_id")
      .notNull()
      .references(() => pageGroups.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: PAGE_GROUP_RULE_KINDS }).notNull(),
    value: text("value").notNull(),
    /**
     * `exclude_exact` only: the rule's page, its page key as written. One
     * rule is one row per spelling of that key (value), all with this page;
     * the rule is shown, previewed and removed by it. Null for other kinds.
     */
    page: text("page"),
    /**
     * `sitemap` only: how often the site reader re-reads this sitemap file, in
     * hours (1 to 720, i.e. 1 hour to 30 days). Null means the default (24 hours).
     * Always null for other rule kinds.
     */
    refreshHours: integer("refresh_hours"),
    createdAt: createdAt(),
  },
  (t) => [
    // Two exclude_exact rules may share a spelling: each keeps its own rows.
    // Hashed, as a page and its spelling can be up to 2,000 characters each:
    // too long for a btree key. A null page (other kinds) counts as one value.
    uniqueIndex("page_group_rules_unique").on(
      t.groupId,
      t.kind,
      sql`md5(coalesce(${t.page}, ''))`,
      sql`md5(${t.value})`,
    ),
    check("page_group_rules_kind_check", oneOf(t.kind.name, PAGE_GROUP_RULE_KINDS)),
    check(
      "page_group_rules_refresh_hours_check",
      sql`${t.refreshHours} is null or (${t.kind} = 'sitemap' and ${t.refreshHours} >= 1 and ${t.refreshHours} <= 720)`,
    ),
  ],
);

/**
 * Pages listed in a group, and how each joined (`source`). A `sitemap` page
 * leaves the group once a full read of the group's sitemap files no longer
 * lists it (and a `redirect` page whose new page left with it); pages added
 * by hand, an import or a breadcrumb stay.
 */
export const pageGroupPages = pgTable(
  "page_group_pages",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => pageGroups.id, { onDelete: "cascade" }),
    pageKey: text("page_key").notNull(),
    source: text("source", { enum: PAGE_GROUP_SOURCES }).notNull(),
    addedAt: utc("added_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "page_group_pages_pkey", columns: [t.groupId, t.pageKey, t.source] }),
    check("page_group_pages_source_check", oneOf(t.source.name, PAGE_GROUP_SOURCES)),
  ],
);
