// A connector's settings: what each one is, its value, default and allowed
// range, and changing the ones that can change. Shared by the CLI
// (connector set-bing, set-gsc, set-ga4, set-ads) and the API
// (GET and PATCH /api/projects/:project/connectors/:connector/settings).
// Settings belong to the connector, so a change applies to every project
// that uses it; who may change
// a shared connector is checked by the API. Keys are not settings: they have
// their own routes and commands.

import {
  AD_NETWORKS,
  AD_PAGE_LIMIT,
  AD_TYPES,
  type AdType,
  adSettings,
  BING_LIMITS,
  bingConfig,
  GA4_LIMITS,
  GSC_LIMITS,
  ga4Config,
  gscConfig,
} from "@pragnatics/connectors";
import {
  PragnaticsError,
  SALT_COLUMN,
  TAG_SALT_PERIODS,
  type TagSaltPeriod,
  tagConfig,
} from "@pragnatics/core";
import { connectorProjects, type Database, eq, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { propertyChangeNotes } from "./ga4.ts";
import { bigQueryState, intradayDays } from "./ga4-bigquery.ts";
import { plainDay } from "./page-rules.ts";
import { assertNameFree, connectorName, lockConnectorNames, SetupProblem } from "./setup.ts";

const { connectors } = schema;

/** The GA4 BigQuery limit's name, as the form and the too-big note say it. */
const BIGQUERY_LIMIT_LABEL = "Most BigQuery data read per day";
type Connector = typeof connectors.$inferSelect;

export interface Setting {
  /** The name in PATCH bodies and in the connector's stored config. */
  key: string;
  label: string;
  /** One or two plain sentences for the form. */
  help: string;
  kind: "number" | "boolean" | "choice" | "list";
  /** The value in use (the default when none was set). `null`: none (for example all history). */
  value: unknown;
  default: unknown;
  /** Numbers: the allowed range, whole numbers only. */
  min?: number;
  max?: number;
  /** Numbers: what one counts, for example "pages a week". */
  unit?: string;
  /** Choices: the allowed values. */
  choices?: readonly string[];
  editable: boolean;
  /** Why it can't be changed, when it can't. */
  note?: string;
}

/** A whole-number limit that can be changed after the connector is added. */
interface Limit {
  key: string;
  label: string;
  help: string;
  unit: string;
  limits: { default: number; max: number; min?: number };
}

const LIMITS: Record<string, Limit[]> = {
  bing: [
    {
      key: "pageLimit",
      label: "Pages read each week",
      help: "Pages the weekly job reads search terms, page details and backlinks for, most clicked first. 0 turns it off.",
      unit: "pages a week",
      limits: BING_LIMITS.pageLimit,
    },
    {
      key: "pairLimit",
      label: "Search term and page pairs each week",
      help: "Search term and page pairs the weekly job reads position details for. 0 turns it off.",
      unit: "pairs a week",
      limits: BING_LIMITS.pairLimit,
    },
  ],
  gsc: [
    {
      key: "inspectLimit",
      label: "Pages inspected each week",
      help: "Top pages whose index status (URL inspection) is checked each week. 0 turns it off.",
      unit: "pages a week",
      limits: GSC_LIMITS.inspectLimit,
    },
    {
      key: "queryPageLimit",
      label: "Search term and page pairs each day",
      help: "Search term and page pairs kept per day and search type, most clicks first. 0 turns them off.",
      unit: "pairs a day",
      limits: GSC_LIMITS.queryPageLimit,
    },
  ],
  ga4: [
    {
      key: "splitLimit",
      label: "Detailed page rows per request",
      help: "The detailed page rows (each page by device, country and source) one request to GA4 keeps, most viewed first. They let page lists be filtered, like pages from mobile in one country. A busier day is asked again in smaller pieces, so a lower number means more requests. It applies to days read from now on. 0 turns them off.",
      unit: "rows a request",
      limits: GA4_LIMITS.splitLimit,
    },
    {
      key: "bigQueryMaxGb",
      label: BIGQUERY_LIMIT_LABEL,
      help: "The most Google may bill for reading one day from BigQuery, in GB. A bigger day is not read: it keeps GA4's daily totals, and this page says so. Raising it reads those days at the next BigQuery check (within 6 hours). Only for properties with a BigQuery export.",
      unit: "GB a day",
      limits: GA4_LIMITS.bigQueryMaxGb,
    },
  ],
  // A network without page rows (Ad Manager, MGID, Sovrn) has no page limit to set.
  ...Object.fromEntries(
    AD_TYPES.filter((type) => AD_NETWORKS[type].pages).map((type) => [
      type,
      [
        {
          key: "pageLimit",
          label: "Pages kept each day",
          help: "Pages whose revenue is kept per day, most revenue first. Raising it reads again the days that reached the old limit. 0 turns pages off.",
          unit: "pages a day",
          limits: AD_PAGE_LIMIT,
        },
      ],
    ]),
  ),
};

/** Checks stored settings the way each type's sync reads them. */
const CHECKS: Record<string, (config: Record<string, unknown>) => unknown> = {
  pragnatics: tagConfig,
  bing: bingConfig,
  gsc: gscConfig,
  ga4: ga4Config,
  ...Object.fromEntries(
    AD_TYPES.map((type) => [
      type,
      (config: Record<string, unknown>) => adSettings(type as AdType, config),
    ]),
  ),
};

const FIXED =
  "Set when the connector is added. It decides how rows are stored, so it can't change.";

/** Page rules are the project's: changed in its settings for all its website connectors at once. */
const PROJECT_RULE =
  "A page rule of the project: change it in the project's settings (Page addresses), for all its website connectors at once.";

/** Page rules: how the connector's addresses become page keys (page-rules.ts). */
const pageRules = (row: Connector): Setting[] => [
  {
    key: "hostnames",
    label: "Hostnames",
    help: "The site's own hostnames, main one first. Pages on other hostnames keep their hostname in the page address.",
    kind: "list",
    value: row.hostnames,
    default: [],
    editable: false,
    note: PROJECT_RULE,
  },
  {
    key: "queryAllowlist",
    label: "Query parameters kept",
    help: "Query parameters kept in page addresses. All others are removed.",
    kind: "list",
    value: row.queryAllowlist,
    default: [],
    editable: false,
    note: PROJECT_RULE,
  },
  {
    key: "lowercasePaths",
    label: "Treat /About and /about as the same page",
    help: "Page addresses are stored in lowercase, so /About and /about are one page.",
    kind: "boolean",
    value: row.lowercasePaths,
    default: true,
    editable: false,
    note: PROJECT_RULE,
  },
  {
    key: "mergeSlashes",
    label: "Treat /page and /page/ as the same page",
    help: "A slash at the end is dropped, and /index.html is its folder.",
    kind: "boolean",
    value: row.mergeSlashes,
    default: true,
    editable: false,
    note: PROJECT_RULE,
  },
  {
    key: "mergeHostnames",
    label: "Treat all hostnames as one site",
    help: "Pages on every hostname above are one set of pages. Off: pages on a hostname after the first keep it, like docs.example.com/help. www. is always the same site.",
    kind: "boolean",
    value: row.mergeHostnames,
    default: false,
    editable: false,
    note: PROJECT_RULE,
  },
];

const umami = (row: Connector): Setting[] => [
  {
    key: "importEvents",
    label: "Copy events",
    help: "Custom events and their properties are copied, not only pageviews.",
    kind: "boolean",
    value: row.config.importEvents !== false,
    default: true,
    editable: false,
    note: FIXED,
  },
  {
    key: "propertiesDays",
    label: "Event properties from the last days",
    help: "Event properties are copied for this many recent days. None: all history.",
    kind: "number",
    value: typeof row.config.propertiesDays === "number" ? row.config.propertiesDays : null,
    default: null,
    min: 1,
    unit: "days",
    editable: false,
    note: FIXED,
  },
  {
    key: "saltPeriod",
    label: "Visitor ID reset",
    help: "How often Umami gives the same person a new visitor ID.",
    kind: "choice",
    value: row.saltPeriod ?? "month",
    default: "month",
    choices: schema.SALT_PERIODS,
    editable: false,
    note: FIXED,
  },
];

/**
 * Pragnatics' own tag (docs/script-tracker.md). Its site ID is not a
 * setting: the tag's status gives it with the snippet (GET …/tag-status).
 * Changes reach the receiving end within 30 seconds.
 */
const tag = (row: Connector): Setting[] => {
  const c = tagConfig(row.config);
  return [
    {
      key: "saltPeriod",
      label: "Visitor ID reset",
      help: "How often the same person gets a new visitor ID. Daily is the most private; never keeps one ID per browser and address for good (the site's privacy policy may need to say so). A change starts new IDs at once.",
      kind: "choice",
      value: c.saltPeriod,
      default: "monthly",
      choices: TAG_SALT_PERIODS,
      editable: true,
    },
    {
      key: "filterBots",
      label: "Filter bots and spam",
      help: "Hide traffic from known bots, crawlers and automated tools. All hits are still collected, so turning this off shows bot traffic combined with human visits.",
      kind: "boolean",
      value: c.filterBots,
      default: true,
      editable: true,
    },
    {
      key: "respectDnt",
      label: "Respect Do Not Track",
      help: "Hits from browsers that send Do Not Track are not counted.",
      kind: "boolean",
      value: c.respectDnt,
      default: false,
      editable: true,
    },
    {
      key: "respectGpc",
      label: "Respect Global Privacy Control",
      help: "Hits from browsers that send Global Privacy Control are not counted.",
      kind: "boolean",
      value: c.respectGpc,
      default: false,
      editable: true,
    },
  ];
};

/** A connector's settings, in the order a form shows them. */
export function connectorSettings(row: Connector): Setting[] {
  const limits = (LIMITS[row.type] ?? []).map(
    (l): Setting => ({
      key: l.key,
      label: l.label,
      help: l.help,
      kind: "number",
      value: typeof row.config[l.key] === "number" ? row.config[l.key] : l.limits.default,
      default: l.limits.default,
      min: l.limits.min ?? 0,
      max: l.limits.max,
      unit: l.unit,
      editable: true,
    }),
  );
  if (row.type === "github") return [];
  return [
    ...limits,
    ...(row.type === "umami" ? umami(row) : []),
    ...(row.type === "pragnatics" ? tag(row) : []),
    ...pageRules(row),
  ];
}

/**
 * What people should know about the connector's data, in plain words, for
 * its settings page: GA4 BigQuery day tables too big for the limit, a
 * BigQuery copy that failed, and changes of the property's time zone or
 * currency. Empty when there is nothing to say.
 */
export function connectorNotes(row: Connector): string[] {
  if (row.type !== "ga4") return [];
  const state = bigQueryState(row.config);
  const notes: string[] = [];
  // The page's own words; the API and CLI keep the full ones (tooBigNote,
  // intradayNote in ga4-bigquery.ts).
  const big = state?.tooBig ?? [];
  if (big.length) {
    const days = big.map((d) => plainDay(d.day));
    const shown =
      days.length > 5
        ? `${days.slice(0, 5).join(", ")} and ${days.length - 5} more`
        : days.join(", ");
    const needed = Math.max(0, ...big.map((d) => d.neededGb ?? 0));
    notes.push(
      `${big.length === 1 ? "1 day is" : `${big.length} days are`} too big to read from BigQuery within the limit of ${big[0]?.limitGb} GB (${shown})${needed ? `; the biggest needs about ${needed} GB` : ""}. Those days use GA4's daily totals. Raise "${BIGQUERY_LIMIT_LABEL}" below to read them.`,
    );
  }
  const filling = intradayDays(state).map(plainDay);
  if (filling.length)
    notes.push(
      `${filling.join(" and ")} ${filling.length > 1 ? "are" : "is"} still filling in from GA4's streaming export: the numbers grow each hour until Google writes the day's final table, usually the next afternoon.`,
    );
  if (state?.lastError && state.retryAt)
    notes.push(
      `The last BigQuery copy failed (${state.lastError.replace(/\.$/, "")}). Pragnatics tries again by itself, and GA4's daily totals keep updating meanwhile.`,
    );
  notes.push(...propertyChangeNotes(row.config));
  return notes;
}

/** The settings this connector type can change, for messages. */
export const editableSettings = (type: string) =>
  type === "pragnatics"
    ? ["saltPeriod", "filterBots", "respectDnt", "respectGpc"]
    : (LIMITS[type] ?? []).map((l) => l.key);

/**
 * Changes some of a connector's settings, after checking each one like the
 * sync reads it. Answers what changed (`from` and `to`, defaults filled in).
 * Unknown or fixed settings, and values outside their range, are refused
 * with a SetupProblem that says what to send.
 */
export async function changeSettings(
  db: Database,
  connectorId: string,
  changes: Record<string, unknown>,
  options: {
    /**
     * Runs after the connector is locked, before anything changes: a throw
     * refuses the change. Linking the connector to a project waits on this
     * lock, so the check sees every project that uses it.
     */
    check?: (tx: Pick<Database, "select">) => Promise<void>;
  } = {},
): Promise<{ connector: Connector; changed: Record<string, { from: unknown; to: unknown }> }> {
  const keys = Object.keys(changes);
  if (!keys.length) throw new SetupProblem("Send at least one setting to change");
  return db.transaction(async (tx) => {
    // Locked, so two changes at once record the right "from", and no project
    // is linked between the check and the change.
    const [row] = await tx
      .select()
      .from(connectors)
      .where(eq(connectors.id, connectorId))
      .for("update");
    if (!row) throw new SetupProblem(`No connector with ID ${connectorId}`);
    await options.check?.(tx);
    const settings = connectorSettings(row);
    const editable = settings.filter((s) => s.editable).map((s) => s.key);
    for (const key of keys) {
      const known = settings.find((s) => s.key === key);
      if (known && !known.editable)
        throw new SetupProblem(
          known.note === PROJECT_RULE
            ? `"${key}" is a page rule of the project: change it with PATCH /api/projects/:project/page-rules`
            : `"${key}" is set when the connector is added and can't change`,
        );
      if (!known)
        throw new SetupProblem(
          editable.length
            ? `Unknown setting "${key}". ${row.name} has: ${editable.join(", ")}`
            : `${row.name} has no settings that can change`,
        );
      const value = changes[key];
      if (known.kind === "boolean") {
        if (typeof value !== "boolean") throw new SetupProblem(`"${key}" must be true or false`);
      } else if (known.kind === "choice") {
        if (!(known.choices ?? []).includes(value as string))
          throw new SetupProblem(`"${key}" must be one of ${(known.choices ?? []).join(", ")}`);
      } else if (typeof value !== "number" || !Number.isSafeInteger(value))
        throw new SetupProblem(
          `"${key}" must be a whole number from ${known.min ?? 0} to ${known.max}`,
        );
    }
    try {
      CHECKS[row.type]?.({ ...row.config, ...changes });
    } catch (error) {
      throw new SetupProblem((error as Error).message);
    }
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of keys)
      changed[key] = { from: settings.find((s) => s.key === key)?.value, to: changes[key] };
    const [updated] = await tx
      .update(connectors)
      .set({
        config: sql`${connectors.config} || ${JSON.stringify(changes)}::jsonb`,
        // The tag's salt period is also the connector's column (as for Umami).
        ...(row.type === "pragnatics" && typeof changes.saltPeriod === "string"
          ? { saltPeriod: SALT_COLUMN[changes.saltPeriod as TagSaltPeriod] }
          : {}),
        updatedAt: new Date(),
      })
      .where(eq(connectors.id, row.id))
      .returning();
    if (!updated) throw new PragnaticsError("Could not save the settings");
    return { connector: updated, changed };
  });
}

/**
 * Renames a connector. The name belongs to the connector, so it must be free
 * (case-insensitive) in every project that uses it. Same name as now: no
 * change (`from` is null).
 */
export async function renameConnector(
  db: Database,
  connectorId: string,
  value: unknown,
  options: {
    /** Runs after the connector is locked, as for changeSettings: a throw refuses the rename. */
    check?: (tx: Pick<Database, "select">) => Promise<void>;
  } = {},
): Promise<{ from: string | null; to: string }> {
  const name = connectorName(value);
  return db.transaction(async (tx) => {
    // Names are checked one change at a time (lockConnectorNames), then the
    // connector is locked, so a project linked at the same time is either seen
    // here or waits until the rename is saved.
    await lockConnectorNames(tx);
    const [row] = await tx
      .select()
      .from(connectors)
      .where(eq(connectors.id, connectorId))
      .for("update");
    if (!row) throw new SetupProblem(`No connector with ID ${connectorId}`);
    await options.check?.(tx);
    if (row.name === name) return { from: null, to: name };
    const users = await connectorProjects(tx, row.id);
    await assertNameFree(
      tx,
      users.map((u) => u.id),
      name,
      row.id,
    );
    await tx
      .update(connectors)
      .set({ name, updatedAt: new Date() })
      .where(eq(connectors.id, row.id));
    return { from: row.name, to: name };
  });
}
