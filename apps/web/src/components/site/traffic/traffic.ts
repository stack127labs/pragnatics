// The Traffic page's plain rules (no React, so they are easy to test): its
// four tiles from a `cards/glance` answer.

import type { Compare } from "../../../lib/analytics.ts";
import { type GlanceAnswer, glanceTiles, TRAFFIC_IDS } from "../../../lib/cards.ts";

const IDS: readonly string[] = TRAFFIC_IDS;

/** The Traffic page's tiles: Visitors, Pageviews, Bounce rate, Visit duration. */
export const TRAFFIC_TILE_COUNT = IDS.length;

/**
 * The four traffic tiles of a `cards/glance` answer, in their order, without
 * charts: "—" with the API's reason when there's no number.
 */
export function trafficTiles(answer: GlanceAnswer, compare: Compare) {
  return glanceTiles({ answer, hasAds: false, compare, charts: [] }).filter((t) =>
    IDS.includes(t.id),
  );
}
