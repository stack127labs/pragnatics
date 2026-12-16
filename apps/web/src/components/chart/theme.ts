// Turns the theme's CSS variables into colours ECharts can use. ECharts draws
// on a canvas and can't read CSS, and it can't mix oklch colours, so every
// colour is turned into rgba once per theme.

import { resolveColor } from "../../lib/color.ts";
import { onThemeChange } from "../../lib/theme.ts";

let cachedTheme: ChartTheme | null = null;
onThemeChange(() => {
  cachedTheme = null;
});

/** The colours and font the chart takes from the theme. */
export function chartTheme(scope: Element) {
  if (cachedTheme) return cachedTheme;
  // All theme tokens live on :root, so resolving against documentElement shares the colour cache.
  const root = document.documentElement;
  const c = (v: string) => resolveColor(v, root);
  cachedTheme = {
    // Supabase's chart tokens (packages/config/css/charts.css): brand teal first.
    palette: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => c(`var(--chart-${n})`)),
    text: c("var(--foreground-lighter)"),
    grid: c("var(--border-muted)"),
    axis: c("var(--border)"),
    pointer: c("var(--border-control)"),
    font: getComputedStyle(scope).fontFamily,
  };
  return cachedTheme;
}

export type ChartTheme = {
  palette: string[];
  text: string;
  grid: string;
  axis: string;
  pointer: string;
  font: string;
};

/** A colour written with the theme's variables: "var(--x)" or "color-mix(… var(--x) …)". */
const themed = (value: string) => /^(var\(--|color-mix\()/.test(value.trim());

/** Replaces every themed colour string in an option with its colour now. */
export function resolveVars<T>(value: T, _scope?: Element): T {
  if (typeof value === "string")
    return (themed(value) ? resolveColor(value, document.documentElement) : value) as T;
  if (Array.isArray(value)) return value.map((v) => resolveVars(v)) as T;
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveVars(v)])) as T;
  return value;
}
