// Project settings' notes (routes/project-settings.tsx), written for the
// project's type and the connectors it really has: a GitHub project, or a
// website without GA4, is never told about GA4 or page groups.

import type { ConnectorType, Project } from "./api.ts";
import { isAd } from "./connectors.ts";

type Types = Pick<Project, "type" | "connectors">;

const has = (p: Types, test: (type: ConnectorType) => boolean) =>
  (p.connectors ?? []).some((c) => test(c.type));

/** What saving a new time zone does, shown before Save. */
export function zoneChangeNote(p: Types): string {
  const start =
    "Days, hours and ranges will follow the new time zone. Nothing is lost or copied again";
  if (p.type === "github") return `${start}: GitHub's daily numbers stay on GitHub's own days.`;
  const totals = [
    has(p, (t) => t === "ga4") && "GA4",
    has(p, (t) => t === "gsc") && "Search Console",
    has(p, (t) => t === "bing") && "Bing",
    has(p, (t) => isAd(t)) && "ad networks",
  ].filter((s): s is string => typeof s === "string");
  const parts = [`${start}.`];
  if (has(p, (t) => t === "umami" || t === "pragnatics"))
    parts.push("Visits are stored in UTC and counted again.");
  if (totals.length)
    parts.push(`Days stored as totals (${totals.join(", ")}) stay the service's own days.`);
  return parts.join(" ");
}

/** What saving a new week start does, shown before Save. */
export function weekChangeNote(p: Types): string {
  const base = "This week, last week and weekly chart steps will start on the new day.";
  return has(p, (t) => t === "ga4")
    ? `${base} On GA4 days, visitors of weeks that start on another day than Monday are asked from GA4 when a chart needs them, so they may take a moment to load.`
    : base;
}

/** What deleting the project removes, for the Danger zone and the delete dialog. */
export function deleteText(p: Pick<Project, "type">): { zone: string; dialog: string } {
  const groups = p.type === "website";
  return {
    zone: `It removes the project, its members${groups ? ", page groups" : ""} and API key access to it. Connector data that other projects use is kept; a connector no other project uses is paused.`,
    dialog: groups
      ? "The project, its members and page groups are deleted for good."
      : "The project and its members are deleted for good.",
  };
}

/**
 * The server's low disk warning as project settings shows it: under the
 * title "Low disk space" (so not said twice), and pointing to the Keep raw
 * data field below rather than to project settings, where it already is.
 */
export function diskWarningHere(warning: string): string {
  return warning
    .replace(/^Low disk space:\s*/, "")
    .replace(
      /,? or set how long projects keep raw data \(project settings\)\./,
      ", or keep less raw data below.",
    );
}
