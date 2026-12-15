import { describe, expect, it } from "vitest";
import type { CardValue, GlanceAnswer, MoneyValue, SearchClicks } from "../../../lib/cards.ts";
import { TRAFFIC_TILE_COUNT, trafficTiles } from "./traffic.ts";

const tag = { connectorId: "t1", type: "pragnatics", name: "Example tag" };

const value = (v: number | null, extra: Partial<CardValue> = {}): CardValue => ({
  value: v,
  previous: null,
  change: null,
  sources: v === null ? [] : [tag],
  label: v === null ? null : "Pragnatics tag",
  days: v === null ? null : { from: "2026-11-09", to: "2026-12-08" },
  ...extra,
});

const money = (v: string | null): MoneyValue => ({
  value: v,
  previous: null,
  change: null,
  sources: [],
  label: null,
  days: null,
  currency: null,
});

const answer = (metrics: Partial<GlanceAnswer["metrics"]> = {}): GlanceAnswer => ({
  scope: { site: true },
  primary: tag,
  metrics: {
    visitors: value(1840, { previous: 1500, change: 22.7 }),
    pageviews: value(5120),
    bounceRate: value(41.2),
    avgVisitDuration: value(64),
    searchClicks: { ...value(932, { label: "Google" }), parts: [] } as SearchClicks,
    position: value(8.4, { label: "Google" }),
    revenue: money("412.30"),
    rpm: money("80.53"),
    ...metrics,
  },
  notes: [],
});

const connect =
  "Connect the Pragnatics tag, Umami or Google Analytics to see visitors and pageviews.";

describe("trafficTiles", () => {
  it("shows only the four traffic tiles, in order, each with its source", () => {
    const tiles = trafficTiles(answer(), "previous");
    expect(tiles.map((t) => t.id)).toEqual([
      "visitors",
      "pageviews",
      "bounceRate",
      "avgVisitDuration",
    ]);
    expect(tiles).toHaveLength(TRAFFIC_TILE_COUNT);
    expect(tiles.every((t) => t.source === "Pragnatics tag")).toBe(true);
    expect(tiles[0]).toMatchObject({ value: "1,840", earlier: "1,500", change: 22.7 });
  });

  it("no website analytics: four tiles say — with the API's reason, never 0", () => {
    const none = answer({
      visitors: value(null, { reason: connect }),
      pageviews: value(null, { reason: connect }),
      bounceRate: value(null, { reason: connect }),
      avgVisitDuration: value(null, { reason: connect }),
    });
    const tiles = trafficTiles(none, "previous");
    expect(tiles).toHaveLength(4);
    for (const t of tiles) {
      expect(t.value).toBeNull();
      expect(t.note).toBe(connect);
      expect(t.change).toBeNull();
      expect(t.source).toBeUndefined();
    }
  });
});
