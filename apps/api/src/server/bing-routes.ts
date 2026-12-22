// Bing Webmaster Tools routes.

import {
  type BingQuery,
  bingBacklinks,
  bingCrawl,
  bingCrawlPages,
  bingIssues,
  bingPage,
  bingPages,
  bingPositions,
  bingSitemaps,
  bingTerm,
  bingTerms,
  bingTotals,
  type Compare,
  type Preset,
} from "@pragnatics/stats";
import type { ApiContext } from "./context.ts";

export function addBingRoutes(apiCtx: ApiContext) {
  const { project, filtersOf, num, read, db, required } = apiCtx;
  // Bing Webmaster Tools, from Pragnatics' own copy.
  // Presets end at Bing's newest day (stats/src/range.ts, delayedRange).
  const bingQuery = (p: Record<string, string>, q: URLSearchParams): BingQuery => ({
    projectId: project(p),
    // The project's Bing connector to read, when it has several (one per site).
    connector: q.get("connector") ?? undefined,
    range: (q.get("range") as Preset | null) ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    compare: (q.get("compare") as Compare | null) ?? undefined,
    filters: filtersOf(q),
    limit: num(q, "limit"),
    offset: num(q, "offset"),
  });
  const bing = "/api/projects/:project/bing";
  read("GET", `${bing}/totals`, async ({ params, query }) =>
    bingTotals(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/terms`, async ({ params, query }) =>
    bingTerms(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/term`, async ({ params, query }) =>
    bingTerm(db, { ...bingQuery(params, query), term: required(query, "term", "running shoes") }),
  );
  read("GET", `${bing}/pages`, async ({ params, query }) =>
    bingPages(db, {
      ...bingQuery(params, query),
      search: query.get("search") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${bing}/page`, async ({ params, query }) =>
    bingPage(db, { ...bingQuery(params, query), page: required(query, "page", "/blog") }),
  );
  read("GET", `${bing}/positions`, async ({ params, query }) =>
    bingPositions(db, {
      ...bingQuery(params, query),
      page: required(query, "page", "/blog"),
      term: required(query, "term", "running shoes"),
    }),
  );
  // The Crawl tab: presets end at Bing's newest crawl day.
  read("GET", `${bing}/crawl`, async ({ params, query }) =>
    bingCrawl(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/crawl/pages`, async ({ params, query }) =>
    bingCrawlPages(db, {
      ...bingQuery(params, query),
      search: query.get("search") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
    }),
  );
  read("GET", `${bing}/sitemaps`, async ({ params, query }) =>
    bingSitemaps(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/issues`, async ({ params, query }) =>
    bingIssues(db, bingQuery(params, query)),
  );
  read("GET", `${bing}/backlinks`, async ({ params, query }) =>
    bingBacklinks(db, { ...bingQuery(params, query), page: query.get("page") ?? undefined }),
  );
}
