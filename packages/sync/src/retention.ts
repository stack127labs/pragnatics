// Raw-row retention (second audit G1) and the low-disk warning.
//
// A project can keep raw rows (single pageviews, events, event properties and
// the visits they belong to) for a number of months (projects.raw_keep_months;
// null, the default, keeps everything). A website analytics connector shared
// by several projects keeps the longest time any of them asks for, and
// everything when one of them keeps everything.
//
// Before a month's raw rows go, the worker saves that month as totals days,
// worked out from the raw rows
// with the same rules the raw answers use: per day the site's numbers
// (totals_days), the breakdowns (totals_breakdowns: pages, entry pages,
// traffic sources, places, technology, events, and the page × channel ×
// country × device split) and the exact visitors of one value of each common
// field (totals_period_visitors, period `day`), and the exact visitors of
// each calendar month and of each week, for the week starts the connector's
// projects use when the month is saved (totals_period_visitors, periods
// `month` and `week`).
//
// Retention is there to save disk, so the long tail of pages is kept per
// month, not per day (a site with 100,000 pages seen once or twice a month
// would otherwise keep more rows than it removes):
// - pages and entry pages: per day only the PAGE_DAY_ROWS most viewed, and
//   one (other) row with the rest of the day (its day state says so, as
//   GA4's grouped days do); per month every page (kinds `page_month` and
//   `entry_page_month`, dated the 1st), which answers ranges of whole months.
// - the page split: per day the SPLIT_DAY_ROWS most viewed combinations, and
//   the rest as (other) pages kept by channel, country and device, so a
//   channel, country or device filter stays exact.
// - week visitors of one page or entry page: the WEEK_PAGE_ROWS pages with
//   the most visitors per week; other pages' weeks give at least and at most.
//   Month visitors keep every page.
// A day's totals stay exact either way: the (other) rows hold the rest. A
// GA4 export saves no month rows (its months mix copied and Data API days),
// so its days keep every page; only its page split is cut.
//
// Only months the import has finished are saved: a month (and every week that
// overlaps it) must end on or before the first day the data cursor has not
// finished (Pragnatics' own script has no cursor: its newest stored day); a
// connector never imported saves nothing. So raw_kept_from never passes the
// import, and no day is skipped before it was read.
//
// The days are the connector's days in its time zone (connectors.config
// .timeZone). A connector without one (Umami, Pragnatics' own script) uses
// its projects' time zone (UTC when they differ) and keeps it on its config
// from the first day saved, so the saved days match the project's days.
// Saved days are never moved: a later change of the project's time zone
// leaves them in the zone they were saved in (answers say so).
// A GA4 export's days are in the zone the property had on them (ga4-zones.ts,
// as the copy wrote them): a month is saved in it, and a month with a change
// of the property's time zone pauses saving (propertyZone).
//
// The work is split into short steps, each one transaction holding the
// connector's sync lock, the whole step limited to STEP_LIMIT_MS (or the
// run's time left): before each statement its timeout is set to the step's
// time left. The steps: the start of counting changes to the raw rows the
// month's totals read (raw_changes: its days and those of every week saved
// with it, which can start in the month before or run into the next; triggers
// on the raw tables count every write that changes a value saved, in the
// write's own transaction, migration 0040), each (period, field) of the
// month's visitors, the month's page rows, then each day. An import can add
// or change rows between steps, so a last step checks no change was counted
// since the start (a change undone meanwhile still counts): then it moves
// connectors.raw_kept_from past every day of the month at once; otherwise
// everything saved of the month is saved again (CHANGE_TRIES times over
// runs, then saving pauses for the connector). The first and last steps take
// the connector's raw-write lock for a moment, so no write is half counted. From then
// on those days are totals days for the connector (the stats layer routes
// them, mixed ranges too), and no import brings their raw rows back
// (engine.ts, ga4-bigquery.ts). A step that runs out of its full time (or a
// run killed during one) makes the connector's steps smaller from the next
// run (config.retention.split): page steps of a month go in 4, 16, then 64
// parts by page, and a day goes one breakdown per step; done parts are kept.
// A step that can't be made smaller and still runs out of time pauses saving
// for the connector (config.retention.paused, PAUSE_DAYS) instead of trying
// it again every run: the run's line, `pnpm cli status` and project settings
// say so, and `pnpm cli retention resume` goes on at once. For a GA4
// connector the saved days leave `bigQuery.rawDays`, and only days copied
// whole from the export are saved (other days are already the Data API's
// totals); GA4 keeps its own visitors.
//
// Then the rows before raw_kept_from are removed, a batch at a time, each
// batch in its own transaction with the counting copy's parts marked changed
// in the same transaction (so the copy drops them too). Safe to stop at any
// line: a stopped run leaves whole steps and batches done, and the next run
// goes on. A month's raw rows stay until all of it is saved. A late import
// into the first days of the next month, after a month was saved, still
// leaves the week that runs across the two months as it was saved. Visitors
// are kept: they are small, and new visitors are worked out from their
// first-seen time. Last, monthly raw partitions left empty give their disk
// space back (reclaimPartitions): removed rows alone leave it in the files.
//
// What the saved months lose: hourly charts, filters that no one stored
// breakdown has together (also the top lists of exit pages, referrers,
// titles, hostnames, screens, languages, utm_content and utm_term, and page
// lists filtered by entry page or event), event properties, visit paths,
// exact visits for several pages together (a page group, a page prefix: a
// visit that saw two of them is in both rows, so they are at least and at
// most), exact visitors of ranges that are not one day, week or month (those
// are given as at least and at most), new visitors of pages, entry pages and
// traffic sources for those ranges (null: a visitor first seen on one day
// who comes back by another page or source later is new only in the week
// and month saved), a page outside a day's most viewed in
// day and week steps and in ranges that are not whole months (its numbers
// are at least: the rest is in the day's (other) row), and later page rule
// changes that split a page (saved rows keep the paths they were saved with;
// the re-count only joins paths that become one key, page-rules.ts: their
// numbers add up, their week and month visitors are at least and at most). A visit across midnight counts
// once on each of its days, as totals days count it.

export type { RetentionResult } from "./retention/connectors.ts";
export {
  MAX_SPLIT,
  monthImported,
  OTHER,
  PAGE_DAY_ROWS,
  propertyZone,
  RETENTION_BATCH,
  RETENTION_CAPS,
  rawFloor,
  retentionCut,
  retentionCutDay,
  retentionLimits,
  SPLIT_DAY_ROWS,
  STEP_LIMIT_MS,
  WEEK_PAGE_ROWS,
} from "./retention/connectors.ts";
export type { StorageStatus } from "./retention/disk.ts";
export { diskWarning, LOW_DISK_BYTES, LOW_DISK_SHARE, storageStatus } from "./retention/disk.ts";
export type { RetentionEstimate } from "./retention/estimate.ts";
export {
  estimateRetention,
  projectRetentionEstimate,
  ROW_BYTES,
  retentionHelps,
} from "./retention/estimate.ts";
export {
  RECLAIM_LIMIT_MS,
  RECLAIM_MIN_BYTES,
  REINDEX_LOCK_MS,
  REINDEX_MS,
  reclaimPartitions,
} from "./retention/remove.ts";
export { runRawRetention } from "./retention/run.ts";
export { CHANGE_TRIES } from "./retention/save-month.ts";
export type { RetentionPause } from "./retention/steps.ts";
export {
  PAUSE_DAYS,
  pauseText,
  RAW_LOCK_MS,
  resumeRetention,
  retentionPause,
  retentionTestHooks,
} from "./retention/steps.ts";
