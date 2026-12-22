// The `projects` tool: the caller's projects, their capabilities, copy status, page groups, the guide and the brand kit.

import { analyticsConnector } from "@pragnatics/db";
import { capabilities, copyState, listGroups, listProjects } from "@pragnatics/stats";
import * as z from "zod";
import { brandKit } from "../brand.ts";
import { GUIDE, TOPICS } from "../mcp-guide.ts";
import { report, text } from "./report-inputs.ts";
import type { ToolsContext } from "./tools-context.ts";

export function addProjectsTool(toolsCtx: ToolsContext) {
  const { tool, roles, resolve, project, stores, db } = toolsCtx;
  tool(
    "projects",
    "Projects and guide",
    "Your projects, and how to read the other tools. report:",
    {
      list: report(
        "the projects you can read: ID, name, type (website or github), time zone, hostnames, connectors (the primary marked) and your role.",
        {},
        async () =>
          (await listProjects(stores, new Set(roles.keys()))).map((p) => ({
            ...p,
            role: roles.get(p.id),
          })),
      ),
      capabilities: report(
        "per website analytics connector: raw and totals days, and which numbers, breakdowns, filters and chart steps exist (project).",
        { project: text },
        async (q) => capabilities(stores, resolve(q.project)),
      ),
      copy_status: report(
        "whether a website analytics connector's data is still copying, and the time left (project, connector: default the primary).",
        { project: text, connector: text },
        async (q) => {
          const from = await analyticsConnector(db, resolve(q.project), q.connector);
          return {
            connector: { connectorId: from.id, name: from.name, primary: from.primary },
            ...(await copyState(db, from.id, new Date())),
          };
        },
      ),
      groups: report(
        "page groups (id, name), their include and exclude rules and listed pages; filter with group=ID or group=NAME (project).",
        { project: text },
        async (q) => listGroups(db, resolve(q.project)),
      ),
      guide: report(
        `the detailed rules for one tool: topic=${TOPICS.join("|")}.`,
        { topic: z.enum(TOPICS) },
        async (q) => ({ topic: q.topic, rules: GUIDE[q.topic] }),
        { note: "Pragnatics' own rules for reading this tool's answers.", cap: false },
      ),
      brand_kit: report(
        "Pragnatics' colors, fonts, inline SVG logo, credit line and chart/UI rules: call once when making a chart or visual (not needed for plain data answers).",
        {},
        async () => brandKit(),
        { note: "Pragnatics' brand kit for charts and visuals.", cap: false },
      ),
    },
    {
      project,
      connector: z.string().optional().describe("copy_status: a website analytics connector."),
      topic: z.enum(TOPICS).optional().describe("guide: which tool."),
    },
    "",
  );
}
