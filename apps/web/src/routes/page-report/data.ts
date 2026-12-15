// The Page report's answers: the report itself, the live check, the search
// engines' numbers for the page and each ad network's revenue for it. The
// stats (traffic) answers are asked by the analytics parts the page reuses.

import { keepPreviousData, useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { answerOf, awaitingAnswer, reloading, useWhole } from "../../hooks/use-delayed-busy.ts";
import { type AdsPageAnswer, type AdsTotalsAnswer, adsParams } from "../../lib/ads-page.ts";
import type { AnalyticsSearch, PageFilter } from "../../lib/analytics.ts";
import { ApiError, api } from "../../lib/api.ts";
import { type BingTotalsAnswer, bingParams } from "../../lib/bing-page.ts";
import { type GscTotalsAnswer, gscParams } from "../../lib/gsc-page.ts";
import {
  type BacklinkListAnswer,
  type BingPageAnswer,
  bingPageTotals,
  checkPath,
  checkView,
  type InspectionHistoryAnswer,
  type LiveCheck,
  type NetworkRevenue,
  networkRevenue,
  type PageReport,
  reportPath,
} from "../../lib/page-report.ts";
import { lastOf } from "../../lib/search-numbers.ts";

const enc = encodeURIComponent;

export function usePageReport(projectId: string, input: string) {
  return useQuery({
    queryKey: ["page-report", projectId, "report", input],
    queryFn: () => api<PageReport>(reportPath(projectId, input)),
    staleTime: 60_000,
  });
}

/**
 * The live check: asked once when the report opens (for its address), and
 * again on Check again. A refusal (429: checked too often) keeps the
 * server's text.
 */
export function useLiveCheck(projectId: string, url: string | null) {
  const check = useMutation({
    mutationKey: ["page-report", projectId, "check"],
    mutationFn: (target: string) =>
      api<LiveCheck>(checkPath(projectId), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: target }),
      }),
  });
  const { mutate } = check;
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!url || asked.current === url) return;
    asked.current = url;
    mutate(url);
  }, [url, mutate]);
  const again = useCallback(() => {
    if (url) mutate(url);
  }, [url, mutate]);
  return { view: checkView(check), again, last: check.data ?? null };
}

const pageFilter = (pageKey: string): PageFilter[] => [{ field: "page", values: [pageKey] }];

/** The range keys of an answer's params, with `page` added: for gsc/page and bing/page. */
const withPageKey = (p: URLSearchParams | null, pageKey: string) => {
  if (!p) return null;
  const q = new URLSearchParams(p);
  q.delete("filter");
  q.delete("filters");
  q.set("page", pageKey);
  return q;
};

/**
 * Search Console's and Bing's numbers for the page.
 *
 * Google: `gsc/totals` with the page as a filter (totals, days and the
 * compared period) and `gsc/page` for its search queries (one row per query).
 *
 * Bing: `bing/page`, which also sums the weeks the page was outside Bing's top
 * 100 from its search terms (at least); `bing/totals` with the page filter
 * counts the top 100 only. bing/page takes no compare, so the compared
 * period is a second `bing/page` for the days `bing/totals` names as the
 * previous period (Bing's presets end at its newest day, so only the server
 * knows them).
 */
export function useSearchNumbers(
  projectId: string,
  search: AnalyticsSearch,
  pageKey: string | null,
  { google, bing }: { google: boolean; bing: boolean },
) {
  const f = pageKey ? pageFilter(pageKey) : [];
  const gTotalsP = pageKey && google ? gscParams(search, f, {}, { compare: true }) : null;
  const gQueriesP =
    pageKey && google ? withPageKey(gscParams(search, [], { limit: "50" }), pageKey) : null;
  const bPeriodP = pageKey && bing ? bingParams(search, f, {}, { compare: true }) : null;
  const bPageP =
    pageKey && bing ? withPageKey(bingParams(search, [], { limit: "50" }), pageKey) : null;
  const path = (route: string, p: URLSearchParams | null) =>
    `/projects/${enc(projectId)}/${route}?${p}`;
  const gTotals = useQuery({
    queryKey: ["gsc", projectId, "page-report-totals", gTotalsP?.toString()],
    queryFn: () => api<GscTotalsAnswer>(path("gsc/totals", gTotalsP)),
    enabled: !!gTotalsP,
    placeholderData: keepPreviousData,
  });
  const gQueries = useQuery({
    queryKey: ["gsc", projectId, "page-report-page", gQueriesP?.toString()],
    queryFn: () => api<Record<string, unknown>>(path("gsc/page", gQueriesP)),
    enabled: !!gQueriesP,
    placeholderData: keepPreviousData,
  });
  // Only its compared period's days are read (the page's numbers come from bing/page).
  const bPeriod = useQuery({
    queryKey: ["bing", projectId, "page-report-period", bPeriodP?.toString()],
    queryFn: () => api<BingTotalsAnswer>(path("bing/totals", bPeriodP)),
    enabled: !!bPeriodP && bPeriodP.has("compare"),
    placeholderData: keepPreviousData,
  });
  const bPage = useQuery({
    queryKey: ["bing", projectId, "page-report-page", bPageP?.toString()],
    queryFn: () => api<BingPageAnswer>(path("bing/page", bPageP)),
    enabled: !!bPageP,
    placeholderData: keepPreviousData,
  });
  const prev = bPeriod.isPlaceholderData ? undefined : bPeriod.data?.meta.previous;
  const bPrevP =
    bPageP && bPeriodP?.has("compare") && prev && !prev.noData
      ? (() => {
          const q = new URLSearchParams({ page: pageKey as string, limit: "1" });
          q.set("from", prev.start);
          q.set("to", lastOf(prev));
          return q;
        })()
      : null;
  const bPrev = useQuery({
    queryKey: ["bing", projectId, "page-report-page", bPrevP?.toString()],
    queryFn: () => api<BingPageAnswer>(path("bing/page", bPrevP)),
    enabled: !!bPrevP,
    placeholderData: keepPreviousData,
  });
  const comparing = !!bPeriodP?.has("compare");
  // The compared period has no Bing data: previous is null (no change shown),
  // never zeros. Its numbers only from the query asked now: a switched-off one
  // keeps another period's answer.
  const bPrevData = !comparing
    ? undefined
    : prev?.noData
      ? null
      : bPrevP
        ? answerOf(bPrev)
        : undefined;
  const bPageData = answerOf(bPage);
  // An older answer loading again (reloading): not a query turned off (no
  // compared period), which keeps its older answer for good.
  const bReloading =
    reloading(bPage) || (comparing && reloading(bPeriod)) || (!!bPrevP && reloading(bPrev));
  const bFresh = useMemo(
    () => (bPageData ? bingPageTotals(bPageData, bPrevData) : undefined),
    [bPageData, bPrevData],
  );
  // While one of the three loads, the numbers stay whole as they were (never
  // this period's with another's "vs").
  const bData = useWhole(bFresh, bReloading);
  const bTotals = {
    data: bData,
    isPending: bPage.isPending,
    isError: bPage.isError,
    error: bPage.error,
    isPlaceholderData: bReloading,
    refetch: () => bPage.refetch(),
  };
  return {
    gTotals,
    gQueries,
    bTotals,
    bTerms: bPage,
    google: !!gTotalsP,
    bing: !!bPageP,
  };
}

/** Google's inspection history of the page (gsc/inspection?page=KEY), newest first. */
export function useInspectionHistory(projectId: string, pageKey: string | null, on: boolean) {
  return useQuery({
    queryKey: ["gsc", projectId, "page-report-inspection", pageKey],
    queryFn: () =>
      api<InspectionHistoryAnswer>(
        `/projects/${enc(projectId)}/gsc/inspection?page=${enc(pageKey as string)}&limit=20`,
      ),
    enabled: on && !!pageKey,
    staleTime: 60_000,
  });
}

/** Every link Bing lists now to the page, with its anchor text (bing/backlinks?page=KEY). */
export function useBacklinkList(projectId: string, pageKey: string | null, on: boolean) {
  return useQuery({
    queryKey: ["bing", projectId, "page-report-backlinks", pageKey],
    queryFn: () =>
      api<BacklinkListAnswer>(
        `/projects/${enc(projectId)}/bing/backlinks?page=${enc(pageKey as string)}&limit=1000`,
      ),
    enabled: on && !!pageKey,
    staleTime: 60_000,
  });
}

export type SearchNumbers = ReturnType<typeof useSearchNumbers>;

/** A network with no rows for this page answers 404: no revenue, not a failure. */
const noRows = (e: unknown) => e instanceof ApiError && e.status === 404;

/**
 * Each ad network's revenue for the page (`ads/page`, one network at a time,
 * so currencies never meet) and the site's in the same days (`ads/totals`).
 * Ad answers can't be filtered by page, so `ads/page` is how one page is asked for.
 */
export function useRevenue(
  projectId: string,
  search: AnalyticsSearch,
  pageKey: string | null,
  networks: { id: string; name: string }[],
) {
  const list = pageKey ? networks : NO_NETWORKS;
  const pages = useQueries({
    queries: list.map((n) => {
      const p = adsParams(search, { all: false, connectorId: n.id }, { page: pageKey as string });
      return {
        queryKey: ["ads", projectId, "page-report-page", p?.toString()],
        queryFn: async () => {
          try {
            return await api<AdsPageAnswer>(`/projects/${enc(projectId)}/ads/page?${p}`);
          } catch (e) {
            if (noRows(e)) return null;
            throw e;
          }
        },
        enabled: !!p,
        placeholderData: keepPreviousData,
      };
    }),
  });
  const sites = useQueries({
    queries: list.map((n) => {
      const p = adsParams(search, { all: false, connectorId: n.id });
      return {
        queryKey: ["ads", projectId, "totals", p?.toString()],
        queryFn: () => api<AdsTotalsAnswer>(`/projects/${enc(projectId)}/ads/totals?${p}`),
        enabled: !!p,
        placeholderData: keepPreviousData,
      };
    }),
  });
  // Only answers for what the page asks now: a network not asked (no valid
  // range) has none, never an older range's kept as a placeholder.
  const pageData = pages.map((q) => (q.isPlaceholderData ? undefined : (q.data ?? undefined)));
  const siteData = sites.map((q) => (q.isPlaceholderData ? undefined : q.data));
  // A network not asked (no valid range) is not loading: never busy for good.
  const settling = pages.some(awaitingAnswer) || sites.some(awaitingAnswer);
  // Every network with no answer: the first load's rows.
  const blank = useMemo(
    () => list.map((n) => networkRevenue(n.id, n.name, undefined, undefined)),
    [list],
  );
  // The same array while the answers are the same (React Query keeps each
  // answer's object), so what is worked out from it isn't redone every render.
  const kept = useRef<{
    list: { id: string; name: string }[];
    pageData: (AdsPageAnswer | undefined)[];
    siteData: (AdsTotalsAnswer | undefined)[];
    rows: NetworkRevenue[];
  } | null>(null);
  const last = kept.current;
  const same =
    last !== null &&
    last.list === list &&
    sameItems(last.pageData, pageData) &&
    sameItems(last.siteData, siteData);
  // Every network's answer for this range and page (none while one loads).
  const fresh: NetworkRevenue[] | null = settling
    ? null
    : same && last
      ? last.rows
      : list.map((n, i) => networkRevenue(n.id, n.name, pageData[i], siteData[i]));
  useEffect(() => {
    if (fresh) kept.current = { list, pageData, siteData, rows: fresh };
  });
  // A new range or page: the last whole answer stays (never mixed with the
  // new) while the new one loads, as the other cards' do; RevenueBlocks shows
  // its placeholder if that takes long.
  const keep = settling && last !== null && last.list === list;
  const rows: NetworkRevenue[] = fresh ?? (keep && last ? last.rows : blank);
  const failed = pages.find((q) => q.isError && !q.data);
  return {
    /** For the Revenue blocks: the last whole answer while a new one loads (`busy`). */
    networks: rows,
    /**
     * For what is drawn against this range's days (the Quick glance chart):
     * this range's answer only, no answers while it loads (`settling`), never
     * an older range's.
     */
    chart: fresh ?? blank,
    loading: settling && !keep,
    busy: keep,
    /** Some network's answer for this range and page is still to come. */
    settling,
    error: failed?.error,
    retry: () => {
      for (const q of [...pages, ...sites]) if (q.isError) void q.refetch();
    },
  };
}

export type Revenue = ReturnType<typeof useRevenue>;

const NO_NETWORKS: { id: string; name: string }[] = [];

const sameItems = <T>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);
