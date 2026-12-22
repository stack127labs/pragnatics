// What a period is compared with (the period before, last year or another tool), the tools to pick from, and the source shown.
import {
  type AnalyticsSearch,
  type CompareKey,
  isToolCompare,
  TOOL_COMPARE,
  type ToolCompare,
} from "../analytics-search.ts";
import { type Change, rangeOf } from "./range.ts";

/**
 * What the numbers are compared with, on a page that compares periods only.
 * All time has no days before it, so it compares with nothing, whatever the
 * address says; another tool (`connector:ID`, for the Traffic and connector
 * pages: compareWith) is the default here, the period before.
 */
export const compareOf = (s: AnalyticsSearch): CompareKey =>
  rangeOf(s) === "all" ? "none" : !s.compare || isToolCompare(s.compare) ? "previous" : s.compare;

/** What a page that can compare with another tool compares with: a period, or a tool. */
export type Compare = CompareKey | ToolCompare;

/**
 * What the numbers are compared with on a page that can compare with another
 * analytics tool (`tools`: their IDs): that tool, on any range (All time
 * too), when the address names one of them; else as compareOf (an unknown or
 * removed connector is the default).
 */
export const compareWith = (s: AnalyticsSearch, tools: readonly string[]): Compare => {
  const id = toolIdOf(s.compare);
  return id && tools.includes(id) ? (s.compare as ToolCompare) : compareOf(s);
};

/** The connector ID of a tool comparison, or null. */
export const toolIdOf = (c: string | undefined): string | null =>
  isToolCompare(c) ? c.slice(TOOL_COMPARE.length) : null;

/** A tool comparison's address value: `connector:ID`. */
export const toolCompare = (connectorId: string): ToolCompare => `${TOOL_COMPARE}${connectorId}`;

const ALL_TIME_OFF = "All time has no earlier days to compare with.";

/** Why Compare can't be changed now, or null (a page that compares periods only). */
export const compareOff = (s: AnalyticsSearch): string | null =>
  rangeOf(s) === "all" ? ALL_TIME_OFF : null;

/** Another analytics tool the page can compare with: `connector:ID` and its label ("Umami"). */
export interface CompareTool {
  value: ToolCompare;
  label: string;
}

/**
 * The Compare menu: the two periods, then each other analytics tool, then
 * Nothing. On All time the periods are greyed out, the reason said once
 * (there are no earlier days); the tools and Nothing stay.
 */
export function compareOptions(
  s: AnalyticsSearch,
  tools: readonly CompareTool[] = [],
): { value: Compare; label: string; disabled?: boolean; reason?: string }[] {
  const all = rangeOf(s) === "all";
  // The reason once, under the first of the two.
  return [
    {
      value: "previous",
      label: "Previous period",
      ...(all ? { disabled: true, reason: ALL_TIME_OFF } : {}),
    },
    { value: "year", label: "Same days last year", ...(all ? { disabled: true } : {}) },
    ...tools.map((t) => ({ value: t.value, label: t.label })),
    { value: "none", label: "Nothing" },
  ];
}

/**
 * The analytics tools a page can compare with: the project's website
 * analytics connectors but `self` (the page's own, or its Source), named as
 * the tiles name their source ("Umami", "GA4", "Pragnatics tag"; two of one
 * kind by their names). None when the project has only one.
 */
export function compareTools(
  connectors: readonly { id: string; type: string; name: string }[],
  self: string | undefined,
  label: (type: string) => string,
): CompareTool[] {
  if (connectors.length < 2) return [];
  return analyticsTools(connectors, label).filter((t) => toolIdOf(t.value) !== self);
}

/**
 * Every website analytics connector of the project as a menu option
 * (`connector:ID`), named as the tiles name their source ("Umami", "GA4",
 * "Pragnatics tag"; two of one kind by their names), oldest first.
 */
export function analyticsTools(
  connectors: readonly { id: string; type: string; name: string }[],
  label: (type: string) => string,
): CompareTool[] {
  const count = (type: string) => connectors.filter((c) => c.type === type).length;
  return connectors.map((c) => ({
    value: toolCompare(c.id),
    label: count(c.type) > 1 ? c.name : label(c.type),
  }));
}

/**
 * The analytics connector a page's numbers come from (its Source): the one
 * the address names (`source=connector:ID`) when it is one of `tools`, else
 * the primary (an unknown or removed connector, or none named). Undefined
 * without analytics tools.
 */
export function sourceOf<T extends { id: string; primary?: boolean }>(
  s: Pick<AnalyticsSearch, "source">,
  tools: readonly T[],
): T | undefined {
  const id = toolIdOf(s.source);
  return tools.find((t) => t.id === id) ?? tools.find((t) => t.primary) ?? tools[0];
}

/** The Source menu's change: the primary leaves the address (its default), another tool is `connector:ID`. */
export const sourceChange = (value: string, primaryId: string | undefined): Change => ({
  source: toolIdOf(value) === primaryId ? "" : value,
});
