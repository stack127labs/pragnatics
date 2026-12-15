// The ad revenue page's More numbers card: every number the networks in
// view give besides the tiles (meta.metrics: CPM, session RPM, viewability,
// fill rate, ad requests, …), as a compact grid under the chart. Rates
// (worked out or a network's own, averaged) first, then totals (added up).
// Each cell is the label, the value and the change from the compared period
// ("vs …" too); a click charts it per day in Quick glance's chart above, and
// the cell keeps a brand line on top while it is charted. A number that is a
// network's own average says so: a quiet "avg" after its label and a
// sentence in its title. A value that is only an approximate average (the
// networks gave no counts behind it) has a quiet "≈" before it; a network's
// number of unknown scale is shown as it comes, and its title says so.
//
// An ⓘ after the title says, while the sync reads older days again for new
// numbers, how many days are left, and for how many days the network didn't
// send some numbers. The header is one line tall with or without it, so the
// Pages table under the card never moves when it changes. 3 numbers (Sovrn) to about 30
// (AdSense): the grid takes 2 to 5 cells a row, following the card's width.

import { ArrowDown, ArrowUp } from "lucide-react";
import { useId } from "react";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { useDelayedBusy } from "../../hooks/use-delayed-busy.ts";
import { MORE_GROUPS, type MoreMetric } from "../../lib/ads-page.ts";
import { tileChip } from "../../lib/quick-glance.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

const chipTone = {
  good: "bg-brand-200 dark:bg-brand-default/10 text-brand-600",
  bad: "bg-destructive/10 text-destructive",
  flat: "bg-foreground/10 text-foreground-light",
} as const;

const headClass =
  "m-0 px-2.5 pb-1 text-[11px] font-medium uppercase leading-4 tracking-[0.04em] text-foreground-lighter";

export function MoreNumbers({
  metrics,
  charted,
  onChart,
  pending,
  busy = false,
}: {
  metrics: MoreMetric[];
  /** The id of the number charted above, if it is one of these. */
  charted: string | null;
  onChart: (id: string) => void;
  /** The ⓘ's words while older days are read again (pendingNote), or on days missing numbers (incompleteNote). */
  pending: string | null;
  /**
   * An older answer while the new one loads: after a moment
   * (useDelayedBusy), each cell's number and change show the placeholder;
   * the cells stay where they are and can still be picked.
   */
  busy?: boolean;
}) {
  const titleId = useId();
  const late = useDelayedBusy(busy);
  return (
    <Card
      role="region"
      aria-labelledby={titleId}
      className="@container flex min-w-0 flex-col px-1.5 pb-2 pt-3.5"
    >
      {/* The ⓘ (days read again, or missing numbers) sits after the title, at
          the title's height, so the header is the same with or without it; the
          older answer's ⓘ goes (its place kept) while its cells show the placeholder. */}
      <div className="mb-1.5 flex items-center gap-1.5 px-2">
        <h2 id={titleId} className="text-[15px] font-medium leading-6 text-foreground">
          More numbers
        </h2>
        {pending && (
          <span className={cn("flex", late && "invisible")}>
            <InfoTip label="About these numbers" tone="warning">
              {pending}
            </InfoTip>
          </span>
        )}
      </div>
      <div aria-busy={busy || undefined} className="flex flex-col gap-2">
        {MORE_GROUPS.map((g) => {
          const list = metrics.filter((m) => m.group === g.id);
          if (!list.length) return null;
          return (
            <section key={g.id} aria-label={g.label}>
              <h3 className={headClass}>{g.label}</h3>
              <ul className="m-0 grid list-none grid-cols-2 gap-0.5 p-0 @min-[480px]:grid-cols-3 @min-[720px]:grid-cols-4 @min-[960px]:grid-cols-5">
                {list.map((m) => (
                  <li key={m.id} className="min-w-0">
                    <Cell metric={m} on={m.id === charted} onChart={onChart} late={late} />
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </Card>
  );
}

function Cell({
  metric: m,
  on,
  onChart,
  late,
}: {
  metric: MoreMetric;
  on: boolean;
  onChart: (id: string) => void;
  /** A slow reload: the number and the change as placeholders, in the same lines. */
  late: boolean;
}) {
  const chip = tileChip(m);
  return (
    <button
      type="button"
      aria-pressed={on}
      title={m.title}
      onClick={() => onChart(m.id)}
      className={cn(
        "relative flex w-full min-w-0 flex-col gap-0.5 rounded-md px-2.5 py-2 text-left transition-colors hover:bg-surface-200 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand",
        on &&
          "bg-surface-200 after:absolute after:inset-x-2.5 after:top-0 after:h-0.5 after:bg-brand",
      )}
    >
      <span className="truncate text-xs leading-4 text-foreground-light">
        {m.label}
        {m.averaged && (
          <span className="text-foreground-lighter">
            {" "}
            <span aria-hidden>· avg</span>
            <span className="sr-only">(the network's own number, averaged)</span>
          </span>
        )}
      </span>
      <span className="tabular truncate text-[17px] leading-6 tracking-tight text-foreground">
        {late ? (
          <Skeleton className="inline-block h-[0.75em] w-16 align-middle" />
        ) : (
          <>
            {m.value !== null && m.approximate && (
              <span className="text-foreground-lighter">
                <span aria-hidden>≈</span>
                <span className="sr-only">about </span>
              </span>
            )}
            {m.value ?? (
              <>
                <span aria-hidden className="text-foreground-muted">
                  —
                </span>
                <span className="sr-only">none in this range</span>
              </>
            )}
          </>
        )}
      </span>
      {/* Always this tall, with or without a change, so cells never change size. */}
      <span className="flex min-h-[18px] min-w-0 items-center gap-1.5">
        {late ? (
          <Skeleton className="h-[18px] w-11 rounded-sm" />
        ) : (
          <>
            {chip && (
              <span
                className={cn(
                  "tabular inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1.5 py-px text-xs leading-4",
                  chipTone[chip.tone],
                )}
              >
                {chip.arrow === "up" ? (
                  <ArrowUp size={12} aria-label="Up" />
                ) : chip.arrow === "down" ? (
                  <ArrowDown size={12} aria-label="Down" />
                ) : null}
                {chip.text}
              </span>
            )}
            {m.earlier !== null && (
              <span className="tabular min-w-0 truncate text-xs leading-4 text-foreground-lighter">
                vs {m.earlier}
              </span>
            )}
          </>
        )}
      </span>
    </button>
  );
}
