// Client routes, at the root of the address (the API serves index.html for
// every address that is not its own: /api, /mcp, /.well-known, the icons
// and /sign-out). A project is addressed by its slug (a short name
// made from its name when it was made, kept when it is renamed); the routes
// find it in the projects list (GET /api/projects). An unknown slug or section,
// and any address not listed here, shows Not found (routes/not-found.tsx; no
// redirects).
//
//   /                             → the first project's home (a website's Traffic, a GitHub
//                                   project's Overview); with none, /new
//   /p/SLUG/                      → that project's home
//   /p/SLUG/settings              → project settings (name, delete)
//   /p/SLUG/settings/members      → the project's people (add, roles, remove)
//   /p/SLUG/settings/connectors   → the project's connectors (primary, key, remove)
//   /p/SLUG/settings/connectors/new?type=TYPE → add a connector (AdSense: back from Google
//                                   with &adsenseFlow=ID, &adsenseError=1 when it failed)
//   /p/SLUG/settings/connectors/CONNECTOR_ID → one connector: status, key, settings, history copy
//                                   (an ID not in this project: Not found)
//   /p/SLUG/settings/connectors/CONNECTOR_ID/syncs?result=&time=&from=&to=&job=&by=
//                                 → that connector's sync history (filters in the query)
//   /p/SLUG/connectors/CONNECTOR_ID?range=&from=&to=&step=
//                                 → one connector's own data (Umami and GA4: its analytics page; Bing: its Bing page;
//                                   an ad network: its ad revenue page, with &page=KEY and &ads=all)
//   /p/SLUG/groups                → the website's page groups (list, New group)
//   /p/SLUG/groups/GROUP_ID       → one group: its numbers, Edit and its pages (an ID not in
//                                   this project: Not found; GitHub projects: Not found)
//   /p/SLUG/page-report?page=PAGE&range=&from=&to=&step=&compare=
//                                 → one page of the website, every source at once (the
//                                   page as typed or picked: a path or a full address;
//                                   GitHub projects: Not found)
//   /p/SLUG/traffic|search|indexing|revenue?range=&from=&to=&step=&compare=&<filters>
//                                 → a website's section pages (routes/site; GitHub projects: Not found)
//   /p/SLUG/SECTION               → a section (lib/nav.ts)
//
// The account page, in the shell of the project last open (a plain top bar
// when the person has no project):
//
//   /account                      → profile, sign out, password, projects, API keys, MCP connections
//   /p                            → all the person's projects, in their own order (reorder)
//   /components                   → the list of dashboard components (admins only;
//                                   anyone else: Not found)
//   /components/SLUG              → one component with sample data, every state
//                                   (admins only; unknown SLUG: Not found)
//
// Outside the shell:
//
//   /new?from=SLUG                → make a project (admins and managers); Cancel goes back to `from`
//   /new/connector?project=SLUG&type=TYPE → step 2: add a connector, or skip (unknown SLUG: Not found)
//
// and the sign-in screens (routes/auth):
//
//   /approve?…                    → let an AI app read some projects (its signed OAuth query, kept as it came)
//   /sign-in?next=…               → sign in (also an AI app's OAuth sign-in)
//   /setup                        → the first account, while there is none
//   /change-password?next=…       → a new password; forced after a starting password
//
// Screens are added here one at a time as they are designed. Each screen and
// the shell load as their own files when first needed (lazyRouteComponent), so
// the first file stays small; the root starts every matched screen's file at
// once, alongside the routes' data, instead of after it.

import {
  type AnyRoute,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  notFound,
  Outlet,
  redirect,
  rootRouteId,
} from "@tanstack/react-router";
import { type AnalyticsSearch, parseAnalyticsSearch } from "./lib/analytics-search.ts";
import { api, type ConnectorType, type Project } from "./lib/api.ts";
import {
  AD_TYPES,
  type AdsenseReturn,
  asConnectorType,
  connectorsQuery,
  isAnalytics,
  parseAdsenseReturn,
} from "./lib/connectors.ts";
import { parseGithubSearch } from "./lib/github-search.ts";
import { meQuery } from "./lib/me.ts";
import { findSection, GITHUB_SECTION_KEYS, homeSection, SITE_SECTION_KEYS } from "./lib/nav.ts";
import { groupsQuery } from "./lib/page-groups.ts";
import { parsePageReportSearch, timeFrameOf } from "./lib/page-report-search.ts";
import { preloadChartForRoute, preloadConnectorScreen } from "./lib/preload.ts";
import { projectsQuery } from "./lib/projects.ts";
import { queryClient } from "./lib/query.ts";
import { parseSearch, stringifySearch } from "./lib/search-params.ts";
import {
  fitTimeFrame,
  isRecentPreset,
  pacificToday,
  readTimeFrame,
  type TimeFrame,
  withTimeFrame,
} from "./lib/session-range.ts";
import { parseSyncSearch } from "./lib/sync-search.ts";
import { RouteError } from "./routes/error.tsx";

const screen = lazyRouteComponent;
const ProjectShell = screen(() => import("./components/shell/AppShell.tsx"), "ProjectShell");
const AccountRoute = screen(() => import("./routes/account.tsx"), "AccountRoute");
const Approve = screen(() => import("./routes/auth/Approve.tsx"), "Approve");
const ChangePassword = screen(() => import("./routes/auth/ChangePassword.tsx"), "ChangePassword");
const Setup = screen(() => import("./routes/auth/Setup.tsx"), "Setup");
const SignIn = screen(() => import("./routes/auth/SignIn.tsx"), "SignIn");
const ProjectConnectors = screen(() => import("./routes/connectors/list.tsx"), "ProjectConnectors");
const SettingsAddConnector = screen(
  () => import("./routes/connectors/settings-add.tsx"),
  "SettingsAddConnector",
);
const ConnectorPage = screen(() => import("./routes/connectors/detail.tsx"), "ConnectorPage");
const SyncHistory = screen(() => import("./routes/connectors/syncs.tsx"), "SyncHistory");
const ConnectorSetup = screen(() => import("./routes/connectors/setup.tsx"), "ConnectorSetup");
const NewProject = screen(() => import("./routes/new-project.tsx"), "NewProject");
const NotFound = screen(() => import("./routes/not-found.tsx"), "NotFound");
const ProjectsRoute = screen(() => import("./routes/projects.tsx"), "ProjectsRoute");
const ProjectMembers = screen(() => import("./routes/project-members.tsx"), "ProjectMembers");
const ProjectSettings = screen(() => import("./routes/project-settings.tsx"), "ProjectSettings");
const SectionPlaceholder = screen(() => import("./routes/section.tsx"), "SectionPlaceholder");
const ComponentsRoute = screen(() => import("./routes/components/page.tsx"), "ComponentsRoute");
const ComponentRoute = screen(() => import("./routes/components/detail.tsx"), "ComponentRoute");
const ConnectorData = screen(() => import("./routes/connector-data.tsx"), "ConnectorData");
const GroupsList = screen(() => import("./routes/groups/list.tsx"), "GroupsList");
const GroupPage = screen(() => import("./routes/groups/group.tsx"), "GroupPage");
const PageReport = screen(() => import("./routes/page-report/page.tsx"), "PageReportRoute");
const SITE_SCREENS: Record<string, ReturnType<typeof screen>> = {
  traffic: screen(() => import("./routes/site/traffic.tsx"), "TrafficPage"),
  search: screen(() => import("./routes/site/search.tsx"), "SearchPage"),
  indexing: screen(() => import("./routes/site/indexing.tsx"), "IndexingPage"),
  revenue: screen(() => import("./routes/site/revenue.tsx"), "RevenuePage"),
};
const GITHUB_SCREENS: Record<string, ReturnType<typeof screen>> = {
  overview: screen(() => import("./routes/github/overview.tsx"), "GithubOverviewPage"),
  reach: screen(() => import("./routes/github/reach.tsx"), "GithubReachPage"),
  activity: screen(() => import("./routes/github/activity.tsx"), "GithubActivityPage"),
  actions: screen(() => import("./routes/github/actions.tsx"), "GithubActionsPage"),
};

/** Not found, shown by the root route (outside every shell; it picks its own). */
const notFoundHere = () => notFound({ routeId: rootRouteId });

// Never block navigation on a background project-list refresh: return cached
// projects immediately and refresh in the background if stale.
const loadProjects = async () => {
  const cached = queryClient.getQueryData(projectsQuery.queryKey);
  if (cached) {
    const state = queryClient.getQueryState(projectsQuery.queryKey);
    if (!state || Date.now() - state.dataUpdatedAt > 60_000)
      void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
    return cached.projects;
  }
  return (await queryClient.ensureQueryData(projectsQuery)).projects;
};

const rootRoute = createRootRoute({
  component: Outlet,
  errorComponent: RouteError,
  notFoundComponent: NotFound,
  // Start loading every matched screen's file (and chart chunk for chart screens)
  // now, alongside the data the routes below wait for.
  beforeLoad: ({ matches }) => {
    const routes = router.routesById as Record<string, AnyRoute>;
    for (const match of matches) {
      void routes[match.routeId]?.options.component?.preload?.();
      preloadChartForRoute(match.routeId);
    }
  },
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: async () => {
    const [first] = await loadProjects();
    if (first) {
      throw redirect({
        to: "/p/$slug/$section",
        params: { slug: first.slug, section: homeSection(first.type) },
        replace: true,
      });
    }
    throw redirect({ to: "/new", replace: true });
  },
});

const newProjectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/new",
  validateSearch: (search: Record<string, unknown>): { from?: string } => ({
    from: typeof search.from === "string" ? search.from : undefined,
  }),
  beforeLoad: async () => {
    await Promise.all([loadProjects(), queryClient.ensureQueryData(meQuery)]);
  },
  component: NewProject,
});

// Step 2 after Create project. An unknown project is Not found.
const connectorSetupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/new/connector",
  validateSearch: (
    search: Record<string, unknown>,
  ): { project: string; type?: ConnectorType } & AdsenseReturn => ({
    project: typeof search.project === "string" ? search.project : "",
    type: asConnectorType(search.type),
    ...parseAdsenseReturn(search),
  }),
  beforeLoad: async ({ search }) => {
    const [projects] = await Promise.all([loadProjects(), queryClient.ensureQueryData(meQuery)]);
    if (!projects.some((p) => p.slug === search.project)) throw notFoundHere();
  },
  component: ConnectorSetup,
});

const accountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/account",
  beforeLoad: async () => {
    await Promise.all([loadProjects(), queryClient.ensureQueryData(meQuery)]);
  },
  component: AccountRoute,
});

const projectsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/p",
  beforeLoad: async () => {
    await Promise.all([loadProjects(), queryClient.ensureQueryData(meQuery)]);
  },
  component: ProjectsRoute,
});

// The components gallery: admins only. Anyone else sees Not found, never a redirect.
const componentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/components",
  beforeLoad: async () => {
    const [, me] = await Promise.all([loadProjects(), queryClient.fetchQuery(meQuery)]);
    if (!me.isAdmin) throw notFoundHere();
  },
  component: ComponentsRoute,
});

// One component's page. The list of slugs is tiny and has no component code.
const componentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/components/$component",
  beforeLoad: async ({ params }) => {
    const [, me, { findComponent }] = await Promise.all([
      loadProjects(),
      queryClient.fetchQuery(meQuery),
      import("./routes/components/registry.ts"),
    ]);
    if (!me.isAdmin || !findComponent(params.component)) throw notFoundHere();
  },
  component: ComponentRoute,
});

const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/p/$slug",
  beforeLoad: async ({ params }) => {
    let project = (await loadProjects()).find((p) => p.slug === params.slug);
    // A cached list may miss a project created in another tab: ask once more before 404.
    if (!project) {
      const fresh = (await queryClient.fetchQuery({ ...projectsQuery, staleTime: 0 })).projects;
      project = fresh.find((p) => p.slug === params.slug);
    }
    // Not one of this person's projects.
    if (!project) throw notFoundHere();
    return { project };
  },
  component: ProjectShell,
});

const projectIndexRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/",
  beforeLoad: ({ params, context }) => {
    throw redirect({
      to: "/p/$slug/$section",
      params: { slug: params.slug, section: homeSection(context.project.type) },
      replace: true,
    });
  },
});

// A fixed path, so it wins over $section; links to section "settings" land here.
const settingsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "settings",
  component: ProjectSettings,
});

const membersRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "settings/members",
  component: ProjectMembers,
});

// Back from AdSense's "Sign in with Google" for a key change: its keys in the query.
const connectorsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "settings/connectors",
  validateSearch: parseAdsenseReturn,
  component: ProjectConnectors,
});

const addConnectorRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "settings/connectors/new",
  validateSearch: (search: Record<string, unknown>): { type?: ConnectorType } & AdsenseReturn => ({
    type: asConnectorType(search.type),
    ...parseAdsenseReturn(search),
  }),
  component: SettingsAddConnector,
});

/** The connector, or Not found when the project doesn't use it. */
async function connectorInProject(project: Project, connectorId: string) {
  const query = connectorsQuery(project.id);
  // Check the project's already-loaded connector summaries first for 0ms transitions,
  // while kicking off the full connectors list prefetch in the background.
  const known = project.connectors?.find((c) => c.id === connectorId);
  if (known) {
    void queryClient.prefetchQuery(query);
    return known;
  }
  const find = (data: { connectors: { id: string; type: ConnectorType }[] }) =>
    data.connectors.find((c) => c.id === connectorId);
  // A cached list may miss a connector added in another tab: ask once more.
  const cached = find(await queryClient.ensureQueryData(query));
  if (cached) return cached;
  const fresh = find(await queryClient.fetchQuery({ ...query, staleTime: 0 }));
  if (!fresh) throw notFoundHere();
  return fresh;
}

// The time frame kept for the tab's session (lib/session-range.ts): the last
// history move, so Back and Forward show an entry as it was, never the saved
// choice. Set before the router loads the new entry: this listener is added
// when this file loads, before the router's own.
let lastMove: string | undefined;

/** The pages with a range and Compare. */
const TIMED: ReadonlySet<ConnectorType> = new Set([
  "pragnatics",
  "umami",
  "ga4",
  "bing",
  "gsc",
  ...AD_TYPES,
]);

const AD_ROUTE_TYPES: ReadonlySet<ConnectorType> = new Set(AD_TYPES);

/**
 * This Bing, Search Console or ad connector's newest day (for the search type),
 * for Today and Yesterday on a page days behind. Null when it can't be asked.
 */
async function newestDay(
  projectId: string,
  type: "bing" | "gsc" | "ads",
  search: AnalyticsSearch,
  connectorId?: string,
) {
  const q = new URLSearchParams({ range: "last_7_days" });
  if (type === "gsc" && search.type) q.set("type", search.type);
  // This connector's own newest day: a project can have several of each.
  if (connectorId && (type !== "ads" || search.ads !== "all")) q.set("connector", connectorId);
  try {
    const answer = await queryClient.fetchQuery({
      queryKey: [type, projectId, "newest-day", q.toString()],
      queryFn: () =>
        api<{ meta: { newestDay: string | null } }>(
          `/projects/${encodeURIComponent(projectId)}/${type}/totals?${q}`,
        ),
      staleTime: 5 * 60_000,
    });
    return answer.meta.newestDay;
  } catch {
    return null;
  }
}

/**
 * The saved time frame as this page can show it: Today and Yesterday on Bing
 * and the ad networks, and on Search Console unless its newest day is today,
 * are its newest day.
 */
async function fitFor(
  saved: TimeFrame,
  projectId: string,
  type: ConnectorType,
  search: AnalyticsSearch,
  connectorId: string,
): Promise<TimeFrame> {
  if (!isRecentPreset(saved)) return saved;
  if (AD_ROUTE_TYPES.has(type)) {
    const newest = await newestDay(projectId, "ads", search, connectorId);
    return fitTimeFrame(saved, { offersRecent: false, newestDay: newest });
  }
  if (type !== "bing" && type !== "gsc") return saved;
  const newest = await newestDay(projectId, type, search, connectorId);
  const offersRecent = type === "gsc" && newest === pacificToday();
  return fitTimeFrame(saved, { offersRecent, newestDay: newest });
}

// After "new", so that fixed path wins. A connector the project doesn't use is Not found.
const connectorRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "settings/connectors/$connectorId",
  validateSearch: parseAdsenseReturn,
  beforeLoad: async ({ params, context }) => {
    await connectorInProject(context.project, params.connectorId);
  },
  component: ConnectorPage,
});

// Its filters live in the query, so back, forward and a copied link keep them.
const syncHistoryRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "settings/connectors/$connectorId/syncs",
  validateSearch: parseSyncSearch,
  beforeLoad: async ({ params, context }) => {
    await connectorInProject(context.project, params.connectorId);
  },
  component: SyncHistory,
});

// A connector's own data. One segment more than $section, so they never clash.
// A website analytics connector's range and chart step live in the query.
// Entered without a range or Compare in its address (a sidebar link, another
// project, a reload), it takes the tab's saved time frame, written into the
// address in place; not on Back or Forward, not for a change on the page
// itself, and never over an address's own time frame.
const connectorDataRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "connectors/$connectorId",
  validateSearch: parseAnalyticsSearch,
  beforeLoad: async ({ params, context, search, location, cause }) => {
    const connector = await connectorInProject(context.project, params.connectorId);
    // Preload the exact inner connector screen and chart bundle (on hover too!).
    preloadConnectorScreen(connector.type);
    if (cause === "preload" || !TIMED.has(connector.type)) return;
    if (lastMove === "BACK" || lastMove === "FORWARD" || lastMove === "GO") return;
    if (router.state.resolvedLocation?.pathname === location.pathname) return;
    const saved = readTimeFrame();
    if (!withTimeFrame(search, location.searchStr, saved)) return;
    const frame = await fitFor(saved, context.project.id, connector.type, search, connector.id);
    const next = withTimeFrame(search, location.searchStr, frame);
    if (next)
      throw redirect({
        to: "/p/$slug/connectors/$connectorId",
        params,
        search: next,
        replace: true,
      });
  },
  component: ConnectorData,
});

/**
 * The Source menu's choices other than the default (the project's analytics
 * tools but the primary, as `connector:ID`): the saved Source a page may take.
 */
const sourceIds = (project: Project) =>
  (project.connectors ?? [])
    .filter((c) => isAnalytics(c.type) && !c.primary)
    .map((c) => `connector:${c.id}`);

// Page groups: websites only. Fixed paths, so they win over $section.
// The list's range and Compare live in the query, and it takes the tab's
// saved time frame as a group's page does.
const groupsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "groups",
  validateSearch: parseAnalyticsSearch,
  beforeLoad: ({ context, search, location, cause }) => {
    if (context.project.type !== "website") throw notFoundHere();
    void queryClient.prefetchQuery(groupsQuery(context.project.id));
    if (cause === "preload") return;
    if (lastMove === "BACK" || lastMove === "FORWARD" || lastMove === "GO") return;
    if (router.state.resolvedLocation?.pathname === location.pathname) return;
    const next = withTimeFrame(search, location.searchStr, readTimeFrame(), {
      sources: sourceIds(context.project),
    });
    if (next)
      throw redirect({
        to: "/p/$slug/groups",
        params: { slug: context.project.slug },
        search: next,
        replace: true,
      });
  },
  component: GroupsList,
});

// A group of this project, or Not found (a cached list may miss one made in
// another tab: ask once more).
// Its range, Compare, chart step and filters live in the query, as on a
// connector's page, and it takes the tab's saved time frame the same way.
const groupRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "groups/$groupId",
  validateSearch: parseAnalyticsSearch,
  beforeLoad: async ({ params, context, search, location, cause }) => {
    if (context.project.type !== "website") throw notFoundHere();
    const query = groupsQuery(context.project.id);
    const has = (a: { groups: { id: string }[] }) => a.groups.some((g) => g.id === params.groupId);
    if (
      !has(await queryClient.ensureQueryData(query)) &&
      !has(await queryClient.fetchQuery({ ...query, staleTime: 0 }))
    )
      throw notFoundHere();
    if (cause === "preload") return;
    if (lastMove === "BACK" || lastMove === "FORWARD" || lastMove === "GO") return;
    if (router.state.resolvedLocation?.pathname === location.pathname) return;
    const next = withTimeFrame(search, location.searchStr, readTimeFrame(), {
      sources: sourceIds(context.project),
    });
    if (next)
      throw redirect({ to: "/p/$slug/groups/$groupId", params, search: next, replace: true });
  },
  component: GroupPage,
});

// One page, every source (websites only). A fixed path, so it wins over
// $section. The page and the time frame live in the query; entered without
// a time frame it takes the tab's saved one, as a group's page does.
const pageReportRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "page-report",
  validateSearch: parsePageReportSearch,
  beforeLoad: ({ params, context, search, location, cause }) => {
    if (context.project.type !== "website") throw notFoundHere();
    if (cause === "preload") return;
    if (lastMove === "BACK" || lastMove === "FORWARD" || lastMove === "GO") return;
    if (router.state.resolvedLocation?.pathname === location.pathname) return;
    const next = withTimeFrame(timeFrameOf(search), location.searchStr, readTimeFrame(), {
      sources: sourceIds(context.project),
    });
    if (next)
      throw redirect({
        to: "/p/$slug/page-report",
        params,
        search: { ...next, page: search.page },
        replace: true,
      });
  },
  component: PageReport,
});

// A website's section pages (lib/nav.ts SITE_SECTIONS): fixed paths, so they
// win over $section. Their range, Compare, chart step and filters live in the
// query, and they take the tab's saved time frame as a group's page does.
const siteSectionRoutes = SITE_SECTION_KEYS.map((key) =>
  createRoute({
    getParentRoute: () => projectRoute,
    path: key,
    validateSearch: parseAnalyticsSearch,
    beforeLoad: ({ context, search, location, cause }) => {
      if (context.project.type !== "website") throw notFoundHere();
      if (cause === "preload") return;
      if (lastMove === "BACK" || lastMove === "FORWARD" || lastMove === "GO") return;
      if (router.state.resolvedLocation?.pathname === location.pathname) return;
      // Only Traffic has the Source menu among the section pages.
      const next = withTimeFrame(search, location.searchStr, readTimeFrame(), {
        sources: key === "traffic" ? sourceIds(context.project) : [],
      });
      if (next)
        throw redirect({
          to: location.pathname,
          search: next,
          replace: true,
        });
    },
    component: SITE_SCREENS[key],
  }),
);

// A GitHub project's section pages (lib/nav.ts GITHUB_SECTIONS): fixed paths,
// so they win over $section. Their range (UTC days), repo and issue state live
// in the query (lib/github-search.ts). A website's old /overview (bookmarks,
// sign-in `next=`) opens its home section with the address's own query, read
// as it came (the GitHub rules would drop a website's range and filters).
const githubSectionRoutes = GITHUB_SECTION_KEYS.map((key) =>
  createRoute({
    getParentRoute: () => projectRoute,
    path: key,
    validateSearch: parseGithubSearch,
    beforeLoad: ({ context, location }) => {
      if (key === "overview" && context.project.type === "website")
        throw redirect({
          to: "/p/$slug/$section",
          params: { slug: context.project.slug, section: homeSection(context.project.type) },
          search: parseSearch(location.searchStr) as never,
          replace: true,
        });
      if (context.project.type !== "github") throw notFoundHere();
    },
    component: GITHUB_SCREENS[key],
  }),
);

const sectionRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "$section",
  beforeLoad: ({ params, context, search }) => {
    // A website's old Overview (bookmarks, sign-in `next=`) opens its home
    // section, keeping the address's range and filters.
    if (params.section === "overview" && context.project.type === "website")
      throw redirect({
        to: "/p/$slug/$section",
        params: { slug: context.project.slug, section: homeSection(context.project.type) },
        search,
        replace: true,
      });
    if (!findSection(context.project.type, params.section)) throw notFoundHere();
  },
  component: SectionPlaceholder,
});

// The sign-in screens. Extra query keys (an AI app's signed OAuth query) are kept as they are.
const authRoutes = [
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/sign-in",
    validateSearch: (search: Record<string, unknown>): { next?: string } => ({
      ...search,
      next: typeof search.next === "string" ? search.next : undefined,
    }),
    component: SignIn,
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/setup", component: Setup }),
  // The screen reads the query as it came (rawSearch), never the router's copy.
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/approve",
    validateSearch: (search: Record<string, unknown>) => search,
    component: Approve,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/change-password",
    validateSearch: (search: Record<string, unknown>): { next?: string } => ({
      next: typeof search.next === "string" ? search.next : undefined,
    }),
    component: ChangePassword,
  }),
];

const routeTree = rootRoute.addChildren([
  indexRoute,
  newProjectRoute,
  connectorSetupRoute,
  accountRoute,
  projectsRoute,
  componentsRoute,
  componentRoute,
  ...authRoutes,
  projectRoute.addChildren([
    projectIndexRoute,
    settingsRoute,
    membersRoute,
    connectorsRoute,
    addConnectorRoute,
    connectorRoute,
    syncHistoryRoute,
    connectorDataRoute,
    groupsRoute,
    groupRoute,
    pageReportRoute,
    ...siteSectionRoutes,
    ...githubSectionRoutes,
    sectionRoute,
  ]),
]);

export const router = createRouter({
  routeTree,
  // Every unknown address goes to the root's Not found, never a screen's.
  notFoundMode: "root",
  // Hovering or focusing a link loads that screen's file and data first.
  defaultPreload: "intent",
  // The router's own query format, but a list is the key repeated
  // (?country=US&country=IN), so filter links stay readable.
  parseSearch,
  stringifySearch,
});

router.history.subscribe(({ action }) => {
  lastMove = action.type;
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
