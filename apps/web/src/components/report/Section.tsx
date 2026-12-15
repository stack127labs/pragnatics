// A report section: its heading (the target of the page's jump links and
// chips) with the source label and any control on its right, then its cards.
// The Page report and a page group's page use the same frame.

import type { ReactNode } from "react";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { SourceLabel } from "./SourceLabel.tsx";

/**
 * Under the sticky jump links when a link scrolls here (the links' row and
 * the phone's top bar).
 */
const SCROLL_MARGIN = "scroll-mt-[calc(var(--safe-top)+6.5rem)] md:scroll-mt-14";

export function ReportSection({
  anchor,
  title,
  source,
  aside,
  children,
}: {
  /** The element id jump links and chips go to. */
  anchor: string;
  title: string;
  /** Where the section's numbers come from (SourceLabel). */
  source?: string | null;
  /** A control on the heading's right, after the source (Check again). */
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={anchor}
      aria-labelledby={`${anchor}-title`}
      className={cn("flex flex-col gap-2.5", SCROLL_MARGIN)}
    >
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 id={`${anchor}-title`} className="text-[15px] font-medium leading-6 text-foreground">
          {title}
        </h2>
        {(source || aside) && (
          <div className="flex min-w-0 items-center gap-3">
            <SourceLabel source={source} className="text-xs" />
            {aside}
          </div>
        )}
      </div>
      {children}
    </section>
  );
}

/** The one line a section shows when its source isn't connected. */
export function ConnectLine({ children }: { children: ReactNode }) {
  return (
    <Card className="px-4 py-4">
      <p className="text-sm text-foreground-lighter">{children}</p>
    </Card>
  );
}
