// Made-up Search Console numbers for /components, in the shape of
// `GET gsc/totals` (lib/gsc-page.ts): a made-up site's web totals for Last 30 days
// on 1 Dec 2026 (1 – 30 Nov vs 2 – 31 Oct), spread over the days, with the
// newest day (30 Nov) still being processed by Google.

import { addDays } from "../../lib/date-range.ts";
import type { GscDayPoint, GscTotalsAnswer } from "../../lib/gsc-page.ts";

const CLICKS = [
  14, 12, 13, 15, 10, 8, 8, 8, 4, 4, 8, 8, 8, 11, 15, 13, 12, 15, 13, 9, 7, 9, 6, 3, 6, 8, 9, 8, 13,
  15,
];
const IMPRESSIONS = [
  52, 48, 50, 61, 44, 40, 39, 41, 33, 35, 47, 49, 52, 55, 66, 60, 58, 63, 57, 50, 46, 51, 44, 38,
  45, 49, 53, 50, 59, 61,
];
const CLICKS_BEFORE = [
  14, 7, 7, 9, 5, 5, 8, 12, 10, 12, 17, 16, 14, 13, 15, 10, 6, 7, 8, 6, 5, 11, 12, 11, 13, 17, 17,
  12, 14, 13,
];
const IMPRESSIONS_BEFORE = [
  25, 22, 21, 24, 20, 19, 23, 27, 25, 26, 30, 29, 27, 26, 28, 24, 20, 21, 22, 20, 19, 25, 26, 25,
  27, 31, 30, 26, 28, 26,
];

const days = (
  start: string,
  clicks: number[],
  impressions: number[],
  position: number,
  fresh?: string,
) =>
  clicks.map((c, i): GscDayPoint => {
    const date = addDays(start, i);
    const imp = impressions[i] ?? 0;
    return {
      date,
      clicks: c,
      impressions: imp,
      ctr: imp ? c / imp : null,
      position,
      fresh: date === fresh,
    };
  });

export const gscTotals: GscTotalsAnswer = {
  meta: {
    connector: { id: "gsc1", name: "Example Search Console", site: "sc-domain:example.com" },
    searchType: "web",
    types: ["web", "image", "discover"],
    from: "2026-11-01",
    to: "2026-11-30",
    preset: "last_30_days",
    range: { start: "2026-11-01", end: "2026-12-01", noData: false },
    previous: { start: "2026-10-02", end: "2026-11-01", noData: false },
    firstDay: "2025-08-01",
    newestDay: "2026-11-30",
    newestFinalDay: "2026-11-29",
    freshDays: ["2026-11-30"],
    rowCapDays: [],
    copy: { firstCopyDone: true, daysLeft: 0 },
    lastSyncAt: null,
    lastError: null,
    notes: [],
    pageNotes: [
      "This range ends at Search Console's newest day, 2026-11-30.",
      "Google is still processing 2026-11-30: its numbers may still change.",
      "Dates are Pacific Time, as Google gives them.",
    ],
  },
  totals: { clicks: 292, impressions: 1544, ctr: 0.1891, position: 36.3 },
  previous: { clicks: 325, impressions: 732, ctr: 0.444, position: 7.3 },
  days: days("2026-11-01", CLICKS, IMPRESSIONS, 36.3, "2026-11-30"),
  previousDays: days("2026-10-02", CLICKS_BEFORE, IMPRESSIONS_BEFORE, 7.3),
};
