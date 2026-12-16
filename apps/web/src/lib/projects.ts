import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, type Project } from "./api.ts";

/** GET /api/projects: the projects the signed-in person can see. */
export const projectsQuery = queryOptions({
  queryKey: ["projects"],
  queryFn: (ctx) => api<{ projects: Project[] }>("/projects", { signal: ctx?.signal }),
  staleTime: 60_000,
  refetchOnWindowFocus: true,
});

/** The project list (empty while loading; the routes load it before the shell shows). */
export function useProjects() {
  return useQuery(projectsQuery).data?.projects ?? [];
}

// The project the person last had open in this tab, so screens outside a
// project (the account page) keep its sidebar. Only in memory: a reload
// starts from the first project.
let lastProjectId: string | undefined;

export const rememberProject = (id: string) => {
  lastProjectId = id;
};

/** The project last open in this tab, else the first; undefined with none. */
export function useLastProject(): Project | undefined {
  const projects = useProjects();
  return projects.find((p) => p.id === lastProjectId) ?? projects[0];
}
