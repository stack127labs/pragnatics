// The Pragnatics script's blocks as they render (React's server renderer, no
// browser): the live status in each state, the domain warning, the location
// line, the snippet block, the add form's domains and the settings' domains.
// Plain .ts with createElement, as the test run takes .test.ts files only.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConnectorIcon } from "../../components/brand-icons.tsx";
import type { ConnectorType, Project } from "../../lib/api.ts";
import type { ConnectorSettings } from "../../lib/connector-detail.ts";
import { SERVICES } from "../../lib/connectors.ts";
import { CHECK_FAILED, type CheckState, type TagCheck, type TagStatus } from "../../lib/tag.ts";
import { TooltipProvider } from "../../ui/supabase/src/components/shadcn/ui/tooltip.tsx";

// Links render as plain anchors: no router in a server render.
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({
    to,
    params,
    className,
    children,
  }: {
    to: string;
    params?: { slug?: string };
    className?: string;
    children?: ReactNode;
  }) => h("a", { href: to.replace("$slug", params?.slug ?? ""), className }, children),
}));

// The sign-in helpers the forms share read the page's address when they load.
vi.stubGlobal("window", { location: { pathname: "/", search: "", hash: "" } });
const {
  GeoLine,
  ProxyNotice,
  SnippetBlock,
  TagAdvanced,
  TagInstall,
  TagSettingsForm,
  TagStatusView,
  PragnaticsForm,
  VisitorEstimateNote,
} = await import("./tag.tsx");
const slug = "example";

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

/** The visible text of a block: invisible copies and screen-reader-only text left out. */
const shown = (html: string) =>
  html
    .replace(/<p aria-hidden="true" class="[^"]*\binvisible\b[^"]*">[^<]*<\/p>/g, "")
    .replace(/<(p|span) [^>]*class="sr-only"[^>]*>[^<]*<\/\1>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();

/** The live region's text: what screen readers hear (the reload check's region apart). */
const announced = (html: string) =>
  [...html.matchAll(/role="status"[^>]*>([^<]*)</g)]
    .filter((m) => !m[0].includes("data-check-announce"))
    .map((m) => m[1])
    .join("|");

describe("TagStatusView", () => {
  const now = new Date(2026, 11, 7, 14, 30).getTime();
  const view = (props: Partial<Parameters<typeof TagStatusView>[0]>) =>
    renderToStaticMarkup(h(TagStatusView, { slug, status: undefined, now, ...props }));

  it("says it is checking before the first answer, and keeps no empty space", () => {
    const html = view({});
    expect(shown(html)).toBe("Checking…");
    // No invisible copies: the box is as tall as what it shows.
    expect(html).not.toContain("invisible");
    expect(html).not.toContain("data-reserve");
    expect(html).not.toContain("Visits from other domains");
    expect(html).not.toContain("Ignored");
  });

  it("waits for the first visit, with nothing ignored hidden", () => {
    const html = view({ status: status() });
    expect(shown(html)).toBe("Waiting for the first visit…");
    expect(shown(html)).not.toContain("Ignored");
  });

  it("lists what was ignored once anything was, only the reasons that happened", () => {
    const html = view({
      status: status({ dropped24h: { ...NONE, bots: 3, rateLimited: 1, invalid: 2, lost: 5 } }),
    });
    expect(shown(html)).toBe(
      "Waiting for the first visit… Ignored in 24 hours: 3 bots · 1 too many at once · 2 with unreadable data · 5 lost while the server was busy",
    );
  });

  it("shows receiving with page views and events once a hit arrives", () => {
    const at = new Date(2026, 11, 7, 14, 3).toISOString();
    const html = view({ status: status({ lastHitAt: at, hitsLast24h: 12 }) });
    expect(shown(html)).toContain(
      "Receiving data: last hit 2:03 PM, 12 pageviews and events in 24 hours",
    );
  });

  it("announces only the state, never the counts that change every 5 seconds", () => {
    expect(announced(view({}))).toBe("");
    expect(announced(view({ status: status() }))).toBe("Waiting for the first visit");
    const at = new Date(2026, 11, 7, 14, 3).toISOString();
    const a = view({ status: status({ lastHitAt: at, hitsLast24h: 12 }) });
    const b = view({ status: status({ lastHitAt: at, hitsLast24h: 13 }), now: now + 5_000 });
    expect(announced(a)).toBe("Receiving data");
    expect(announced(b)).toBe("Receiving data");
    // Two live regions, screen-reader only: the state, and the reload check's
    // result (empty here); no aria-live anywhere else.
    expect(a.match(/role="status"/g)).toHaveLength(2);
    expect(a).not.toContain("aria-live");
    expect(a).toMatch(/<p role="status" class="sr-only">/);
  });

  it("shows the domain warning, linked to Project settings, when hits from other domains are dropped", () => {
    const html = view({
      status: status({ dropped24h: { ...NONE, domains: 4 } }),
    });
    expect(shown(html)).toContain(
      "Visits from other domains are being ignored. Add the domain in Project settings if it's yours.",
    );
    expect(html).toContain('href="/p/example/settings"');
  });

  it("says why when the status can't be asked", () => {
    const html = view({ failed: "HTTP 500" });
    expect(shown(html)).toBe("Could not check the status: HTTP 500");
    expect(announced(html)).toBe("Could not check the status");
  });
});

describe("TagStatusView: the reload check", () => {
  const now = new Date(2026, 11, 7, 14, 30).getTime();
  const checkedAt = new Date(2026, 11, 7, 14, 3).toISOString();
  const view = (props: Partial<Parameters<typeof TagStatusView>[0]>) =>
    renderToStaticMarkup(
      h(TagStatusView, {
        slug,
        status: status(),
        now,
        hostnames: ["site.example.net"],
        onCheck: () => {},
        ...props,
      }),
    );
  const button = (html: string) => /<button[^>]*data-tag-check[^>]*>/.exec(html)?.[0] ?? null;
  const checkAnnounced = (html: string) =>
    /<p role="status" class="sr-only" data-check-announce="true">([^<]*)</
      .exec(html)?.[1]
      ?.replace(/&#x27;/g, "'");
  const done = (over: Partial<TagCheck>): CheckState => ({
    state: "done",
    domain: "site.example.net",
    check: {
      checkedAt,
      url: "https://site.example.net/",
      domain: "site.example.net",
      cached: false,
      result: "not_found",
      message: "Still couldn't find the Pragnatics script on site.example.net.",
      detail: {},
      ...over,
    },
  });

  it("shows the reload button only while waiting for the first visit", () => {
    const waiting = view({});
    expect(button(waiting)).toContain('aria-label="Check your site again"');
    expect(button(waiting)).toContain('title="Check your site again"');
    expect(button(waiting)).not.toContain("disabled");
    expect(waiting).toContain("lucide-refresh-cw");
    // Before the first answer, once receiving, and when the status failed: none.
    expect(button(view({ status: undefined }))).toBeNull();
    expect(button(view({ status: status({ lastHitAt: checkedAt, hitsLast24h: 1 }) }))).toBeNull();
    expect(button(view({ failed: "HTTP 500" }))).toBeNull();
    // A screen that can't check shows none either.
    expect(button(view({ onCheck: undefined }))).toBeNull();
  });

  it("says what reload does before the first press, then the waiting line", () => {
    const html = view({});
    expect(shown(html)).toBe(
      "Press reload to check site.example.net for the Pragnatics script. Waiting for the first visit…",
    );
    expect(shown(view({ hostnames: [] }))).toContain("check your site for the Pragnatics script");
    expect(checkAnnounced(html)).toBe("");
  });

  it("while checking: the button spins and is disabled but focusable, and the area says so", () => {
    const html = view({ check: { state: "checking", domain: "site.example.net" } });
    const b = button(html) ?? "";
    expect(b).toContain('aria-disabled="true"');
    expect(b).toContain('aria-busy="true"');
    expect(b).not.toMatch(/\sdisabled=""/);
    expect(html).toMatch(/lucide-refresh-cw[^"]*animate-spin/);
    expect(shown(html)).toBe("Checking site.example.net… Waiting for the first visit…");
    // Nothing announced while it runs: the result is, once.
    expect(checkAnnounced(html)).toBe("");
  });

  const results: [TagCheck["result"], string, string, string][] = [
    [
      "ok",
      "Script found on site.example.net",
      "Checked: script found on site.example.net",
      "text-foreground-lighter",
    ],
    [
      "not_found",
      "Script not found on site.example.net",
      "Checked: script not found on site.example.net",
      "text-warning-600",
    ],
    [
      "wont_run",
      "Script won't run on site.example.net",
      "Checked: script won't run on site.example.net",
      "text-warning-600",
    ],
    [
      "wrong_site_id",
      "Wrong site ID on site.example.net",
      "Checked: wrong site ID on site.example.net",
      "text-warning-600",
    ],
    [
      "domain_not_allowed",
      "Visits from site.example.net won't be counted",
      "Checked: visits from site.example.net won't be counted",
      "text-warning-600",
    ],
    [
      "csp_blocks",
      "Security policy blocks the script on site.example.net",
      "Checked: security policy blocks the script on site.example.net",
      "text-warning-600",
    ],
    [
      "unreachable",
      "Could not check site.example.net",
      "Could not check site.example.net",
      "text-foreground-lighter",
    ],
  ];

  it.each(results)(
    "shows %s: a headline with the domain bold, the time and the server's words",
    (result, headline, said, iconTone) => {
      const message = `The server's words for ${result}.`;
      const html = view({ check: done({ result, message }) });
      expect(shown(html)).toBe(
        `${headline} · checked 14:03 ${message} Waiting for the first visit…`,
      );
      expect(html).toContain('<strong class="font-medium">site.example.net</strong>');
      expect(html).toContain(`data-check="${result}"`);
      // ok has a check; the rest a warning, amber but for unreachable (muted).
      expect(html).toMatch(
        new RegExp(`lucide-${result === "ok" ? "check" : "triangle-alert"}[^"]*${iconTone}`),
      );
      expect(checkAnnounced(html)).toBe(said);
      // The button is back, ready for another press.
      expect(button(html)).not.toContain("aria-disabled");
    },
  );

  it("says nothing more for a cached answer: the same result", () => {
    expect(shown(view({ check: done({ cached: true }) }))).toBe(
      shown(view({ check: done({ cached: false }) })),
    );
  });

  it("shows a failed check quietly, without a time", () => {
    const html = view({
      check: { state: "failed", domain: "site.example.net", message: CHECK_FAILED },
    });
    expect(shown(html)).toBe("Could not check your site just now. Waiting for the first visit…");
    expect(html).toContain('data-check="error"');
    expect(html).toMatch(/lucide-triangle-alert[^"]*text-foreground-lighter/);
    expect(checkAnnounced(html)).toBe("Could not check your site just now");
  });

  it("hides the button and the result once data comes, and announces nothing for the check", () => {
    const html = view({
      status: status({ lastHitAt: checkedAt, hitsLast24h: 3 }),
      check: done({ result: "ok" }),
    });
    expect(shown(html)).toBe(
      "Receiving data: last hit 2:03 PM, 3 pageviews and events in 24 hours",
    );
    expect(button(html)).toBeNull();
    expect(checkAnnounced(html)).toBe("");
  });

  it("brings the check back after a day without data, in the project's time zone", () => {
    const html = view({
      status: status({ lastHitAt: "2026-11-20T08:33:00Z", hitsLast24h: 0 }),
      timeZone: "UTC",
    });
    expect(shown(html)).toContain(
      "No data in the last 24 hours (last hit Nov 20, 8:33 AM). Check that the script is still on your site.",
    );
    expect(button(html)).not.toBeNull();
  });

  const states: [string, Partial<Parameters<typeof TagStatusView>[0]>][] = [
    ["idle", {}],
    ["checking", { check: { state: "checking", domain: "site.example.net" } }],
    ["ok", { check: done({ result: "ok" }) }],
    ["wont_run", { check: done({ result: "wont_run" }) }],
    [
      "a very long csp_blocks",
      { check: done({ result: "csp_blocks", message: "x ".repeat(1000) }) },
    ],
    ["failed", { check: { state: "failed", domain: "site.example.net", message: CHECK_FAILED } }],
  ];

  it.each(states)(
    "%s: the button is in the box's top row, right of the result and above the waiting line",
    (_, props) => {
      const html = view(props);
      // The box's first shown child (after the two screen-reader regions) is the
      // top row; the result comes first in it, then the button, at its right end.
      const top =
        /data-tag-status="true">(?:<p role="status" class="sr-only"[^>]*>[^<]*<\/p>){2}<div class="flex items-start gap-3" data-check-row="true"><div class="min-w-0 flex-1[^"]*">(.*?)<button[^>]*data-tag-check[^>]*>.*?<\/button><\/div>/.exec(
          html,
        );
      expect(top).not.toBeNull();
      expect(top?.[1]).toContain("data-check=");
      // The waiting line comes after the whole row.
      expect(html.indexOf("Waiting for the first visit…")).toBeGreaterThan(
        html.indexOf("data-tag-check"),
      );
    },
  );

  it.each(states)(
    "%s: no inner scroll and no space kept: the box grows with the result",
    (_, props) => {
      const html = view(props);
      expect(html).not.toMatch(/overflow-(y-)?(auto|scroll|hidden)/);
      expect(html).not.toMatch(/\babsolute\b/);
      expect(html).not.toMatch(/\bmax-h-/);
      expect(html).not.toContain("invisible");
      expect(html).not.toContain("data-reserve");
    },
  );

  it("shows a long message whole, wrapped", () => {
    const message = `${"word ".repeat(200)}end`;
    const html = view({ check: done({ result: "csp_blocks", message }) });
    expect(shown(html)).toContain(message);
    expect(html).toMatch(/<p class="break-words[^"]*">word word/);
  });
});

describe("ProxyNotice", () => {
  const notice = (over: Partial<TagStatus> | undefined) =>
    renderToStaticMarkup(h(ProxyNotice, { status: over && status(over) }));
  const WARNING =
    "Hits arrive through a proxy that isn't trusted, so every visitor looks like the same person. Set PRAGNATICS_TRUST_PROXY (see docs/self-host.md).";
  const NOTE = "Hits arrive from a local or private address without a forwarding header.";

  it("shows nothing and keeps no space before the first answer and without a warning", () => {
    expect(notice(undefined)).toBe("");
    expect(notice({})).toBe("");
  });

  it("shows the warning as the server words it, in a warning box read out as an alert", () => {
    const html = notice({ proxyWarning: WARNING, proxyNote: NOTE });
    expect(shown(html)).toBe(WARNING);
    expect(html).toMatch(/role="alert" data-proxy="warning" class="[^"]*bg-warning-200/);
    expect(html).not.toContain("invisible");
  });

  it("shows the note quietly when there is no warning", () => {
    const html = notice({ proxyNote: NOTE });
    expect(shown(html)).toBe(NOTE);
    expect(html).toMatch(/role="note" data-proxy="note" class="[^"]*text-foreground-lighter/);
    expect(html).not.toContain("bg-warning");
  });
});

describe("VisitorEstimateNote", () => {
  it("explains cookieless visitor estimate limits and proxy setup in plain language", () => {
    const html = renderToStaticMarkup(h(VisitorEstimateNote));
    expect(shown(html)).toContain("cookieless estimates");
    expect(shown(html)).toContain("PRAGNATICS_TRUST_PROXY");
    expect(html).toContain('data-visitor-estimate="true"');
  });

  it("renders inside TagInstall below the snippet and status box", () => {
    const html = withQueries(
      h(TagInstall, { project: project(["example.com"]), connectorId: "c1" }),
    );
    expect(html.indexOf("data-visitor-estimate")).toBeGreaterThan(html.indexOf("data-tag-status"));
    expect(html.indexOf("data-tag-status")).toBeGreaterThan(html.indexOf("data-snippet"));
  });
});

describe("GeoLine", () => {
  it("shows nothing, and keeps no space, before the first answer", () => {
    expect(renderToStaticMarkup(h(GeoLine, { geo: undefined }))).toBe("");
  });

  it("DB-IP Lite, with its date and the credit linked to DB-IP", () => {
    const html = renderToStaticMarkup(
      h(GeoLine, {
        geo: {
          source: "dbip",
          updatedAt: "2026-12-01T12:00:00Z",
          credit: { text: "IP Geolocation by DB-IP", url: "https://db-ip.com" },
        },
      }),
    );
    expect(shown(html)).toMatch(/^Locations from DB-IP Lite, updated .+ IP Geolocation by DB-IP$/);
    expect(html).toContain('href="https://db-ip.com"');
  });

  it("links MaxMind's credit to the address the server gives", () => {
    const text =
      "This product includes GeoLite Data created by MaxMind, available from https://www.maxmind.com";
    const html = renderToStaticMarkup(
      h(GeoLine, {
        geo: {
          source: "maxmind",
          updatedAt: null,
          credit: { text, url: "https://www.maxmind.com" },
        },
      }),
    );
    expect(shown(html)).toBe(`Locations from MaxMind GeoLite2 ${text}`);
    expect(html).toContain('href="https://www.maxmind.com"');
  });

  it("MaxMind GeoLite2, with no credit", () => {
    const html = renderToStaticMarkup(
      h(GeoLine, { geo: { source: "maxmind", updatedAt: null, credit: null } }),
    );
    expect(shown(html)).toBe("Locations from MaxMind GeoLite2");
  });

  it("no database yet", () => {
    const html = renderToStaticMarkup(
      h(GeoLine, { geo: { source: "none", updatedAt: null, credit: null } }),
    );
    expect(shown(html)).toBe("No location database yet. Visits are counted without a country.");
  });
});

describe("SnippetBlock", () => {
  it("shows the snippet with a Copy button of a fixed width", () => {
    const snippet = status().snippet;
    const html = renderToStaticMarkup(h(SnippetBlock, { snippet }));
    expect(shown(html)).toContain(snippet);
    expect(html).toContain('aria-label="Copy the snippet"');
    expect(html).toContain("w-[84px]");
  });

  it("keeps Copy off until the snippet arrives", () => {
    const html = renderToStaticMarkup(h(SnippetBlock, { snippet: undefined }));
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*aria-label="Copy the snippet"|<button[^>]*aria-label="Copy the snippet"[^>]*disabled=""/,
    );
  });

  it("keeps the failure's space under the code from the start", () => {
    const html = renderToStaticMarkup(h(SnippetBlock, { snippet: status().snippet }));
    expect(html).toMatch(/aria-hidden="true" class="invisible">The code is selected\./);
    expect(announced(html)).toBe("");
  });

  it("announces Copied through a status line", () => {
    const html = renderToStaticMarkup(
      h(SnippetBlock, { snippet: status().snippet, initial: "copied" }),
    );
    expect(html).toMatch(/role="status"[^>]*><span class="sr-only">Copied<\/span>/);
  });

  it("shows the failure under the code, wrapped, never cut", () => {
    const html = renderToStaticMarkup(
      h(SnippetBlock, { snippet: status().snippet, initial: "failed" }),
    );
    expect(announced(html)).toBe("The code is selected. Press Ctrl+C or Cmd+C to copy.");
    expect(html).toMatch(/<p role="status" class="text-destructive">The code is selected/);
    expect(html.slice(html.indexOf("</pre>"))).not.toContain("truncate");
    // After the code, not in the top bar.
    expect(html.indexOf("Press Ctrl+C")).toBeGreaterThan(html.indexOf("</pre>"));
  });
});

describe("TagAdvanced", () => {
  it("is closed, explains each option inline with an example from the real snippet, and links nowhere private", () => {
    const html = renderToStaticMarkup(h(TagAdvanced, { snippet: status().snippet }));
    expect(html).toMatch(/^<details/);
    expect(html).not.toContain("<details open");
    for (const name of [
      "data-domains",
      "data-keep-params",
      "data-exclude-search",
      "data-auto-track",
      "data-api",
      "data-hash",
      "data-before-send",
      "data-pragnatics-event",
      "pragnatics.track(",
      "pragnatics.disabled",
    ])
      expect(html).toContain(name);
    expect(shown(html)).toContain(
      '<script defer src="https://pragnatics.example.com/p.js" data-site="site-1" data-domains="example.com,www.example.com"></script>',
    );
    expect(html).not.toContain("README");
    expect(html).not.toContain("github.com");
    expect(html).not.toContain("<a ");
  });
});

const project = (hostnames: string[]): Project => ({
  id: "p1",
  name: "Example",
  slug,
  type: "website",
  timeZone: "UTC",
  hostnames,
  role: "admin",
});

const withQueries = (node: ReturnType<typeof h>) =>
  renderToStaticMarkup(
    h(QueryClientProvider, { client: new QueryClient() }, h(TooltipProvider, null, node)),
  );

describe("PragnaticsForm domains", () => {
  const form = (hostnames: string[]) =>
    withQueries(
      h(PragnaticsForm, { project: project(hostnames), secondary: null, onAdded: () => {} }),
    );

  it("shows the project's domains read-only, with where to change them", () => {
    const html = form(["example.com", "www.example.com"]);
    expect(html).toMatch(
      /<input[^>]*readOnly=""[^>]*value="example.com, www.example.com"|<input[^>]*value="example.com, www.example.com"[^>]*readOnly=""/,
    );
    expect(shown(html)).toContain(
      "These are the project's domains. Change them in Project settings .",
    );
    expect(html).toContain('href="/p/example/settings"');
    expect(html).not.toMatch(/<input[^>]*required=""/);
  });

  it("asks for domains only when the project has none, and requires them", () => {
    const html = form([]);
    expect(html).not.toContain("readOnly");
    expect(html).toMatch(/<input[^>]*required=""/);
    expect(html).toContain('placeholder="example.com, docs.example.com"');
    expect(shown(html)).toContain("Only visits from these domains are counted.");
    expect(html).not.toContain("These are the project");
  });
});

describe("TagSettingsForm domains", () => {
  const answer = (editable: boolean): ConnectorSettings =>
    ({
      canChange: true,
      settings: [
        {
          key: "hostnames",
          label: "Hostnames",
          help: "",
          kind: "list",
          value: ["example.com", "www.example.com"],
          default: [],
          editable,
        },
      ],
    }) as unknown as ConnectorSettings;

  it("shows the project's domains read-only, with the same words and link as the add form", () => {
    // Even if a server said they were editable: it never takes them from here.
    for (const editable of [false, true]) {
      const html = renderToStaticMarkup(
        h(TagSettingsForm, {
          project: project([]),
          connectorId: "c1",
          answer: answer(editable),
          canEdit: true,
        }),
      );
      expect(html).toMatch(
        /<input[^>]*readOnly=""[^>]*value="example.com, www.example.com"|<input[^>]*value="example.com, www.example.com"[^>]*readOnly=""/,
      );
      expect(shown(html)).toContain(
        "These are the project's domains. Change them in Project settings .",
      );
      expect(html).toContain('href="/p/example/settings"');
    }
  });
});

describe("connector icons", () => {
  it("draws an icon for every connector type, pragnatics included", () => {
    for (const type of Object.keys(SERVICES) as ConnectorType[]) {
      const html = renderToStaticMarkup(h(ConnectorIcon, { type }));
      expect(html, type).toMatch(/^<svg/);
    }
    // The tag's icon is the app's own mark: a rising line and a dot.
    const mark = renderToStaticMarkup(h(ConnectorIcon, { type: "pragnatics" }));
    expect(mark).toContain("<polyline");
    expect(mark).toContain("<circle");
  });
});
