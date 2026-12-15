// The ad metric catalog: every number Pragnatics reads from the ad networks
// besides revenue, impressions, clicks and network pageviews (those have
// their own columns). One list for the clients, the sync, the answers, the
// API and the MCP.
//
// Stored metrics live in ad_daily.metrics and ad_pages.metrics (jsonb), keyed
// by these names: counts as JSON numbers, money and decimals as exact
// decimal text. A metric a network does not give is absent, never 0.
//
// How a metric adds up over days, pages and connectors (`combine`):
// - "sum": the stored values are added up (sessions, ad requests, …).
// - "single": a count that can't be added up (users: one user can come back
//   on another day): it has a value only for one connector's one day.
// - "derived": worked out from sums, num ÷ den × scale, counting only rows
//   that have both (den above 0), like RPM counts only days with pageviews
//   (CPM = revenue ÷ impressions × 1000). `own`: a network that gives only
//   its own value of it stores that value under the metric's key; a row with
//   the metric's real denominator (den) then counts exactly (value × den),
//   a row without it is only approximate (see below).
// - "weighted": only the network's own values exist: averaged, weighted by
//   the metric's real denominator (`weight`, e.g. clicks for a CPC) where
//   the row has it, which is exact.
// - "latest": a network's score for a page, never added up or averaged: the
//   value of the newest day in view.
// Exact and approximate are never mixed: a row without the metric's real
// denominator (or a metric whose denominator the network does not document)
// can only be averaged by a stand-in weight (`proxy`, the first the row has,
// else each row counts once). Answers give such a value only where no exact
// one exists, and mark it approximate (packages/stats/src/ads.ts).
// Percent values are stored 0–100 whatever the network sends (clients scale
// a documented 0–1 ratio). "unknown" values are the network's own number
// whose scale its docs do not give (a fraction or a percent): stored and
// shown as the network sends them. Money is in the row's currency.

/** The base numbers every ad row has as columns. */
export const AD_BASE_METRICS = ["revenue", "impressions", "clicks", "pageviews"] as const;
export type AdBaseMetric = (typeof AD_BASE_METRICS)[number];

export type AdMetricUnit =
  | "count"
  | "money"
  | "percent"
  | "ratio"
  | "seconds"
  /** A network's relative score (Raptive's page scores), no unit. */
  | "score"
  /** The network's own number; its docs do not say whether it is a fraction or a percent. */
  | "unknown";

interface Common {
  /** Plain words, for people. */
  label: string;
  unit: AdMetricUnit;
  /** What it means, in plain words. */
  description: string;
  /** Networks that give it (or its inputs), per day and per page (docs and MCP). */
  networks: { days: readonly string[]; pages: readonly string[] };
}
/** A base number or a stored key (checked by the catalog's test: types can't, they'd be circular). */
type Key = string;
export type AdMetricDef =
  | (Common & { combine: "sum" | "single" | "latest" })
  | (Common & {
      combine: "derived";
      num: Key;
      den: Key;
      scale: number;
      /** A network's own value is stored under the metric's key (rows without num). */
      own?: boolean;
      /** Stand-in weights for a network's own value without den (approximate). */
      proxy?: readonly Key[];
    })
  | (Common & {
      combine: "weighted";
      /** The metric's real denominator: rows with it average exactly. Absent: not documented. */
      weight?: Key;
      /** Stand-in weights for rows without the real one (approximate). */
      proxy?: readonly Key[];
    });

const n = (days: readonly string[], pages: readonly string[] = []) => ({ days, pages });
const sum = (
  label: string,
  unit: "count" | "money" | "seconds",
  description: string,
  days: string[],
  pages: string[] = [],
) => ({ combine: "sum", label, unit, description, networks: n(days, pages) }) as const;
const gam = (label: string, description: string) => sum(label, "count", description, ["gam"]);

/** Stored counts and money, added up (or one day only). */
const STORED = {
  sessions: sum(
    "Sessions",
    "count",
    "Sessions (visits) the network counted (Mediavine, Raptive and Ad Manager take them from Google Analytics; Ad Manager's only with a Google Analytics link).",
    ["mediavine", "ezoic", "raptive", "gam", "freestar"],
    ["ezoic"],
  ),
  monetizable_sessions: sum("Monetizable sessions", "count", "Sessions eligible to carry ads.", [
    "mediavine",
  ]),
  monetizable_pageviews: sum(
    "Monetizable pageviews",
    "count",
    "Pageviews eligible to carry ads.",
    [],
    ["mediavine"],
  ),
  filled_impressions: sum(
    "Filled impressions",
    "count",
    "Impressions where an ad was shown, including ads that earn nothing (house and PSA ads). Impressions are the paid ones only.",
    ["mediavine"],
    ["mediavine"],
  ),
  ad_requests: sum(
    "Ad requests",
    "count",
    "Times an ad was asked for (MGID: ad requests of its widgets, from its widget report).",
    ["adsense", "gam", "freestar", "mgid"],
    ["adsense"],
  ),
  matched_ad_requests: sum(
    "Matched ad requests",
    "count",
    "Ad requests that returned at least one ad (AdSense MATCHED_AD_REQUESTS, Ad Manager RESPONSES_SERVED).",
    ["adsense", "gam"],
    ["adsense"],
  ),
  unmatched_ad_requests: gam("Unmatched ad requests", "Ad requests that returned no ad."),
  unfilled_impressions: gam(
    "Unfilled impressions",
    "Impressions missed because no ad could be found.",
  ),
  code_served: gam("Code served", "Times the ad server sent the code for an ad."),
  individual_ad_impressions: sum(
    "Individual ad impressions",
    "count",
    "Ads shown: one ad unit can show several ads.",
    ["adsense"],
    ["adsense"],
  ),
  eligible_impressions: sum(
    "Viewability-eligible impressions",
    "count",
    "Impressions that could be measured for viewability.",
    ["gam", "freestar"],
  ),
  measurable_impressions: sum(
    "Measurable impressions",
    "count",
    "Impressions measured for viewability.",
    ["gam", "mgid", "freestar"],
  ),
  viewable_impressions: sum(
    "Viewable impressions",
    "count",
    "Measured impressions that were seen on screen.",
    ["gam", "freestar"],
  ),
  non_viewable_impressions: gam(
    "Non-viewable impressions",
    "Measured impressions that were not seen on screen (Ad Manager's Active View).",
  ),
  non_measurable_impressions: gam(
    "Non-measurable impressions",
    "Eligible impressions Active View could not measure.",
  ),
  active_view_plus_measurable: gam(
    "Active View+ measurable impressions",
    "Impressions where Ad Manager could collect Active View+ signals.",
  ),
  funnel_requests: sum(
    "Funnel requests",
    "count",
    "Requests for non-ad units, such as a related search unit.",
    ["adsense"],
    ["adsense"],
  ),
  funnel_impressions: sum(
    "Funnel impressions",
    "count",
    "Non-ad unit requests that showed content.",
    ["adsense"],
    ["adsense"],
  ),
  funnel_clicks: sum(
    "Funnel clicks",
    "count",
    "Clicks on a non-ad unit that led to more ad requests.",
    ["adsense"],
    ["adsense"],
  ),
  organic_clicks: sum(
    "Organic clicks",
    "count",
    "Clicks on MGID's links to the site's own content.",
    ["mgid"],
  ),
  gross_revenue: sum(
    "Gross revenue",
    "money",
    "AdSense TOTAL_EARNINGS: gross earnings before any parent and child account revenue share.",
    ["adsense"],
    ["adsense"],
  ),
  revenue_without_cpd: sum(
    "CPM and CPC revenue",
    "money",
    "Ad Manager revenue without CPD (cost per day) revenue.",
    ["gam"],
  ),
  viewable_revenue: sum(
    "Active View revenue",
    "money",
    "Ad Manager revenue from impressions measured by Active View.",
    ["gam"],
  ),
  non_auction_revenue: sum(
    "Non-auction revenue",
    "money",
    "The part of revenue from partners that run their own units instead of bidding in the ad auction (already in revenue).",
    ["mediavine"],
  ),
  adjustments: sum(
    "Adjustments",
    "money",
    "Earnings adjustments dated to these days: credits minus deductions, can be negative. Not in revenue.",
    ["mediavine"],
  ),
  // Ad Manager: bidding and delivery (whole network).
  bids: gam("Bids", "Bids submitted by bidders (Ad Manager BIDS)."),
  opportunities: gam(
    "Opportunities",
    "Ad opportunities from impressions and errors (Ad Manager OPPORTUNITIES).",
  ),
  begin_to_render_impressions: gam(
    "Begin-to-render impressions",
    "Impressions counted when the creative begins to render.",
  ),
  impressions_with_companion: gam(
    "Impressions with companions",
    "Total impressions including companion ads.",
  ),
  muted_impressions: gam("Muted impressions", "Impressions where the user chose to mute the ad."),
  mute_eligible_impressions: gam(
    "Mute-eligible impressions",
    'Impressions that had the "Mute This Ad" overlay.',
  ),
  unloaded_impressions_cpu: gam(
    "Unloaded impressions (CPU)",
    "Impressions Chrome's ads intervention unloaded for using too much CPU.",
  ),
  unloaded_impressions_network: gam(
    "Unloaded impressions (network)",
    "Impressions Chrome's ads intervention unloaded for using too much network.",
  ),
  // Ad Manager with a Google Analytics link (absent without one).
  ad_exposure_seconds: sum(
    "Ad exposure time",
    "seconds",
    "Seconds ads were visible on screen, from Google Analytics (Ad Manager AD_EXPOSURE_SECONDS).",
    ["gam"],
  ),
  ad_unit_exposure_seconds: sum(
    "Ad unit exposure time",
    "seconds",
    "Seconds ad units were visible on screen, from Google Analytics.",
    ["gam"],
  ),
  ga_views: gam(
    "Google Analytics views",
    "Views of the site from Google Analytics, joined in Ad Manager.",
  ),
  ga_impressions: gam(
    "Google Analytics impressions",
    "Impressions joined with Google Analytics data.",
  ),
  ga_clicks: gam("Google Analytics clicks", "Clicks joined with Google Analytics data."),
  ga_revenue: sum(
    "Google Analytics revenue",
    "money",
    "Revenue joined with Google Analytics data.",
    ["gam"],
  ),
  // Ad Manager video and audio (whole network).
  video_starts: gam("Video starts", "Video ad impressions where the video played."),
  video_first_quartiles: gam("Video first quartiles", "Video ads played to 25%."),
  video_midpoints: gam("Video midpoints", "Video ads played to 50%."),
  video_third_quartiles: gam("Video third quartiles", "Video ads played to 75%."),
  video_completes: gam("Video completes", "Video ads played to the end."),
  video_engaged_views: gam(
    "Video engaged views",
    "Video ads viewed to the end or for 30 seconds, whichever comes first.",
  ),
  video_auto_plays: gam("Video auto-plays", "Video ads that played automatically."),
  video_click_to_plays: gam("Video click-to-plays", "Video ads clicked to play."),
  video_skip_buttons_shown: gam("Video skip buttons shown", "Times a skip button was shown."),
  video_errors: gam(
    "Video errors",
    "Video errors of every kind (VAST redirect, playback, invalid response): Ad Manager VIDEO_VIEWERSHIP_TOTAL_ERROR_COUNT.",
  ),
  video_collapses: gam("Video collapses", "Times a user collapsed a video ad."),
  video_expands: gam("Video expands", "Times a user expanded a video ad."),
  video_full_screens: gam("Video full screens", "Times a video ad played full screen."),
  video_mutes: gam("Video mutes", "Times the player was muted during a video ad."),
  video_pauses: gam("Video pauses", "Times a user paused a video ad."),
  video_resumes: gam("Video resumes", "Times a user unpaused a video ad."),
  video_rewinds: gam("Video rewinds", "Times a user rewound a video ad."),
  video_unmutes: gam("Video unmutes", "Times a user unmuted a video ad."),
  video_skips: gam("Video skips", "Times a skippable video ad was skipped."),
  audible_impressions: gam("Audible impressions", "Active View audible impressions."),
  audio_enabled_impressions: gam(
    "Audio-enabled impressions",
    "Active View audio-enabled impressions.",
  ),
  audio_measurable_impressions: gam(
    "Audio-measurable impressions",
    "Active View audio-measurable impressions.",
  ),
  audible_visible_at_completion: gam(
    "Audible and visible at completion",
    "Measured video impressions played to the end and audible and visible then.",
  ),
  // Freestar ad-block recovery (NdrAdBlockRecovery).
  abr_detected_pageviews: sum(
    "Ad-block pageviews",
    "count",
    "Pageviews where Freestar detected an ad blocker.",
    ["freestar"],
  ),
  abr_recovered_pageviews: sum(
    "Recovered pageviews",
    "count",
    "Ad-block pageviews where Freestar recovered ads.",
    ["freestar"],
  ),
  abr_recovered_impressions: sum(
    "Recovered impressions (estimated)",
    "count",
    "Impressions Freestar estimates it recovered from ad-block pageviews.",
    ["freestar"],
  ),
  abr_recovered_revenue: sum(
    "Recovered revenue (estimated)",
    "money",
    "Revenue Freestar estimates it recovered from ad-block pageviews.",
    ["freestar"],
  ),
  abr_detected_users: {
    combine: "single",
    label: "Ad-block users",
    unit: "count",
    description:
      "Users Freestar saw with an ad blocker. Users can't be added up over days, so this is given for one day only.",
    networks: n(["freestar"]),
  },
  abr_recovered_users: {
    combine: "single",
    label: "Recovered users",
    unit: "count",
    description:
      "Ad-block users Freestar recovered ads for. Given for one day only (users can't be added up over days).",
    networks: n(["freestar"]),
  },
  ad_viewers: {
    combine: "single",
    label: "Ad viewers",
    unit: "count",
    description:
      "Users who viewed ads, from Google Analytics (Ad Manager AD_VIEWERS). Given for one day only (users can't be added up over days).",
    networks: n(["gam"]),
  },
  // MGID widget report (v1), when the key may read it.
  widget_impressions: sum(
    "Widget impressions",
    "count",
    "Impressions of MGID's widgets (its widget report). Not the same count as other networks' ad impressions.",
    ["mgid"],
  ),
  widget_clicks: sum("Widget clicks", "count", "Clicks in MGID's widgets (its widget report).", [
    "mgid",
  ]),
  video_impressions: sum(
    "Video impressions",
    "count",
    "MGID video impressions (its widget report).",
    ["mgid"],
  ),
  // Raptive video (its /video/earnings).
  video_revenue: sum(
    "Video revenue",
    "money",
    "Raptive's video earnings. Raptive's docs do not say whether they are inside its total earnings, so they are never added to revenue.",
    ["raptive"],
  ),
} as const satisfies Record<string, AdMetricDef>;

/** Keys stored in the jsonb column (stored counts and money, and networks' own values). */
export type AdStoredKey =
  | keyof typeof STORED
  | keyof typeof WEIGHTED
  | keyof typeof LATEST
  | "cpm"
  | "cpc"
  | "viewability"
  | "measurability"
  | "impressions_per_pageview";

const derived = (
  label: string,
  unit: AdMetricUnit,
  description: string,
  num: Key,
  den: Key,
  scale: number,
  days: string[],
  pages: string[] = [],
) =>
  ({
    combine: "derived",
    label,
    unit,
    description,
    num,
    den,
    scale,
    networks: n(days, pages),
  }) as const;

const DERIVED = {
  cpm: {
    combine: "derived",
    label: "CPM",
    unit: "money",
    description:
      "Revenue per 1,000 impressions (all revenue). Where a network gives only its own CPM and no impressions (MGID, Raptive pages without impressions), that CPM averaged, marked approximate.",
    num: "revenue",
    den: "impressions",
    scale: 1000,
    own: true,
    proxy: ["measurable_impressions", "filled_impressions", "pageviews"],
    networks: n(
      ["adsense", "mediavine", "ezoic", "gam", "mgid", "sovrn", "freestar"],
      ["adsense", "mediavine", "ezoic", "raptive", "freestar"],
    ),
  },
  session_rpm: derived(
    "Session RPM",
    "money",
    "Revenue per 1,000 sessions.",
    "revenue",
    "sessions",
    1000,
    ["mediavine", "ezoic", "raptive", "gam", "freestar"],
    ["ezoic"],
  ),
  monetizable_session_rpm: derived(
    "Monetizable session RPM",
    "money",
    "Revenue per 1,000 monetizable sessions.",
    "revenue",
    "monetizable_sessions",
    1000,
    ["mediavine"],
  ),
  monetizable_pageview_rpm: derived(
    "Monetizable pageview RPM",
    "money",
    "Revenue per 1,000 monetizable pageviews.",
    "revenue",
    "monetizable_pageviews",
    1000,
    [],
    ["mediavine"],
  ),
  impressions_per_session: derived(
    "Impressions per session",
    "ratio",
    "Impressions per session.",
    "impressions",
    "sessions",
    1,
    ["mediavine", "ezoic", "gam", "freestar"],
    ["ezoic"],
  ),
  impressions_per_pageview: {
    combine: "derived",
    label: "Impressions per pageview",
    unit: "ratio",
    description:
      "Impressions per network pageview. Raptive pages without counts give their own number (averaged, marked approximate).",
    num: "impressions",
    den: "pageviews",
    scale: 1,
    own: true,
    networks: n(["adsense", "mediavine", "ezoic", "freestar"], ["adsense", "ezoic", "raptive"]),
  },
  pageviews_per_session: derived(
    "Pageviews per session",
    "ratio",
    "Network pageviews per session.",
    "pageviews",
    "sessions",
    1,
    ["mediavine", "ezoic", "raptive", "freestar"],
    ["ezoic"],
  ),
  fill_rate: derived(
    "Fill rate",
    "percent",
    "Impressions as a share of ad requests: Ad Manager's total fill rate (impressions ÷ ad requests, Google's formula). For AdSense and Freestar the same division of their counts.",
    "impressions",
    "ad_requests",
    100,
    ["adsense", "gam", "freestar"],
    ["adsense"],
  ),
  coverage: derived(
    "Coverage",
    "percent",
    "Matched ad requests as a share of ad requests: AdSense's coverage (AD_REQUESTS_COVERAGE). For Ad Manager, ad requests that got a response (RESPONSES_SERVED).",
    "matched_ad_requests",
    "ad_requests",
    100,
    ["adsense", "gam"],
    ["adsense"],
  ),
  ctr: derived(
    "CTR",
    "percent",
    "Clicks as a share of impressions.",
    "clicks",
    "impressions",
    100,
    ["adsense", "gam"],
    ["adsense"],
  ),
  cpc: {
    combine: "derived",
    label: "CPC",
    unit: "money",
    description:
      "Revenue per click. Where a network gives only its own CPC and no clicks (MGID), that CPC averaged, marked approximate.",
    num: "revenue",
    den: "clicks",
    scale: 1,
    own: true,
    proxy: ["widget_clicks", "measurable_impressions", "pageviews"],
    networks: n(["adsense", "gam", "mgid"], ["adsense"]),
  },
  viewability: {
    combine: "derived",
    label: "Viewability",
    unit: "percent",
    description:
      "Measured impressions seen on screen, as a share. Where a network gives only its own percentage without measured impressions (AdSense, Mediavine, Raptive pages), that percentage averaged, marked approximate.",
    num: "viewable_impressions",
    den: "measurable_impressions",
    scale: 100,
    own: true,
    proxy: ["impressions", "filled_impressions", "pageviews"],
    networks: n(["adsense", "mediavine", "gam", "freestar"], ["adsense", "mediavine", "raptive"]),
  },
  measurability: {
    combine: "derived",
    label: "Measurability",
    unit: "percent",
    description:
      "Impressions measured for viewability, as a share of those that could be. AdSense gives only its own percentage (averaged, marked approximate).",
    num: "measurable_impressions",
    den: "eligible_impressions",
    scale: 100,
    own: true,
    proxy: ["impressions", "pageviews"],
    networks: n(["adsense", "gam", "freestar"], ["adsense"]),
  },
  viewable_distribution: derived(
    "Viewable share of eligible",
    "percent",
    "Viewable impressions as a share of eligible impressions (Ad Manager's viewable impressions distribution).",
    "viewable_impressions",
    "eligible_impressions",
    100,
    ["gam", "freestar"],
  ),
  non_viewable_distribution: derived(
    "Non-viewable share of eligible",
    "percent",
    "Non-viewable impressions as a share of eligible impressions (Ad Manager's non-viewable impressions distribution).",
    "non_viewable_impressions",
    "eligible_impressions",
    100,
    ["gam"],
  ),
  undetermined_distribution: derived(
    "Undetermined share of eligible",
    "percent",
    "Eligible impressions Active View could not measure, as a share of eligible impressions (Ad Manager's undetermined impressions distribution).",
    "non_measurable_impressions",
    "eligible_impressions",
    100,
    ["gam"],
  ),
  ad_request_rpm: derived(
    "Ad request RPM",
    "money",
    "Revenue per 1,000 ad requests.",
    "revenue",
    "ad_requests",
    1000,
    ["adsense", "gam", "freestar", "mgid"],
    ["adsense"],
  ),
  matched_ad_request_rpm: derived(
    "Matched ad request RPM",
    "money",
    "Revenue per 1,000 matched ad requests.",
    "revenue",
    "matched_ad_requests",
    1000,
    ["adsense", "gam"],
    ["adsense"],
  ),
  individual_ad_rpm: derived(
    "Individual ad RPM",
    "money",
    "Revenue per 1,000 individual ads shown.",
    "revenue",
    "individual_ad_impressions",
    1000,
    ["adsense"],
    ["adsense"],
  ),
  ads_per_impression: derived(
    "Ads per impression",
    "ratio",
    "Individual ads shown per impression.",
    "individual_ad_impressions",
    "impressions",
    1,
    ["adsense"],
    ["adsense"],
  ),
  pageview_ctr: derived(
    "Pageview CTR",
    "percent",
    "Clicks as a share of network pageviews.",
    "clicks",
    "pageviews",
    100,
    ["adsense"],
    ["adsense"],
  ),
  ad_request_ctr: derived(
    "Ad request CTR",
    "percent",
    "Clicks as a share of ad requests.",
    "clicks",
    "ad_requests",
    100,
    ["adsense", "gam"],
    ["adsense"],
  ),
  matched_ad_request_ctr: derived(
    "Matched ad request CTR",
    "percent",
    "Clicks as a share of matched ad requests.",
    "clicks",
    "matched_ad_requests",
    100,
    ["adsense", "gam"],
    ["adsense"],
  ),
  individual_ad_ctr: derived(
    "Individual ad CTR",
    "percent",
    "Clicks as a share of individual ads shown.",
    "clicks",
    "individual_ad_impressions",
    100,
    ["adsense"],
    ["adsense"],
  ),
  funnel_rpm: derived(
    "Funnel RPM",
    "money",
    "Revenue per 1,000 funnel impressions.",
    "revenue",
    "funnel_impressions",
    1000,
    ["adsense"],
    ["adsense"],
  ),
  ctr_with_companion: derived(
    "CTR with companions",
    "percent",
    "Clicks as a share of impressions including companion ads (Ad Manager CTR_WITH_COMPANION).",
    "clicks",
    "impressions_with_companion",
    100,
    ["gam"],
  ),
  video_completion_rate: derived(
    "Video completion rate",
    "percent",
    "Video ads played to the end, as a share of video starts.",
    "video_completes",
    "video_starts",
    100,
    ["gam"],
  ),
  ga_ctr: derived(
    "Google Analytics CTR",
    "percent",
    "Google Analytics clicks as a share of its impressions.",
    "ga_clicks",
    "ga_impressions",
    100,
    ["gam"],
  ),
  ga_ecpm: derived(
    "Google Analytics eCPM",
    "money",
    "Google Analytics revenue per 1,000 of its impressions.",
    "ga_revenue",
    "ga_impressions",
    1000,
    ["gam"],
  ),
  abr_recovery_rate: derived(
    "Pageview recovery rate",
    "percent",
    "Recovered pageviews as a share of ad-block pageviews (Freestar's counts).",
    "abr_recovered_pageviews",
    "abr_detected_pageviews",
    100,
    ["freestar"],
  ),
} as const satisfies Record<string, AdMetricDef>;

const asGiven = (
  label: string,
  description: string,
  days: string[],
  extra: { weight?: Key; proxy?: readonly Key[] },
  pages: string[] = [],
) =>
  ({
    combine: "weighted",
    label,
    unit: "unknown",
    description,
    ...extra,
    networks: n(days, pages),
  }) as const;
const gamAsGiven = (label: string, field: string, proxy: Key) =>
  asGiven(
    label,
    `Ad Manager's ${field}, as it gives it (its docs call it a percent but do not give the scale).`,
    ["gam"],
    { proxy: [proxy] },
  );

/** Only the networks' own values: averaged, weighted. */
const WEIGHTED = {
  auction_cpm: {
    combine: "weighted",
    label: "Auction CPM",
    unit: "money",
    description:
      "Mediavine's own CPM: auction revenue (revenue without non-auction revenue) per 1,000 paid impressions. Averaged by paid impressions; pages without paid impressions are marked approximate.",
    weight: "impressions",
    proxy: ["filled_impressions", "pageviews"],
    networks: n(["mediavine"], ["mediavine"]),
  },
  paid_fill_rate: {
    combine: "weighted",
    label: "Paid fill rate",
    unit: "percent",
    description:
      "Mediavine's fill rate: paid impressions as a share of all impression opportunities (lower than a usual fill rate). Mediavine gives no opportunity count, so its average over pages and days is approximate.",
    proxy: ["pageviews"],
    networks: n([], ["mediavine"]),
  },
  active_view_time: {
    combine: "weighted",
    label: "Average viewable time",
    unit: "seconds",
    description:
      "Average time an ad was viewable on screen, in seconds. The networks do not say which impressions it averages over, so its average over days is approximate.",
    proxy: ["viewable_impressions", "impressions"],
    networks: n(["adsense", "gam"], ["adsense"]),
  },
  bid_average_cpm: {
    combine: "weighted",
    label: "Average bid CPM",
    unit: "money",
    description:
      "The average CPM of the bids submitted (Ad Manager BID_AVERAGE_CPM), averaged by bids.",
    weight: "bids",
    networks: n(["gam"]),
  },
  ecpm_without_cpd: {
    combine: "weighted",
    label: "eCPM without CPD",
    unit: "money",
    description:
      "Ad Manager's AVERAGE_ECPM_WITHOUT_CPD: eCPM of ad server (without CPD), AdSense and Ad Exchange. Google does not give its impression count, so its average over days is approximate.",
    proxy: ["impressions"],
    networks: n(["gam"]),
  },
  dropoff_rate: {
    combine: "weighted",
    label: "Drop-off rate",
    unit: "unknown",
    description:
      "Ad Manager's DROPOFF_RATE: ad responses that did not become an impression, as Google gives it (a percent whose scale its docs do not give), averaged by responses served.",
    weight: "matched_ad_requests",
    networks: n(["gam"]),
  },
  ga_views_per_user: {
    combine: "weighted",
    label: "Google Analytics views per user",
    unit: "ratio",
    description:
      "Views per user from Google Analytics (Ad Manager). Averaged over days by views: approximate.",
    proxy: ["ga_views"],
    networks: n(["gam"]),
  },
  video_average_view_time: {
    combine: "weighted",
    label: "Video average view time",
    unit: "seconds",
    description:
      "Average seconds users watched video ads (Ad Manager). Averaged over days by starts: approximate.",
    proxy: ["video_starts"],
    networks: n(["gam"]),
  },
  video_average_view_rate: gamAsGiven(
    "Video average view rate",
    "VIDEO_VIEWERSHIP_AVERAGE_VIEW_RATE",
    "video_starts",
  ),
  video_view_through_rate: gamAsGiven(
    "Video view-through rate",
    "VIDEO_VIEWERSHIP_VIEW_THROUGH_RATE",
    "video_starts",
  ),
  video_error_rate: gamAsGiven(
    "Video error rate",
    "VIDEO_VIEWERSHIP_TOTAL_ERROR_RATE",
    "video_starts",
  ),
  video_interaction_rate: gamAsGiven(
    "Video interaction rate",
    "VIDEO_INTERACTION_AVERAGE_INTERACTION_RATE",
    "video_starts",
  ),
  audible_impressions_rate: gamAsGiven(
    "Audible impressions share",
    "ACTIVE_VIEW_PERCENT_AUDIBLE_IMPRESSIONS",
    "audio_measurable_impressions",
  ),
  audible_at_start_rate: gamAsGiven(
    "Audible at start",
    "ACTIVE_VIEW_AUDIBLE_AT_START_PERCENT",
    "audio_measurable_impressions",
  ),
  audible_first_quartile_rate: gamAsGiven(
    "Audible through first quartile",
    "ACTIVE_VIEW_AUDIBLE_THROUGH_FIRST_QUARTILE_PERCENT",
    "audio_measurable_impressions",
  ),
  audible_midpoint_rate: gamAsGiven(
    "Audible through midpoint",
    "ACTIVE_VIEW_AUDIBLE_THROUGH_MIDPOINT_PERCENT",
    "audio_measurable_impressions",
  ),
  audible_third_quartile_rate: gamAsGiven(
    "Audible through third quartile",
    "ACTIVE_VIEW_AUDIBLE_THROUGH_THIRD_QUARTILE_PERCENT",
    "audio_measurable_impressions",
  ),
  audible_completion_rate: gamAsGiven(
    "Audible through completion",
    "ACTIVE_VIEW_AUDIBLE_THROUGH_COMPLETION_PERCENT",
    "audio_measurable_impressions",
  ),
  ever_audible_rate: gamAsGiven(
    "Ever audible",
    "ACTIVE_VIEW_EVER_AUDIBLE_PERCENT",
    "audio_measurable_impressions",
  ),
  ever_audible_backgrounded_rate: gamAsGiven(
    "Ever audible in the background",
    "ACTIVE_VIEW_EVER_AUDIBLE_BACKGROUNDED_PERCENT",
    "audio_measurable_impressions",
  ),
  ever_backgrounded_rate: gamAsGiven(
    "Ever in the background",
    "ACTIVE_VIEW_EVER_BACKGROUNDED_PERCENT",
    "audio_measurable_impressions",
  ),
  ever_muted_rate: gamAsGiven(
    "Ever muted",
    "ACTIVE_VIEW_EVER_MUTED_PERCENT",
    "audio_measurable_impressions",
  ),
  // AdSense premium accounts: "Decimal 0-1" ratios, stored as percents.
  page_views_spam_ratio: {
    combine: "weighted",
    label: "Pageview spam share",
    unit: "percent",
    description:
      "AdSense: share of pageviews considered spam (premium accounts only). Averaged by pageviews.",
    weight: "pageviews",
    networks: n(["adsense"], ["adsense"]),
  },
  ad_requests_spam_ratio: {
    combine: "weighted",
    label: "Ad request spam share",
    unit: "percent",
    description:
      "AdSense: share of ad requests considered spam (premium accounts only). Averaged by ad requests.",
    weight: "ad_requests",
    networks: n(["adsense"], ["adsense"]),
  },
  matched_ad_requests_spam_ratio: {
    combine: "weighted",
    label: "Matched ad request spam share",
    unit: "percent",
    description: "AdSense: share of matched ad requests considered spam (premium accounts only).",
    weight: "matched_ad_requests",
    networks: n(["adsense"], ["adsense"]),
  },
  impressions_spam_ratio: {
    combine: "weighted",
    label: "Impression spam share",
    unit: "percent",
    description: "AdSense: share of impressions considered spam (premium accounts only).",
    weight: "impressions",
    networks: n(["adsense"], ["adsense"]),
  },
  individual_ad_impressions_spam_ratio: {
    combine: "weighted",
    label: "Individual ad spam share",
    unit: "percent",
    description:
      "AdSense: share of individual ad impressions considered spam (premium accounts only).",
    weight: "individual_ad_impressions",
    networks: n(["adsense"], ["adsense"]),
  },
  clicks_spam_ratio: {
    combine: "weighted",
    label: "Click spam share",
    unit: "percent",
    description:
      "AdSense: share of clicks considered spam (premium accounts only). Averaged by clicks.",
    weight: "clicks",
    networks: n(["adsense"], ["adsense"]),
  },
  // MGID's own numbers (its docs give no counts behind them and no scale for its rates).
  advertiser_cpm: {
    combine: "weighted",
    label: "Advertiser CPM",
    unit: "money",
    description:
      "MGID's advertiser CPM: what advertisers paid per 1,000 impressions. MGID gives no impression count behind it: approximate.",
    proxy: ["measurable_impressions", "pageviews"],
    networks: n(["mgid"]),
  },
  ad_ctr: asGiven(
    "Ad CTR (MGID's number)",
    "MGID's ad click-through rate, as MGID gives it (its docs do not say whether it is a fraction or a percent).",
    ["mgid"],
    { proxy: ["measurable_impressions", "pageviews"] },
  ),
  advertiser_ctr: asGiven(
    "Advertiser CTR (MGID's number)",
    "MGID's advertiser click-through rate, as MGID gives it (its docs do not say whether it is a fraction or a percent).",
    ["mgid"],
    { proxy: ["measurable_impressions", "pageviews"] },
  ),
  organic_ctr: asGiven(
    "Organic CTR (MGID's number)",
    "MGID's organic click-through rate (its links to the site's own content), as MGID gives it.",
    ["mgid"],
    { proxy: ["pageviews"] },
  ),
  organic_viewable_ctr: asGiven(
    "Organic viewable CTR (MGID's number)",
    "MGID's organic viewable click-through rate, as MGID gives it.",
    ["mgid"],
    { proxy: ["pageviews"] },
  ),
  mgid_visibility_rate: asGiven(
    "Visibility rate (MGID's number)",
    "MGID's visibilityRate (\"percentage of visible impressions\"), as MGID gives it: its docs do not give the scale, so it is not mixed with other networks' viewability.",
    ["mgid"],
    { proxy: ["measurable_impressions", "pageviews"] },
  ),
  widget_cpm: {
    combine: "weighted",
    label: "Widget CPM (MGID's number)",
    unit: "money",
    description:
      "MGID's widget report cpm, as MGID gives it (not defined in its docs). Averaged by widget impressions: approximate.",
    proxy: ["widget_impressions"],
    networks: n(["mgid"]),
  },
  widget_ecpm: {
    combine: "weighted",
    label: "Widget eCPM (MGID's number)",
    unit: "money",
    description:
      "MGID's widget report eCpm, as MGID gives it (not defined in its docs). Approximate.",
    proxy: ["widget_impressions"],
    networks: n(["mgid"]),
  },
  widget_cpc: {
    combine: "weighted",
    label: "Widget CPC (MGID's number)",
    unit: "money",
    description:
      "MGID's widget report cpc, as MGID gives it. Averaged by widget clicks: approximate.",
    proxy: ["widget_clicks"],
    networks: n(["mgid"]),
  },
  widget_ctr: asGiven(
    "Widget CTR (MGID's number)",
    "MGID's widget report ctr, as MGID gives it (scale not documented).",
    ["mgid"],
    { proxy: ["widget_impressions"] },
  ),
  widget_visibility_rate: asGiven(
    "Widget visibility rate (MGID's number)",
    "MGID's widget report visibilityRate, as MGID gives it (scale not documented).",
    ["mgid"],
    { proxy: ["widget_impressions"] },
  ),
  // Freestar's own numbers.
  freestar_fill_rate: asGiven(
    "Fill rate (Freestar's number)",
    "Freestar's fill_rate, as Freestar gives it: its docs do not say whether it is a fraction or a percent, or what it divides.",
    ["freestar"],
    { proxy: ["impressions"] },
  ),
  abr_recovered_share: asGiven(
    "Recovered pageviews share (Freestar's number)",
    "Freestar's pageviews_recovered_percentage, as Freestar gives it (scale not documented). abr_recovery_rate works it out from the counts.",
    ["freestar"],
    { proxy: ["abr_detected_pageviews"] },
  ),
  // Raptive.
  video_impressions_per_pageview: {
    combine: "weighted",
    label: "Video impressions per pageview",
    unit: "ratio",
    description:
      "Raptive's video impressions per site pageview (its /video/earnings ippv), averaged by the site's pageviews.",
    weight: "pageviews",
    networks: n(["raptive"]),
  },
  network_rpm: {
    combine: "weighted",
    label: "RPM (network's number)",
    unit: "money",
    description:
      "A network's own page RPM, kept only for page rows without pageviews (Raptive): approximate.",
    proxy: ["impressions"],
    networks: n([], ["raptive"]),
  },
} as const satisfies Record<string, AdMetricDef>;

/** A network's score for a page: never added up or averaged (the newest day's). */
const LATEST = {
  raptive_cpm_score: {
    combine: "latest",
    label: "CPM score (Raptive)",
    unit: "score",
    description:
      "Raptive's relative CPM score for the page (used by its dashboard's performance indicators). A score, not a number to add: the newest day's.",
    networks: n([], ["raptive"]),
  },
  raptive_ipp_score: {
    combine: "latest",
    label: "Impressions per pageview score (Raptive)",
    unit: "score",
    description:
      "Raptive's relative impressions-per-pageview score for the page. A score, not a number to add: the newest day's.",
    networks: n([], ["raptive"]),
  },
} as const satisfies Record<string, AdMetricDef>;

/** Every metric, in the order answers list them. */
export const AD_METRICS: Record<string, AdMetricDef> = {
  ...DERIVED,
  ...STORED,
  ...WEIGHTED,
  ...LATEST,
};
export type AdMetricKey =
  | keyof typeof DERIVED
  | keyof typeof STORED
  | keyof typeof WEIGHTED
  | keyof typeof LATEST;
export const AD_METRIC_KEYS = Object.keys(AD_METRICS) as AdMetricKey[];

/** Keys a client may store in a row's metrics (stored counts and networks' own values). */
export const AD_STORED_KEYS: readonly string[] = [
  ...Object.keys(STORED),
  ...Object.entries(DERIVED)
    .filter(([, d]) => "own" in d && d.own)
    .map(([k]) => k),
  ...Object.keys(WEIGHTED),
  ...Object.keys(LATEST),
];

/** A row's extra metrics: counts as numbers, money and decimals as exact decimal text. */
export type AdMetricValues = Partial<Record<AdStoredKey, number | string>>;

/**
 * The version of what the clients read. Raised when a client reads a new
 * metric: the sync then reads each connector's stored days again once
 * (ad_day_state.metrics_version for totals, pages_metrics_version for
 * pages), paced like the first copy.
 */
export const AD_METRICS_VERSION = 2;

/**
 * Reads of a day whose metrics came incomplete (an optional group failed),
 * per catalog version, before the sync leaves it as it is.
 */
export const AD_METRIC_TRIES = 5;
