// Parts both Page groups screens use: who may change groups.

import { useQuery } from "@tanstack/react-query";
import type { Project } from "../../lib/api.ts";
import { meQuery } from "../../lib/me.ts";

/**
 * Whether the signed-in person can change this project's groups: admins and
 * the project's managers (the API's write rule). Viewers see everything read-only.
 */
export function useCanEdit(project: Project): boolean {
  const me = useQuery(meQuery).data;
  return me?.isAdmin === true || project.role === "admin" || project.role === "manager";
}
