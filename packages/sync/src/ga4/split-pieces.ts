// How the page split is asked: with or without kept query parameters, and in smaller pieces when a day was cut short.
import {
  GA4_REPORTS,
  type Ga4Report,
  type Ga4ReportOptions,
  ga4SplitQueryFilter,
} from "@pragnatics/connectors";
import { GA4_CHANNEL_GROUPS } from "../ga4-channels.ts";
import type { Ctx } from "./context.ts";
import { GA4_TABLES, type Ga4Table, type PartName } from "./tables.ts";

/**
 * The reports a table is read from: GA4_TABLES, and for the page split of a
 * connector that keeps query parameters, the split of the page views whose
 * query string holds no kept parameter (asked without query strings), then
 * the page views whose query string holds one (asked with it). GA4 filters
 * the page views of each, so a session counts on every row it visited: no
 * number is taken from another row.
 */
export const partsOf = (ctx: Ctx, table: Ga4Table): readonly PartName[] =>
  table === "split" && keptFilter(ctx) ? ["split", "splitQuery"] : GA4_TABLES[table];

/**
 * The split filter of the page views whose query string holds a kept
 * parameter (ga4SplitQueryFilter); null when the connector keeps none, or
 * when the allowlist is too long for GA4's filters (see splitDropsQuery).
 */
const keptFilter = (ctx: Ctx) =>
  ctx.pageKeys.queryAllowlist.length > 0 ? ga4SplitQueryFilter(ctx.pageKeys.queryAllowlist) : null;

/**
 * The connector keeps query parameters, but the allowlist is too long to
 * filter on in GA4: the split is asked without query strings, so its pages
 * have no kept parameters, and its days say so (SPLIT_NO_QUERY).
 */
export const splitDropsQuery = (ctx: Ctx) =>
  ctx.pageKeys.queryAllowlist.length > 0 && !keptFilter(ctx);

/** Day state kind of the page split days read without their kept query parameters. */
export const SPLIT_NO_QUERY = "page_split_no_query";

/**
 * How a page split day that was cut short (GA4's "(other)" row, or more rows
 * than the connector keeps a day) is asked again: in pieces by device, then
 * each piece still cut by channel group, then by continent. Each level also
 * has a piece for every other value, so the pieces cover the whole day. Each
 * piece keeps up to the connector's row limit of its own.
 */
const SPLIT_PIECE_LEVELS: { dim: string; values: string[] }[] = [
  { dim: "deviceCategory", values: ["desktop", "mobile", "tablet", "smart tv"] },
  { dim: "sessionDefaultChannelGroup", values: Object.keys(GA4_CHANNEL_GROUPS) },
  { dim: "continent", values: ["Africa", "Americas", "Asia", "Europe", "Oceania"] },
];
/** At most this many pieces for one day (a safety limit on requests and tokens). */
export const GA4_SPLIT_MAX_PIECES = 120;

/** A piece of a page split day: dimension tests, all of them. */
export interface SplitPiece {
  filters: { dim: string; values: string[]; not?: boolean }[];
}

/**
 * A piece's smaller pieces: one per value of the next level, and one for
 * every other value. The values are those of the piece's own rows when the
 * report has the level's dimension (so no request goes to a value the piece
 * doesn't have; its "(other)" row's values are in the last piece), else the
 * level's list.
 */
export function smallerPieces(piece: SplitPiece, report?: Ga4Report): SplitPiece[] {
  const level = SPLIT_PIECE_LEVELS[piece.filters.length];
  if (!level) return [];
  const at = (GA4_REPORTS.split.dimensions as readonly string[]).indexOf(level.dim);
  const seen =
    report && at > 0
      ? [...new Set(report.rows.map((r) => r.keys[at] ?? ""))].filter((v) => v && v !== "(other)")
      : [];
  const values = seen.length ? seen : level.values;
  return [
    ...values.map((v) => ({ filters: [...piece.filters, { dim: level.dim, values: [v] }] })),
    { filters: [...piece.filters, { dim: level.dim, values, not: true }] },
  ];
}

/** A piece as GA4's dimension filter (null: the whole day). */
function pieceFilter(piece: SplitPiece | undefined): Record<string, unknown> | null {
  const parts = (piece?.filters ?? []).map((f) => {
    const test = {
      filter: { fieldName: f.dim, inListFilter: { values: f.values, caseSensitive: false } },
    };
    return f.not ? { notExpression: test } : test;
  });
  if (!parts.length) return null;
  return parts.length === 1
    ? (parts[0] as Record<string, unknown>)
    : { andGroup: { expressions: parts } };
}

/** Both filters (either may be null). */
const bothFilters = (a: Record<string, unknown> | null, b: Record<string, unknown> | null) =>
  a && b ? { andGroup: { expressions: [a, b] } } : (a ?? b);

/** GA4 grouped some of the report's rows into "(other)": it is cut short. */
export const cutShort = (report: Ga4Report) =>
  report.otherRow || report.rows.some((r) => r.keys.slice(1).includes("(other)"));

/**
 * How the page split is asked: when the connector keeps query parameters,
 * the split of the page views whose query string holds no kept parameter,
 * without query strings, and splitQuery the page views whose query string
 * holds one, with it (GA4 filters page views by a dimension a request need
 * not ask for); and the piece of a day asked again. Other reports: as the
 * client asks them.
 */
export function splitOptions(
  ctx: Ctx,
  name: PartName,
  piece: SplitPiece | undefined,
): Ga4ReportOptions {
  if (name !== "split" && name !== "splitQuery") return {};
  const keep = ctx.pageKeys.queryAllowlist.length > 0;
  const kept = keptFilter(ctx);
  const query = kept && name === "split" ? { notExpression: kept } : kept;
  return {
    ...(keep ? { pages: { query: name === "splitQuery" } } : {}),
    filter: bothFilters(query, pieceFilter(piece)),
  };
}
