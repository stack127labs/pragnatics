// Stacked bar parts: Bing's HTTP codes, the code filter, its daily series and the share label.
import type { BingCrawlAnswer, BingCrawlDay, HttpCode } from "./bing-answers.ts";

// ---------------------------------------------------------------------------
// Stacked bar parts: HTTP codes (Bing) and index statuses (Search Console)
// ---------------------------------------------------------------------------

/** One part of a stacked bar and its legend row. */
export interface BarPart {
  id: string;
  label: string;
  /** A quiet second line or words after the label. */
  sub?: string;
  count: number;
  /** 0 to 1 of the bar's total, or null with no total. */
  share: number | null;
  /** A CSS colour from the theme. */
  color: string;
}

const HTTP_CODE_ORDER: readonly HttpCode[] = ["2xx", "301", "302", "4xx", "5xx", "other"];
export const HTTP_ERROR_CODES: readonly HttpCode[] = ["4xx", "5xx"];

/** Which HTTP codes the daily chart shows: all (`null`), errors (`4xx` + `5xx`), or one code. */
export type HttpFilter = HttpCode | "errors" | null;

const HTTP_LOOK: Record<HttpCode, { label: string; sub?: string; color: string }> = {
  "2xx": { label: "Success (2xx)", color: "var(--chart-1)" },
  "301": { label: "Moved (301)", color: "var(--chart-2)" },
  "302": { label: "Moved for now (302)", color: "var(--chart-4)" },
  "4xx": { label: "Not found or refused (4xx)", color: "var(--chart-status-warning)" },
  "5xx": { label: "Server error (5xx)", color: "var(--chart-status-destructive)" },
  other: { label: "Other", sub: "codes Bing doesn't name", color: "var(--chart-muted)" },
};

const HTTP_DAY_FIELD: Record<
  HttpCode,
  "code2xx" | "code301" | "code302" | "code4xx" | "code5xx" | "otherCodes"
> = {
  "2xx": "code2xx",
  "301": "code301",
  "302": "code302",
  "4xx": "code4xx",
  "5xx": "code5xx",
  other: "otherCodes",
};

/** The HTTP codes Bing holds on one day, in the API's fixed order. */
export function httpParts(http: BingCrawlAnswer["http"]): BarPart[] {
  return (http?.codes ?? []).map((c) => ({
    id: c.code,
    ...HTTP_LOOK[c.code],
    count: c.count,
    share: c.share,
  }));
}

/** Which code IDs are active under `filter` (all codes when `null`). */
export function httpFilterCodes(filter: HttpFilter): readonly HttpCode[] {
  if (filter === null) return HTTP_CODE_ORDER;
  if (filter === "errors") return HTTP_ERROR_CODES;
  return [filter];
}

/** The HTTP chart menu's choices: every code (`all`), the errors together, or one code. */
export type HttpChoice = "all" | "errors" | HttpCode;

/** A menu choice as the chart's filter (`all`: no filter). */
export const httpFilterOf = (choice: HttpChoice): HttpFilter => (choice === "all" ? null : choice);

/** Plain label describing what the filtered daily HTTP chart shows. */
export function httpFilterLabel(filter: HttpFilter): string {
  if (filter === null) return "All responses";
  if (filter === "errors") return "Errors (4xx + 5xx)";
  return HTTP_LOOK[filter].label;
}

/** Plain line shown in place of the daily chart when every day in the filter is 0. */
export function httpEmptyText(filter: HttpFilter): string {
  if (filter === null) return "Bing held no HTTP responses on any day in this range.";
  if (filter === "errors") return "Bing held no 4xx or 5xx responses on any day in this range.";
  return `Bing held no ${HTTP_LOOK[filter].label} responses on any day in this range.`;
}

export interface HttpDailySeries {
  code: HttpCode;
  label: string;
  color: string;
  values: number[];
}

/** Daily snapshot series for the HTTP responses stacked bar chart, filtered by `filter`. */
export function httpDailySeries(
  days: readonly BingCrawlDay[],
  filter: HttpFilter,
): { days: string[]; series: HttpDailySeries[]; allZero: boolean } {
  const codes = httpFilterCodes(filter);
  const series = codes.map((code) => ({
    code,
    label: HTTP_LOOK[code].label,
    color: HTTP_LOOK[code].color,
    values: days.map((d) => d[HTTP_DAY_FIELD[code]]),
  }));
  const allZero = days.length > 0 && series.every((s) => s.values.every((v) => v === 0));
  return {
    days: days.map((d) => d.day),
    series,
    allZero,
  };
}

/** "91.4%", "<0.1%", "0%". */
export function shareLabel(share: number | null): string {
  if (share === null) return "";
  if (share === 0) return "0%";
  const pct = share * 100;
  if (pct < 0.1) return "<0.1%";
  // Rounded half up (91.35 → 91.4), not by toFixed's binary floating point.
  return `${(Math.round(pct * 10 + 1e-9) / 10).toFixed(1)}%`;
}
