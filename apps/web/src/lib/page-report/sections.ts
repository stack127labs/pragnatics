// The report's sections, the line asking to connect a missing source, and the status chips under the title.
import type { BingInfo, BingStatus, LiveCheck, PageReport, PageReportSources } from "./answers.ts";
import { checkProblem } from "./live-check.ts";

// ---------------------------------------------------------------------------
// Sections and what each one needs
// ---------------------------------------------------------------------------

export const SECTIONS = [
  { id: "traffic", label: "Traffic" },
  { id: "search", label: "Search" },
  { id: "indexing", label: "Indexing" },
  { id: "links", label: "Links" },
  { id: "revenue", label: "Revenue" },
  { id: "technical", label: "Technical" },
  { id: "seo", label: "SEO" },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];

/** The element id a jump link and a chip go to. */
export const sectionAnchor = (id: SectionId) => `page-report-${id}`;

/**
 * The one line a section shows when its source isn't connected; null when
 * it can show. Technical and SEO read the page itself, so they always can.
 */
export function connectLine(id: SectionId, sources: PageReportSources | undefined): string | null {
  const s = sources;
  switch (id) {
    case "traffic":
      return s?.analytics
        ? null
        : "Connect Umami, Google Analytics or the Pragnatics tag to see this page's visitors.";
    case "search":
      return s?.gsc || s?.bing
        ? null
        : "Connect Google Search Console or Bing to see this page's clicks and search terms.";
    case "indexing":
      return s?.gsc || s?.bing || s?.siteReader
        ? null
        : "Connect Google Search Console to see whether this page is indexed, or Bing to see its crawl data.";
    case "revenue":
      return s?.ads ? null : "Connect an ad network to see this page's revenue.";
    case "links":
      return s?.bing
        ? null
        : s?.gsc
          ? "Google's API gives no backlinks. Connect Bing to see the sites that link here."
          : "Connect Bing to see the sites that link here.";
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// The chips under the title
// ---------------------------------------------------------------------------

export type Tone = "good" | "warn" | "bad" | "neutral";

export interface StatusChip {
  id: string;
  label: string;
  tone: Tone;
  /** The section the chip jumps to. */
  section?: SectionId;
  /** A page group: its dashboard. */
  groupId?: string;
}

const STATUS_NAMES: Record<number, string> = {
  200: "OK",
  301: "Moved",
  302: "Found",
  303: "See other",
  304: "Not modified",
  307: "Moved for now",
  308: "Moved",
  400: "Bad request",
  401: "Needs sign-in",
  403: "Forbidden",
  404: "Not found",
  410: "Gone",
  429: "Too many requests",
  500: "Server error",
  502: "Bad gateway",
  503: "Unavailable",
  504: "Timed out",
};

/** "200 OK", "404 Not found", "503". */
export const statusText = (status: number) =>
  STATUS_NAMES[status] ? `${status} ${STATUS_NAMES[status]}` : String(status);

export const statusTone = (status: number | null | undefined): Tone =>
  typeof status !== "number" || status <= 0
    ? "neutral"
    : status < 300
      ? "good"
      : status < 400
        ? "warn"
        : "bad";

/**
 * The address asked redirects: its first answer was a redirect (3xx) and the
 * check went on to another address. `status` is that first answer; the rest of
 * the check (the final status, title, SEO details) is the final address's.
 */
export function redirectOf(c: LiveCheck | null): { status: number; to: string } | null {
  const first = c?.chain[0];
  if (!c || !first || c.chain.length < 2 || first.status < 300 || first.status >= 400) return null;
  return { status: first.status, to: c.finalUrl ?? (c.chain.at(-1) as { url: string }).url };
}

/**
 * The chips, in order: the status (the live check's, else the site
 * reader's), Google's and Bing's index, the sitemap, then a chip per page
 * group. Problems are amber or red. Sources not connected have no chip.
 */
export function statusChips(report: PageReport, check: LiveCheck | null): StatusChip[] {
  const chips: StatusChip[] = [];
  const problem = check ? checkProblem(check) : null;
  if (problem?.unread)
    chips.push({
      id: "status",
      label: problem.tooBig ? "Too large to read" : "Didn't load",
      tone: "bad",
      section: "technical",
    });
  else if (redirectOf(check)) {
    // The address asked is a redirect: its own status, not the final page's 200.
    const moved = redirectOf(check) as { status: number };
    chips.push({
      id: "status",
      label: statusText(moved.status),
      tone: "warn",
      section: "technical",
    });
  } else {
    const status = check?.status ?? report.siteReader?.status ?? null;
    if (typeof status === "number" && status > 0)
      chips.push({
        id: "status",
        label: statusText(status),
        tone: statusTone(status),
        section: "technical",
      });
  }
  if (report.sources.gsc) {
    const indexed = report.google?.indexed;
    chips.push({
      id: "google",
      label:
        indexed === true
          ? "Indexed by Google"
          : indexed === false
            ? "Not indexed by Google"
            : report.google?.inspectedAt
              ? "Google: inspected, state unknown"
              : "Google: not inspected",
      tone: indexed === true ? "good" : indexed === false ? "warn" : "neutral",
      section: "indexing",
    });
  }
  if (report.sources.bing) {
    const status = report.bing?.status ?? null;
    chips.push({
      id: "bing",
      label: BING_CHIP[status ?? "none"],
      tone: status === "in_results" ? "good" : "neutral",
      section: "indexing",
    });
  }
  // A redirect or an error page doesn't belong in a sitemap: "not in sitemap" is only a problem for a live page.
  const live =
    !redirectOf(check) &&
    !((check?.status ?? report.siteReader?.status ?? 0) >= 400) &&
    !report.siteReader?.redirectTo;
  if (report.siteReader)
    chips.push(
      report.siteReader.inSitemap
        ? { id: "sitemap", label: "In sitemap", tone: "neutral", section: "indexing" }
        : {
            id: "sitemap",
            label: "Not in sitemap",
            tone: live ? "warn" : "neutral",
            section: "indexing",
          },
    );
  for (const g of report.groups)
    chips.push({ id: `group-${g.id}`, label: g.name, tone: "neutral", groupId: g.id });
  return chips;
}

/** The Bing chip. Bing gives no index status per page, so never "not indexed". */
const BING_CHIP: Record<BingStatus | "none", string> = {
  in_results: "In Bing results",
  crawled: "Crawled by Bing",
  discovered: "Discovered by Bing",
  none: "Bing: no data yet",
};

/** The Bing card's line: what Bing's numbers show, honestly. */
export const BING_STATUS_TEXT: Record<BingStatus | "none", string> = {
  in_results: "Shown in Bing search results",
  crawled: "Crawled by Bing",
  discovered: "Found by Bing, no crawl date given",
  none: "Bing hasn't given search or crawl data for this page",
};

export const bingStatusText = (bing: BingInfo | null | undefined) =>
  BING_STATUS_TEXT[bing?.status ?? "none"];
