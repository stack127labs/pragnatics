// Shared change-chip classes (kept separate from QuickGlance so lightweight
// pages like /groups never pull the chart/glance component bundle).

export const chipBase =
  "tabular inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1.5 py-px text-xs leading-4";

export const chipTone = {
  good: "bg-brand-200 dark:bg-brand-default/10 text-brand-600",
  bad: "bg-destructive/10 text-destructive",
  flat: "bg-foreground/10 text-foreground-light",
} as const;
