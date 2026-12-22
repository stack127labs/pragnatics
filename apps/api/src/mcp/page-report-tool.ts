// The `page_report` tool: everything about one page.

import { PAGE_INPUT_MAX, pageNumbers, pageReport } from "@pragnatics/stats";
import * as z from "zod";
import { PAGE_NOTE } from "./answers.ts";
import { range } from "./report-inputs.ts";
import type { ToolsContext } from "./tools-context.ts";

export function addPageReportTool(toolsCtx: ToolsContext) {
  const { has, mcp, project, readOnly, resolve, run, stores } = toolsCtx;
  if (has.page_report)
    mcp.registerTool(
      "page_report",
      {
        title: "One page",
        description:
          'Everything about one page in one call ("how is this page doing?"): page key, groups, site reader, Google and Bing index facts, backlinks, and its numbers for the range (visitors, pageviews, search clicks and position, ad revenue). url: address or path. Rules: projects report=guide topic=page_report.',
        inputSchema: z.object({
          project,
          url: z
            .string()
            .min(1)
            .max(PAGE_INPUT_MAX)
            .describe(
              "The page: https://example.com/blog/post, example.com/blog/post or /blog/post.",
            ),
          range: range.describe("A preset range. Default last_30_days."),
          from: z.string().optional().describe("First day, YYYY-MM-DD (instead of range)."),
          to: z.string().optional().describe("Last day, YYYY-MM-DD (with from)."),
        }),
        annotations: readOnly,
      },
      async (args) =>
        run(async () => {
          const projectId = resolve(args.project);
          const facts = await pageReport(stores, { projectId, url: args.url });
          return {
            ...facts,
            numbers:
              facts.onSite && facts.pageKey !== null
                ? await pageNumbers(stores, {
                    projectId,
                    pageKey: facts.pageKey,
                    range: args.range,
                    from: args.from,
                    to: args.to,
                  })
                : null,
          };
        }, PAGE_NOTE),
    );
}
