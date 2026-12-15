// Source label: where a block of numbers comes from, in small quiet text
// ("Umami", "GA4", "Pragnatics tag", "Google + Bing", "Mediavine",
// "3 networks"). One look everywhere the report cards show numbers: a
// section's heading, a card's title row, a Quick glance tile. Nothing when
// the source isn't known.

import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export function SourceLabel({
  source,
  className,
}: {
  source: string | null | undefined;
  className?: string;
}) {
  if (!source) return null;
  return (
    <span
      className={cn("shrink-0 truncate text-[11px] leading-4 text-foreground-lighter", className)}
      title={`Source: ${source}`}
    >
      <span className="sr-only">Source: </span>
      {source}
    </span>
  );
}
