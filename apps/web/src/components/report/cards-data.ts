// The shared cards' answers (lib/cards.ts, docs/api.md "Cards"): one
// query each, kept while the next range loads (no jumps), off without params.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import {
  type CardScopeParam,
  type GlanceAnswer,
  type GroupBacklinksAnswer,
  type GroupCardsAnswer,
  type GroupLinksAnswer,
  type PageLinksAnswer,
  type SiteBacklinksAnswer,
  type SiteLinksAnswer,
  scopeParams,
} from "../../lib/cards.ts";

const path = (projectId: string, route: string, params: URLSearchParams) =>
  `/projects/${encodeURIComponent(projectId)}/cards/${route}?${params}`;

/**
 * Quick glance's numbers for a group, a page or the whole website
 * (`cards/glance`; params from cardParams, scope `{ site: true }` for the website).
 */
export function useGlance(projectId: string, params: URLSearchParams | null) {
  return useQuery({
    queryKey: ["cards", projectId, "glance", params?.toString()],
    queryFn: ({ signal }) =>
      api<GlanceAnswer>(path(projectId, "glance", params as URLSearchParams), { signal }),
    enabled: !!params,
    placeholderData: keepPreviousData,
  });
}

/**
 * Internal links to a page, within a group or of the whole website
 * (`cards/links`, scope `{ site: true }`): no range, the site reader's last reads.
 */
export function useLinks<T extends PageLinksAnswer | GroupLinksAnswer | SiteLinksAnswer>(
  projectId: string,
  scope: CardScopeParam | null,
) {
  const params = scope ? new URLSearchParams(scopeParams(scope)) : null;
  return useQuery({
    queryKey: ["cards", projectId, "links", params?.toString()],
    queryFn: ({ signal }) =>
      api<T>(path(projectId, "links", params as URLSearchParams), { signal }),
    enabled: !!params,
  });
}

/** A group's backlinks (`cards/backlinks`, Bing's today). */
export function useGroupBacklinks(projectId: string, groupId: string, on: boolean) {
  const params = new URLSearchParams({ group: groupId });
  return useQuery({
    queryKey: ["cards", projectId, "backlinks", params.toString()],
    queryFn: ({ signal }) =>
      api<GroupBacklinksAnswer>(path(projectId, "backlinks", params), { signal }),
    enabled: on,
  });
}

/** The whole website's backlinks (`cards/backlinks?site=1`, Bing's today). */
export function useSiteBacklinks(projectId: string, on: boolean) {
  const params = new URLSearchParams({ site: "1" });
  return useQuery({
    queryKey: ["cards", projectId, "backlinks", params.toString()],
    queryFn: ({ signal }) =>
      api<SiteBacklinksAnswer>(path(projectId, "backlinks", params), { signal }),
    enabled: on,
  });
}

/** One page of the groups list's cards (`cards/groups`). */
export function useGroupCards(projectId: string, params: URLSearchParams | null) {
  return useQuery({
    queryKey: ["cards", projectId, "groups", params?.toString()],
    queryFn: ({ signal }) =>
      api<GroupCardsAnswer>(path(projectId, "groups", params as URLSearchParams), { signal }),
    enabled: !!params,
    placeholderData: keepPreviousData,
  });
}
