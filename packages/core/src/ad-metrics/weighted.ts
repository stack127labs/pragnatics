// Metrics that exist only as a network's own value: weighted averages, and page scores where the newest day wins.
import { type AdMetricDef, type Key, n } from "./definition.ts";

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
export const WEIGHTED = {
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
export const LATEST = {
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
