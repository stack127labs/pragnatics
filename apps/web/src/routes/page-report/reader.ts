// The site reader's failed reads on the Page report. The server's
// `siteReader.readFailures` (optional: older servers leave it out) counts
// reads in a row that failed since the last one that answered, so the
// status the reader keeps (`status`, `lastReadAt`) is from an older read.
// Until the live check answers, the status chip must not claim that old
// answer ("200 OK") when the newest tries couldn't open the page.

import type { LiveCheck, SiteReaderInfo, StatusChip } from "../../lib/page-report.ts";

/** The reader's answer with the optional count of failed reads. */
export type ReaderWithFailures = SiteReaderInfo & { readFailures?: number };

/** Reads in a row that failed: 0 when none, unknown or not a count. */
export function readFailuresOf(reader: SiteReaderInfo | null | undefined): number {
  const n = (reader as ReaderWithFailures | null | undefined)?.readFailures;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * The chips with the status chip set to "Last read failed" while the only
 * status known is the site reader's and its newest reads failed. Once the
 * live check has an answer (or its own "Didn't load"), its chip stands.
 */
export function withReadFailures(
  chips: StatusChip[],
  reader: SiteReaderInfo | null | undefined,
  check: LiveCheck | null,
): StatusChip[] {
  if (check || readFailuresOf(reader) === 0) return chips;
  const failed: StatusChip = {
    id: "status",
    label: "Last read failed",
    tone: "warn",
    section: "indexing",
  };
  return [failed, ...chips.filter((c) => c.id !== "status")];
}

/** The quiet words after "read 3 Dec" in the Indexing section. */
export function readFailuresText(reader: SiteReaderInfo | null | undefined): string | null {
  const n = readFailuresOf(reader);
  if (n === 0) return null;
  return n === 1 ? "the newest try couldn't open it" : `the newest ${n} tries couldn't open it`;
}
