// The API's notes (meta.notes) said for people. The notes are written for
// scripts and AI apps: field names, ISO dates, rules. The page shows only
// what changes what a number means, in one plain sentence each, and leaves
// out what it already says elsewhere (the time-zone line, the warnings over
// the chart, the chart's own note) and the reference text AI apps need.
// The full notes stay in the API and the MCP server.

import { readableDays } from "./search-numbers.ts";

/** "America/New_York" → "New York". */
const zoneName = (tz: string) => (tz.split("/").pop() ?? tz).replace(/_/g, " ");

/** The day list a note gives ("2026-11-28, 2026-11-29, …"), readable. */
const days = (list: string) => readableDays(list.trim());

type Rule = [RegExp, (m: RegExpMatchArray, service: string) => string | null];

/** Notes the page says elsewhere, or reference text for scripts and AI apps: not shown. */
const HIDDEN: RegExp[] = [
  // The glossary of totals days (packages/stats TOTALS_NOTES) and source notes.
  /^These days are the connector's own totals per day/,
  /^visits, pageviews and events are the connector's own counts/,
  /^bounceRate is the share/,
  /^Channels are Pragnatics' channels/,
  /^visits are not exact here/,
  /^Page paths, titles, campaign names and event names come from/,
  /^This answer comes from the connector's/,
  /^revenue is in the connector's currency/,
  /^Key events are the events the connector marks/,
  // Which numbers the connector gave itself: exact, nothing to say.
  /^(visitors|visits) (for|of \d+ chart) .* the connector's own number/,
  /^visitors is the connector's own number for this ISO week or month/,
  /^Visitors of the listed values/,
  // Visitors or visits without a number: the visitors line and the chart say so.
  /^(visitors|visits) (for|of \d+ chart) .* is null/,
  /^(visitors|visits) (for|of \d+ chart) .* are null/,
  // The chart's own note (Quick glance) says these.
  /^(Visitors|Visits)\b.* GA4's whole days \(/,
  /^GA4 page-group visitors are counted per GA4 day/,
  // GA4's count of a little earlier: the number's tooltip says when (cards' `counted`).
  /^(Visitors|Visits|visitors|visits) are GA4's count at /,
  /GA4 can't count visitors for a group this large/,
  /^No data before /,
  // The filter bar says this.
  /^No page group has the ID or name/,
  // The time-zone line under the page says whose days these are.
  /^Hours are the project's hours/,
  /^Days are the connector's own days in its time zone/,
  /^Days are the project's days/,
  /^Where a day is cut by hours/,
  /^Days saved by raw data retention are days in/,
  /^Totals days are the connector's days in/,
  /^This range has totals days/,
  /^The compared period \(.*\) has \w+ days, answered on its own/,
  // The warnings over the chart say these (days and hours left out, the copy).
  /^Days \S+ to \S+ are left out of these numbers/,
  /^\d{4}-\d{2}-\d{2}: the hours from /,
  /^Pragnatics is still copying this connector's history/,
  // Page group answers for AI apps (their cards say these in their own words).
  /^google counts each page once by page key/,
  /^Bing has no index status per page/,
  /^visits: visits with a pageview of one of the group's pages/,
  /are totals days \(no visit paths are kept\)/,
  /startedInGroup is at least/,
];

/** Notes said in plain words. A rule that gives null hides the note. */
const RULES: Rule[] = [
  [
    /^Days before (\d{4}-\d{2}-\d{2}) were saved as daily totals/,
    (m) =>
      `Days before ${days(m[1] ?? "")} are kept as daily totals, so they have no hours, visit paths or event properties.`,
  ],
  [
    /^Saved days keep the page keys .*days before (\d{4}-\d{2}-\d{2})\.$/,
    (m) =>
      `Days before ${days(m[1] ?? "")} keep the page addresses they were saved with: later changes to the address rules don't apply to them.`,
  ],
  [
    /^The page split .* kept per day only/,
    (_, s) => `With this filter, days are ${s}'s own whole days, in its time zone.`,
  ],
  [
    /^GA4's days are counted whole for this answer/,
    () => "Days here are GA4's own whole days, in its time zone.",
  ],
  [
    /^Hours for (.+?) \(the connector's time zone, ([^)]+)\) aren't copied yet/,
    (m, s) =>
      `Hours for ${m[1]} aren't copied yet, so those are ${s}'s whole days (${zoneName(m[2] ?? "")} time).`,
  ],
  [
    /^(\d+) day\(s\) of the connector count whole on their own date in the chart \(([^)]+)\)/,
    (m, s) => {
      const one = m[1] === "1";
      return `In the chart, ${m[2]} ${one ? "is a whole day" : "are whole days"} in ${s}'s time zone, so ${one ? "it" : "they"} can be off by a few hours. The total is exact.`;
    },
  ],
  [
    /^The hours from (.+) \([^)]+\) have no numbers: (.*)$/,
    (m) =>
      `The hours from ${m[1]} have no numbers ${/page split/.test(m[2] ?? "") ? "with this filter" : "yet"}.`,
  ],
  [
    /^The connector may still change \d+ day\(s\) of this range \(([^)]+)\)/,
    (m) => `Numbers for ${days(m[1] ?? "")} can still change.`,
  ],
  [
    /raw data retention kept only the most viewed/,
    () =>
      "On some days kept as daily totals, less-visited pages are grouped together, so a page or page group can have more than shown.",
  ],
  [
    /^On \d+ day\(s\)( cut by hours)? the connector grouped its rarest values/,
    (_, s) => `On some days ${s} grouped its rarest values into one “(other)” row.`,
  ],
  [
    /reached the connector's row limit/,
    (_, s) => `On some days ${s} listed only its top rows, so the rarest are missing.`,
  ],
  [
    /is not exact for kept query parameters/,
    () => "On some days pages are listed without their query strings.",
  ],
  [
    /^The connector's currency changed/,
    (_, s) => `${s}'s currency changed, so revenue isn't added up until older days are updated.`,
  ],
  [
    /^The connector's time zone changed from (\S+) to (\S+) \(seen (\d{4}-\d{2}-\d{2})\)/,
    (m, s) =>
      `${s}'s time zone changed from ${zoneName(m[1] ?? "")} to ${zoneName(m[2] ?? "")} on ${days(m[3] ?? "")}, so days around the change can look short or long.`,
  ],
  [/^newVisitors is null here/, () => "New visitors can't be counted for these dates."],
  [
    /^revenue is null: these days have revenue in (.+?), and/,
    (m) => `Revenue isn't added up: these days have revenue in ${m[1]}.`,
  ],
  [
    /^The change in revenue is null/,
    () => "The revenue change isn't shown: the two periods are in different currencies.",
  ],
  [
    /^The compared period cannot be answered for this question/,
    () => "Nothing to compare with: the compared period can't be answered with these filters.",
  ],
];

/** Signs of text written for scripts: never on the page, whatever the note. */
const FOR_SCRIPTS =
  /\b(visitorsAtLeast|visitorsAtMost|visitsAtLeast|visitsAtMost|startedInGroup|cameFromOther|meta\.\w+|connector=|parts\[\]|is null|are null)\b/;

/** One note in plain words; null when the page doesn't show it. */
export function plainNote(note: string, service: string): string | null {
  const totals = /^Totals days: /;
  if (totals.test(note)) return plainNote(note.replace(totals, ""), service);
  const compared = /^Compared period: /;
  if (compared.test(note)) {
    const own = plainNote(note.replace(compared, ""), service);
    return own ? `Compared period: ${own}` : null;
  }
  if (HIDDEN.some((re) => re.test(note))) return null;
  for (const [re, say] of RULES) {
    const m = note.match(re);
    if (m) return say(m, service)?.replace(/^./, (c) => c.toUpperCase()) ?? null;
  }
  return FOR_SCRIPTS.test(note) ? null : readableDays(note);
}

/**
 * The notes a page shows, each once, in plain words: "Numbers for 5 Dec 2026
 * can still change.", "On some days GA4 grouped its rarest values into one
 * “(other)” row." `service` names the source ("GA4", "Umami").
 */
export function plainNotes(notes: readonly string[] | undefined, service: string): string[] {
  return [...new Set((notes ?? []).flatMap((n) => plainNote(n, service) ?? []))];
}
