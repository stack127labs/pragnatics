// GA4 BigQuery copy: GA4's daily export tables → Pragnatics' raw layer (visitors,
// visits, pageviews, events, event properties), like Umami's rows.
//
// Runs inside the GA4 sync (packages/sync/src/ga4.ts), before the Data API
// jobs, at most every 6 hours unless a copy is in progress:
//
// 1. Link check: the property's BigQuery link (GA4 Admin API), its dataset
//    and day tables (BigQuery API), and the property's key events. What was
//    found is kept on the connector config (`bigQuery`), with a message that
//    says exactly what is missing.
// 2. Copy: every day table not copied yet, oldest first, plus the last 3
//    day tables again once a day (Google changes a day for up to 72 hours).
//    One query job per day, ordered by visit and paged; each page's complete
//    visits are written in one transaction with the plan's place (job, page
//    token and the rows of a visit cut by the page end), so a stop only pauses it.
// 3. Which copy fills which day (BigQuery or the Data API), per day: a day whose table is copied
//    whole (its last page written; an empty table counts) is raw. The copied
//    days are kept on the connector config (`bigQuery.rawDays`, runs of days),
//    and the Data API's totals for the day are deleted in the same
//    transaction. Every other day (not copied yet, the newest 1 to 2 days,
//    days after the link is removed) stays totals: the Data API jobs write
//    every day not copied and skip copied ones (ga4.ts).
// 4. Once-per-session key events: after each page, the first event of each
//    such name in each visit written is the key event, over every stored
//    row of the visit (a visit across midnight is in two day tables).
// 5. A day read again replaces its rows: each read of the newest day tables
//    keeps which raw rows it wrote (ga4_export_rows), and the transaction
//    that writes a read's last page removes the rows the earlier read wrote
//    that this read no longer has (Google corrected the export), with visits
//    left without activity; the visits and visitors left are worked out
//    again. A day copied before ga4_export_rows existed has no earlier read
//    kept: its first read again replaces every raw row in the day's sure
//    hours (dayRange: never an hour a neighbouring day may own, around a
//    time zone change).
// 6. A day table bigger than the connector's limit on bytes billed
//    (`bigQueryMaxGb`) is not read: BigQuery refuses it without billing it,
//    the day is kept as "too big" with a note (`bigQuery.tooBig`) and stays
//    totals from the Data API. Raising the limit reads it at the next check.
//    A copied day read again that is now too big stops being raw in one
//    transaction: its raw rows go and the Data API reads its totals (onUncopied).
// 7. Any other BigQuery failure stays in this copy: ga4.ts goes on with the
//    Data API jobs, and the copy waits (`bigQuery.retryAt`) before it tries
//    again. A refused key still stops the run, so the next key is tried.
// 8. Days are the property's days in the time zone that applied to each day
//    (ga4ZoneOn: GA4 does not move days before a time zone change).
// 9. Streaming export (optional): Google fills `events_intraday_YYYYMMDD`
//    during the day and deletes it once the day's daily table is complete.
//    A day with an intraday table and no daily table is read from the
//    intraday table, the same way, before any daily table (the plan puts
//    them first), hourly (every 3 hours once a full read of the day bills
//    100 MB or more: INTRADAY_BIG_BYTES) until a read starts an hour after
//    the day ended. A full read makes the day raw and "still filling"
//    (`bigQuery.intradayDays`), unless GA4's daily totals of the day have
//    more pageviews than the read (with the page views the read had to skip,
//    cookieless pings: GA4 counts them): then the day stays totals and is
//    read again. When the daily table appears, the day is read from it: the
//    intraday rows it no longer has go (5) and the day stays raw.
// 10. A day still filling never stays partial: when the link check is not
//    ready (link removed, Daily off, no access), or no daily table is listed
//    INTRADAY_GIVE_UP_MS after the day ended, a day whose last intraday read
//    started before the day settled becomes a totals day again (its raw rows
//    go and the Data API reads its totals, as for a day too big). A day whose
//    last read settled keeps it: it has everything Google streamed, and stops
//    being "still filling" at INTRADAY_GIVE_UP_MS.

import { ga4ZoneOn, ga4ZonesOn } from "./ga4-zones.ts";

export type { BigQueryCtx } from "./ga4-bigquery/context.ts";
export { bigQueryJob, saveBigQueryCheck } from "./ga4-bigquery/job.ts";
export { resolveSessionKeyEvents } from "./ga4-bigquery/raw-rows.ts";
export type { BigQueryState, IntradayRead, TooBigDay } from "./ga4-bigquery/state.ts";
export {
  allInSpans,
  BIGQUERY_CHECK_MS,
  BIGQUERY_FRESH_TABLES,
  BIGQUERY_INTRADAY_BIG_MS,
  BIGQUERY_INTRADAY_MS,
  BIGQUERY_RETRY_MS,
  BIGQUERY_SCOPE,
  bigQueryCheckDue,
  bigQueryState,
  bigQueryWaiting,
  copiedSpans,
  INTRADAY_BIG_BYTES,
  INTRADAY_GIVE_UP_MS,
  INTRADAY_SETTLE_MS,
  inSpans,
  intradayDays,
  intradayEvery,
  intradayNote,
  tooBigNote,
  withoutSpanDay,
  withSpanDay,
} from "./ga4-bigquery/state.ts";

// Shared with raw data retention (ga4-zones.ts); kept exported from here.
export { ga4ZoneOn, ga4ZonesOn };
