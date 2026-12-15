// The Revenue page's By network card: one bar split by each network's part
// of the revenue (the group dashboard's look), each network's amount, and
// the days the revenue covers on the right (with why in an ⓘ: networks
// report late). With more than one network in one currency, each day's
// revenue as stacked bars by network under it. Networks in different
// currencies: each its own amount, no bar and no chart (nothing is added).

import { useMemo, useRef } from "react";
import { useDelayedBusy, useHeldHeight } from "../../../hooks/use-delayed-busy.ts";
import { REVENUE_LATE } from "../../../lib/page-report.ts";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { Chart } from "../../chart/Chart.tsx";
import { Failed } from "../../dashboard/Failed.tsx";
import { InfoTip } from "../../report/InfoTip.tsx";
import { moneyFormats, type NetworkPart } from "./revenue-data.ts";

const shareText = (share: number) =>
  share >= 0.995 ? "100%" : share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`;

export function NetworkCard({
  parts,
  added,
  days,
  chart,
  currency,
  loading,
  error,
  onRetry,
  emptyText,
  busy,
  several,
}: {
  parts: NetworkPart[];
  /** The parts are in one currency, so they make one bar. */
  added: boolean;
  /** "7 Nov – 6 Dec": the revenue's days. */
  days: string | null;
  /** The stacked chart's data (more than one network), or null. */
  chart: {
    dates: string[];
    series: { id: string; name: string; color: string; values: (number | null)[] }[];
  } | null;
  currency: string | null;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  emptyText: string;
  /** An older answer while the new one loads: after a moment, the placeholder (useDelayedBusy). */
  busy: boolean;
  /** More than one ad network is connected: the chart's place is kept while loading. */
  several: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const late = useDelayedBusy(busy) && !loading && !error;
  const held = useHeldHeight(ref, late);
  if (error)
    return (
      <Card ref={ref} className="px-4 py-6">
        <Failed what="the revenue by network" error={error} onRetry={onRetry} />
      </Card>
    );
  if (loading || late)
    return (
      <Card ref={ref} aria-busy className="flex flex-col gap-2 px-4 py-3" style={held}>
        <span role="status" className="sr-only">
          Loading
        </span>
        <Skeleton className="h-2.5 w-full rounded-full" />
        <Skeleton className="h-4 w-1/2 rounded-sm" />
        {several && <Skeleton className="mt-2 h-[180px] w-full rounded-md" />}
      </Card>
    );
  if (parts.length === 0)
    return (
      <Card ref={ref} aria-busy={busy || undefined} className="px-4 py-4">
        <p className="text-sm text-foreground-lighter">{emptyText}</p>
      </Card>
    );
  return (
    <Card ref={ref} aria-busy={busy || undefined} className="flex flex-col gap-2 px-4 py-3">
      {added && (
        <div className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full" aria-hidden>
          {parts.map((p) => (
            <span
              key={p.id}
              className="h-full min-w-0.5"
              style={{ width: `${(p.share ?? 0) * 100}%`, background: p.color }}
            />
          ))}
        </div>
      )}
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <ul className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-xs text-foreground-light">
          {parts.map((p) => (
            <li key={p.id} className="inline-flex items-center gap-1.5">
              {added && (
                <span
                  aria-hidden
                  className="size-2 rounded-[2px]"
                  style={{ background: p.color }}
                />
              )}
              {p.name} <span className="tabular text-foreground">{p.text}</span>
              {p.share !== null && parts.length > 1 && (
                <span className="tabular">· {shareText(p.share)}</span>
              )}
            </li>
          ))}
        </ul>
        {days && (
          <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs leading-4 text-foreground-lighter">
            {days}
            <InfoTip label="About these days">{REVENUE_LATE}</InfoTip>
          </span>
        )}
      </div>
      {chart && <StackedDays chart={chart} currency={currency} />}
    </Card>
  );
}

/** Each day's revenue, stacked by network: bars only, one style. */
function StackedDays({
  chart,
  currency,
}: {
  chart: NonNullable<Parameters<typeof NetworkCard>[0]["chart"]>;
  currency: string | null;
}) {
  const formats = useMemo(() => moneyFormats(currency), [currency]);
  const option = useMemo(
    () => ({
      grid: { top: 8, right: 8, bottom: 24, left: 8, containLabel: true },
      tooltip: { trigger: "axis" },
      xAxis: {
        type: "category",
        data: chart.dates,
        axisLabel: { formatter: (d: string) => shortDay(d), hideOverlap: true },
      },
      yAxis: { type: "value", axisLabel: { formatter: formats.axis } },
      series: chart.series.map((s) => ({
        type: "bar",
        name: s.name,
        stack: "revenue",
        data: s.values,
        itemStyle: { color: s.color },
        barMaxWidth: 18,
      })),
    }),
    [chart, formats],
  );
  return (
    <div className="mt-2">
      <Chart option={option} height={180} formatValue={formats.value} />
    </div>
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "6 Nov" from "2026-11-06". */
const shortDay = (d: string) => {
  const [, m, day] = d.split("-").map(Number) as [number, number, number];
  return `${day} ${MONTHS[m - 1]}`;
};
