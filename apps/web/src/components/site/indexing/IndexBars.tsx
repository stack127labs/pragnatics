// The Index status section's bars: the group dashboard's (routes/groups/
// cards.tsx HealthCards), over every page in the site's sitemaps. One
// Stacked bar per connected search engine, "Google" and "Bing", then "Site
// check", what each page answered Pragnatics' own site reader when last
// read. Each keeps the loaded card's height while it loads.
//
// A row with pages is a button: it picks that row's pages for the list
// under the bars (`?pages=google.redirect`), highlighted on its bar; the
// picked row again clears it. A row of 0 does nothing.

import { fullNumber } from "../../../lib/analytics.ts";
import { OWN_SOURCE } from "../../../lib/cards.ts";
import { spanLabel } from "../../../lib/date-range.ts";
import type { Engine } from "../../../lib/group-dashboard.ts";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { StackedBar } from "../../dashboard/StackedBar.tsx";
import { SourceLabel } from "../../report/SourceLabel.tsx";
import {
  asPart,
  partOf,
  type SiteHealthAnswer,
  type SiteHealthPart,
  siteBingParts,
  siteCheckParts,
  siteGoogleParts,
} from "./data.ts";

const shortDay = (day: string) => spanLabel(day, day, { year: false });
const pagesText = (n: number) => `${fullNumber(n)} ${n === 1 ? "page" : "pages"}`;

export function IndexBars({
  answer,
  engines,
  loading,
  error,
  onRetry,
  busy,
  part,
  onPart,
}: {
  answer: SiteHealthAnswer | undefined;
  /** The connected engines: only these get a bar. */
  engines: Engine[];
  loading: boolean;
  error?: unknown;
  onRetry: () => void;
  busy: boolean;
  /** The row whose pages the list shows (null: the pages needing attention). */
  part: SiteHealthPart | null;
  /** Picks a row's pages; null clears. */
  onPart: (part: SiteHealthPart | null) => void;
}) {
  const common = {
    loading,
    error,
    onRetry,
    busy,
    subTips: true,
    // The loaded card's height (three parts), kept while loading.
    className: engines.length ? "min-h-[200px]" : "min-h-[160px]",
  };
  const total = answer?.pages.total ?? 0;
  const noPages = answer?.pages.reason ?? "Pragnatics hasn't read this site's sitemaps yet.";
  const count = engines.length + 1;
  const google = siteGoogleParts(answer);
  const bing = siteBingParts(answer);
  const site = siteCheckParts(answer);
  // Each bar's rows pick their pages; the picked row's bar highlights it.
  const pick = (bar: "google" | "bing" | "site", parts: { id: string; count: number }[]) => ({
    activeIds: part && partOf(part).bar === bar ? [partOf(part).id] : null,
    onSelect: (id: string) => {
      const next = asPart(bar, id);
      if (!next || !parts.find((p) => p.id === id)?.count) return;
      onPart(next === part ? null : next);
    },
  });
  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-4",
        count > 1 && "@min-[680px]:grid-cols-2",
        count > 2 && "@min-[1000px]:grid-cols-3",
      )}
    >
      {engines.includes("google") && (
        <StackedBar
          title="Google"
          // The title names the source, as on the group dashboard.
          aside={
            answer?.google?.asOf
              ? `Google's answers to ${shortDay(answer.google.asOf)}`
              : answer && total > 0
                ? pagesText(total)
                : undefined
          }
          parts={google}
          emptyText={noPages}
          {...pick("google", google)}
          {...common}
        />
      )}
      {engines.includes("bing") && (
        <StackedBar
          title="Bing"
          aside={answer && total > 0 ? pagesText(total) : undefined}
          parts={bing}
          emptyText={noPages}
          {...pick("bing", bing)}
          {...common}
        />
      )}
      <StackedBar
        title="Site check"
        aside={<SourceLabel source={OWN_SOURCE} className="text-xs" />}
        parts={site}
        emptyText={total > 0 ? "Pragnatics hasn't read the site's pages yet." : noPages}
        {...pick("site", site)}
        {...common}
      />
    </div>
  );
}
