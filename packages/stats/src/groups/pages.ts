// The pages in a saved group, with how each got in and its pageviews.

import { CountingCopyNotReady } from "@pragnatics/analytics";
import { filtersBots } from "@pragnatics/core";
import {
  type GroupDays,
  type GroupRange,
  groupDays,
  otherDays,
  otherDaysNotes,
  viewedPagesSql,
} from "../group-days.ts";
import { overview, type StatsStores } from "../stats.ts";
import { countedConnector, counting, NO_ANALYTICS, pagePageviews, pagesMeta } from "./counted.ts";
import { checkSource } from "./listed-pages.ts";
import { group } from "./lookup.ts";
import { membersOrListed, savedListed, savedRules } from "./members.ts";

/**
 * The pages in a group and how each got in: listed pages, plus pages with
 * traffic that an include rule matches, in the asked website analytics
 * connector (connector ID or name), else the project's primary. Pages an
 * exclude rule matches are not in `pages`: `excluded` counts them. Pages are
 * sorted by page key and paged; each has its pageviews in the last 30 days.
 */
export async function groupPages(
  s: StatsStores,
  projectId: string,
  name: string,
  options: {
    limit?: number;
    offset?: number;
    connector?: string;
    /** Only pages listed this way (`manual`, `import`…). */
    source?: string;
    /** Only pages whose key has this text (any case). */
    search?: string;
    /** Only pages with no pageview in `range` (pageviews are then that range's). */
    noViews?: boolean;
    /** With noViews: the days (default last_30_days). */
    range?: GroupRange;
    now?: Date;
  } = {},
) {
  const { db } = s;
  const { now } = options;
  const g = await group(db, projectId, name);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 1000);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
  const source = options.source ? checkSource(options.source) : null;
  const search = options.search?.trim().toLowerCase() ?? "";
  const rules = await savedRules(db, g.id);
  const asked = await countedConnector(db, projectId, options.connector);
  const range = options.noViews ? (options.range ?? "last_30_days") : "last_30_days";
  // Pages without views: the days asked, as the stats answers split them.
  let days: GroupDays | null = null;
  let daysNote: string | null = null;
  if (options.noViews && asked)
    try {
      days = await groupDays(s, projectId, asked, range, now);
    } catch (error) {
      if (!(error instanceof CountingCopyNotReady)) throw error;
      daysNote = error.message;
    }
  const { total, pages, excluded, from, note } = await membersOrListed(
    s,
    await savedListed(db, g.id),
    rules,
    options.noViews && !days ? null : asked,
    {
      limit,
      offset,
      source,
      search,
      ...(days ? { noViews: viewedPagesSql(days, filtersBots(asked)) } : {}),
    },
  );
  const shown = pages.map((p) => p.page);
  const stores = counting(s);
  const [views, sum] = from
    ? await Promise.all([
        days
          ? new Map<string, number | null>()
          : pagePageviews(stores, projectId, from, shown, now),
        overview(stores, {
          projectId,
          now,
          connector: from.id,
          range,
          filters: [{ field: "group", values: [g.id] }],
        }),
      ])
    : [new Map<string, number | null>(), null];
  const notes = from
    ? [
        ...(days?.notes ?? []),
        ...(days ? otherDaysNotes(await otherDays(stores, from.id, days, "page")) : []),
      ]
    : [
        daysNote ?? note ?? NO_ANALYTICS,
        ...(options.noViews
          ? [
              "Pageviews are not known, so pages without views can't be told apart: these are the group's listed pages.",
            ]
          : []),
      ];
  return {
    group: { id: g.id, name: g.name },
    total,
    pageviews: sum?.current.pageviews ?? null,
    pages: pages.map(({ page, how }) => ({
      page,
      how,
      pageviews: from ? (views.get(page) ?? 0) : null,
    })),
    more: total > offset + limit,
    excluded,
    meta: pagesMeta(from, sum?.meta ?? null, notes, days),
  };
}
