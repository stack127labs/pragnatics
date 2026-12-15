// Made-up numbers for the components page (/components). Fixed: the same
// every time, no API calls. The daily series are built from a weekly pattern
// with a little fixed noise, so they look like a real site's 30 days.

import { compactNumber, duration, fullNumber } from "../../lib/analytics.ts";
import type { QuickGlanceMetric, SeriesPoint } from "../../lib/quick-glance.ts";

export const PERIOD = "Last 30 days vs the 30 days before";
export const CURRENT = "Last 30 days";
export const EARLIER = "30 days before";

const DAYS = 30;
/** The period: 30 Oct to 28 Nov 2026; the earlier one: 30 Sep to 29 Oct. */
const CURRENT_START = Date.UTC(2026, 9, 30);
const EARLIER_START = Date.UTC(2026, 8, 30);

const dayAt = (start: number, i: number) =>
  new Date(start + i * 86_400_000).toISOString().slice(0, 10);

// Mon … Sun, as traffic usually goes: busy midweek, quiet at the weekend.
const WEEK = [1.06, 1.08, 1.05, 1.02, 0.97, 0.86, 0.9];

/** 30 daily values around `base`, drifting by `drift` (0.1 = 10% lower by the end). */
function wave(base: number, seed: number, drift: number, digits = 0): number[] {
  return Array.from({ length: DAYS }, (_, i) => {
    const weekday = (new Date(CURRENT_START + i * 86_400_000).getUTCDay() + 6) % 7;
    const noise = 1 + (((i * 37 + seed * 11) % 13) - 6) / 90;
    const v = base * (WEEK[weekday] ?? 1) * noise * (1 - (drift * i) / DAYS);
    const f = 10 ** digits;
    return Math.round(v * f) / f;
  });
}

const points = (start: number, values: (number | null)[]): SeriesPoint[] =>
  values.map((value, i) => ({ time: dayAt(start, i), value }));

const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
const mean = (v: number[]) => (v.length ? sum(v) / v.length : 0);
const pct = (now: number, was: number) => (was === 0 ? null : ((now - was) / was) * 100);

const percent = (digits: number) => (v: number) => `${v.toFixed(digits)}%`;
const oneDecimal = (v: number) => v.toFixed(1);
const shortDuration = (v: number) => (v === 0 ? "0" : duration(v));

interface Build {
  id: string;
  label: string;
  better?: "up" | "down";
  now: number[];
  was: number[] | null;
  /** How the period's total comes from the days: added up or the average. */
  total?: "sum" | "mean";
  /** Writes the tile's value. */
  text: (v: number) => string;
  formatValue?: (v: number) => string;
  formatAxis?: (v: number) => string;
}

function metric(b: Build): QuickGlanceMetric {
  const total = b.total === "mean" ? mean : sum;
  const now = total(b.now);
  const was = b.was ? total(b.was) : null;
  return {
    id: b.id,
    label: b.label,
    value: b.text(now),
    earlier: was === null ? null : b.text(was),
    change: was === null ? null : pct(now, was),
    better: b.better ?? "up",
    current: points(CURRENT_START, b.now),
    earlierSeries: b.was ? points(EARLIER_START, b.was) : [],
    formatValue: b.formatValue ?? fullNumber,
    formatAxis: b.formatAxis ?? compactNumber,
  };
}

// ---------------------------------------------------------------------------
// Website: Visitors, Visits, Views, Bounce rate, Visit duration
// ---------------------------------------------------------------------------

const visitors = (now: number[], was: number[] | null) =>
  metric({ id: "visitors", label: "Visitors", now, was, text: compactNumber });
const visits = (now: number[], was: number[] | null) =>
  metric({ id: "visits", label: "Visits", now, was, text: compactNumber });
const views = (now: number[], was: number[] | null) =>
  metric({ id: "views", label: "Views", now, was, text: compactNumber });
const bounce = (now: number[], was: number[] | null) =>
  metric({
    id: "bounce",
    label: "Bounce rate",
    better: "down",
    now,
    was,
    total: "mean",
    text: (v) => `${Math.round(v)}%`,
    formatValue: percent(1),
    formatAxis: percent(0),
  });
const visitDuration = (now: number[], was: number[] | null) =>
  metric({
    id: "duration",
    label: "Visit duration",
    now,
    was,
    total: "mean",
    text: duration,
    formatValue: duration,
    formatAxis: shortDuration,
  });

/** 1. A normal month: 41.3K visitors, down 10%; bounce rate up (worse). */
export const website: QuickGlanceMetric[] = [
  visitors(wave(1380, 1, 0.08), wave(1530, 7, 0.02)),
  visits(wave(5200, 2, 0.08), wave(5830, 8, 0.02)),
  views(wave(10300, 3, 0.12), wave(13700, 9, 0.02)),
  bounce(wave(50, 4, -0.05, 1), wave(46.7, 10, 0.02, 1)),
  visitDuration(wave(148, 5, 0.06), wave(163, 11, 0.02)),
];

/** 4. Bounce rate has no number (the connector doesn't give one); visit duration has no earlier period. */
export const websiteMissing: QuickGlanceMetric[] = [
  website[0] as QuickGlanceMetric,
  website[1] as QuickGlanceMetric,
  website[2] as QuickGlanceMetric,
  {
    ...bounce([], null),
    value: null,
    current: points(
      CURRENT_START,
      Array.from({ length: DAYS }, () => null),
    ),
  },
  visitDuration(wave(148, 5, 0.06), null),
];

/**
 * 13. A year by week on totals days where GA4 couldn't be asked for some
 * weeks: those visitors are a range (lowest to highest), drawn as a band;
 * the year before has ranged weeks too, drawn in its grey.
 */
const WEEKS = 30;
export const weeklyRanges: QuickGlanceMetric[] = (() => {
  const weekAt = (i: number) =>
    new Date(Date.UTC(2026, 4, 4) + i * 7 * 86_400_000).toISOString().slice(0, 10);
  const exact = Array.from({ length: WEEKS }, (_, i) =>
    Math.round(9000 * (1 + ((i * 7) % 11) / 30) * (1 + i / 60)),
  );
  // Weeks 5 to 12 and 20 to 27: the biggest page alone at least, both pages added at most.
  const ranged = (i: number) => (i >= 5 && i <= 12) || (i >= 20 && i <= 27);
  const current: SeriesPoint[] = exact.map((v, i) =>
    ranged(i)
      ? {
          time: weekAt(i),
          value: null,
          range: { low: Math.round(v * 0.66), high: Math.round(v * 1.12) },
        }
      : { time: weekAt(i), value: v },
  );
  // The year before: exact, but weeks 8 to 15 a range too (its own grey band).
  const earlierSeries: SeriesPoint[] = exact.map((v, i) => {
    const was = Math.round(v * 0.82);
    return i >= 8 && i <= 15
      ? {
          time: weekAt(i - 52),
          value: null,
          range: { low: Math.round(was * 0.7), high: Math.round(was * 1.1) },
        }
      : { time: weekAt(i - 52), value: was };
  });
  const base = website[0] as QuickGlanceMetric;
  return [
    {
      ...base,
      value: "246K–318K",
      earlier: null,
      change: null,
      current,
      earlierSeries,
      formatValue: compactNumber,
    },
    ...website.slice(1).map((m) => ({ ...m, earlier: null, change: null, earlierSeries: [] })),
  ];
})();

/**
 * 14. One week alone as a range (a range cut to part of one week): no
 * neighbour joins it to the line, so it is a short vertical bar from lowest
 * to highest, for the year before too.
 */
export const oneRangedWeek: QuickGlanceMetric[] = (() => {
  const base = website[0] as QuickGlanceMetric;
  return [
    {
      ...base,
      value: "6.1K–9.4K",
      earlier: null,
      change: null,
      current: [{ time: "2026-11-23", value: null, range: { low: 6100, high: 9400 } }],
      earlierSeries: [{ time: "2025-11-24", value: null, range: { low: 5200, high: 8100 } }],
      formatValue: compactNumber,
    },
    ...website.slice(1).map((m) => ({
      ...m,
      earlier: null,
      change: null,
      current: m.current.slice(-1),
      earlierSeries: [],
    })),
  ];
})();

/** 8. An empty period: every day 0, so every tile is 0 and there is no change. */
const zeros = () => Array.from({ length: DAYS }, () => 0);
export const websiteEmpty: QuickGlanceMetric[] = [
  visitors(zeros(), zeros()),
  visits(zeros(), zeros()),
  views(zeros(), zeros()),
  bounce(zeros(), zeros()),
  visitDuration(zeros(), zeros()),
];

// ---------------------------------------------------------------------------
// Search: Clicks, Impressions, CTR, Position (lower is better)
// ---------------------------------------------------------------------------

const clicksNow = wave(1270, 2, -0.06);
const clicksWas = wave(1180, 5, 0.01);
const impressionsNow = wave(41_300, 3, -0.04);
const impressionsWas = wave(39_800, 6, 0.01);
const ctr = (clicks: number[], impressions: number[]) =>
  clicks.map((c, i) => Math.round((c / (impressions[i] ?? 1)) * 1000) / 10);

/** 2. Four search numbers; position going down is good. */
export const search: QuickGlanceMetric[] = [
  metric({ id: "clicks", label: "Clicks", now: clicksNow, was: clicksWas, text: compactNumber }),
  metric({
    id: "impressions",
    label: "Impressions",
    now: impressionsNow,
    was: impressionsWas,
    text: compactNumber,
  }),
  metric({
    id: "ctr",
    label: "CTR",
    now: ctr(clicksNow, impressionsNow),
    was: ctr(clicksWas, impressionsWas),
    total: "mean",
    text: percent(1),
    formatValue: percent(1),
    formatAxis: percent(1),
  }),
  metric({
    id: "position",
    label: "Position",
    better: "down",
    now: wave(13.1, 4, 0.04, 1),
    was: wave(14.6, 7, 0.01, 1),
    total: "mean",
    text: oneDecimal,
    formatValue: oneDecimal,
    formatAxis: (v) => String(Math.round(v)),
  }),
];

/** 9. Two numbers only (Bing). */
export const bing: QuickGlanceMetric[] = [
  metric({
    id: "clicks",
    label: "Clicks",
    now: wave(212, 3, -0.02),
    was: wave(190, 4, 0),
    text: compactNumber,
  }),
  metric({
    id: "impressions",
    label: "Impressions",
    now: wave(9_850, 5, 0.03),
    was: wave(9_900, 6, 0),
    text: compactNumber,
  }),
];

// ---------------------------------------------------------------------------
// 5. No change: a GitHub repo where nothing moved (three numbers: the first takes a row on phones)
// ---------------------------------------------------------------------------

/** The same days in the other order: the same total, so the change is exactly 0%. */
const reversed = (v: number[]) => [...v].reverse();
const starsNow = wave(14, 3, 0.1);
const forksNow = wave(3, 4, 0);
const issuesNow = wave(5, 5, -0.1);

export const github: QuickGlanceMetric[] = [
  metric({
    id: "stars",
    label: "Stars gained",
    now: starsNow,
    was: reversed(starsNow),
    text: fullNumber,
  }),
  metric({ id: "forks", label: "Forks", now: forksNow, was: reversed(forksNow), text: fullNumber }),
  metric({
    id: "issues",
    label: "Issues opened",
    better: "down",
    now: issuesNow,
    was: reversed(issuesNow),
    text: fullNumber,
  }),
];

// ---------------------------------------------------------------------------
// 6. Very big and very small numbers, and a long label (six numbers, GA4 and search mixed)
// ---------------------------------------------------------------------------

const bigImpressions = wave(413_000, 2, -0.05);
const bigClicks = wave(1_270, 3, -0.02);

export const extremes: QuickGlanceMetric[] = [
  metric({
    id: "impressions",
    label: "Impressions",
    now: bigImpressions,
    was: wave(371_000, 4, 0),
    text: compactNumber,
  }),
  metric({
    id: "clicks",
    label: "Clicks",
    now: bigClicks,
    was: wave(1_310, 5, 0),
    text: compactNumber,
  }),
  metric({
    id: "ctr",
    label: "CTR",
    now: ctr(bigClicks, bigImpressions),
    was: ctr(wave(1_310, 5, 0), wave(371_000, 4, 0)),
    total: "mean",
    text: percent(1),
    formatValue: percent(2),
    formatAxis: percent(1),
  }),
  metric({
    id: "position",
    label: "Position",
    better: "down",
    now: wave(8.7, 6, 0.02, 1),
    was: wave(8.8, 7, 0, 1),
    total: "mean",
    text: oneDecimal,
    formatValue: oneDecimal,
    formatAxis: (v) => String(Math.round(v)),
  }),
  metric({
    id: "engagement",
    label: "Average engagement time per active user",
    now: wave(64, 8, 0.03),
    was: wave(61, 9, 0),
    total: "mean",
    text: duration,
    formatValue: duration,
    formatAxis: shortDuration,
  }),
  metric({
    id: "events",
    label: "Key events",
    now: wave(41, 10, -0.1),
    was: wave(29, 11, 0),
    text: compactNumber,
  }),
];

// ---------------------------------------------------------------------------
// Top list (/components/top-list)
// ---------------------------------------------------------------------------

/** One row of a sample list; `mark` is the letter of a source's icon. */
export interface SampleRow {
  name: string;
  value: number | null;
  href?: string;
  mark?: string;
}

const rowsOf = (pairs: [string, number | null][]): SampleRow[] =>
  pairs.map(([name, value]) => ({ name, value }));

/** 1. Pages, Entry and Exit: a different list on each tab. */
export const pagesByTab: Record<string, SampleRow[]> = {
  pages: rowsOf([
    ["/", 4210],
    ["/blog/first-post", 2984],
    ["/blog/second-post", 1760],
    ["/products/trail-runner-99", 1102],
    ["/blog", 874],
    ["/reviews/running-shoes", 640],
    ["/about", 312],
    ["/privacy", 96],
  ]),
  entry: rowsOf([
    ["/blog/first-post", 2410],
    ["/", 1980],
    ["/blog/second-post", 1312],
    ["/products/trail-runner-99", 820],
    ["/reviews/running-shoes", 402],
    ["/blog", 233],
  ]),
  exit: rowsOf([
    ["/blog/first-post", 2050],
    ["/blog/second-post", 1190],
    ["/", 1104],
    ["/blog", 610],
    ["/products/trail-runner-99", 588],
    ["/privacy", 71],
  ]),
};

/** 2. Sources, each with its letter mark and a link to the site. */
export const sources: SampleRow[] = [
  { name: "google.com", value: 6120, mark: "G", href: "https://www.google.com" },
  { name: "Direct", value: 2430, mark: "→" },
  { name: "bing.com", value: 980, mark: "b", href: "https://www.bing.com" },
  { name: "reddit.com", value: 652, mark: "r", href: "https://www.reddit.com" },
  { name: "youtube.com", value: 410, mark: "▶", href: "https://www.youtube.com" },
  { name: "duckduckgo.com", value: 168, mark: "D", href: "https://duckduckgo.com" },
  { name: "t.co", value: 74, mark: "X", href: "https://t.co" },
];

/** 3. Countries by ISO code (the page shows the flag and the name). */
export const countries: { code: string; value: number }[] = [
  { code: "US", value: 8420 },
  { code: "IN", value: 3115 },
  { code: "GB", value: 1460 },
  { code: "PH", value: 1102 },
  { code: "BR", value: 940 },
  { code: "CA", value: 655 },
  { code: "DE", value: 402 },
  { code: "AU", value: 318 },
];

/** 4. 34 pages: ten show, View all has the rest. */
const TOPICS = [
  "running-shoes",
  "trail-running",
  "marathon-training",
  "hiking-boots",
  "yoga-mats",
  "home-workouts",
  "cycling-gear",
  "swimming",
  "tennis-rackets",
  "climbing",
  "camping",
  "fitness-trackers",
  "protein-snacks",
  "stretching",
  "rowing",
  "pilates",
  "triathlon",
];
export const manyPages: SampleRow[] = TOPICS.flatMap((topic, i) => [
  { name: `/blog/${topic}`, value: Math.round(5200 / (i + 1) ** 0.9) },
  { name: `/reviews/${topic}`, value: Math.round(1300 / (i + 1) ** 0.8) },
]);

/** 5. Long page addresses (cut short, the whole one on hover). */
export const longPages: SampleRow[] = rowsOf([
  ["/blog/a-complete-guide-to-choosing-running-shoes-for-every-season-of-2026", 1760],
  ["/guides/running/how-to-train-for-your-first-marathon-without-injury-step-by-step", 1204],
  ["/?utm_source=newsletter&utm_medium=email&utm_campaign=black-friday-2026-running-shoes", 655],
  ["/products/trail-runner-99", 410],
  ["/a-very-long-single-word-page-name-without-any-spaces-or-breaks-at-all-anywhere", 96],
]);

/** 6. 12.5M down to 3, out of a total of 31M (more rows than shown). */
export const bigAndSmall: SampleRow[] = rowsOf([
  ["Google Discover", 12_500_000],
  ["Google Search", 6_840_000],
  ["Google News", 1_090_000],
  ["Bing", 125_000],
  ["DuckDuckGo", 2_984],
  ["Ecosia", 41],
  ["Yandex", 3],
]);
export const BIG_TOTAL = 31_000_000;

/** 7. A row with no value (the connector didn't give one): last, "—", no bar. */
export const withMissing: SampleRow[] = rowsOf([
  ["Organic search", 5340],
  ["Direct", 2430],
  ["(not set)", null],
  ["Referral", 1210],
  ["Social", 640],
]);

/** 8. A short list. */
export const fewRows: SampleRow[] = rowsOf([
  ["Desktop", 6120],
  ["Mobile", 4890],
  ["Tablet", 312],
]);

// ---------------------------------------------------------------------------
// Full list (/components/full-list, and View all on /components/top-list)
// ---------------------------------------------------------------------------

/** One row of a sample full list: Visitors, Bounce rate (%) and Visit duration (s); null when not given. */
export interface SampleFullRow {
  name: string;
  href?: string;
  mark?: string;
  visitors: number | null;
  bounce: number | null;
  duration: number | null;
}

/** A fixed, made-up spread: big at the top, a long tail, the numbers varying a little. */
function tail(names: string[], top: number, seed: number): SampleFullRow[] {
  return names.map((name, i) => ({
    name,
    visitors: Math.max(1, Math.round(top / (i + 1) ** 1.05)),
    bounce: 30 + ((i * 37 + seed * 13) % 71),
    duration: (i * 53 + seed * 29) % 9 === 0 ? 0 : 8 + ((i * 97 + seed * 41) % 290),
  }));
}

const SITES = [
  "reddit.com",
  "youtube.com",
  "duckduckgo.com",
  "t.co",
  "chatgpt.com",
  "selfh.st",
  "news.ycombinator.com",
  "github.com",
  "producthunt.com",
  "linkedin.com",
  "facebook.com",
  "instagram.com",
  "discord.com",
  "substack.com",
  "medium.com",
  "dev.to",
  "stackoverflow.com",
  "ecosia.org",
  "yandex.ru",
  "baidu.com",
  "perplexity.ai",
  "kagi.com",
  "brave.com",
  "pinterest.com",
  "tiktok.com",
  "twitch.tv",
  "quora.com",
  "wikipedia.org",
  "telegram.org",
  "whatsapp.com",
];
const SOURCE_NAMES = [
  "google.com",
  "Direct",
  "bing.com",
  ...SITES,
  ...Array.from(
    { length: 167 },
    (_, i) => `${SITES[i % SITES.length]?.split(".")[0]}-mirror-${i + 1}.net`,
  ),
];

/** About 200 sources, the top ones with a letter mark and a link. */
export const fullSources: SampleFullRow[] = tail(SOURCE_NAMES, 6120, 1).map((r) => ({
  ...r,
  mark: r.name === "Direct" ? "→" : r.name[0]?.toUpperCase(),
  href: r.name === "Direct" ? undefined : `https://${r.name}`,
}));

export const fullChannels: SampleFullRow[] = tail(
  [
    "Organic search",
    "Direct",
    "Referral",
    "Social",
    "Email",
    "Paid search",
    "Display",
    "Affiliates",
    "Video",
    "Organic shopping",
    "(not set)",
  ],
  5340,
  2,
);

export const fullUtm: SampleFullRow[] = tail(
  Array.from(
    { length: 64 },
    (_, i) =>
      [
        "newsletter",
        "twitter",
        "reddit-ad",
        "partner",
        "black-friday",
        "yt-description",
        "discord",
        "podcast",
      ][i % 8] + (i < 8 ? "" : `-${Math.floor(i / 8) + 1}`),
  ),
  1104,
  3,
);

/** Long page addresses, each a link to a made-up site. */
export const fullPages: SampleFullRow[] = tail(
  [
    "/",
    "/blog/a-complete-guide-to-choosing-running-shoes-for-every-season-of-2026",
    "/guides/running/how-to-train-for-your-first-marathon-without-injury-step-by-step",
    "/?utm_source=newsletter&utm_medium=email&utm_campaign=black-friday-2026-running-shoes",
    "/a-very-long-single-word-page-name-without-any-spaces-or-breaks-at-all-anywhere",
    ...TOPICS.flatMap((g) => [
      `/blog/${g}`,
      `/reviews/${g}`,
      `/guides/${g}/beginners-guide-every-step-explained`,
      `/docs/${g}`,
      `/news/${g}`,
      `/prices/${g}`,
      `/updates/${g}`,
      `/stores/${g}`,
      `/faq/${g}`,
      `/guides/${g}/best-picks`,
      `/guides/${g}/how-to-get-started-fast`,
    ]),
  ],
  4210,
  4,
).map((r) => ({ ...r, href: `https://example.com${r.name}` }));

/**
 * Pages from a connector with only daily totals: bounce rate and duration
 * only for some rows ("—" for the rest, sorted last). A column with no values
 * at all would be left out by the page.
 */
export const fullPagesMissing: SampleFullRow[] = fullPages.slice(0, 30).map((r, i) => ({
  ...r,
  href: undefined,
  ...(i % 3 === 1 ? { bounce: null, duration: null } : {}),
}));
