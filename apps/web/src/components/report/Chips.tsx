// The status chips under a report's name: one line that scrolls sideways
// when there are more than fit, so nothing under it moves. The Page report
// (status, index, sitemap, groups) and a page group (its pages, Google's
// index answers) use the same row and look; amber and red for problems.

import type { ReactNode } from "react";
import type { Tone } from "../../lib/page-report.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export const toneText: Record<Tone, string> = {
  good: "text-brand-600",
  warn: "text-warning-600",
  bad: "text-destructive",
  neutral: "text-foreground",
};

export const toneDot: Record<Tone, string> = {
  good: "bg-brand-600",
  warn: "bg-warning-600",
  bad: "bg-destructive",
  neutral: "bg-foreground-muted",
};

/** One chip's classes: a link or a plain label, the border tinted for problems. */
export const chipClass = (tone: Tone, link = true) =>
  cn(
    "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs text-foreground-light",
    link &&
      "transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand",
    tone === "warn" && "border-warning-400/60",
    tone === "bad" && "border-destructive-400/60",
  );

/** The dot before a chip's words (none for neutral). */
export function ChipDot({ tone }: { tone: Tone }) {
  if (tone === "neutral") return null;
  return <span aria-hidden className={cn("size-1.5 rounded-full", toneDot[tone])} />;
}

/**
 * The row: 24px tall in every state. `loading` draws placeholder chips of
 * the same height, so the row is there before its words.
 */
export function ChipRow({
  children,
  loading = false,
  label = "Status",
}: {
  children?: ReactNode;
  loading?: boolean;
  label?: string;
}) {
  return (
    <ul
      aria-label={label}
      aria-busy={loading || undefined}
      className="-mx-1 flex h-6 gap-1.5 overflow-x-auto px-1 [scrollbar-width:none]"
    >
      {loading
        ? ["a", "b", "c"].map((k) => (
            <li key={k} className="shrink-0">
              <Skeleton className="h-6 w-24 rounded-full" />
            </li>
          ))
        : children}
    </ul>
  );
}
