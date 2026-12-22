// The `ads` tool: ad revenue reports.

import { AD_METRIC_KEYS } from "@pragnatics/core";
import {
  ADS_NOTES,
  ADS_PAGE_SORTS,
  adsOverTime,
  adsPage,
  adsPages,
  adsTotals,
  PRESETS,
} from "@pragnatics/stats";
import * as z from "zod";
import { ADS, compare, dir, filters, offset, report, text } from "./report-inputs.ts";
import type { ToolsContext } from "./tools-context.ts";

export function addAdsTool(toolsCtx: ToolsContext) {
  const { has, tool, adsQuery, project, stores } = toolsCtx;
  if (has.ads)
    tool(
      "ads",
      "Ad revenue",
      "Ad revenue, from Pragnatics' copy of the project's ad networks, in each network's own currency and days. Shared inputs: project, connector (default every ad connector), range or from/to, limit, offset. report:",
      {
        totals: report(
          "revenue, impressions, clicks, network pageviews, RPM, Pragnatics RPM and the networks' other metrics, per day and per connector; compare, filters.",
          { ...ADS, compare, filters },
          async (q) => adsTotals(stores, { ...adsQuery(q), compare: q.compare }),
        ),
        over_time: report(
          "the same per day, combined and per connector.",
          { ...ADS, filters },
          async (q) => adsOverTime(stores, adsQuery(q)),
        ),
        pages: report(
          "pages by ad revenue, with RPM and pageviews; filters, search, sort (a column or metric key), dir.",
          {
            ...ADS,
            filters,
            search: text,
            sort: z
              .enum([...ADS_PAGE_SORTS, ...AD_METRIC_KEYS] as [string, ...string[]])
              .optional(),
            dir,
          },
          async (q) =>
            adsPages(stores, { ...adsQuery(q), search: q.search, sort: q.sort, dir: q.dir }),
        ),
        page: report(
          "one page's revenue and RPM per day and per connector; page.",
          { ...ADS, page: z.string() },
          async (q) => adsPage(stores, { ...adsQuery(q), page: q.page }),
        ),
      },
      {
        project,
        connector: z.string().optional().describe("One ad connector (ID or name)."),
        range: z.enum(PRESETS).optional().describe("Ends at the networks' newest day."),
        from: z.string().optional().describe("First day, YYYY-MM-DD."),
        to: z.string().optional().describe("Last day, YYYY-MM-DD."),
        compare: compare.describe("totals."),
        filters: z
          .array(z.string())
          .optional()
          .describe('Groups only: "group=Blog" (its page rows).'),
        page: z.string().optional().describe("page: page key (/blog) or address."),
        search: z.string().optional().describe("pages."),
        sort: z
          .string()
          .optional()
          .describe(`pages: ${ADS_PAGE_SORTS.join(", ")} or a metric key. Default revenue.`),
        dir,
        limit: z.number().int().min(1).max(1000).optional().describe("Rows, default 50."),
        offset,
      },
      `Currencies, exact text, rpm and pragnaticsRpm, meta.metrics and fresh days: projects report=guide topic=ads. ${ADS_NOTES.untrusted}`,
      ADS_NOTES.untrusted,
    );
}
