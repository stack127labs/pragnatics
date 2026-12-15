// Links: the links to the page or group from other sites (Bing's backlinks)
// beside the links from the site's own pages (internal links, read by
// Pragnatics' site reader). Two cards side by side from 680px of content
// width, one alone taking the row. Each card names its own source.
//
// Each card is a slot: the page passes the card when its data exists and
// leaves the slot out (undefined) when it doesn't, so nothing empty or made
// up ever shows. With neither, the whole section is left out.

import type { ReactNode } from "react";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { ReportSection } from "./Section.tsx";

export function LinksSection({
  anchor,
  source,
  backlinks,
  internalLinks,
}: {
  anchor: string;
  source?: string | null;
  /** The backlinks card (Bing), or undefined: no slot. */
  backlinks?: ReactNode;
  /** The internal links card (Pragnatics' site reader), or undefined: no slot. */
  internalLinks?: ReactNode;
}) {
  const cards = [backlinks, internalLinks].filter((c) => c !== undefined && c !== null);
  if (!cards.length) return null;
  return (
    <ReportSection anchor={anchor} title="Links" source={source}>
      <div className={cn("grid grid-cols-1 gap-4", cards.length > 1 && "@min-[680px]:grid-cols-2")}>
        {backlinks}
        {internalLinks}
      </div>
    </ReportSection>
  );
}
