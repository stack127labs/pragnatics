import { describe, expect, it } from "vitest";
import type { Connector } from "./api.ts";
import {
  connectorStatus,
  SERVICES,
  shortConnectorError,
  shortConnectorNote,
  sidebarConnectors,
} from "./connectors.ts";

const connector = (over: Partial<Connector> = {}, key: Partial<Connector["key"]> = {}) =>
  ({
    id: "c1",
    type: "ga4",
    name: "Blog GA4",
    label: "properties/1",
    primary: false,
    status: "ok",
    lastSyncAt: null,
    lastError: null,
    firstSync: null,
    ...over,
    key: {
      has: true,
      lastWorkedAt: null,
      refusedAt: null,
      refusedReason: null,
      expiresAt: null,
      ...key,
    },
  }) as Connector;

describe("shortConnectorError", () => {
  it.each([
    [
      "GA4 Data API 403: PERMISSION_DENIED: User does not have sufficient permissions for this property.",
      "Key doesn't have access.",
    ],
    ["Request failed with status 403 Forbidden", "Key doesn't have access."],
    ["The service account doesn't have access to example.com", "Key doesn't have access."],
    ["HTTP 401 Unauthorized", "Key refused."],
    ["UNAUTHENTICATED: Request had invalid authentication credentials.", "Key refused."],
    ["invalid_grant: Token has been expired or revoked.", "Key refused."],
    ["Invalid API key", "Key refused."],
    [
      "429 RESOURCE_EXHAUSTED: Exhausted property tokens per hour.",
      "Too many requests. Retrying soon.",
    ],
    ["403 rateLimitExceeded: User Rate Limit Exceeded", "Too many requests. Retrying soon."],
    [
      "Quota exceeded for quota metric 'Queries' and limit 'Queries per minute'",
      "Too many requests. Retrying soon.",
    ],
    [
      "429 RESOURCE_EXHAUSTED: Exhausted property tokens per day.",
      "Usage limit reached. Retrying later.",
    ],
    ["Daily quota used up", "Usage limit reached. Retrying later."],
    ["403 dailyLimitExceeded: Daily limit exceeded", "Usage limit reached. Retrying later."],
    ["HTTP 502 Bad Gateway", "Service error. Retrying soon."],
    ["503 Service Unavailable", "Service error. Retrying soon."],
    ["13 INTERNAL: Internal error encountered.", "Service error. Retrying soon."],
    ["fetch failed: getaddrinfo ENOTFOUND umami.example.com", "Couldn't connect."],
    // A host's name with "internal" in it is still a network error, not the service's.
    ["fetch failed: getaddrinfo ENOTFOUND umami.internal", "Couldn't connect."],
    ["connect ECONNREFUSED 127.0.0.1:3000", "Couldn't connect."],
    ["socket hang up", "Couldn't connect."],
    ["fetch failed: connect ETIMEDOUT 203.0.113.5:443", "Timed out."],
    ["The request timed out after 30 s", "Timed out."],
    ["AbortError: This operation was aborted", "Timed out."],
  ])("%s → %s", (raw, short) => {
    const said = shortConnectorError(raw);
    expect(said.short).toBe(short);
    expect(said.detail).toBe(raw);
  });

  it("says a short plain error as it came, with no details", () => {
    expect(shortConnectorError("  The website was removed in Umami.  ")).toEqual({
      short: "The website was removed in Umami.",
      detail: null,
    });
  });

  it("does not misread plain numbers like 500 rows as an HTTP status code", () => {
    expect(shortConnectorError("Stopped after 500 rows.")).toEqual({
      short: "Stopped after 500 rows.",
      detail: null,
    });
  });

  it("cuts a long unknown error to its first sentence and keeps the rest as details", () => {
    const raw =
      "The property's settings changed while copying. Pragnatics stopped the copy and will start again from the last finished day on the next run.";
    expect(shortConnectorError(raw)).toEqual({
      short: "The property's settings changed while copying.",
      detail: raw,
    });
  });

  it("cuts a long unknown error without a short sentence at a word, with …", () => {
    const raw =
      "something unexpected happened while reading the list of pages and their titles from the remote service and nothing else was said";
    const said = shortConnectorError(raw);
    expect(said.short.endsWith("…")).toBe(true);
    expect(said.short.length).toBeLessThanOrEqual(86);
    expect(said.short).not.toMatch(/\s…$/);
    expect(said.detail).toBe(raw);
  });
});

describe("shortConnectorNote", () => {
  it("makes the long GA4 note one line, with the full note as details", () => {
    const note =
      "Blog GA4: days from 2 Oct 2025 to 23 Nov 2026 were copied before Pragnatics kept GA4's hostnames and query strings. On those days, pages can't be split by hostname or query string; the case and slash rules still apply.";
    expect(shortConnectorNote(note)).toEqual({
      short:
        "Blog GA4: older days (from 2 Oct 2025 to 23 Nov 2026) can't be split by hostname or query.",
      detail: note,
    });
  });

  it("handles one such day", () => {
    const note =
      "Blog GA4: 2 Oct 2025 was copied before Pragnatics kept GA4's hostnames and query strings. On those days, pages can't be split by hostname or query string; the case and slash rules still apply.";
    expect(shortConnectorNote(note).short).toBe(
      "Blog GA4: older days (on 2 Oct 2025) can't be split by hostname or query.",
    );
  });

  it("keeps a short note as it is", () => {
    expect(shortConnectorNote("Blog: copy its snippet again.")).toEqual({
      short: "Blog: copy its snippet again.",
      detail: null,
    });
  });
});

describe("connectorStatus problems", () => {
  it("a refused key without a reason", () => {
    const s = connectorStatus(connector({}, { refusedAt: "2026-12-01T00:00:00Z" }));
    expect(s).toEqual({
      tone: "bad",
      short: "Key refused",
      needsKey: true,
    });
  });

  it("a refused key with a technical 401 reason: one headline, the reason behind ⓘ", () => {
    const reason = "HTTP 401 UNAUTHENTICATED: Request had invalid authentication credentials.";
    const s = connectorStatus(
      connector({}, { refusedAt: "2026-12-01T00:00:00Z", refusedReason: reason }),
    );
    expect(s.short).toBe("Key refused");
    expect(s.problemDetail).toBe(reason);
    expect(s.needsKey).toBe(true);
  });

  it("a refused key with a 403 reason says it lacks access without repeating Key", () => {
    const reason = "403 PERMISSION_DENIED";
    const s = connectorStatus(
      connector({}, { refusedAt: "2026-12-01T00:00:00Z", refusedReason: reason }),
    );
    expect(s.short).toBe("Key doesn't have access.");
    expect(s.problemDetail).toBe(reason);
    expect(s.needsKey).toBe(true);
  });

  it("a refused key with a short plain reason keeps it on one line, with no details", () => {
    const s = connectorStatus(
      connector({}, { refusedAt: "2026-12-01T00:00:00Z", refusedReason: "the key was deleted" }),
    );
    expect(s.short).toBe("Key refused: the key was deleted");
    expect(s.problemDetail).toBeUndefined();
    const already = connectorStatus(
      connector(
        {},
        { refusedAt: "2026-12-01T00:00:00Z", refusedReason: "Key refused by remote server" },
      ),
    );
    expect(already.short).toBe("Key refused by remote server");
    expect(already.problemDetail).toBeUndefined();
  });

  it("an expired token stays on one line", () => {
    const s = connectorStatus(
      connector({}, { expiresAt: "2026-12-01T00:00:00Z" }),
      Date.parse("2026-12-02T00:00:00Z"),
    );
    expect(s.tone).toBe("bad");
    expect(s.short).toMatch(/^Token expired on /);
    expect(s.needsKey).toBe(true);
    expect(s.problemDetail).toBeUndefined();
  });

  it("a failing sync: one status line, the raw error behind ⓘ", () => {
    const raw = "GA4 Data API 503: UNAVAILABLE: The service is currently unavailable.";
    const s = connectorStatus(connector({ status: "failing", lastError: raw }));
    expect(s).toEqual({
      tone: "bad",
      short: "Sync failed. Service error. Retrying soon.",
      problemDetail: raw,
    });
  });

  it("a failing sync with a short plain error, or none", () => {
    const plain = connectorStatus(
      connector({ status: "failing", lastError: "The website was removed in Umami." }),
    );
    expect(plain).toEqual({
      tone: "bad",
      short: "Sync failed. The website was removed in Umami.",
    });
    const none = connectorStatus(connector({ status: "failing" }));
    expect(none).toEqual({ tone: "bad", short: "Sync failed" });
  });

  it("a failing Pragnatics script", () => {
    const s = connectorStatus(
      connector({
        type: "pragnatics",
        status: "failing",
        lastError: "connect ECONNREFUSED 127.0.0.1",
      }),
    );
    expect(s).toEqual({
      tone: "bad",
      short: "Not counting. Couldn't connect.",
      problemDetail: "connect ECONNREFUSED 127.0.0.1",
    });
    expect(connectorStatus(connector({ type: "pragnatics", status: "failing" }))).toEqual({
      tone: "bad",
      short: "Not counting",
    });
  });
});

describe("SERVICES", () => {
  it("marks only GA4 as beta", () => {
    const betaTypes = Object.values(SERVICES)
      .filter((s) => s.beta)
      .map((s) => s.type);
    expect(betaTypes).toEqual(["ga4"]);
  });
});

describe("sidebarConnectors", () => {
  it("places a Pragnatics tag above remaining connectors while keeping their order", () => {
    const list = [
      connector({ id: "u", type: "umami", name: "Umami" }),
      connector({ id: "b", type: "bing", name: "Bing" }),
      connector({ id: "g", type: "gsc", name: "Search Console" }),
      connector({ id: "a", type: "ga4", name: "GA4" }),
      connector({ id: "m", type: "mediavine", name: "Mediavine" }),
      connector({ id: "p", type: "pragnatics", name: "Pragnatics", status: "ok" }),
    ];
    expect(sidebarConnectors(list).map((c) => c.id)).toEqual(["p", "u", "b", "g", "a", "m"]);
    expect(list.map((c) => c.id)).toEqual(["u", "b", "g", "a", "m", "p"]);
  });

  it("keeps Pragnatics tags first regardless of status and preserves relative order", () => {
    const list = [
      connector({ id: "u", type: "umami" }),
      connector({ id: "p1", type: "pragnatics", status: "waiting" }),
      connector({ id: "g", type: "gsc" }),
      connector({ id: "p2", type: "pragnatics", status: "paused" }),
    ];
    expect(sidebarConnectors(list).map((c) => c.id)).toEqual(["p1", "p2", "u", "g"]);
  });

  it("handles empty lists and projects without a Pragnatics tag", () => {
    expect(sidebarConnectors([])).toEqual([]);
    const list = [
      connector({ id: "u", type: "umami" }),
      connector({ id: "g", type: "gsc" }),
      connector({ id: "a", type: "ga4" }),
    ];
    expect(sidebarConnectors(list).map((c) => c.id)).toEqual(["u", "g", "a"]);
  });
});
