// Bing Webmaster Tools sync.
//
// The worker (every 5 minutes) asks `bingDue` whether a Bing
// connector has work, then runs `syncBing`:
//
// - Daily job (about 11 calls): site totals, terms, pages, crawl, sitemaps and
//   site issues. Each call returns Bing's whole history. Time series rewrite
//   their last 14 days (or 14 weeks) and keep older rows as they are, because
//   Bing changes recent numbers but older days disappear from it.
// - Weekly job, once Bing has a new Friday week: terms for the ranked pages
//   (plus page info), daily numbers for that week's top 100 terms, position
//   details for the top term and page pairs, and backlinks. About one call a
//   second, slower after errors. The plan and the position in it are saved
//   after every item, so a stopped run continues where it was.
// - Snapshots (sitemaps, site issues, page info, backlinks) get a new row only
//   when something changed, and a `gone` row when Bing stops listing an item.
// - Same run bookkeeping as Umami: one run per connector (advisory lock), a
//   `sync_runs` row per run, rate limit cooldowns, and a total check in
//   `sync_checks`.

export type { BingSyncOptions } from "./bing/context.ts";
export type { BingDue } from "./bing/is-due.ts";
export { bingDue, bingSummary } from "./bing/is-due.ts";
export { syncBing } from "./bing/run.ts";
export { same } from "./bing/snapshots.ts";
export { bingPageUrl } from "./bing/weekly-targets.ts";
export { setCursor, storableRaw, upsert } from "./bing/writes.ts";
