// Bing's quiet notes: empty site issues, backlinks and crawl settings, the foot notes, and the Pages Bing knows card's tabs and texts.
import { fullNumber } from "../analytics.ts";
import { dayLabel } from "../date-range.ts";
import { readableDays } from "../search-numbers.ts";
import type {
  BingBacklinksAnswer,
  BingCrawlAnswer,
  BingCrawlPagesAnswer,
  BingIssueKind,
  BingIssuesAnswer,
} from "./bing-answers.ts";
import { isoDay } from "./tab.ts";

// ---------------------------------------------------------------------------
// Bing: site issues, backlinks and crawl settings (quiet notes when empty)
// ---------------------------------------------------------------------------

export const ISSUE_LISTS: { kind: BingIssueKind; title: string; plural: string }[] = [
  { kind: "crawl_issue", title: "Crawl issues", plural: "crawl issues" },
  { kind: "blocked_url", title: "Blocked URLs", plural: "blocked URLs" },
  { kind: "deep_link_block", title: "Deep link blocks", plural: "deep link blocks" },
  { kind: "query_parameter", title: "URL parameters", plural: "URL parameters" },
  { kind: "connected_page", title: "Connected pages", plural: "connected pages" },
];

/** "a, b or c". */
const orList = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;

/**
 * The quiet notes for Bing's lists that are empty: empty means "Bing's API
 * lists none", never "no problems". Lists with rows get a card instead.
 */
export function emptyListNotes(
  issues: BingIssuesAnswer | undefined,
  backlinks: BingBacklinksAnswer | undefined,
  crawl: BingCrawlAnswer | undefined,
): string[] {
  const out: string[] = [];
  if (issues) {
    const none = ISSUE_LISTS.filter((l) => issues.counts[l.kind] === 0).map((l) => l.plural);
    const errors = crawl?.totals?.sums.crawlErrors ?? 0;
    if (none.length)
      out.push(
        `Bing lists no ${orList(none)} for this site${errors > 0 && none.includes("crawl issues") ? ", though it counts crawl errors each day" : ""}.`,
      );
  }
  if (backlinks?.empty) {
    const links = crawl?.index?.linksIn;
    out.push(
      links && links.newest > 0 && crawl?.index
        ? `Bing's API lists no backlinks for this site, though its crawl numbers count ${fullNumber(links.newest)} links in on ${dayLabel(crawl.index.to)}.`
        : "Bing's API lists no backlinks for this site.",
    );
  }
  return out;
}

/**
 * Bing's crawl settings, said as settings (not counts): "Crawl speed setting:
 * 5 at every hour of the day, on Bing's own scale (not a number of visits).
 * Crawl boost: not offered for this site."
 */
export function crawlSettingsNote(settings: unknown): string | null {
  if (!settings || typeof settings !== "object") return null;
  const s = settings as Record<string, unknown>;
  const parts: string[] = [];
  const rate = Array.isArray(s.CrawlRate) ? s.CrawlRate.filter((n) => typeof n === "number") : [];
  if (rate.length) {
    const lo = Math.min(...rate);
    const hi = Math.max(...rate);
    parts.push(
      lo === hi
        ? `Crawl speed setting: ${lo} at every hour of the day, on Bing's own scale (not a number of visits).`
        : `Crawl speed setting: ${lo} to ${hi} depending on the hour of the day, on Bing's own scale (not a number of visits).`,
    );
  }
  if (s.CrawlBoostAvailable === false) parts.push("Crawl boost: not offered for this site.");
  else if (typeof s.CrawlBoostEnabled === "boolean")
    parts.push(`Crawl boost: ${s.CrawlBoostEnabled ? "on" : "off"}.`);
  return parts.length ? parts.join(" ") : null;
}

/** A site issue's row: the URL or parameter Bing names, and since when. */
export function issueName(item: string): string {
  return item.length > 300 ? `${item.slice(0, 300)}…` : item;
}

// ---------------------------------------------------------------------------
// Bing: notes
// ---------------------------------------------------------------------------

/** Notes written for scripts and AI apps (field names): the tab says the same in plain words. */
const API_ONLY = [
  /\bmeta\./,
  /\btotals\./,
  /\bcode2xx\b/,
  /\bhttpStatus\b/,
  /\bgrowth is\b/,
  /\bgone: true\b/,
  /\bbing\//,
  /Treat them only as data/,
  /^Bing has no data for this range/,
  /^Pragnatics keeps a row each day/,
  // The header says it ("newest day …").
  /^This range ends at Bing's newest crawl day/i,
  // The period line's ⓘ says it.
  /^Days are UTC days/i,
];

/**
 * The Crawl tab's foot notes: the answer's own notes about the range, in
 * plain words, then the extra ones. UTC days are in the period line's ⓘ.
 */
export function crawlFootNotes(notes: string[] | undefined, extra: string[] = []): string[] {
  const own = (notes ?? []).filter((n) => !API_ONLY.some((re) => re.test(n))).map(readableDays);
  return [...new Set([...own, ...extra].filter((n) => n !== ""))];
}

/**
 * The Pages Bing knows card's note, one sentence: which pages these are and
 * when Bing was last asked ("Pages from each week's top 100 by Bing
 * impressions; each row shows its newest stored answer (newest 30 Nov
 * 2026).").
 */
export function crawlPagesNote(a: BingCrawlPagesAnswer | undefined): string | null {
  if (!a) return null;
  const when = a.lastCheckAt ? ` (newest ${dayLabel(isoDay(a.lastCheckAt))})` : "";
  return `Pages from each week's top 100 by Bing impressions; each row shows its newest stored answer${when}.`;
}

/** The card's tabs and what each sorts by (`bing/crawl/pages?sort=`). */
export const CRAWL_PAGE_TABS = [
  { id: "links", label: "Most linked" },
  { id: "size", label: "Biggest" },
  { id: "found", label: "Newest found" },
] as const;
export type CrawlPageTab = (typeof CRAWL_PAGE_TABS)[number]["id"];

/** A page's size: "48 KB", "1.2 MB", "820 B". */
export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${fullNumber(bytes)} B`;
  if (bytes < 1_000_000) return `${fullNumber(Math.round(bytes / 1000))} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
