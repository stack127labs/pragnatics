import type { CopyProfile, TotalsNumber } from "@pragnatics/analytics";
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import type { Filter, FilterField } from "../filters.ts";
import { dayText } from "../range.ts";
import { type Totals, totalsDaysAre } from "./question.ts";

// ---------------------------------------------------------------------------
// The stored breakdowns, the filter fields each can answer, and its visitors
// per ISO week and month (totals_period_visitors)
// ---------------------------------------------------------------------------

/** One kind of exact week and month visitors, and the filter fields its values answer. */
export interface PeriodKind {
  kind: string;
  /** Filter or breakdown field → column of totals_period_visitors. */
  fields: Partial<Record<FilterField, string>>;
}

export interface Breakdown {
  /** In messages and notes. */
  label: string;
  /** The totals_breakdowns kind, or null for the day totals (totals_days). */
  kind: string | null;
  /** Filter or breakdown field → column. `group` tests page groups on the column. */
  fields: Partial<Record<FilterField, string>>;
  periods: PeriodKind[];
}

const one = (field: FilterField, kind = field as string): PeriodKind => ({
  kind,
  fields: { [field]: "value" },
});

/** In the order they are tried: the first that has every field answers. */
export const BREAKDOWNS: Breakdown[] = [
  { label: "day totals", kind: null, fields: {}, periods: [{ kind: "site", fields: {} }] },
  {
    label: "pages",
    kind: "page",
    // No title: one title is kept per page and day, while the numbers cover
    // every title of the page, so a title filter would be wrong.
    fields: { page: "page_key", group: "page_key" },
    periods: [{ kind: "page", fields: { page: "page_key", group: "page_key" } }],
  },
  {
    label: "entry pages",
    kind: "entry_page",
    fields: { entry_page: "page_key" },
    periods: [{ kind: "entry_page", fields: { entry_page: "page_key" } }],
  },
  {
    label: "traffic sources",
    kind: "traffic",
    fields: {
      channel: "channel",
      utm_source: "utm_source",
      utm_medium: "utm_medium",
      utm_campaign: "utm_campaign",
    },
    periods: [
      one("channel"),
      one("utm_source"),
      one("utm_medium"),
      one("utm_campaign"),
      { kind: "utm_source_medium", fields: { utm_source: "value", utm_medium: "value2" } },
    ],
  },
  {
    label: "places",
    kind: "place",
    fields: { country: "country", region: "region", city: "city" },
    periods: [one("country"), one("region"), one("city")],
  },
  {
    label: "technology",
    kind: "tech",
    fields: { device: "device", browser: "browser", os: "os" },
    periods: [one("device"), one("browser"), one("os")],
  },
  { label: "events", kind: "event", fields: { event: "event" }, periods: [one("event")] },
  {
    label: "page split (page × channel × country × device)",
    kind: "page_split",
    fields: {
      page: "page_key",
      group: "page_key",
      channel: "channel",
      country: "country",
      device: "device",
    },
    periods: [],
  },
];

/** The fields every stored breakdown can answer, and which combine. */
export function storedBreakdowns(totals: NonNullable<CopyProfile["totals"]>) {
  return BREAKDOWNS.filter((b) => b.kind === null || b.kind in totals.kinds);
}

/** The numbers a breakdown has, from the copy's profile. */
export const numbersOf = (totals: NonNullable<CopyProfile["totals"]>, b: Breakdown) =>
  new Set<TotalsNumber>(b.kind === null ? totals.numbers : (totals.kinds[b.kind] ?? []));

const ALL_FIELDS: FilterField[] = [
  "page",
  "title",
  "hostname",
  "group",
  "entry_page",
  "exit_page",
  "channel",
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "screen",
  "language",
  "event",
  "property",
];

/** Why a combination cannot be answered, listing what can. */
function cannot(t: Pick<Totals, "keptFrom">, stored: Breakdown[]) {
  const combos = stored
    .filter((b) => b.kind !== null)
    .map((b) => `${b.label} (${Object.keys(b.fields).join(", ")})`);
  const known = new Set(stored.flatMap((b) => Object.keys(b.fields)));
  const none = ALL_FIELDS.filter((f) => !known.has(f) && f !== "title").map((f) =>
    f === "property" ? "event properties" : f,
  );
  return `${totalsDaysAre(t)} filters and breakdowns combine only within one stored breakdown: ${combos.join(", ")}. ${t.keptFrom ? "Those days have" : "It has"} no ${none.join(", ")}, and no title filter or breakdown (one title is kept per page and day, while the numbers cover every title of the page).`;
}

/** Fields in words, for people: "referrers", "page groups". */
export const FIELD_WORDS: Record<FilterField, string> = {
  page: "pages",
  title: "page titles",
  hostname: "hostnames",
  group: "page groups",
  entry_page: "entry pages",
  exit_page: "exit pages",
  channel: "channels",
  referrer: "referrers",
  utm_source: "UTM sources",
  utm_medium: "UTM mediums",
  utm_campaign: "UTM campaigns",
  utm_content: "UTM contents",
  utm_term: "UTM terms",
  country: "countries",
  region: "regions",
  city: "cities",
  device: "devices",
  browser: "browsers",
  os: "operating systems",
  screen: "screen sizes",
  language: "languages",
  event: "events",
  property: "event properties",
};

/** Whose daily totals these are, for people: "GA4's daily reports". */
export const dailyTotalsName = (connector: Pick<AnalyticsConnectorRow, "type" | "name">) =>
  connector.type === "ga4" ? "GA4's daily reports" : `${connector.name}'s daily totals`;

/**
 * One plain sentence on why totals days can't answer `wanted` (fields): a
 * field no stored breakdown has ("GA4's daily reports have no referrers."),
 * else a combination ("GA4's daily reports can't combine page groups with
 * referrers."). The technical list of what combines is `cannot`.
 */
export function cannotPlain(
  t: Pick<Totals, "keptFrom" | "stored"> & {
    connector: Pick<AnalyticsConnectorRow, "type" | "name">;
  },
  wanted: FilterField[],
) {
  const known = new Set(t.stored.flatMap((b) => Object.keys(b.fields)));
  const missing = wanted.filter((f) => !known.has(f));
  const words = (list: FilterField[]) => {
    const w = list.map((f) => FIELD_WORDS[f] ?? f);
    return w.length > 1 ? `${w.slice(0, -1).join(", ")} and ${w.at(-1)}` : (w[0] ?? "");
  };
  const what = missing.length
    ? `have no ${words(missing)}`
    : `can't combine ${wanted
        .map((f) => FIELD_WORDS[f] ?? f)
        .slice(0, -1)
        .join(", ")} with ${FIELD_WORDS[wanted.at(-1) as FilterField] ?? wanted.at(-1)}`;
  return t.keptFrom
    ? `Days before ${dayText(t.keptFrom)} are kept as daily totals, which ${what}.`
    : `${dailyTotalsName(t.connector)} ${what}.`;
}

/**
 * A refusal: the message (for the API and AI apps) starts with one plain
 * sentence (`plain`, which the app shows) and then lists what the stored
 * breakdowns can answer (`detail`). A plain Error, so callers treat it as
 * "can't answer this", not a failure.
 */
export function cannotAnswerError(
  plain: string,
  detail: string,
  fields: FilterField[] = [],
  /** What the connector's raw days are, for people ("your BigQuery export"). */
  rawDays?: string,
) {
  return Object.assign(new Error(`${plain} ${detail}`), { plain, detail, fields, rawDays });
}

/** The first stored breakdown that has every field asked, or a clear refusal. */
export function choose(t: Totals, fields: FilterField[]): Breakdown {
  const wanted = [
    ...new Set([...fields, ...(t.metricPages !== undefined ? ["page" as const] : [])]),
  ];
  const found = t.stored.find((b) => wanted.every((f) => f in b.fields));
  if (!found)
    throw cannotAnswerError(
      cannotPlain(t, wanted),
      `${t.keptFrom ? `Days before ${t.keptFrom} cannot answer` : "This connector cannot answer"} ${wanted.join(" with ")}${wanted.length > 1 ? " together" : ""}. ${cannot(t, t.stored)} The numbers would be wrong, so Pragnatics does not guess.`,
      wanted.filter((f) => !t.stored.some((b) => f in b.fields)),
      !t.keptFrom && t.connector.type === "ga4" ? "your BigQuery export" : undefined,
    );
  return found;
}

/** The stored breakdown kind that answers these filters (null: the day totals), or undefined when none does. */
export function kindFor(t: Totals, filters: Filter[]): string | null | undefined {
  try {
    return choose(
      t,
      filters.map((f) => f.field),
    ).kind;
  } catch {
    return undefined;
  }
}
