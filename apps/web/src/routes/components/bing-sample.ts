// Made-up Bing numbers for /components, in the shapes of `GET bing/totals` and
// `GET bing/pages` (lib/bing-page.ts), from the owner-approved Bing mockup:
// Last 30 days on 1 Dec 2026, Bing's newest day 28 Nov.

import type {
  BingDayPoint,
  BingPageRow,
  BingTotalsAnswer,
  BingWeekPoint,
} from "../../lib/bing-page.ts";
import { addDays } from "../../lib/date-range.ts";

const CLICKS = [
  3446, 3965, 4475, 3496, 3261, 2032, 1709, 1918, 2813, 2697, 1860, 1700, 1276, 1686, 2011, 3129,
  2712, 1862, 1786, 1828, 1862, 2352, 2977, 2725, 2327, 2122, 2163, 1842, 2489, 2671,
];
const IMPRESSIONS = [
  98880, 134203, 161655, 118519, 107747, 85343, 82031, 94777, 133553, 121379, 86063, 86319, 67515,
  61223, 71951, 92024, 82999, 65777, 64450, 72864, 97143, 104172, 112866, 114150, 103337, 93348,
  94437, 81137, 91181, 96243,
];
const CLICKS_BEFORE = [
  2995, 2944, 3596, 4679, 4212, 2753, 2207, 2153, 2330, 3450, 4638, 4316, 3278, 2730, 2654, 2684,
  3335, 4696, 4200, 3092, 2266, 2272, 2279, 3458, 4990, 4484, 2780, 2930, 2939, 2883,
];
const IMPRESSIONS_BEFORE = [
  81085, 82243, 93440, 125805, 119527, 84774, 71495, 71473, 75252, 98969, 128080, 119080, 93786,
  79393, 78286, 77915, 94504, 129727, 118018, 88738, 70796, 71587, 74975, 102906, 148725, 130752,
  87757, 90859, 86779, 82789,
];

const ctr = (c: number, i: number) => Math.round((c / i) * 10_000) / 10_000;
const days = (start: string, clicks: number[], impressions: number[]): BingDayPoint[] =>
  clicks.map((c, i) => ({
    day: addDays(start, i),
    clicks: c,
    impressions: impressions[i] ?? 0,
    ctr: ctr(c, impressions[i] ?? 1),
  }));

/** Four Bing weeks from `first` (a Friday): the 7 days before each Friday. */
const weeks = (first: string, positions: number[], d: BingDayPoint[]): BingWeekPoint[] =>
  positions.map((position, i) => {
    const week = addDays(first, 7 * i);
    const from = addDays(week, -7);
    const to = addDays(week, -1);
    const inside = d.filter((x) => x.day >= from && x.day <= to);
    const clicks = inside.reduce((n, x) => n + x.clicks, 0);
    const impressions = inside.reduce((n, x) => n + x.impressions, 0);
    return { week, from, to, clicks, impressions, ctr: ctr(clicks, impressions), position };
  });

const now = days("2026-10-30", CLICKS, IMPRESSIONS);
const before = days("2026-09-30", CLICKS_BEFORE, IMPRESSIONS_BEFORE);

export const bingTotals: BingTotalsAnswer = {
  meta: {
    connector: { id: "sample", name: "Example Bing", site: "https://example.com/" },
    from: "2026-10-30",
    to: "2026-11-28",
    preset: "last_30_days",
    range: { start: "2026-10-30", end: "2026-11-29", noData: false },
    weeks: { from: "2026-10-30", to: "2026-11-26", count: 4 },
    previous: {
      start: "2026-09-30",
      end: "2026-10-30",
      noData: false,
      weeks: { from: "2026-10-02", to: "2026-10-29", count: 4 },
    },
    grain: "day",
    firstDay: "2025-06-01",
    newestDay: "2026-11-28",
    newestWeek: "2026-11-27",
    lastSyncAt: null,
    lastError: null,
    notes: [],
  },
  totals: { clicks: 73192, impressions: 2877286, ctr: 0.0254, position: 5.2 },
  previous: { clicks: 98223, impressions: 2859515, ctr: 0.0343, position: 5.0 },
  days: now,
  previousDays: before,
  weeks: weeks("2026-11-06", [4.9, 5.4, 5.2, 5.2], now),
  previousWeeks: weeks("2026-10-09", [4.8, 4.9, 5.2, 5.0], before),
};

/** [page key, clicks, impressions, position, weeks in the top 100 of 4]. */
const PAGES: [string, number, number, number, number][] = [
  ["/shop/running-shoes", 16899, 131452, 3.6, 4],
  ["/shop/trail-shoes", 7539, 214724, 5.7, 4],
  ["/docs/getting-started/first-steps", 1441, 16238, 4.7, 3],
  ["/shop/hiking-boots", 1427, 22655, 4.5, 4],
  ["/blog/spring-sale-3", 1410, 6934, 2.8, 4],
  ["/shop/clothing-and-accessories/running-clothing/classic-shirts", 1135, 8699, 5.1, 4],
  ["/blog/race-day-tips", 1097, 14748, 3.4, 4],
  ["/shop/clothing-and-accessories/running-clothing", 1001, 13376, 5.0, 4],
  ["/shop/running-shoes/brands/trailmax", 792, 4292, 4.6, 4],
  ["/tools/shoe-size-checker", 616, 15973, 5.0, 1],
  ["/docs/account-settings/notifications", 462, 5743, 3.4, 3],
  ["/shop/gift-cards", 427, 9703, 4.4, 4],
];

export const bingPages: BingPageRow[] = PAGES.map(([key, clicks, impressions, position, w]) => ({
  page: `https://example.com${key}`,
  pageKey: key,
  clicks,
  impressions,
  ctr: ctr(clicks, impressions),
  position,
  weeks: w,
  atLeast: w < 4,
}));
