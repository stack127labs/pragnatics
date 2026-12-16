// Theme colours are oklch(); some consumers (ECharts, the browser's
// theme-color) need plain rgba, so colours are drawn once on a canvas to read them.

let ctx: CanvasRenderingContext2D | null = null;
const rootCache = new Map<string, string>();

/** Clears cached resolved theme colours (call when the light/dark theme changes). */
export function clearColorCache(): void {
  rootCache.clear();
}

/** Any CSS colour (var(--x), oklch(), hsl()) as rgba(), as the page shows it now. */
export function resolveColor(value: string, scope: Element = document.documentElement): string {
  const isRoot = scope === document.documentElement;
  if (isRoot) {
    const cached = rootCache.get(value);
    if (cached !== undefined) return cached;
  }
  const probe = document.createElement("span");
  probe.style.color = value;
  probe.style.display = "none";
  scope.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();
  ctx ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!ctx) return computed;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = computed;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
  const resolved = `rgba(${r}, ${g}, ${b}, ${Math.round(((a ?? 255) / 255) * 1000) / 1000})`;
  if (isRoot) rootCache.set(value, resolved);
  return resolved;
}
