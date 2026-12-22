// Ad network sync: one job for every ad connector (AdSense, Mediavine,
// Ezoic, Raptive, Google Ad Manager, MGID, Sovrn, Freestar).
//
// The worker (every 5 minutes) asks `adsDue` whether an ad
// connector has work, then runs `syncAds`:
//
// - Daily job (once a day): the days since the newest day Pragnatics has, and
//   always the last 3 days again, because networks still change recent
//   revenue; older days not final yet have their totals read again too, until
//   the network marks them final or its month-close margin passes (AD_FINAL,
//   dayFinal). Each day is read in full: the network's day totals (one call per
//   up to 90 days), then the day's pages (most revenue first, up to the
//   connector's page limit). Today is never read: it is not over. Its place
//   is kept: stream `ads_daily_pages` holds the job's first day until it is
//   done (its `updated_at` is when the job started: days whose totals were
//   read since then are not read again), the days whose pages are read have
//   `ad_day_state.pages`, and a day whose pages are read in parts keeps the
//   network's place in `ad_day_state.pages_cursor`. So a run that stops goes
//   on where it stopped: in the totals (90 days a call), between days, even
//   inside one big day. An unfinished job is due at once.
// - First copy (once): every day's totals as far back as the network allows
//   (at most 3 years), newest first, 90 days per call; then the pages of
//   each day with revenue, newest first. A network without page rows
//   (Ad Manager, MGID, Sovrn) reads totals only. Its place is the database itself
//   (days read, days whose pages are read), so a stop only pauses it.
// - New metrics (once per catalog version): a day's totals and its page rows
//   each record the catalog version whose metrics they have in full
//   (`ad_day_state.metrics_version`, `pages_metrics_version`). Stored days
//   with an older one are read again, totals (90 days a call, newest first)
//   and then pages, after the first copy, paced like it. A read sets the
//   version only when every optional metric group came (or was refused: a
//   refused group is recorded in ad_metric_groups and not asked again for
//   this catalog version), also when the network gives no row (its old row
//   is then kept, never removed). A read where a group failed (a server
//   error, a timeout) keeps the day's old metrics of that group and counts a
//   try (`metrics_tries`): the day is read again an hour later at the
//   earliest, at most METRIC_TRIES times per catalog version, so it never
//   loops. Days past the network's history are marked without a call; a
//   network with no catalog metrics (Sovrn) marks every day without a call.
// - Capped days (once per raise of the page limit): a day whose pages
//   stopped at the page limit records it (`ad_day_state.pages_limit`); the
//   same job reads again the days capped by a lower limit than the
//   connector's now, newest first, paced and in parts like any read.
// - No network keeps a day's page list still while it is read in parts, so
//   a day read in more than one part is complete only when two whole reads
//   in a row give the same list (same pages, same numbers): its first whole
//   read is confirmed by a second (about twice the page calls; a day read
//   in one part is one answer and costs nothing more). The day starts again
//   (the parts read go) when the client says the list moved (`restart`:
//   Ezoic, Freestar), a page comes in two parts, the cheap end-of-day check
//   fails (the rows read don't match the network's count, or the day's
//   totals asked again, and those totals moved while it was read:
//   endOfDayCheck), or two whole reads differ. A day read in page order
//   (Ezoic, Freestar: `pagesInPageOrder`, not capped) can't lose rows to a
//   number change, so its two reads need the same pages only (the later
//   read's numbers are kept) and its end-of-day check counts rows only. At
//   most PAGE_RESTARTS restarts for one read of a day, counted over every
//   run (`pages_check.restarts`); then the rows read are kept, marked
//   incomplete (never complete), and the day is read again later, paced, at
//   most PAGE_TRIES times. One day's read takes at most DAY_SHARE of a run;
//   then the run goes on with the other days and jobs, and the day goes on
//   in the next run, so a day that keeps changing never starves the rest.
//   Rows set aside are saved only from the read that is stored.
// - Page rows read again replace the stored ones only when the day's whole
//   new list is read: parts go to ad_pages_next and are swapped in at the
//   end, in one transaction, so a stop or a failure never loses page rows.
// - Days are the network's own days in its own time zone (unknown for some
//   networks: then UTC decides which day is "yesterday").
// - A "slow down" answer (HTTP 429) pauses the connector for 15 minutes. A
//   refused key is marked and the next project's key is tried.

import { minorDigits } from "@pragnatics/core";

export type { AdsSyncOptions } from "./ads/context.ts";
export {
  ADS_REREAD_DAYS,
  DAY_SHARE,
  METRIC_TRIES,
  networkDay,
  PAGE_RESTARTS,
  PAGE_TRIES,
} from "./ads/context.ts";
export { dayFinal } from "./ads/day-rules.ts";
export type { AdsDue } from "./ads/is-due.ts";
export { adsDue, adsSummary } from "./ads/is-due.ts";
export { tolerance } from "./ads/page-checks.ts";
export { syncAds } from "./ads/run.ts";

/** The digits after the point of a currency's smallest unit (ISO 4217, packages/core/src/currency.ts). */
export { minorDigits };
