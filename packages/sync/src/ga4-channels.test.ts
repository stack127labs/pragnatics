import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MIGRATIONS_FOLDER } from "@pragnatics/db";
import { describe, expect, it } from "vitest";
import {
  GA4_CHANNEL_GROUPS,
  ga4Channel,
  ga4ChannelNames,
  PRAGNATICS_CHANNELS,
} from "./ga4-channels.ts";

describe("GA4 channel groups as Pragnatics' channels", () => {
  it("maps every GA4 default channel group, ignoring case", () => {
    expect(ga4Channel("Organic Search")).toEqual({ channel: "Organic search", known: true });
    expect(ga4Channel("organic shopping").channel).toBe("Organic search");
    expect(ga4Channel("AI Assistant").channel).toBe("AI assistants");
    expect(ga4Channel("Organic Video").channel).toBe("Social");
    expect(ga4Channel("CROSS-NETWORK").channel).toBe("Paid");
    expect(ga4Channel("Audio").channel).toBe("Paid");
    expect(ga4Channel("Mobile Push Notifications").channel).toBe("Referral");
    expect(ga4Channel("Unassigned").channel).toBe("Referral");
    expect(ga4Channel("Email").channel).toBe("Email");
    expect(ga4Channel("Direct").channel).toBe("Direct");
  });

  it("knows exactly Google's 20 default channel groups (a new one must be added on purpose)", () => {
    expect(Object.keys(GA4_CHANNEL_GROUPS).sort()).toEqual(
      [
        "Affiliates",
        "AI Assistant",
        "Audio",
        "Cross-network",
        "Direct",
        "Display",
        "Email",
        "Mobile Push Notifications",
        "Organic Search",
        "Organic Shopping",
        "Organic Social",
        "Organic Video",
        "Paid Other",
        "Paid Search",
        "Paid Shopping",
        "Paid Social",
        "Paid Video",
        "Referral",
        "SMS",
        "Unassigned",
      ].sort(),
    );
  });

  it("counts a group it does not know as Referral, and says it does not know it", () => {
    expect(ga4Channel("Brand New Group")).toEqual({ channel: "Referral", known: false });
  });

  it("keeps Pragnatics' own names, (other) and empty values", () => {
    for (const c of PRAGNATICS_CHANNELS) expect(ga4Channel(c)).toEqual({ channel: c, known: true });
    expect(ga4Channel("(other)")).toEqual({ channel: "(other)", known: true });
    expect(ga4Channel("")).toEqual({ channel: "", known: true });
  });

  it("is the same table migration 0026 used to rename stored rows", () => {
    const migration = readFileSync(
      join(MIGRATIONS_FOLDER, "0026_ga4_pragnatics_channels.sql"),
      "utf8",
    );
    const values = [...migration.matchAll(/\('([^']+)', '([^']+)'\)/g)].map(
      (m) => [m[1], m[2]] as [string, string],
    );
    expect(new Map(values)).toEqual(ga4ChannelNames());
    // Names not in the table become Referral there too.
    expect(migration).toContain("coalesce(m.channel, 'Referral')");
  });
});
