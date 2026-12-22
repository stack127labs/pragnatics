// Stored counts and money that are added up as the networks send them.
import { type AdMetricDef, n } from "./definition.ts";

const sum = (
  label: string,
  unit: "count" | "money" | "seconds",
  description: string,
  days: string[],
  pages: string[] = [],
) => ({ combine: "sum", label, unit, description, networks: n(days, pages) }) as const;
const gam = (label: string, description: string) => sum(label, "count", description, ["gam"]);

/** Stored counts and money, added up (or one day only). */
export const STORED = {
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
