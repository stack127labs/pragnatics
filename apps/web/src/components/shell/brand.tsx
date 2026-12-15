// The app's name and mark. Their own file, so the sign-in screens can show
// them without loading the shell's menus and tooltips (common.tsx).
// Brand rules: docs/brand-and-design.md, "Brand".

import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export const APP_NAME = "Pragnatics";

/** The mark's rising line (brand/svg/pragnatics-mark.svg, viewBox 0 0 120 120). */
export const MARK_LINE = "20,86 42,62 58,74 80,44";

/**
 * The mark: a rising line in the ink colour and a dot in the accent, from the
 * theme (dark: #F2F2EE line, #5EE6D0 dot; light: #1C1C1C line, #149F8B dot).
 * The view box is cropped around the drawing (the master is 0 0 120 120) so it
 * fills its square at small sizes.
 */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="11.75 3.25 100 100" className={cn("size-5 shrink-0", className)}>
      <polyline
        points={MARK_LINE}
        fill="none"
        className="stroke-brand-ink"
        strokeWidth="10"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="97" cy="27" r="11.5" className="fill-brand" />
    </svg>
  );
}

/**
 * "Pragnatics" as one word: "Prag" in the accent, "natics" in the ink. The
 * split is visual only; screen readers hear the one word. "Prag" uses the
 * accent's text step (light 700 #0B7A6A, 5.2:1; dark 400 #5EE6D0), since the
 * name is small text here.
 */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("min-w-0 truncate font-medium", className)}>
      <span className="sr-only">{APP_NAME}</span>
      <span aria-hidden>
        <span className="text-brand-600">Prag</span>
        <span className="text-brand-ink">natics</span>
      </span>
    </span>
  );
}
