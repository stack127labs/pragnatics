// A project as the API gives it back, the project name check, and the notes shown after changing its time zone, week start or raw-row limit.
import type { schema } from "@pragnatics/db";
import { BadRequest } from "./routes.ts";

/** Longest project name a rename accepts. */
const PROJECT_NAME_MAX = 100;
/** A project as the API gives it after a change. */
export const projectOut = (p: typeof schema.projects.$inferSelect) => ({
  id: p.id,
  name: p.name,
  slug: p.slug,
  type: p.type,
  timeZone: p.timeZone,
  weekStart: p.weekStart,
  rawKeepMonths: p.rawKeepMonths,
});

/** What changing the time zone does (shown after the change and in the settings). */
export const TIME_ZONE_NOTE =
  "Days, hours and ranges now follow the new time zone. Nothing stored is lost or copied again: raw visits are kept in UTC and are counted again in the new zone; days stored as totals (GA4, Search Console, Bing, ad networks) stay the service's own days. GA4's visitors for whole ranges are asked again for the new days when first read.";

/** What changing the week start does. */
export const WEEK_START_NOTE =
  "This week, last week and weekly chart steps now start on the new day. On GA4 days, visitors of weeks that start on another day than Monday are asked from GA4 when a chart needs them, so they may take a moment to load.";

/** What a raw-row limit does. */
export const rawKeepNote = (months: number | null) =>
  months === null
    ? "Raw rows are kept for good again. Rows already removed don't come back: their months stay saved daily totals."
    : `Raw rows (single pageviews, events and event properties) older than ${months} months are saved as daily totals and then removed by the worker, on every run (a little each run, so a long backlog takes several runs; a month is saved only once the connector's import has read it whole). Saved for those months: daily totals, the lists of pages, entry pages, traffic sources, places, technology and events (and the page × channel × country × device split), and exact visitors of each day, week (of the project's week start) and month, so charts and those lists keep their numbers. To save disk, a day keeps its 1,000 most viewed pages and entry pages one by one and the rest in an (other) row (every page is kept per month), and week visitors of the 5,000 pages with the most visitors. Lost for good: hourly charts; event properties; visit paths; the lists of exit pages, referrers, page titles, hostnames, screens, languages, utm_content and utm_term; page lists filtered by entry page or by event, and other filters no saved list has together; exact visits for several pages together (a page group or a page filter matching several pages gives visits as at least and at most); exact visitors of ranges that are not one day, week or month (given as at least and at most); and later page address changes that split a page (saved months keep the paths they were saved with; two that become one page are joined, their visitors in a saved week or month given as at least and at most). Saved days are days in the project's time zone when first saved, and stay there. A connector shared with another project keeps the longest time any of its projects asks for. Daily totals stored by GA4, Search Console, Bing and ad networks are not affected.`;

export const checkProjectName = (name: string) => {
  if (!name) throw new BadRequest("The project name can't be empty");
  if (name.length > PROJECT_NAME_MAX)
    throw new BadRequest(`The project name can be at most ${PROJECT_NAME_MAX} characters`);
};
