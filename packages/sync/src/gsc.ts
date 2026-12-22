// Google Search Console sync.
//
// The worker (every 5 minutes) asks `gscDue` whether a Search
// Console connector has work, then runs `syncGsc`:
//
// - Daily job: for every search type, the site totals of the recent days (one
//   call each); then each day Pragnatics does not have yet, or still has as
//   `fresh`, is read in full (about 10 calls per day and type: queries,
//   pages, query and page pairs, countries, devices, search appearance,
//   branded split). Then hourly totals for the last 10 days, and sitemaps.
// - First copy: 16 months, one day at a time, newest first, for each search
//   type that has data (one call per type over 16 months finds the empty
//   ones). The plan and the position in it are saved after every day, so a
//   stopped run continues where it was.
// - Weekly job: URL inspection of the top pages (default 100).
// - Each answer of a day being read (a breakdown, or one page of it) is saved
//   as it arrives (sync_window_work, scope gsc-day), so a run that stops in
//   the middle of a big day goes on with the answers it has: no answer is
//   asked twice, and a slow property cannot repeat the same day forever. The
//   day itself is still written whole, in one transaction, and its saved
//   answers go with it. Saved answers older than 12 hours are asked again.
// - Days are Pacific Time and stored as Google gives them. Days from
//   Google's `firstIncompleteDate` on are `fresh` and read again until final.
// - A quota answer (HTTP 429, or Google's quota reasons) pauses the connector
//   for 15 minutes, Google's advice. What is done is saved.

export type { GscSyncOptions } from "./gsc/context.ts";
export { pacificDay } from "./gsc/context.ts";
export type { GscDue } from "./gsc/is-due.ts";
export { gscDue, gscSummary } from "./gsc/is-due.ts";
export { syncGsc } from "./gsc/run.ts";
