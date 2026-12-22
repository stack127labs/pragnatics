// Ad revenue routes.

import {
  type AdsQuery,
  adsOverTime,
  adsPage,
  adsPages,
  adsTotals,
  type Compare,
  type Preset,
} from "@pragnatics/stats";
import type { ApiContext } from "./context.ts";

export function addAdsRoutes(apiCtx: ApiContext) {
  const { project, filtersOf, num, read, stores, required } = apiCtx;
  // Ad revenue, from Pragnatics' own copy of every ad connector.
  const adsQuery = (p: Record<string, string>, q: URLSearchParams): AdsQuery => ({
    projectId: project(p),
    connector: q.get("connector") ?? undefined,
    range: (q.get("range") as Preset | null) ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    compare: (q.get("compare") as Compare | null) ?? undefined,
    // Only group filters: the group's page rows instead of site totals.
    filters: filtersOf(q),
    limit: num(q, "limit"),
    offset: num(q, "offset"),
  });
  const ads = "/api/projects/:project/ads";
  read("GET", `${ads}/totals`, async ({ params, query }) =>
    adsTotals(stores, adsQuery(params, query)),
  );
  read("GET", `${ads}/over-time`, async ({ params, query }) =>
    adsOverTime(stores, adsQuery(params, query)),
  );
  read("GET", `${ads}/pages`, async ({ params, query }) =>
    adsPages(stores, {
      ...adsQuery(params, query),
      search: query.get("search") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${ads}/page`, async ({ params, query }) =>
    adsPage(stores, { ...adsQuery(params, query), page: required(query, "page", "/blog") }),
  );
}
