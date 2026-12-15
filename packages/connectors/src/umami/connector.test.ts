import { describe, expect, it, vi } from "vitest";
import { ServiceFormatError } from "../types.ts";
import type { UmamiEvent, UmamiPage, UmamiSession } from "./client.ts";
import { UmamiConnector, WindowTooLargeError } from "./connector.ts";

const DAY = 86_400_000;
const START = new Date("2026-08-01T00:00:00Z");

/** Fake Umami: `perMinute` pageviews every minute, one visit per minute. */
function fakeConnector(perMinute: number, serverPageLimit = 10_000, minutes = 1440) {
  const connector = new UmamiConnector(
    { baseUrl: "https://umami.test", websiteId: "w" },
    { apiKey: "umami_test" },
  );
  const calls: { from: number; to: number; pageSize: number }[] = [];
  const all: UmamiEvent[] = [];
  for (let t = START.getTime(); t < START.getTime() + minutes * 60_000; t += 60_000) {
    for (let n = 0; n < perMinute; n++) {
      all.push({
        id: `${t}-${n}`,
        sessionId: `s-${t}`,
        visitId: `v-${t}`,
        createdAt: new Date(t + n).toISOString(),
        hostname: "site.com",
        urlPath: "/",
        urlQuery: null,
        referrerPath: null,
        referrerQuery: null,
        referrerDomain: null,
        country: "IN",
        city: null,
        device: "mobile",
        os: null,
        browser: null,
        pageTitle: null,
        eventType: 1,
        eventName: null,
        hasData: false,
      });
    }
  }
  const client = connector.client as unknown as Record<string, unknown>;
  client.events = async (
    _w: string,
    from: Date,
    to: Date,
    opts: { pageSize: number; page?: number },
  ) => {
    calls.push({ from: from.getTime(), to: to.getTime(), pageSize: opts.pageSize });
    const rows = all.filter((e) => {
      const t = Date.parse(e.createdAt);
      return t >= from.getTime() && t <= to.getTime();
    });
    const page = opts.page ?? 1;
    const size = Math.min(opts.pageSize, serverPageLimit);
    return {
      data: rows.slice((page - 1) * size, page * size),
      count: rows.length,
      page,
      pageSize: opts.pageSize,
    } satisfies UmamiPage<UmamiEvent>;
  };
  client.sessions = async () =>
    ({
      data: [] as UmamiSession[],
      count: 0,
      page: 1,
      pageSize: 10_000,
    }) satisfies UmamiPage<UmamiSession>;
  client.metricValues = async () => [];
  return { connector, calls, total: all.length, all };
}

describe("UmamiConnector.readWindow", () => {
  it("reads a full day split into pages that fit, with every row exactly once", async () => {
    const { connector, calls, total } = fakeConnector(20); // 28,800 rows in a day
    const batch = await connector.readWindow(START, new Date(START.getTime() + DAY));
    expect(batch.pageviews).toHaveLength(total);
    expect(new Set(batch.pageviews.map((p) => p.sourcePageviewId)).size).toBe(total);
    // Never downloads a full page only to throw it away.
    const fullPages = calls.filter((c) => c.pageSize === 10_000);
    expect(fullPages.every((c) => c.to - c.from < DAY)).toBe(true);
  });

  it("asks the caller for a smaller window when a window is far too large", async () => {
    const { connector } = fakeConnector(40); // 57,600 rows in a day
    await expect(
      connector.readWindow(START, new Date(START.getTime() + DAY)),
    ).rejects.toBeInstanceOf(WindowTooLargeError);
  });

  it("fetches short windows directly in one request", async () => {
    const { connector, calls } = fakeConnector(5);
    const batch = await connector.readWindow(START, new Date(START.getTime() + 15 * 60_000));
    expect(batch.pageviews).toHaveLength(75);
    expect(calls).toHaveLength(1);
  });

  it("keeps a sub-millisecond event before the boundary and reads the boundary only once", async () => {
    const { connector, all } = fakeConnector(2, 10_000, 1);
    const [before, boundary] = all;
    if (!before || !boundary) throw new Error("missing fixture rows");
    before.createdAt = "2026-08-01T00:00:00.999800Z";
    boundary.createdAt = "2026-08-01T00:00:01.000Z";
    const split = new Date(boundary.createdAt);
    const first = await connector.readWindow(START, split);
    const second = await connector.readWindow(split, new Date(split.getTime() + 1000));
    expect(first.pageviews.map((view) => view.sourcePageviewId)).toEqual([before.id]);
    expect(second.pageviews.map((view) => view.sourcePageviewId)).toEqual([boundary.id]);
  });

  it("splits a crowded minute while retaining all rows", async () => {
    const { connector, total } = fakeConnector(60_000, 10_000, 1);
    const end = new Date(START.getTime() + 60_000);
    const middle = new Date(START.getTime() + 30_000);
    await expect(connector.readWindow(START, end)).rejects.toBeInstanceOf(WindowTooLargeError);
    const first = await connector.readWindow(START, middle);
    const second = await connector.readWindow(middle, end);
    const views = [...first.pageviews, ...second.pageviews];
    expect(views).toHaveLength(total);
    expect(new Set(views.map((row) => row.sourcePageviewId)).size).toBe(total);
  });

  it("rejects inconsistent pagination when more than one page shares a millisecond", async () => {
    const { connector, all } = fakeConnector(5, 2, 1);
    for (const row of all) row.createdAt = START.toISOString();
    const end = new Date(START.getTime() + 1);
    const first = await connector.readWindow(START, end);
    expect(first.pageviews).toHaveLength(5);

    const events = connector.client.events.bind(connector.client);
    connector.client.events = (site, from, to, opts, signal) =>
      events(site, from, to, opts.page === 2 ? { ...opts, page: 1 } : opts, signal);
    await expect(connector.readWindow(START, end)).rejects.toThrow(/duplicate rows.*expected 5/);
  });

  it("reads every row from a server whose page limit is lower than asked", async () => {
    const { connector, total } = fakeConnector(5, 1000); // 7,200 rows, 1,000 per page
    const batch = await connector.readWindow(START, new Date(START.getTime() + DAY));
    expect(batch.pageviews).toHaveLength(total);
    expect(new Set(batch.pageviews.map((p) => p.sourcePageviewId)).size).toBe(total);
  });

  it("sets a few bad rows aside and keeps the rest", async () => {
    const { connector, all } = fakeConnector(1);
    (all[3] as Record<string, unknown>).visitId = 42;
    (all[4] as Record<string, unknown>).sessionId = null;
    const batch = await connector.readWindow(START, new Date(START.getTime() + DAY));
    expect(batch.pageviews).toHaveLength(all.length - 2);
    expect(batch.rejected?.map((r) => [r.kind, r.sourceId])).toEqual([
      ["pageview", all[3]?.id],
      ["pageview", all[4]?.id],
    ]);
    expect(batch.rejected?.[0]?.reason).toMatch(/visitId/);
  });

  it("stops with a clear error when many rows are bad (Umami changed)", async () => {
    const { connector, all } = fakeConnector(1);
    for (const row of all.slice(0, 100)) (row as Record<string, unknown>).visitId = 42;
    await expect(
      connector.readWindow(START, new Date(START.getTime() + DAY)),
    ).rejects.toBeInstanceOf(ServiceFormatError);
  });

  it("stores link and pixel views and sets unsupported types aside", async () => {
    const { connector, all } = fakeConnector(4, 10_000, 1);
    for (const [index, row] of all.entries()) row.eventType = [3, 4, 5, 99][index] ?? 1;
    const batch = await connector.readWindow(START, new Date(START.getTime() + 60_000));
    expect(batch.pageviews.map(({ kind }) => kind)).toEqual(["link", "pixel"]);
    expect(batch.rejected?.map(({ reason }) => reason)).toEqual([
      expect.stringContaining("performance event"),
      "Unsupported Umami event type 99",
    ]);
  });

  it("recovers UTM tags that are missing or clipped in the raw query", async () => {
    const { connector, all } = fakeConnector(2, 10_000, 1);
    const [clipped, other] = all;
    if (!clipped || !other) throw new Error("missing fixture rows");
    clipped.urlQuery = `utm_medium=email&unrelated=${"x".repeat(450)}&utm_source=cut`.padEnd(
      500,
      "x",
    );
    connector.client.metricValues = async (_site, type) =>
      type === "utmSource"
        ? [{ x: "Recovered, exactly", y: 1 }]
        : type === "utmMedium"
          ? [{ x: "email", y: 1 }]
          : [];
    const events = connector.client.events.bind(connector.client);
    connector.client.events = async (site, from, to, opts, signal) =>
      opts.filters ? { data: [clipped], count: 1 } : events(site, from, to, opts, signal);
    const batch = await connector.readWindow(START, new Date(START.getTime() + 60_000));
    expect(batch.pageviews[0]?.sourceCampaign).toMatchObject({
      utmSource: "Recovered, exactly",
      utmMedium: "email",
      utmTerm: null,
    });
    expect(batch.pageviews[1]?.sourceCampaign).toBeUndefined();
  });

  it("sets aside high-cardinality campaigns before starting any filtered event scans", async () => {
    const { connector, all } = fakeConnector(1001, 10_000, 1);
    for (const row of all) row.urlQuery = "q=".padEnd(500, "x");
    const metrics = vi.fn(async () => all.map((_, index) => ({ x: `tag-${index}`, y: 1 })));
    connector.client.metricValues = metrics;
    const original = connector.client.events.bind(connector.client);
    const scans = vi.fn();
    connector.client.events = async (site, from, to, opts, signal) => {
      if (opts.filters) scans();
      return original(site, from, to, opts, signal);
    };

    const batch = await connector.readWindow(START, new Date(START.getTime() + 15 * 60_000));

    expect(batch.pageviews).toHaveLength(1001);
    expect(
      batch.pageviews.every((row) =>
        row.sourceCampaign?.recoveryDeferred?.includes("at least 1002 requests"),
      ),
    ).toBe(true);
    expect(metrics).toHaveBeenCalledTimes(1);
    expect(scans).not.toHaveBeenCalled();
  });

  it("resumes clipped campaign recovery across large metric partitions without repeating completed requests", async () => {
    const { connector, all } = fakeConnector(1005, 10_000, 1);
    const values = new Map(
      all.map((row, index) => {
        row.urlQuery = "q=".padEnd(500, "x");
        return [`campaign-${index}`, row];
      }),
    );
    const discovery: string[] = [];
    connector.client.metricValues = async (
      _site,
      type,
      _from,
      _to,
      _signal,
      filters,
      _includeEnd,
      limit,
    ) => {
      const pattern = filters?.utmSource?.replace("re.(?cs)", "");
      discovery.push(pattern ? `${type} ${pattern}` : type);
      const matcher = pattern ? new RegExp(pattern, "su") : null;
      return type === "utmSource"
        ? [...values.keys()]
            .filter((value) => !matcher || matcher.test(value))
            .slice(0, limit)
            .map((x) => ({ x, y: 1 }))
        : [];
    };
    const original = connector.client.events.bind(connector.client);
    const requested: string[] = [];
    const controller = new AbortController();
    connector.client.events = async (site, from, to, opts, signal) => {
      const value = opts.filters?.utmSource?.slice(3);
      if (!value) return original(site, from, to, opts, signal);
      requested.push(value);
      if (requested.length === 12) controller.abort(new Error("deadline"));
      const row = values.get(value);
      return { data: row ? [row] : [], count: row ? 1 : 0 };
    };
    const entries = new Map<string, unknown>();
    const windowWork = {
      async load<T>(key: string) {
        return entries.get(key) as T | undefined;
      },
      async save(key: string, result: unknown, forgetPrefix?: string) {
        if (forgetPrefix)
          for (const key of entries.keys()) if (key.startsWith(forgetPrefix)) entries.delete(key);
        entries.set(key, result);
      },
    };
    const end = new Date(START.getTime() + 15 * 60_000);
    await expect(
      connector.readWindow(START, end, {
        signal: controller.signal,
        windowWork,
        recoverCampaigns: true,
      }),
    ).rejects.toThrow("deadline");
    const resumed = await connector.readWindow(START, end, { windowWork, recoverCampaigns: true });
    expect(discovery.filter((value) => value.startsWith("utmSource"))).toHaveLength(3);
    expect(new Set(discovery).size).toBe(7);
    expect(requested).toHaveLength(1005);
    expect(new Set(requested)).toEqual(new Set(values.keys()));
    expect(resumed.pageviews).toHaveLength(1005);
    expect(
      resumed.pageviews.find((view) => view.sourcePageviewId === values.get("campaign-1004")?.id)
        ?.sourceCampaign?.utmSource,
    ).toBe("campaign-1004");
  });

  it("removes characters PostgreSQL cannot store", async () => {
    const { connector, all } = fakeConnector(1);
    for (const row of all) row.pageTitle = "Hello\u0000 world";
    const batch = await connector.readWindow(START, new Date(START.getTime() + 15 * 60_000));
    expect(batch.pageviews[0]?.pageTitle).toBe("Hello world");
  });
});

describe("UmamiConnector.readBreakdown", () => {
  it("uses a bounded metric request with a disjoint value filter", async () => {
    const { connector } = fakeConnector(0);
    const calls: unknown[] = [];
    connector.client.metricValues = async (
      _site,
      type,
      _from,
      _to,
      _signal,
      filters,
      _includeEnd,
      limit,
      offset,
    ) => {
      calls.push({ type, filters, limit, offset });
      return [
        { x: type, y: 1 },
        { x: "", y: 1 },
        { x: null, y: 1 },
      ];
    };
    const result = await connector.readBreakdown("os", START, new Date(START.getTime() + DAY), [
      "(?=os)",
    ]);
    expect(calls).toEqual([
      { type: "os", filters: { os: "re.(?cs)^(?=os)" }, limit: 1001, offset: undefined },
    ]);
    expect(connector.checkBreakdowns).toHaveLength(12);
    expect(result).toEqual([
      { value: "os", count: 1 },
      { value: "", count: 1 },
      { value: "", count: 1 },
    ]);
  });
});

describe("Umami compatibility", () => {
  it("rejects a 2.x date-range response even on an empty website", async () => {
    const { connector } = fakeConnector(0);
    connector.client.dateRange = async () => ({ mindate: null, maxdate: null });
    await expect(connector.assertSupported()).rejects.toThrow(/Umami 2.x.*Upgrade to Umami 3.5.0/);
  });

  it("rejects pre-3.5 raw rows before any history is imported", async () => {
    const { connector, all } = fakeConnector(1, 10_000, 1);
    connector.client.dateRange = async () => ({
      startDate: START.toISOString(),
      endDate: START.toISOString(),
    });
    delete (all[0] as Partial<UmamiEvent>).visitId;
    await expect(connector.assertSupported()).rejects.toThrow(
      /raw events API lacks visit IDs.*Upgrade to Umami 3.5.0/,
    );
  });

  it("rejects an empty pre-3.5 3.x site that exposes the old config endpoint", async () => {
    const { connector } = fakeConnector(0);
    connector.client.dateRange = async () => ({ startDate: null, endDate: null });
    connector.client.hasLegacyConfig = async () => true;
    await expect(connector.assertSupported()).rejects.toThrow(
      /before 3.5.0.*Upgrade to Umami 3.5.0/,
    );
  });
});
