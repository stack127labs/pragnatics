// What each ad network reports, the project's ad connectors, and the site, time zone and currency of each.
import { AD_TYPES, ConnectorNotFound, type Database } from "@pragnatics/db";
import { sql } from "drizzle-orm";

export type Db = Pick<Database, "select" | "execute">;

/** Every ad network type (one list, in @pragnatics/db). */
export const AD_CONNECTOR_TYPES = AD_TYPES;

/**
 * What Pragnatics knows about each network's numbers (the same facts as
 * packages/connectors: AdNetworkInfo `numbers` and `pages`).
 */
export const NETWORKS: Record<
  string,
  {
    title: string;
    timeZone: string | null;
    /** The numbers the network gives (null otherwise). */
    gives: { impressions: boolean; clicks: boolean; pageviews: boolean; pages: boolean };
    notes: string[];
    pageNotes: string[];
    /** Plain words when the network lists only part of a day's pages. */
    partialPages?: string;
  }
> = {
  adsense: {
    title: "Google AdSense",
    timeZone: null,
    gives: { impressions: true, clicks: true, pageviews: true, pages: true },
    notes: [
      "AdSense revenue is Google's estimated earnings: Google says days up to yesterday are accurate and newer days are estimates.",
      "AdSense page rows show only pages with a minimum number of impressions, so pages can add up to less than the day's total.",
    ],
    pageNotes: ["AdSense's newest days are estimates and can still change."],
    partialPages: "AdSense lists only pages with enough impressions",
  },
  mediavine: {
    title: "Mediavine",
    timeZone: "America/New_York",
    gives: { impressions: true, clicks: false, pageviews: true, pages: true },
    notes: [
      "Mediavine revenue is net revenue in USD. Mediavine's adjustments (credits and deductions) are not in its per-day revenue: they are the adjustments metric, so revenue plus adjustments matches Mediavine's own total.",
      "Mediavine's pageviews and sessions come from Google Analytics about two days late: until then a day's networkPageviews and sessions are missing (not 0), and rpm leaves out that day's revenue.",
    ],
    pageNotes: ["Mediavine's pageviews arrive about two days late."],
    partialPages: "Mediavine lists only its top pages for each day",
  },
  ezoic: {
    title: "Ezoic",
    timeZone: "America/Chicago",
    gives: { impressions: true, clicks: false, pageviews: true, pages: true },
    notes: [
      "Ezoic's days are in America/Chicago (US Central) time, as Ezoic's API spec says. Revenue is in the currency Ezoic's column list gives for it (USD in Ezoic's docs).",
    ],
    pageNotes: ["Ezoic's days are in US Central time."],
  },
  raptive: {
    title: "Raptive",
    timeZone: null,
    gives: { impressions: false, clicks: false, pageviews: true, pages: true },
    notes: [
      "Raptive earnings are in USD. Raptive gives no impressions per day, and says page rows can differ from the site total by about 1% while recent days are not final.",
      "Raptive's docs do not say which time zone its days are in.",
    ],
    pageNotes: ["Raptive does not say which time zone its days are in."],
  },
  gam: {
    title: "Google Ad Manager",
    // The network's own zone, kept per connector (zoneOf).
    timeZone: null,
    gives: { impressions: true, clicks: true, pageviews: false, pages: false },
    notes: [
      "Google Ad Manager revenue is its Total revenue (REVENUE): ad server, AdSense, Ad Exchange and third-party mediation revenue, in the network's own currency. Impressions and clicks are its totals; Ad Manager gives no network pageviews.",
      "Google Ad Manager gives no revenue per page through its API, so a Google Ad Manager connector has no page rows.",
    ],
    pageNotes: ["Google Ad Manager gives no revenue per page, only per day."],
  },
  mgid: {
    title: "MGID",
    timeZone: "America/Los_Angeles",
    gives: { impressions: false, clicks: false, pageviews: true, pages: false },
    notes: [
      "MGID revenue is its total publisher revenue. MGID's API docs do not name its currency: the currency was set by the owner at setup.",
      "MGID days are US Pacific time. MGID gives revenue and pageviews per day, but no impressions, clicks or page rows.",
    ],
    pageNotes: [
      "MGID's API docs do not name its currency: the currency shown was set by the owner when the connector was added.",
      "MGID gives revenue per day only, not per page.",
    ],
  },
  sovrn: {
    title: "Sovrn",
    timeZone: "UTC",
    gives: { impressions: true, clicks: false, pageviews: false, pages: false },
    notes: [
      "Sovrn revenue is its publisher revenue (earnings after fees) from its Ad Exchange reporting, in USD, on UTC days. Sovrn gives no clicks, network pageviews or page rows.",
    ],
    pageNotes: ["Sovrn's days are UTC days, and it gives revenue per day only, not per page."],
  },
  freestar: {
    title: "Freestar",
    timeZone: "UTC",
    gives: { impressions: true, clicks: false, pageviews: true, pages: true },
    notes: [
      "Freestar revenue is net revenue, on UTC days. Freestar's API docs do not name its currency: the currency was set by the owner at setup. Freestar asks to allow at least 48 hours for fully accurate numbers.",
      "Freestar page rows come from its URL report, which can differ from the site's day totals.",
    ],
    pageNotes: [
      "Freestar's API docs do not name its currency: the currency shown was set by the owner when the connector was added.",
      "Freestar's days are UTC days, and its newest two days can still change.",
    ],
  },
};

/** Whether a network in the list gives this number. */
export const gives = (list: { type: string }[], n: keyof (typeof NETWORKS)[string]["gives"]) =>
  list.some((c) => NETWORKS[c.type]?.gives[n] ?? false);

type Conn = { id: string; name: string; type: string; config: Record<string, unknown> };

/** The project's ad connectors, or the one asked for. */
export async function adConnectors(db: Db, projectId: string, wanted?: string): Promise<Conn[]> {
  const rows = await db.execute<Conn>(sql`
    select c.id, c.name, c.type, c.config from project_connectors l
    join connectors c on c.id = l.connector_id
    where l.project_id = ${projectId} and c.type in (${sql.join(
      AD_CONNECTOR_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )})
    order by l.created_at, c.created_at`);
  if (!rows.length) throw new ConnectorNotFound("No ad network connector in this project");
  const w = wanted?.trim().toLowerCase();
  if (!w) return rows;
  const match = rows.find((r) => r.id === w || r.name.toLowerCase() === w);
  if (!match)
    throw new ConnectorNotFound(
      `No ad network connector "${wanted}" in this project. Ad connectors: ${rows.map((r) => `"${r.name}" (${r.id})`).join(", ")}`,
    );
  return [match];
}

export const siteOf = (c: Conn) => {
  const cfg = c.config;
  const id =
    c.type === "adsense"
      ? [cfg.accountId, cfg.siteId].filter(Boolean).join("/")
      : c.type === "gam"
        ? String(cfg.networkCode ?? "")
        : String(cfg.siteId ?? cfg.domainId ?? "");
  return typeof cfg.domain === "string" && cfg.domain ? cfg.domain : id;
};
/** The account's own zone when the connector keeps one (AdSense, Ad Manager), else the network's. */
export const zoneOf = (c: Conn) =>
  typeof c.config.timeZone === "string" && c.config.timeZone
    ? c.config.timeZone
    : (NETWORKS[c.type]?.timeZone ?? null);

/**
 * The currencies of the connectors' revenue over the days `within` gives:
 * each connector's own (null: none stored, or more than one), and the one
 * currency of them all (null when they differ, or one connector has more
 * than one).
 */
export function currencies(list: Conn[], rows: { id: string; currency: string }[]) {
  const currencyOf = (id: string) => {
    const mine = rows.filter((c) => c.id === id).map((c) => c.currency);
    return mine.length === 1 ? (mine[0] ?? null) : null;
  };
  // Alphabetical, as oneCurrency's (the rows come in the plan's order).
  const all = [...new Set(rows.map((c) => c.currency))].sort();
  const mixedWithin = list.some((c) => rows.filter((x) => x.id === c.id).length > 1);
  const currency = all.length === 1 && !mixedWithin ? (all[0] ?? null) : null;
  return { currency, currencyOf, all };
}
