// Preload helpers for inner lazy screens and ECharts so hovering or entering
// a route downloads its exact chunk in parallel with API data.

import { preloadChart } from "../components/chart/Chart.tsx";
import type { ConnectorType } from "./api.ts";
import { isAd, isAnalytics } from "./connectors.ts";

export const loadAnalyticsPage = () => import("../routes/analytics/page.tsx");
export const loadBingPage = () => import("../routes/bing/page.tsx");
export const loadGscPage = () => import("../routes/gsc/page.tsx");
export const loadAdsPage = () => import("../routes/ads/page.tsx");
export const loadGithubRepoPage = () => import("../routes/github/repo.tsx");

/** Preloads the matching connector screen and chart chunk for a connector type. */
export function preloadConnectorScreen(type: ConnectorType): void {
  preloadChart();
  if (type === "bing") void loadBingPage();
  else if (type === "gsc") void loadGscPage();
  else if (type === "github") void loadGithubRepoPage();
  else if (isAd(type)) void loadAdsPage();
  else if (isAnalytics(type)) void loadAnalyticsPage();
}

const CHART_ROUTE_IDS = new Set([
  "/p/$slug/traffic",
  "/p/$slug/search",
  "/p/$slug/revenue",
  "/p/$slug/groups/$groupId",
  "/p/$slug/page-report",
  "/p/$slug/connectors/$connectorId",
  "/p/$slug/overview",
  "/p/$slug/reach",
  "/p/$slug/activity",
  "/p/$slug/actions",
]);

/** Starts loading the chart chunk when navigating to or hovering a chart route. */
export function preloadChartForRoute(routeId: string): void {
  if (CHART_ROUTE_IDS.has(routeId)) preloadChart();
}
