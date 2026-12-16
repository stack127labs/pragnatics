// Keeps a project's pages up to date without a reload (lib/updates.ts): asks
// the server about once a minute while the tab is visible whether the data
// changed, and refetches the project's queries only when it did. The queries
// keep their keys, so the numbers change in place and nothing flashes.
// Outside a project it asks only for the server's version, every 5 minutes.
// Returns the server's version, for the New version line.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { Project } from "../lib/api.ts";
import {
  changedQueryPrefixes,
  dayKey,
  isProjectQuery,
  noteKey,
  type UpdatesAnswer,
  updatesQuery,
  versionQuery,
  watchKey,
} from "../lib/updates.ts";

/**
 * The last key and answer seen per project, kept for the whole visit (outside
 * React, so a shell that remounts on another page doesn't lose it): a change
 * seen on any page, or while the person was in another project, still refetches.
 */
const seen = new Map<string, string>();
const seenAnswer = new Map<string, { answer: UpdatesAnswer; day: string }>();

export function useLiveData(project: Project | null): string | null | undefined {
  const queryClient = useQueryClient();
  const updates = useQuery({ ...updatesQuery(project?.id ?? ""), enabled: !!project });
  const version = useQuery({ ...versionQuery, enabled: !project });

  const answer = updates.data;
  const at = updates.dataUpdatedAt;
  useEffect(() => {
    if (!project || !answer || answer.projectId !== project.id) return;
    const now = at || Date.now();
    const day = dayKey(project.timeZone, now);
    const key = watchKey(answer, { timeZone: project.timeZone, now });
    const prev = seenAnswer.get(project.id);
    seenAnswer.set(project.id, { answer, day });
    if (noteKey(seen, project.id, key)) {
      const prefixes = changedQueryPrefixes(prev?.answer, answer, prev?.day !== day);
      // Scope invalidation to the connectors/areas that actually changed so
      // untouched dashboard sections stay warm in cache.
      void queryClient.invalidateQueries({
        predicate: (q) => {
          if (!prefixes)
            return q.queryKey[0] === "projects" || isProjectQuery(q.queryKey, project.id);
          return (
            isProjectQuery(q.queryKey, project.id) &&
            typeof q.queryKey[0] === "string" &&
            prefixes.has(q.queryKey[0])
          );
        },
      });
    }
  }, [answer, at, project, queryClient]);

  return project ? answer?.version : version.data?.version;
}
