// What the Bing and Search Console pages' Crawl tabs share: the tab row
// (Overview | Crawl, under the header, in the look of Project settings' tab
// row), the sitemap card with both search engines side by side, and the
// quiet notes. The engines' own cards are in routes/bing/crawl.tsx and
// routes/gsc/crawl.tsx; the rules in lib/crawl.ts.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import { TableCard, type TableColumn } from "../../components/dashboard/TableCard.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { api } from "../../lib/api.ts";
import {
  type BothSitemapsAnswer,
  bothSides,
  bothSitemapRows,
  type ConnectorView,
  withView,
} from "../../lib/crawl.ts";
import { forConnector, useSearchConnector } from "../../lib/search-connector.ts";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

const route = getRouteApi("/p/$slug/connectors/$connectorId");

const VIEWS: { id: ConnectorView; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "crawl", label: "Crawl" },
];

/**
 * The tab row under the header: Overview and Crawl, as links (`?view=crawl`;
 * Overview leaves `view` out), so back, forward and links keep the tab. The
 * range, compare and filters in the address stay as they are. 40px tall
 * whatever the tab, so nothing under it moves either.
 */
export function ViewTabs({ view }: { view: ConnectorView }) {
  return (
    <nav aria-label="Connector views" className="border-b border-default">
      <ul className="flex gap-5">
        {VIEWS.map((v) => {
          const active = v.id === view;
          return (
            <li key={v.id}>
              <route.Link
                to="."
                search={(prev) => withView(prev, v.id)}
                resetScroll={false}
                // Active only on its own tab: the router would otherwise
                // count Overview's address (no `view`) as part of Crawl's.
                activeOptions={{ exact: true, includeSearch: true }}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "-mb-px flex h-10 items-center rounded-t-sm border-b-2 text-sm transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted",
                  active
                    ? "border-foreground text-foreground"
                    : "border-transparent text-foreground-lighter hover:text-foreground-light",
                )}
              >
                {v.label}
              </route.Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Quiet notes, one per line (owner: plain small muted text, no box or icon). */
export function QuietNotes({ notes }: { notes: (string | null | undefined)[] }) {
  const list = [...new Set(notes.filter((n): n is string => !!n))];
  if (!list.length) return null;
  return list.map((n) => (
    <Note key={n} look="quiet">
      {n}
    </Note>
  ));
}

/** The foot notes after the cards, over a thin line, as on the Overview tab; nothing (no line) without notes. */
export function FootNotes({ notes }: { notes: (string | null | undefined)[] }) {
  const list = [...new Set(notes.filter((n): n is string => !!n))];
  if (!list.length) return null;
  return (
    <div className="flex flex-col gap-1.5 border-t pt-4">
      <QuietNotes notes={list} />
    </div>
  );
}

/** A grid of cards: two to a row from 680px of the page's width, one below. */
export function CardRow({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">{children}</div>;
}

const BOTH_NOTE =
  "Each count is from that search engine's last read of the sitemap, so they differ when one read it long ago. An index sitemap lists the others; its count is theirs together.";

/**
 * Both search engines' sitemaps side by side (`GET /api/projects/ID/sitemaps`):
 * Bing's URLs and Google's per sitemap, and when each last read it. Shown on
 * both Crawl tabs when the project has both connectors (with one, the
 * engine's own Sitemaps card already says everything).
 */
export function BothSitemapsCard({ projectId, year }: { projectId: string; year: string }) {
  const connector = useSearchConnector();
  const answer = useQuery({
    queryKey: ["sitemaps", projectId, connector],
    queryFn: () =>
      api<BothSitemapsAnswer>(
        forConnector(`/projects/${encodeURIComponent(projectId)}/sitemaps`, connector),
      ),
    placeholderData: keepPreviousData,
  });
  const data = answer.data;
  if (data) {
    const sides = bothSides(data);
    if (!sides.bing || !sides.google) return null;
  }
  const columns: TableColumn[] = [
    { id: "bingUrls", label: "Bing URLs" },
    { id: "googleUrls", label: "Google URLs" },
    { id: "bingRead", label: "Bing read", hide: "narrow" },
    { id: "googleRead", label: "Google read", hide: "narrow" },
  ];
  const t = data?.totals;
  const only = [
    t?.onlyBing ? `${t.onlyBing} only at Bing` : null,
    t?.onlyGoogle ? `${t.onlyGoogle} only at Google` : null,
  ].filter(Boolean);
  return (
    <TableCard
      title="Sitemaps in both search engines"
      aside={
        t?.bing && t.google
          ? `Bing ${t.bing.sitemaps} · Google ${t.google.sitemaps}${only.length ? ` · ${only.join(", ")}` : ""}`
          : undefined
      }
      nameLabel="Sitemap"
      columns={columns}
      rows={data ? bothSitemapRows(data, year) : []}
      loading={answer.isPending}
      error={answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      emptyText="Neither search engine lists a sitemap for this site."
      titleTip={<InfoTip label="About these sitemaps">{BOTH_NOTE}</InfoTip>}
    />
  );
}
