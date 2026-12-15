// A `pragnatics` connector's own settings (Pragnatics' tag, docs/script-tracker.md),
// stored in connectors.config:
//
//   siteId       the public ID the snippet sends (data-site). Random, 16
//                URL-safe characters, made when the connector is added; it
//                never changes. Also the connector's source key.
//   saltPeriod   how often visitor IDs reset: daily, weekly, monthly
//                (default) or never.
//   filterBots   hide known bots and crawlers from reports (default on).
//                All hits are still collected, so turning this off shows
//                bot traffic combined with human visits.
//   respectDnt   drop hits from browsers that send Do Not Track (default off).
//   respectGpc   drop hits from browsers that send Global Privacy Control (default off).
//
// The allowed domains are the connector's hostnames (page rules).

import { randomBytes } from "node:crypto";

export const TAG_SALT_PERIODS = ["daily", "weekly", "monthly", "never"] as const;
export type TagSaltPeriod = (typeof TAG_SALT_PERIODS)[number];

/** connectors.salt_period for each tag salt period (the column Umami connectors fill too). */
export const SALT_COLUMN = {
  daily: "day",
  weekly: "week",
  monthly: "month",
  never: "fixed",
} as const satisfies Record<TagSaltPeriod, string>;

export interface TagConfig {
  siteId: string;
  saltPeriod: TagSaltPeriod;
  filterBots: boolean;
  respectDnt: boolean;
  respectGpc: boolean;
}

/** The settings an owner may change (siteId never changes). */
export const TAG_SETTINGS = ["saltPeriod", "filterBots", "respectDnt", "respectGpc"] as const;

/** Site IDs: URL-safe characters only, 12 to 64 of them. */
export const SITE_ID = /^[A-Za-z0-9_-]{12,64}$/;

/** A new random site ID: 16 URL-safe characters (96 random bits). */
export const newSiteId = () => randomBytes(12).toString("base64url");

/**
 * Checks the settings an owner gives (on add or edit). Left out: not in the
 * answer. Throws a plain message for a wrong value.
 */
export function checkTagSettings(
  input: Record<string, unknown>,
): Partial<Omit<TagConfig, "siteId">> {
  const out: Partial<Omit<TagConfig, "siteId">> = {};
  if (input.saltPeriod !== undefined && input.saltPeriod !== null) {
    if (!(TAG_SALT_PERIODS as readonly unknown[]).includes(input.saltPeriod))
      throw new Error(`"saltPeriod" must be one of ${TAG_SALT_PERIODS.join(", ")}`);
    out.saltPeriod = input.saltPeriod as TagSaltPeriod;
  }
  for (const key of ["filterBots", "respectDnt", "respectGpc"] as const) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== "boolean") throw new Error(`"${key}" must be true or false`);
    out[key] = v;
  }
  return out;
}

/** A stored config, with defaults filled in. Throws when it can't be a tag's. */
export function tagConfig(config: Record<string, unknown>): TagConfig {
  const siteId = config.siteId;
  if (typeof siteId !== "string" || !SITE_ID.test(siteId))
    throw new Error("A Pragnatics tag connector needs siteId (12 to 64 URL-safe characters)");
  const settings = checkTagSettings(config);
  return {
    siteId,
    saltPeriod: settings.saltPeriod ?? "monthly",
    filterBots: settings.filterBots ?? true,
    respectDnt: settings.respectDnt ?? false,
    respectGpc: settings.respectGpc ?? false,
  };
}

/**
 * Whether a connector's reports should hide bot rows (`is_bot = true`).
 * Only Pragnatics' own tag marks bot rows; its bot filter defaults to on.
 */
export function filtersBots(
  connector: { type: string; config?: Record<string, unknown> } | null | undefined,
): boolean {
  return connector?.type === "pragnatics" && connector.config?.filterBots !== false;
}
