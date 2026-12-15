import { describe, expect, it, vi } from "vitest";
import type { Connector } from "./api.ts";
import { ApiError } from "./api.ts";
import type { ConnectorSetting } from "./connector-detail.ts";
import { shortServiceName, suggestedName } from "./connector-name.ts";
import {
  connectorStatus,
  isAnalytics,
  isRawOnly,
  SERVICES,
  serviceName,
  typesFor,
  usesKey,
  WEBSITE_GROUPS,
} from "./connectors.ts";
import {
  COPY_FAILED,
  copyText,
  DOMAIN_WARNING,
  domainList,
  domainOf,
  domainWarning,
  droppedLine,
  exampleSnippet,
  geoLine,
  hhmm,
  isGone,
  lastHitTime,
  PROJECT_DOMAINS,
  parseDomains,
  pragnaticsAddBody,
  proxyNotice,
  quietSince,
  SALT_PERIODS,
  SCRIPT_ATTRIBUTES,
  SCRIPT_EXTRAS,
  type SelectionDocument,
  selectAndCopy,
  TAG_POLL_MS,
  type TagSettings,
  type TagStatus,
  tagAddedLine,
  tagCardStatus,
  tagChanges,
  tagDomainsOf,
  tagEdited,
  tagPollInterval,
  tagSettingsOf,
  tagStatusLine,
  WAITING_LINE,
} from "./tag.ts";

const NONE = { bots: 0, domains: 0, optOut: 0, rateLimited: 0, invalid: 0, lost: 0 };

const status = (over: Partial<TagStatus> = {}): TagStatus => ({
  siteId: "site-1",
  scriptUrl: "https://pragnatics.example.com/p.js",
  collectUrl: "https://pragnatics.example.com/api/collect",
  snippet: '<script defer src="https://pragnatics.example.com/p.js" data-site="site-1"></script>',
  lastHitAt: null,
  hitsLast24h: 0,
  dropped24h: NONE,
  geo: { source: "none", updatedAt: null, credit: null },
  proxyWarning: null,
  proxyNote: null,
  ...over,
});

describe("add flow", () => {
  it("offers the Pragnatics script next to Umami and GA4", () => {
    const analytics = WEBSITE_GROUPS.find((g) => g.title === "Website analytics");
    expect(analytics?.types).toEqual(["pragnatics", "umami", "ga4"]);
    expect(SERVICES.pragnatics).toEqual({
      type: "pragnatics",
      name: "Pragnatics script",
      line: "Count visits with Pragnatics' own script.",
    });
    expect(typesFor("website")).toContain("pragnatics");
    expect(typesFor("github")).not.toContain("pragnatics");
  });

  it("shows the project's hostnames as one line", () => {
    expect(domainList(["example.com", "www.example.com"])).toBe("example.com, www.example.com");
    expect(domainList(undefined)).toBe("");
    expect(PROJECT_DOMAINS).toBe("These are the project's domains. Change them in");
  });

  it("sends the project's hostnames when it has any, whatever was typed (the server copies them)", () => {
    const project = ["example.com", "www.example.com"];
    expect(pragnaticsAddBody(project, "", "Site")).toEqual({
      body: { type: "pragnatics", name: "Site", hostnames: project },
    });
    expect(pragnaticsAddBody(project, "other.com", "Site")).toEqual({
      body: { type: "pragnatics", name: "Site", hostnames: project },
    });
  });

  it("needs typed domains only when the project has none", () => {
    for (const none of [undefined, []]) {
      expect(
        pragnaticsAddBody(none, "https://www.Example.com/blog, example.com example.com", "Site"),
      ).toEqual({
        body: { type: "pragnatics", name: "Site", hostnames: ["www.example.com", "example.com"] },
      });
      expect(pragnaticsAddBody(none, "", "Site")).toEqual({
        error: "Enter at least one domain, like example.com",
      });
      expect(pragnaticsAddBody(none, "example", "Site")).toEqual({
        error: '"example" is not a domain. Enter domains like example.com',
      });
    }
  });
});

describe("domains", () => {
  it("reads a typed address as its hostname", () => {
    expect(domainOf("https://www.example.com:8443/path?q=1#top")).toBe("www.example.com");
    expect(domainOf(" EXAMPLE.com. ")).toBe("example.com");
    expect(domainOf("localhost:3000")).toBe("localhost");
  });

  it("takes commas, spaces and lines, each domain once", () => {
    expect(parseDomains("example.com,\nexample.org  example.com")).toEqual({
      domains: ["example.com", "example.org"],
    });
  });

  it("refuses what isn't a domain, and more than 50", () => {
    expect(parseDomains("exa mple")).toEqual({
      error: '"exa" is not a domain. Enter domains like example.com',
    });
    expect(parseDomains("bad_name.com")).toMatchObject({
      error: expect.stringContaining("bad_name"),
    });
    const many = Array.from({ length: 51 }, (_, i) => `s${i}.example.com`).join(",");
    expect(parseDomains(many)).toEqual({ error: "Enter 50 domains or fewer" });
  });
});

describe("live status", () => {
  it("waits for the first visit", () => {
    expect(tagStatusLine(status())).toEqual({ receiving: false, text: WAITING_LINE });
    expect(WAITING_LINE).toBe("Waiting for the first visit…");
  });

  it("says when data arrives, with the last hit's time in the project's zone and the 24-hour count", () => {
    const now = Date.parse("2026-12-07T09:00:00Z");
    const at = "2026-12-07T08:33:00Z";
    expect(
      tagStatusLine(status({ lastHitAt: at, hitsLast24h: 1234 }), now, "en-US", "Asia/Kolkata"),
    ).toEqual({
      receiving: true,
      text: "Receiving data: last hit 2:03 PM, 1,234 pageviews and events in 24 hours",
    });
    expect(tagStatusLine(status({ lastHitAt: at, hitsLast24h: 1 }), now, "en-US", "UTC").text).toBe(
      "Receiving data: last hit 8:33 AM, 1 pageview or event in 24 hours",
    );
    expect(tagStatusLine(status({ lastHitAt: at, hitsLast24h: 1 }), now).text).not.toMatch(/visit/);
  });

  it("stops saying it receives data after a day with no hit, so the site check shows again", () => {
    const now = Date.parse("2026-12-07T09:00:00Z");
    const at = "2026-11-20T08:33:00Z";
    expect(tagStatusLine(status({ lastHitAt: at, hitsLast24h: 0 }), now, "en-GB", "UTC")).toEqual({
      receiving: false,
      quiet: true,
      text: "No data in the last 24 hours (last hit 20 Nov, 8:33). Check that the script is still on your site.",
    });
  });

  it("goes quiet by the last hit's own time, never early by the hourly count", () => {
    const now = Date.parse("2026-12-07T09:00:00Z");
    // 23 hours 5 minutes ago: the hourly count may already be 0, but it is still within a day.
    const recent = "2026-12-06T09:55:00Z";
    expect(
      tagStatusLine(status({ lastHitAt: recent, hitsLast24h: 0 }), now, "en-US", "UTC"),
    ).toEqual({
      receiving: true,
      text: "Receiving data: last hit 9:55 AM",
    });
    expect(tagCardStatus(status({ lastHitAt: recent, hitsLast24h: 0 }), now)?.tone).toBe("ok");
    // 24 hours and 1 minute ago: quiet, even if the hourly count still has it.
    const old = "2026-12-06T08:59:00Z";
    expect(tagStatusLine(status({ lastHitAt: old, hitsLast24h: 3 }), now).quiet).toBe(true);
    expect(tagCardStatus(status({ lastHitAt: old, hitsLast24h: 3 }), now)?.tone).toBe("idle");
    expect(quietSince(old, now)).toBe(true);
    expect(quietSince(recent, now)).toBe(false);
  });

  it("adds the day when the last hit is over a day old, and survives an unknown zone", () => {
    const now = Date.parse("2026-12-07T09:00:00Z");
    expect(lastHitTime("2026-12-05T09:07:00Z", now, "en-US", "UTC")).toBe("Dec 5, 9:07 AM");
    expect(lastHitTime("2026-12-07T08:07:00Z", now, "en-US", "Nowhere/Unknown")).toMatch(
      /\d:\d\d [AP]M/,
    );
    expect(hhmm(new Date(2026, 0, 1, 0, 5))).toBe("00:05");
  });

  it("puts the live state on the connectors list card", () => {
    expect(tagCardStatus(undefined)).toBeNull();
    expect(tagCardStatus(status())).toEqual({ tone: "idle", short: "Waiting for the first visit" });
    const now = Date.parse("2026-12-07T09:00:00Z");
    expect(
      tagCardStatus(status({ lastHitAt: "2026-12-07T08:00:00Z", hitsLast24h: 5 }), now),
    ).toEqual({
      tone: "ok",
      short: "Receiving data",
    });
    expect(
      tagCardStatus(status({ lastHitAt: "2026-11-01T08:00:00Z", hitsLast24h: 0 }), now),
    ).toEqual({
      tone: "idle",
      short: "No data in 24 hours",
    });
  });
});

describe("dropped hits", () => {
  it("says nothing while nothing was ignored", () => {
    expect(droppedLine(NONE)).toBeNull();
  });

  it("lists the reasons that happened, quietly, in plain words", () => {
    expect(
      droppedLine({ bots: 1, domains: 2300, optOut: 4, rateLimited: 5, invalid: 6, lost: 7 }),
    ).toBe(
      "Ignored in 24 hours: 1 bot · 2,300 from other domains · 4 opted out · 5 too many at once · 6 with unreadable data · 7 lost while the server was busy",
    );
    expect(droppedLine({ ...NONE, rateLimited: 2 })).toBe(
      "Ignored in 24 hours: 2 too many at once",
    );
    expect(droppedLine({ ...NONE, rateLimited: 2 })).not.toMatch(/rate limited/);
    expect(droppedLine({ ...NONE, invalid: 1 })).toBe(
      "Ignored in 24 hours: 1 with unreadable data",
    );
    expect(droppedLine({ ...NONE, lost: 1_200 })).toBe(
      "Ignored in 24 hours: 1,200 lost while the server was busy",
    );
  });

  it("counts a reason an older server leaves out as none", () => {
    expect(droppedLine({ bots: 0, domains: 0, optOut: 0, rateLimited: 0 })).toBeNull();
    expect(droppedLine({ bots: 2, domains: 0, optOut: 0, rateLimited: 0 })).toBe(
      "Ignored in 24 hours: 2 bots",
    );
  });

  it("warns only when hits from other domains were dropped", () => {
    expect(domainWarning(NONE)).toBeNull();
    expect(domainWarning({ ...NONE, bots: 9, optOut: 9, rateLimited: 9 })).toBeNull();
    expect(domainWarning({ ...NONE, domains: 1 })).toBe(DOMAIN_WARNING);
    expect(`${DOMAIN_WARNING.before}${DOMAIN_WARNING.link}${DOMAIN_WARNING.after}`).toBe(
      "Visits from other domains are being ignored. Add the domain in Project settings if it's yours.",
    );
    expect(DOMAIN_WARNING.link).toBe("Project settings");
  });
});

describe("location line", () => {
  const date = (iso: string) => `on ${iso.slice(0, 10)}`;
  const DBIP = { text: "IP Geolocation by DB-IP", url: "https://db-ip.com" };
  it("names DB-IP Lite with its date and credit", () => {
    expect(
      geoLine({ source: "dbip", updatedAt: "2026-12-01T00:00:00Z", credit: DBIP }, date),
    ).toEqual({
      text: "Locations from DB-IP Lite, updated on 2026-12-01",
      credit: DBIP,
    });
  });

  it("leaves out a credit it can't link (no words, or not a web address)", () => {
    for (const credit of [
      { text: "", url: "https://db-ip.com" },
      { text: "IP Geolocation by DB-IP", url: "javascript:alert(1)" },
      "IP Geolocation by DB-IP",
    ])
      expect(
        geoLine(
          { source: "dbip", updatedAt: null, credit: credit as TagStatus["geo"]["credit"] },
          date,
        ).credit,
      ).toBeNull();
  });

  it("names MaxMind GeoLite2", () => {
    expect(geoLine({ source: "maxmind", updatedAt: null, credit: null }, date)).toEqual({
      text: "Locations from MaxMind GeoLite2",
      credit: null,
    });
  });

  it("says visits are counted without a country when there is no database", () => {
    expect(geoLine({ source: "none", updatedAt: null, credit: null }, date)).toEqual({
      text: "No location database yet. Visits are counted without a country.",
      credit: null,
    });
  });
});

describe("added line", () => {
  it("says what to do next without the site ID, and whether it is the primary", () => {
    expect(tagAddedLine({ primary: false })).toBe(
      "Added. Visits are counted as soon as the snippet below is on your site's pages.",
    );
    expect(tagAddedLine({ primary: true })).toMatch(
      /pages\. It is the project's primary website analytics connector\.$/,
    );
  });
});

describe("proxy notice", () => {
  it("is the warning when there is one, else the note, else nothing", () => {
    expect(proxyNotice(undefined)).toBeNull();
    expect(proxyNotice(status())).toBeNull();
    expect(proxyNotice(status({ proxyWarning: "W", proxyNote: "N" }))).toEqual({
      tone: "warning",
      text: "W",
    });
    expect(proxyNotice(status({ proxyNote: "N" }))).toEqual({ tone: "note", text: "N" });
    expect(proxyNotice(status({ proxyWarning: " ", proxyNote: null }))).toBeNull();
    // An older server without the fields.
    expect(proxyNotice({})).toBeNull();
  });
});

describe("snippet copy", () => {
  it("puts the snippet on the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyText(status().snippet, { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledWith(status().snippet);
  });

  it("says no when the browser refuses or has no clipboard", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    expect(await copyText("x", { writeText })).toBe(false);
    expect(await copyText("x", undefined)).toBe(false);
  });

  const selectionDoc = (copy: () => boolean) => {
    const selectNodeContents = vi.fn();
    const removeAllRanges = vi.fn();
    const addRange = vi.fn();
    const execCommand = vi.fn(copy);
    const doc: SelectionDocument = {
      createRange: () => ({ selectNodeContents }),
      getSelection: () => ({ removeAllRanges, addRange }),
      execCommand,
    };
    return { doc, selectNodeContents, removeAllRanges, addRange, execCommand };
  };
  const node = {} as Node;

  it("without a clipboard (plain http), selects the code and copies the selection", () => {
    const d = selectionDoc(() => true);
    expect(selectAndCopy(node, d.doc)).toBe(true);
    expect(d.selectNodeContents).toHaveBeenCalledWith(node);
    expect(d.addRange).toHaveBeenCalledTimes(1);
    expect(d.execCommand).toHaveBeenCalledWith("copy");
    // Copied: the selection is cleared again (once before selecting, once after).
    expect(d.removeAllRanges).toHaveBeenCalledTimes(2);
  });

  it("keeps the code selected when the browser can't copy it either, and says to press the keys", () => {
    for (const copy of [
      () => false,
      () => {
        throw new Error("not allowed");
      },
    ]) {
      const d = selectionDoc(copy);
      expect(selectAndCopy(node, d.doc)).toBe(false);
      expect(d.addRange).toHaveBeenCalledTimes(1);
      expect(d.removeAllRanges).toHaveBeenCalledTimes(1);
    }
    expect(selectAndCopy(null, selectionDoc(() => true).doc)).toBe(false);
    expect(selectAndCopy(node, undefined)).toBe(false);
    expect(COPY_FAILED).toBe("The code is selected. Press Ctrl+C or Cmd+C to copy.");
  });
});

describe("polling", () => {
  it("stops on a 404 (the connector was removed), and only then", () => {
    const state = (error: unknown) =>
      ({ state: { error } }) as Parameters<typeof tagPollInterval>[0];
    expect(tagPollInterval(state(null))).toBe(TAG_POLL_MS);
    expect(tagPollInterval(state(new ApiError(500, "boom")))).toBe(TAG_POLL_MS);
    expect(tagPollInterval(state(new Error("offline")))).toBe(TAG_POLL_MS);
    expect(tagPollInterval(state(new ApiError(404, "Not found")))).toBe(false);
    expect(isGone(new ApiError(404, "x"))).toBe(true);
    expect(isGone(new ApiError(403, "x"))).toBe(false);
  });
});

describe("settings", () => {
  const setting = (key: string, value: unknown, editable = true): ConnectorSetting => ({
    key,
    label: key,
    help: "",
    kind: "choice",
    value,
    default: null,
    editable,
  });
  const answer = [
    setting("hostnames", ["example.com", "www.example.com"], false),
    setting("saltPeriod", "weekly"),
    setting("filterBots", false),
    setting("respectDnt", true),
    setting("respectGpc", false),
  ];

  it("starts from the answer, with defaults for what is missing", () => {
    expect(tagSettingsOf(answer)).toEqual({
      saltPeriod: "weekly",
      filterBots: false,
      respectDnt: true,
      respectGpc: false,
    });
    expect(tagSettingsOf([])).toEqual({
      saltPeriod: "monthly",
      filterBots: true,
      respectDnt: false,
      respectGpc: false,
    });
    expect(tagSettingsOf([setting("saltPeriod", "hourly")]).saltPeriod).toBe("monthly");
  });

  it("explains every visitor counting period, monthly the default", () => {
    expect(SALT_PERIODS.map((p) => p.value)).toEqual(["daily", "weekly", "monthly", "never"]);
    expect(SALT_PERIODS[0]?.line).toBe("Most private. The same person counts as new each day.");
    expect(SALT_PERIODS[2]?.line).toBe("The default. The same person counts as new each month.");
    expect(SALT_PERIODS[3]?.line).toBe(
      "Most accurate across months, less private. Your privacy policy may need to mention it.",
    );
  });

  it("sends only what changed", () => {
    const start = tagSettingsOf(answer);
    const draft: TagSettings = {
      ...start,
      saltPeriod: "never",
      filterBots: true,
      respectGpc: true,
    };
    expect(tagEdited(start, start)).toBe(false);
    expect(tagEdited(start, draft)).toBe(true);
    expect(tagChanges(start, draft)).toEqual({
      saltPeriod: "never",
      filterBots: true,
      respectGpc: true,
    });
    expect(tagChanges(start, start)).toEqual({});
  });

  it("shows the project's domains, and never sends them (the server keeps them read-only)", () => {
    expect(tagDomainsOf(answer)).toBe("example.com, www.example.com");
    expect(tagDomainsOf([])).toBe("");
    const start = tagSettingsOf(answer);
    expect(Object.keys(start)).not.toContain("domains");
    expect(tagChanges(start, { ...start, respectDnt: false })).toEqual({ respectDnt: false });
    expect(JSON.stringify(tagChanges(start, { ...start, respectDnt: false }))).not.toMatch(/host/);
  });

  it("lists the script's optional attributes", () => {
    expect(SCRIPT_ATTRIBUTES.map((a) => a.name)).toEqual([
      "data-domains",
      "data-keep-params",
      "data-exclude-search",
      "data-auto-track",
      "data-api",
    ]);
  });

  it("explains what else the script can do, each in one line", () => {
    expect(SCRIPT_EXTRAS.map((a) => a.code)).toEqual([
      'data-hash="true"',
      'data-before-send="myFunction"',
      'data-pragnatics-event="signup"',
      'pragnatics.track("signup", { plan: "pro" })',
      'localStorage.setItem("pragnatics.disabled", "1")',
    ]);
    for (const a of SCRIPT_EXTRAS) expect(a.line).not.toContain("\n");
  });

  it("builds the example tag from the real snippet", () => {
    expect(exampleSnippet(status().snippet)).toBe(
      '<script defer src="https://pragnatics.example.com/p.js" data-site="site-1" data-domains="example.com,www.example.com"></script>',
    );
    // A snippet that lists the project's kept query parameters keeps them.
    expect(
      exampleSnippet(
        '<script defer src="https://pragnatics.example.com/p.js" data-site="site-1" data-keep-params="id,page"></script>',
      ),
    ).toBe(
      '<script defer src="https://pragnatics.example.com/p.js" data-site="site-1" data-keep-params="id,page" data-domains="example.com,www.example.com"></script>',
    );
    expect(exampleSnippet(undefined)).toBe(
      '<script defer referrerpolicy="no-referrer" src="…/p.js" data-site="…" data-domains="example.com,www.example.com"></script>',
    );
  });
});

describe("pragnatics wherever connector types are listed", () => {
  const connector = (over: Partial<Connector> = {}): Connector => ({
    id: "c1",
    type: "pragnatics",
    name: "Example Pragnatics",
    label: "example.com",
    primary: true,
    status: "ok",
    lastSyncAt: null,
    lastError: null,
    firstSync: null,
    key: { has: false, lastWorkedAt: null, refusedAt: null, refusedReason: null, expiresAt: null },
    ...over,
  });

  it("is a website analytics connector that can be primary, raw like Umami, with no key", () => {
    expect(isAnalytics("pragnatics")).toBe(true);
    expect(isRawOnly("pragnatics")).toBe(true);
    expect(isRawOnly("ga4")).toBe(false);
    expect(usesKey("pragnatics")).toBe(false);
    expect(usesKey("umami")).toBe(true);
  });

  it("is named Pragnatics everywhere", () => {
    expect(serviceName("pragnatics")).toBe("Pragnatics script");
    expect(shortServiceName("pragnatics")).toBe("Pragnatics");
    expect(shortServiceName("ga4")).toBe("GA4");
    expect(suggestedName("Example", "pragnatics", [])).toBe("Example Pragnatics");
  });

  it("never says it syncs or needs a key", () => {
    expect(connectorStatus(connector())).toEqual({ tone: "idle", short: "Script" });
    expect(connectorStatus(connector({ status: "waiting" })).short).toBe("Script");
    expect(connectorStatus(connector({ status: "paused" }))).toEqual({
      tone: "idle",
      short: "Paused",
    });
    expect(connectorStatus(connector({ status: "failing", lastError: "Stopped" }))).toEqual({
      tone: "bad",
      short: "Not counting. Stopped",
    });
    expect(connectorStatus(connector()).needsKey).toBeUndefined();
  });
});
