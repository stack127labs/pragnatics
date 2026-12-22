// Google Search Console routes.

import {
  type Compare,
  type GscQuery,
  gscAppearance,
  gscBranded,
  gscCountries,
  gscDevices,
  gscInspectionSummary,
  gscOverTime,
  gscPageQueries,
  gscPages,
  gscQueries,
  gscQueryPages,
  gscSitemaps,
  gscTotals,
  gscUrlInspection,
  type Preset,
} from "@pragnatics/stats";
import type { ApiContext } from "./context.ts";

export function addGscRoutes(apiCtx: ApiContext) {
  const { project, filtersOf, num, read, db, stores, required } = apiCtx;
  // Google Search Console, from Pragnatics' own copy.
  // Presets end at Search Console's newest day, fresh days included (stats/src/range.ts, delayedRange).
  const gscQuery = (p: Record<string, string>, q: URLSearchParams): GscQuery => ({
    projectId: project(p),
    // The project's Search Console connector to read, when it has several (one per site).
    connector: q.get("connector") ?? undefined,
    type: q.get("type") ?? undefined,
    range: (q.get("range") as Preset | null) ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    compare: (q.get("compare") as Compare | null) ?? undefined,
    filters: filtersOf(q),
    limit: num(q, "limit"),
    offset: num(q, "offset"),
  });
  const gscSearch = (p: Record<string, string>, q: URLSearchParams) => ({
    ...gscQuery(p, q),
    search: q.get("search") ?? undefined,
  });
  const gsc = "/api/projects/:project/gsc";
  read("GET", `${gsc}/totals`, async ({ params, query }) => gscTotals(db, gscQuery(params, query)));
  read("GET", `${gsc}/over-time`, async ({ params, query }) =>
    gscOverTime(db, { ...gscQuery(params, query), step: query.get("step") ?? undefined }),
  );
  read("GET", `${gsc}/queries`, async ({ params, query }) =>
    gscQueries(db, gscQuery(params, query)),
  );
  read("GET", `${gsc}/query`, async ({ params, query }) =>
    gscQueryPages(stores, {
      ...gscQuery(params, query),
      query: required(query, "query", "running shoes"),
    }),
  );
  read("GET", `${gsc}/pages`, async ({ params, query }) =>
    gscPages(stores, {
      ...gscSearch(params, query),
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${gsc}/page`, async ({ params, query }) =>
    gscPageQueries(stores, { ...gscQuery(params, query), page: required(query, "page", "/blog") }),
  );
  read("GET", `${gsc}/countries`, async ({ params, query }) =>
    gscCountries(db, gscSearch(params, query)),
  );
  read("GET", `${gsc}/devices`, async ({ params, query }) =>
    gscDevices(db, gscSearch(params, query)),
  );
  read("GET", `${gsc}/appearance`, async ({ params, query }) =>
    gscAppearance(db, gscSearch(params, query)),
  );
  read("GET", `${gsc}/branded`, async ({ params, query }) =>
    gscBranded(db, gscSearch(params, query)),
  );
  read("GET", `${gsc}/sitemaps`, async ({ params, query }) =>
    gscSitemaps(db, gscQuery(params, query)),
  );
  read("GET", `${gsc}/inspection`, async ({ params, query }) =>
    gscUrlInspection(db, {
      ...gscQuery(params, query),
      page: query.get("page") ?? undefined,
      status: query.get("status") ?? undefined,
      group: query.get("group") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${gsc}/inspection/summary`, async ({ params, query }) =>
    gscInspectionSummary(db, gscQuery(params, query)),
  );
}
