// The checks that tell whether a day's page list moved while it was read: the end-of-day check against the day's totals and the print two whole reads must share.
import { minorDigits } from "@pragnatics/core";
import { and, eq, sql } from "drizzle-orm";
import { type AdPagesCheck, type AdPagesPrint, adDaily, adPagesNext, type Ctx } from "./context.ts";

/** The day's totals the end-of-day check compares a page read with. */
export type DayNumbers = { revenue: string | null; impressions: number | null };

/** Exact decimal text without its extra zeros ("1.250" and "1.25" are the same). */
function sameNumber(a: string | number | null, b: string | number | null) {
  const norm = (v: string | number | null) => {
    if (v === null) return null;
    let t = String(v).trim();
    const neg = t.startsWith("-");
    if (neg) t = t.slice(1);
    if (t.includes(".")) t = t.replace(/0+$/, "").replace(/\.$/, "");
    t = t.replace(/^0+(?=\d)/, "");
    return neg && t !== "0" ? `-${t}` : t;
  };
  return norm(a) === norm(b);
}

/**
 * How far a day's page rows may add up from its revenue and still match:
 * one smallest unit of the currency (0.01 USD, 1 JPY, 0.001 KWD), as exact
 * decimal text. Kept tight on purpose: a day whose pages differ by more
 * (rounding over many rows, or a network that lists its pages that way)
 * goes on to the confirm read only when its totals did not move while it
 * was read, so a gap only costs a read again when the totals moved.
 */
export function tolerance(currency: string): string {
  const d = minorDigits(currency);
  return d === 0 ? "1" : `0.${"0".repeat(d - 1)}1`;
}

/**
 * The cheap end-of-day checks of a day whose pages were read in parts: early
 * signs that the list moved under the read, each a call or two at most. They
 * never prove a read complete: only the confirm read does (readPages). After
 * the last part the rows read (in ad_pages_next) are checked against facts
 * read apart from them:
 * 1. the network's own count of the day's rows, when it gives one (Ezoic,
 *    Freestar): the pages read (rows set aside included) must be as many;
 * 2. the day's totals, asked again now (one call; two for Raptive, whose
 *    totals ask video earnings too): the page rows' revenue must add up to
 *    the day's revenue within one smallest unit of its currency
 *    (`tolerance`), and their impressions to the day's impressions where
 *    every row and the day give them (exactly). Not for a day read in page
 *    order (`byPage`: Ezoic, Freestar, not capped): a number change can't
 *    move its rows, so its totals would only say the numbers moved.
 * A page read twice is caught as each part is written (readPages).
 * When the totals don't add up (2), the network may simply list its pages
 * that way (Mediavine lists only its top pages; Raptive says its pages can
 * differ from the site total by about 1%): if the day's totals are the same
 * as before the read began (`before`), the gap is taken as the network's
 * own and the read goes on to the confirm read. Otherwise the list may have
 * changed under the read: it is read again at once.
 * `reason` when the read failed; `now`: the totals asked now (the next
 * read's `before`), when asked.
 */
export async function endOfDayCheck(
  ctx: Ctx,
  date: string,
  check: AdPagesCheck,
  total: number | undefined,
  byPage: boolean,
): Promise<{ reason?: string; now?: DayNumbers }> {
  const nextOfDay = and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date));
  const stored = await ctx.db.$count(adPagesNext, nextOfDay);
  // Rows the network listed but the client set aside are pages too.
  const pages = stored + (check.listed - check.kept);
  if (total !== undefined && pages !== total)
    return { reason: `${pages} pages read, the network counts ${total}` };
  // Read in page order, a number that changes moves no row: the totals
  // would only say the numbers moved (a recent day's do), not that a page
  // was missed. The count, the client's place check and the confirm read's
  // pages are the checks.
  if (byPage) return {};
  const fresh = await ctx.client.days(date, date, ctx.signal);
  const day = fresh.rows.find((r) => r.date === date);
  const now: DayNumbers = { revenue: day?.revenue ?? null, impressions: day?.impressions ?? null };
  const dayRevenue = now.revenue ?? "0";
  const currency =
    day?.currency ??
    (
      await ctx.db
        .select({ currency: adPagesNext.currency })
        .from(adPagesNext)
        .where(nextOfDay)
        .limit(1)
    )[0]?.currency ??
    "USD";
  const [sum] = await ctx.db.execute<{
    rows: number;
    revenue: string;
    close: boolean;
    impressions: string | null;
    withImpressions: number;
  }>(sql`
    select count(*)::int as rows, coalesce(sum(revenue), 0)::text as revenue,
      abs(coalesce(sum(revenue), 0) - ${dayRevenue}::numeric) <= ${tolerance(currency)}::numeric as close,
      sum(impressions)::text as impressions, count(impressions)::int as "withImpressions"
    from ad_pages_next where connector_id = ${ctx.connectorId} and date = ${date}::date`);
  const revenueOk = sum?.close === true;
  const impressionsOk =
    now.impressions === null ||
    !sum ||
    sum.rows === 0 ||
    sum.withImpressions < sum.rows ||
    sameNumber(sum.impressions, now.impressions);
  if (revenueOk && impressionsOk) return { now };
  // Totals that did not move only say the gap is the network's own; the
  // confirm read still decides whether the read is complete.
  const before = check.before;
  if (
    before &&
    sameNumber(before.revenue, now.revenue) &&
    sameNumber(before.impressions, now.impressions)
  )
    return { now };
  return {
    reason: `its page rows add up to ${sum?.revenue ?? "0"} of the day's ${now.revenue ?? "no"} revenue${
      impressionsOk ? "" : ` (impressions ${sum?.impressions ?? "0"} of ${now.impressions})`
    }, and the day's totals changed while it was read`,
    now,
  };
}

/**
 * What a whole read of a day's list gave (its rows in ad_pages_next), to
 * compare with the next whole read: the rows' count, the rows set aside,
 * and digests of every row's page and numbers, and of their metrics. Pages
 * as the network gave them, not their page keys: a page rule change between
 * the two reads is not a change of the list.
 */
export async function readPrint(
  ctx: Ctx,
  date: string,
  check: AdPagesCheck,
  failed: boolean,
  capped: boolean,
): Promise<AdPagesPrint> {
  const [p] = await ctx.db.execute<{
    rows: number;
    numbers: string;
    metrics: string;
    pages: string;
  }>(sql`
    select count(*)::int as rows,
      md5(coalesce(jsonb_agg(jsonb_build_array(page, currency, trim_scale(revenue),
        impressions, clicks, pageviews) order by page), '[]'::jsonb)::text) as numbers,
      md5(coalesce(jsonb_agg(jsonb_build_array(page, metrics) order by page), '[]'::jsonb)::text)
        as metrics,
      md5(coalesce(jsonb_agg(page order by page), '[]'::jsonb)::text) as pages
    from ad_pages_next where connector_id = ${ctx.connectorId} and date = ${date}::date`);
  return {
    rows: p?.rows ?? 0,
    aside: check.listed - check.kept,
    numbers: p?.numbers ?? "",
    metrics: p?.metrics ?? "",
    pages: p?.pages ?? "",
    capped,
    metricsFailed: failed,
  };
}

/**
 * Two whole reads gave the same list: as many rows and rows set aside, and
 * the same pages. Read in page order (`byPage`: Ezoic, Freestar), neither
 * read cut at the page limit, a number that changes can't move a row, so
 * the pages are enough (the later read's numbers are kept: a recent day's
 * still move). Else (Raptive, Mediavine: most revenue first, or an opaque
 * order) the numbers must be the same too, and the metrics, unless a
 * read's optional metrics failed (the day's page metrics are then read
 * again later anyway).
 */
export const samePrint = (a: AdPagesPrint, b: AdPagesPrint, byPage: boolean) =>
  a.rows === b.rows &&
  a.aside === b.aside &&
  (byPage && !a.capped && !b.capped && a.pages !== undefined
    ? a.pages === b.pages
    : a.numbers === b.numbers && (a.metricsFailed || b.metricsFailed || a.metrics === b.metrics));

/** The day's stored totals: what is known before a read begins. */
export async function storedNumbers(ctx: Ctx, date: string): Promise<DayNumbers> {
  const [d] = await ctx.db
    .select({ revenue: adDaily.revenue, impressions: adDaily.impressions })
    .from(adDaily)
    .where(and(eq(adDaily.connectorId, ctx.connectorId), eq(adDaily.date, date)));
  return { revenue: d?.revenue ?? null, impressions: d?.impressions ?? null };
}
