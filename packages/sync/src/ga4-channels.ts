// GA4's default channel groups as Pragnatics' channels: part of GA4's clean up
// step. Raw days get Pragnatics' channels from
// the visit summary (packages/core/src/visit-summary.ts); totals days get them
// here, so both kinds of days name channels the same way. Migration 0026 renamed the rows stored before
// with the same table (a test checks the two match).

/** Pragnatics' channels (packages/core/src/visit-summary.ts). */
export const PRAGNATICS_CHANNELS = [
  "Direct",
  "Organic search",
  "Social",
  "Referral",
  "Email",
  "Paid",
  "AI assistants",
] as const;
export type PragnaticsChannel = (typeof PRAGNATICS_CHANNELS)[number];

/** GA4's default channel groups (sessionDefaultChannelGroup) and their Pragnatics channel. */
export const GA4_CHANNEL_GROUPS: Readonly<Record<string, PragnaticsChannel>> = {
  "Organic Search": "Organic search",
  "Organic Shopping": "Organic search",
  "AI Assistant": "AI assistants",
  "Organic Social": "Social",
  "Organic Video": "Social",
  "Paid Search": "Paid",
  "Paid Social": "Paid",
  "Paid Video": "Paid",
  "Paid Shopping": "Paid",
  "Paid Other": "Paid",
  Display: "Paid",
  "Cross-network": "Paid",
  Audio: "Paid",
  Email: "Email",
  Direct: "Direct",
  Referral: "Referral",
  Affiliates: "Referral",
  SMS: "Referral",
  "Mobile Push Notifications": "Referral",
  Unassigned: "Referral",
};

/** A channel GA4 does not have (yet): counted as a referral. */
export const GA4_UNKNOWN_CHANNEL: PragnaticsChannel = "Referral";

/**
 * Not a channel: GA4's row of its rarest values, which can hold several
 * channels. Kept as it is (the day's `other_rows` flag says so).
 */
export const GA4_OTHER = "(other)";

const BY_NAME = new Map<string, PragnaticsChannel>([
  // Pragnatics' own names map to themselves, so mapping twice changes nothing.
  ...PRAGNATICS_CHANNELS.map((c): [string, PragnaticsChannel] => [c.toLowerCase(), c]),
  ...Object.entries(GA4_CHANNEL_GROUPS).map(([g, c]): [string, PragnaticsChannel] => [
    g.toLowerCase(),
    c,
  ]),
]);

/**
 * The Pragnatics channel of a GA4 channel group (case does not matter). `known`
 * is false for a group the table does not have: it is counted as Referral and
 * the sync logs it, so a new Google group is noticed.
 */
export function ga4Channel(group: string): { channel: string; known: boolean } {
  if (group === "" || group === GA4_OTHER) return { channel: group, known: true };
  const channel = BY_NAME.get(group.trim().toLowerCase());
  return channel ? { channel, known: true } : { channel: GA4_UNKNOWN_CHANNEL, known: false };
}

/** Every name the mapping knows, lowercase, with its channel (Pragnatics' own names too). */
export const ga4ChannelNames = () => new Map(BY_NAME);
