// The input shapes shared by the tools' reports, what one report is, and the message for wrong inputs.

import { GSC_SEARCH_TYPES, PRESETS } from "@pragnatics/stats";
import * as z from "zod";

// Each report's own inputs, checked when it runs: today's API inputs, with
// project optional (the only project is the default).
export const text = z.string().optional();
export const rows = (max: number) => z.number().int().min(1).max(max).optional();
export const offset = z.number().int().min(0).optional();
export const range = z.enum(PRESETS).optional();
const COMPARES = ["none", "previous", "year"] as const;
export const compare = z.enum(COMPARES).optional();
export const filters = z.array(z.string()).optional();
export const metricFilters = z.array(z.string()).optional();
export const dir = z.enum(["asc", "desc"]).optional();
export const STATS = {
  project: text,
  connector: text,
  range,
  from: text,
  to: text,
  compare,
  filters,
  metricFilters,
};
export const BING = {
  project: text,
  connector: text,
  range,
  from: text,
  to: text,
  limit: rows(1000),
  offset,
};
export const GSC = {
  project: text,
  connector: text,
  type: z.enum(GSC_SEARCH_TYPES).optional(),
  range,
  from: text,
  to: text,
  limit: rows(1000),
  offset,
};
export const ADS = {
  project: text,
  connector: text,
  range,
  from: text,
  to: text,
  limit: rows(1000),
  offset,
};
export const GITHUB = {
  project: text,
  repo: text,
  from: text,
  to: text,
  limit: rows(1000),
  offset,
};
export const INSPECTION_STATUSES = [
  "indexed",
  "redirect",
  "not_indexed",
  "unknown",
  "other",
] as const;
export const INSPECTION_GROUPS = ["not_indexed", "unknown", "canonical", "fetch"] as const;
export const INSPECTION_SORTS = ["status", "page", "last_crawl"] as const;

/** One report of a tool: its line in the description, its inputs and its answer. */
export interface Report {
  line: string;
  shape: z.ZodRawShape;
  run: (q: Record<string, unknown>) => Promise<unknown>;
  /** The answer's note, when not the tool's. */
  note?: string;
  /** false: Pragnatics' own text, sent whole. */
  cap?: boolean;
}
export const report = <S extends z.ZodRawShape>(
  line: string,
  shape: S,
  run: (q: z.output<z.ZodObject<S>>) => Promise<unknown>,
  extra: Pick<Report, "note" | "cap"> = {},
): Report => ({ line, shape, run: run as unknown as Report["run"], ...extra });

/** Why a report's inputs are wrong, naming the input: "report=term needs term". */
export function explain(name: string, input: Record<string, unknown>, error: z.ZodError) {
  return error.issues
    .map((issue) => {
      const field = String(issue.path[0] ?? "input");
      return input[field] === undefined
        ? `report=${name} needs ${field}`
        : `report=${name}: ${field}: ${issue.message}`;
    })
    .join(". ");
}
