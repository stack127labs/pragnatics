// Which cards and tabs the page has, each field's label, and why a tab can't be shown.
import { type ConnectorCapabilities, canBreakdown, type FilterKey } from "../analytics.ts";

// ---------------------------------------------------------------------------
// Cards and tabs
// ---------------------------------------------------------------------------

/** One list: a `top?by=` breakdown. A row click filters by the same field. */
export interface ListTab {
  by: FilterKey;
  /** The tab's name: "Entry". */
  label: string;
  /** The name column's heading: "Entry page". */
  head: string;
  /** In a sentence: "entry pages". */
  what: string;
}

export type CardId = "pages" | "sources" | "locations" | "devices" | "events";

export interface CardDef {
  id: CardId;
  title: string;
  /** The card's tabs. */
  tabs: ListTab[];
  /** The Full list's tabs (the card's, and more for Sources). */
  fullTabs: ListTab[];
}

const tab = (by: FilterKey, label: string, head: string, what: string): ListTab => ({
  by,
  label,
  head,
  what,
});

const UTM_MORE = [
  tab("utm_medium", "Medium", "UTM medium", "UTM mediums"),
  tab("utm_campaign", "Campaign", "UTM campaign", "UTM campaigns"),
  tab("utm_content", "Content", "UTM content", "UTM contents"),
  tab("utm_term", "Term", "UTM term", "UTM terms"),
];

/** The cards, in the page's order. `groups`: the project has page groups (a Groups tab). */
export function cardDefs({ groups }: { groups: boolean }): CardDef[] {
  const pages = [
    tab("page", "Pages", "Page", "pages"),
    tab("entry_page", "Entry", "Entry page", "entry pages"),
    tab("exit_page", "Exit", "Exit page", "exit pages"),
    tab("title", "Titles", "Title", "page titles"),
    ...(groups ? [tab("group", "Groups", "Page group", "page groups")] : []),
  ];
  // Referrers first: the card opens on them.
  const sources = [
    tab("referrer", "Referrers", "Referrer", "referrers"),
    tab("channel", "Channels", "Channel", "channels"),
    tab("utm_source", "UTM", "UTM source", "UTM sources"),
  ];
  const locations = [
    tab("country", "Countries", "Country", "countries"),
    tab("region", "Regions", "Region", "regions"),
    tab("city", "Cities", "City", "cities"),
    tab("language", "Languages", "Language", "languages"),
  ];
  const devices = [
    tab("device", "Devices", "Device", "devices"),
    tab("browser", "Browsers", "Browser", "browsers"),
    tab("os", "OS", "OS", "operating systems"),
    tab("screen", "Screens", "Screen", "screen sizes"),
  ];
  const events = [tab("event", "Events", "Event", "events")];
  return [
    { id: "pages", title: "Pages", tabs: pages, fullTabs: pages },
    {
      id: "sources",
      title: "Sources",
      tabs: sources,
      fullTabs: [
        ...sources.map((t) => (t.by === "utm_source" ? { ...t, label: "UTM source" } : t)),
        ...UTM_MORE,
      ],
    },
    { id: "locations", title: "Locations", tabs: locations, fullTabs: locations },
    { id: "devices", title: "Devices", tabs: devices, fullTabs: devices },
    { id: "events", title: "Events", tabs: events, fullTabs: events },
  ];
}

/** Every list the page has, by its breakdown: for chip names and row names. */
export const FIELD_LABEL: Record<FilterKey, string> = {
  group: "Page group",
  page: "Page",
  title: "Title",
  entry_page: "Entry page",
  exit_page: "Exit page",
  channel: "Channel",
  referrer: "Referrer",
  utm_source: "UTM source",
  utm_medium: "UTM medium",
  utm_campaign: "UTM campaign",
  utm_content: "UTM content",
  utm_term: "UTM term",
  country: "Country",
  region: "Region",
  city: "City",
  language: "Language",
  device: "Device",
  browser: "Browser",
  os: "OS",
  screen: "Screen",
  event: "Event",
};

/**
 * Why a tab has no rows before asking: the connector never gives this list
 * (not in its capabilities). Null when it may.
 */
export function tabUnavailable(
  caps: ConnectorCapabilities | undefined,
  t: ListTab,
  service: string,
): string | null {
  return canBreakdown(caps, t.by) ? null : `${service} doesn't give ${t.what}.`;
}
