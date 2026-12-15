// Umami orders metric groups by count alone. Fetch whole, disjoint groups of
// values so rows with equal counts never straddle two offset pages.
export const METRIC_PAGE_SIZE = 1000;
export const MAX_METRIC_REQUESTS = 64;
export const MAX_DAY_METRIC_REQUESTS = 128;

export type MetricScope = string[];

export function literalPattern(value: string) {
  return value
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function scopeFilter(scope: MetricScope) {
  return scope.length ? `re.(?cs)^${scope.join("")}` : undefined;
}

export function scopeContains(scope: MetricScope, values: string[]) {
  if (!scope.length) return true;
  const matcher = new RegExp(`^${scope.join("")}`, "su");
  return values.every((value) => matcher.test(value));
}

/** Split at the first differing code point, balanced over the sampled values. */
export function splitMetricScope(
  scope: MetricScope,
  values: string[],
): [MetricScope, MetricScope] | null {
  const points = values.map((value) => [...value]);
  const first = points[0];
  if (!first) return null;
  let shared = 0;
  while (shared < first.length && points.every((value) => value[shared] === first[shared]))
    shared++;
  const frequencies = new Map<string, number>();
  for (const value of points) {
    const next = value[shared] ?? "";
    frequencies.set(next, (frequencies.get(next) ?? 0) + 1);
  }
  if (frequencies.size < 2) return null;

  // A lookahead for the selected characters and its complement cover every
  // possible value, including characters that were absent from the sample.
  const selected: string[] = [];
  let size = 0;
  const groups = [...frequencies].sort((a, b) => b[1] - a[1]);
  for (const [character, count] of groups.slice(0, -1)) {
    selected.push(character ? literalPattern(character) : "(?!.)");
    size += count;
    if (size >= values.length / 2) break;
  }
  const prefix = literalPattern(first.slice(0, shared).join(""));
  const pattern = `${prefix}(?:${selected.join("|")})`;
  const left = [...scope, `(?=${pattern})`];
  const right = [...scope, `(?!${pattern})`];
  // Leave room in a common 8 KB proxy URL limit for range and other filters.
  if (encodeURIComponent(scopeFilter(left) ?? "").length > 6000) return null;
  return [left, right];
}
