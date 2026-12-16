import { ANALYTICS_BLOCK, type Database, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import type { SourceCampaign } from "./records.ts";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;

const hostMatches = (host: string, domains: readonly string[]) => {
  if (!host) return false;
  for (let i = 0; i < domains.length; i++) {
    const domain = domains[i] as string;
    if (host === domain || (host.length > domain.length && host.endsWith(`.${domain}`)))
      return true;
  }
  return false;
};

const PAID_CLICK_IDS = [
  "gclid",
  "dclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "ttclid",
  "li_fat_id",
  "twclid",
] as const;

const SOCIAL_DOMAINS = [
  "facebook.com",
  "instagram.com",
  "x.com",
  "t.co",
  "twitter.com",
  "reddit.com",
  "linkedin.com",
  "tiktok.com",
  "pinterest.com",
  "youtube.com",
  "bsky.app",
  "threads.net",
] as const;

const SEARCH_DOMAINS = [
  "bing.com",
  "duckduckgo.com",
  "search.yahoo.com",
  "baidu.com",
  "yandex.com",
  "yandex.ru",
  "ecosia.org",
  "search.brave.com",
] as const;

const AI_DOMAINS = [
  "chatgpt.com",
  "claude.ai",
  "perplexity.ai",
  "gemini.google.com",
  "copilot.microsoft.com",
] as const;

const PAID_MEDIUMS = new Set([
  "cpc",
  "ppc",
  "cpm",
  "cpv",
  "paid",
  "paidsearch",
  "paidsocial",
  "display",
  "retargeting",
  "paid-search",
  "paid-social",
  "paid_search",
  "paid_social",
]);
const EMAIL_MEDIUMS = new Set(["email", "e-mail", "newsletter"]);
const SOCIAL_MEDIUMS = new Set(["social", "social-media", "social_media", "social-network"]);
const ORGANIC_MEDIUMS = new Set(["organic", "organic-search", "organic_search"]);

const SOCIAL_NAME_RE =
  /^(facebook|fb|meta|instagram|ig|x|twitter|reddit|linkedin|tiktok|pinterest|youtube|bluesky|threads)$/;
const GOOGLE_HOST_RE = /(^|\.)google\.(com|[a-z]{2}|(?:co|com)\.[a-z]{2})$/;
const SEARCH_NAME_RE = /^(google|bing|duckduckgo|yahoo|baidu|yandex|ecosia|brave)$/;
const EMAIL_SOURCE_RE = /\bnewsletter\b|^(mailchimp|convertkit|beehiiv|substack)$/;

const normalizeHostSimple = (host: string) =>
  host
    .trim()
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.$/, "");

const isSocial = (value: string) =>
  value !== "" && (hostMatches(value, SOCIAL_DOMAINS) || SOCIAL_NAME_RE.test(value));

const isSearch = (value: string) =>
  value !== "" &&
  (hostMatches(value, SEARCH_DOMAINS) || GOOGLE_HOST_RE.test(value) || SEARCH_NAME_RE.test(value));

const cleanParam = (params: URLSearchParams | null, key: string) => {
  const v = params?.get(key);
  if (!v) return null;
  return (v.includes("\u0000") ? v.replaceAll("\u0000", "") : v) || null;
};

export function visitAcquisition(
  query: string | null,
  referrer: string | null,
  hostnames: string[] = [],
  sourceCampaign: SourceCampaign | null = null,
) {
  const campaignQueryAtSourceLimit = (query?.length ?? 0) >= 500;
  // At Umami's 500-character limit the last parameter may end mid-value (or mid-escape).
  const completeQuery =
    query && campaignQueryAtSourceLimit ? query.substring(0, query.lastIndexOf("&")) : query;
  const params = completeQuery ? new URLSearchParams(completeQuery) : null;
  const campaign = sourceCampaign ?? {
    utmSource: cleanParam(params, "utm_source"),
    utmMedium: cleanParam(params, "utm_medium"),
    utmCampaign: cleanParam(params, "utm_campaign"),
    utmContent: cleanParam(params, "utm_content"),
    utmTerm: cleanParam(params, "utm_term"),
  };
  const { utmSource, utmMedium } = campaign;
  const clickParams = campaignQueryAtSourceLimit
    ? query
      ? new URLSearchParams(query)
      : null
    : params;
  const sourceClickIds = sourceCampaign?.clickIds;
  // Click IDs in the landing URL, or reported by the service apart from it.
  const hasClickId = (key: string) =>
    Boolean(cleanParam(clickParams, key)) || Boolean(sourceClickIds?.includes(key));
  let paidClickId: string | undefined;
  if (clickParams || sourceClickIds?.length) {
    for (let i = 0; i < PAID_CLICK_IDS.length; i++) {
      const id = PAID_CLICK_IDS[i] as string;
      if (hasClickId(id)) {
        paidClickId = id;
        break;
      }
    }
  }
  const hasFacebookClick = clickParams || sourceClickIds?.length ? hasClickId("fbclid") : false;
  const clickIdType = paidClickId ?? (hasFacebookClick ? "fbclid" : null);
  const medium = utmMedium ? utmMedium.trim().toLowerCase() : "";
  const referrerHost = referrer ? normalizeHostSimple(referrer) : "";
  const host =
    referrerHost &&
    hostnames.length > 0 &&
    hostnames.some((name) => normalizeHostSimple(name) === referrerHost)
      ? ""
      : referrerHost;
  const source = utmSource ? normalizeHostSimple(utmSource) : "";
  const platform = source || host;
  let channel = host ? "Referral" : "Direct";
  if ((medium && PAID_MEDIUMS.has(medium)) || paidClickId) channel = "Paid";
  else if (medium && EMAIL_MEDIUMS.has(medium)) channel = "Email";
  else if (source && EMAIL_SOURCE_RE.test(source.replace(/[_-]/g, " "))) channel = "Email";
  else if (medium && SOCIAL_MEDIUMS.has(medium)) channel = "Social";
  else if (medium === "organic" && isSocial(platform)) channel = "Social";
  else if (medium && ORGANIC_MEDIUMS.has(medium)) channel = "Organic search";
  else if (hostMatches(platform, AI_DOMAINS)) channel = "AI assistants";
  else if (hasFacebookClick || isSocial(platform)) channel = "Social";
  else if (isSearch(platform)) channel = "Organic search";
  else if (utmSource || utmMedium || campaign.utmCampaign) channel = "Referral";

  const { clickIds: _clickIds, ...tags } = campaign as SourceCampaign;
  return {
    ...tags,
    clickIdType,
    channel,
    campaign_query_at_source_limit: campaignQueryAtSourceLimit,
  };
}

interface VisitActivity extends Record<string, unknown> {
  id: number;
  visitor_id: number;
  pageview_count: number;
  event_count: number;
  duration_seconds: number;
  engaged: boolean;
  entry_page_key: string | null;
  exit_page_key: string | null;
  referrer_domain: string | null;
  referrer_path: string | null;
  url_query: string | null;
  source_campaign: SourceCampaign | null;
  hostnames: string[];
}

const { visits, pageviews, events } = schema;

/**
 * Call with the visit rows locked for update, inside the transaction that owns
 * their raw writes. A visit whose summary is already as worked out is not
 * written again. The counting copy rewrites the visits' blocks
 * (packages/analytics): all of them, or with `markAll: false` only the blocks
 * of visits whose summary changed (the caller marks what else it changed).
 */
export async function refreshVisitSummaries(
  tx: Tx,
  ids: number[],
  options: { markAll?: boolean } = {},
) {
  const idList = JSON.stringify(ids);
  const mark = (list: string) => sql`
    insert into analytics_dirty (connector_id, kind, part)
    select distinct connector_id, 'visits', (id / ${ANALYTICS_BLOCK})::text from ${visits}
    where id in (select value::bigint from jsonb_array_elements_text(${list}::jsonb))
    on conflict (connector_id, kind, part) do update set marked_at = now()`;
  if (options.markAll ?? true) await tx.execute(mark(idList));
  const rows = await tx.execute<VisitActivity>(sql`
    with selected as (
      select id, connector_id, visitor_id, started_at, ended_at from ${visits}
      where id in (select value::bigint from jsonb_array_elements_text(${idList}::jsonb))
    ), activity as materialized (
      select v.id as visit_id, a.*
      from selected v cross join lateral (
        select p.visitor_id, p.viewed_at as at, true as pageview, false as engagement_only,
          false as key_event, null::integer as engagement_ms, p.source_pageview_id as source_id,
          p.page_key, p.url_query, p.referrer_domain, p.referrer_path, p.source_campaign
        from ${pageviews} p where p.visit_id = v.id and p.viewed_at between v.started_at and v.ended_at
        union all
        select e.visitor_id, e.occurred_at, false, e.engagement_only, coalesce(e.is_key_event, false),
          e.engagement_ms, e.source_event_id, null, null, null, null, null
        from ${events} e where e.visit_id = v.id and e.occurred_at between v.started_at and v.ended_at
        offset 0
      ) a
    ), session_visits as (
      select visit_id, count(*) filter (where pageview) as views,
        count(*) filter (where not pageview and not engagement_only) as imported_events,
        bool_or(key_event) as key_event,
        -- Visit time is first to last activity, pageviews and events, or the
        -- visible time the tag's engagement pings sent, whichever is longer
        -- (bounded to first-to-last + 5 s so forged pings or two side-by-side
        -- windows can't inflate visit time beyond real elapsed time, while a
        -- 10 s ping arriving a moment early still counts in full). Without
        -- pings (engagement_ms null: Umami, GA4) it is first to last activity.
        -- The stats layer (activityTimes) and retention count it the same way.
        greatest(
          floor(extract(epoch from (max(at) - min(at)))),
          least(
            floor(coalesce(sum(engagement_ms), 0) / 1000.0),
            floor(extract(epoch from (max(at) - min(at)))) + 5
          )
        ) as seconds
      from activity group by visit_id, visitor_id
    ), summary as (
      select visit_id, sum(views)::int as pageview_count, sum(imported_events)::int as event_count,
        coalesce(sum(seconds), 0)::int as duration_seconds, bool_or(key_event) as key_event
      from session_visits group by visit_id
    ), first_activity as (
      select distinct on (visit_id) visit_id, visitor_id
      from activity order by visit_id, at, source_id
    ), entry as (
      select distinct on (visit_id) visit_id, page_key, url_query, referrer_domain, referrer_path, source_campaign
      from activity where pageview order by visit_id, at, source_id
    ), exit_page as (
      select distinct on (visit_id) visit_id, page_key
      from activity where pageview order by visit_id, at desc, source_id desc
    )
    select v.id::float8 as id, coalesce(f.visitor_id, v.visitor_id)::float8 as visitor_id,
      coalesce(s.pageview_count, 0) as pageview_count, coalesce(s.event_count, 0) as event_count,
      coalesce(s.duration_seconds, 0) as duration_seconds,
      -- Pragnatics' engaged visit: 10 seconds
      -- or more, 2 pageviews or more, or a key event. A bounce is not engaged.
      coalesce(s.duration_seconds >= 10 or s.pageview_count >= 2 or s.key_event, false) as engaged,
      en.page_key as entry_page_key, ex.page_key as exit_page_key,
      en.referrer_domain, en.referrer_path, en.url_query, en.source_campaign, c.hostnames
    from selected v join connectors c on c.id = v.connector_id
    left join summary s on s.visit_id = v.id
    left join first_activity f on f.visit_id = v.id
    left join entry en on en.visit_id = v.id
    left join exit_page ex on ex.visit_id = v.id
  `);
  const updates = rows.map(({ url_query, source_campaign, hostnames, ...row }) => ({
    ...row,
    ...visitAcquisition(url_query, row.referrer_domain, hostnames, source_campaign),
  }));
  const changed = await tx.execute<{ id: number }>(sql`
    update ${visits} v set visitor_id = s.visitor_id,
      entry_page_key = s.entry_page_key, exit_page_key = s.exit_page_key,
      pageview_count = s.pageview_count, event_count = s.event_count,
      duration_seconds = s.duration_seconds, engaged = s.engaged,
      referrer_domain = s.referrer_domain, referrer_path = s.referrer_path,
      utm_source = s."utmSource", utm_medium = s."utmMedium", utm_campaign = s."utmCampaign",
      utm_content = s."utmContent", utm_term = s."utmTerm", click_id_type = s."clickIdType",
      campaign_query_at_source_limit = s.campaign_query_at_source_limit,
      channel = s.channel, summary_updated_at = now()
    from jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) as s(
      id bigint, visitor_id bigint, entry_page_key text, exit_page_key text,
      pageview_count int, event_count int, duration_seconds int, engaged boolean,
      referrer_domain text, referrer_path text, "utmSource" text, "utmMedium" text,
      "utmCampaign" text, "utmContent" text, "utmTerm" text, "clickIdType" text, channel text,
      campaign_query_at_source_limit boolean
    )
    where v.id = s.id and (v.summary_updated_at is null or (v.visitor_id, v.entry_page_key,
      v.exit_page_key, v.pageview_count, v.event_count, v.duration_seconds, v.engaged,
      v.referrer_domain, v.referrer_path, v.utm_source, v.utm_medium, v.utm_campaign,
      v.utm_content, v.utm_term, v.click_id_type, v.campaign_query_at_source_limit, v.channel)
      is distinct from (s.visitor_id, s.entry_page_key, s.exit_page_key, s.pageview_count,
      s.event_count, s.duration_seconds, s.engaged, s.referrer_domain, s.referrer_path,
      s."utmSource", s."utmMedium", s."utmCampaign", s."utmContent", s."utmTerm",
      s."clickIdType", s.campaign_query_at_source_limit, s.channel))
    returning v.id::float8 as id
  `);
  if (!(options.markAll ?? true) && changed.length)
    await tx.execute(mark(JSON.stringify(changed.map((c) => Number(c.id)))));
}

/** Rebuilds legacy summaries in bounded, restartable transactions. */
export async function backfillVisitSummaries(db: Database, progress?: (count: number) => void) {
  const [end] = await db.execute<{ id: number }>(
    sql`select coalesce(max(id), 0)::float8 as id from visits`,
  );
  let after = 0;
  let total = 0;
  while (after < (end?.id ?? 0)) {
    const ids = await db.transaction(async (tx) => {
      const rows = await tx.execute<{ id: number }>(sql`
        select id::float8 as id from visits
        where id > ${after} and id <= ${end?.id} and summary_updated_at is null
        order by visits.id limit 1000 for update
      `);
      const ids = rows.map(({ id }) => id);
      if (ids.length) await refreshVisitSummaries(tx, ids);
      return ids;
    });
    const last = ids.at(-1);
    if (last === undefined) break;
    after = last;
    total += ids.length;
    progress?.(total);
  }
  return total;
}
