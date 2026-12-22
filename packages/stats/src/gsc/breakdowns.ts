// Search Console by country, device, search appearance and branded or not.

import { sql } from "drizzle-orm";
import { alpha2Of } from "../gsc-countries.ts";
import { matcher, SEARCH_MAX } from "../top-order.ts";
import { type Db, GSC_NOTES, type GscQuery } from "./question.ts";
import { filterSql, resolve } from "./resolve.ts";
import { type Numbers, SUMS, shaped } from "./sums.ts";

// ---------------------------------------------------------------------------
// Countries, devices, search appearance, branded (complete: no hidden rows)
// ---------------------------------------------------------------------------

const BREAKDOWNS = {
  country: {
    table: "gsc_countries",
    column: "country",
    what: "Countries",
    note: "country is Google's code: ISO 3166-1 alpha-3, lowercase (usa, ind; zzz is unknown). value is the alpha-2 code (US, IN; ZZ unknown) that filters and Pragnatics' website analytics use; filters take either.",
  },
  device: {
    table: "gsc_devices",
    column: "device",
    what: "Devices",
    note: "Devices: DESKTOP, MOBILE, TABLET.",
  },
  appearance: {
    table: "gsc_appearance",
    column: "appearance",
    what: "Search appearance",
    note: "Search appearance: the result features Google showed (its own names). Many sites have none.",
  },
  branded: {
    table: "gsc_branded",
    column: "branded",
    what: "Branded queries",
    note: "BRANDED or NON_BRANDED: Google's own classification of the query. Google classifies only some sites and only web, image, video and news searches; an empty list means Google gave none.",
  },
} as const;
export type GscBreakdownName = keyof typeof BREAKDOWNS;

export interface GscBreakdownQuery extends GscQuery {
  /** Keep values containing this (any case); countries also match their English name. */
  search?: string;
}

/**
 * Clicks and impressions per value, most clicks first. Each row has `value`:
 * what a filter takes (a country's alpha-2 code). Countries and devices take
 * a filter on their own field only (the Filters component's lists).
 */
async function breakdown(db: Db, q: GscBreakdownQuery, by: GscBreakdownName) {
  const b = BREAKDOWNS[by];
  const own = by === "country" || by === "device" ? ([by] as const) : [];
  const r = await resolve(db, q, [b.note, GSC_NOTES.position], {
    filters: own,
    what: b.what,
    combine: true,
  });
  const search = q.search?.trim() || undefined;
  if (search && search.length > SEARCH_MAX)
    throw new Error(`search can be at most ${SEARCH_MAX} characters`);
  const rows = await db.execute<Numbers & { value: string }>(sql`
    select ${sql.raw(b.column)} as value, ${SUMS} from ${sql.raw(b.table)}
    where ${r.where()} and date between ${r.from} and ${r.to} and ${filterSql(r, b.table)}
    group by value order by clicks desc, impressions desc, value`);
  const keep = matcher(by, search);
  const all = rows
    .filter(({ value }) => {
      const code = by === "country" ? alpha2Of(value) : null;
      return keep(code ?? value) || (code !== null && keep(value));
    })
    .map(({ value, ...x }) => ({
      [by]: value,
      value: by === "country" ? (alpha2Of(value) ?? value) : value,
      ...shaped(x),
    }));
  return {
    meta: r.meta,
    [by]: all.slice(r.offset, r.offset + r.limit),
    total: all.length,
    more: all.length > r.offset + r.limit,
  };
}

export const gscCountries = (db: Db, q: GscBreakdownQuery) => breakdown(db, q, "country");
export const gscDevices = (db: Db, q: GscBreakdownQuery) => breakdown(db, q, "device");
export const gscAppearance = (db: Db, q: GscBreakdownQuery) => breakdown(db, q, "appearance");
export const gscBranded = (db: Db, q: GscBreakdownQuery) => breakdown(db, q, "branded");
