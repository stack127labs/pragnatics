// Raw data retention in project settings (packages/sync/src/retention.ts):
// which choice removes data, and from which day.

/** Today's date (YYYY-MM-DD) in a time zone. */
function todayIn(timeZone: string, now: Date) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * The first day kept with a limit of `months`: the 1st of the month that many
 * months back from this month, in the project's time zone (the worker's cut).
 * Raw rows of the days before it are saved as daily totals and removed.
 */
export function keptFromDay(months: number, timeZone: string, now = new Date()): string {
  const [y = 0, m = 1] = todayIn(timeZone, now).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 - months, 1)).toISOString().slice(0, 10);
}

/**
 * Whether changing the limit from `from` to `to` (months, or "all" for
 * everything) removes raw rows that are kept now: a limit where there was
 * none, or a shorter one.
 */
export function removesData(from: string, to: string): boolean {
  if (to === "all") return false;
  return from === "all" || Number(to) < Number(from);
}

/** "1 September 2026", in the reader's locale. */
export function dayText(day: string, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));
}

/** GET /api/projects/ID/raw-data/estimate (managers and admins). */
export interface RawDataEstimate {
  connectors: {
    connectorId: string;
    name: string;
    /** The month it is worked out from (YYYY-MM), or null when there is no estimate. */
    month: string | null;
    rawBytes: number;
    totalsBytes: number;
    saves: boolean;
    /** Another site keeps raw rows of the same months (shared monthly partitions). */
    shared?: boolean;
    /** Saving raw rows as totals is paused for this connector, in words. */
    paused?: string | null;
    note?: string;
  }[];
  rawBytes: number;
  totalsBytes: number;
  /** Null: no connector could say. */
  saves: boolean | null;
}

/** "12 MB", "1.4 GB". */
export function bytesText(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

/**
 * Sizes said together, in one unit with the same rounding (the larger
 * size's unit; one decimal under 10), and their difference worked out
 * from the rounded sizes, so the sentence's own sums add up ("4.0 MB of
 * totals for 2.4 MB of raw rows" says 1.6 MB, never 1 MB or 2 MB).
 */
export function bytesPair(a: number, b: number): { a: string; b: string; diff: string } {
  const big = Math.max(a, b);
  const [unit, size] =
    big >= 1024 ** 3 ? ["GB", 1024 ** 3] : big >= 1024 ** 2 ? ["MB", 1024 ** 2] : ["KB", 1024];
  const decimals = unit === "GB" || big / size < 10 ? 1 : 0;
  const round = (n: number) => Number((n / size).toFixed(decimals));
  const ra = round(a);
  const rb = round(b);
  const text = (n: number) => `${n.toFixed(decimals)} ${unit}`;
  const diff = Math.abs(ra - rb);
  return {
    a: text(ra),
    b: text(rb),
    // Too small to show in this unit: said in a smaller one.
    diff: diff > 0 ? text(diff) : bytesText(Math.abs(a - b)),
  };
}

/**
 * What keeping less raw data does to disk space, per month, in words: the raw
 * rows removed against the totals saved instead (an estimate). A site whose
 * saved totals take more than its raw rows is told it uses more space, one
 * whose totals take about as much that it frees little. Then whether other
 * sites keep the space in use, and any connector whose saving is paused.
 */
export function estimateText(e: RawDataEstimate, locale?: string): string[] {
  const known = e.connectors.filter((c) => c.month !== null);
  const paused = e.connectors.flatMap((c) => (c.paused ? [`${c.name}: ${c.paused}`] : []));
  if (e.saves === null || !known.length)
    return [
      e.connectors.find((c) => c.note)?.note ?? "No raw rows stored yet, so no estimate.",
      ...paused,
    ];
  const months = [...new Set(known.map((c) => c.month as string))].map((m) =>
    new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" }).format(
      new Date(`${m}-01T00:00:00Z`),
    ),
  );
  const like = `per month of traffic like ${months.join(" and ")}`;
  const more = e.totalsBytes - e.rawBytes;
  const size = bytesPair(e.rawBytes, e.totalsBytes);
  const lines =
    more > 0
      ? [
          `Keeping less raw data would use more space on this site: about ${size.diff} more ${like} (about ${size.b} of saved totals for about ${size.a} of raw rows; an estimate).`,
        ]
      : e.saves
        ? [
            `Per month of traffic like ${months.join(" and ")}: about ${size.a} of raw rows removed, about ${size.b} of saved totals added, so about ${size.diff} freed (an estimate).`,
          ]
        : [
            `Per month of traffic like ${months.join(" and ")}: about ${size.a} of raw rows removed, about ${size.b} of saved totals added (an estimate).`,
            "Here the saved totals take about as much space as the raw rows they replace, so keeping less raw data frees little disk space.",
          ];
  if (known.some((c) => c.shared))
    lines.push(
      "Another site on this server keeps raw rows of the same months. Raw rows are stored by month for all sites together, so a month's disk space comes back only once every site has removed its raw rows of that month.",
    );
  return [...lines, ...paused];
}
