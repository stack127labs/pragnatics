import { describe, expect, it } from "vitest";
import type { UmamiEvent, UmamiSession } from "./client.ts";
import { translateEventData, translateEvents } from "./translate.ts";

const event = (over: Partial<UmamiEvent>): UmamiEvent => ({
  id: "e1",
  sessionId: "s1",
  visitId: "v1",
  createdAt: "2026-11-20T10:00:00.000Z",
  hostname: "example.com",
  urlPath: "/a",
  urlQuery: "",
  referrerPath: null,
  referrerQuery: null,
  referrerDomain: "bing.com",
  country: "IN",
  city: "Kohima",
  device: "mobile",
  os: "Android OS",
  browser: "chrome",
  pageTitle: "A",
  eventType: 1,
  eventName: null,
  hasData: false,
  ...over,
});

const session: UmamiSession = {
  id: "s1",
  browser: "chrome",
  os: "Android OS",
  device: "mobile",
  screen: "390x844",
  language: "en-IN",
  country: "IN",
  region: "IN-NL",
  city: "Kohima",
};

describe("translateEvents", () => {
  it("maps Umami sessions to visitors, visits to visits, and splits pageviews from events", () => {
    const batch = translateEvents(
      [
        event({ id: "p1", createdAt: "2026-11-20T10:00:00.000Z" }),
        event({ id: "p2", urlPath: "/b", createdAt: "2026-11-20T10:05:00.000Z" }),
        event({
          id: "c1",
          eventType: 2,
          eventName: "signup",
          hasData: true,
          createdAt: "2026-11-20T10:06:00.000Z",
        }),
        event({ id: "x1", eventType: 5 }), // performance: not imported
      ],
      { importEvents: true, sessions: new Map([["s1", session]]) },
    );
    expect(batch.visitors).toEqual([
      {
        legacyAttributesObserved: true,
        browser: "chrome",
        os: "Android OS",
        device: "mobile",
        screen: "390x844",
        language: "en-IN",
        country: "IN",
        region: "IN-NL",
        city: "Kohima",
        sourceVisitorId: "s1",
        firstSeenAt: new Date("2026-11-20T10:00:00.000Z"),
        lastSeenAt: new Date("2026-11-20T10:06:00.000Z"),
      },
    ]);
    expect(batch.visits).toHaveLength(1);
    expect(batch.visits[0]).toMatchObject({
      sourceVisitId: "v1",
      sourceVisitorId: "s1",

      endedAt: new Date("2026-11-20T10:06:00.000Z"),
    });
    expect(batch.pageviews.map((p) => p.sourcePageviewId)).toEqual(["p1", "p2"]);
    expect(batch.pageviews[0]?.urlQuery).toBeNull();
    expect(batch.events).toEqual([
      expect.objectContaining({ sourceEventId: "c1", name: "signup", hasProperties: true }),
    ]);
  });

  it("keeps an event's query string, so its page key matches its pageview's", () => {
    const batch = translateEvents(
      [event({ id: "cart", eventType: 2, eventName: "add_to_cart", urlQuery: "id=123" })],
      { importEvents: true, sessions: new Map() },
    );
    expect(batch.events[0]).toMatchObject({ urlPath: "/a", urlQuery: "id=123" });
  });

  it("keeps only the activity needed for bounces when event import is off", () => {
    const batch = translateEvents([event({ id: "c1", eventType: 2, eventName: "signup" })], {
      importEvents: false,
      sessions: new Map(),
    });
    expect(batch.events[0]).toMatchObject({
      engagementOnly: true,
      name: "",
      urlPath: null,
      urlQuery: null,
      hostname: null,
      hasProperties: false,
    });
    expect(batch.visits).toHaveLength(1);
  });

  it("keeps multiple sessions separate inside the same visit", () => {
    const batch = translateEvents(
      [
        event({
          id: "later",
          sessionId: "s2",
          country: "GB",
          browser: "safari",
          createdAt: "2026-11-20T10:05:00Z",
        }),
        event({ id: "earlier" }),
      ],
      { importEvents: true, sessions: new Map([["s1", session]]) },
    );
    expect(batch.visitors.map((v) => [v.sourceVisitorId, v.country, v.browser])).toEqual([
      ["s2", "GB", "safari"],
      ["s1", "IN", "chrome"],
    ]);
    expect(batch.visits).toHaveLength(1);
    expect(batch.visits[0]?.sourceVisitorId).toBe("s1");
    expect(batch.pageviews.map((p) => p.sourceVisitorId)).toEqual(["s2", "s1"]);
  });
});

describe("translateEventData", () => {
  it("maps every Umami data type", () => {
    expect(
      translateEventData([
        { dataKey: "plan", stringValue: "pro", numberValue: null, dateValue: null, dataType: 1 },
        {
          dataKey: "seconds",
          stringValue: "30.0000",
          numberValue: "30",
          dateValue: null,
          dataType: 2,
        },
        { dataKey: "ok", stringValue: "true", numberValue: null, dateValue: null, dataType: 3 },
        {
          dataKey: "at",
          stringValue: null,
          numberValue: null,
          dateValue: "2026-11-20T10:00:00Z",
          dataType: 4,
        },
        {
          dataKey: "tags",
          stringValue: '["a","b"]',
          numberValue: null,
          dateValue: null,
          dataType: 5,
        },
        { dataKey: "oversize", stringValue: null, numberValue: null, dateValue: null, dataType: 5 },
      ]),
    ).toEqual([
      { key: "plan", value: { type: "text", value: "pro" } },
      { key: "seconds", value: { type: "number", value: "30" } },
      { key: "ok", value: { type: "boolean", value: true } },
      { key: "at", value: { type: "date", value: new Date("2026-11-20T10:00:00Z") } },
      { key: "tags", value: { type: "list", value: '["a","b"]' } },
      { key: "oversize", value: { type: "list", value: "null" } },
    ]);
  });
});
