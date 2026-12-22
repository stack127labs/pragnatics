// The `analytics` tool: website analytics reports.

import {
  BREAKDOWNS,
  detail,
  eventProperties,
  groupHealth,
  groupReach,
  keyEvents,
  overTime,
  overview,
  PRESETS,
  parseFilter,
  parseMetricFilter,
  SEARCH_MAX,
  top,
} from "@pragnatics/stats";
import * as z from "zod";
import { SAFETY } from "./answers.ts";
import {
  compare,
  dir,
  metricFilters,
  offset,
  range,
  report,
  rows,
  STATS,
  text,
} from "./report-inputs.ts";
import type { ToolsContext } from "./tools-context.ts";

export function addAnalyticsTool(toolsCtx: ToolsContext) {
  const { has, tool, statsQuery, resolve, project, stores } = toolsCtx;
  if (has.analytics)
    tool(
      "analytics",
      "Website analytics",
      "Website analytics, from the project's primary connector unless connector names another. Shared inputs: project, connector, range or from/to, compare, filters. report:",
      {
        overview: report(
          "visitors, visits, pageviews, bounce rate, visit time, events, engagement, new visitors, key events and revenue, with the change when compare is set (never with all_time).",
          STATS,
          async (q) => overview(stores, statsQuery(q)),
        ),
        over_time: report(
          "visitors, visits and pageviews per step (hour, day, week or month).",
          { ...STATS, step: z.enum(["hour", "day", "week", "month"]).optional() },
          async (q) => overTime(stores, { ...statsQuery(q), step: q.step }),
        ),
        top: report(
          "a top list by= (page, title, group, entry_page: landing pages, channel or utm_*: sources, country, device, event, property with key, …); limit, offset, search, sort, dir, having.",
          {
            ...STATS,
            by: z.enum(BREAKDOWNS),
            key: text,
            limit: rows(100),
            offset,
            search: z.string().max(SEARCH_MAX).optional(),
            sort: text,
            dir,
            having: metricFilters,
          },
          async (q) => {
            const having = (q.having ?? []).map(parseMetricFilter);
            return top(stores, {
              ...statsQuery(q),
              by: q.by,
              key: q.key,
              limit: q.limit,
              offset: q.offset,
              search: q.search,
              sort: q.sort,
              dir: q.dir,
              ...(having.length ? { having } : {}),
            });
          },
        ),
        detail: report(
          'everything about one item, written like a filter ("page=/docs/x", "group=Blog"): overview, chart and top lists; item, limit.',
          { ...STATS, item: z.string(), limit: rows(50) },
          async (q) =>
            detail(stores, { ...statsQuery(q), item: parseFilter(q.item), limit: q.limit }),
        ),
        event_properties: report(
          "the properties an event sends, with how often each appears; event.",
          { ...STATS, event: z.string() },
          async (q) => eventProperties(stores, { ...statsQuery(q), event: q.event }),
        ),
        key_events: report(
          "key events (conversions) per event, with events, visitors, revenue and per day; limit, offset.",
          { ...STATS, limit: rows(1000), offset },
          async (q) => keyEvents(stores, { ...statsQuery(q), limit: q.limit, offset: q.offset }),
        ),
        group_health: report(
          "a page group's pages by source, views, Google index status and Bing; group.",
          { project: text, connector: text, range, from: text, to: text, group: z.string() },
          async (q) =>
            groupHealth(stores, resolve(q.project), q.group, {
              range: statsQuery(q).range,
              connector: q.connector,
            }),
        ),
        group_reach: report(
          "visits that started in a page group or came to it from another page; group.",
          { project: text, connector: text, range, from: text, to: text, group: z.string() },
          async (q) =>
            groupReach(stores, resolve(q.project), q.group, {
              range: statsQuery(q).range,
              connector: q.connector,
            }),
        ),
      },
      {
        project,
        connector: z
          .string()
          .optional()
          .describe("A website analytics connector (ID or name). Default: the primary."),
        range: z
          .enum(PRESETS)
          .optional()
          .describe("In the project's time zone. Default last_30_days."),
        from: z.string().optional().describe("First day, YYYY-MM-DD (instead of range)."),
        to: z.string().optional().describe("Last day, YYYY-MM-DD."),
        compare,
        filters: z
          .array(z.string())
          .optional()
          .describe('Like "country=US,IN", "page^=/blog", "group=Blog", "!device=mobile".'),
        metricFilters: z
          .array(z.string())
          .optional()
          .describe('Page thresholds: "pageviews>=100", "bounceRate>70".'),
        having: z.array(z.string()).optional().describe('top: row thresholds ("pageviews>=100").'),
        step: z.enum(["hour", "day", "week", "month"]).optional().describe("over_time."),
        by: z.enum(BREAKDOWNS).optional().describe("top: what to list."),
        key: z.string().optional().describe("top by=property: the property name."),
        item: z.string().optional().describe('detail: like "page=/docs/install".'),
        event: z.string().optional().describe("event_properties: the event name."),
        group: z.string().optional().describe("group_health, group_reach: group ID or name."),
        search: z.string().max(SEARCH_MAX).optional().describe("top: rows containing this."),
        sort: z.string().optional().describe("top: a number column or value."),
        dir,
        limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe("top ≤100 (default 10), detail ≤50, key_events (default 50)."),
        offset,
      },
      `Totals days, visitor ranges (visitorsAtLeast, visitorsAtMost) and mixed days: projects report=guide topic=analytics. ${SAFETY}`,
    );
}
