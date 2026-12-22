// Numbers as text: full and compact numbers, durations, visitors and visits with their bounds, and a change's text and tone.
import { LOCALE } from "../locale.ts";
import type { MetricKey, StatsNumbers } from "./answers.ts";

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

// In the browser's locale (lib/locale.ts).
const fullFormat = new Intl.NumberFormat(LOCALE);
const compactFormat = new Intl.NumberFormat(LOCALE, {
  notation: "compact",
  maximumSignificantDigits: 3,
});

/** 1,234 */
export const fullNumber = (n: number) => fullFormat.format(n);

/** 999, 5.17K, 10.9K, 1.2M. */
export const compactNumber = (n: number) =>
  Math.abs(n) < 1000 ? fullFormat.format(Math.round(n)) : compactFormat.format(n);

/** 45s, 1m 12s, 1h 5m. */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/**
 * Visitors as the answer allows: the number, or on totals days the range the
 * connector's own numbers allow ("4.1K–4.6K", "at least 4.1K" with no upper
 * bound), only when there is no exact number.
 */
export function visitorsText(n: StatsNumbers): { text: string; estimated: boolean } {
  if (n.visitors !== null) return { text: compactNumber(n.visitors), estimated: false };
  if (typeof n.visitorsAtLeast === "number") {
    const low = compactNumber(n.visitorsAtLeast);
    if (typeof n.visitorsAtMost !== "number") return { text: `at least ${low}`, estimated: true };
    if (n.visitorsAtMost === n.visitorsAtLeast) return { text: low, estimated: false };
    return { text: `${low}–${compactNumber(n.visitorsAtMost)}`, estimated: true };
  }
  return { text: "—", estimated: false };
}

export type Tone = "good" | "bad" | "flat";

/** Which way a number should go: "up" for most, "down" for bounce rate or search position. */
export type Better = "up" | "down";

/** Visits as the answer allows: the number, or the range when rows of several pages were added ("4–6", "at least 4"). */
export function visitsText(n: StatsNumbers): string | null {
  if (n.visits !== null) return compactNumber(n.visits);
  if (typeof n.visitsAtLeast !== "number") return null;
  const low = compactNumber(n.visitsAtLeast);
  if (typeof n.visitsAtMost !== "number") return `at least ${low}`;
  if (n.visitsAtMost === n.visitsAtLeast) return low;
  return `${low}–${compactNumber(n.visitsAtMost)}`;
}

/** Good when the change goes the better way, bad the other way, flat at 0. Null with no change. */
export function toneFor(change: number | null | undefined, better: Better): Tone | null {
  if (change === null || change === undefined || !Number.isFinite(change)) return null;
  if (change === 0) return "flat";
  return change > 0 === (better === "up") ? "good" : "bad";
}

/** Up is good, except for bounce rate. Null when there is no change to show. */
export function changeTone(key: MetricKey, change: number | null | undefined): Tone | null {
  return toneFor(change, key === "bounceRate" ? "down" : "up");
}

/** "14%", "<1%". The arrow shows the sign. */
export function changeText(change: number): string {
  const abs = Math.abs(change);
  const rounded = Math.round(abs);
  if (rounded === 0 && abs > 0) return "<1%";
  return `${fullNumber(rounded)}%`;
}
