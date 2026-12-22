// The numbers a Bing answer carries (clicks, impressions, CTR, position) and how they are rounded.

export const ctr = (clicks: number, impressions: number) =>
  impressions > 0 ? Math.round((clicks / impressions) * 10_000) / 10_000 : null;
export const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
/** Impression-weighted position from its parts. */
export const weighted = (sum: number, impressions: number) =>
  impressions > 0 ? round(sum / impressions) : null;

export interface BingNumbers {
  clicks: number;
  impressions: number;
  /** Clicks ÷ impressions, 0 to 1. */
  ctr: number | null;
  /** Rounded to 0.1. Site: Bing's top 100 pages; filtered: the matching pages. */
  position: number | null;
  /** Filtered by page: a matching page was outside the top 100 in some counted weeks. */
  atLeast?: boolean;
}

export interface BingDayPoint {
  day: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
}

export interface BingWeekPoint {
  /** The Friday Bing dates the week on. */
  week: string;
  /** The 7 days it covers. */
  from: string;
  to: string;
  /** Null for a filtered week with no matching page in the top 100. */
  clicks: number | null;
  impressions: number | null;
  ctr: number | null;
  position: number | null;
}
