// The Search Console page's lists: Pages (the shared search Pages card and
// its Full list, routes/search/pages.tsx, from `GET gsc/pages`), then
// Countries and Devices side by side (`GET gsc/countries`, `gsc/devices`,
// clicks with their share; both add up to the site's clicks). A row click
// filters the page by that value. Search Console keeps no two of page,
// country and device together, so a list that can't follow the filter now
// says so in its card instead of rows (listBlocked).

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { FullList, type FullListSort } from "../../components/dashboard/FullList.tsx";
import { TopList } from "../../components/dashboard/TopList.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import type { PageFilter } from "../../lib/analytics.ts";
import { api } from "../../lib/api.ts";
import { searchRows, sortFullRows } from "../../lib/full-list.ts";
import {
  breakdownTotal,
  type GscBreakdownRow,
  type GscField,
  type GscMeta,
  gscValue,
  listBlocked,
  pagesNote,
} from "../../lib/gsc-page.ts";
import { forConnector, useSearchConnector } from "../../lib/search-connector.ts";
import { ctrList, positionText } from "../../lib/search-numbers.ts";
import { type PagesSource, SearchPagesCard, SearchPagesFullList } from "../search/pages.tsx";

type Params = (extra: Record<string, string>) => URLSearchParams | null;

const gscUrl = (projectId: string, route: string, p: URLSearchParams, connector: string | null) =>
  forConnector(`/projects/${encodeURIComponent(projectId)}/gsc/${route}?${p}`, connector);

function useSource(projectId: string): PagesSource<GscMeta> {
  const connector = useSearchConnector();
  return useMemo(
    () => ({
      key: ["gsc", projectId, connector],
      url: (p) => gscUrl(projectId, "pages", p, connector),
      note: (a) => pagesNote(a?.atLeastTotal ?? 0),
      emptyText: "No pages had impressions in this range.",
      filteredEmptyText: "No matching page had impressions in this range.",
    }),
    [projectId, connector],
  );
}

export function GscPagesCard({
  projectId,
  params,
  filters,
  onFilter,
  onViewAll,
}: {
  projectId: string;
  params: Params;
  filters: PageFilter[];
  onFilter: (field: GscField, value: string) => void;
  onViewAll: () => void;
}) {
  const source = useSource(projectId);
  const blocked = listBlocked("page", filters);
  const onPage = useMemo(() => (page: string) => onFilter("page", page), [onFilter]);
  if (blocked) return <TopList title="Pages" nameLabel="Page" rows={[]} emptyText={blocked} />;
  return (
    <SearchPagesCard
      source={source}
      params={params}
      filtered={filters.length > 0}
      onFilter={onPage}
      onViewAll={onViewAll}
    />
  );
}

export function GscPagesFullList({
  projectId,
  onFilter,
  ...props
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  params: Params;
  onFilter: (field: GscField, value: string) => void;
}) {
  const onPage = useMemo(() => (page: string) => onFilter("page", page), [onFilter]);
  return <SearchPagesFullList source={useSource(projectId)} onFilter={onPage} {...props} />;
}

/** Countries or Devices: clicks per value, the first 10, a row click filters. */
export function GscBreakdownCard({
  field,
  projectId,
  params,
  filters,
  clicks,
  off,
  onFilter,
}: {
  field: "country" | "device";
  /** Why this list can't be shown for the search type at all (no device for Discover). */
  off?: string | null;
  projectId: string;
  params: Params;
  filters: PageFilter[];
  /** The range's clicks under the page's filters, what the shares are of (default: the rows' sum). */
  clicks: number | undefined;
  onFilter: (field: GscField, value: string) => void;
}) {
  const connector = useSearchConnector();
  const title = field === "country" ? "Countries" : "Devices";
  const blocked = off ?? listBlocked(field, filters);
  const p = blocked ? null : params({ limit: "10" });
  const route = field === "country" ? "countries" : "devices";
  const answer = useQuery({
    queryKey: ["gsc", projectId, connector, route, p?.toString()],
    queryFn: () =>
      api<{ meta: GscMeta; total: number } & Record<string, GscBreakdownRow[]>>(
        gscUrl(projectId, route, p as URLSearchParams, connector),
      ),
    enabled: !!p,
    placeholderData: keepPreviousData,
  });
  const data = answer.data;
  const [listOpen, setListOpen] = useState(false);
  const rows = useMemo(
    () =>
      (data?.[field] ?? []).map((r) => {
        const shown = gscValue(field, r.value);
        return {
          id: r.value,
          name: shown.name,
          icon: shown.icon,
          value: r.clicks,
          onClick: () => onFilter(field, r.value),
          actionLabel: `Filter by ${field === "country" ? "Country" : "Device"}: ${shown.name}`,
        };
      }),
    [data, field, onFilter],
  );
  // Countries can be many more than the card's 10: View all opens them all.
  const more = field === "country" && !blocked && (data?.total ?? 0) > rows.length;
  return (
    <>
      <TopList
        title={more ? `Top ${rows.length} countries` : title}
        nameLabel={field === "country" ? "Country" : "Device"}
        valueLabel="Clicks"
        rows={blocked ? [] : rows}
        ordered
        // Countries and devices add up to the filtered clicks: shares of those.
        total={breakdownTotal(clicks, data?.[field])}
        loading={!blocked && answer.isPending}
        error={!blocked && answer.isError && !data ? answer.error : undefined}
        onRetry={() => void answer.refetch()}
        busy={reloading(answer)}
        emptyText={blocked ?? `No ${title.toLowerCase()} had clicks or impressions in this range.`}
        onViewAll={more ? () => setListOpen(true) : undefined}
      />
      {field === "country" && (
        <GscCountriesFullList
          open={listOpen}
          onOpenChange={setListOpen}
          projectId={projectId}
          params={blocked ? null : params({ limit: "1000" })}
          onFilter={(value) => onFilter("country", value)}
        />
      )}
    </>
  );
}

const COUNTRY_COLUMNS = [
  { id: "clicks", label: "Clicks", main: true },
  { id: "impressions", label: "Impressions", shortLabel: "Impr." },
  { id: "ctr", label: "CTR", format: ctrList },
  { id: "position", label: "Position", shortLabel: "Pos.", format: positionText },
];

/** Every country of the range (Google gives a few hundred at most): searched and sorted here. */
function GscCountriesFullList({
  open,
  onOpenChange,
  projectId,
  params,
  onFilter,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  params: URLSearchParams | null;
  onFilter: (value: string) => void;
}) {
  const connector = useSearchConnector();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<FullListSort>({ by: "clicks", dir: "desc" });
  // Each opening starts with no search, by clicks.
  useEffect(() => {
    if (!open) return;
    setSearch("");
    setSort({ by: "clicks", dir: "desc" });
  }, [open]);
  const answer = useQuery({
    queryKey: ["gsc", projectId, connector, "countries-all", params?.toString()],
    queryFn: () =>
      api<{ meta: GscMeta; total: number; country: GscBreakdownRow[] }>(
        gscUrl(projectId, "countries", params as URLSearchParams, connector),
      ),
    enabled: open && !!params,
  });
  const all = useMemo(
    () =>
      (answer.data?.country ?? []).map((r) => {
        const shown = gscValue("country", r.value);
        return {
          id: r.value,
          name: shown.name,
          icon: shown.icon,
          onClick: () => {
            onOpenChange(false);
            onFilter(r.value);
          },
          actionLabel: `Filter by Country: ${shown.name}`,
          values: {
            clicks: r.clicks,
            impressions: r.impressions,
            ctr: r.ctr,
            position: r.position,
          },
        };
      }),
    [answer.data, onFilter, onOpenChange],
  );
  const rows = useMemo(() => sortFullRows(searchRows(all, search), sort), [all, search, sort]);
  return (
    <FullList
      open={open}
      onOpenChange={onOpenChange}
      title="Countries"
      nameLabel="Country"
      columns={COUNTRY_COLUMNS}
      rows={rows}
      sort={sort}
      onSortChange={setSort}
      search={search}
      onSearchChange={setSearch}
      total={answer.data?.total}
      loading={answer.isPending && open}
      error={answer.isError ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      emptyText="No countries had clicks or impressions in this range."
    />
  );
}
