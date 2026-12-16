import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, changePassword, type Me } from "./api.ts";
import { projectsQuery } from "./projects.ts";

/** GET /api/me: who is signed in. Refreshed like the project list (on focus
 * after the default 60 seconds), so a new admin role shows without a reload.
 * Still on a starting password: the browser goes to the change-password screen. */
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async (ctx) => {
    const me = await api<Me>("/me", { signal: ctx?.signal });
    if (me.mustChangePassword) changePassword();
    return me;
  },
  staleTime: 60_000,
  refetchOnWindowFocus: true,
});

/**
 * Whether the signed-in person can make projects: an admin, or a manager in at
 * least one project (the API's rule for POST /api/projects). Undefined while
 * loading.
 */
export function useCanCreateProject(): boolean | undefined {
  const me = useQuery(meQuery);
  const projects = useQuery(projectsQuery);
  if (me.data?.isAdmin) return true;
  if (!me.data || !projects.data) return undefined;
  return projects.data.projects.some((p) => p.role === "manager");
}
