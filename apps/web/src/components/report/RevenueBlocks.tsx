// Revenue: per currency, a card with the tiles (Revenue, RPM, Page views,
// and Share of site where it is known), then a bar by ad network with each
// network's part. Revenue is never added across currencies: several
// currencies are several cards, with one warning under them. The Page report
// and a page group's page use it; each gives its blocks
// (lib/report-cards.ts: pageRevenueBlocks, groupRevenueBlock).

import { type ReactNode, useRef } from "react";
import { useDelayedBusy, useHeldHeight } from "../../hooks/use-delayed-busy.ts";
import { money } from "../../lib/ads-page.ts";
import { REVENUE_LATE } from "../../lib/page-report.ts";
import type { RevenueBlock } from "../../lib/report-cards.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { Failed } from "../dashboard/Failed.tsx";
import { Note } from "../dashboard/Note.tsx";
import { InfoTip } from "./InfoTip.tsx";
import { Tiles } from "./Tiles.tsx";

const NETWORK_COLORS = [
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-2)",
  "var(--chart-1)",
];

const LOADING_TILES = [
  { id: "revenue", label: "Revenue", value: null },
  { id: "rpm", label: "RPM", value: null },
  { id: "views", label: "Page views", value: null },
  { id: "share", label: "Share of site", value: null },
];

export function RevenueBlocks({
  blocks,
  days,
  emptyText,
  warning,
  loading,
  error,
  what,
  onRetry,
  busy,
  after,
}: {
  blocks: RevenueBlock[];
  /** The days the networks' revenue covers, short ("7 Nov – 6 Dec"): by the bar, with why in a tooltip (they report late). */
  days: string | null;
  /** Why there is no revenue to show. */
  emptyText: string;
  /** A warning under the blocks (several currencies). */
  warning?: string | null;
  loading: boolean;
  error: unknown;
  /** "the page's revenue": for the error line. */
  what: string;
  onRetry: () => void;
  /** An older answer while the new one loads: after a moment, the placeholder (useDelayedBusy). */
  busy: boolean;
  /** More under the blocks, in every state but an error (a group's top earning pages). */
  after?: ReactNode;
}) {
  // The blocks (not `after`, which has its own placeholder) keep their height.
  const ref = useRef<HTMLDivElement>(null);
  const late = useDelayedBusy(busy) && !loading && !error;
  const held = useHeldHeight(ref, late);
  if (error)
    return (
      <Card className="px-4 py-6">
        <Failed what={what} error={error} onRetry={onRetry} />
      </Card>
    );
  if (loading || late)
    return (
      <div className="flex flex-col gap-3">
        <div ref={ref} className="flex flex-col gap-3" style={held}>
          <Card aria-busy className="@container">
            <Tiles loading tiles={LOADING_TILES} />
            <div className="flex flex-col gap-2 px-4 py-3">
              <Skeleton className="h-2.5 w-full rounded-full" />
              <Skeleton className="h-3 w-1/2 rounded-sm" />
            </div>
          </Card>
        </div>
        {after}
      </div>
    );
  // One colour per network, kept across the currency blocks.
  const colors = new Map(
    blocks
      .flatMap((b) => b.networks)
      .map((n, i) => [n.id, NETWORK_COLORS[i % NETWORK_COLORS.length] as string]),
  );
  return (
    <div className="flex flex-col gap-3">
      <div ref={ref} aria-busy={busy || undefined} className="flex flex-col gap-3">
        {blocks.length === 0 ? (
          <Card className="px-4 py-4">
            <p className="text-sm text-foreground-lighter">{emptyText}</p>
          </Card>
        ) : (
          blocks.map((b) => (
            <Card key={b.currency ?? "none"} className="@container">
              <Tiles tiles={b.tiles} />
              {b.networks.length > 0 && (
                <div className="flex flex-col gap-2 px-4 py-3">
                  <div
                    className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full"
                    aria-hidden
                  >
                    {b.networks.map((n) => (
                      <span
                        key={n.id}
                        className="h-full min-w-0.5"
                        style={{
                          width: `${b.total > 0 ? (n.revenue / b.total) * 100 : 0}%`,
                          background: colors.get(n.id),
                        }}
                      />
                    ))}
                  </div>
                  <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-1">
                    <ul className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-xs text-foreground-light">
                      {b.networks.map((n) => (
                        <li key={n.id} className="inline-flex items-center gap-1.5">
                          <span
                            className="size-2 rounded-[2px]"
                            style={{ background: colors.get(n.id) }}
                          />
                          {n.name}{" "}
                          <span className="tabular text-foreground">
                            {n.atLeast ? "≥" : ""}
                            {money(n.revenue, b.currency)}
                          </span>
                          {n.rpm !== undefined && <span className="tabular">· RPM {n.rpm}</span>}
                        </li>
                      ))}
                    </ul>
                    {/* The revenue's days, as the search cards show theirs. */}
                    {days && (
                      <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs leading-4 text-foreground-lighter">
                        {days}
                        <InfoTip label="About these days">{REVENUE_LATE}</InfoTip>
                      </span>
                    )}
                  </div>
                </div>
              )}
            </Card>
          ))
        )}
        {warning && <Note kind="warning">{warning}</Note>}
      </div>
      {after}
    </div>
  );
}
