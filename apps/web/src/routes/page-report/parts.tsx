// Small pieces the Page report's sections share: the section frame (the
// report cards' frame, its anchor the jump links' target), a fact list and
// the header's two chip looks (a read-only status pill, a link chip).
// The connect line, tones and tiles are the report cards' (components/report/).

import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { toneDot, toneText } from "../../components/report/Chips.tsx";
import { ReportSection } from "../../components/report/Section.tsx";
import { type SectionId, sectionAnchor, type Tone } from "../../lib/page-report.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export { toneDot, toneText } from "../../components/report/Chips.tsx";
export { ConnectLine } from "../../components/report/Section.tsx";

export function Section({
  id,
  title,
  source,
  aside,
  children,
}: {
  id: SectionId;
  title: string;
  source?: string | null;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <ReportSection anchor={sectionAnchor(id)} title={title} source={source} aside={aside}>
      {children}
    </ReportSection>
  );
}

/** Label and value pairs, two columns. */
export function Facts({
  rows,
  loading = false,
}: {
  /** `wrap`: the value may take two lines on a narrow card instead of being cut. */
  rows: { label: string; value: ReactNode; tone?: Tone; title?: string; wrap?: boolean }[];
  loading?: boolean;
}) {
  return (
    <dl className="grid grid-cols-[minmax(6rem,9rem)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px]">
      {rows.map((r) => (
        <div key={r.label} className="contents">
          <dt className="text-foreground-light">{r.label}</dt>
          <dd
            className={cn(
              "min-w-0",
              r.wrap ? "break-words" : "truncate",
              toneText[r.tone ?? "neutral"],
            )}
            title={r.title}
          >
            {loading ? (
              <Skeleton className="my-0.5 inline-block h-3.5 w-24 align-middle" />
            ) : (
              r.value
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * A read-only status pill ("Indexed by Google", "301 Moved"): a dot in the
 * status's colour, a round outline, no hover and no pointer, so it never
 * reads as a button. The border is tinted for problems.
 */
export function StatusPill({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex h-6 shrink-0 cursor-default select-none items-center gap-1.5 rounded-full border px-2.5 text-xs text-foreground-light",
        tone === "warn" && "border-warning-400/60",
        tone === "bad" && "border-destructive-400/60",
      )}
    >
      <span aria-hidden className={cn("size-2 shrink-0 rounded-full", toneDot[tone])} />
      {children}
    </span>
  );
}

/**
 * A link chip's classes (a page group's dashboard): the same outline pill,
 * a stronger border and a light surface on hover, and a trailing chevron
 * (`LinkChipChevron`) so it reads as somewhere to go.
 */
export const linkChipClass = cn(
  "group/chip inline-flex h-6 shrink-0 items-center gap-1 rounded-full border bg-background pr-1.5 pl-2.5 text-xs text-foreground-light",
  "transition-colors hover:border-foreground-muted hover:bg-surface-200 hover:text-foreground",
  "focus-visible:outline-2 focus-visible:outline-brand",
);

export function LinkChipChevron() {
  return (
    <ChevronRight
      aria-hidden
      className="size-3 shrink-0 text-foreground-lighter transition-colors group-hover/chip:text-foreground"
    />
  );
}
