// Website analytics routes: overview, over time, top lists, detail and events, plus the version, updates and capabilities.

import {
  type Breakdown,
  capabilities,
  detail,
  eventProperties,
  keyEvents,
  overTime,
  overview,
  parseFilter,
  projectUpdates,
  type Step,
  top,
} from "@pragnatics/stats";
import type { ApiContext } from "./context.ts";
import { BadRequest } from "./routes.ts";

export function addStatsRoutes(apiCtx: ApiContext) {
  const {
    read,
    stores,
    statsQuery,
    project,
    metricFiltersOf,
    num,
    route,
    version,
    inflightUpdates,
  } = apiCtx;
  // Stats questions.
  read("GET", "/api/projects/:project/stats/overview", async ({ params, query }) =>
    overview(stores, statsQuery(project(params), query)),
  );
  read("GET", "/api/projects/:project/stats/over-time", async ({ params, query }) =>
    overTime(stores, {
      ...statsQuery(project(params), query),
      step: (query.get("step") as Step | null) ?? undefined,
    }),
  );
  read("GET", "/api/projects/:project/stats/top", async ({ params, query }) => {
    const by = query.get("by");
    if (!by) throw new BadRequest("Send by, for example by=page");
    const having = metricFiltersOf(query, "having");
    return top(stores, {
      ...statsQuery(project(params), query),
      by: by as Breakdown,
      key: query.get("key") ?? undefined,
      limit: num(query, "limit"),
      offset: num(query, "offset"),
      search: query.get("search") ?? undefined,
      sort: query.get("sort") ?? undefined,
      dir: (query.get("dir") as "asc" | "desc" | null) ?? undefined,
      ...(having.length ? { having } : {}),
    });
  });
  read("GET", "/api/projects/:project/stats/detail", async ({ params, query }) => {
    const item = query.get("item");
    if (!item) throw new BadRequest("Send item, for example item=page^=/blog");
    return detail(stores, {
      ...statsQuery(project(params), query),
      item: parseFilter(item),
      limit: num(query, "limit"),
    });
  });
  read("GET", "/api/projects/:project/stats/event-properties", async ({ params, query }) => {
    const event = query.get("event");
    if (!event) throw new BadRequest("Send event, the event name");
    return eventProperties(stores, { ...statsQuery(project(params), query), event });
  });
  read("GET", "/api/projects/:project/stats/key-events", async ({ params, query }) =>
    keyEvents(stores, {
      ...statsQuery(project(params), query),
      limit: num(query, "limit"),
      offset: num(query, "offset"),
    }),
  );
  // The running build, for pages outside a project (any signed-in caller).
  route("GET", "/api/version", async () => ({ version }));
  // Whether the project's data changed, asked about once a minute by open pages,
  // with the running build so a page can offer to reload after a deploy.
  read("GET", "/api/projects/:project/updates", async ({ params }) => {
    const id = project(params);
    const running = inflightUpdates.get(id);
    if (running) return running;
    const task = projectUpdates(stores, id).then((u) => ({ version, ...u }));
    inflightUpdates.set(id, task);
    try {
      return await task;
    } finally {
      if (inflightUpdates.get(id) === task) inflightUpdates.delete(id);
    }
  });
  // What each website analytics connector can show.
  read("GET", "/api/projects/:project/capabilities", async ({ params }) =>
    capabilities(stores, project(params)),
  );
}
