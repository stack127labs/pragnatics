// Routes for the page report, the dashboard cards and the project's sitemaps.

import { projectPageRules } from "@pragnatics/db";
import {
  type CardScope,
  compareParam,
  glance,
  groupBacklinks,
  groupCards,
  groupLinks,
  groupNumbers,
  type Preset,
  pageLinks,
  pageReport,
  pageSuggestions,
  projectSitemaps,
  resolvePageInput,
  SITE_HEALTH_PARTS,
  type SiteHealthPart,
  siteBacklinks,
  siteHealth,
  siteLinks,
} from "@pragnatics/stats";
import type { ApiContext } from "./context.ts";
import { BadRequest } from "./routes.ts";

export function addReportRoutes(apiCtx: ApiContext) {
  const { read, stores, project, num, required, db, pageCheck } = apiCtx;
  // The page report: one page's facts from every source, suggestions for its search box,
  // and a live check of the page (docs/api.md, "Page report").
  read("GET", "/api/projects/:project/page-report/suggest", async ({ params, query }) =>
    pageSuggestions(stores, {
      projectId: project(params),
      q: query.get("q") ?? "",
      limit: num(query, "limit"),
    }),
  );
  read("GET", "/api/projects/:project/page-report", async ({ params, query }) =>
    pageReport(stores, {
      projectId: project(params),
      url: required(query, "url", "https://example.com/blog"),
    }),
  );
  read("POST", "/api/projects/:project/page-report/check", async ({ params, body }) => {
    const b = await body();
    if (Object.keys(b).some((k) => k !== "url"))
      throw new BadRequest('Send only "url": the page to check');
    const rules = await projectPageRules(db, project(params));
    return pageCheck({ id: project(params), hostnames: rules.hostnames }, b.url);
  });
  // Cards shared by the group page, the page report and the website's section
  // pages (docs/api.md, "Cards"): `group=ID or name`, `page=KEY` (a page
  // key or an address) or `site=1` (the whole website), only one of them.
  const cardScope = async (p: Record<string, string>, q: URLSearchParams): Promise<CardScope> => {
    const group = q.get("group");
    const page = q.get("page");
    const site = q.get("site");
    if (site !== null && site !== "1") throw new BadRequest("site takes only 1");
    if ([group, page, site].filter(Boolean).length > 1)
      throw new BadRequest(
        site ? "Send site=1, group or page, only one" : "Send group or page, not both",
      );
    if (site) return { site: true };
    if (group) return { group };
    if (!page)
      throw new BadRequest(
        "Send group (an ID or name), page (a page key or address) or site=1 (the whole website)",
      );
    const rules = await projectPageRules(db, project(p));
    const resolved = resolvePageInput(rules, page);
    if (!resolved.pageKey || !resolved.onSite)
      throw new BadRequest(resolved.reason ?? "That page isn't on this project's site");
    return { page: resolved.pageKey };
  };
  const cardQuery = (p: Record<string, string>, q: URLSearchParams) => ({
    projectId: project(p),
    range: (q.get("range") as Preset | null) ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    // The analytics tool the numbers come from (`connector:ID`, an ID or a name); default the primary.
    source: q.get("source") || undefined,
    ...compareParam(q.get("compare")),
  });
  read("GET", "/api/projects/:project/cards/glance", async ({ params, query }) =>
    glance(stores, { ...cardQuery(params, query), scope: await cardScope(params, query) }),
  );
  read("GET", "/api/projects/:project/cards/links", async ({ params, query }) => {
    const scope = await cardScope(params, query);
    return "group" in scope
      ? groupLinks(db, { projectId: project(params), group: scope.group })
      : "page" in scope
        ? pageLinks(db, { projectId: project(params), page: scope.page })
        : siteLinks(db, { projectId: project(params) });
  });
  read("GET", "/api/projects/:project/cards/backlinks", async ({ params, query }) => {
    const scope = await cardScope(params, query);
    if ("page" in scope)
      throw new BadRequest("A page's backlinks are in the page report (backlinks)");
    return "group" in scope
      ? groupBacklinks(db, { projectId: project(params), group: scope.group })
      : siteBacklinks(db, { projectId: project(params) });
  });
  // The website's Crawling and index page: every sitemap page's index and site check.
  read("GET", "/api/projects/:project/cards/indexing", async ({ params, query }) => {
    if (!("site" in (await cardScope(params, query))))
      throw new BadRequest("Crawling and index is for the whole website: send site=1");
    const part = query.get("part");
    if (part !== null && !(SITE_HEALTH_PARTS as readonly string[]).includes(part))
      throw new BadRequest(`Unknown part "${part}": use one of ${SITE_HEALTH_PARTS.join(", ")}`);
    const from = query.get("from");
    return siteHealth(stores, project(params), {
      ...(part ? { part: part as SiteHealthPart } : {}),
      range: from
        ? { from, to: query.get("to") ?? from }
        : ((query.get("range") as Preset | null) ?? undefined),
      limit: num(query, "limit"),
      offset: num(query, "offset"),
    });
  });
  read("GET", "/api/projects/:project/cards/groups", async ({ params, query }) => {
    // Page counts as the groups list counts them, from the same Source as the
    // cards' visitors; run in parallel with groupCards and skip unused 30d pageviews.
    const projectId = project(params);
    const source =
      query
        .get("source")
        ?.trim()
        .replace(/^connector:/, "") || undefined;
    const [counted, cards] = await Promise.all([
      groupNumbers(stores, projectId, source, undefined, { skipPageviews: true }).catch(() => null),
      groupCards(stores, {
        ...cardQuery(params, query),
        limit: num(query, "limit"),
        offset: num(query, "offset"),
      }),
    ]);
    if (counted?.numbers) {
      for (const g of cards.groups) {
        const n = counted.numbers.get(g.id);
        if (n !== undefined) g.pages = n.pages;
      }
    }
    return cards;
  });
  // Sitemaps of the project's Bing and Search Console connectors side by side.
  read("GET", "/api/projects/:project/sitemaps", async ({ params, query }) =>
    projectSitemaps(db, {
      projectId: project(params),
      connector: query.get("connector") ?? undefined,
    }),
  );
}
