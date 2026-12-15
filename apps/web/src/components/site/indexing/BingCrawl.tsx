// The Crawl section's chart: the Bing page's Crawl overview (routes/bing/
// crawl.tsx), the same answer (`GET bing/crawl`) and rules (lib/crawl.ts):
// pages crawled, crawl errors and timeouts per day and blocked by robots.txt
// on the newest day, with a bar chart. Bing's days: its presets end at its
// newest crawl day; the page's period line says which days these are. Never
// zeros: a range with no Bing crawl day says so in one line. What to know
// about the picked number (days Bing left out) is in an ⓘ by the chart's
// settings, not a line over the chart.

import type { UseQueryResult } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { reloading } from "../../../hooks/use-delayed-busy.ts";
import type { CompareKey } from "../../../lib/analytics.ts";
import { type BingCrawlAnswer, crawlMetrics, crawlNote, noCrawlText } from "../../../lib/crawl.ts";
import { legendLabels } from "../../../lib/search-numbers.ts";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { QuickGlance } from "../../dashboard/QuickGlance.tsx";
import { InfoTip } from "../../report/InfoTip.tsx";

export function BingCrawlGlance({
  crawl,
  compare,
  period,
  empty,
}: {
  crawl: UseQueryResult<BingCrawlAnswer>;
  compare: CompareKey;
  /** Bing's days for the range ("Last 30 days, 8 Nov – 7 Dec 2026"), for the chart's name. */
  period: string;
  /** The line instead of the numbers when Bing has no day in the range. */
  empty: string | null;
}) {
  const a = crawl.data;
  const [selected, setSelected] = useState("crawled");
  const metrics = useMemo(() => (a ? crawlMetrics(a, compare) : []), [a, compare]);
  const legend = a?.meta ? legendLabels(a.meta.range, a.meta.previous) : null;
  const nothing = empty ?? (crawl.isPlaceholderData ? null : noCrawlText(a));
  const note = crawlNote(a, compare, selected);
  if (nothing)
    return (
      <Card className="px-4 py-10">
        <p className="text-center text-sm text-foreground-light">{nothing}</p>
      </Card>
    );
  return (
    <QuickGlance
      title="Bing crawl"
      hideTitle
      // The page's period line says the days.
      hidePeriod
      metrics={metrics}
      selected={selected}
      onSelect={setSelected}
      periodLabel={period}
      currentLabel={legend?.current ?? "This period"}
      earlierLabel={legend?.earlier ?? "The period before"}
      defaultChartType="bar"
      loading={crawl.isPending}
      loadingCount={4}
      error={crawl.isError && !a ? crawl.error : undefined}
      onRetry={() => void crawl.refetch()}
      busy={reloading(crawl)}
      emptyText="Nothing in this range."
      // Left of the chart's settings, which keep their place with or without it.
      // The days' note is the older answer's: gone while the placeholder shows
      // (the controls are on the right: nothing moves).
      chartControls={(late: boolean) =>
        note && !late && <InfoTip label="About these days">{note}</InfoTip>
      }
    />
  );
}
