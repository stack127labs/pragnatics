// Google Analytics 4 sync.
//
// The worker (every 5 minutes) asks `ga4Due` whether a GA4
// connector has work, then runs `syncGa4`:
//
// - Daily job: new days, the last 3 days again for every table (GA4 changes
//   data for 24 to 48 hours), the last 12 days for the tables with key events
//   (key events can change for 12 days), the current ISO week and month of
//   GA4's own users, and the current and previous ISO week and month of GA4's
//   own users per breakdown value.
// - First copy: from the property's first day, one month per table, newest
//   month first. Each report is paged at 250,000 rows with `offset`; the
//   plan and the place in it are saved after every page, so a stop or the
//   token budget only pauses it.
// - Period users: after the first copy, GA4's own users per ISO week and
//   month for every breakdown (totals_period_visitors) over the whole history, one
//   month at a time, newest first. It has its own stream (ga4_periods), so a
//   connector copied before it existed gets it by itself on the next sync.
// - Page split days GA4 cut short (an "(other)" row: too many rows that day)
//   are asked again in smaller pieces (per device, then channel group, then
//   continent) until no piece is cut or a safety limit is reached; the day
//   keeps its flag only when still cut. Days with more rows than the
//   connector keeps are asked again the same way, each piece with a limit
//   of its own. With a query allowlist, the split is asked in two reports
//   GA4 filters by page view: the page views whose query string holds no
//   kept parameter, without query strings (so campaign tags and click IDs
//   don't multiply its rows), and those whose query string holds one.
// - Tokens: GA4 says after every answer how many are left. At 10% or less,
//   the client stops and the connector waits for the reset (daily at midnight
//   Pacific, hourly at the next hour). One request at a time; after 3 server
//   errors the connector waits an hour; a 429 pauses it.
// - The property's time zone and currency come with every report (GA4's
//   response metadata). A change is kept on the connector (config.timeZone,
//   config.currency, and config.propertyChanges with a note), and the days it
//   affects are read again (ga4-reread): every stored day's revenue for a new
//   currency, the last week for a new time zone (GA4 does not move older days).
// - Days are the property's days (its time zone), stored as GA4 gives them.
//   Users are never added up: totals_period_visitors keeps GA4's own week and
//   month users, for the site and per breakdown value.
//
// This is GA4's clean up step: it turns GA4's
// reports into Pragnatics' totals tables (totals_days, totals_breakdowns,
// totals_period_visitors, totals_day_state) with Pragnatics names, page keys and
// ISO country codes. Nothing after it knows the data came from GA4.

export { ga4Page } from "./ga4/breakdown-rows.ts";
export type { Ga4SyncOptions } from "./ga4/context.ts";
export { PAGE_READ } from "./ga4/day-state.ts";
export { addDays, dayIn, isoWeekMonday, weekStart } from "./ga4/days.ts";
export type { Ga4Due } from "./ga4/due.ts";
export { ga4Due, ga4Summary } from "./ga4/due.ts";
export type { Ga4PropertyChange } from "./ga4/property-changes.ts";
export { propertyChangeNotes, propertyChanges, propertyZoneOn } from "./ga4/property-changes.ts";
export { GA4_SPLIT_MAX_PIECES, SPLIT_NO_QUERY } from "./ga4/split-pieces.ts";
export { syncGa4 } from "./ga4/sync.ts";
export type { Ga4Table } from "./ga4/tables.ts";
export {
  GA4_FRESH_DAYS,
  GA4_KEY_EVENT_DAYS,
  GA4_NOT_EVENTS,
  GA4_PERIOD_DAYS,
  GA4_PERIOD_KINDS,
  GA4_TABLES,
  GA4_TODAY_MS,
} from "./ga4/tables.ts";
