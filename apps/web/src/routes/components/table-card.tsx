// /components/table-card: a small table in a card, for rows read one by one
// (sitemaps on the Crawl tabs: Bing's, Google's and both side by side).

import { Note } from "../../components/dashboard/Note.tsx";
import { TableCard } from "../../components/dashboard/TableCard.tsx";
import { bingSitemapRows, bothSitemapRows, gscSitemapRows, sitemapsNote } from "../../lib/crawl.ts";
import {
  bingSitemapsSample,
  bothSitemapsSample,
  gscSitemapsSample,
  SAMPLE_YEAR,
} from "./crawl-sample.ts";
import { Example } from "./showcase.tsx";

export function TableCardExamples() {
  return (
    <>
      <Example
        title="Bing's sitemaps"
        note="The index first (a quiet “index” after its name), then most URLs; a status that isn't Success in red; growth signed (teal up, red down, 0 quiet); the gone sitemap greyed at the end with its day. Since and Submitted hide under 560px of card, Last read under 380px (try Phone)."
      >
        <TableCard
          title="Sitemaps"
          aside="Bing, 1 Dec · 5 sitemaps · 5,755 URLs"
          nameLabel="Sitemap"
          columns={[
            { id: "status", label: "Status" },
            { id: "urls", label: "URLs" },
            { id: "growth", label: "Since 23 Nov", hide: "narrow" },
            { id: "submitted", label: "Submitted", hide: "narrow" },
            { id: "read", label: "Last read", hide: "small" },
          ]}
          rows={bingSitemapRows(bingSitemapsSample, SAMPLE_YEAR)}
          note={sitemapsNote("Bing", 6170, [{ goneOn: "2026-12-01" }]).map((n) => (
            <Note key={n} look="quiet">
              {n}
            </Note>
          ))}
        />
      </Example>
      <Example title="Google's sitemaps" note="Errors and warnings: 0 quiet, more in red.">
        <TableCard
          title="Sitemaps"
          aside="Google · 4 sitemaps · 4,673 URLs"
          nameLabel="Sitemap"
          columns={[
            { id: "urls", label: "URLs" },
            { id: "submitted", label: "Submitted", hide: "narrow" },
            { id: "read", label: "Last read" },
            { id: "errors", label: "Errors", hide: "small" },
            { id: "warnings", label: "Warnings", hide: "small" },
          ]}
          rows={gscSitemapRows(gscSitemapsSample, SAMPLE_YEAR)}
        />
      </Example>
      <Example
        title="Both search engines, first rows only"
        note="limit={2}: “Show all 4” under the rows, and “Show fewer” back. A sitemap one engine doesn't list says “not at Google”, quiet, never 0."
      >
        <TableCard
          title="Sitemaps in both search engines"
          aside="Bing 4 · Google 3 · 1 only at Bing"
          nameLabel="Sitemap"
          columns={[
            { id: "bingUrls", label: "Bing URLs" },
            { id: "googleUrls", label: "Google URLs" },
            { id: "bingRead", label: "Bing read", hide: "narrow" },
            { id: "googleRead", label: "Google read", hide: "narrow" },
          ]}
          rows={bothSitemapRows(bothSitemapsSample, SAMPLE_YEAR)}
          limit={2}
        />
      </Example>
      <Example title="Loading" note="Placeholder rows under the real header.">
        <TableCard
          title="Sitemaps"
          nameLabel="Sitemap"
          columns={[
            { id: "urls", label: "URLs" },
            { id: "read", label: "Last read" },
          ]}
          rows={[]}
          loading
        />
      </Example>
      <Example title="Empty" note="One plain line.">
        <TableCard
          title="Sitemaps"
          nameLabel="Sitemap"
          columns={[{ id: "urls", label: "URLs" }]}
          rows={[]}
          emptyText="Bing lists no sitemaps for this site."
        />
      </Example>
    </>
  );
}
