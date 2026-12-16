// New data without a reload. While a page is visible it asks the server about
// once a minute whether the project's data changed (GET /api/projects/ID/
// updates, docs/api.md "Updates: did the data change?"), and only then
// refetches what the page shows. The refetch keeps the same query keys, so the
// numbers change in place: no blank, no skeleton, open menus stay open.
//
// - Nothing is asked while the tab is hidden (TanStack Query's interval skips
//   hidden tabs); it asks once as soon as the tab is visible again.
// - Every page watches the project's `stamp`, which moves when anything in the
//   project changes (any connector's data or settings, the project itself).
//   A change refetches the open page and marks the project's other cached
//   queries stale, so they refetch when their page opens. The last key seen is
//   kept per project for the whole visit (not per page), so moving between
//   pages or projects never loses a change: coming back to a project whose
//   stamp moved while you were away refetches too.
// - The day rolling over (midnight in the project's time zone, or in the
//   zones Bing and Search Console count in) counts as a change too, so
//   presets such as Today and Last 30 days move to the new day.
// - After a deploy the server's `version` differs from the page's own build
//   (`__PRAGNATICS_BUILD__`, apps/web/vite.config.ts): the shell offers a reload
//   (components/shell/NewVersion.tsx).
//
// The pure helpers are here so they can be tested without React; the hook is
// hooks/use-live-data.ts.

import { queryOptions } from "@tanstack/react-query";
import { api } from "./api.ts";
import { todayIn } from "./date-range.ts";

/** GET /api/projects/ID/updates (the fields this app uses). */
export interface UpdatesAnswer {
  projectId: string;
  /** Changes whenever anything in the answer changes. */
  stamp: string;
  connectors: { id: string; type: string; changedAt: string | null }[];
  siteReadAt: string | null;
  /** The running build. */
  version: string;
}

/** How often an open page asks: about once a minute. */
export const UPDATES_EVERY = 60_000;
/** Pages outside a project ask only for the version, less often. */
export const VERSION_EVERY = 5 * 60_000;

export const updatesQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["updates", projectId],
    queryFn: () => api<UpdatesAnswer>(`/projects/${encodeURIComponent(projectId)}/updates`),
    staleTime: 0,
    refetchInterval: UPDATES_EVERY,
    // Hidden tabs never ask; becoming visible asks at once.
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
    // The next minute asks again anyway.
    retry: false,
  });

// Without the API helper's jump to the sign-in screen on a 401: a page outside
// a project (Not found, the account page) stays where it is; its own calls
// handle signing in.
export const versionQuery = queryOptions({
  queryKey: ["version"],
  queryFn: async (): Promise<{ version: string | null }> => {
    const response = await fetch("/api/version", {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    });
    if (!response.ok) return { version: null };
    return (await response.json()) as { version: string };
  },
  staleTime: 0,
  refetchInterval: VERSION_EVERY,
  refetchIntervalInBackground: false,
  refetchOnWindowFocus: "always",
  retry: false,
});

/**
 * Bing's and Search Console's days (BING_TIME_ZONE in lib/bing-page.ts,
 * GSC_TIME_ZONE in lib/gsc-page.ts), written here so the shell doesn't load
 * those pages' code.
 */
const SEARCH_ZONES = ["UTC", "America/Los_Angeles"];

/** The days the app counts in: the project's, Bing's (UTC) and Search Console's (Pacific). */
export function dayKey(timeZone: string, now: number | Date = Date.now()): string {
  const zones = [...new Set([timeZone, ...SEARCH_ZONES])];
  return zones.map((zone) => todayIn(zone, now)).join(",");
}

/**
 * What a page watches in an answer: the project's `stamp`, plus the day, so
 * midnight counts as a change.
 */
export function watchKey(
  answer: Pick<UpdatesAnswer, "stamp">,
  { timeZone, now = Date.now() }: { timeZone: string; now?: number },
): string {
  return `${answer.stamp}|${dayKey(timeZone, now)}`;
}

/**
 * Records a project's new key in `seen` (the last key seen per project) and
 * says whether to refetch: only when a key was seen for that project before
 * and the new one differs. The first answer for a project only sets the
 * baseline: its pages load fresh when they open.
 */
export function noteKey(seen: Map<string, string>, projectId: string, key: string): boolean {
  const before = seen.get(projectId);
  seen.set(projectId, key);
  return before !== undefined && before !== key;
}

/** Whether a query belongs to the project (its ID is in the key), the updates check itself aside. */
export const isProjectQuery = (queryKey: readonly unknown[], projectId: string): boolean =>
  queryKey[0] !== "updates" && queryKey.includes(projectId);

/**
 * Computes which query key prefixes actually need invalidation when a project's
 * `/updates` answer changes. Returns `null` when everything should refresh (day
 * rollover, connector list changed, or project settings changed); otherwise
 * returns the minimal set of prefixes touched by the changed connectors/site.
 */
export function changedQueryPrefixes(
  previous: UpdatesAnswer | undefined,
  current: UpdatesAnswer,
  dayChanged: boolean,
): Set<string> | null {
  if (!previous || dayChanged) return null;
  if (previous.connectors.length !== current.connectors.length) return null;
  const prevById = new Map(previous.connectors.map((c) => [c.id, c]));
  const prefixes = new Set<string>();
  let accounted = false;
  for (const c of current.connectors) {
    const before = prevById.get(c.id);
    if (!before || before.type !== c.type) return null;
    if (before.changedAt === c.changedAt) continue;
    accounted = true;
    prefixes.add("connectors");
    if (c.type === "umami" || c.type === "ga4" || c.type === "pragnatics") {
      prefixes.add("stats");
      prefixes.add("cards");
      prefixes.add("capabilities");
      prefixes.add("page-report");
      prefixes.add("filter-values");
      prefixes.add("groups");
      prefixes.add("tag-status");
    } else if (c.type === "gsc") {
      prefixes.add("gsc");
      prefixes.add("cards");
      prefixes.add("page-report");
      prefixes.add("sitemaps");
      prefixes.add("filter-values");
    } else if (c.type === "bing") {
      prefixes.add("bing");
      prefixes.add("cards");
      prefixes.add("page-report");
      prefixes.add("sitemaps");
      prefixes.add("filter-values");
    } else if (c.type === "github") {
      prefixes.add("github");
    } else {
      prefixes.add("ads");
      prefixes.add("cards");
      prefixes.add("page-report");
      prefixes.add("filter-values");
    }
  }
  if (previous.siteReadAt !== current.siteReadAt) {
    accounted = true;
    prefixes.add("cards");
    prefixes.add("groups");
    prefixes.add("page-report");
    prefixes.add("sitemaps");
  }
  // If stamp changed without a connector timestamp or siteReadAt change,
  // project settings/groups/rules changed — refresh everything for the project.
  return accounted ? prefixes : null;
}

/** A known build that isn't the page's: a new version was deployed. "dev" never counts. */
export function isNewVersion(server: string | null | undefined, page: string | null | undefined) {
  return !!server && !!page && server !== "dev" && page !== "dev" && server !== page;
}
