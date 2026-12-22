// Backlinks: what the section shows, the list answer and its summary line.
import { fullNumber } from "../analytics.ts";
import type { PageReport } from "./answers.ts";
import { connectLine } from "./sections.ts";

// ---------------------------------------------------------------------------
// Backlinks
// ---------------------------------------------------------------------------

export type BacklinksView =
  | { state: "list"; total: number; siteCount: number; sites: { domain: string; links: number }[] }
  | { state: "unavailable"; text: string }
  | { state: "connect"; text: string }
  | { state: "none" };

/** Bing reads links weekly for its most-linked pages only: 0 elsewhere isn't "no links". */
export const BACKLINKS_TOP_ONLY =
  "Bing hasn't listed any links to this page. It lists links for a site's most-linked pages only.";

export function backlinksView(report: PageReport): BacklinksView {
  const b = report.backlinks;
  if (b && "unavailable" in b) return { state: "unavailable", text: b.unavailable };
  if (b && "total" in b) {
    if (b.total === 0) return { state: "unavailable", text: BACKLINKS_TOP_ONLY };
    return { state: "list", total: b.total, siteCount: b.siteCount, sites: b.sites };
  }
  const line = connectLine("links", report.sources);
  if (line) return { state: "connect", text: line };
  return { state: "none" };
}

/** GET bing/backlinks?page=KEY: every link Bing lists now, with its anchor text. */
export interface BacklinkListAnswer {
  total: number;
  empty: boolean;
  backlinks: {
    page: string;
    pageKey: string;
    sourceUrl: string;
    anchorText: string | null;
    /** The day Pragnatics first saw the link (or its current anchor text). */
    since: string;
  }[];
}

/** "36 links from 14 sites". */
export const backlinksLine = (total: number, sites: number) =>
  `${fullNumber(total)} ${total === 1 ? "link" : "links"} from ${fullNumber(sites)} ${sites === 1 ? "site" : "sites"}`;
