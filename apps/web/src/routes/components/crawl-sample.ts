// Made-up numbers in the shape of the Crawl tabs' answers (a mid-size site, 1 Dec
// 2026), for the Stacked bar and Table card examples. No API calls.

import type {
  BingSitemap,
  BothSitemapsAnswer,
  GscInspectionSummary,
  GscSitemap,
} from "../../lib/crawl.ts";

export const SAMPLE_YEAR = "2026";

export const httpSample = {
  day: "2026-11-29",
  total: 36309,
  codes: [
    { code: "2xx" as const, count: 33169, share: 0.9135 },
    { code: "301" as const, count: 1308, share: 0.036 },
    { code: "302" as const, count: 0, share: 0 },
    { code: "4xx" as const, count: 540, share: 0.0149 },
    { code: "5xx" as const, count: 10, share: 0.0003 },
    { code: "other" as const, count: 1282, share: 0.0353 },
  ],
};

export const inspectionSample: GscInspectionSummary = {
  asOf: "2026-11-24",
  lastCheckAt: "2026-12-01T03:12:00.000Z",
  total: 12,
  statuses: [
    { status: "indexed", label: "Indexed", count: 1, share: 0.0833, reasons: [] },
    { status: "redirect", label: "Redirect", count: 2, share: 0.1667, reasons: [] },
    {
      status: "not_indexed",
      label: "Not indexed",
      count: 1,
      share: 0.0833,
      reasons: [{ coverageState: "Crawled - currently not indexed", count: 1 }],
    },
    { status: "unknown", label: "Unknown to Google", count: 8, share: 0.6667, reasons: [] },
    { status: "other", label: "No answer", count: 0, share: 0, reasons: [] },
  ],
  attention: [],
};

const B = "https://example.com";
const bingRow = (
  path: string,
  urlCount: number,
  growth: number,
  read: string,
  extra: Partial<BingSitemap> = {},
): BingSitemap => ({
  url: B + path,
  day: "2026-12-01",
  type: "Sitemap",
  status: "Success",
  urlCount,
  isIndex: false,
  submittedAt: "2026-02-12T00:00:00.000Z",
  lastCrawledAt: read,
  gone: false,
  goneOn: null,
  firstSeen: "2026-11-23",
  startDay: "2026-11-23",
  startCount: urlCount - growth,
  growth,
  ...extra,
});

export const bingSitemapsSample: BingSitemap[] = [
  bingRow("/sitemap.xml", 6170, 549, "2026-11-29T10:46:00.000Z", {
    isIndex: true,
    type: "Sitemap Index",
  }),
  bingRow("/sitemaps/blog.xml", 2690, 79, "2026-11-28T10:01:00.000Z"),
  bingRow("/sitemaps/articles.xml", 1887, 196, "2026-11-28T16:50:00.000Z"),
  bingRow("/sitemaps/stats.xml", 1152, -1, "2026-11-29T13:45:00.000Z"),
  bingRow("/sitemaps/main.xml", 22, 0, "2026-11-29T05:41:00.000Z"),
  bingRow("/sitemaps/authors.xml", 4, 0, "2026-11-29T09:04:00.000Z", { status: "Pending" }),
  bingRow("/sitemaps/products.xml", 1774, 0, "2026-11-28T13:03:00.000Z", {
    gone: true,
    goneOn: "2026-12-01",
  }),
];

export const gscSitemapsSample: GscSitemap[] = [
  ["/sitemaps/blog.xml", 2273, "2026-11-04", 0],
  ["/sitemaps/articles.xml", 1226, "2026-11-04", 0],
  ["/sitemaps/docs.xml", 1160, "2026-11-30", 3],
  ["/sitemaps/checklists.xml", 14, "2026-12-01", 0],
].map(([path, urls, read, errors]) => ({
  path: B + path,
  day: "2026-12-01",
  type: "SITEMAP",
  isIndex: false,
  isPending: false,
  lastSubmitted: "2026-11-04T09:12:00.000Z",
  lastDownloaded: `${read}T07:30:00.000Z`,
  warnings: 0,
  errors: Number(errors),
  urls: Number(urls),
  gone: false,
  goneOn: null,
}));

export const bothSitemapsSample: BothSitemapsAnswer = {
  connectors: { bing: null, gsc: null },
  totals: {
    bing: { sitemaps: 4, urls: 5729 },
    google: { sitemaps: 3, urls: 4659 },
    onlyBing: 1,
    onlyGoogle: 0,
  },
  sitemaps: [
    ["/sitemap.xml", 6170, null, true],
    ["/sitemaps/blog.xml", 2690, 2273, false],
    ["/sitemaps/articles.xml", 1887, 1226, false],
    ["/sitemaps/stats.xml", 1152, 1160, false],
  ].map(([path, bing, google, isIndex]) => ({
    path: String(path),
    bing: {
      listed: true,
      url: `${B}${path}`,
      isIndex: Boolean(isIndex),
      urlCount: Number(bing),
      status: "Success",
      lastCrawledAt: "2026-11-29T10:00:00.000Z",
    },
    google:
      google === null
        ? {
            listed: false,
            url: null,
            isIndex: false,
            urls: null,
            errors: null,
            warnings: null,
            lastDownloaded: null,
          }
        : {
            listed: true,
            url: `${B}${path}`,
            isIndex: false,
            urls: Number(google),
            errors: 0,
            warnings: 0,
            lastDownloaded: "2026-11-04T07:30:00.000Z",
          },
  })),
};
